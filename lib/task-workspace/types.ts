/**
 * TypeScript contract types for Task Workspaces.
 *
 * Defines managed workspace records, provisioning and root leases, resource
 * tracking timelines, multi-root workspace bundles and handoffs, and code
 * snapshot/result transfers.
 */

import type { WorkspaceBaseSpec } from "@cognia/plugin-contract/lib/task-workspace/types"
export type { WorkspaceBaseSpec } from "@cognia/plugin-contract/lib/task-workspace/types"

export type TaskWorkspaceState = "active" | "ready" | "applied" | "conflict" | "expired"
export type TaskRunState = "running" | "settling" | "ready" | "failed" | "cancelled"
export type ChangeKind = "created" | "modified" | "deleted" | "renamed"
export type ContributionOrigin = "agent" | "user" | "unknown"
/** Execution authority owning a retained run, independent of current UI routing. */
export type TaskWorkspaceOrigin =
  { kind: "local" } | { kind: "remote"; hostId: string; accountId?: string }

export interface TaskWorkspaceRunRef {
  runId: string
  workspaceRoot: string
  origin?: TaskWorkspaceOrigin
}
export type ResourceCaptureClass = "source" | "generated"
export type ResourceEventEvidence = "watcher" | "tool" | "reconcile"
export type ResourceTimelineCompleteness = "complete" | "resyncRequired" | "reconciled"

export interface ResourceTrackingPolicy {
  generatedOutputRoots: string[]
  autoDetect: boolean
}

export interface BeginTaskWorkspaceTurn {
  /** Capture an explicitly Local working copy without moving execution. */
  observeInPlace?: boolean
  taskId: string
  sessionId: string
  runId: string
  parentRunId?: string
  agentId: string
  agentKind: string
  workspaceRoot: string
  base?: WorkspaceBaseSpec
  workspaceKey?: string
  executionRunId?: string
  traceId?: string
  traceSpanId?: string
  turnId?: string
  attemptId?: string
  providerAttemptId?: string
  surface?: string
  trackingPolicy?: ResourceTrackingPolicy
}

export type WorkspaceEnvironmentKind = "managed" | "permanent" | "imported"
export type WorkspaceOwnerType = "user" | "imported" | "session" | "team" | "scheduled"
export type ManagedWorkspaceState =
  "provisioning" | "active" | "archived" | "conflict" | "restorable" | "removing" | "removed"

export interface ManagedWorkspaceRecord {
  portLease?: WorkspacePortLease
  workspaceId: string
  environmentKind: WorkspaceEnvironmentKind
  ownerType: WorkspaceOwnerType
  ownerRef: string | null
  state: ManagedWorkspaceState
  sourceRoot: string
  gitCommonDir: string | null
  base: WorkspaceBaseSpec
  head: string | null
  branch: string | null
  isolationKind: "gitWorktree" | "shadow" | "observed"
  executionRoot: string
  snapshotTaskId: string | null
  sizeBytes: number | null
  lastUsedAt: number
  lockedBy: string | null
  pinned: boolean
  createdAt: number
}

export interface WorkspaceRootLease {
  bundleId: string
  workspaceId: string
  logicalRootId: string
  role: "primary" | "additional"
  aliasPath: string
}

/**
 * One directory linked into an execution root instead of copied — a package
 * cache (`node_modules`, `target`, `.venv`) a worktree would otherwise rebuild
 * from nothing on every acquisition. Both halves are repository-relative and
 * re-validated host-side.
 */
export interface WorkspaceCacheLink {
  source: string
  target: string
}

/**
 * How a repository wants its managed worktrees provisioned. Forwarded only
 * after the user approved that declaration on this device — see
 * `lib/project-environment/workspace-config-trust`.
 */
export interface WorkspaceProvisioning {
  /** Cone-mode sparse-checkout paths. Empty means a full checkout. */
  sparsePaths?: string[]
  /** Directories symlinked from the source checkout into the worktree. */
  cacheLinks?: WorkspaceCacheLink[]
  /** Gitignored paths copied in, which a worktree otherwise lacks. */
  include?: string[]
}

