/**
 * Wire types for the Source Control seam — mirror the Rust DTOs in
 * `src-tauri/src/git/types.rs` 1:1 (serde `camelCase`).
 */

export type GitFileStatus =
  "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflicted" | "typeChanged"

export type GitStatusGroup = "staged" | "changes" | "merge"

export interface GitFileChange {
  /** Repo-relative path, forward slashes. */
  path: string
  /** Original path for renames; `null` otherwise. */
  origPath: string | null
  status: GitFileStatus
  staged: boolean
  group: GitStatusGroup
  /** Changes whenever this row's diff could. Absent means it may have. */
  stamp?: string
  /** Set for a submodule, whose row stands for a commit and not for a file. */
  submodule?: GitSubmoduleChange
}

/** Why a submodule is among the changes of its parent. */
export interface GitSubmoduleChange {
  /** Another commit than the one this side is compared with. */
  commitChanged: boolean
  /** Tracked files were edited inside. Staging the row does not take them. */
  modified: boolean
  untracked: boolean
}

export interface GitSubmoduleCommit {
  oid: string
  summary: string
}

/** What committing the checked-out pointer would change for the parent. */
export interface GitSubmodulePointerChange {
  /** Commits the parent would gain and lose. */
  ahead: number
  behind: number
  /** Newest first: the gained ones, or the lost ones when none is gained. */
  commits: GitSubmoduleCommit[]
  /** One of the two commits is not in the checkout, so nothing can be said. */
  unknown: boolean
}

export interface GitSubmodule {
  name: string
  path: string
  url: string | null
  /** `.gitmodules` names another url than the one this checkout fetches from. */
  urlChanged: boolean
  initialized: boolean
  /** The commit the parent's last commit records. */
  recordedOid: string | null
  /** The commit the parent's index records. */
  stagedOid: string | null
  checkedOutOid: string | null
  branch: string | null
  /** Changed files inside the submodule, staged or not. */
  changedFiles: number
  /** From the recorded commit to the checked-out one. */
  pointer: GitSubmodulePointerChange | null
}

/** The commit the parent records, or the newest of the branch that is followed. */
export type GitSubmoduleUpdateTo = "recorded" | "latest"

/**
 * `notCheckedOut` and `missing` both leave a three-line pointer in the working
 * tree; the content of the first is already on this machine. `notAPointer` was
 * committed in full although `.gitattributes` gives it to LFS.
 */
export type GitLfsFileState = "present" | "notCheckedOut" | "missing" | "deleted" | "notAPointer"

export interface GitLfsFile {
  path: string
  size: number | null
  state: GitLfsFileState
}

export interface GitLfsStatus {
  /** Version of the `git-lfs` client, or `null` when git cannot find one. */
  client: string | null
  filtersConfigured: boolean
  total: number
  /** How many files have only their pointer here, and their size together. */
  absent: number
  absentBytes: number
  /** The absent ones first. Cut off in a repository with very many. */
  files: GitLfsFile[]
}

/** One effective Git setting and the level it is set at. */
export interface GitConfigValue {
  /** `null` when it is set outside a repository this device is let into. */
  value: string | null
  /** `system`, `global`, `local`, `worktree`, `command` or `environment`. */
  scope: string
}

export type GitSigningFormat = "openpgp" | "ssh" | "x509"

export interface GitSigningConfig {
  enabled: boolean
  /** The level `commit.gpgSign` is set at; `null` while it is the default. */
  enabledBy: string | null
  format: GitSigningFormat
  key: GitConfigValue | null
  /** The key is a file, and it is not there. */
  keyFileMissing: boolean
  /** Without it SSH signatures can be made but not attributed to anybody. */
  allowedSigners: boolean
}

export interface GitRemoteIdentity {
  name: string
  url: string
  protocol: string
  host: string | null
  user: string | null
  /** The url itself carries a password or token. */
  hasEmbeddedSecret: boolean
  /** Programs git asks for credentials, by name only. Empty over SSH. */
  credentialHelpers: string[]
}

/** Who commits, how that is signed, and as whom it is pushed. */
export interface GitIdentityReport {
  authorName: GitConfigValue | null
  authorEmail: GitConfigValue | null
  /** Only when the committer is set to differ from the author. */
  committerName: GitConfigValue | null
  committerEmail: GitConfigValue | null
  signing: GitSigningConfig
  remotes: GitRemoteIdentity[]
}

