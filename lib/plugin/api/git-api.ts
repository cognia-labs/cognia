/**
 * `ctx.git`: the plugin face of the source-control repository that is open.
 *
 *  - It reaches only the repository bound in the Source Control panel
 *    (`useGitStore().rootDir`). A plugin never names a path, so this cannot be
 *    used to get at some other repository on disk.
 *  - The plain methods follow the panel, call by call. `bind()` hands out the
 *    same API for the repository and Host of that moment, and refuses once
 *    either changed.
 *  - Every method is one `lib/git/commands.ts` call; the exceptions say why.
 *  - Reads are gated by `git:read`; mutations and network operations by
 *    `git:write` (a `DANGEROUS` permission).
 */

import * as git from "@/lib/git/commands"
import { useGitStore } from "@/stores/git/git-store"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import { captureTaskWorkspaceOrigin, sameTaskWorkspaceOrigin } from "@/lib/task-workspace/origin"
import type {
  PluginBoundGitAPI,
  PluginGitAPI,
  PluginGitStashRef,
} from "@cognia/plugin-contract/lib/plugin/api/git-api"
export type {
  PluginBoundGitAPI,
  PluginGitAPI,
  PluginGitCommitOptions,
  PluginGitConflictResolution,
  PluginGitCreateBranchOptions,
  PluginGitPullOptions,
  PluginGitPushOptions,
  PluginGitStashPushOptions,
  PluginGitStashRef,
} from "@cognia/plugin-contract/lib/plugin/api/git-api"

/** Thrown when a git method is called with no repository bound. */
export class NoActiveRepoError extends Error {
  constructor() {
    super(
      "ctx.git: no active repository — open a folder in the Source Control panel before calling git methods."
    )
    this.name = "NoActiveRepoError"
  }
}

/** Thrown by a {@link PluginGitAPI.bind} handle once the panel moved on. */
export class ActiveRepoChangedError extends Error {
  constructor(readonly boundRoot: string) {
    super(
      `ctx.git: the repository this was bound to (${boundRoot}) is no longer the active one — nothing was done.`
    )
    this.name = "ActiveRepoChangedError"
  }
}

interface RepoScope {
  /** The repository to act on. Throws when there is none, or not any more. */
  root(): string
  /** The same without the failure, for `getRoot()`. */
  peek(): string | null
  /** Whether the panel's status is about this repository. */
  current(): boolean
}

const ACTIVE: RepoScope = {
  root() {
    const root = useGitStore.getState().rootDir
    if (!root) throw new NoActiveRepoError()
    return root
  },
  peek: () => useGitStore.getState().rootDir,
  current: () => true,
}

function bindActive(): RepoScope {
  const bound = ACTIVE.root()
  const origin = captureTaskWorkspaceOrigin()
  const current = () =>
    useGitStore.getState().rootDir === bound &&
    sameTaskWorkspaceOrigin(captureTaskWorkspaceOrigin(), origin)
  return {
    root() {
      if (!current()) throw new ActiveRepoChangedError(bound)
      return bound
    },
    peek: () => bound,
    current,
  }
}

/** The commit that names a stash. A bare index would act on whatever moved into its place. */
function stashOid(stash: PluginGitStashRef): string {
  if (typeof stash?.oid !== "string" || stash.oid === "") {
    throw new TypeError("ctx.git: pass the stash entry from stashList(), not its index.")
  }
  return stash.oid
}

/** The commands find a stash by its commit, so the index they take is unused. */
const ANY_INDEX = 0

