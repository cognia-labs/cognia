/**
 * Typed wrappers around the Rust `git_*` commands. Mirrors the
 * `lib/perf/backend/commands.ts` seam: business code imports these named
 * functions, never `transport.call` directly.
 *
 * Every wrapper is gated by {@link hasGitBridge} — true on Tauri desktop
 * (invoke) AND on the Capacitor / web-companion transports, where the same
 * camelCase payloads ride `/api/_rpc/git_*` (companion writes additionally
 * need the device's remote-control capability — the server answers 403
 * otherwise). On a plain unpaired browser the reads answer empty and the writes
 * throw. Exception: `gitWatchStart` / `gitWatchStop` stay
 * Tauri-only — the fs watcher lives in Tauri managed state; remote clients
 * get the forwarded `git://status-changed` WS event instead (see events.ts).
 */

import { isTauri, isHeadlessHost } from "@/lib/platform/detect"
import { hasHostRuntime } from "@/lib/platform/capabilities"
import { transport as baseTransport } from "@/lib/tauri"
import { issueHostAdminLease } from "@/lib/tauri/admin-lease"
import { getCommandDescriptor } from "@/lib/tauri/command-descriptors"
import { getRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import {
  resolveOperationAvailability,
  resolveUserActionAvailability,
} from "@/lib/runtime/operation-availability"
import type { SourceControlTool } from "./capabilities"
import { languageFromPath } from "./language-map"
import {
  gitTargetArgs,
  gitTargetFromPluginCache,
  gitTargetFromRemote,
  isRemoteGitTarget,
  parseGitTarget,
  type HostWorkspaceRef,
} from "./target"
import {
  EMPTY_REPO_STATE,
  EMPTY_STATUS,
  GitCommitSignature,
  GitIdentityReport,
  GitLfsStatus,
  GitPushCheck,
  GitSubmodule,
  GitSubmoduleUpdateTo,
  type AheadBehind,
  type ConflictSide,
  type GitBlameLine,
  type GitBranch,
  type GitCommit,
  type GitConflict,
  type GitConflictStages,
  type GitDefaultBranch,
  type GitDiff,
  type GitDiscardOutcome,
  type GitDiscardPreview,
  type GitFileChange,
  type GitHeadExpectation,
  type GitIdentity,
  type GitOperationStatus,
  type GitPendingRestack,
  type GitPushResult,
  type GitPushTarget,
  type GitRecoveryEntry,
  type GitRecoveryRestoreOutcome,
  type GitRef,
  type GitReflogEntry,
  type GitRemote,
  type GitRepoSnapshot,
  type GitRepoState,
  type GitResetMode,
  type GitRestackOutcome,
  type GitStackCapabilities,
  type GitStackLayerState,
  type GitStackPushOutcome,
  type GitStashEntry,
  type GitStatus,
  type GitTag,
  type GitWorktree,
  type RebaseTodoEntry,
} from "@cognia/plugin-contract/types/git/index"

export interface RemoteGitWorkspace {
  workspaceId: string
  displayName: string
  repositoryState: GitRepoState
}

interface PendingGitApproval {
  command: string
  token: string
}

const pendingGitApprovals: PendingGitApproval[] = []

/**
 * Whether Git runs on another machine, whose repositories are reached through
 * the workspaces it offers and never by a path of this one. True in a paired
 * browser or phone, and in a desktop app that is connected to another host.
 */
export function usesRemoteGitHost(): boolean {
  const target = getRuntimeSnapshot().target
  return target ? target.kind === "companion" : !isTauri() && !isHeadlessHost()
}

function prepareGitTransportArgs(command: string, rawArgs: unknown): Record<string, unknown> {
  const args = { ...((rawArgs ?? {}) as Record<string, unknown>) }
  const repoPath = typeof args.repoPath === "string" ? args.repoPath : null
  if (usesRemoteGitHost() && repoPath && !isRemoteGitTarget(repoPath)) {
    throw new Error("Remote Git requests require an opaque workspace target")
  }
  if (repoPath && isRemoteGitTarget(repoPath)) {
    Object.assign(args, gitTargetArgs(repoPath))
    delete args.repoPath
    if (command === "git_worktree_add" && typeof args.path === "string") {
      args.destinationRelativePath = args.path
      delete args.path
    }
    if (command === "git_worktree_remove" && typeof args.path === "string") {
      args.worktreeRelativePath = args.path
      delete args.path
    }
  }
  if (command === "git_worktree_commit" && typeof args.worktreePath === "string") {
    const worktreePath = args.worktreePath
    if (isRemoteGitTarget(worktreePath)) {
      const target = parseGitTarget(worktreePath)
      if (target.kind === "remote") {
        args.workspaceId = target.workspaceId
        args.worktreeRelativePath = target.relativePath
        delete args.worktreePath
      }
    } else if (usesRemoteGitHost()) {
      throw new Error("Remote Git requests require an opaque workspace target")
    }
  }
  if (command === "git_init" && typeof args.path === "string" && isRemoteGitTarget(args.path)) {
    Object.assign(args, gitTargetArgs(args.path))
    delete args.path
  } else if (command === "git_init" && typeof args.path === "string" && usesRemoteGitHost()) {
    throw new Error("Remote Git requests require an opaque workspace target")
  }
  if (
    (command === "git_clone" || command === "git_clone_guarded") &&
    typeof args.destination === "string" &&
    isRemoteGitTarget(args.destination)
  ) {
    const target = parseGitTarget(args.destination)
    if (target.kind === "remote") {
      args.workspaceId = target.workspaceId
      args.destinationRelativePath = target.relativePath
      delete args.destination
    } else if (target.kind === "plugin-cache") {
      Object.assign(args, gitTargetArgs(args.destination as string))
      delete args.destination
    }
  } else if (
    (command === "git_clone" || command === "git_clone_guarded") &&
    typeof args.destination === "string" &&
    usesRemoteGitHost()
  ) {
    throw new Error("Remote Git requests require an opaque workspace target")
  }
  const descriptor = getCommandDescriptor(command)
  if (
    descriptor?.approval === "interactive" &&
    Object.values(args).some((value) => typeof value === "string" && isRemoteGitTarget(value))
  ) {
    throw new Error(`Remote Git target for ${command} was not normalized`)
  }
  const pendingIndex = pendingGitApprovals.findIndex((approval) => approval.command === command)
  if (pendingIndex >= 0) {
    const [approval] = pendingGitApprovals.splice(pendingIndex, 1)
    args.adminLease = approval.token
  }
  return args
}

const transport = {
  call<T>(command: string, args?: unknown): Promise<T> {
    return baseTransport.call<T>(command, prepareGitTransportArgs(command, args))
  },
}

/**
 * Where a Git call goes when it must stay on one Host for a whole operation
 * instead of following the selected one (a changeset check's checkout, which
 * it acquires, resets and archives on the Host it started on).
 */
export interface GitCallTarget {
  call<T>(command: string, args: Record<string, unknown>): Promise<T>
}

function gitCall<T>(command: string, args: Record<string, unknown>, via?: GitCallTarget) {
  return via
    ? via.call<T>(command, prepareGitTransportArgs(command, args))
    : transport.call<T>(command, args)
}

export function getGitOperationAvailability(
  command: string
): ReturnType<typeof resolveOperationAvailability> {
  return resolveGitOperationAvailability(getRuntimeSnapshot(), command)
}

export function resolveGitOperationAvailability(
  snapshot: ReturnType<typeof getRuntimeSnapshot>,
  command: string
): ReturnType<typeof resolveOperationAvailability> {
  // The lease precondition is not git-specific: every `approval: "interactive"`
  // command reaching a companion host needs one. It lives in
  // `lib/runtime/operation-availability.ts` so the task-workspace plane asks
  // the same question and cannot answer it differently.
  return resolveUserActionAvailability(snapshot, command)
}

/** Bind one exact 120-second approval lease to a user-triggered Git mutation. */
export async function runGitUserAction<T>(
  command: string,
  operation: () => Promise<T>
): Promise<T> {
  if (!usesRemoteGitHost()) return operation()
  const availability = getGitOperationAvailability(command)
  if (availability.state !== "available") {
    throw new Error(`Git operation unavailable: ${availability.reason}`)
  }
  const lease = await issueHostAdminLease([command], 120)
  const approval = { command, token: lease.token }
  pendingGitApprovals.push(approval)
  try {
    return await operation()
  } finally {
    const index = pendingGitApprovals.indexOf(approval)
    if (index >= 0) pendingGitApprovals.splice(index, 1)
  }
}

/**
 * Whether a transport that can actually reach the native git backend is
 * active: any shell with a host runtime, which is every profile except a
 * standalone browser. Asked through `hasHostRuntime` rather than
 * `isTauri() || isCapacitor() || hasWebCompanionTarget()`, which answered
 * false on the headless Node backend, the one process that IS the git backend. This
 * is the *seam capability* gate — every command
 * wrapper below short-circuits on it. It is NOT the UI-availability gate:
 * whether the Source Control *panel* is offered is a separate, narrower
 * decision (see {@link isSourceControlUiAvailable}).
 */
export function hasGitBridge(): boolean {
  return hasHostRuntime()
}

/**
 * A read without a bridge is an empty panel, which is honest. A write without
 * one has to say so: the caller goes on to report success, or to the next step
 * of a chain that now builds on nothing.
 */
function requireGitBridge(operation: string): void {
  if (!hasGitBridge()) {
    throw new Error(`${operation} needs a Git bridge — this client has none.`)
  }
}

/**
 * Whether the Source Control *UI* — the panel and the StatusBar branch chip —
 * should be offered. Deliberately narrower than {@link hasGitBridge}: the panel
 * is desktop-only for now. The seam can already reach git over Capacitor and a
 * web-companion, but surfacing the panel there needs repo-binding, fs-watcher,
 * and open-folder semantics redefined for a repo-less mobile shell and a remote
 * host — tracked as an ADR-0038 follow-up. Both the panel (`useGitRepo`) and
 * the chip (`useGitBranchIndicator`) gate on THIS single helper so a live chip
 * can never navigate to a dead panel.
 */
export function isSourceControlUiAvailable(): boolean {
  if (isTauri() && !usesRemoteGitHost()) return true
  const snapshot = getRuntimeSnapshot()
  return (
    snapshot.target?.kind === "companion" &&
    resolveGitOperationAvailability(snapshot, "git_workspace_list").state === "available"
  )
}

// ----------------------------------------------------------------- reads

export async function gitWorkspaceList(): Promise<RemoteGitWorkspace[]> {
  if (!hasGitBridge() || !usesRemoteGitHost()) return []
  return transport.call<RemoteGitWorkspace[]>("git_workspace_list", {})
}

export async function gitIsRepo(repoPath: string): Promise<boolean> {
  if (!hasGitBridge()) return false
  return transport.call<boolean>("git_is_repo", { repoPath })
}

export async function gitRepoState(repoPath: string): Promise<GitRepoState> {
  if (!hasGitBridge()) return EMPTY_REPO_STATE
  return addressableRepoState(
    repoPath,
    await transport.call<GitRepoState>("git_repo_state", { repoPath })
  )
}

/** A paired host answers a path inside the workspace; make it a target again. */
function addressableRepoState(repoPath: string, state: GitRepoState): GitRepoState {
  const target = parseGitTarget(repoPath)
  if (target.kind !== "remote" || !state.rootDir) return state
  return { ...state, rootDir: gitTargetFromRemote(target.workspaceId, state.rootDir) }
}

/** What the Source Control view shows, in one read. */
export async function gitSnapshot(repoPath: string): Promise<GitRepoSnapshot> {
  if (!hasGitBridge()) {
    return {
      repoState: EMPTY_REPO_STATE,
      status: null,
      branches: [],
      stashes: [],
      conflicts: [],
      worktrees: [],
      stackParents: [],
    }
  }
  const snapshot = await transport.call<GitRepoSnapshot>("git_snapshot", { repoPath })
  return { ...snapshot, repoState: addressableRepoState(repoPath, snapshot.repoState) }
}

export async function gitStatus(repoPath: string): Promise<GitStatus> {
  if (!hasGitBridge()) return EMPTY_STATUS
  return transport.call<GitStatus>("git_status", { repoPath })
}

export async function gitDiffFile(
  repoPath: string,
  path: string,
  staged: boolean,
  options?: { origPath?: string | null; includeFullContent?: boolean }
): Promise<GitDiff> {
  if (!hasGitBridge()) {
    return { path, oldContent: "", newContent: "", hunks: [], isBinary: false, language: null }
  }
  const diff = await transport.call<GitDiff>("git_diff_file", {
    repoPath,
    path,
    staged,
    ...(options?.origPath ? { origPath: options.origPath } : {}),
    ...(options?.includeFullContent ? { includeFullContent: true } : {}),
  })
  return { ...diff, language: languageFromPath(diff.path) }
}

/** `origPath` is the name the file had before, when the commit renamed it. */
export async function gitDiffCommit(
  repoPath: string,
  sha: string,
  path: string,
  origPath?: string | null
): Promise<GitDiff> {
  if (!hasGitBridge()) {
    return { path, oldContent: "", newContent: "", hunks: [], isBinary: false, language: null }
  }
  const diff = await transport.call<GitDiff>("git_diff_commit", {
    repoPath,
    sha,
    path,
    ...(origPath && origPath !== path ? { origPath } : {}),
  })
  return { ...diff, language: languageFromPath(diff.path) }
}

export async function gitCommitFiles(repoPath: string, sha: string): Promise<GitFileChange[]> {
  if (!hasGitBridge()) return []
  return transport.call<GitFileChange[]>("git_commit_files", { repoPath, sha })
}

/** Files changed between `base...target` (merge-base vs target). */
export async function gitDiffRefsFiles(
  repoPath: string,
  base: string,
  target: string
): Promise<GitFileChange[]> {
  if (!hasGitBridge()) return []
  return transport.call<GitFileChange[]>("git_diff_refs_files", { repoPath, base, target })
}

/** Diff of one path between `base...target` (merge-base vs target). */
export async function gitDiffRefsFile(
  repoPath: string,
  base: string,
  target: string,
  path: string,
  via?: GitCallTarget,
  origPath?: string | null
): Promise<GitDiff> {
  if (!hasGitBridge()) {
    return { path, oldContent: "", newContent: "", hunks: [], isBinary: false, language: null }
  }
  const diff = await gitCall<GitDiff>(
    "git_diff_refs_file",
    {
      repoPath,
      base,
      target,
      path,
      ...(origPath ? { origPath } : {}),
    },
    via
  )
  return { ...diff, language: languageFromPath(diff.path) }
}

/**
 * Aggregate staged diff (`git diff --cached`) — input for AI commit messages.
 * `maxBytes` stops the Host reading there; an answer that long was cut.
 */
export async function gitDiffStagedAll(repoPath: string, maxBytes?: number): Promise<string> {
  if (!hasGitBridge()) return ""
  return transport.call<string>("git_diff_staged_all", {
    repoPath,
    ...(maxBytes ? { maxBytes } : {}),
  })
}

export async function gitLog(
  repoPath: string,
  maxCount: number,
  skip: number,
  startRef?: string
): Promise<GitCommit[]> {
  if (!hasGitBridge()) return []
  return transport.call<GitCommit[]>("git_log", {
    repoPath,
    maxCount,
    skip,
    ...(startRef ? { startRef } : {}),
  })
}

export async function gitFileHistory(
  repoPath: string,
  path: string,
  maxCount: number,
  page: { skip?: number; startRef?: string } = {}
): Promise<GitCommit[]> {
  if (!hasGitBridge()) return []
  return transport.call<GitCommit[]>("git_file_history", {
    repoPath,
    path,
    maxCount,
    ...(page.skip ? { skip: page.skip } : {}),
    ...(page.startRef ? { startRef: page.startRef } : {}),
  })
}

export async function gitRefs(repoPath: string): Promise<GitRef[]> {
  if (!hasGitBridge()) return []
  return transport.call<GitRef[]>("git_refs", { repoPath })
}

export async function gitBlame(
  repoPath: string,
  path: string,
  rev?: string
): Promise<GitBlameLine[]> {
  if (!hasGitBridge()) return []
  return transport.call<GitBlameLine[]>("git_blame", { repoPath, path, rev: rev ?? null })
}

export async function gitBranches(repoPath: string): Promise<GitBranch[]> {
  if (!hasGitBridge()) return []
  return transport.call<GitBranch[]>("git_branches", { repoPath })
}

/**
 * The repository's trunk, resolved from local refs alone.
 *
 * Reads inert without a bridge — but there is no honest inert answer here, so
 * it reports a `guess` that says `exists: false` rather than a confident
 * `"main"` a caller would then base a pull request on.
 */
export async function gitDefaultBranch(
  repoPath: string,
  remote?: string
): Promise<GitDefaultBranch> {
  if (!hasGitBridge()) return { branch: "main", source: "guess", exists: false }
  return transport.call<GitDefaultBranch>("git_default_branch", {
    repoPath,
    ...(remote ? { remote } : {}),
  })
}

export async function gitRemotes(repoPath: string): Promise<GitRemote[]> {
  if (!hasGitBridge()) return []
  return transport.call<GitRemote[]>("git_remotes", { repoPath })
}

export async function gitTags(repoPath: string): Promise<GitTag[]> {
  if (!hasGitBridge()) return []
  return transport.call<GitTag[]>("git_tags", { repoPath })
}

export async function gitStashList(repoPath: string): Promise<GitStashEntry[]> {
  if (!hasGitBridge()) return []
  return transport.call<GitStashEntry[]>("git_stash_list", { repoPath })
}

export async function gitConflicts(repoPath: string): Promise<GitConflict[]> {
  if (!hasGitBridge()) return []
  return transport.call<GitConflict[]>("git_conflicts", { repoPath })
}

// ----------------------------------------------- mutations / network

export async function gitStage(
  repoPath: string,
  paths: string[],
  hunkPatch?: string
): Promise<void> {
  requireGitBridge("Staging")
  await transport.call("git_stage", { repoPath, paths, hunkPatch: hunkPatch ?? null })
}

export async function gitUnstage(
  repoPath: string,
  paths: string[],
  hunkPatch?: string
): Promise<void> {
  requireGitBridge("Unstaging")
  await transport.call("git_unstage", { repoPath, paths, hunkPatch: hunkPatch ?? null })
}

/**
 * Discard whole files, or one hunk. With `confirmed`, only what was shown is
 * discarded: a file written since then refuses the whole request.
 */
export async function gitDiscard(
  repoPath: string,
  paths: string[],
  options: { hunkPatch?: string; confirmed?: GitDiscardPreview } = {}
): Promise<GitDiscardOutcome> {
  requireGitBridge("Discarding changes")
  return transport.call<GitDiscardOutcome>("git_discard", {
    repoPath,
    paths,
    hunkPatch: options.hunkPatch ?? null,
    ...(options.confirmed ? { confirmed: options.confirmed } : {}),
  })
}

/** What discarding `paths`, or every working-tree change, would touch now. */
export async function gitDiscardPreview(
  repoPath: string,
  paths?: string[]
): Promise<GitDiscardPreview> {
  requireGitBridge("Discarding changes")
  return transport.call<GitDiscardPreview>("git_discard_preview", {
    repoPath,
    ...(paths ? { paths } : {}),
  })
}

/**
 * Discard every working-tree change, without anybody having seen the list. For
 * a caller acting on a checkout of its own; `disposable` is one that is thrown
 * away afterwards, and keeps nothing to restore.
 */
export async function gitDiscardAll(
  repoPath: string,
  includeUntracked: boolean,
  options: { disposable?: boolean; via?: GitCallTarget } = {}
): Promise<GitDiscardOutcome> {
  requireGitBridge("Discarding changes")
  return gitCall<GitDiscardOutcome>(
    "git_discard_all",
    { repoPath, includeUntracked, ...(options.disposable ? { disposable: true } : {}) },
    options.via
  )
}

// What a discard, a hard reset or a forced branch delete took away. The Host
// keeps it for a while (`crates/cognia-git/src/recovery.rs`).

export async function gitRecoveryList(repoPath: string): Promise<GitRecoveryEntry[]> {
  if (!hasGitBridge()) return []
  return transport.call<GitRecoveryEntry[]>("git_recovery_list", { repoPath })
}

/** Where HEAD has been, newest first. */
export async function gitReflog(repoPath: string, max: number): Promise<GitReflogEntry[]> {
  if (!hasGitBridge()) return []
  return transport.call<GitReflogEntry[]>("git_reflog", { repoPath, max })
}

/**
 * Put discarded files back, or a dropped stash on the list again (the outcome
 * then names no files). A path where something else is now is skipped.
 */
export async function gitRecoveryRestore(
  repoPath: string,
  id: string,
  paths?: string[]
): Promise<GitRecoveryRestoreOutcome> {
  requireGitBridge("Restoring discarded files")
  return transport.call<GitRecoveryRestoreOutcome>("git_recovery_restore", {
    repoPath,
    id,
    ...(paths ? { paths } : {}),
  })
}

export async function gitRecoveryDrop(repoPath: string, id: string): Promise<void> {
  requireGitBridge("Deleting a recovery entry")
  await transport.call("git_recovery_drop", { repoPath, id })
}

export async function gitCommit(
  repoPath: string,
  message: string,
  amend: boolean,
  signoff: boolean,
  expected?: GitHeadExpectation,
  /** Commit these files as they are on disk, and leave the index to the rest. */
  paths?: string[]
): Promise<string> {
  requireGitBridge("Committing")
  return transport.call<string>("git_commit", {
    repoPath,
    message,
    amend,
    signoff,
    ...(expected ? { expected } : {}),
    ...(paths ? { paths } : {}),
  })
}

/** With `detach`, `name` is any commit and no branch is checked out after it. */
export async function gitCheckoutBranch(
  repoPath: string,
  name: string,
  options: { detach?: boolean } = {}
): Promise<void> {
  requireGitBridge("Switching branches")
  await transport.call("git_checkout_branch", {
    repoPath,
    name,
    ...(options.detach ? { detach: true } : {}),
  })
}

export async function gitCreateBranch(
  repoPath: string,
  name: string,
  checkout: boolean,
  from?: string
): Promise<void> {
  requireGitBridge("Creating a branch")
  await transport.call("git_create_branch", { repoPath, name, checkout, from: from ?? null })
}

export async function gitDeleteBranch(
  repoPath: string,
  name: string,
  force: boolean,
  expectedOid?: string
): Promise<void> {
  requireGitBridge("Deleting a branch")
  await transport.call("git_delete_branch", {
    repoPath,
    name,
    force,
    ...(expectedOid ? { expectedOid } : {}),
  })
}

export async function gitRenameBranch(
  repoPath: string,
  newName: string,
  old?: string
): Promise<void> {
  requireGitBridge("Renaming a branch")
  await transport.call("git_rename_branch", { repoPath, old: old ?? null, newName })
}

// --------------------------------------------------- worktrees (agent isolation)

/**
 * `git worktree add -b <branch> <path> [<baseRef>]`. Creates a linked worktree
 * on a fresh branch; rejects (throws) if the branch already exists / is checked
 * out elsewhere — the agent allocator relies on that as a collision guard.
 */
export async function gitWorktreeAdd(
  repoPath: string,
  path: string,
  branch: string,
  baseRef?: string,
  hookContext?: WorktreeHookContext
): Promise<void> {
  requireGitBridge("Adding a worktree")
  await transport.call("git_worktree_add", {
    repoPath,
    path,
    branch,
    baseRef: baseRef ?? null,
    ...(hookContext ? { hookContext } : {}),
  })
}

/** `git worktree remove [--force] <path>`, optionally deleting the branch. */
export async function gitWorktreeRemove(
  repoPath: string,
  path: string,
  force: boolean,
  deleteBranch?: string,
  hookContext?: WorktreeHookContext,
  expectedBranchOid?: string
): Promise<void> {
  requireGitBridge("Removing a worktree")
  await transport.call("git_worktree_remove", {
    repoPath,
    path,
    force,
    deleteBranch: deleteBranch ?? null,
    ...(hookContext ? { hookContext } : {}),
    ...(expectedBranchOid ? { expectedBranchOid } : {}),
  })
}

/**
 * Who is creating/removing the worktree, for the `WorktreeCreate` /
 * `WorktreeRemove` hook payload. Optional: the source-control panel passes
 * its user-driven ownership metadata. Managed callers go through the Registry
 * lifecycle sink instead of this manual Git seam.
 *
 * The Host that runs the git operation reports both events
 * (`git_worktree_add` / `git_worktree_remove` in
 * `crates/cognia-task-workspace-host/src/host_surface.rs`, ADR-0040), so
 * an operation a paired client asks for reports from the Host it ran on, with
 * the registry's payload: `worktree_path`, `workspace_root`, `branch`, `base`,
 * `owner_type`, `owner_ref`, `source`, and `force` and `reason` on removal.
 */
export interface WorktreeHookContext {
  sessionId?: string
  /** `worktree-panel` | another manual Git caller; defaults to `git-command`. */
  source?: string
  ownerType?: string
  ownerRef?: string
  /** Removal reason (`cleanup`, `prune`, `user`) — `WorktreeRemove` only. */
  reason?: string
}

/** `git worktree list --porcelain`, parsed. Empty on web (no git backend). */
export async function gitWorktreeList(repoPath: string): Promise<GitWorktree[]> {
  if (!hasGitBridge()) return []
  return transport.call<GitWorktree[]>("git_worktree_list", { repoPath })
}

/**
 * Stage all + commit inside a worktree so the agent's work lands on its branch.
 * Returns the new commit SHA, or `null` when the tree was already clean.
 */
export async function gitWorktreeCommit(
  worktreePath: string,
  message: string
): Promise<string | null> {
  requireGitBridge("Committing")
  return transport.call<string | null>("git_worktree_commit", { worktreePath, message })
}

/**
 * `git worktree prune` — drop administrative entries for worktrees whose
 * directories were removed out-of-band (crash/GC recovery). Reclaims the
 * `.git/worktrees/<id>` bookkeeping so a later branch delete isn't blocked by a
 * "checked out in a worktree" ref that no longer has a working tree. No-op on
 * web (no git backend).
 */
export async function gitWorktreePrune(repoPath: string): Promise<void> {
  requireGitBridge("Pruning worktrees")
  await transport.call("git_worktree_prune", { repoPath })
}

export async function gitFetch(
  repoPath: string,
  remote?: string,
  prune = false,
  refspec?: string,
  options: { token?: string; operationId?: string } = {}
): Promise<void> {
  requireGitBridge("Fetching")
  if (options.token && !refspec) throw new Error("A credentialed fetch names the ref it wants")
  await transport.call("git_fetch", {
    repoPath,
    remote: remote ?? null,
    prune,
    ...(refspec ? { refspec } : {}),
    // Exact commit, `refs/pull/N/head` or a branch; host-validated.
    ...(options.token ? { token: options.token } : {}),
    ...(options.operationId ? { operationId: options.operationId } : {}),
  })
}

export async function gitPull(
  repoPath: string,
  options: { remote?: string; branch?: string; rebase?: boolean; operationId?: string } = {}
): Promise<void> {
  requireGitBridge("Pulling")
  await transport.call("git_pull", {
    repoPath,
    remote: options.remote ?? null,
    branch: options.branch ?? null,
    rebase: options.rebase ?? false,
    ...(options.operationId ? { operationId: options.operationId } : {}),
  })
}

/** Where a push would go, by git's own rules, without pushing. */
export async function gitPushTarget(
  repoPath: string,
  options: { remote?: string; branch?: string; setUpstream?: boolean } = {}
): Promise<GitPushTarget> {
  requireGitBridge("Pushing")
  return transport.call<GitPushTarget>("git_push_target", {
    repoPath,
    ...(options.remote ? { remote: options.remote } : {}),
    ...(options.branch ? { branch: options.branch } : {}),
    ...(options.setUpstream ? { setUpstream: true } : {}),
  })
}

/**
 * Push one branch to one ref. `target` is what {@link gitPushTarget} answered
 * and the person confirmed: the push goes there and nowhere else, and refuses
 * with `targetChanged` when the branch or the remote has changed since.
 */
export async function gitPush(
  repoPath: string,
  options: {
    remote?: string
    branch?: string
    setUpstream?: boolean
    forceWithLease?: boolean
    expectedRemoteOid?: string
    target?: GitPushTarget
    operationId?: string
  } = {}
): Promise<GitPushResult> {
  requireGitBridge("Pushing")
  return transport.call<GitPushResult>("git_push", {
    repoPath,
    remote: options.remote ?? null,
    branch: options.branch ?? null,
    setUpstream: options.setUpstream ?? false,
    forceWithLease: options.forceWithLease ?? false,
    ...(options.expectedRemoteOid !== undefined
      ? { expectedRemoteOid: options.expectedRemoteOid }
      : {}),
    ...(options.target ? { target: options.target } : {}),
    ...(options.operationId ? { operationId: options.operationId } : {}),
  })
}

/** Pull, then push the branch it started on. */
export async function gitSync(
  repoPath: string,
  options: { operationId?: string } = {}
): Promise<AheadBehind> {
  requireGitBridge("Syncing")
  return transport.call<AheadBehind>("git_sync", {
    repoPath,
    ...(options.operationId ? { operationId: options.operationId } : {}),
  })
}

/** Progress of the fetch, pull, push or sync started with this id; `null` once it ended. */
export async function gitOperationStatus(
  repoPath: string,
  operationId: string
): Promise<GitOperationStatus | null> {
  if (!hasGitBridge()) return null
  return transport.call<GitOperationStatus | null>("git_operation_status", {
    repoPath,
    operationId,
  })
}

/** Ask it to stop. Its own call then ends, with `cancelled` or what it did. */
export async function gitOperationCancel(repoPath: string, operationId: string): Promise<boolean> {
  requireGitBridge("Stopping")
  return transport.call<boolean>("git_operation_cancel", { repoPath, operationId })
}

export async function gitRemoteAdd(repoPath: string, name: string, url: string): Promise<void> {
  requireGitBridge("Adding a remote")
  await transport.call("git_remote_add", { repoPath, name, url })
}

export async function gitRemoteRemove(repoPath: string, name: string): Promise<void> {
  requireGitBridge("Removing a remote")
  await transport.call("git_remote_remove", { repoPath, name })
}

export async function gitCreateTag(
  repoPath: string,
  name: string,
  message?: string,
  target?: string
): Promise<void> {
  requireGitBridge("Creating a tag")
  await transport.call("git_create_tag", {
    repoPath,
    name,
    message: message ?? null,
    target: target ?? null,
  })
}

export async function gitDeleteTag(repoPath: string, name: string): Promise<void> {
  requireGitBridge("Deleting a tag")
  await transport.call("git_delete_tag", { repoPath, name })
}

export async function gitPushTag(repoPath: string, name: string, remote: string): Promise<void> {
  requireGitBridge("Pushing a tag")
  await transport.call("git_push_tag", { repoPath, remote, name })
}

export async function gitReset(
  repoPath: string,
  mode: GitResetMode,
  target: string,
  options: { expected?: GitHeadExpectation; via?: GitCallTarget } = {}
): Promise<void> {
  requireGitBridge("Resetting")
  await gitCall(
    "git_reset",
    { repoPath, mode, target, ...(options.expected ? { expected: options.expected } : {}) },
    options.via
  )
}

/** Which copy goes back: the index, the working tree, or both. */
export interface GitRestoreTarget {
  staged?: boolean
  worktree?: boolean
  source?: string
  /** One hunk of another version, put into the working tree on its own. */
  hunkPatch?: string
}

export async function gitRestore(
  repoPath: string,
  paths: string[],
  { staged = false, worktree = !staged, source, hunkPatch }: GitRestoreTarget = {}
): Promise<void> {
  requireGitBridge("Restoring files")
  await transport.call("git_restore", {
    repoPath,
    paths,
    staged,
    worktree,
    source: source ?? null,
    ...(hunkPatch ? { hunkPatch } : {}),
  })
}

// Submodules, Git LFS and who a commit is from.

export async function gitSubmodules(repoPath: string): Promise<GitSubmodule[]> {
  if (!hasGitBridge()) return []
  return transport.call<GitSubmodule[]>("git_submodules", { repoPath })
}

export async function gitSubmoduleUpdate(
  repoPath: string,
  paths: string[],
  to: GitSubmoduleUpdateTo,
  options: { syncUrl?: boolean; operationId?: string } = {}
): Promise<void> {
  requireGitBridge("Updating a submodule")
  await transport.call("git_submodule_update", {
    repoPath,
    paths,
    to,
    syncUrl: options.syncUrl ?? false,
    operationId: options.operationId ?? null,
  })
}

const NO_LFS: GitLfsStatus = {
  client: null,
  filtersConfigured: false,
  total: 0,
  absent: 0,
  absentBytes: 0,
  files: [],
}

export async function gitLfsStatus(repoPath: string): Promise<GitLfsStatus> {
  if (!hasGitBridge()) return NO_LFS
  return transport.call<GitLfsStatus>("git_lfs_status", { repoPath })
}

export async function gitLfsInstall(repoPath: string): Promise<void> {
  requireGitBridge("Setting up Git LFS")
  await transport.call("git_lfs_install", { repoPath })
}

/** Download the content of these files, or of every one without `paths`. */
export async function gitLfsPull(
  repoPath: string,
  options: { paths?: string[]; operationId?: string } = {}
): Promise<void> {
  requireGitBridge("Downloading Git LFS files")
  await transport.call("git_lfs_pull", {
    repoPath,
    ...(options.paths ? { paths: options.paths } : {}),
    operationId: options.operationId ?? null,
  })
}

export async function gitIdentityReport(repoPath: string): Promise<GitIdentityReport | null> {
  if (!hasGitBridge()) return null
  return transport.call<GitIdentityReport>("git_identity_report", { repoPath })
}

/** Signs a commit that is on no branch. May wait for a passphrase on the Host. */
export async function gitSigningTest(
  repoPath: string,
  operationId?: string
): Promise<GitCommitSignature> {
  requireGitBridge("Testing the signature")
  return transport.call<GitCommitSignature>("git_signing_test", {
    repoPath,
    operationId: operationId ?? null,
  })
}

export async function gitCommitSignature(
  repoPath: string,
  sha: string
): Promise<GitCommitSignature | null> {
  if (!hasGitBridge()) return null
  return transport.call<GitCommitSignature>("git_commit_signature", { repoPath, sha })
}

/** Ask the remote whether it would take a push, without sending one. */
export async function gitPushCheck(
  repoPath: string,
  options: { remote?: string; branch?: string; operationId?: string } = {}
): Promise<GitPushCheck> {
  requireGitBridge("Checking the remote")
  return transport.call<GitPushCheck>("git_push_check", {
    repoPath,
    remote: options.remote ?? null,
    branch: options.branch ?? null,
    operationId: options.operationId ?? null,
  })
}

export async function gitStashPush(
  repoPath: string,
  options: { message?: string; includeUntracked?: boolean; keepIndex?: boolean } = {}
): Promise<void> {
  requireGitBridge("Stashing")
  await transport.call("git_stash_push", {
    repoPath,
    message: options.message ?? null,
    includeUntracked: options.includeUntracked ?? false,
    keepIndex: options.keepIndex ?? false,
  })
}

export async function gitStashPop(
  repoPath: string,
  index: number,
  expectedOid?: string
): Promise<void> {
  requireGitBridge("Applying a stash")
  await transport.call("git_stash_pop", {
    repoPath,
    index,
    ...(expectedOid ? { expectedOid } : {}),
  })
}

export async function gitStashApply(
  repoPath: string,
  index: number,
  expectedOid?: string
): Promise<void> {
  requireGitBridge("Applying a stash")
  await transport.call("git_stash_apply", {
    repoPath,
    index,
    ...(expectedOid ? { expectedOid } : {}),
  })
}

export async function gitStashDrop(
  repoPath: string,
  index: number,
  expectedOid?: string
): Promise<void> {
  requireGitBridge("Dropping a stash")
  await transport.call("git_stash_drop", {
    repoPath,
    index,
    ...(expectedOid ? { expectedOid } : {}),
  })
}

export async function gitResolveConflict(
  repoPath: string,
  path: string,
  resolution: { mergedContent?: string; side?: ConflictSide; expectedStages?: GitConflictStages }
): Promise<void> {
  requireGitBridge("Resolving a conflict")
  await transport.call("git_resolve_conflict", {
    repoPath,
    path,
    mergedContent: resolution.mergedContent ?? null,
    side: resolution.side ?? null,
    ...(resolution.expectedStages ? { expectedStages: resolution.expectedStages } : {}),
  })
}

/** `git init` — turn a plain directory into a repository. */
export async function gitInit(path: string): Promise<void> {
  requireGitBridge("Creating a repository")
  await transport.call("git_init", { path })
}

/** Clone a remote repository and return the canonical cloned worktree path. */
/** Guard rails for {@link gitCloneGuarded}. Every field has a host default. */
export interface GitCloneGuards {
  /** Hosts beyond github.com / gitlab.com / bitbucket.org. */
  allowedHosts?: string[]
  /** Checkout inside the guarded host operation, retaining credential/config isolation. */
  checkoutRef?: string
  /**
   * `--depth`. 0 clones full history, which is the default.
   *
   * Opt-in rather than the default it used to be: a shallow clone cannot be
   * rebased past its boundary, `git log` shows one commit, and `merge-base`
   * cannot answer — while the same checkout is handed to callers that ask for
   * exactly those. The host clones `--filter=blob:none` instead.
   */
  depth?: number
  /** Reject (and delete) a checkout above this size. Default 500. */
  maxSizeMb?: number
  /** Wall-clock budget. Default 120. */
  timeoutSecs?: number
  /**
   * One-shot credential for this clone only. The host sends it to git as an
   * `extraheader` keyed on the clone URL's host, with the user's global and
   * system Git config dropped, and skips the shared (public) object cache.
   * Never stored in the checkout, its remote, or any log.
   */
  token?: string
}

/**
 * Clone under guard rails — https only, host allow-list, no embedded
 * credentials, shallow, timed, size bounded.
 *
 * For callers that did not type the URL themselves (a plugin acquiring a
 * repository to document). {@link gitClone} stays unguarded for the Source
 * Control panel, where the user supplied the remote.
 */
export async function gitCloneGuarded(
  remoteUrl: string,
  destination: string,
  guards?: GitCloneGuards
): Promise<string> {
  requireGitBridge("Cloning")
  const cloned = await transport.call<string | HostWorkspaceRef>("git_clone_guarded", {
    remoteUrl,
    destination,
    guards,
  })
  if (typeof cloned === "string") return cloned
  if (cloned.kind === "plugin-cache") {
    return gitTargetFromPluginCache(cloned.pluginId, cloned.segments)
  }
  return gitTargetFromRemote(cloned.rootId, cloned.relativePath)
}

export interface ReadBlobAtRefOptions {
  /**
   * `null` means only "absent": a file that exists at the ref but is not UTF-8
   * text (binary, NUL bytes, UTF-16, a directory or symlink in its place)
   * throws instead. For readers that must not mistake an unreadable file for
   * a missing one, such as the review policy (postfix review P07).
   */
  requireText?: boolean
}

/**
 * Read a file as text at a revision. `null` means absent-at-that-ref or binary
 * — an ordinary answer when diffing two revisions; an unresolvable ref throws.
 * With `requireText`, `null` means absent only.
 */
export async function gitReadBlobAtRef(
  repoPath: string,
  gitRef: string,
  path: string,
  via?: GitCallTarget,
  options: ReadBlobAtRefOptions = {}
): Promise<string | null> {
  if (!hasGitBridge()) return null
  const args = { repoPath, gitRef, path }
  if (!options.requireText) return gitCall<string | null>("git_read_blob_at_ref", args, via)
  try {
    return await gitCall<string | null>("git_read_blob_at_ref", { ...args, requireText: true }, via)
  } catch (error) {
    if (!isContractInputViolation(error)) throw error
    // A Host older than `requireText` refuses the argument. Its lenient read
    // is exact for a file that reads as text; only its `null` cannot say
    // whether the file is absent or present but unreadable, so that answer
    // is refused rather than read as absent.
    const lenient = await gitCall<string | null>("git_read_blob_at_ref", args, via)
    if (lenient !== null) return lenient
    throw new Error(
      `upgrade_required: this Host cannot tell whether ${path} at ${gitRef} is absent or unreadable; update the Host`
    )
  }
}

function isContractInputViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "contract_input_violation"
  )
}

