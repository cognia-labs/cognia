import { readFileSync } from "node:fs"
import { join } from "node:path"

const isTauriMock = jest.fn()
const isCapacitorMock = jest.fn()
const hasWebCompanionTargetMock = jest.fn()
const callMock = jest.fn()
const subscribeMock = jest.fn()

// The worktree hooks run on the Host (F33): the renderer never fires them.
const fireAgentHookMock = jest.fn(async () => null)
jest.mock("@/lib/ai/agent/external/agent-hooks", () => ({
  fireAgentHook: (...args: unknown[]) => fireAgentHookMock(...(args as [])),
}))

jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isTauri: () => isTauriMock(),
  isCapacitor: () => isCapacitorMock(),
  // `hasHostRuntime()` resolves the host PROFILE, which reads the platform, so
  // this mock has to answer consistently with the flags above. A partial mock
  // left `detectPlatform` undefined and the profile resolver threw.
  detectPlatform: () =>
    (globalThis as Record<string, unknown>).__COGNIA_HEADLESS__
      ? "headless"
      : isTauriMock()
        ? "tauri"
        : isCapacitorMock()
          ? "mobile"
          : "web",
}))

jest.mock("@/lib/platform/web-companion", () => ({
  hasWebCompanionTarget: () => hasWebCompanionTargetMock(),
}))

jest.mock("@/lib/tauri", () => ({
  isTauri: () => isTauriMock(),
  transport: {
    call: (...args: unknown[]) => callMock(...args),
    subscribe: (...args: unknown[]) => subscribeMock(...args),
  },
}))

import {
  gitCommitSignature,
  gitIdentityReport,
  gitLfsInstall,
  gitLfsPull,
  gitLfsStatus,
  gitPushCheck,
  gitSigningTest,
  gitSubmodules,
  gitSubmoduleUpdate,
  gitBranches,
  gitCheckoutBranch,
  gitCherryPick,
  gitClone,
  gitCloneGuarded,
  gitCommit,
  gitCommitFiles,
  gitConflicts,
  gitCreateBranch,
  gitCreateTag,
  gitDeleteBranch,
  gitDeleteTag,
  gitDiffCommit,
  gitDiffFile,
  gitDiffStagedAll,
  gitDiffRefsFile,
  gitDiffRefsFiles,
  gitDiscard,
  gitDiscardAll,
  gitReadBlobAtRef,
  gitFetch,
  gitFileHistory,
  gitBlame,
  gitIgnoreAdd,
  gitIdentity,
  gitInit,
  gitIsRepo,
  gitLog,
  gitMerge,
  gitMergeAbort,
  gitInteractiveRebase,
  gitPull,
  gitPush,
  gitPushTag,
  gitRecoveryList,
  gitReflog,
  gitRebase,
  gitRebaseCommits,
  gitRefs,
  gitRemoteAdd,
  gitRemoteRemove,
  gitRemotes,
  gitRenameBranch,
  gitRepoState,
  gitReset,
  gitRestore,
  gitRevert,
  gitResolveConflict,
  gitSequencerAbort,
  gitSequencerContinue,
  gitSetIdentity,
  gitStage,
  gitStashApply,
  gitStashDrop,
  gitStashList,
  gitStashPop,
  gitStashPush,
  gitStatus,
  gitSync,
  gitTags,
  gitUnstage,
  gitWatchStart,
  gitWatchStop,
  gitWorktreeAdd,
  gitWorktreeCommit,
  gitWorktreeList,
  gitWorktreePrune,
  gitWorktreeRemove,
  hasGitBridge,
  isSourceControlUiAvailable,
  gitWorkspaceList,
  runGitUserAction,
  sourceControlHref,
} from "./commands"
import { EMPTY_REPO_STATE, EMPTY_STATUS } from "@cognia/plugin-contract/types/git/index"
import { gitTargetFromPluginCache, gitTargetFromRemote } from "./target"

beforeEach(() => {
  isTauriMock.mockReset()
  isCapacitorMock.mockReset()
  hasWebCompanionTargetMock.mockReset()
  isCapacitorMock.mockReturnValue(false)
  hasWebCompanionTargetMock.mockReturnValue(false)
  callMock.mockReset()
  subscribeMock.mockReset()
})