function gitMethods({ root, peek, current }: RepoScope): PluginBoundGitAPI {
  return {
    // reads
    getRoot: peek,
    isRepo: () => git.gitIsRepo(root()),
    repoState: () => git.gitRepoState(root()),
    status: () => git.gitStatus(root()),
    log: (maxCount = 50, skip = 0) => git.gitLog(root(), maxCount, skip),
    fileHistory: (path, maxCount = 50) => git.gitFileHistory(root(), path, maxCount),
    diffFile: (path, staged = false) => git.gitDiffFile(root(), path, staged),
    diffCommit: (sha, path) => git.gitDiffCommit(root(), sha, path),
    commitFiles: (sha) => git.gitCommitFiles(root(), sha),
    branches: () => git.gitBranches(root()),
    remotes: () => git.gitRemotes(root()),
    stashList: () => git.gitStashList(root()),
    conflicts: () => git.gitConflicts(root()),
    onStatusChange: (handler) =>
      useGitStore.subscribe((state, prev) => {
        if (state.status !== prev.status && current()) handler(state.status)
      }),

    // mutations
    stage: (paths, hunkPatch) => git.gitStage(root(), paths, hunkPatch),
    unstage: (paths, hunkPatch) => git.gitUnstage(root(), paths, hunkPatch),
    discard: (paths, hunkPatch) => git.gitDiscard(root(), paths, { hunkPatch }),
    discardAll: (includeUntracked = false) => git.gitDiscardAll(root(), includeUntracked),
    commit: (message, options) =>
      git.gitCommit(root(), message, options?.amend ?? false, options?.signoff ?? false),
    checkoutBranch: (name) => git.gitCheckoutBranch(root(), name),
    createBranch: (name, options) =>
      git.gitCreateBranch(root(), name, options?.checkout ?? false, options?.from),
    deleteBranch: (name, force = false, expectedOid) =>
      git.gitDeleteBranch(root(), name, force, expectedOid),
    renameBranch: (newName, old) => git.gitRenameBranch(root(), newName, old),
    fetch: (remote, prune = false) => git.gitFetch(root(), remote, prune),
    pull: (options) => git.gitPull(root(), options ?? {}),
    push: (options) => git.gitPush(root(), options ?? {}),
    // Not `git_sync`, which pulls and pushes: this one only reports.
    sync: async () => {
      const at = root()
      await git.gitFetch(at)
      const { ahead, behind } = await git.gitStatus(at)
      return { ahead, behind }
    },
    stashPush: (options) => git.gitStashPush(root(), options ?? {}),
    stashPop: (stash) => git.gitStashPop(root(), ANY_INDEX, stashOid(stash)),
    stashApply: (stash) => git.gitStashApply(root(), ANY_INDEX, stashOid(stash)),
    stashDrop: (stash) => git.gitStashDrop(root(), ANY_INDEX, stashOid(stash)),
    resolveConflict: (path, resolution) => git.gitResolveConflict(root(), path, resolution),
    mergeAbort: () => git.gitMergeAbort(root()),
  }
}

const PERMISSIONS = {
  getRoot: "git:read",
  isRepo: "git:read",
  repoState: "git:read",
  status: "git:read",
  log: "git:read",
  fileHistory: "git:read",
  diffFile: "git:read",
  diffCommit: "git:read",
  commitFiles: "git:read",
  branches: "git:read",
  remotes: "git:read",
  stashList: "git:read",
  conflicts: "git:read",
  onStatusChange: "git:read",
  stage: "git:write",
  unstage: "git:write",
  discard: "git:write",
  discardAll: "git:write",
  commit: "git:write",
  checkoutBranch: "git:write",
  createBranch: "git:write",
  deleteBranch: "git:write",
  renameBranch: "git:write",
  fetch: "git:write",
  pull: "git:write",
  push: "git:write",
  sync: "git:write",
  stashPush: "git:write",
  stashPop: "git:write",
  stashApply: "git:write",
  stashDrop: "git:write",
  resolveConflict: "git:write",
  mergeAbort: "git:write",
} as const satisfies Record<keyof PluginBoundGitAPI, "git:read" | "git:write">

const EGRESS = ["fetch", "pull", "push", "sync"] as const

/**
 * Create the Git API for a plugin. Methods are permission-gated via the
 * `PermissionGuard` proxy, on the bound handle as well.
 */
export function createGitAPI(pluginId: string): PluginGitAPI {
  const api: PluginGitAPI = {
    ...gitMethods(ACTIVE),
    bind: () =>
      createGuardedAPI(pluginId, gitMethods(bindActive()), PERMISSIONS, {
        egressMethods: EGRESS,
      }),
  }
  return createGuardedAPI(
    pluginId,
    api,
    { ...PERMISSIONS, bind: "git:read" },
    { egressMethods: EGRESS }
  )
}