export interface AcquireWorkspaceBundle {
  ownerType: Exclude<WorkspaceOwnerType, "imported">
  ownerRef: string | null
  /**
   * Owning Workspace, stamped onto every Registry row this bundle provisions.
   * Registry rows are addressed by path and `(ownerType, ownerRef)`, and an
   * owner ref is a session or a team — never a project — so without this
   * "which execution slots does this project own" is unanswerable and deleting
   * a workspace cannot find the directories it produced.
   */
  projectId?: string
  environmentKind: Exclude<WorkspaceEnvironmentKind, "imported">
  base: WorkspaceBaseSpec
  roots: Array<{
    logicalRootId: string
    role: "primary" | "additional"
    sourceRoot: string
    /**
     * The approved `.cognia/workspace.json` read at this root, under this
     * root's own approval (ADR-0147, 2026-11-08 amendment). It applies to the
     * repository the root is in, unless the bundle's `provisioning` is that
     * repository's; of several roots of one repository the one at its top
     * wins, and different ones with none at the top are refused.
     */
    provisioning?: WorkspaceProvisioning
  }>
  /**
   * The workspace primary's provisioning, applied to a Git worktree as part of
   * creating it — to the repository `provisioningSource` is in. Another
   * repository in the bundle gets its own root's `provisioning`, never this
   * one. Absent for every caller that has no approved declaration — the
   * overwhelmingly common case.
   */
  provisioning?: WorkspaceProvisioning
  /**
   * The checkout `provisioning` was read in. The host applies it to the
   * repository that path is in, and nowhere when no root is in it; absent
   * means the primary root's repository, as before.
   */
  provisioningSource?: string
  /**
   * Caller-chosen name for the created worktree's branch. Absent leaves the
   * managed worktree on a detached head with a host-generated identity
   * (ADR-0111); present materializes the worktree onto a branch of this name
   * for every Git root in the bundle. Rejected when the bundle has no Git
   * root — a Shadow workspace has no branch to name.
   */
  requestedName?: string
}

export interface WorkspaceBundle {
  bundleId: string
  environmentKind: WorkspaceEnvironmentKind
  ownerType: WorkspaceOwnerType
  ownerRef: string | null
  state: ManagedWorkspaceState
  leases: WorkspaceRootLease[]
  lastUsedAt: number
  pinned: boolean
  createdAt: number
  /**
   * How the bundle lays out its roots (ADR-0111, 2026-11-08 amendment). `1`:
   * each root under a storage key, as bundles created before the amendment
   * keep until they end. `2`: each root at its path relative to the roots'
   * nearest common parent, so `file:../sdk` still resolves, or side by side
   * when {@link flatLayout} says why.
   */
  layoutVersion: number
  /**
   * Why the roots were put side by side instead of keeping their relative
   * layout; `null` when it was kept. Shown once, when the bundle is created.
   */
  flatLayout: FlatBundleLayout | null
}

/** `cognia_task_workspace::FlatBundleLayout`. */
export type FlatBundleLayout = "shallowParent" | "spansVolumes" | "nestedRoots" | "unportableName"

export interface WorkspaceBundleOutcome {
  bundleId: string
  applied: string[]
  rolledBack: string[]
  conflicts: Array<{ path: string; reason: string }>
  state: ManagedWorkspaceState
}

export interface BundleHandoffRootSelection {
  workspaceId: string
  logicalRootId: string
  selection: PatchSelection[]
}

export interface BundleHandoffRequest {
  bundleTurnId: string
  selections: BundleHandoffRootSelection[]
  allowIrreversible: boolean
}

export interface BundleHandoffOutcome {
  bundleTurnId: string
  request: BundleHandoffRequest
  outcome: WorkspaceBundleOutcome
}