describe("when no git bridge is available (plain unpaired browser)", () => {
  beforeEach(() => isTauriMock.mockReturnValue(false))

  it("reads are empty, without calling the transport", async () => {
    expect(await gitIsRepo("/r")).toBe(false)
    expect(await gitRepoState("/r")).toBe(EMPTY_REPO_STATE)
    expect(await gitStatus("/r")).toBe(EMPTY_STATUS)
    expect(await gitBranches("/r")).toEqual([])
    expect(await gitStashList("/r")).toEqual([])
    expect(await gitConflicts("/r")).toEqual([])
    expect(await gitLog("/r", 10, 0)).toEqual([])
    expect(await gitFileHistory("/r", "a", 10)).toEqual([])
    expect((await gitDiffFile("/r", "a.ts", false)).hunks).toEqual([])
    expect((await gitDiffCommit("/r", "abc", "a.ts")).hunks).toEqual([])
    expect(await gitCommitFiles("/r", "abc")).toEqual([])
    expect(await gitDiffRefsFiles("/r", "main", "feature")).toEqual([])
    expect((await gitDiffRefsFile("/r", "main", "feature", "a.ts")).hunks).toEqual([])
    expect(await gitDiffStagedAll("/r")).toBe("")
    expect(await gitRefs("/r")).toEqual([])
    expect(await gitBlame("/r", "a.ts")).toEqual([])
    expect(await gitRemotes("/r")).toEqual([])
    expect(await gitTags("/r")).toEqual([])
    expect(await gitWorktreeList("/r")).toEqual([])
    expect(await gitRebaseCommits("/r", "main")).toEqual([])
    expect(await gitRecoveryList("/r")).toEqual([])
    expect(await gitReflog("/r", 10)).toEqual([])
    await gitWatchStart("/r")
    await gitWatchStop("/r")
    expect(callMock).not.toHaveBeenCalled()
  })

  // A write that quietly does nothing reads as a write that worked, and the
  // next step of a chain is then taken on it.
  it.each<[string, () => Promise<unknown>]>([
    ["stage", () => gitStage("/r", ["a"])],
    ["unstage", () => gitUnstage("/r", ["a"])],
    ["discard", () => gitDiscard("/r", ["a"])],
    ["discard all", () => gitDiscardAll("/r", true)],
    ["commit", () => gitCommit("/r", "m", false, false)],
    ["sync", () => gitSync("/r")],
    ["worktree commit", () => gitWorktreeCommit("/wt", "m")],
    ["worktree add", () => gitWorktreeAdd("/r", "/wt", "agent/x")],
    ["worktree remove", () => gitWorktreeRemove("/r", "/wt", true, "agent/x")],
    ["worktree prune", () => gitWorktreePrune("/r")],
    ["checkout", () => gitCheckoutBranch("/r", "feature")],
    ["create branch", () => gitCreateBranch("/r", "feature", true)],
    ["delete branch", () => gitDeleteBranch("/r", "feature", true)],
    ["rename branch", () => gitRenameBranch("/r", "renamed")],
    ["fetch", () => gitFetch("/r")],
    ["pull", () => gitPull("/r")],
    ["push", () => gitPush("/r")],
    ["add remote", () => gitRemoteAdd("/r", "origin", "https://example.test/repo.git")],
    ["remove remote", () => gitRemoteRemove("/r", "origin")],
    ["create tag", () => gitCreateTag("/r", "v1")],
    ["delete tag", () => gitDeleteTag("/r", "v1")],
    ["push tag", () => gitPushTag("/r", "v1", "origin")],
    ["reset", () => gitReset("/r", "mixed", "HEAD")],
    ["restore", () => gitRestore("/r", ["a.ts"])],
    ["stash push", () => gitStashPush("/r")],
    ["stash pop", () => gitStashPop("/r", 0)],
    ["stash apply", () => gitStashApply("/r", 0)],
    ["stash drop", () => gitStashDrop("/r", 0)],
    ["ignore", () => gitIgnoreAdd("/r", "tmp.log")],
    ["resolve", () => gitResolveConflict("/r", "a.ts", { side: "ours" })],
    ["init", () => gitInit("/r")],
    ["merge", () => gitMerge("/r", "feature")],
    ["abort a merge", () => gitMergeAbort("/r")],
    ["rebase", () => gitRebase("/r", "main")],
    ["cherry-pick", () => gitCherryPick("/r", "abc")],
    ["revert", () => gitRevert("/r", "abc")],
    ["continue", () => gitSequencerContinue("/r")],
    ["abort", () => gitSequencerAbort("/r")],
    ["interactive rebase", () => gitInteractiveRebase("/r", "main", [])],
  ])("refuses to %s", async (_name, write) => {
    await expect(write()).rejects.toThrow("needs a Git bridge")
    expect(callMock).not.toHaveBeenCalled()
  })
})