export async function gitClone(remoteUrl: string, destination: string): Promise<string> {
  requireGitBridge("Cloning")
  const cloned = await transport.call<string | { workspaceId: string; relativePath: string }>(
    "git_clone",
    { remoteUrl, destination }
  )
  return typeof cloned === "string"
    ? cloned
    : gitTargetFromRemote(cloned.workspaceId, cloned.relativePath)
}

/** Resolve the repository's effective local/global commit identity. */
export async function gitIdentity(repoPath: string): Promise<GitIdentity> {
  if (!hasGitBridge()) return { name: null, email: null }
  return transport.call<GitIdentity>("git_identity", { repoPath })
}

/** Set repository-local or user-global commit identity. */
export async function gitSetIdentity(
  repoPath: string,
  name: string,
  email: string,
  global: boolean
): Promise<void> {
  requireGitBridge("Setting the commit identity")
  await transport.call("git_set_identity", { repoPath, name, email, global })
}

/**
 * Append a line to the repo-root `.gitignore` (no-op when already present).
 * With `isPath`, `value` is one path and only that path is ignored, whatever
 * characters its name has.
 */
export async function gitIgnoreAdd(
  repoPath: string,
  value: string,
  options: { isPath?: boolean } = {}
): Promise<void> {
  requireGitBridge("Ignoring a path")
  await transport.call("git_ignore_add", {
    repoPath,
    pattern: value,
    ...(options.isPath ? { isPath: true } : {}),
  })
}

