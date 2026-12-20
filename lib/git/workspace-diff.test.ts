import { readWorkspaceDiff, readTurnDiff, type WorkspaceDiffReaderDeps } from "./workspace-diff"
import type { CodeAdoptionFile, CodeAdoptionTurnRow } from "@/lib/code-adoption/types"
import type { GitDiff, GitFileChange, GitStatus } from "@cognia/plugin-contract/types/git/index"

function change(path: string, staged: boolean): GitFileChange {
  return { path, origPath: null, status: "modified", staged, group: staged ? "staged" : "changes" }
}

function status(partial: Partial<GitStatus>): GitStatus {
  return {
    branch: "dev",
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    changes: [],
    merge: [],
    isRebasing: false,
    isMerging: false,
    ...partial,
  }
}

function diff(path: string, patches: string[], isBinary = false): GitDiff {
  return {
    path,
    oldContent: "",
    newContent: "",
    isBinary,
    language: null,
    hunks: patches.map((patch, index) => ({
      header: `@@ -${index + 1} +${index + 1} @@`,
      oldStart: index + 1,
      oldLines: 1,
      newStart: index + 1,
      newLines: 1,
      patch,
      lines: [],
    })),
  }
}

function deps(overrides: Partial<WorkspaceDiffReaderDeps> = {}): WorkspaceDiffReaderDeps {
  return {
    isRepo: jest.fn(async () => true),
    status: jest.fn(async () => status({})),
    diffFile: jest.fn(async (_repo, path) => diff(path, [])),
    ...overrides,
  }
}

function turn(
  files: Pick<CodeAdoptionFile, "path" | "origin" | "taskWorkspaceRunId">[]
): CodeAdoptionTurnRow {
  return {
    id: "s:1",
    sessionId: "s",
    runId: 1,
    agentKind: "in-app",
    model: null,
    ts: 0,
    totalAdded: 0,
    totalRemoved: 0,
    totalFiles: files.length,
    workspaceRoot: "/repo",
    measurement: "taskWorkspace",
    taskWorkspaceRunId: "r",
    truncated: false,
    files: files.map((file) => ({ ...file, added: 0, removed: 0, isNew: false, hunks: [] })),
  }
}