describe("when on a companion transport (Capacitor / paired web)", () => {
  beforeEach(() => {
    isTauriMock.mockReturnValue(false)
    isCapacitorMock.mockReturnValue(true)
    callMock.mockResolvedValue(undefined)
  })

  it("reads and writes go through the transport", async () => {
    const target = gitTargetFromRemote("workspace-a", "packages/app")
    callMock.mockResolvedValueOnce(true)
    expect(await gitIsRepo(target)).toBe(true)
    expect(callMock).toHaveBeenCalledWith("git_is_repo", {
      workspaceId: "workspace-a",
      relativePath: "packages/app",
    })

    callMock.mockResolvedValueOnce({
      token: "lease-a",
      operations: ["git_stage"],
      expiresAt: Date.now() + 120_000,
    })
    callMock.mockResolvedValueOnce(undefined)
    await runGitUserAction("git_stage", () => gitStage(target, ["a.ts"]))
    expect(callMock).toHaveBeenCalledWith("host_admin_lease_issue", {
      operations: ["git_stage"],
      ttlSeconds: 120,
    })
    expect(callMock).toHaveBeenCalledWith("git_stage", {
      workspaceId: "workspace-a",
      relativePath: "packages/app",
      paths: ["a.ts"],
      hunkPatch: null,
      adminLease: "lease-a",
    })
  })

  it("refuses absolute host paths on companion transports", async () => {
    await expect(gitStatus("/Users/host/private/repo")).rejects.toThrow("opaque workspace target")
    expect(callMock).not.toHaveBeenCalled()
  })

  it("clones guarded repositories through a logical plugin cache ref", async () => {
    const target = gitTargetFromPluginCache("docs-plugin", ["github.com", "openai", "codex"])
    callMock.mockResolvedValueOnce({
      kind: "plugin-cache",
      pluginId: "docs-plugin",
      segments: ["github.com", "openai", "codex"],
    })

    await expect(
      gitCloneGuarded("https://github.com/openai/codex.git", target, {
        allowedHosts: ["github.com"],
        checkoutRef: "v2",
      })
    ).resolves.toBe(target)
    expect(callMock).toHaveBeenCalledWith("git_clone_guarded", {
      remoteUrl: "https://github.com/openai/codex.git",
      guards: { allowedHosts: ["github.com"], checkoutRef: "v2" },
      workspaceRef: {
        kind: "plugin-cache",
        pluginId: "docs-plugin",
        segments: ["github.com", "openai", "codex"],
      },
    })
  })

  it("the fs watcher stays Tauri-only", async () => {
    await gitWatchStart("/r")
    await gitWatchStop("/r")
    expect(callMock).not.toHaveBeenCalled()
  })

  it("hasGitBridge reflects the web-companion pairing too", () => {
    isCapacitorMock.mockReturnValue(false)
    expect(hasGitBridge()).toBe(false)
    hasWebCompanionTargetMock.mockReturnValue(true)
    expect(hasGitBridge()).toBe(true)
  })

  it("isSourceControlUiAvailable stays desktop-only, narrower than hasGitBridge", () => {
    // The seam can reach git over a web-companion...
    isTauriMock.mockReturnValue(false)
    hasWebCompanionTargetMock.mockReturnValue(true)
    expect(hasGitBridge()).toBe(true)
    // ...but the panel/chip UI is not offered off the desktop.
    expect(isSourceControlUiAvailable()).toBe(false)
    // On Tauri desktop both are live.
    isTauriMock.mockReturnValue(true)
    expect(isSourceControlUiAvailable()).toBe(true)
  })
})

