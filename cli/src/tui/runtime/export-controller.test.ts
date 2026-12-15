import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  appendTranscript,
  createTransientTranscriptFs,
  iterTranscriptEntries,
  readTranscriptTail,
  sessionTranscriptPath,
  TranscriptSnapshots,
  writeTranscript,
} from "../../agent/transcript"
import { exportSession } from "./export-controller"
import type { TranscriptEntry } from "../../agent/transcript"
import type { TuiAction } from "../state/types"

function harness(entries: TranscriptEntry[]) {
  const actions: TuiAction[] = []
  const writes: Array<{ path: string; content: string }> = []
  return {
    actions,
    writes,
    deps: {
      dispatch: (a: TuiAction) => actions.push(a),
      home: "/home/.cognia",
      sessionId: "sess-1",
      cwd: "/work",
      read: () => entries,
      write: (path: string, chunks: Iterable<string>) =>
        writes.push({ path, content: Array.from(chunks).join("") }),
    },
  }
}

const sample: TranscriptEntry[] = [
  { ts: 1, role: "user", content: "hi" },
  { ts: 2, role: "assistant", content: "hello" },
]

describe("exportSession", () => {
  it("exports provider deltas with the conversation expanded once, on the last checkpoint", async () => {
    const transcriptFs = createTransientTranscriptFs()
    const { deps, writes } = harness([])
    const rows = sample.map((item, i) => ({
      ...item,
      role: "assistant" as const,
      meta: {
        runtimeHistory: {
          version: 1,
          runtime: "ai-sdk",
          provider: "demo",
          messages: sample.slice(0, i + 1),
        },
      },
    }))
    const snapshots = new TranscriptSnapshots()
    writeTranscript(
      deps.home,
      deps.sessionId,
      rows.map((row) => snapshots.encode(row)),
      transcriptFs
    )
    await exportSession("jsonl", { ...deps, read: undefined, transcriptFs })
    expect(
      writes[0].content
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line))
    ).toEqual([{ ts: 1, role: "assistant", content: "hi" }, rows[1]])
  })

  it.each(["md", "json", "jsonl"])("exports a real persisted session as %s", async (format) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-export-check-"))
    try {
      appendTranscript(home, "native", { ts: 1, role: "user", content: "exact source" })
      const actions: TuiAction[] = []
      await exportSession(format, {
        home,
        cwd: home,
        sessionId: "native",
        dispatch: (a) => actions.push(a),
      })
      const output = fs.readFileSync(path.join(home, `cognia-export-native.${format}`), "utf8")
      if (format === "md") expect(output).toContain("exact source")
      else
        expect(format === "json" ? JSON.parse(output) : [JSON.parse(output.trim())]).toEqual([
          { ts: 1, role: "user", content: "exact source" },
        ])
      expect(actions[0]).toMatchObject({
        type: "NOTICE",
        message: expect.stringContaining("1 entry"),
      })
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("notices and writes nothing for an empty session", async () => {
    const h = harness([])
    await exportSession("md", h.deps)
    expect(h.writes).toHaveLength(0)
    expect(h.actions[0]).toMatchObject({
      type: "NOTICE",
      message: expect.stringMatching(/Nothing to export/),
    })
  })

  it("writes markdown by default and reports the path + count", async () => {
    const h = harness(sample)
    await exportSession("", h.deps)
    expect(h.writes).toHaveLength(1)
    expect(h.writes[0].path.replace(/\\/g, "/")).toBe("/work/cognia-export-sess-1.md")
    expect(h.writes[0].content).toContain("# Conversation export")
    expect(h.actions.at(-1)).toMatchObject({
      type: "NOTICE",
      message: expect.stringMatching(/2 entries/),
    })
  })

  it("honors an explicit jsonl format", async () => {
    const h = harness(sample)
    await exportSession("jsonl", h.deps)
    expect(h.writes[0].path.replace(/\\/g, "/")).toBe("/work/cognia-export-sess-1.jsonl")
    expect(h.writes[0].content).toBe(`${JSON.stringify(sample[0])}\n${JSON.stringify(sample[1])}\n`)
  })

  it("reports read failures without rejecting the command", async () => {
    const h = harness(sample)
    h.deps.read = () => {
      throw new Error("permission denied")
    }
    await expect(exportSession("md", h.deps)).resolves.toBeUndefined()
    expect(h.writes).toHaveLength(0)
    expect(h.actions).toEqual([{ type: "NOTICE", message: "Export failed: permission denied" }])
  })

  it("speaks the UI locale in every notice", async () => {
    const done = harness(sample)
    await exportSession("jsonl", { ...done.deps, locale: "zh-CN" })
    expect(done.actions).toEqual([
      { type: "NOTICE", message: "已导出 2 条记录 → /work/cognia-export-sess-1.jsonl" },
    ])
    const one = harness(sample.slice(0, 1))
    await exportSession("md", { ...one.deps, locale: "zh-CN" })
    expect(one.actions).toEqual([
      { type: "NOTICE", message: "已导出 1 条记录 → /work/cognia-export-sess-1.md" },
    ])
    const empty = harness([])
    await exportSession("md", { ...empty.deps, locale: "zh-CN" })
    expect(empty.actions).toEqual([
      { type: "NOTICE", message: "暂无可导出的内容——此会话还没有对话轮次。" },
    ])
    const failed = harness(sample)
    failed.deps.write = () => {
      throw new Error("disk full")
    }
    await exportSession("json", { ...failed.deps, locale: "zh-CN" })
    expect(failed.actions).toEqual([{ type: "NOTICE", message: "导出失败：disk full" }])
  })

  it("reports serialization failures without writing partial output", async () => {
    const h = harness([{ ts: 1, role: "assistant", content: "reply", meta: { usage: BigInt(1) } }])
    await expect(exportSession("json", h.deps)).resolves.toBeUndefined()
    expect(h.writes).toHaveLength(0)
    expect(h.actions[0]).toMatchObject({
      type: "NOTICE",
      message: expect.stringContaining("Export failed:"),
    })
  })

  it("surfaces a write failure as a notice", async () => {
    const h = harness(sample)
    h.deps.write = () => {
      throw new Error("disk full")
    }
    await exportSession("json", h.deps)
    expect(h.actions.at(-1)).toMatchObject({
      type: "NOTICE",
      message: expect.stringMatching(/Export failed: disk full/),
    })
  })

  it("disambiguates filenames instead of silently overwriting prior exports unless overwrite is true (A16)", async () => {
    const existing = new Set<string>(["/work/cognia-export-sess-1.md"])
    const h = harness(sample)
    await exportSession("md", {
      ...h.deps,
      exists: (p) => existing.has(p.replace(/\\/g, "/")),
    })
    expect(h.writes[0].path.replace(/\\/g, "/")).toBe("/work/cognia-export-sess-1-1.md")

    await exportSession("md", {
      ...h.deps,
      exists: (p) => existing.has(p.replace(/\\/g, "/")),
      overwrite: true,
    })
    expect(h.writes[1].path.replace(/\\/g, "/")).toBe("/work/cognia-export-sess-1.md")
  })

  describe("long sessions (B06)", () => {
    // Markdown writes in one pass. json/jsonl first scan every row for the
    // last provider checkpoint, then write in a second pass. Either way the
    // first written row is pulled up front to detect an empty session, and
    // every later row is read only when the writer asks for its chunk.
    it.each([
      ["md", [1, 2, 3, 4]],
      ["jsonl", [5, 6, 7, 8]],
    ] as const)(
      "streams each %s row to the file instead of building the whole export first",
      async (format, expected) => {
        let pulled = 0
        const rows = function* (): Generator<TranscriptEntry> {
          for (let i = 0; i < 4; i++) {
            pulled += 1
            yield { ts: i, role: "user", content: `turn ${i}` }
          }
        }
        const seen: number[] = []
        const h = harness([])
        await exportSession(format, {
          ...h.deps,
          read: rows,
          write: (_path, chunks) => {
            for (const chunk of chunks) {
              if (chunk.includes("turn")) seen.push(pulled)
            }
          },
        })
        expect(seen).toEqual(expected)
        expect(h.actions.at(-1)).toMatchObject({ message: expect.stringContaining("4 entries") })
      }
    )

    it("reads the stored rows once for markdown and twice (scan, then write) for json/jsonl", async () => {
      const reads: string[] = []
      for (const format of ["md", "json", "jsonl"]) {
        const h = harness([])
        await exportSession(format, {
          ...h.deps,
          read: () => {
            reads.push(format)
            return sample
          },
        })
        expect(h.writes).toHaveLength(1)
      }
      expect(reads).toEqual(["md", "json", "json", "jsonl", "jsonl"])
    })

    it("reads the transcript file once even though json/jsonl make two passes", async () => {
      const transcriptFs = createTransientTranscriptFs()
      const { deps, writes } = harness([])
      writeTranscript(deps.home, deps.sessionId, sample, transcriptFs)
      const read = jest.spyOn(transcriptFs, "read")
      await exportSession("jsonl", { ...deps, read: undefined, transcriptFs })
      expect(read).toHaveBeenCalledTimes(1)
      expect(read).toHaveBeenCalledWith(sessionTranscriptPath(deps.home, deps.sessionId))
      expect(writes[0].content).toBe(sample.map((row) => `${JSON.stringify(row)}\n`).join(""))
    })

    it("writes markdown from stored delta rows without rebuilding provider history", async () => {
      const transcriptFs = createTransientTranscriptFs()
      const { deps, writes } = harness([])
      const snapshots = new TranscriptSnapshots()
      const history = (count: number) => ({
        runtimeHistory: {
          version: 1,
          runtime: "ai-sdk",
          provider: "demo",
          messages: Array.from({ length: count }, (_, i) => ({ role: "user", content: `m${i}` })),
        },
      })
      writeTranscript(
        deps.home,
        deps.sessionId,
        [1, 2, 3].map((n) =>
          snapshots.encode({ ts: n, role: "assistant", content: `reply ${n}`, meta: history(n) })
        ),
        transcriptFs
      )
      await exportSession("md", { ...deps, read: undefined, transcriptFs })
      expect(writes[0].content).toBe(
        "# Conversation export\n\n## Assistant\n\nreply 1\n\n## Assistant\n\nreply 2\n\n## Assistant\n\nreply 3\n"
      )
    })

    it("leaves no partial or temporary file when a later row fails to serialize", async () => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-export-partial-"))
      try {
        const actions: TuiAction[] = []
        await exportSession("jsonl", {
          home: cwd,
          cwd,
          sessionId: "broken",
          dispatch: (a) => actions.push(a),
          read: () => [
            { ts: 1, role: "user", content: "fine" },
            { ts: 2, role: "assistant", content: "reply", meta: { usage: BigInt(1) } },
          ],
        })
        expect(actions[0]).toMatchObject({ message: expect.stringContaining("Export failed:") })
        expect(fs.readdirSync(cwd)).toEqual([])
      } finally {
        fs.rmSync(cwd, { recursive: true, force: true })
      }
    })

    /** Persist a session the way the CLI writes it (provider deltas) and
     * return its rows as the expanded view decodes them — what the old export
     * wrote, a full checkpoint on every assistant row. */
    function persistSession(home: string, sessionId: string, turns: number): TranscriptEntry[] {
      const snapshots = new TranscriptSnapshots()
      const messages: Array<{ role: string; content: string }> = []
      const expanded: TranscriptEntry[] = []
      for (let i = 0; i < turns; i++) {
        const content = `turn ${i} ${"x".repeat(40)}`
        messages.push({ role: "user", content }, { role: "assistant", content })
        const user: TranscriptEntry = { ts: i, role: "user", content }
        const reply: TranscriptEntry = {
          ts: i,
          role: "assistant",
          content,
          meta: {
            model: "local-model",
            runtimeHistory: {
              version: 1,
              runtime: "ai-sdk",
              provider: "local",
              messages: messages.slice(),
            },
          },
        }
        expanded.push(user, reply)
        appendTranscript(home, sessionId, user)
        appendTranscript(home, sessionId, snapshots.encode(reply))
      }
      return expanded
    }

    async function exportToDisk(home: string, sessionId: string, format = "jsonl") {
      const actions: TuiAction[] = []
      await exportSession(format, {
        home,
        cwd: home,
        sessionId,
        overwrite: true,
        dispatch: (a) => actions.push(a),
      })
      const file = path.join(home, `cognia-export-${sessionId}.${format}`)
      return { file, output: fs.readFileSync(file, "utf8"), actions }
    }

    const snapshotLines = (output: string) =>
      output
        .trimEnd()
        .split("\n")
        .filter((line) => Array.isArray(JSON.parse(line).meta?.runtimeHistory?.messages))

    it("streams a long session to disk with the conversation expanded once, on its last row", async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-export-long-"))
      try {
        const expanded = persistSession(home, "long", 60)
        const expected = expanded.map((row, i) =>
          i === expanded.length - 1 || !row.meta ? row : { ...row, meta: { model: "local-model" } }
        )
        const { output, actions } = await exportToDisk(home, "long")
        expect(output).toBe(expected.map((row) => `${JSON.stringify(row)}\n`).join(""))
        // Exactly one line holds the provider conversation: the last one,
        // byte-identical to the old export's last line.
        expect(snapshotLines(output)).toEqual([JSON.stringify(expanded.at(-1))])
        expect(output.trimEnd().split("\n").at(-1)).toBe(JSON.stringify(expanded.at(-1)))
        expect(fs.readdirSync(home).filter((name) => name.endsWith(".tmp"))).toEqual([])
        expect(actions[0]).toMatchObject({ message: expect.stringContaining("120 entries") })
        // json writes the same records as a pretty array.
        expect(JSON.parse((await exportToDisk(home, "long", "json")).output)).toEqual(expected)
      } finally {
        fs.rmSync(home, { recursive: true, force: true })
      }
    })

    it("grows the export linearly with the number of turns", async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-export-growth-"))
      try {
        const sizes: number[] = []
        for (const turns of [100, 200, 400]) {
          persistSession(home, `turns-${turns}`, turns)
          const { file, output } = await exportToDisk(home, `turns-${turns}`)
          expect(snapshotLines(output)).toHaveLength(1)
          sizes.push(fs.statSync(file).size)
        }
        expect(sizes[1]).toBeLessThan(2.2 * sizes[0]!)
        expect(sizes[2]).toBeLessThan(2.2 * sizes[1]!)
      } finally {
        fs.rmSync(home, { recursive: true, force: true })
      }
    })

    it("resumes from an imported export and re-exports it unchanged", async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-export-source-"))
      const imported = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-export-import-"))
      try {
        const expanded = persistSession(home, "trip", 20)
        const { output } = await exportToDisk(home, "trip")
        const target = sessionTranscriptPath(imported, "trip")
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, output)
        // The CLI's resume path restores the full conversation from it.
        expect(readTranscriptTail(imported, "trip")).toEqual({
          hasEntries: true,
          latestAssistant: expanded.at(-1),
          lastNonSystemRole: "assistant",
          unfinishedUserTurns: 0,
        })
        // Its expanded view decodes to exactly the exported records.
        const records = output
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line) as TranscriptEntry)
        expect(Array.from(iterTranscriptEntries(imported, "trip"))).toEqual(records)
        expect((await exportToDisk(imported, "trip")).output).toBe(output)
      } finally {
        fs.rmSync(home, { recursive: true, force: true })
        fs.rmSync(imported, { recursive: true, force: true })
      }
    })
  })
})
