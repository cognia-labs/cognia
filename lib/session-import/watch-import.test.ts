jest.mock("./index", () => ({
  resolveScanInput: jest.fn(),
  scanAllSources: jest.fn(),
  listSource: jest.fn(),
  importSessions: jest.fn(),
  getSessionSources: jest.fn(),
  detectSourceForPath: jest.fn(),
}))
jest.mock("@/lib/data/import-merge", () => ({
  importedRootSessionIds: jest.fn(async () => []),
  markMissingImportRoots: jest.fn(async () => 0),
}))
jest.mock("@/lib/db/schema", () => ({
  activeDatabaseName: jest.fn(() => "account-a"),
  getDb: () => ({}),
  captureDatabaseScope: () => ({ assertActive: () => undefined }),
}))

import {
  runWatchImport,
  collectWatchRoots,
  cancelAllWatchImports,
  __resetWatchWatermarksForTesting,
} from "./watch-import"
import { activeDatabaseName } from "@/lib/db/schema"
import * as idx from "./index"
import type { SourceListing } from "./index"
import type { SessionSummary } from "./types"

const resolveScanInput = idx.resolveScanInput as jest.Mock
const scanAllSources = idx.scanAllSources as jest.Mock
const listSource = idx.listSource as jest.Mock
const importSessions = idx.importSessions as jest.Mock
const getSessionSources = idx.getSessionSources as jest.Mock
const detectSourceForPath = idx.detectSourceForPath as jest.Mock

const input = { fs: { exists: async () => true }, home: "/home/u" }
const perFileSource = {
  id: "claude-code",
  summarizeFile: () => null,
  acceptedExtensions: [".jsonl"],
  scanRoots: () => ["/home/u/.claude/projects", "/p"],
}
const multiSessionSource = (id: string) => ({ id, scanRoots: () => ["/store"] })
const summary = (id: string, locator: string, updatedAt = 0, watchRevision?: string) => ({
  ref: { sourceId: "gemini-cli", originalSessionId: id, locator },
  title: id,
  sourceId: "gemini-cli",
  messageCount: 1,
  updatedAt,
  watchRevision,
})

const listing = (summaries: SessionSummary[]): SourceListing => ({
  summaries,
  complete: true,
  missing: [],
})
/** Every source of a full scan, for a test that only cares about its sessions. */
const scanned = (summaries: SessionSummary[]) => ({ summaries, errors: [], listings: new Map() })

beforeEach(() => {
  jest.clearAllMocks()
  __resetWatchWatermarksForTesting()
  resolveScanInput.mockResolvedValue(input)
  getSessionSources.mockReturnValue([])
  importSessions.mockImplementation(async () => ({ sessions: 1, messages: 2 }))
})

