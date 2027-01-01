/**
 * The plugin contract's share of `lib/plugin/api/git-api.ts`, which re-exports these.
 */
import type {
  AheadBehind,
  ConflictSide,
  GitBranch,
  GitCommit,
  GitConflict,
  GitDiff,
  GitDiscardOutcome,
  GitFileChange,
  GitPushResult,
  GitRemote,
  GitRepoState,
  GitStashEntry,
  GitStatus,
} from "../../../types/git/index"

export interface PluginGitCommitOptions {
  amend?: boolean
  signoff?: boolean
}

export interface PluginGitCreateBranchOptions {
  /** Check out the new branch immediately. Default false. */
  checkout?: boolean
  /** Start point (commit-ish); defaults to current HEAD. */
  from?: string
}

export interface PluginGitPullOptions {
  remote?: string
  branch?: string
  rebase?: boolean
}

export interface PluginGitPushOptions {
  remote?: string
  branch?: string
  setUpstream?: boolean
  forceWithLease?: boolean
  /**
   * The remote commit a forced push may replace, empty for "the branch must not
   * exist there yet". Default: what the last fetch saw.
   */
  expectedRemoteOid?: string
}

export interface PluginGitStashPushOptions {
  message?: string
  includeUntracked?: boolean
  keepIndex?: boolean
}

export interface PluginGitConflictResolution {
  mergedContent?: string
  side?: ConflictSide
}

/** An entry of `stashList()`, known by its commit: its `index` shifts. */
export type PluginGitStashRef = Pick<GitStashEntry, "oid">

/** `ctx.git` tied to one repository on one Host, see {@link PluginGitAPI.bind}. */
export type PluginBoundGitAPI = Omit<PluginGitAPI, "bind">

/**
 * Git API exposed to plugins. Every method acts on the repository that is active
 * when it is called; read methods need `git:read`, mutating methods need
 * `git:write`. A mutation that did nothing fails, including when no Host with
 * Git can be reached.
 */
export interface PluginGitAPI {
  /**
   * The same API tied to the repository and Host that are active now. Use it
   * when one step builds on another: once the person opens another repository or
   * picks another Host, every call fails with `ActiveRepoChangedError`, so a later
   * step cannot land in the other repository, and `onStatusChange` goes quiet.
   * Throws `NoActiveRepoError` when none is open.
   */
  bind(): PluginBoundGitAPI

  // --------------------------------------------------------------- reads
  /** Absolute path of the active bound repository, or `null` if none. */
  getRoot(): string | null
  /** Whether the active root is inside a git work-tree. */
  isRepo(): Promise<boolean>
  /** HEAD / branch / detached / operation-in-progress summary. */
  repoState(): Promise<GitRepoState>
  /** Working-tree status (staged / changes / merge groups). */
  status(): Promise<GitStatus>
  /** Commit log (newest first). */
  log(maxCount?: number, skip?: number): Promise<GitCommit[]>
  /** History for a single repo-relative path. */
  fileHistory(path: string, maxCount?: number): Promise<GitCommit[]>
  /** Unified diff for a working-tree file (staged or unstaged). */
  diffFile(path: string, staged?: boolean): Promise<GitDiff>
  /** Diff a single file as introduced by a commit. */
  diffCommit(sha: string, path: string): Promise<GitDiff>
  /** Files touched by a commit. */
  commitFiles(sha: string): Promise<GitFileChange[]>
  /** Local + remote branches. */
  branches(): Promise<GitBranch[]>
  /** Configured remotes. */
  remotes(): Promise<GitRemote[]>
  /** Stash entries. */
  stashList(): Promise<GitStashEntry[]>
  /** Unresolved merge conflicts. */
  conflicts(): Promise<GitConflict[]>
  /**
   * Subscribe to working-tree status changes (fires whenever the Source
   * Control store's `status` updates). Returns a disposer.
   */
  onStatusChange(handler: (status: GitStatus | null) => void): () => void

  // ----------------------------------------------------------- mutations
  /** Stage paths (optionally a single-hunk patch). */
  stage(paths: string[], hunkPatch?: string): Promise<void>
  /** Unstage paths (optionally a single-hunk patch). */
  unstage(paths: string[], hunkPatch?: string): Promise<void>
  /**
   * Discard working-tree changes for paths (optionally a single hunk). Resolves
   * to what was really discarded; a file that could not be is in `failed`.
   */
  discard(paths: string[], hunkPatch?: string): Promise<GitDiscardOutcome>
  /** Discard ALL working-tree changes; optionally also remove untracked. */
  discardAll(includeUntracked?: boolean): Promise<GitDiscardOutcome>
  /** Commit the index. Returns the new commit SHA. */
  commit(message: string, options?: PluginGitCommitOptions): Promise<string>
  /** Check out an existing branch. */
  checkoutBranch(name: string): Promise<void>
  /** Create a branch (optionally checkout / from a start point). */
  createBranch(name: string, options?: PluginGitCreateBranchOptions): Promise<void>
  /** Delete a branch; with `expectedOid`, only while it is still at that commit. */
  deleteBranch(name: string, force?: boolean, expectedOid?: string): Promise<void>
  /** Rename a branch (defaults to the current branch when `old` omitted). */
  renameBranch(newName: string, old?: string): Promise<void>
  /** Fetch from a remote (optionally prune). */
  fetch(remote?: string, prune?: boolean): Promise<void>
  /** Pull (merge or rebase). */
  pull(options?: PluginGitPullOptions): Promise<void>
  /**
   * Push (optionally set upstream / force-with-lease). Resolves to the
   * repository, ref and commit it pushed, and whether the remote had it already.
   */
  push(options?: PluginGitPushOptions): Promise<GitPushResult>
  /**
   * Fetch, then report how far the branch is ahead of and behind its upstream.
   * Changes no file, commit or remote: to bring both sides together, call
   * `pull()` and `push()`.
   */
  sync(): Promise<AheadBehind>
  /** Create a stash. */
  stashPush(options?: PluginGitStashPushOptions): Promise<void>
  /** Apply a stash and drop it. Rejects when that entry is gone. */
  stashPop(stash: PluginGitStashRef): Promise<void>
  /** Apply a stash without dropping it. */
  stashApply(stash: PluginGitStashRef): Promise<void>
  /** Drop a stash. */
  stashDrop(stash: PluginGitStashRef): Promise<void>
  /** Resolve a conflicted path (merged content or pick a side). */
  resolveConflict(path: string, resolution: PluginGitConflictResolution): Promise<void>
  /** Abort an in-progress merge. */
  mergeAbort(): Promise<void>
}