export interface BundleHandoffUndoOutcome {
  bundleTurnId: string
  bundleId: string
  reverted: string[]
  reApplied: string[]
  conflicts: ApplyOutcome["conflicts"]
  state: ManagedWorkspaceState
}

export interface BeginWorkspaceBundleTurn {
  primaryLogicalRootId: string
  run: BeginTaskWorkspaceTurn
}

export interface WorkspaceBundleTurnRunLease {
  workspaceId: string
  logicalRootIds: string[]
  run: TaskRun
}

export interface WorkspaceBundleTurnLease {
  bundleTurnId: string
  bundleId: string
  primaryLogicalRootId: string
  primaryAlias: string
  additionalAliases: string[]
  runs: WorkspaceBundleTurnRunLease[]
  state: TaskRunState
  createdAt: number
  settledAt: number | null
}

export interface WorkspaceBundleTurnRunOutcome {
  workspaceId: string
  logicalRootIds: string[]
  runId: string
  state: TaskRunState
  resources: ResourceChange[]
}

export interface WorkspaceBundleTurnOutcome {
  bundleTurnId: string
  bundleId: string
  state: TaskRunState
  runs: WorkspaceBundleTurnRunOutcome[]
  resources: ResourceChange[]
  settledAt: number
}

export interface WorkspaceLifecyclePolicy {
  activeDirectoryCap: number
  snapshotRetentionDays: number
  blobBudgetBytes: number
  sandboxSnapshotBudgetBytes: number
  portRangeStart: number
  portRangeEnd: number
  portBlockSize: number
}

export type PortSubjectKind = "registry" | "desktop-session" | "project-root"
export type ExternalPortSubjectKind = Exclude<PortSubjectKind, "registry">

/** Host-owned allocation; observing a projection never creates a lease. */
export interface WorkspacePortLease {
  leaseId: string
  namespaceKey: string
  subjectKind: PortSubjectKind
  subjectKey: string
  canonicalRoot: string
  registryWorkspaceId: string | null
  basePort: number
  portCount: number
  createdAt: number
  updatedAt: number
}

export interface PortLeaseSubject {
  kind: PortSubjectKind
  key: string
}

export interface PortLeaseDiagnostic {
  kind:
    | "duplicateRoot"
    | "overlap"
    | "outOfRange"
    | "ambiguousRegistryLink"
    | "unresolvedRegistryRoot"
    | "registryRootMismatch"
    | "missingRoot"
    | "discoveryRejected"
    | "discoveryFailed"
  leaseIds: string[]
  detail: string
}

export interface WorkspacePortLeaseStatus {
  lease: WorkspacePortLease
  subjects: PortLeaseSubject[]
  /** Null means this host cannot probe the namespace or the probe failed. */
  occupiedPorts: number[] | null
  occupancyError: string | null
}

export interface WorkspacePortLeaseList {
  leases: WorkspacePortLeaseStatus[]
  diagnostics: PortLeaseDiagnostic[]
}

export interface WorkspaceMaintenanceRequest {
  now: number | null
}

export type WorkspaceMaintenanceEventKind =
  "reconciled" | "directoryReclaimed" | "snapshotExpired" | "failed"

export interface WorkspaceMaintenanceEvent {
  eventId: string
  kind: WorkspaceMaintenanceEventKind
  workspaceId: string | null
  occurredAt: number
  detail: string
}

export interface WorkspaceMaintenanceResult {
  startedAt: number
  finishedAt: number
  reconcile: WorkspaceReconcileOutcome
  reclaimedWorkspaceIds: string[]
  expiredSnapshotTaskIds: string[]
  removedBlobCount: number
  reclaimedBytes: number
  events: WorkspaceMaintenanceEvent[]
}

/** What produced a managed checkout (ADR-0176). */
export type WorkspaceAcquisitionKind = "run" | "bundle" | "restore" | "remoteSource"