export async function gitMerge(repoPath: string, branch: string): Promise<void> {
  requireGitBridge("Merging")
  await transport.call("git_merge", { repoPath, branch })
}

export async function gitMergeAbort(repoPath: string): Promise<void> {
  requireGitBridge("Aborting a merge")
  await transport.call("git_merge_abort", { repoPath })
}

export async function gitRebase(repoPath: string, onto: string): Promise<void> {
  requireGitBridge("Rebasing")
  await transport.call("git_rebase", { repoPath, onto })
}

export async function gitCherryPick(repoPath: string, sha: string): Promise<void> {
  requireGitBridge("Cherry-picking")
  await transport.call("git_cherry_pick", { repoPath, sha })
}

export async function gitRevert(repoPath: string, sha: string): Promise<void> {
  requireGitBridge("Reverting")
  await transport.call("git_revert", { repoPath, sha })
}

export async function gitSequencerContinue(repoPath: string): Promise<void> {
  requireGitBridge("Continuing")
  await transport.call("git_sequencer_continue", { repoPath })
}

export async function gitSequencerAbort(repoPath: string): Promise<void> {
  requireGitBridge("Aborting")
  await transport.call("git_sequencer_abort", { repoPath })
}

/** Commits in `base..HEAD`, oldest first — the rows for the interactive rebase editor. */
export async function gitRebaseCommits(repoPath: string, base: string): Promise<GitCommit[]> {
  if (!hasGitBridge()) return []
  return transport.call<GitCommit[]>("git_rebase_commits", { repoPath, base })
}