describe("when in Tauri", () => {
  beforeEach(() => {
    isTauriMock.mockReturnValue(true)
    callMock.mockResolvedValue(undefined)
  })

  it("reads call the right commands", async () => {
    callMock.mockResolvedValueOnce(true)
    await gitIsRepo("/r")
    expect(callMock).toHaveBeenCalledWith("git_is_repo", { repoPath: "/r" })

    callMock.mockResolvedValueOnce({ samples: [] })
    await gitStatus("/r")
    expect(callMock).toHaveBeenCalledWith("git_status", { repoPath: "/r" })

    callMock.mockResolvedValueOnce([])
    await gitLog("/r", 50, 10)
    expect(callMock).toHaveBeenCalledWith("git_log", { repoPath: "/r", maxCount: 50, skip: 10 })

    callMock.mockResolvedValueOnce([])
    await gitFileHistory("/r", "a.ts", 20)
    expect(callMock).toHaveBeenCalledWith("git_file_history", {
      repoPath: "/r",
      path: "a.ts",
      maxCount: 20,
    })
  })

  it("covers the extended read and history command surface", async () => {
    const diff = { path: "a.ts", oldContent: "", newContent: "", hunks: [], isBinary: false }
    callMock.mockResolvedValueOnce(diff)
    expect((await gitDiffCommit("/r", "abc", "a.ts")).language).toBe("typescript")
    await gitCommitFiles("/r", "abc")
    await gitDiffStagedAll("/r")
    await gitRefs("/r")
    await gitBlame("/r", "a.ts", "HEAD")
    await gitBlame("/r", "a.ts")
    await gitRemotes("/r")
    await gitTags("/r")
    expect(callMock).toHaveBeenCalledWith("git_diff_commit", {
      repoPath: "/r",
      sha: "abc",
      path: "a.ts",
    })
    expect(callMock).toHaveBeenCalledWith("git_blame", {
      repoPath: "/r",
      path: "a.ts",
      rev: "HEAD",
    })
  })

  it("covers remote, tag, restore, and sequencer command surfaces", async () => {
    await gitRemoteAdd("/r", "upstream", "https://example.test/repo.git")
    await gitRemoteRemove("/r", "upstream")
    await gitCreateTag("/r", "v1", "release", "HEAD")
    await gitCreateTag("/r", "v2")
    await gitDeleteTag("/r", "v1")
    await gitPushTag("/r", "v1", "upstream")
    await gitReset("/r", "mixed", "HEAD~1")
    await gitRestore("/r", ["a.ts"], { staged: true, source: "HEAD" })
    await gitRestore("/r", ["b.ts"])
    await gitRebase("/r", "main")
    await gitCherryPick("/r", "abc")
    await gitRevert("/r", "def")
    await gitSequencerContinue("/r")
    await gitSequencerAbort("/r")
    await gitRebaseCommits("/r", "main")
    await gitInteractiveRebase("/r", "main", [{ action: "pick", sha: "abc" }])

    expect(callMock).toHaveBeenCalledWith("git_create_tag", {
      repoPath: "/r",
      name: "v1",
      message: "release",
      target: "HEAD",
    })
    expect(callMock).toHaveBeenCalledWith("git_restore", {
      repoPath: "/r",
      paths: ["a.ts"],
      staged: true,
      worktree: false,
      source: "HEAD",
    })
    // Unstaged restores replace the working copy and leave the index alone.
    expect(callMock).toHaveBeenCalledWith("git_restore", {
      repoPath: "/r",
      paths: ["b.ts"],
      staged: false,
      worktree: true,
      source: null,
    })
    expect(callMock).toHaveBeenCalledWith("git_push_tag", {
      repoPath: "/r",
      remote: "upstream",
      name: "v1",
    })
    expect(callMock).toHaveBeenCalledWith("git_interactive_rebase", {
      repoPath: "/r",
      base: "main",
      entries: [{ action: "pick", sha: "abc" }],
    })
  })

  it("gitDiffFile injects a resolved language", async () => {
    callMock.mockResolvedValueOnce({
      path: "src/a.ts",
      oldContent: "",
      newContent: "",
      hunks: [],
      isBinary: false,
    })
    const diff = await gitDiffFile("/r", "src/a.ts", true)
    expect(callMock).toHaveBeenCalledWith("git_diff_file", {
      repoPath: "/r",
      path: "src/a.ts",
      staged: true,
    })
    expect(diff.language).toBe("typescript")
  })

  it("stage routes whole-file vs hunk patch", async () => {
    await gitStage("/r", ["a.ts"])
    expect(callMock).toHaveBeenCalledWith("git_stage", {
      repoPath: "/r",
      paths: ["a.ts"],
      hunkPatch: null,
    })
    await gitStage("/r", [], "PATCH")
    expect(callMock).toHaveBeenCalledWith("git_stage", {
      repoPath: "/r",
      paths: [],
      hunkPatch: "PATCH",
    })
  })

  it("unstage / discard / discardAll", async () => {
    await gitUnstage("/r", ["a"], "P")
    expect(callMock).toHaveBeenCalledWith("git_unstage", {
      repoPath: "/r",
      paths: ["a"],
      hunkPatch: "P",
    })
    await gitDiscard("/r", ["a"])
    expect(callMock).toHaveBeenCalledWith("git_discard", {
      repoPath: "/r",
      paths: ["a"],
      hunkPatch: null,
    })
    await gitDiscardAll("/r", true)
    expect(callMock).toHaveBeenCalledWith("git_discard_all", {
      repoPath: "/r",
      includeUntracked: true,
    })
  })

  it("commit passes flags", async () => {
    callMock.mockResolvedValueOnce("deadbeef")
    const sha = await gitCommit("/r", "msg", true, true)
    expect(callMock).toHaveBeenCalledWith("git_commit", {
      repoPath: "/r",
      message: "msg",
      amend: true,
      signoff: true,
    })
    expect(sha).toBe("deadbeef")
  })

  it("branch ops", async () => {
    await gitCheckoutBranch("/r", "feat")
    expect(callMock).toHaveBeenCalledWith("git_checkout_branch", { repoPath: "/r", name: "feat" })
    await gitCreateBranch("/r", "feat", true, "main")
    expect(callMock).toHaveBeenCalledWith("git_create_branch", {
      repoPath: "/r",
      name: "feat",
      checkout: true,
      from: "main",
    })
    await gitDeleteBranch("/r", "feat", true)
    expect(callMock).toHaveBeenCalledWith("git_delete_branch", {
      repoPath: "/r",
      name: "feat",
      force: true,
    })
    await gitRenameBranch("/r", "new", "old")
    expect(callMock).toHaveBeenCalledWith("git_rename_branch", {
      repoPath: "/r",
      old: "old",
      newName: "new",
    })
  })

  it("hands the hook context to the Host, which reports the operation (F33)", async () => {
    fireAgentHookMock.mockClear()
    await gitWorktreeAdd("/r", "/wt", "agent/b", "HEAD", {
      source: "worktree-panel",
      sessionId: "s1",
      ownerType: "user",
    })
    expect(callMock).toHaveBeenLastCalledWith("git_worktree_add", {
      repoPath: "/r",
      path: "/wt",
      branch: "agent/b",
      baseRef: "HEAD",
      hookContext: { source: "worktree-panel", sessionId: "s1", ownerType: "user" },
    })
    await gitWorktreeRemove("/r", "/wt", true, "agent/b", { reason: "cleanup" })
    expect(callMock).toHaveBeenLastCalledWith("git_worktree_remove", {
      repoPath: "/r",
      path: "/wt",
      force: true,
      deleteBranch: "agent/b",
      hookContext: { reason: "cleanup" },
    })
    // A paired client's operation carries the same context to its Host.
    isTauriMock.mockReturnValue(false)
    hasWebCompanionTargetMock.mockReturnValue(true)
    try {
      await gitWorktreeAdd(gitTargetFromRemote("w1"), "wt", "b", undefined, {
        source: "worktree-panel",
      })
      expect(callMock).toHaveBeenLastCalledWith(
        "git_worktree_add",
        expect.objectContaining({ hookContext: { source: "worktree-panel" } })
      )
    } finally {
      isTauriMock.mockReturnValue(true)
      hasWebCompanionTargetMock.mockReturnValue(false)
    }
    // The renderer fires neither event itself, so nothing reports twice.
    expect(fireAgentHookMock).not.toHaveBeenCalled()
  })

  it("worktree ops pass null defaults", async () => {
    await gitWorktreeAdd("/r", "/wt", "agent/run/alice/t1")
    expect(callMock).toHaveBeenCalledWith("git_worktree_add", {
      repoPath: "/r",
      path: "/wt",
      branch: "agent/run/alice/t1",
      baseRef: null,
    })
    await gitWorktreeAdd("/r", "/wt", "agent/b", "HEAD")
    expect(callMock).toHaveBeenCalledWith("git_worktree_add", {
      repoPath: "/r",
      path: "/wt",
      branch: "agent/b",
      baseRef: "HEAD",
    })
    await gitWorktreeRemove("/r", "/wt", true, "agent/b")
    expect(callMock).toHaveBeenCalledWith("git_worktree_remove", {
      repoPath: "/r",
      path: "/wt",
      force: true,
      deleteBranch: "agent/b",
    })
    await gitWorktreeRemove("/r", "/wt", false)
    expect(callMock).toHaveBeenCalledWith("git_worktree_remove", {
      repoPath: "/r",
      path: "/wt",
      force: false,
      deleteBranch: null,
    })
    callMock.mockResolvedValueOnce([
      {
        path: "/r",
        branch: "main",
        head: "abc",
        locked: false,
        lockReason: null,
        prunable: false,
        pruneReason: null,
        isMain: true,
      },
    ])
    const wts = await gitWorktreeList("/r")
    expect(callMock).toHaveBeenCalledWith("git_worktree_list", { repoPath: "/r" })
    expect(wts[0]?.isMain).toBe(true)

    callMock.mockResolvedValueOnce("sha123")
    const sha = await gitWorktreeCommit("/wt", "agent work")
    expect(callMock).toHaveBeenCalledWith("git_worktree_commit", {
      worktreePath: "/wt",
      message: "agent work",
    })
    expect(sha).toBe("sha123")

    await gitWorktreePrune("/r")
    expect(callMock).toHaveBeenCalledWith("git_worktree_prune", { repoPath: "/r" })
  })

  it("network ops", async () => {
    await gitFetch("/r", "origin", false, "a".repeat(40))
    expect(callMock).toHaveBeenCalledWith("git_fetch", {
      repoPath: "/r",
      remote: "origin",
      prune: false,
      refspec: "a".repeat(40),
    })
    await gitFetch("/r", "origin", true)
    expect(callMock).toHaveBeenCalledWith("git_fetch", {
      repoPath: "/r",
      remote: "origin",
      prune: true,
    })
    await gitFetch("/r", "origin", false, "refs/pull/7/head", { token: "ghs_x" })
    expect(callMock).toHaveBeenCalledWith("git_fetch", {
      repoPath: "/r",
      remote: "origin",
      prune: false,
      refspec: "refs/pull/7/head",
      token: "ghs_x",
    })
    // A credential never fetches "everything".
    await expect(gitFetch("/r", "origin", false, undefined, { token: "ghs_x" })).rejects.toThrow(
      "names the ref"
    )
    await gitPull("/r", { rebase: true })
    expect(callMock).toHaveBeenCalledWith("git_pull", {
      repoPath: "/r",
      remote: null,
      branch: null,
      rebase: true,
    })
    await gitPush("/r", { setUpstream: true, branch: "main", remote: "origin" })
    expect(callMock).toHaveBeenCalledWith("git_push", {
      repoPath: "/r",
      remote: "origin",
      branch: "main",
      setUpstream: true,
      forceWithLease: false,
    })
    callMock.mockResolvedValueOnce({ ahead: 1, behind: 2 })
    expect(await gitSync("/r")).toEqual({ ahead: 1, behind: 2 })
  })

  it("stash ops", async () => {
    await gitStashPush("/r", { message: "wip", includeUntracked: true })
    expect(callMock).toHaveBeenCalledWith("git_stash_push", {
      repoPath: "/r",
      message: "wip",
      includeUntracked: true,
      keepIndex: false,
    })
    await gitStashPop("/r", 0)
    expect(callMock).toHaveBeenCalledWith("git_stash_pop", { repoPath: "/r", index: 0 })
    await gitStashApply("/r", 1)
    expect(callMock).toHaveBeenCalledWith("git_stash_apply", { repoPath: "/r", index: 1 })
    await gitStashDrop("/r", 2)
    expect(callMock).toHaveBeenCalledWith("git_stash_drop", { repoPath: "/r", index: 2 })
  })

  it("conflict resolution + abort + watcher", async () => {
    await gitResolveConflict("/r", "a", { side: "ours" })
    expect(callMock).toHaveBeenCalledWith("git_resolve_conflict", {
      repoPath: "/r",
      path: "a",
      mergedContent: null,
      side: "ours",
    })
    await gitResolveConflict("/r", "a", { mergedContent: "merged" })
    expect(callMock).toHaveBeenCalledWith("git_resolve_conflict", {
      repoPath: "/r",
      path: "a",
      mergedContent: "merged",
      side: null,
    })
    await gitInit("/dir")
    expect(callMock).toHaveBeenCalledWith("git_init", { path: "/dir" })
    callMock.mockResolvedValueOnce("/work/cloned")
    await expect(gitClone("https://example.com/team/repo.git", "/work/cloned")).resolves.toBe(
      "/work/cloned"
    )
    expect(callMock).toHaveBeenCalledWith("git_clone", {
      remoteUrl: "https://example.com/team/repo.git",
      destination: "/work/cloned",
    })
    callMock.mockResolvedValueOnce({ name: "Cognia Developer", email: "developer@example.com" })
    await expect(gitIdentity("/work/cloned")).resolves.toEqual({
      name: "Cognia Developer",
      email: "developer@example.com",
    })
    expect(callMock).toHaveBeenCalledWith("git_identity", { repoPath: "/work/cloned" })
    await gitSetIdentity("/work/cloned", "Cognia Developer", "developer@example.com", true)
    expect(callMock).toHaveBeenCalledWith("git_set_identity", {
      repoPath: "/work/cloned",
      name: "Cognia Developer",
      email: "developer@example.com",
      global: true,
    })
    callMock.mockResolvedValueOnce([])
    await gitDiffRefsFiles("/r", "main", "feature")
    expect(callMock).toHaveBeenCalledWith("git_diff_refs_files", {
      repoPath: "/r",
      base: "main",
      target: "feature",
    })
    callMock.mockResolvedValueOnce({
      path: "a.ts",
      oldContent: "",
      newContent: "",
      hunks: [],
      isBinary: false,
    })
    await gitDiffRefsFile("/r", "main", "feature", "a.ts")
    expect(callMock).toHaveBeenCalledWith("git_diff_refs_file", {
      repoPath: "/r",
      base: "main",
      target: "feature",
      path: "a.ts",
    })
    await gitIgnoreAdd("/r", "dist/")
    expect(callMock).toHaveBeenCalledWith("git_ignore_add", { repoPath: "/r", pattern: "dist/" })
    await gitMerge("/r", "feature")
    expect(callMock).toHaveBeenCalledWith("git_merge", { repoPath: "/r", branch: "feature" })
    await gitMergeAbort("/r")
    expect(callMock).toHaveBeenCalledWith("git_merge_abort", { repoPath: "/r" })
    await gitWatchStart("/r")
    expect(callMock).toHaveBeenCalledWith("git_watch_start", { repoPath: "/r" })
    await gitWatchStop("/r")
    expect(callMock).toHaveBeenCalledWith("git_watch_stop", { repoPath: "/r" })
  })
})