/** One step of an acquisition. */
export type WorkspaceAcquisitionPhaseName =
  "fetch" | "clone" | "backfill" | "derive" | "worktreeAdd" | "sparse" | "checkout" | "provisioning"

/** Why an acquisition step failed. The host may add classes; unknown ones read as `other`. */
export type WorkspaceAcquisitionFailureClass =
  "notFound" | "auth" | "network" | "timedOut" | "cancelled" | "lock" | "diskFull" | "other"

export interface WorkspaceAcquisitionPhase {
  phase: WorkspaceAcquisitionPhaseName | (string & {})
  /** Milliseconds after the acquisition started. */
  startedMs: number
  durationMs: number
  ok: boolean
  failureClass: WorkspaceAcquisitionFailureClass | (string & {}) | null
  /** 1 for the first attempt; a retried step has one entry per attempt. */
  attempt: number
  /** A short fact about the step, such as a mirror `hit`. */
  note: string | null
}

/** One acquisition's record, as `task_workspace_acquisition_list` answers it. */
export interface WorkspaceAcquisition {
  acquisitionId: string
  /** Open: a newer host may report a kind this build does not know. */
  kind: WorkspaceAcquisitionKind | (string & {})
  /** The checkout it was cut from, or the remote it was supplied from. */
  subject: string
  key: string | null
  /** Unix milliseconds. */
  startedAt: number
  totalMs: number
  ok: boolean
  failureClass: WorkspaceAcquisitionFailureClass | (string & {}) | null
  error: string | null
  phases: WorkspaceAcquisitionPhase[]
}

/** Which in-flight acquisition to cancel. Name exactly one target. */
export type CancelWorkspaceAcquisition =
  { runId: string } | { ownerType: WorkspaceOwnerType; ownerRef: string } | { workspaceId: string }

export interface CancelWorkspaceAcquisitionOutcome {
  cancelled: boolean
}

export type WorkspaceEnvironmentOwnership = "main" | "manual" | "managed" | "imported" | "permanent"

/**
 * `review`, `handoff` and `publish` are reserved: the host's
 * `environment_actions` never emits them and a Rust test pins that it must not.
 * An inventory row is a directory, and reviewing or handing off a *turn's*
 * changes belongs to the bundle handoff API. Do not render a control for them.
 */
export type WorkspaceEnvironmentAction =
  | "open"
  | "remove"
  | "prune"
  | "adopt"
  | "pin"
  | "makePermanent"
  | "archive"
  | "restore"
  | "delete"
  | "review"
  | "handoff"
  | "createBranchHere"
  | "publish"

/** Canonical host-owned projection of Git worktrees and Registry environments. */
export interface WorkspaceEnvironmentSummary {
  portLease?: WorkspacePortLease
  environmentId: string
  workspaceId: string | null
  /**
   * Owning Workspace, so the inventory can be scoped to one project instead of
   * only ever being shown machine-wide. Absent for a directory on disk that no
   * project claims.
   */
  projectId?: string
  path: string
  sourceRoot: string
  ownership: WorkspaceEnvironmentOwnership
  ownerType: WorkspaceOwnerType | null
  ownerRef: string | null
  state: ManagedWorkspaceState | null
  branch: string | null
  head: string | null
  locked: boolean
  lockReason: string | null
  prunable: boolean
  pruneReason: string | null
  base: WorkspaceBaseSpec | null
  pinned: boolean
  /**
   * On-disk size, when the host's Registry knows it. Absent for a directory
   * found on disk that no Registry row claims, and for a managed row whose
   * size has not been measured yet, so a missing value means "not measured",
   * never "empty".
   */
  sizeBytes?: number
  /** When the environment was last acquired. Same provenance as `sizeBytes`. */
  lastUsedAt?: number
  allowedActions: WorkspaceEnvironmentAction[]
}

export interface WorkspaceReconcileOutcome {
  reclaimed: string[]
  orphaned: string[]
  imported: Array<{
    sourceRoot: string
    executionRoot: string
    gitCommonDir: string | null
    branch: string | null
  }>
}