export async function gitInteractiveRebase(
  repoPath: string,
  base: string,
  entries: RebaseTodoEntry[],
  options?: { expected?: GitHeadExpectation; expectedBase?: string }
): Promise<void> {
  requireGitBridge("Rebasing")
  await transport.call("git_interactive_rebase", {
    repoPath,
    base,
    entries,
    ...(options?.expected ? { expected: options.expected } : {}),
    ...(options?.expectedBase ? { expectedBase: options.expectedBase } : {}),
  })
}

// ── Stacked branches ───────────────────────────────────────────────────────

export async function gitStackCapabilities(repoPath: string): Promise<GitStackCapabilities | null> {
  if (!hasGitBridge()) return null
  return transport.call<GitStackCapabilities>("git_stack_capabilities", { repoPath })
}

/** Every recorded parent pointer in the repository, as `[child, parent]`. */
export async function gitStackParents(repoPath: string): Promise<Array<[string, string]>> {
  if (!hasGitBridge()) return []
  return transport.call<Array<[string, string]>>("git_stack_parents", { repoPath })
}

/** Record (or, with null, clear) a branch's parent. */
export async function gitStackSetParent(
  repoPath: string,
  branch: string,
  parent: string | null
): Promise<void> {
  requireGitBridge("Recording a stack parent")
  await transport.call("git_stack_set_parent", { repoPath, branch, parent })
}