describe("readWorkspaceDiff", () => {
  it.each([99, 100, 101, 900])(
    "checks %i characters against the budget before adding the truncation marker",
    async (length) => {
      const d = deps({
        status: async () => status({ changes: [change("x", false)] }),
        diffFile: async () => diff("x", ["x".repeat(length - 4)]),
      })
      const snapshot = await readWorkspaceDiff("/repo", { deps: d, maxChars: 100 })
      expect(snapshot.truncated).toBe(length > 100)
    }
  )

  it("stops requesting diffs once the character budget is spent", async () => {
    const d = deps({
      status: async () =>
        status({ changes: Array.from({ length: 1000 }, (_, i) => change(`${i}.ts`, false)) }),
      diffFile: jest.fn(async () => diff("x", ["x".repeat(4000)])),
    })
    const snapshot = await readWorkspaceDiff("/repo", { deps: d })
    expect(d.diffFile).toHaveBeenCalledTimes(10)
    expect(snapshot).toMatchObject({ truncated: true, fileCount: 10, omittedFiles: 990 })
  })

  it("reads only this turn's changes, preferring known agent changes and preserving attribution", async () => {
    const record = turn([])
    record.origin = { kind: "remote", hostId: "owner" }
    record.capturedFiles = turn([
      { path: "earlier.ts", origin: "user" },
      { path: "unknown.ts", origin: "unknown" },
      { path: "changed.ts", origin: "agent" },
      { path: ".env", origin: "agent" },
    ]).files
    const read = jest.fn(async (_run: string, path: string) => `+${path}`)
    const snapshot = await readTurnDiff(record, { read })
    expect(read.mock.calls.map(([, path]) => path)).toEqual(["changed.ts", "unknown.ts"])
    expect(read).toHaveBeenCalledWith("r", "changed.ts", false, record.origin)
    expect(snapshot.text).not.toContain("earlier.ts")
    expect(snapshot.text).toContain("unknown.ts (unknown)")
    expect(snapshot).toMatchObject({ fileCount: 2, omittedFiles: 2 })
  })

  it("keeps available hunks when one turn-specific read fails", async () => {
    const record = turn([
      { path: "a", origin: "agent" },
      { path: "b", origin: "agent" },
    ])
    const snapshot = await readTurnDiff(record, {
      read: async (_run, path) => {
        if (path === "a") throw new Error("lost")
        return "+ok"
      },
    })
    expect(snapshot.text).toContain("+ok")
    expect(snapshot).toMatchObject({ fileCount: 1, omittedFiles: 1, readErrors: 1 })
  })

  it("stops reading a settled turn on cancellation, including a stalled first read", async () => {
    const controller = new AbortController()
    const read = jest.fn(() => new Promise<string>(() => {}))
    const pending = readTurnDiff(turn([{ path: "a" }, { path: "b" }]), {
      signal: controller.signal,
      read,
    })
    controller.abort(new Error("cancelled"))
    await expect(pending).rejects.toThrow("cancelled")
    expect(read).toHaveBeenCalledTimes(1)
  })

  it("stops at the turn's budget without requesting the remaining paths", async () => {
    const record = turn(Array.from({ length: 1000 }, (_, index) => ({ path: String(index) })))
    const read = jest.fn(async () => "x".repeat(4000))
    const snapshot = await readTurnDiff(record, { read })
    expect(read).toHaveBeenCalledTimes(10)
    expect(snapshot).toMatchObject({ truncated: true, fileCount: 10, omittedFiles: 990 })
  })

  it("keeps separate roots distinct without guessing where an unbound path came from", async () => {
    const record = turn([
      { path: "a.ts", taskWorkspaceRunId: "r" },
      { path: "a.ts", taskWorkspaceRunId: "other-run" },
      { path: "unbound.ts" },
    ])
    record.taskWorkspaceRuns = [
      { runId: "r", workspaceRoot: "/repo", origin: { kind: "local" } },
      { runId: "other-run", workspaceRoot: "/other", origin: { kind: "remote", hostId: "other" } },
    ]
    const read = jest.fn(async () => "+a")
    const snapshot = await readTurnDiff(record, { read })
    expect(read).toHaveBeenCalledTimes(2)
    expect(read).toHaveBeenLastCalledWith("other-run", "a.ts", false, {
      kind: "remote",
      hostId: "other",
    })
    expect(snapshot.text).toContain("root 1/a.ts")
    expect(snapshot.text).toContain("root 2/a.ts")
    expect(snapshot.text).not.toContain("other-run")
    expect(snapshot).toMatchObject({ omittedFiles: 1 })
  })

  it("answers empty outside a repository without reading status", async () => {
    const d = deps({ isRepo: jest.fn(async () => false) })
    await expect(readWorkspaceDiff("/repo", { deps: d })).resolves.toEqual({
      text: "",
      fileCount: 0,
      truncated: false,
    })
    expect(d.status).not.toHaveBeenCalled()
  })

  it("answers empty for a blank path", async () => {
    const d = deps()
    await expect(readWorkspaceDiff("   ", { deps: d })).resolves.toMatchObject({ text: "" })
    expect(d.isRepo).not.toHaveBeenCalled()
  })

  it("joins the hunks of every changed path, staged and unstaged labelled apart", async () => {
    const d = deps({
      status: jest.fn(async () =>
        status({
          staged: [change("a.ts", true)],
          changes: [change("a.ts", false), change("b.ts", false)],
        })
      ),
      diffFile: jest.fn(async (_repo, path, staged) =>
        diff(path, [`--- ${path} ${staged ? "index" : "tree"}`])
      ),
    })
    const snapshot = await readWorkspaceDiff("/repo", { deps: d })
    expect(snapshot.fileCount).toBe(2)
    expect(snapshot.truncated).toBe(false)
    expect(snapshot.text).toContain("# a.ts (staged)\n--- a.ts index")
    expect(snapshot.text).toContain("# a.ts\n--- a.ts tree")
    expect(snapshot.text).toContain("# b.ts\n--- b.ts tree")
    expect(d.diffFile).toHaveBeenCalledTimes(3)
  })

  it("skips binary files and paths with no hunks", async () => {
    const d = deps({
      status: jest.fn(async () =>
        status({ changes: [change("img.png", false), change("x.ts", false)] })
      ),
      diffFile: jest.fn(async (_repo, path) =>
        path === "img.png" ? diff(path, ["binary"], true) : diff(path, [])
      ),
    })
    await expect(readWorkspaceDiff("/repo", { deps: d })).resolves.toMatchObject({
      text: "",
      fileCount: 0,
    })
  })

  it("forwards origPath when reading staged rename diffs", async () => {
    const renamed: GitFileChange = {
      path: "after.ts",
      origPath: "before.ts",
      status: "renamed",
      staged: true,
      group: "staged",
    }
    const d = deps({
      status: jest.fn(async () => status({ staged: [renamed] })),
      diffFile: jest.fn(async (_repo, path) => diff(path, ["--- before.ts\n+++ after.ts"])),
    })
    const snapshot = await readWorkspaceDiff("/repo", { deps: d })
    expect(snapshot.fileCount).toBe(1)
    expect(d.diffFile).toHaveBeenCalledWith("/repo", "after.ts", true, { origPath: "before.ts" })
  })

  it("clamps to the budget and says so", async () => {
    const d = deps({
      status: jest.fn(async () => status({ changes: [change("big.ts", false)] })),
      diffFile: jest.fn(async (_repo, path) => diff(path, ["x".repeat(500)])),
    })
    const snapshot = await readWorkspaceDiff("/repo", { deps: d, maxChars: 100 })
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.text.length).toBeLessThan(200)
    expect(snapshot.text).toContain("truncated")
  })
})