export interface TaskWorkspace {
  taskId: string
  sessionId: string
  workspaceRoot: string
  state: TaskWorkspaceState
  revision: number
  createdAt: number
  expiresAt: number
  pinned: boolean
}

export interface TaskRun {
  /** The executor has not been confirmed stopped; no reversible capture is published. */
  executorStopUnconfirmed?: boolean
  /**
   * Another run was active on an intersecting directory while this one was
   * (ADR-0255). The patch it settles into keeps its diff and cannot be undone.
   */
  overlapped?: boolean
  runId: string
  taskId: string
  parentRunId: string | null
  agentId: string
  agentKind: string
  executionRoot: string
  isolationKind: "gitWorktree" | "shadow" | "observed"
  isolationRef: string | null
  workspaceId: string | null
  base: WorkspaceBaseSpec
  workspaceKey: string | null
  executionRunId: string | null
  traceId: string | null
  turnId: string | null
  attemptId: string | null
  providerAttemptId: string | null
  surface: string | null
  trackingPolicy: ResourceTrackingPolicy
  baselineRevision: number
  state: TaskRunState
  createdAt: number
  settledAt: number | null
}

export interface ResourceChange {
  runId: string
  path: string
  oldPath: string | null
  kind: ChangeKind
  origin: ContributionOrigin
  agentId: string | null
  mediaType: string
  size: number
  hash: string | null
  beforeHash: string | null
  insertions: number | null
  deletions: number | null
  binary: boolean
  resourceKind: "file" | "symlink"
  beforeMode: number | null
  afterMode: number | null
  sensitive: boolean
  revision: number
  captureClass: ResourceCaptureClass
  contentCaptured: boolean
}

/**
 * One file an agent left in a conversation's workspace: the latest net change
 * to that path across the conversation's runs (ADR-0223 §8). `path` is
 * relative to `executionRoot`; once an isolated run's root is gone the file
 * lives at the same path under `workspaceRoot`. Never `deleted`.
 */
export interface TaskResourceIndexEntry {
  sessionId: string
  taskId: string
  runId: string
  workspaceRoot: string
  executionRoot: string
  path: string
  kind: Exclude<ChangeKind, "deleted">
  oldPath: string | null
  mediaType: string
  size: number
  hash: string | null
  binary: boolean
  /** Epoch ms the run that first listed the path settled. */
  firstChangedAt: number
  /** Epoch ms the run that changed it last settled. */
  changedAt: number
  /**
   * Whether that last change is in the workspace yet: `applied` means the
   * file is under `workspaceRoot`, `pending` only under `executionRoot`.
   * A change the person undid or left out of an apply is not listed at all.
   */
  adoption: "applied" | "pending"
}

/**
 * One slice of the bytes a run's change left at a path, from the ledger's
 * capture rather than disk (`task_workspace_read_resource_capture`): the only
 * copy of an agent's file not applied yet once the run's root is gone.
 */
export interface ResourceCaptureChunk {
  /** The bytes read, base64. */
  dataBase64: string
  offset: number
  bytesRead: number
  /** The whole capture's size. */
  size: number
  eof: boolean
}

export type ResourceEventKind =
  "created" | "modified" | "deleted" | "renamed" | "any" | "gap" | "resync"

export interface ResourceEvent {
  eventId: string
  taskId: string
  runId: string
  seq: number
  observedAt: number
  kind: ResourceEventKind
  path: string | null
  oldPath: string | null
  captureClass: ResourceCaptureClass
  origin: ContributionOrigin
  agentId: string | null
  evidence: ResourceEventEvidence
  toolCallId: string | null
  mediaType: string | null
  size: number | null
  resourceKind: "file" | "symlink" | null
  sensitive: boolean
  provisional: boolean
  overflow: boolean
  resyncRequired: boolean
  reconciled: boolean
}

export interface ResourceEventCounts {
  created: number
  modified: number
  deleted: number
  renamed: number
  source: number
  generated: number
}