export async function gitStackValidate(
  repoPath: string,
  branches: string[]
): Promise<GitStackLayerState[]> {
  if (!hasGitBridge()) return []
  return transport.call<GitStackLayerState[]>("git_stack_validate", { repoPath, branches })
}

export async function gitStackRestack(
  repoPath: string,
  onto: string,
  branches: string[]
): Promise<GitRestackOutcome> {
  requireGitBridge("Restacking")
  return transport.call<GitRestackOutcome>("git_stack_restack", { repoPath, onto, branches })
}

/** Previously recorded tips for a branch, newest first, as `[ref, oid]`. */
export async function gitStackHistory(
  repoPath: string,
  branch: string
): Promise<Array<[string, string]>> {
  if (!hasGitBridge()) return []
  return transport.call<Array<[string, string]>>("git_stack_history", { repoPath, branch })
}

/** Undo one branch's move, using a tip a restack pinned. */
export async function gitStackRevert(
  repoPath: string,
  branch: string,
  historyRef: string
): Promise<string> {
  requireGitBridge("Undoing a restack")
  return transport.call<string>("git_stack_revert", { repoPath, branch, historyRef })
}

/**
 * `expectedHeads` are the tips that were checked; a branch that moved since is
 * not pushed.
 */
export async function gitStackPush(
  repoPath: string,
  remote: string,
  branches: string[],
  expectedHeads?: Record<string, string>
): Promise<GitStackPushOutcome> {
  requireGitBridge("Pushing a stack")
  return transport.call<GitStackPushOutcome>("git_stack_push", {
    repoPath,
    remote,
    branches,
    ...(expectedHeads ? { expectedHeads } : {}),
  })
}