/** `unverifiable`: signed, but this machine lacks what it takes to check it. */
export type GitSignatureState =
  "none" | "good" | "untrusted" | "expired" | "revoked" | "bad" | "unverifiable"

export interface GitCommitSignature {
  state: GitSignatureState
  format: GitSigningFormat | null
  signer: string | null
  key: string | null
}

/**
 * The branch and commit a person was looking at when they confirmed something.
 * `branch: null` is a detached HEAD, `head: null` a repository without commits:
 * both are states to match, not "unknown". A command given one refuses with
 * `targetChanged` when the repository is no longer there.
 */
export interface GitHeadExpectation {
  branch: string | null
  head: string | null
}

export interface GitStatus {
  branch: string | null
  /** Commit HEAD is on; `null` before the first commit. */
  headOid?: string | null
  upstream: string | null
  /** Commit OID of the upstream tracking ref when status was read. */
  upstreamOid?: string | null
  /** Default remote that publishing the current branch will target. */
  publishRemote?: string | null
  ahead: number
  behind: number
  staged: GitFileChange[]
  changes: GitFileChange[]
  merge: GitFileChange[]
  isRebasing: boolean
  isMerging: boolean
}

export interface GitDiffLine {
  /** `"context"` | `"add"` | `"del"`. */
  kind: string
  content: string
}

export interface GitHunk {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  /** Self-contained unified patch (file header + this `@@` block). */
  patch: string
  lines: GitDiffLine[]
}

export interface GitDiff {
  path: string
  oldContent: string
  newContent: string
  hunks: GitHunk[]
  isBinary: boolean
  /**
   * The two sides together exceeded the host's full-text cap
   * (`FULL_CONTENT_CAP` in `crates/cognia-git/src/diff.rs`), so `oldContent` /
   * `newContent` are empty and only hunks were sent. Optional because
   * client-built diffs (agent runs, delegate patches, editor compare) never
   * set it.
   */
  contentOmitted?: boolean
  /**
   * The hunks did not fit either and end early; the last one has an empty
   * `patch` when it was cut in the middle. Read for a decision, or to write
   * anything back, the file has to be asked for whole (`includeFullContent`).
   */
  hunksTruncated?: boolean
  /** Resolved client-side from the path extension (not sent by Rust). */
  language?: string | null
}

export interface GitBranch {
  name: string
  isCurrent: boolean
  isRemote: boolean
  /** The commit it points at; what deleting it is confirmed against. */
  tipOid?: string | null
  upstream: string | null
  ahead: number
  behind: number
  /**
   * Working directory of the worktree holding this branch, or `null` when no
   * worktree has it checked out.
   *
   * Git refuses to check out a branch a second worktree already holds, and
   * this app creates those worktrees itself for isolated runs (ADR-0111), so
   * a picker that cannot see the placement offers a checkout it knows will
   * fail. The main checkout fills this too, beside `isCurrent`.
   *
   * `null` on remote-tracking refs, and `null` when the host's git could not
   * report its worktrees, which reads as "placement unknown" rather than
   * "definitely free" (`git_branches` degrades rather than failing).
   */
  checkedOutIn: string | null
  /**
   * Whether that worktree is `git worktree lock`ed. A Cognia-managed row is
   * locked with `cognia:<workspaceId>` and owned by the Registry, so removal
   * is refused. Always `false` when `checkedOutIn` is `null`.
   */
  checkoutLocked: boolean
}

export interface GitStashEntry {
  index: number
  /** The stash commit. It names the entry; `index` shifts with every stash. */
  oid: string
  /** The commit holding the untracked files it took along, when it did. */
  untrackedOid?: string | null
  message: string
  branch: string | null
}

/** One place HEAD has been. */
export interface GitReflogEntry {
  oid: string
  /** What moved it there, in Git's words: `commit: …`, `reset: moving to …`. */
  action: string
  /** Subject of the commit, `null` once the commit itself is gone. */
  subject: string | null
  atMs: number
}

/**
 * One entry from `git worktree list --porcelain`. Used by the agent-team
 * per-dispatch isolation layer; agent worktrees carry a branch named
 * `agent/<runId>/<teammate>/<taskId>`.
 */
