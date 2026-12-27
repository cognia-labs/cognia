/**
 * @jest-environment node
 */
import fs from "node:fs"
import os from "node:os"
import { appendTranscript, realTranscriptFs } from "../../agent/transcript"
import { resetRenderDiagnostics, snapshotRenderDiagnostics } from "../runtime/render-diagnostics"
import path from "node:path"

import type { TranscriptEntry, TranscriptFs } from "../../agent/transcript"
import {
  __resetSessionSummariesForTesting,
  forgetSessionSummary,
  listSessionsAsync,
  runSliced,
  SUMMARY_INDEX_FILE,
  transcriptRevision,
} from "./sessions-list"

const data: Record<string, TranscriptEntry[]> = {
  ses1: [
    { ts: 1, role: "user", content: "first question here" },
    { ts: 2, role: "assistant", content: "answer" },
    { ts: 3, role: "user", content: "follow up" },
  ],
  ses2: [{ ts: 9, role: "user", content: "later session" }],
  empty: [],
}

const transcriptFs: TranscriptFs = {
  append: () => {},
  mkdirp: () => {},
  read: (p) => {
    const id = path.basename(p, ".jsonl")
    const entries = data[id]
    if (!entries) return null
    return entries.map((e) => JSON.stringify(e)).join("\n") + "\n"
  },
}