/** The restack that stopped on a conflict, if one is waiting. */
export async function gitStackPending(repoPath: string): Promise<GitPendingRestack | null> {
  if (!hasGitBridge()) return null
  return transport.call<GitPendingRestack | null>("git_stack_pending", { repoPath })
}

/** Give a waiting restack up. No branch has moved yet. */
export async function gitStackCancel(repoPath: string): Promise<void> {
  requireGitBridge("Giving up a restack")
  await transport.call("git_stack_cancel", { repoPath })
}

// The fs watcher lives in Tauri managed state and is NOT a companion RPC —
// remote clients rely on the forwarded `git://status-changed` WS event, so
// these two stay `isTauri()`-gated (not `hasGitBridge()`).

export async function gitWatchStart(repoPath: string): Promise<void> {
  if (!isTauri()) return
  await transport.call("git_watch_start", { repoPath })
}

export async function gitWatchStop(repoPath: string): Promise<void> {
  if (!isTauri()) return
  await transport.call("git_watch_stop", { repoPath })
}

/** A file to open on arrival at `/source-control`. */
export interface SourceControlSelection {
  path: string
  /** The index side of the file rather than the working tree. */
  staged?: boolean
}

const SOURCE_CONTROL_PATH = "/source-control"

/** `?root=` on `/source-control`: which repository or worktree to bind to. */
export const SOURCE_CONTROL_ROOT_PARAM = "root"
/** `?path=` on `/source-control`: the repo-relative file to select. */
export const SOURCE_CONTROL_PATH_PARAM = "path"
/** `?staged=1` on `/source-control`: select that file's staged side. */
export const SOURCE_CONTROL_STAGED_PARAM = "staged"
/** `?changeset=` on `/source-control`: open Agent changes on that changeset. */
export const SOURCE_CONTROL_CHANGESET_PARAM = "changeset"