export interface GitWorktree {
  path: string
  branch: string | null
  head: string | null
  locked: boolean
  lockReason: string | null
  prunable: boolean
  pruneReason: string | null
  isMain: boolean
}

export type ConflictSideState = "text" | "binary" | "absent"

/** Blob ids of the three sides; `null` where a side has no such file. */
export interface GitConflictStages {
  ours: string | null
  theirs: string | null
  base: string | null
}

export interface GitConflict {
  path: string
  /** Which conflict this is; a resolution is only taken for the same one. */
  stages?: GitConflictStages
  ours: string
  theirs: string
  base: string | null
  oursState?: ConflictSideState
  theirsState?: ConflictSideState
  baseState?: ConflictSideState
  isBinary?: boolean
}

export interface GitCommit {
  hash: string
  shortHash: string
  summary: string
  body: string
  authorName: string
  authorEmail: string
  authoredAtMs: number
  parents: string[]
}

/** Exactly what a push writes and where; confirmed as shown, pushed as shown. */
export interface GitPushTarget {
  remote: string
  /** Where that remote pushes to, without credentials. For reading only. */
  url: string
  /** Identifies that place; `url` may be shortened for a paired device. */
  remoteId: string
  /** The local branch, when a branch is what is pushed. */
  branch: string | null
  /** The commit that is sent. */
  sourceOid: string
  /** Full name of the ref written on the remote. */
  targetRef: string
  /** Where that ref was when this repository last heard of it. */
  remoteOid: string | null
}

export interface GitPushResult {
  target: GitPushTarget
  /** The remote already had this commit at that ref. */
  upToDate: boolean
}

/** Whether the remote would let a push in. Nothing was sent. */
export interface GitPushCheck {
  target: GitPushTarget
  upToDate: boolean
  /** Let in, but turned down: the remote has commits this branch does not. */
  behindRemote: boolean
}

/** One file a discard would touch, and what it looked like when it was shown. */
export interface GitDiscardTarget {
  path: string
  tracked: boolean
  stamp: string | null
}

export interface GitDiscardPreview {
  expected: GitHeadExpectation
  targets: GitDiscardTarget[]
}

export interface GitDiscardOutcome {
  discarded: string[]
  failed: Array<{ path: string; error: string }>
  /** The recovery entry holding what was taken away. */
  recoveryId: string | null
}

export type GitRecoveryKind = "discard" | "reset" | "branchDelete" | "stashDrop"

/** Something the Host kept before throwing it away, for a limited time. */
export interface GitRecoveryEntry {
  id: string
  kind: GitRecoveryKind
  createdAtMs: number
  expiresAtMs: number
  /** The worktree it happened in. */
  rootDir: string
  branch: string | null
  /** The pinned commit, for everything but `discard`. */
  oid: string | null
  /** Subject of that commit; for a stash, its message. */
  subject: string | null
  /** The files, for `discard`. */
  files: Array<{ path: string; kind: "untracked" | "modified" | "deleted" }>
}

export interface GitRecoveryRestoreOutcome {
  restored: string[]
  /** Left alone because something else is at the path now. */
  skipped: string[]
}

/** Where a running fetch, pull or push has got to. */
export interface GitOperationStatus {
  /** The git command running now. */
  step: string
  /** Git's own name for what it is counting, e.g. `Receiving objects`. */
  activity: string | null
  percent: number | null
  stopping: boolean
}

export interface GitRemote {
  name: string
  fetchUrl: string
  pushUrl: string
}

export interface GitIdentity {
  name: string | null
  email: string | null
}

export interface GitTag {
  name: string
  targetHash: string
  message: string | null
  isAnnotated: boolean
}

/** Reset modes mirroring `git reset --soft|--mixed|--hard`. */
export type GitResetMode = "soft" | "mixed" | "hard"

export type GitRefKind = "branch" | "remoteBranch" | "tag" | "head"

export interface GitRef {
  name: string
  /** Full unambiguous ref name (`refs/heads/...`, `refs/tags/...`, `refs/remotes/...`, or `HEAD`). */
  fullName?: string
  kind: GitRefKind
  /** Commit the ref points at (annotated tags / symbolic refs peeled). */
  targetHash: string
}