describe("listSessionsAsync", () => {
  it("times its directory, index and stat reads as disk reads for /doctor (G06)", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "tui-sessions-"))
    try {
      appendTranscript(home, "s", data.ses1[0])
      resetRenderDiagnostics()
      await listSessionsAsync(home, { readdir: (dir) => fs.readdirSync(dir) })
      expect(snapshotRenderDiagnostics().phases.diskReadMs?.count).toBeGreaterThanOrEqual(3)
    } finally {
      resetRenderDiagnostics()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("reuses unchanged real summaries and invalidates on append and deletion", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "tui-sessions-"))
    const read = () => listSessionsAsync(home, { readdir: (dir) => fs.readdirSync(dir) })
    try {
      appendTranscript(home, "s", data.ses1[0])
      const first = (await read())[0]
      expect((await read())[0]).toBe(first)
      appendTranscript(home, "s", data.ses1[2])
      expect((await read())[0].turns).toBe(2)
      fs.unlinkSync(path.join(home, "sessions", "s.jsonl"))
      expect(await read()).toEqual([])
      const index = JSON.parse(
        fs.readFileSync(path.join(home, "sessions", SUMMARY_INDEX_FILE), "utf8")
      )
      expect(index).toEqual({})
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("starts a new process from the persisted summaries and rereads only changed transcripts", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "tui-sessions-"))
    const read = () => listSessionsAsync(home, { readdir: (dir) => fs.readdirSync(dir) })
    const readFile = jest.spyOn(fs, "readFileSync")
    const transcriptReads = () =>
      readFile.mock.calls.filter(([file]) => String(file).endsWith(".jsonl")).length
    try {
      for (const id of ["a", "b", "c"]) appendTranscript(home, id, data.ses1[0])
      expect(await read()).toHaveLength(3)
      expect(transcriptReads()).toBe(3)

      __resetSessionSummariesForTesting()
      readFile.mockClear()
      expect((await read()).map((s) => s.sessionId).sort()).toEqual(["a", "b", "c"])
      expect(transcriptReads()).toBe(0)

      appendTranscript(home, "b", data.ses1[2])
      appendTranscript(home, "d", data.ses2[0])
      readFile.mockClear()
      const rows = await read()
      expect(transcriptReads()).toBe(2)
      expect(rows.find((s) => s.sessionId === "b")?.turns).toBe(2)
      expect(rows[0].sessionId).toBe("d")
    } finally {
      readFile.mockRestore()
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("rebuilds from the transcripts when the persisted summaries are unreadable", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "tui-sessions-"))
    try {
      appendTranscript(home, "a", data.ses2[0])
      fs.writeFileSync(path.join(home, "sessions", SUMMARY_INDEX_FILE), "{not json")
      __resetSessionSummariesForTesting()
      expect(await listSessionsAsync(home, { readdir: (dir) => fs.readdirSync(dir) })).toEqual([
        { sessionId: "a", title: "later session", turns: 1, updatedAt: 9 },
      ])
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
  it("round-trips encoded IDs even next to a malformed filename", async () => {
    const read = jest.fn((p: string) =>
      p.endsWith("id%3A1.jsonl") ? JSON.stringify(data.ses2[0]) : null
    )
    expect(
      await listSessionsAsync("/home", {
        readdir: () => ["bad%.jsonl", "id%3A1.jsonl"],
        transcriptFs: { ...transcriptFs, read },
      })
    ).toEqual([{ sessionId: "id:1", title: "later session", turns: 1, updatedAt: 9 }])
  })

  it("summarizes and sorts sessions by recency", async () => {
    const readdir = () => ["ses1.jsonl", "ses2.jsonl", "empty.jsonl", "notes.txt"]
    const out = await listSessionsAsync("/home", { readdir, transcriptFs })
    expect(out).toEqual([
      { sessionId: "ses2", title: "later session", turns: 1, updatedAt: 9 },
      { sessionId: "ses1", title: "first question here", turns: 2, updatedAt: 3 },
    ])
  })

  it("keeps readable sessions when another transcript cannot be read", async () => {
    const faultyFs = {
      ...transcriptFs,
      read: (p: string) => {
        if (p.endsWith("broken.jsonl")) throw new Error("EACCES")
        return transcriptFs.read(p)
      },
    }
    expect(
      await listSessionsAsync("/home", {
        readdir: () => ["broken.jsonl", "ses2.jsonl"],
        transcriptFs: faultyFs,
      })
    ).toEqual([{ sessionId: "ses2", title: "later session", turns: 1, updatedAt: 9 }])
  })

  it("returns [] when the sessions dir cannot be read", async () => {
    const readdir = () => {
      throw new Error("ENOENT")
    }
    expect(await listSessionsAsync("/home", { readdir, transcriptFs })).toEqual([])
  })

  it("falls back to the first entry and an (empty) title when there is no user turn", async () => {
    const fs: TranscriptFs = {
      append: () => {},
      mkdirp: () => {},
      read: () =>
        [
          JSON.stringify({ ts: 4, role: "assistant", content: "   " }),
          JSON.stringify({ ts: 5, role: "system", content: "note" }),
        ].join("\n") + "\n",
    }
    const out = await listSessionsAsync("/home", {
      readdir: () => ["only.jsonl"],
      transcriptFs: fs,
    })
    expect(out[0]).toEqual({ sessionId: "only", title: "(empty)", turns: 0, updatedAt: 5 })
  })

  it("truncates very long titles", async () => {
    const long = "x".repeat(100)
    const fs: TranscriptFs = {
      append: () => {},
      mkdirp: () => {},
      read: () => JSON.stringify({ ts: 1, role: "user", content: long }) + "\n",
    }
    const out = await listSessionsAsync("/home", { readdir: () => ["s.jsonl"], transcriptFs: fs })
    expect(out[0].title.endsWith("…")).toBe(true)
    expect(out[0].title.length).toBe(60)
  })
})

