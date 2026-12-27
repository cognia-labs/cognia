/**
 * @jest-environment node
 */
import path from "node:path"
import fs from "node:fs"
import os from "node:os"

import {
  appendTranscript,
  TranscriptSnapshots,
  iterTranscriptEntries,
  iterTranscriptLines,
  transcriptBatches,
  transcriptPreview,
  readTranscript,
  readTranscriptTail,
  truncateTranscriptToUserTurns,
  sessionTranscriptPath,
  writeTranscript,
  createTransientTranscriptFs,
  realTranscriptFs,
  type TranscriptFs,
} from "./transcript"

const HOME = "/home/u/.cognia"

function memFs() {
  const files = new Map<string, string>()
  const dirs: string[] = []
  const fsx: TranscriptFs = {
    append: (p, line) => files.set(p, (files.get(p) ?? "") + line),
    read: (p) => (files.has(p) ? files.get(p)! : null),
    mkdirp: (d) => void dirs.push(d),
    write: (p, content) => files.set(p, content),
  }
  return { fsx, files, dirs }
}

describe("transcript", () => {
  it("keeps no-session history in memory without reading or overwriting existing session files", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-transient-transcript-"))
    try {
      appendTranscript(home, "private", { role: "user", content: "durable old history" })
      const before = fs.readFileSync(sessionTranscriptPath(home, "private"))
      const transient = createTransientTranscriptFs()
      expect(readTranscript(home, "private", transient)).toEqual([])
      appendTranscript(home, "private", { role: "user", content: "ephemeral question" }, transient)
      appendTranscript(
        home,
        "private",
        { role: "assistant", content: "ephemeral answer" },
        transient
      )
      expect(readTranscript(home, "private", transient).map((row) => row.content)).toEqual([
        "ephemeral question",
        "ephemeral answer",
      ])
      expect(fs.readFileSync(sessionTranscriptPath(home, "private"))).toEqual(before)
      expect(readTranscript(home, "private", createTransientTranscriptFs())).toEqual([])
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
  it("round-trips the native store and distinguishes missing files from I/O errors", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-transcript-check-"))
    try {
      expect(readTranscript(home, "absent")).toEqual([])
      appendTranscript(home, "native", { ts: 3, role: "user", content: "original" })
      expect(readTranscript(home, "native")[0].content).toBe("original")
      writeTranscript(home, "native", [{ ts: 4, role: "assistant", content: "replacement" }])
      expect(readTranscript(home, "native")[0].content).toBe("replacement")
      fs.mkdirSync(sessionTranscriptPath(home, "directory"))
      expect(() => readTranscript(home, "directory")).toThrow()
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("leaves full legacy checkpoints in place during unrelated rewrites", () => {
    const m = memFs()
    const rows = [1, 2].map((ts) => ({
      role: "assistant" as const,
      content: "answer",
      ts,
      meta: {
        runtimeHistory: {
          version: 1,
          runtime: "ai-sdk",
          provider: "demo",
          messages: [{ role: "assistant", content: "answer" }],
        },
      },
    }))
    writeTranscript(HOME, "legacy", rows, m.fsx)
    expect(readTranscript(HOME, "legacy", m.fsx, "stored")).toEqual(rows)
  })

  it("restarts the chain after an in-place edit or provider change", () => {
    const snapshots = new TranscriptSnapshots()
    const message = { role: "assistant", content: "old" }
    const encode = (provider: string) =>
      snapshots.encode({
        role: "assistant",
        content: message.content,
        ts: 1,
        meta: { runtimeHistory: { version: 1, runtime: "ai-sdk", provider, messages: [message] } },
      }).meta?.runtimeHistory
    expect(encode("first")).toMatchObject({ version: 1 })
    message.content = "new"
    expect(encode("first")).toMatchObject({ version: 1 })
    expect(encode("second")).toMatchObject({ version: 1 })
    expect(encode("second")).toMatchObject({ version: 2, addedMessages: [] })
  })

  it("starts a new checkpoint after provider compaction and refuses a disconnected delta", () => {
    const m = memFs()
    const file = sessionTranscriptPath(HOME, "s")
    const rows = [["a"], ["a", "b"], ["a", "b", "c"], ["summary"], ["summary", "d"]].map(
      (contents, ts) => ({
        role: "assistant" as const,
        content: String(ts),
        ts,
        meta: {
          runtimeHistory: {
            version: 1,
            runtime: "ai-sdk",
            provider: "demo",
            messages: contents.map((content) => ({ role: "assistant", content })),
          },
        },
      })
    )
    const snapshots = new TranscriptSnapshots()
    writeTranscript(
      HOME,
      "s",
      rows.map((row) => snapshots.encode(row)),
      m.fsx
    )
    expect(readTranscript(HOME, "s", m.fsx)).toEqual(rows)
    const lines = m.files.get(file)!.trimEnd().split("\n")
    expect(lines.map((line) => JSON.parse(line).meta.runtimeHistory.version)).toEqual([
      1, 2, 2, 1, 2,
    ])
    m.files.set(file, [lines[0], lines[2]].join("\n"))
    expect(
      readTranscriptTail(HOME, "s", m.fsx).latestAssistant?.meta?.runtimeHistory
    ).not.toHaveProperty("messages")
    expect(readTranscript(HOME, "s", m.fsx).map((entry) => entry.content)).toEqual(["0", "2"])
    m.files.set(file, [lines[0], lines[2], lines[3], lines[4]].join("\n"))
    expect(readTranscriptTail(HOME, "s", m.fsx).latestAssistant).toEqual(rows[4])
  })

  it("appends entries and reads them back in order", () => {
    const m = memFs()
    appendTranscript(HOME, "s1", { role: "user", content: "hi" }, m.fsx, 1000)
    appendTranscript(HOME, "s1", { role: "assistant", content: "hello" }, m.fsx, 1001)
    const entries = readTranscript(HOME, "s1", m.fsx)
    expect(entries).toEqual([
      { ts: 1000, role: "user", content: "hi" },
      { ts: 1001, role: "assistant", content: "hello" },
    ])
  })

  it("stores imported ids with portable filenames", () => {
    const m = memFs()
    appendTranscript(HOME, "import:codex:id", { role: "user", content: "resume" }, m.fsx, 1)
    expect([...m.files.keys()][0]).toBe(`${HOME}/sessions/import%3Acodex%3Aid.jsonl`)
    expect(readTranscript(HOME, "import:codex:id", m.fsx)).toHaveLength(1)
  })

  it("preserves versioned structured handoff history when appending", () => {
    const m = memFs()
    const parts = [
      { type: "file" as const, url: "file:///tmp/report.txt", mediaType: "text/plain" },
    ]
    appendTranscript(
      HOME,
      "rich",
      { role: "user", content: "report", id: "source-id", schemaVersion: 1, parts },
      m.fsx,
      1
    )
    expect(readTranscript(HOME, "rich", m.fsx)[0]).toMatchObject({
      id: "source-id",
      schemaVersion: 1,
      parts,
    })
  })

  it("creates the sessions dir before writing", () => {
    const m = memFs()
    appendTranscript(HOME, "s1", { role: "user", content: "x" }, m.fsx, 1)
    expect(m.dirs[0]).toBe(path.dirname(sessionTranscriptPath(HOME, "s1")))
  })

  it("persists meta when provided", () => {
    const m = memFs()
    appendTranscript(
      HOME,
      "s1",
      { role: "assistant", content: "ok", meta: { usage: { totalTokens: 5 } } },
      m.fsx,
      1
    )
    expect(readTranscript(HOME, "s1", m.fsx)[0].meta).toEqual({ usage: { totalTokens: 5 } })
  })

  it("returns [] for a missing transcript", () => {
    expect(readTranscript(HOME, "missing", memFs().fsx)).toEqual([])
  })

  it("skips corrupt lines on read", () => {
    const m = memFs()
    m.files.set(sessionTranscriptPath(HOME, "s1"), '{"ts":1,"role":"user","content":"a"}\n{bad\n')
    expect(readTranscript(HOME, "s1", m.fsx)).toEqual([{ ts: 1, role: "user", content: "a" }])
  })

  it("skips valid JSON that is not a transcript entry", () => {
    const m = memFs()
    const invalid = [
      null,
      [],
      1,
      "text",
      {},
      { ts: 1, role: "tool", content: "bad" },
      { ts: "yesterday", role: "user", content: "bad" },
      { ts: 1, role: "user", content: null },
      { ts: 1, role: "assistant", content: 5 },
    ]
    const kept = { ts: 2, role: "user", content: "recoverable history" }
    m.files.set(
      sessionTranscriptPath(HOME, "s1"),
      [...invalid, kept].map((value) => JSON.stringify(value)).join("\n")
    )
    expect(readTranscript(HOME, "s1", m.fsx)).toEqual([kept])
  })

  it("writeTranscript overwrites with the given entries (round-trips)", () => {
    const m = memFs()
    appendTranscript(HOME, "s1", { role: "user", content: "old1" }, m.fsx, 1)
    appendTranscript(HOME, "s1", { role: "assistant", content: "old2" }, m.fsx, 2)
    writeTranscript(HOME, "s1", [{ ts: 1, role: "user", content: "kept" }], m.fsx)
    expect(readTranscript(HOME, "s1", m.fsx)).toEqual([{ ts: 1, role: "user", content: "kept" }])
  })

  it("writeTranscript with [] clears the file", () => {
    const m = memFs()
    appendTranscript(HOME, "s1", { role: "user", content: "x" }, m.fsx, 1)
    writeTranscript(HOME, "s1", [], m.fsx)
    expect(readTranscript(HOME, "s1", m.fsx)).toEqual([])
  })

  it("iterTranscriptEntries streams the same entries readTranscript returns", () => {
    const m = memFs()
    appendTranscript(HOME, "s1", { role: "user", content: "hi" }, m.fsx, 1)
    appendTranscript(HOME, "s1", { role: "assistant", content: "hey" }, m.fsx, 2)
    appendTranscript(HOME, "s1", { role: "system", content: "note" }, m.fsx, 3)
    expect(Array.from(iterTranscriptEntries(HOME, "s1", m.fsx))).toEqual(
      readTranscript(HOME, "s1", m.fsx)
    )
  })

  it("iterTranscriptEntries handles a file without a trailing newline", () => {
    const m = memFs()
    m.files.set(
      sessionTranscriptPath(HOME, "s1"),
      '{"ts":1,"role":"user","content":"a"}\n{"ts":2,"role":"assistant","content":"b"}'
    )
    expect(Array.from(iterTranscriptEntries(HOME, "s1", m.fsx))).toHaveLength(2)
  })

  it("iterTranscriptEntries yields nothing for a missing file", () => {
    expect(Array.from(iterTranscriptEntries(HOME, "missing", memFs().fsx))).toEqual([])
  })

  it("readTranscriptTail finds the latest assistant + last non-system role", () => {
    const m = memFs()
    appendTranscript(HOME, "s1", { role: "user", content: "q1" }, m.fsx, 1)
    appendTranscript(
      HOME,
      "s1",
      { role: "assistant", content: "a1", meta: { runtimeHistory: { version: 1 } } },
      m.fsx,
      2
    )
    appendTranscript(HOME, "s1", { role: "system", content: "sys" }, m.fsx, 3)
    appendTranscript(HOME, "s1", { role: "assistant", content: "a2" }, m.fsx, 4)
    const tail = readTranscriptTail(HOME, "s1", m.fsx)
    expect(tail.hasEntries).toBe(true)
    expect(tail.latestAssistant?.content).toBe("a2")
    expect(tail.lastNonSystemRole).toBe("assistant")
  })

  it("readTranscriptTail reports a trailing user turn as the last non-system role", () => {
    const m = memFs()
    appendTranscript(HOME, "s1", { role: "assistant", content: "a1" }, m.fsx, 1)
    appendTranscript(HOME, "s1", { role: "user", content: "q2" }, m.fsx, 2)
    const tail = readTranscriptTail(HOME, "s1", m.fsx)
    expect(tail.latestAssistant?.content).toBe("a1")
    expect(tail.lastNonSystemRole).toBe("user")
    expect(tail.unfinishedUserTurns).toBe(1)
  })

  it("readTranscriptTail counts every unfinished request after the last reply", () => {
    const m = memFs()
    appendTranscript(HOME, "s1", { role: "user", content: "q1" }, m.fsx, 1)
    appendTranscript(HOME, "s1", { role: "assistant", content: "a1" }, m.fsx, 2)
    appendTranscript(HOME, "s1", { role: "user", content: "q2" }, m.fsx, 3)
    appendTranscript(HOME, "s1", { role: "system", content: "n" }, m.fsx, 4)
    appendTranscript(HOME, "s1", { role: "user", content: "q3" }, m.fsx, 5)
    expect(readTranscriptTail(HOME, "s1", m.fsx).unfinishedUserTurns).toBe(2)
    const only = memFs()
    appendTranscript(HOME, "s2", { role: "user", content: "x" }, only.fsx, 1)
    appendTranscript(HOME, "s2", { role: "user", content: "y" }, only.fsx, 2)
    const tail = readTranscriptTail(HOME, "s2", only.fsx)
    expect(tail.latestAssistant).toBeUndefined()
    expect(tail.unfinishedUserTurns).toBe(2)
  })

  it("truncateTranscriptToUserTurns keeps whole turns, metadata included", () => {
    const m = memFs()
    const history = { runtimeHistory: { version: 1, messages: [{ role: "user", content: "q1" }] } }
    appendTranscript(HOME, "s1", { role: "user", content: "q1" }, m.fsx, 1)
    appendTranscript(HOME, "s1", { role: "assistant", content: "a1", meta: history }, m.fsx, 2)
    appendTranscript(HOME, "s1", { role: "system", content: "note" }, m.fsx, 3)
    appendTranscript(HOME, "s1", { role: "user", content: "q2" }, m.fsx, 4)
    appendTranscript(HOME, "s1", { role: "assistant", content: "a2" }, m.fsx, 5)

    truncateTranscriptToUserTurns(HOME, "s1", 1, m.fsx)
    const kept = Array.from(iterTranscriptEntries(HOME, "s1", m.fsx))
    expect(kept.map((e) => e.content)).toEqual(["q1", "a1", "note"])
    expect(kept[1]!.meta).toEqual(history)
    expect(kept[0]!.ts).toBe(1)

    truncateTranscriptToUserTurns(HOME, "s1", 0, m.fsx)
    expect(Array.from(iterTranscriptEntries(HOME, "s1", m.fsx))).toEqual([])
  })

  it("readTranscriptTail returns hasEntries=false for missing/empty/corrupt files", () => {
    const m = memFs()
    expect(readTranscriptTail(HOME, "missing", m.fsx).hasEntries).toBe(false)
    m.files.set(sessionTranscriptPath(HOME, "s1"), "{bad json\n   \n")
    const tail = readTranscriptTail(HOME, "s1", m.fsx)
    expect(tail.hasEntries).toBe(false)
    expect(tail.latestAssistant).toBeUndefined()
  })

  it("readTranscriptTail tolerates a transcript of only system entries", () => {
    const m = memFs()
    appendTranscript(HOME, "s1", { role: "system", content: "n" }, m.fsx, 1)
    const tail = readTranscriptTail(HOME, "s1", m.fsx)
    expect(tail.hasEntries).toBe(true)
    expect(tail.latestAssistant).toBeUndefined()
    expect(tail.lastNonSystemRole).toBeUndefined()
  })
})

describe("ranged transcript reads (B04)", () => {
  it("reads a real file from a byte offset and reports its size", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-read-from-"))
    try {
      const file = path.join(dir, "t.jsonl")
      fs.writeFileSync(file, "第一行\nsecond\n")
      const head = Buffer.byteLength("第一行\n")
      expect(realTranscriptFs.readFrom!(file, head)).toEqual({
        bytes: Buffer.from("second\n"),
        size: head + 7,
      })
      expect(realTranscriptFs.readFrom!(file, 1_000)?.bytes.length).toBe(0)
      expect(realTranscriptFs.readFrom!(path.join(dir, "missing"), 0)).toBeNull()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("serves the same bytes from the in-memory store", () => {
    const fsx = createTransientTranscriptFs()
    fsx.append("/t", "é\nx\n")
    expect(fsx.readFrom!("/t", 3)).toEqual({ bytes: Buffer.from("x\n"), size: 5 })
    expect(fsx.readFrom!("/missing", 0)).toBeNull()
  })
})

describe("iterTranscriptLines", () => {
  it("parses the rows between two offsets, skipping torn ones", () => {
    const rows = [
      JSON.stringify({ ts: 1, role: "user", content: "a" }),
      "{torn",
      JSON.stringify({ ts: 2, role: "assistant", content: "b" }),
      JSON.stringify({ ts: 3, role: "user", content: "c" }),
    ]
    const raw = rows.join("\n")
    expect([...iterTranscriptLines(raw)].map((e) => e.content)).toEqual(["a", "b", "c"])
    const second = rows[0]!.length + 1 + rows[1]!.length + 1
    expect([...iterTranscriptLines(raw, second)].map((e) => e.content)).toEqual(["b", "c"])
    const third = second + rows[2]!.length + 1
    expect([...iterTranscriptLines(raw, 0, third)].map((e) => e.content)).toEqual(["a", "b"])
  })
})

it("decodes split UTF-8, broken lines and the last unterminated row across disk batches", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-batch-"))
  try {
    const file = sessionTranscriptPath(home, "multi")
    fs.mkdirSync(path.dirname(file))
    const raw = [
      JSON.stringify({ role: "user", ts: 1, content: "界😄".repeat(35000) }),
      "broken",
      JSON.stringify({ role: "assistant", ts: 2, content: "restored" }),
    ].join("\n")
    fs.writeFileSync(file, raw)
    const batches = [...transcriptBatches(home, "multi")]
    expect(batches.length).toBeGreaterThan(1)
    expect(batches.flat()).toEqual([...iterTranscriptLines(raw)])
    expect(transcriptPreview(home, "multi")).toEqual([
      { role: "assistant", ts: 2, content: "restored" },
    ])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