// ---------------------------------------------------------- commit graph

/** A line segment crossing one graph row's vertical band. */
export interface GraphEdge {
  /** Lane the segment occupies at the top of the row's cell. */
  fromLane: number
  /** Lane the segment occupies at the bottom of the row's cell. */
  toLane: number
  /** Palette color index (`lane % paletteLength`). */
  color: number
}

/** One rendered row: the commit, its node lane/color, edges, and ref badges. */
export interface GraphRow {
  commit: GitCommit
  /** Lane the commit's node sits in. */
  lane: number
  /** Node color = palette index for its lane. */
  color: number
  /** Segments passing through this row's cell band (to the next row). */
  edges: GraphEdge[]
  /** Refs pointing at this commit. */
  refs: GitRef[]
}

export interface CommitGraphLayout {
  rows: GraphRow[]
  /** Max simultaneous lanes — drives the SVG cell width. */
  laneCount: number
}

/** Interactive-rebase action for a commit (mirrors git's todo verbs). */
export type RebaseAction = "pick" | "reword" | "squash" | "fixup" | "drop"

/** One row of an interactive-rebase plan, in final (top→bottom) order. */
export interface RebaseTodoEntry {
  sha: string
  action: RebaseAction
  /** New message for `reword` (collected up-front in the dialog). */
  message?: string
}

/** One blamed line: which commit last touched it, author, time, and content. */
export interface GitBlameLine {
  lineNumber: number
  commitHash: string
  shortHash: string
  authorName: string
  authoredAtMs: number
  summary: string
  content: string
}

export type GitOperationKind = "merge" | "rebase" | "cherryPick" | "revert"

export interface GitRepoState {
  isRepo: boolean
  rootDir: string | null
  detachedHead: boolean
  operationInProgress: GitOperationKind | null
}

/**
 * Everything the Source Control view shows about a repository, read together
 * so its parts describe the same moment. Only `repoState` is filled for a
 * directory that is not a repository.
 */
export interface GitRepoSnapshot {
  repoState: GitRepoState
  status: GitStatus | null
  branches: GitBranch[]
  stashes: GitStashEntry[]
  conflicts: GitConflict[]
  worktrees: GitWorktree[]
  /** `[child, parent]` pairs of the recorded stacks. */
  stackParents: Array<[string, string]>
}

export interface AheadBehind {
  ahead: number
  behind: number
  pulled?: boolean
  pushed?: boolean
  pushError?: string | null
}

export type ConflictSide = "ours" | "theirs"

/** Distinct failure kinds the Rust `GitError` serializes as `{ kind, detail }`. */
export type GitErrorKind =
  | "notARepo"
  | "notFound"
  | "dirtyWorkingTree"
  | "mergeConflict"
  /** Git refused to move a branch a second worktree already holds. */
  | "branchCheckedOutElsewhere"
  /** What was confirmed changed since it was shown; nothing was written. */
  | "targetChanged"
  /** `branch -d` refused an unmerged branch. `-D` is the escalation. */
  | "branchNotFullyMerged"
  | "authRequired"
  | "identityRequired"
  | "signingFailed"
  | "networkFailed"
  | "patchFailed"
  | "lockHeld"
  /** A git call ran past its budget and was killed. */
  | "timedOut"
  /** A git call was cancelled by its caller and was killed. */
  | "cancelled"
  | "diskFull"
  | "gitNotInstalled"
  | "libgit2"
  | "commandFailed"
  | "invalidArgument"

export interface GitErrorPayload {
  kind: GitErrorKind
  detail?: string
}

/** Frozen inert status for the web/mobile (non-Tauri) fallback. */
export const EMPTY_STATUS: GitStatus = Object.freeze({
  branch: null,
  upstream: null,
  ahead: 0,
  behind: 0,
  staged: [],
  changes: [],
  merge: [],
  isRebasing: false,
  isMerging: false,
}) as GitStatus

export const EMPTY_REPO_STATE: GitRepoState = Object.freeze({
  isRepo: false,
  rootDir: null,
  detachedHead: false,
  operationInProgress: null,
}) as GitRepoState

// --------------------------------------------------------------- UI settings

/** Who writes an AI commit message. See {@link GitCommitAiSettings.source}. */
export type GitCommitAiSource = "agent" | "model"