describe("listSessionsAsync slicing (B03)", () => {
  function seedHome(count: number) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "tui-sessions-async-"))
    for (let i = 0; i < count; i++) {
      appendTranscript(home, `s${i}`, { role: "user", content: `question ${i}` }, undefined, i + 1)
    }
    return home
  }
  const readdir = (dir: string) => fs.readdirSync(dir)

  afterEach(() => {
    jest.restoreAllMocks()
    __resetSessionSummariesForTesting()
  })

  it("does not republish a title deleted by another terminal while a scan yields", async () => {
    const home = seedHome(2)
    const dir = path.join(home, "sessions")
    const read = jest.spyOn(realTranscriptFs, "read")
    jest.spyOn(performance, "now").mockImplementation(() => (read.mock.calls.length >= 2 ? 9 : 0))
    try {
      const scan = listSessionsAsync(home, { readdir: () => ["s0.jsonl", "s1.jsonl"] })
      expect(read).toHaveBeenCalledTimes(2)
      // A second process does not share the scanning terminal's in-memory cache.
      __resetSessionSummariesForTesting()
      fs.unlinkSync(path.join(dir, "s0.jsonl"))
      forgetSessionSummary(home, "s0")
      expect((await scan).map((row) => row.sessionId)).toEqual(["s1"])
      const persisted = fs.readFileSync(path.join(dir, SUMMARY_INDEX_FILE), "utf8")
      expect(persisted).not.toContain("question 0")
      expect(persisted).toContain("question 1")
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("hands the event loop back between slices of a long scan", async () => {
    const home = seedHome(6)
    try {
      // Every transcript read "takes" longer than a slice.
      let clock = 0
      jest.spyOn(performance, "now").mockImplementation(() => (clock += 10))
      let done = false
      const scan = listSessionsAsync(home, { readdir }).then((rows) => {
        done = true
        return rows
      })
      let doneWhenOtherWorkRan: boolean | undefined
      setImmediate(() => {
        doneWhenOtherWorkRan = done
      })
      expect(await scan).toHaveLength(6)
      // Other work (a keystroke) ran while the scan was still going.
      expect(doneWhenOtherWorkRan).toBe(false)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  it("stops when the panel goes away", async () => {
    const home = seedHome(3)
    try {
      const controller = new AbortController()
      controller.abort()
      await expect(listSessionsAsync(home, { readdir }, controller.signal)).rejects.toThrow()
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})

describe("runSliced", () => {
  afterEach(() => jest.restoreAllMocks())

  it("tells the caller each time it hands the event loop back, and returns the scan's value", async () => {
    let clock = 0
    jest.spyOn(performance, "now").mockImplementation(() => (clock += 5))
    function* scan(): Generator<void, string> {
      for (let i = 0; i < 4; i++) yield
      return "done"
    }
    const onSlice = jest.fn()
    await expect(runSliced(scan(), undefined, onSlice)).resolves.toBe("done")
    // Every other step crosses the 8 ms slice.
    expect(onSlice).toHaveBeenCalledTimes(2)
  })
})

describe("transcriptRevision", () => {
  it("changes when a transcript grows and throws once it is gone", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "tui-revision-"))
    try {
      appendTranscript(home, "r", data.ses1[0])
      const file = path.join(home, "sessions", "r.jsonl")
      const first = transcriptRevision(file)
      expect(transcriptRevision(file)).toBe(first)
      appendTranscript(home, "r", data.ses1[1])
      expect(transcriptRevision(file)).not.toBe(first)
      fs.unlinkSync(file)
      expect(() => transcriptRevision(file)).toThrow()
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})

it("yields while parsing a single large transcript and lets a pending scan be cancelled (P06)", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "long-session-"))
  const read = jest.spyOn(fs, "readSync")
  // The first batch, not the directory listing, consumes the 8 ms slice.
  const now = jest
    .spyOn(performance, "now")
    .mockImplementation(() => (read.mock.calls.length ? 9 : 0))
  try {
    fs.mkdirSync(path.join(home, "sessions"))
    const file = path.join(home, "sessions", "large.jsonl")
    const row = JSON.stringify({ role: "user", ts: 1, content: "你好".repeat(160) }) + "\n"
    fs.writeFileSync(file, row.repeat(6000))
    const controller = new AbortController()
    const scan = listSessionsAsync(home, { readdir: () => ["large.jsonl"] }, controller.signal)
    controller.abort()
    await expect(scan).rejects.toThrow()
    expect(read).toHaveBeenCalled()
    now.mockRestore()
    expect((await listSessionsAsync(home, { readdir: () => ["large.jsonl"] }))[0]).toMatchObject({
      turns: 6000,
      updatedAt: 1,
    })
  } finally {
    now.mockRestore()
    read.mockRestore()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