describe("runWatchImport", () => {
  it.each([
    "settings.json",
    "plugins/cache/a.jsonl",
    "projects/p/settings.json",
    "projects-backup/a.jsonl",
  ])("ignores non-transcript Claude vendor changes at %s", async (path) => {
    detectSourceForPath.mockReturnValue(perFileSource)
    expect(await runWatchImport({ changedPath: `/home/u/.claude/${path}` })).toEqual({
      sessions: 0,
      messages: 0,
    })
    expect(importSessions).not.toHaveBeenCalled()
    expect(listSource).not.toHaveBeenCalled()
    expect(scanAllSources).not.toHaveBeenCalled()
  })
  it("reports a setting that can move a source instead of importing it (EA92)", async () => {
    detectSourceForPath.mockReturnValue({ ...perFileSource, id: "pi" })
    expect(await runWatchImport({ changedPath: "/home/u/.pi/agent/settings.json" })).toEqual({
      sessions: 0,
      messages: 0,
      rootsChanged: true,
    })
    expect(importSessions).not.toHaveBeenCalled()
    expect(listSource).not.toHaveBeenCalled()
  })
  it("bounds distinct queued paths with a full rescan during a slow import", async () => {
    detectSourceForPath.mockReturnValue(perFileSource)
    scanAllSources.mockResolvedValue(scanned([summary("latest", "/latest.jsonl")]))
    let release!: () => void
    importSessions.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve({ sessions: 1, messages: 1 })))
    )
    const first = runWatchImport({ changedPath: "/p/first.jsonl" })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const queued = Array.from({ length: 600 }, (_, index) =>
      runWatchImport({ changedPath: `/p/file-${index}.jsonl` })
    )
    release()
    await Promise.all([first, ...queued])
    expect(scanAllSources).toHaveBeenCalledTimes(1)
    expect(importSessions).toHaveBeenCalledTimes(258)
    expect(importSessions.mock.calls.at(-1)?.[0][0].originalSessionId).toBe("latest")
  })
  it("refreshes Claude graphs after auxiliary changes even with unchanged summaries", async () => {
    detectSourceForPath.mockReturnValue(perFileSource)
    listSource.mockResolvedValue(listing([summary("a", "/home/u/.claude/projects/p/a.jsonl", 100)]))
    await runWatchImport({ changedPath: "/home/u/.claude/tasks/team/1.json" })
    await runWatchImport({ changedPath: "/home/u/.claude/teams/team/config.json" })
    expect(importSessions).toHaveBeenCalledTimes(2)
    for (const call of importSessions.mock.calls) {
      expect(call[0][0].locator).toBe("/home/u/.claude/projects/p/a.jsonl")
      expect(call[3]?.singleFile).toBeUndefined()
    }
  })

  it("does not coalesce identical paths across workspace targets", async () => {
    detectSourceForPath.mockReturnValue(perFileSource)
    await Promise.all([
      runWatchImport({ changedPath: "/p/a.jsonl", projectId: "old" }),
      runWatchImport({ changedPath: "/p/a.jsonl", projectId: "new" }),
    ])
    expect(importSessions.mock.calls.map((call) => call[2])).toEqual(["old", "new"])
  })
  it("no-ops when a full re-scan finds nothing", async () => {
    scanAllSources.mockResolvedValue(scanned([]))
    expect(await runWatchImport()).toEqual({ sessions: 0, messages: 0 })
    expect(importSessions).not.toHaveBeenCalled()
    expect(detectSourceForPath).not.toHaveBeenCalled()
  })

  it("re-parses ONLY the changed file for a per-file source (no full scan)", async () => {
    detectSourceForPath.mockReturnValue(perFileSource)
    const changedPath = "/home/u/.claude/projects/enc/abc.jsonl"
    await runWatchImport({ changedPath, projectId: "proj" })

    expect(importSessions).toHaveBeenCalledWith(
      [{ sourceId: "claude-code", originalSessionId: "", locator: changedPath }],
      input,
      "proj",
      // `singleFile` keeps the adapter's graph build from re-scanning the
      // whole corpus to find children — the narrowing this test asserts.
      { singleFile: true, signal: expect.any(AbortSignal) }
    )
    // The whole point: the full history is never re-scanned.
    expect(scanAllSources).not.toHaveBeenCalled()
    expect(listSource).not.toHaveBeenCalled()
  })

  it("coalesces same-path bursts into one import; different paths run serially", async () => {
    detectSourceForPath.mockReturnValue(perFileSource)
    // Hold the first import open so the following calls land mid-flight.
    let release!: () => void
    importSessions.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve({ sessions: 1, messages: 1 })))
    )

    const p1 = runWatchImport({ changedPath: "/p/a.jsonl" })
    // Let job 1 reach `importSessions` before the burst lands — a same-path
    // call only coalesces with a QUEUED job or queues a trailing run while one
    // is in-flight; without this the deferred doesn't exist at `release()`.
    await new Promise((r) => setTimeout(r, 0))
    const p2 = runWatchImport({ changedPath: "/p/a.jsonl" }) // same path → queues
    const p3 = runWatchImport({ changedPath: "/p/a.jsonl" }) // same path → joins p2's job
    const p4 = runWatchImport({ changedPath: "/p/b.jsonl" }) // different path → own job
    release()
    const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4])

    // p1 (in-flight) + one merged a.jsonl run (p2≡p3) + b.jsonl = 3 imports.
    expect(importSessions).toHaveBeenCalledTimes(3)
    expect(r2).toBe(r3)
    expect(r4).toEqual({ sessions: 1, messages: 2 })
    expect(r1).toEqual({ sessions: 1, messages: 1 })
  })

  it("a same-path event during an in-flight import queues a trailing run", async () => {
    detectSourceForPath.mockReturnValue(perFileSource)
    let release!: () => void
    importSessions
      .mockImplementationOnce(
        () => new Promise((resolve) => (release = () => resolve({ sessions: 1, messages: 1 })))
      )
      .mockImplementation(async () => ({ sessions: 1, messages: 1 }))

    const p1 = runWatchImport({ changedPath: "/p/a.jsonl" })
    await new Promise((r) => setTimeout(r, 0))
    const p2 = runWatchImport({ changedPath: "/p/a.jsonl" }) // lands while p1 runs
    release()
    await Promise.all([p1, p2])
    // The trailing edge is preserved: the second event got its own import.
    expect(importSessions).toHaveBeenCalledTimes(2)
  })

  it("a queued import rejection reaches its caller without stalling the queue", async () => {
    detectSourceForPath.mockReturnValue(perFileSource)
    importSessions
      .mockRejectedValueOnce(new Error("disk gone"))
      .mockImplementation(async () => ({ sessions: 1, messages: 1 }))

    await expect(runWatchImport({ changedPath: "/p/a.jsonl" })).rejects.toThrow("disk gone")
    // The next job still drains after a failure.
    await expect(runWatchImport({ changedPath: "/p/b.jsonl" })).resolves.toEqual({
      sessions: 1,
      messages: 1,
    })
    expect(importSessions).toHaveBeenCalledTimes(2)
  })

  it("re-scans ONLY the changed source when it has no per-file summary", async () => {
    detectSourceForPath.mockReturnValue(multiSessionSource("gemini-cli")) // no summarizeFile
    listSource.mockResolvedValue(
      listing([summary("g1", "/home/u/.gemini/tmp/a"), summary("g2", "/home/u/.gemini/tmp/b")])
    )
    await runWatchImport({ changedPath: "/home/u/.gemini/tmp/a", projectId: "proj" })

    expect(listSource).toHaveBeenCalledWith(expect.objectContaining({ id: "gemini-cli" }), input)
    expect(importSessions.mock.calls[0][0]).toHaveLength(2)
    expect(scanAllSources).not.toHaveBeenCalled()
  })

  it("re-imports only the sessions that moved since the last watch event", async () => {
    detectSourceForPath.mockReturnValue(multiSessionSource("opencode")) // no summarizeFile
    const changedPath = "/home/u/.local/share/opencode/opencode.db"
    // First event: nothing seen yet, so the whole store is imported.
    listSource.mockResolvedValue(
      listing([summary("s1", changedPath, 100), summary("s2", changedPath, 200)])
    )
    await runWatchImport({ changedPath })
    expect(importSessions.mock.calls[0][0]).toHaveLength(2)

    // Second event: only s2 moved — s1 is not re-parsed or re-persisted.
    listSource.mockResolvedValue(
      listing([summary("s1", changedPath, 100), summary("s2", changedPath, 300)])
    )
    await runWatchImport({ changedPath })
    expect(importSessions.mock.calls[1][0]).toEqual([
      expect.objectContaining({ originalSessionId: "s2" }),
    ])
  })

  it("tracks each session independently when an older sibling moves", async () => {
    detectSourceForPath.mockReturnValue(multiSessionSource("opencode"))
    const changedPath = "/home/u/.local/share/opencode/opencode.db"
    listSource.mockResolvedValue(
      listing([summary("older", changedPath, 100), summary("newer", changedPath, 1000)])
    )
    await runWatchImport({ changedPath })

    listSource.mockResolvedValue(
      listing([summary("older", changedPath, 200), summary("newer", changedPath, 1000)])
    )
    await runWatchImport({ changedPath })

    expect(importSessions.mock.calls[1][0]).toEqual([
      expect.objectContaining({ originalSessionId: "older" }),
    ])
  })

  it("re-imports a session when its timestamp moves backward", async () => {
    detectSourceForPath.mockReturnValue(multiSessionSource("opencode"))
    const changedPath = "/home/u/.local/share/opencode/opencode.db"
    listSource.mockResolvedValue(listing([summary("restored", changedPath, 500)]))
    await runWatchImport({ changedPath })

    listSource.mockResolvedValue(listing([summary("restored", changedPath, 100)]))
    await runWatchImport({ changedPath })

    expect(importSessions).toHaveBeenCalledTimes(2)
  })

  it("re-imports when message count changes at the same timestamp", async () => {
    detectSourceForPath.mockReturnValue(multiSessionSource("gemini-cli"))
    const changedPath = "/home/u/.gemini/tmp/a"
    listSource.mockResolvedValue(listing([summary("s1", changedPath, 100)]))
    await runWatchImport({ changedPath })

    listSource.mockResolvedValue(listing([{ ...summary("s1", changedPath, 100), messageCount: 2 }]))
    await runWatchImport({ changedPath })

    expect(importSessions).toHaveBeenCalledTimes(2)
  })

  it("uses a source content revision when timestamps and counts are unchanged", async () => {
    detectSourceForPath.mockReturnValue(multiSessionSource("opencode"))
    const changedPath = "/home/u/.local/share/opencode/opencode.db"
    listSource.mockResolvedValue(listing([summary("s1", changedPath, 100, "rev-a")]))
    await runWatchImport({ changedPath })

    listSource.mockResolvedValue(listing([summary("s1", changedPath, 100, "rev-b")]))
    await runWatchImport({ changedPath })

    expect(importSessions).toHaveBeenCalledTimes(2)
  })

  it("no-ops when nothing moved since the last watch event", async () => {
    detectSourceForPath.mockReturnValue(multiSessionSource("opencode"))
    const changedPath = "/home/u/.local/share/opencode/opencode.db"
    listSource.mockResolvedValue(listing([summary("s1", changedPath, 100)]))
    await runWatchImport({ changedPath })
    importSessions.mockClear()
    expect(await runWatchImport({ changedPath })).toEqual({ sessions: 0, messages: 0 })
    expect(importSessions).not.toHaveBeenCalled()
  })

  it("keeps a per-source watermark, so one source never gates another", async () => {
    const openPath = "/home/u/.local/share/opencode/opencode.db"
    detectSourceForPath.mockReturnValue(multiSessionSource("opencode"))
    listSource.mockResolvedValue(listing([summary("s1", openPath, 500)]))
    await runWatchImport({ changedPath: openPath })

    // A different source with older timestamps still imports in full.
    detectSourceForPath.mockReturnValue(multiSessionSource("gemini-cli"))
    listSource.mockResolvedValue(listing([summary("g1", "/home/u/.gemini/tmp/a", 10)]))
    importSessions.mockClear()
    await runWatchImport({ changedPath: "/home/u/.gemini/tmp/a" })
    expect(importSessions.mock.calls[0][0]).toHaveLength(1)
  })

  it("does not advance the watermark when every summary lacks a timestamp", async () => {
    detectSourceForPath.mockReturnValue(multiSessionSource("gemini-cli"))
    listSource.mockResolvedValue(listing([summary("g1", "/home/u/.gemini/tmp/a", 0)]))
    await runWatchImport({ changedPath: "/home/u/.gemini/tmp/a" })
    importSessions.mockClear()
    // Timestamp-less sources keep re-importing (idempotent) rather than
    // silently going dark after the first event.
    await runWatchImport({ changedPath: "/home/u/.gemini/tmp/a" })
    expect(importSessions.mock.calls[0][0]).toHaveLength(1)
  })

  it("retries changed sessions when persistence fails", async () => {
    detectSourceForPath.mockReturnValue(multiSessionSource("opencode"))
    const changedPath = "/home/u/.local/share/opencode/opencode.db"
    listSource.mockResolvedValue(listing([summary("s1", changedPath, 100)]))
    importSessions.mockRejectedValueOnce(new Error("db locked"))

    await expect(runWatchImport({ changedPath })).rejects.toThrow("db locked")
    await runWatchImport({ changedPath })

    expect(importSessions).toHaveBeenCalledTimes(2)
    expect(importSessions.mock.calls[1][0]).toEqual([
      expect.objectContaining({ originalSessionId: "s1" }),
    ])
  })

  it.each(["parse-failed", "empty-transcript"])(
    "retries a session whose import ended in %s, and only that one (EA91)",
    async (code) => {
      detectSourceForPath.mockReturnValue(multiSessionSource("opencode"))
      const changedPath = "/home/u/.local/share/opencode/opencode.db"
      const sessions = [summary("s1", changedPath, 100), summary("s2", changedPath, 100)]
      listSource.mockResolvedValue(listing(sessions))
      importSessions.mockResolvedValueOnce({
        sessions: 1,
        messages: 1,
        failures: [{ ref: sessions[0]!.ref, code }],
      })

      expect(await runWatchImport({ changedPath })).toMatchObject({ failureCount: 1 })
      await runWatchImport({ changedPath })

      expect(importSessions.mock.calls[1][0]).toEqual([sessions[0]!.ref])
    }
  )

  it("does not count sessions as imported when the import was cancelled part way", async () => {
    detectSourceForPath.mockReturnValue(multiSessionSource("opencode"))
    const changedPath = "/home/u/.local/share/opencode/opencode.db"
    listSource.mockResolvedValue(listing([summary("s1", changedPath, 100)]))
    importSessions.mockImplementationOnce(async () => {
      cancelAllWatchImports()
      return { sessions: 0, messages: 0 }
    })

    await runWatchImport({ changedPath })
    await runWatchImport({ changedPath })

    expect(importSessions).toHaveBeenCalledTimes(2)
  })

  it("imports the same revisions again for another workspace or account (EA91)", async () => {
    detectSourceForPath.mockReturnValue(multiSessionSource("opencode"))
    const changedPath = "/home/u/.local/share/opencode/opencode.db"
    listSource.mockResolvedValue(listing([summary("s1", changedPath, 100)]))

    await runWatchImport({ changedPath, projectId: "one" })
    await runWatchImport({ changedPath, projectId: "one" })
    expect(importSessions.mock.calls.map((call) => call[2])).toEqual(["one"])

    await runWatchImport({ changedPath, projectId: "two" })
    expect(importSessions.mock.calls.map((call) => call[2])).toEqual(["one", "two"])

    jest.mocked(activeDatabaseName).mockReturnValue("account-b")
    try {
      await runWatchImport({ changedPath, projectId: "two" })
    } finally {
      jest.mocked(activeDatabaseName).mockReturnValue("account-a")
    }
    expect(importSessions.mock.calls.map((call) => call[2])).toEqual(["one", "two", "two"])
  })

  it.each(["its own source's scan", "a full scan"])(
    "imports a session again when it comes back unchanged after %s missed it",
    async (scan) => {
      const source = multiSessionSource("opencode")
      detectSourceForPath.mockReturnValue(source)
      const changedPath = "/home/u/.local/share/opencode/opencode.db"
      const present = listing([summary("s1", changedPath, 100)])
      listSource.mockResolvedValue(present)
      await runWatchImport({ changedPath })

      listSource.mockResolvedValue(listing([]))
      getSessionSources.mockReturnValue([source])
      scanAllSources.mockResolvedValue({
        ...scanned([]),
        listings: new Map([["opencode", listing([])]]),
      })
      await runWatchImport(scan === "a full scan" ? {} : { changedPath })

      listSource.mockResolvedValue(present)
      await runWatchImport({ changedPath })
      expect(importSessions).toHaveBeenCalledTimes(2)
    }
  )

  it("no-ops when the changed source re-scan is empty", async () => {
    detectSourceForPath.mockReturnValue(multiSessionSource("gemini-cli"))
    listSource.mockResolvedValue(listing([]))
    expect(await runWatchImport({ changedPath: "/home/u/.gemini/tmp/a" })).toEqual({
      sessions: 0,
      messages: 0,
    })
    expect(importSessions).not.toHaveBeenCalled()
  })

  it("falls back to a full re-scan when the path matches no known root", async () => {
    detectSourceForPath.mockReturnValue(undefined)
    scanAllSources.mockResolvedValue(scanned([summary("a", "/p/a"), summary("b", "/p/b")]))
    await runWatchImport({ changedPath: "/somewhere/else.db" })
    expect(importSessions.mock.calls[0][0]).toHaveLength(2)
  })

  it("maps Claude Code subagent transcript events back to the parent session file (A04)", async () => {
    detectSourceForPath.mockReturnValue(perFileSource)
    await runWatchImport({
      changedPath: "/home/u/.claude/projects/enc/parent-1/subagents/agent-a.jsonl",
      projectId: "proj",
    })
    expect(importSessions).toHaveBeenCalledWith(
      [
        {
          sourceId: "claude-code",
          originalSessionId: "",
          locator: "/home/u/.claude/projects/enc/parent-1.jsonl",
        },
      ],
      input,
      "proj",
      { singleFile: true, signal: expect.any(AbortSignal) }
    )
  })

  it("cancels queued and aborts in-flight watch jobs immediately on cancelAllWatchImports (A11)", async () => {
    detectSourceForPath.mockReturnValue(perFileSource)
    let observedSignal: AbortSignal | undefined
    let releaseFirst!: () => void
    importSessions.mockImplementationOnce((_refs, _in, _proj, opts) => {
      observedSignal = opts?.signal
      return new Promise((resolve) => {
        releaseFirst = () => resolve({ sessions: 0, messages: 0 })
      })
    })
    const p1 = runWatchImport({ changedPath: "/p/a.jsonl" })
    await new Promise((r) => setTimeout(r, 0))
    const p2 = runWatchImport({ changedPath: "/p/b.jsonl" })
    cancelAllWatchImports()
    expect(observedSignal?.aborted).toBe(true)
    expect(await p2).toMatchObject({ sessions: 0, messages: 0, cancelled: true })
    releaseFirst()
    expect(await p1).toMatchObject({ cancelled: true })
    expect(importSessions).toHaveBeenCalledTimes(1)
  })
})

describe("collectWatchRoots", () => {
  it("unions and dedupes scan roots across sources", async () => {
    getSessionSources.mockReturnValue([
      { scanRoots: () => ["/home/u/.claude/projects"] },
      { scanRoots: () => ["/home/u/.codex/sessions", "/home/u/.claude/projects"] },
      { scanRoots: () => [] },
    ])
    const roots = await collectWatchRoots()
    expect(roots.sort()).toEqual(["/home/u/.claude/projects", "/home/u/.codex/sessions"])
  })
})