/** AI commit-message generation preferences (under `AppSettings.gitSettings`). */
export interface GitCommitAiSettings {
  /** Master toggle — when false the Sparkles button is hidden. */
  enabled: boolean
  /**
   * What writes the message. `"agent"` (the default) runs the agent the
   * composer has selected: a local external agent (Codex, Claude Code, …) in
   * read-only plan mode inside the repository, or a configuration the paired
   * host owns. The built-in lane has no separate agent process, so it uses the
   * utility model below either way. `"model"` always uses the utility model.
   * Absent on settings saved before the field existed, which read as `"agent"`.
   */
  source?: GitCommitAiSource
  /** Constrain the generated message to the Conventional Commits format. */
  conventionalCommits: boolean
  /** Optional extra steering appended to the system prompt. */
  customInstructions?: string
  /**
   * Provider/model override for generation (mirrors `UtilityModelConfig`).
   * Empty → falls back to the chat default model. Kept as flat fields so this
   * type stays free of a `lib/` dependency.
   */
  providerOverride?: string
  model?: string
}

/**
 * Shared shape for the diff-oriented AI features (per-hunk review, change
 * explanation). Mirrors {@link GitCommitAiSettings} minus the commit-only
 * `conventionalCommits` knob.
 */
export interface GitAiFeatureSettings {
  /** Master toggle — when false the feature's entry button is hidden. */
  enabled: boolean
  /** Optional extra steering appended to the system prompt. */
  customInstructions?: string
  /** Provider/model override (mirrors `UtilityModelConfig`). Empty → chat default. */
  providerOverride?: string
  model?: string
}

/** Severity of an AI review finding on a single hunk. */
export type HunkFindingSeverity = "info" | "warning" | "critical"

/** An AI review note attached to one hunk (persisted advisory, not a git effect). */
export interface HunkAiFinding {
  severity: HunkFindingSeverity
  note: string
}

/** Source Control feature preferences persisted on `AppSettings.gitSettings`. */
export interface GitUiSettings {
  commitMessageAI: GitCommitAiSettings
  /** AI per-hunk code review of a working-tree file diff. */
  reviewAI?: GitAiFeatureSettings
  /** AI natural-language explanation of a file/commit diff. */
  explainAI?: GitAiFeatureSettings
  /**
   * Panel view/workflow preferences. Stored as an all-optional partial and
   * resolved at read time by `resolveSourceControlPanelPrefs` (leaf module —
   * imported type-only to avoid a cycle), so older installs pick up new fields
   * without a Dexie migration.
   */
  panel?: import("../../lib/git/panel-prefs").PartialSourceControlPanelPrefs
}

/** Forward-compat defaults merged by `lib/db/settings.ts:getSettings()`. */
export const DEFAULT_GIT_SETTINGS: GitUiSettings = {
  // On by default: generation only ever runs on an explicit click, and the
  // staged diff is PII-gated before it leaves the app. Hidden behind an
  // off-by-default switch, the button was simply never found.
  commitMessageAI: {
    enabled: true,
    source: "agent",
    conventionalCommits: true,
  },
  reviewAI: {
    enabled: false,
  },
  explainAI: {
    enabled: false,
  },
}

/**
 * How a repository's trunk was determined.
 *
 * Kept because "the remote told us" and "we guessed" are different facts, and a
 * caller that roots a stack on the answer needs to tell them apart.
 */
export type GitDefaultBranchSource = "remoteHead" | "remoteBranch" | "localBranch" | "guess"

export const GIT_DEFAULT_BRANCH_SOURCES = [
  "remoteHead",
  "remoteBranch",
  "localBranch",
  "guess",
] as const satisfies readonly GitDefaultBranchSource[]

/** A repository's trunk, and how sure the backend is of it. */
export interface GitDefaultBranch {
  /** Short name, e.g. `main` — never `origin/main`. */
  branch: string
  source: GitDefaultBranchSource
  /** Whether the name resolves to a commit, locally or as a tracking ref. */
  exists: boolean
}

// ── Stacked branches (crates/cognia-git/src/stack.rs) ──────────────────────