/** `?branch=` on `/source-control`: the branch the link was made on. */
export const SOURCE_CONTROL_BRANCH_PARAM = "branch"
/** `?tool=` on `/source-control`: open one of the page's tools. */
export const SOURCE_CONTROL_TOOL_PARAM = "tool"

/** Build a `/source-control` route URL bound to a repository root, file selection, or changeset. */
export function sourceControlHref(
  target: string | null,
  selection?: SourceControlSelection,
  changesetId?: string,
  handoff: { branch?: string | null; tool?: SourceControlTool } = {}
): string {
  const query: string[] = []
  if (target) query.push(`${SOURCE_CONTROL_ROOT_PARAM}=${encodeURIComponent(target)}`)
  if (selection) {
    query.push(`${SOURCE_CONTROL_PATH_PARAM}=${encodeURIComponent(selection.path)}`)
    if (selection.staged) query.push(`${SOURCE_CONTROL_STAGED_PARAM}=1`)
  }
  if (changesetId) {
    query.push(`${SOURCE_CONTROL_CHANGESET_PARAM}=${encodeURIComponent(changesetId)}`)
  }
  if (handoff.branch) {
    query.push(`${SOURCE_CONTROL_BRANCH_PARAM}=${encodeURIComponent(handoff.branch)}`)
  }
  if (handoff.tool) query.push(`${SOURCE_CONTROL_TOOL_PARAM}=${handoff.tool}`)
  return query.length > 0 ? `${SOURCE_CONTROL_PATH}?${query.join("&")}` : SOURCE_CONTROL_PATH
}