/**
 * The guard for the failure this file cannot see.
 *
 * `resolveOperationAvailability` answers `unsupported: unknown-command` for any
 * command with no descriptor in `protocol/companion-commands.json`, and it does
 * so BEFORE the "no client target means local host" branch — so a wrapper added
 * without a descriptor is dead on the desktop too, as a permanently disabled
 * button rather than as an error. `pnpm audit:companion-command-manifest` only
 * checks descriptor→handler, so nothing else catches it.
 */
describe("every git command this module calls has a descriptor", () => {
  const source = readFileSync(join(process.cwd(), "lib/git/commands.ts"), "utf8")
  const called = [
    ...new Set(
      [...source.matchAll(/transport\.call<?[^>]*>?\(\s*"([a-z0-9_]+)"/g)].map(
        (match) => match[1] as string
      )
    ),
  ].sort()
  const manifest = JSON.parse(
    readFileSync(join(process.cwd(), "protocol/companion-commands.json"), "utf8")
  ) as { commands: Array<{ name: string }> }
  const described = new Set(manifest.commands.map((command) => command.name))

  it("found the calls to check", () => {
    // A scan that matched nothing passes the assertion below it.
    expect(called.length).toBeGreaterThan(40)
    expect(called).toContain("git_stack_validate")
  })

  it("has no wrapper whose command is missing from the manifest", () => {
    expect(called.filter((command) => !described.has(command))).toEqual([])
  })
})

it("allows physical Git roots only inside the headless execution host, retaining paired-client checks", async () => {
  isTauriMock.mockReturnValue(false)
  ;(globalThis as Record<string, unknown>).__COGNIA_HEADLESS__ = true
  try {
    await gitFetch("/host/workspaces/bot-run", "origin", false, "a".repeat(40))
    expect(callMock).toHaveBeenCalledWith(
      "git_fetch",
      expect.objectContaining({ repoPath: "/host/workspaces/bot-run" })
    )
    callMock.mockResolvedValueOnce("/host/workspaces/bot-run")
    await gitCloneGuarded("https://github.com/org/repo.git", "/host/workspaces/bot-run", {
      allowedHosts: ["github.com"],
    })
    expect(callMock).toHaveBeenCalledWith(
      "git_clone_guarded",
      expect.objectContaining({ destination: "/host/workspaces/bot-run" })
    )
  } finally {
    delete (globalThis as Record<string, unknown>).__COGNIA_HEADLESS__
  }
  hasWebCompanionTargetMock.mockReturnValue(true)
  await expect(gitFetch("/host/workspaces/bot-run")).rejects.toThrow("opaque workspace target")
})

describe("a pinned Git call target", () => {
  beforeEach(() => isTauriMock.mockReturnValue(true))

  it("sends a check's reads and reset to the Host it names, not the shared transport", async () => {
    // Postfix review P05: a changeset check resets its checkout on the Host
    // it started on, whichever Host is selected meanwhile.
    const via = { call: jest.fn(async (..._args: unknown[]) => null as never) }
    via.call.mockResolvedValueOnce(null as never)
    await gitReadBlobAtRef("/r", "h1", "a.ts", via)
    via.call.mockResolvedValueOnce({ path: "a.ts", hunks: [] } as never)
    const diff = await gitDiffRefsFile("/r", "base", "head", "a.ts", via)
    await gitReset("/r", "hard", "h1", { via })
    await gitDiscardAll("/r", true, { disposable: true, via })
    expect(via.call.mock.calls.map(([command]) => command)).toEqual([
      "git_read_blob_at_ref",
      "git_diff_refs_file",
      "git_reset",
      "git_discard_all",
    ])
    expect(via.call).toHaveBeenCalledWith("git_reset", {
      repoPath: "/r",
      mode: "hard",
      target: "h1",
    })
    expect(diff.language).toBe("typescript")
    expect(callMock).not.toHaveBeenCalled()
  })

  it("reads a policy through a Host older than the strict read, refusing only its ambiguous null", async () => {
    // Postfix review P07 residual: an older Host refuses `requireText`.
    const refused = Object.assign(new Error("contract"), { code: "contract_input_violation" })
    const via = { call: jest.fn(async (..._args: unknown[]) => null as never) }
    via.call.mockRejectedValueOnce(refused).mockResolvedValueOnce("{}" as never)
    await expect(
      gitReadBlobAtRef("/r", "h1", ".cognia/workspace.json", via, { requireText: true })
    ).resolves.toBe("{}")
    expect(via.call).toHaveBeenLastCalledWith("git_read_blob_at_ref", {
      repoPath: "/r",
      gitRef: "h1",
      path: ".cognia/workspace.json",
    })

    via.call.mockRejectedValueOnce(refused).mockResolvedValueOnce(null as never)
    await expect(
      gitReadBlobAtRef("/r", "h1", ".cognia/workspace.json", via, { requireText: true })
    ).rejects.toThrow("upgrade_required")

    // Any other refusal is the Host's answer, not an age problem.
    via.call.mockRejectedValueOnce(new Error("is not UTF-8 text"))
    await expect(
      gitReadBlobAtRef("/r", "h1", ".cognia/workspace.json", via, { requireText: true })
    ).rejects.toThrow("is not UTF-8 text")
    expect(via.call).toHaveBeenCalledTimes(5)
  })

  it("asks for a strict read only when the caller requires text", async () => {
    const via = { call: jest.fn(async (..._args: unknown[]) => null as never) }
    await gitReadBlobAtRef("/r", "h1", ".cognia/workspace.json", via, { requireText: true })
    await gitReadBlobAtRef("/r", "h1", "a.bin", via)
    expect(via.call.mock.calls).toEqual([
      [
        "git_read_blob_at_ref",
        { repoPath: "/r", gitRef: "h1", path: ".cognia/workspace.json", requireText: true },
      ],
      ["git_read_blob_at_ref", { repoPath: "/r", gitRef: "h1", path: "a.bin" }],
    ])
  })

  it("names the chosen files of a commit and the chosen part of a file", async () => {
    isTauriMock.mockReturnValue(true)
    callMock.mockReset().mockResolvedValue("oid")
    await gitCommit("/r", "m", false, false, undefined, ["a.ts"])
    await gitRestore("/r", ["a.ts"], { source: "s", hunkPatch: "P" })
    expect(callMock.mock.calls).toEqual([
      [
        "git_commit",
        { repoPath: "/r", message: "m", amend: false, signoff: false, paths: ["a.ts"] },
      ],
      [
        "git_restore",
        {
          repoPath: "/r",
          paths: ["a.ts"],
          staged: false,
          worktree: true,
          source: "s",
          hunkPatch: "P",
        },
      ],
    ])
  })

  it("reads and updates submodules, LFS files and the identity in use", async () => {
    isTauriMock.mockReturnValue(true)
    callMock.mockReset().mockResolvedValue(null)
    await gitSubmodules("/r")
    await gitSubmoduleUpdate("/r", ["lib"], "latest", { syncUrl: true, operationId: "op" })
    await gitLfsStatus("/r")
    await gitLfsInstall("/r")
    await gitLfsPull("/r", { paths: ["big.bin"] })
    await gitLfsPull("/r")
    await gitIdentityReport("/r")
    await gitSigningTest("/r")
    await gitCommitSignature("/r", "abc")
    await gitPushCheck("/r", { remote: "origin" })
    expect(callMock.mock.calls).toEqual([
      ["git_submodules", { repoPath: "/r" }],
      [
        "git_submodule_update",
        { repoPath: "/r", paths: ["lib"], to: "latest", syncUrl: true, operationId: "op" },
      ],
      ["git_lfs_status", { repoPath: "/r" }],
      ["git_lfs_install", { repoPath: "/r" }],
      ["git_lfs_pull", { repoPath: "/r", paths: ["big.bin"], operationId: null }],
      ["git_lfs_pull", { repoPath: "/r", operationId: null }],
      ["git_identity_report", { repoPath: "/r" }],
      ["git_signing_test", { repoPath: "/r", operationId: null }],
      ["git_commit_signature", { repoPath: "/r", sha: "abc" }],
      ["git_push_check", { repoPath: "/r", remote: "origin", branch: null, operationId: null }],
    ])
  })

  it("has nothing to read without a Host and refuses to change anything", async () => {
    isTauriMock.mockReturnValue(false)
    isCapacitorMock.mockReturnValue(false)
    hasWebCompanionTargetMock.mockReturnValue(false)
    expect(await gitSubmodules("/r")).toEqual([])
    expect(await gitLfsStatus("/r")).toMatchObject({ client: null, total: 0 })
    expect(await gitIdentityReport("/r")).toBeNull()
    expect(await gitCommitSignature("/r", "abc")).toBeNull()
    await expect(gitSubmoduleUpdate("/r", ["lib"], "recorded")).rejects.toThrow()
    await expect(gitLfsPull("/r")).rejects.toThrow()
    await expect(gitPushCheck("/r")).rejects.toThrow()
  })

  it("builds /source-control deep links with root, selection, and changeset parameters", () => {
    expect(sourceControlHref(null)).toBe("/source-control")
    expect(sourceControlHref("/repo", { path: "src/a.ts", staged: true }, "cs-1")).toBe(
      "/source-control?root=%2Frepo&path=src%2Fa.ts&staged=1&changeset=cs-1"
    )
    expect(
      sourceControlHref("/repo", undefined, undefined, { branch: "feat/a b", tool: "compare" })
    ).toBe("/source-control?root=%2Frepo&branch=feat%2Fa%20b&tool=compare")
    expect(sourceControlHref("/repo", undefined, undefined, { branch: null })).toBe(
      "/source-control?root=%2Frepo"
    )
  })
})

it("routes workspace lists to the selected Companion from desktop", async () => {
  const { updateRuntimeSnapshot, __resetRuntimeSnapshotForTesting } =
    await import("@/lib/runtime/runtime-snapshot-store")
  isTauriMock.mockReturnValue(true)
  updateRuntimeSnapshot({ target: { kind: "companion" } as never })
  try {
    callMock.mockResolvedValueOnce([{ id: "w" }])
    expect(await gitWorkspaceList()).toEqual([{ id: "w" }])
    await expect(gitStatus("/tmp/repo")).rejects.toThrow("opaque")
  } finally {
    __resetRuntimeSnapshotForTesting()
  }
})