/** What this machine's git can do, probed rather than assumed from a version. */
export interface GitStackCapabilities {
  /** `git --version`, verbatim. */
  version: string
  /** `git replay` exists — restacking can leave every working tree alone. */
  replay: boolean
  /**
   * `git replay` takes `--ref-action`, which means its default is to write refs
   * itself. Surfaced because the difference is not cosmetic: under that default
   * `--contained` moves every branch inside the replayed range.
   */
  replayRefAction: boolean
  /** `push --force-if-includes` exists — a lease a background fetch cannot satisfy. */
  forceIfIncludes: boolean
}

/** One layer of a stack, as git reports it rather than as anyone recorded it. */
export interface GitStackLayerState {
  branch: string
  /** The recorded parent, or null for the bottom layer. */
  parent: string | null
  /** Resolved tip, or null when the branch does not exist. */
  head: string | null
  /**
   * Whether the parent is actually an ancestor of this branch. False means the
   * layer is behind: publishing it produces a pull request whose diff includes
   * its parent's work.
   */
  containsParent: boolean
  /**
   * Worktree this branch is checked out in, when it is one. A restack moves the
   * ref without moving files, so such a layer is refused rather than left
   * disagreeing with its own HEAD.
   */
  checkedOutIn: string | null
}

export type GitRestackMethod = "replay" | "rebase"

export interface GitStackRefUpdate {
  branch: string
  from: string
  to: string
  /** Where the previous tip was pinned, so the move can be undone. */
  historyRef: string
}

export interface GitStackConflict {
  branch: string
  /** Scratch worktree the rebase stopped in — the only place to resolve it. */
  worktree: string
}

export interface GitRestackOutcome {
  method: GitRestackMethod
  updates: GitStackRefUpdate[]
  conflict: GitStackConflict | null
}

/** A restack that stopped on a conflict. Running it again continues it. */
export interface GitPendingRestack {
  onto: string
  branches: string[]
  /** The layer that stopped. */
  branch: string
  /** The worktree holding the conflict. */
  worktree: string
  /** Paths still unmerged there; empty once everything is staged. */
  unresolved: string[]
}

export interface GitStackPushOutcome {
  /** Branches the remote did not have at this commit before. */
  pushed: string[]
  /** Branches the remote already had at this commit. */
  unchanged: string[]
  /** False when the remote could not promise all-or-nothing. */
  atomic: boolean
  /** False when this git could only offer the weaker `--force-with-lease`. */
  forceIfIncludes: boolean
}

/** Cache key for a working-tree / staged file diff. */
export function fileDiffKey(path: string, staged: boolean): string {
  return `${staged ? "s" : "w"}:${path}`
}

/** Cache key for a commit's per-file diff (Timeline). */
export function commitDiffKey(sha: string, path: string): string {
  return `c:${sha}:${path}`
}

/**
 * Whether a diff cache key names a working-tree or staged diff, i.e. one that
 * goes stale when the working tree or index moves. Commit diffs (`c:`) are
 * immutable per sha and never do.
 */
export function isWorkingDiffKey(key: string): boolean {
  return key.startsWith("w:") || key.startsWith("s:")
}

/** Narrow an unknown thrown value to a structured `GitErrorPayload` when possible. */
export function asGitError(err: unknown): GitErrorPayload | null {
  if (typeof err !== "object" || err === null) return null
  if ("kind" in err && typeof (err as { kind: unknown }).kind === "string") {
    return err as GitErrorPayload
  }
  // Companion HTTP/WebRTC transports carry typed Git errors in `details.gitError`
  // and/or `code = "git:<kind>"` so paired clients share desktop recovery flows.
  const record = err as {
    code?: unknown
    message?: unknown
    details?: { gitError?: unknown } | null
  }
  if (
    record.details &&
    typeof record.details === "object" &&
    record.details.gitError &&
    typeof record.details.gitError === "object" &&
    "kind" in record.details.gitError &&
    typeof (record.details.gitError as { kind: unknown }).kind === "string"
  ) {
    return record.details.gitError as GitErrorPayload
  }
  if (typeof record.code === "string" && record.code.startsWith("git:")) {
    const kind = record.code.slice("git:".length) as GitErrorKind
    if (kind.length > 0) {
      return {
        kind,
        ...(typeof record.message === "string" ? { detail: record.message } : {}),
      }
    }
  }
  return null
}