export interface TaskResourceSummary {
  runId: string
  counts: ResourceEventCounts
  eventCount: number
  overflowCount: number
  completeness: ResourceTimelineCompleteness
}

export interface TaskResourceManifest {
  schemaVersion: number
  exportedAt: number
  task: TaskWorkspace
  runs: TaskRun[]
  resources: ResourceChange[]
  events: ResourceEvent[]
  summaries: TaskResourceSummary[]
}

export interface ResourceRead {
  content: string | null
  encoding: "utf8" | "binary"
  mediaType: string
  size: number
  hash: string
  truncated: boolean
  nextOffset: number | null
  sensitive: boolean
}

export interface DownloadHandle {
  handleId: string
  path: string
  size: number
  hash: string
  mediaType: string
  sensitive: boolean
  chunkBytes: number
}

export interface TransferChunk {
  offset: number
  dataBase64: string
  length?: number
  chunkHash: string
  nextOffset: number
  eof: boolean
}

export interface UploadHandle {
  handleId: string
  path: string
  nextOffset?: number
  expectedSize: number
  chunkBytes: number
}

export interface TaskWorkspaceResourceEvent {
  taskId: string
  runId: string
  revision: number
  changes: Array<{ path: string; oldPath?: string; kind: ResourceEventKind }>
  overflow: boolean
  resyncRequired: boolean
}

export interface PatchSelection {
  path: string
  hunkIds: string[]
}

/** Why a patch set cannot be undone. Mirrors the host's `IrreversibleReason`. */
export type IrreversibleReason =
  "capacity" | "stopUnproven" | "overlap" | "pathUnsupported" | "fidelityUnknown"

/** Which direction put a `PatchSet` into `conflict`. Mirrors `ConflictOperation`. */
export type ConflictOperation = "apply" | "undo"

export interface AppliedPatchFile {
  path: string
  beforeApplyHash: string | null
  afterApplyHash: string | null
  beforeKind: "file" | "symlink" | null
  afterKind: "file" | "symlink" | null
  beforeMode: number | null
  afterMode: number | null
  binary: boolean
}

export interface PatchSet {
  patchId: string
  taskId: string
  runId: string
  state: "ready" | "applied" | "reverted" | "conflict"
  baseRevision: number
  appliedRevision: number | null
  reversible: boolean
  /**
   * Why `reversible` is false. Absent or null beside `reversible: false` is a
   * patch recorded before reasons existed: still not reversible, reason unknown.
   */
  irreversibleReason?: IrreversibleReason | null
  files: Array<{
    path: string
    origin?: ContributionOrigin
    oldPath: string | null
    kind: ChangeKind
    resourceKind: "file" | "symlink"
    beforeHash: string | null
    afterHash: string | null
    beforeMode: number | null
    afterMode: number | null
    binary: boolean
    hunks: Array<{
      id: string
      header: string
      forwardPatchHash: string
      inversePatchHash: string
      additions?: number
      deletions?: number
    }>
  }>
  /** Applied file entries currently on disk with their inverse hashes. */
  appliedFiles?: AppliedPatchFile[]
  /** Missing/false on patch rows written before durable selection tracking. */
  appliedSelectionKnown?: boolean
  /** Empty means the successful apply selected every file. */
  appliedSelection?: PatchSelection[]
  /** Direction of the operation that put `state` into `conflict`, if any. */
  conflictOperation?: ConflictOperation | null
  /** Exact file/hunk selection that conflicted (empty means the whole run). */
  conflictSelection?: PatchSelection[]
  createdAt: number
}

export interface ApplyOutcome {
  state: "ready" | "applied" | "reverted" | "conflict"
  revision: number
  conflicts: Array<{ path: string; reason: string }>
}

/**
 * One path a conversation's applied runs changed, compared from before the
 * first of those runs touched it to what is on disk now (ADR-0267). A path
 * whose content ended where it started is left out: its net change is none.
 */
export interface SessionNetFile {
  workspaceRoot: string
  path: string
  /** `renamed` never appears: a net change is a create, a delete or an edit. */
  kind: Exclude<ChangeKind, "renamed">
  binary: boolean
  /** Its diff needs explicit authorization, as a run's sensitive file does. */
  sensitive: boolean
  /** Runs whose applied changes touch this path, oldest first. */
  runIds: string[]
  additions: number
  deletions: number
}

/** A conversation's net change across every applied ledger run (ADR-0267). */
export interface SessionNetChanges {
  files: SessionNetFile[]
  /** Runs counted: applied, oldest first. */
  appliedRunIds: string[]
  /** Runs left out because their changes are not on disk: undone, or never applied. */
  excludedRunIds: string[]
  /** Workspace roots that no longer exist, so their paths could not be compared. */
  unavailableRoots: string[]
  /** Paths whose pre-conversation baseline blob was missing/evicted and omitted from `files`. */
  missingBaselinePaths?: string[]
}

/**
 * Supply a managed source checkout straight from a remote (ADR-0176).
 *
 * The missing half of the workspace story on a host with nobody at a terminal:
 * everything after it already worked, given a git root on disk, and there was
 * no way to get one. What comes back is an ordinary non-bare checkout, so
 * `acquireWorkspaceBundle` is called on it unchanged.
 */
export interface EnsureRemoteSource {
  /** The real remote. https for anything that needs a credential. */
  remoteUrl: string
  /**
   * What the caller intends to build on. Only `pullRequest` changes what is
   * fetched, because GitHub does not advertise `refs/pull/*` and the ref has to
   * be asked for by name.
   */
  base?: WorkspaceBaseSpec
  /**
   * PAT or installation token, used once for the mirror fetch.
   *
   * Never comes back: the Rust side declares it write-only, so it cannot appear
   * in a response, a log line, or a persisted job payload. The command is
   * registered on the loopback service plane only, so a paired device cannot
   * reach it even holding a `host.admin` lease.
   */
  credential?: string
  /**
   * The cone the worktrees over this checkout will use, as repository-relative
   * directories (ADR-0176). The mirror then fetches only those files of the
   * commit the supply serves, plus the files in the root and in each ancestor
   * directory. Omit for every file. Pass the worktrees' own
   * `provisioning.sparsePaths`: a worktree with a wider cone still works, but
   * fetches the rest itself before it is added.
   */
  sparsePaths?: string[]
}

/**
 * Where a workspace's work runs on an always-on host (ADR-0224):
 * `cognia_task_workspace::EnsureProjectSource`.
 */
export interface EnsureProjectSource {
  /** The workspace's folders, primary first, as its owner's device recorded them. */
  roots: string[]
  /** Its repository: credential-free https. */
  remoteUrl?: string | null
  /** Passed to the clone's supply: see {@link EnsureRemoteSource.sparsePaths}. */
  sparsePaths?: string[]
}

/** `cognia_task_workspace::ProjectSource`. */
export interface ProjectSource {
  /** The directory to work in. */
  root: string
  /** One of the workspace's own folders, or a clone of its repository. */
  source: "local" | "clone"
  /** The folder this clone stands in for; paths under it map under `root`. */
  standsFor: string | null
  /** The repository cloned, when it is a clone. */
  remoteUrl: string | null
}

/**
 * `cognia_task_workspace::CodeSnapshotKind` (ADR-0224). `git-bundle` is
 * only ever work coming back from a host, never a snapshot.
 */
export type CodeSnapshotKind = "git-patch" | "tar" | "git-bundle"

/**
 * `cognia_task_workspace::CodeSnapshotManifest`: what a working copy handed
 * to an always-on host amounts to. The host checks the bytes against
 * `sha256` and, for git, the applied result against `tree`.
 */
export interface CodeSnapshotManifest {
  kind: CodeSnapshotKind
  sizeBytes: number
  sha256: string
  /** The commit the patch applies to (one the remote has), or a bundle's prerequisite. */
  baseCommit: string | null
  /** The remote branch that commit was found on. */
  baseRef: string | null
  /** The tree the working copy amounts to; for a bundle, its tip's tree. */
  tree: string | null
  /** Where the working directory sits in the checkout, `/`-separated. */
  subdir: string
  /** Files the patch changes, or entries the tar holds. */
  entries: number
}

/** `cognia_task_workspace::CreatedCodeSnapshot`. */
export interface CreatedCodeSnapshot {
  snapshotId: string
  manifest: CodeSnapshotManifest
  chunkBytes: number
}

/** `cognia_task_workspace::CodeSnapshotLimits`. */
export interface CodeSnapshotLimits {
  maxBytes: number
  chunkBytes: number
}

/** `cognia_task_workspace::CodeSnapshotUpload`. */
export interface CodeSnapshotUpload {
  uploadId: string
  snapshotId: string
  chunkBytes: number
  maxBytes: number
}

/** `cognia_task_workspace::CommittedCodeSnapshot`. */
export interface CommittedCodeSnapshot {
  snapshotId: string
  sha256: string
  sizeBytes: number
}

/** `cognia_task_workspace::ApplyCodeSnapshot`, as a device sends it. */
export interface ApplyCodeSnapshot {
  snapshotId: string
  manifest: CodeSnapshotManifest
  projectId?: string | null
  roots?: string[]
  remoteUrl?: string | null
}

/** `cognia_task_workspace::CodeCheckout`: a snapshot become a checkout on a host. */
export interface CodeCheckout {
  checkoutId: string
  root: string
  /** `root` plus the snapshot's `subdir`: where the conversation works. */
  workingDir: string
  kind: CodeSnapshotKind
  branch: string | null
  baseCommit: string | null
  /** The remote branch `baseCommit` was found on. */
  baseRef: string | null
  /** Where the working directory sits in the checkout, `/`-separated. */
  subdir: string
  projectId: string | null
  remoteUrl: string | null
  createdAt: number
}

/** `cognia_task_workspace::CodeResultKind` (ADR-0224): how work comes back. */
export type CodeResultKind = "branch" | "bundle" | "tar"

/** `cognia_task_workspace::CodeResultTransfer`: bytes waiting on the host. */
export interface CodeResultTransfer {
  resultId: string
  manifest: CodeSnapshotManifest
  chunkBytes: number
}

/** `cognia_task_workspace::CodeResult`: a handed-over checkout's work, exported. */
export interface CodeResult {
  checkoutId: string
  kind: CodeResultKind
  /** The `cognia/<agent>-…` branch the work is on. Git only. */
  branch: string | null
  /** That branch's tip. Git only. */
  commit: string | null
  baseCommit: string | null
  /** The remote branch the conversation started from. Git only. */
  baseRef: string | null
  remoteUrl: string | null
  subdir: string
  /** Files changed since the base, or entries in the tar. */
  files: number
  /** Why the branch was not pushed, when it comes as a bundle. */
  pushError: string | null
  /** The bytes to read, for a bundle or a tar. */
  transfer: CodeResultTransfer | null
}

/** `cognia_task_workspace::AppliedCodeResult`: where the work landed on this device. */
export interface AppliedCodeResult {
  /** The new worktree, or the new folder for a tar. */
  path: string
  /** `path` plus the result's `subdir`. */
  workingDir: string
  /** The local branch the worktree is on. Git only. */
  branch: string | null
  commit: string | null
  /** Applied before: this is the worktree that apply made. */
  reused: boolean
}

export interface RemoteSourceCheckout {
  /** The non-bare git root a bundle can now be acquired over. */
  sourceRoot: string
  /** The commit the requested base resolves to, when the base names one. */
  resolvedRef: string | null
  /** The bare mirror this checkout was derived from, and still fetches from. */
  mirrorPath: string
}
