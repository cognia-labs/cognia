//! Shared wire and persistence types for isolated task workspaces, resource
//! timelines, patch sets, and workspace environment records.

use serde::{Deserialize, Serialize};

/// Lifecycle state of an isolated task workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum TaskWorkspaceState {
    Active,
    Ready,
    Applied,
    Conflict,
    Expired,
}

/// Execution status of a single task run inside a workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum RunState {
    Running,
    Settling,
    Ready,
    Failed,
    Cancelled,
}

/// Mechanism used to isolate a task workspace from the host project tree.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum IsolationKind {
    GitWorktree,
    Shadow,
    Observed,
}

/// Filesystem mutation type recorded for a tracked resource or patch entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ChangeKind {
    Created,
    Modified,
    Deleted,
    Renamed,
}

/// Actor category credited with introducing a workspace change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ContributionOrigin {
    Agent,
    User,
    Unknown,
}

/// Filesystem object kind represented by a resource change or event.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ResourceKind {
    File,
    Symlink,
}

/// Policy classification controlling how a modified resource is captured in the blob store.
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub enum ResourceCaptureClass {
    #[default]
    Source,
    Generated,
}

/// Configuration controlling which workspace file changes are captured and persisted during a run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct ResourceTrackingPolicy {
    /// Capture every file into the blob store, including ignored/generated content.
    /// Used for scratch archives whose directory is their only source of truth.
    #[serde(default)]
    pub self_contained: bool,
    #[serde(default)]
    pub generated_output_roots: Vec<String>,
    #[serde(default = "default_true")]
    pub auto_detect: bool,
}

impl Default for ResourceTrackingPolicy {
    fn default() -> Self {
        Self {
            generated_output_roots: Vec::new(),
            auto_detect: true,
            self_contained: false,
        }
    }
}

/// Observation source that produced a recorded `ResourceEvent`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ResourceEventEvidence {
    Watcher,
    Tool,
    Reconcile,
}

/// Indicates whether a run's resource event timeline captured every change or suffered truncation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ResourceTimelineCompleteness {
    Complete,
    ResyncRequired,
    Reconciled,
}

/// Application lifecycle state of a generated `PatchSet`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum PatchState {
    Ready,
    Applied,
    Reverted,
    Conflict,
}

/// Strategy chosen by the user to resolve a patch application or undo conflict.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ConflictResolution {
    RetryMerge,
    ApplyTask,
    KeepCurrent,
}

/// Request payload for starting a new task run within an isolated workspace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct BeginTaskRun {
    pub task_id: String,
    pub session_id: String,
    pub run_id: String,
    pub parent_run_id: Option<String>,
    pub agent_id: String,
    pub agent_kind: String,
    pub workspace_root: String,
    /// Capture a user-selected Local directory without cloning or owning it.
    #[serde(default)]
    pub observe_in_place: bool,
    #[serde(default)]
    pub base: WorkspaceBaseSpec,
    #[serde(default)]
    pub workspace_key: Option<String>,
    #[serde(default)]
    pub execution_run_id: Option<String>,
    #[serde(default)]
    pub trace_id: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub attempt_id: Option<String>,
    #[serde(default)]
    pub provider_attempt_id: Option<String>,
    #[serde(default)]
    pub surface: Option<String>,
    #[serde(default)]
    pub tracking_policy: ResourceTrackingPolicy,
}

/// Persistent metadata for an isolated task workspace and its base repository location.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct TaskWorkspace {
    pub task_id: String,
    pub session_id: String,
    pub workspace_root: String,
    pub state: TaskWorkspaceState,
    pub revision: u64,
    pub created_at: i64,
    pub expires_at: i64,
    pub pinned: bool,
}

/// Metadata and lifecycle timestamps for a single agent run inside a task workspace.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct TaskRun {
    pub run_id: String,
    pub task_id: String,
    pub parent_run_id: Option<String>,
    pub agent_id: String,
    pub agent_kind: String,
    pub execution_root: String,
    pub isolation_kind: IsolationKind,
    pub isolation_ref: Option<String>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub base: WorkspaceBaseSpec,
    #[serde(default)]
    pub workspace_key: Option<String>,
    #[serde(default)]
    pub execution_run_id: Option<String>,
    #[serde(default)]
    pub trace_id: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub attempt_id: Option<String>,
    #[serde(default)]
    pub provider_attempt_id: Option<String>,
    #[serde(default)]
    pub surface: Option<String>,
    #[serde(default)]
    pub tracking_policy: ResourceTrackingPolicy,
    pub baseline_revision: u64,
    pub state: RunState,
    /// Capture remains fenced until a caller explicitly confirms the executor
    /// stopped. This run cannot publish a patch, including during recovery.
    #[serde(default)]
    pub executor_stop_unconfirmed: bool,
    /// Another run was running or settling on an intersecting directory at
    /// some point while this one was (ADR-0255). Set once and never cleared;
    /// the patch such a run settles into is not reversible.
    #[serde(default)]
    pub overlapped: bool,
    pub created_at: i64,
    pub settled_at: Option<i64>,
}

/// Aggregated file-level change summary observed for a task run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct ResourceChange {
    pub run_id: String,
    pub path: String,
    pub old_path: Option<String>,
    pub kind: ChangeKind,
    pub origin: ContributionOrigin,
    pub agent_id: Option<String>,
    pub media_type: String,
    pub size: u64,
    pub hash: Option<String>,
    pub before_hash: Option<String>,
    pub insertions: Option<u32>,
    pub deletions: Option<u32>,
    pub binary: bool,
    pub resource_kind: ResourceKind,
    pub before_mode: Option<u32>,
    pub after_mode: Option<u32>,
    pub sensitive: bool,
    pub revision: u64,
    #[serde(default)]
    pub capture_class: ResourceCaptureClass,
    #[serde(default = "default_true")]
    pub content_captured: bool,
}

/// Individual timestamped filesystem event captured in a run's resource timeline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct ResourceEvent {
    pub event_id: String,
    pub task_id: String,
    pub run_id: String,
    pub seq: u64,
    pub observed_at: i64,
    pub kind: crate::ResourceEventKind,
    pub path: Option<String>,
    pub old_path: Option<String>,
    pub capture_class: ResourceCaptureClass,
    pub origin: ContributionOrigin,
    pub agent_id: Option<String>,
    pub evidence: ResourceEventEvidence,
    pub tool_call_id: Option<String>,
    pub media_type: Option<String>,
    pub size: Option<u64>,
    pub resource_kind: Option<ResourceKind>,
    pub sensitive: bool,
    pub provisional: bool,
    pub overflow: bool,
    pub resync_required: bool,
    pub reconciled: bool,
}

/// Totals of created, modified, deleted, and renamed resource events for a run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct ResourceEventCounts {
    pub created: u64,
    pub modified: u64,
    pub deleted: u64,
    pub renamed: u64,
    pub source: u64,
    pub generated: u64,
}

/// High-level summary of resource changes and timeline completeness for a task run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct TaskResourceSummary {
    pub run_id: String,
    pub counts: ResourceEventCounts,
    pub event_count: u64,
    pub overflow_count: u64,
    pub completeness: ResourceTimelineCompleteness,
}

/// Serialized manifest capturing a run's resource summary, changes, and event log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct TaskResourceManifest {
    pub schema_version: u32,
    pub exported_at: i64,
    pub task: TaskWorkspace,
    pub runs: Vec<TaskRun>,
    pub resources: Vec<ResourceChange>,
    pub events: Vec<ResourceEvent>,
    pub summaries: Vec<TaskResourceSummary>,
}

/// Single unified diff hunk within a `PatchFile` that can be selectively applied.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct PatchHunk {
    pub id: String,
    pub header: String,
    pub forward_patch_hash: String,
    pub inverse_patch_hash: String,
    /// Added/deleted source lines in this hunk. Persisted as metrics only so
    /// consumers can measure a partial apply without retaining patch text.
    #[serde(default)]
    pub additions: u32,
    #[serde(default)]
    pub deletions: u32,
}

/// Diff metadata and hunks for one file included in a `PatchSet`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct PatchFile {
    pub path: String,
    pub old_path: Option<String>,
    pub kind: ChangeKind,
    /// The recorded contribution owner, so a review can disclose the complete
    /// apply/undo scope without mistaking a user upload for an agent edit.
    #[serde(default = "unknown_contribution_origin")]
    pub origin: ContributionOrigin,
    pub resource_kind: ResourceKind,
    pub before_hash: Option<String>,
    pub after_hash: Option<String>,
    pub before_mode: Option<u32>,
    pub after_mode: Option<u32>,
    pub binary: bool,
    pub hunks: Vec<PatchHunk>,
}

fn unknown_contribution_origin() -> ContributionOrigin {
    ContributionOrigin::Unknown
}

/// Record of a single file written to the target repository during patch application.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct AppliedFile {
    pub path: String,
    pub before_apply_hash: Option<String>,
    pub after_apply_hash: Option<String>,
    pub before_kind: Option<ResourceKind>,
    pub after_kind: Option<ResourceKind>,
    pub before_mode: Option<u32>,
    pub after_mode: Option<u32>,
    pub binary: bool,
}

/// Which direction put a `PatchSet` into `PatchState::Conflict`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ConflictOperation {
    Apply,
    Undo,
}

/// Complete reviewable diff bundle generated from a task workspace for apply or undo.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct PatchSet {
    pub patch_id: String,
    pub task_id: String,
    pub run_id: String,
    pub state: PatchState,
    pub base_revision: u64,
    pub applied_revision: Option<u64>,
    pub files: Vec<PatchFile>,
    pub applied_files: Vec<AppliedFile>,
    /// Exact file/hunk selection used by the successful apply. An empty
    /// selection means every file. `applied_selection_known` distinguishes
    /// that from patch rows written before this field existed.
    #[serde(default)]
    pub applied_selection: Vec<PatchSelection>,
    #[serde(default)]
    pub applied_selection_known: bool,
    /// Direction of the operation that put `state` into `Conflict`, if any.
    #[serde(default)]
    pub conflict_operation: Option<ConflictOperation>,
    /// Exact file/hunk selection that conflicted (empty means the whole run).
    #[serde(default)]
    pub conflict_selection: Vec<PatchSelection>,
    #[serde(default = "default_true")]
    pub reversible: bool,
    /// Why `reversible` is false. `None` beside `reversible == false` is a
    /// row written before reasons existed: still not reversible, reason unknown.
    #[serde(default)]
    pub irreversible_reason: Option<IrreversibleReason>,
    pub created_at: i64,
}

/// Why a patch set cannot be undone.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum IrreversibleReason {
    /// The ledger had no room for the inverse data and the caller accepted that.
    Capacity,
    /// The executor was not confirmed stopped when the run settled.
    StopUnproven,
    /// Another run was active on the same directory during this run.
    Overlap,
    /// A changed path has no lossless ledger key.
    PathUnsupported,
    /// The bytes on disk before the run could not be established.
    FidelityUnknown,
}

impl IrreversibleReason {
    /// Set by an apply and lifted by the next apply that retains its inverse
    /// data. Every other reason describes the run itself and stays for good.
    fn is_apply_scoped(self) -> bool {
        matches!(self, Self::Capacity)
    }

    pub(crate) fn undo_refusal(reason: Option<Self>) -> &'static str {
        match reason {
            Some(Self::Capacity) | None => {
                "patch set was applied irreversibly because inverse data was not retained"
            }
            Some(Self::StopUnproven) => {
                "patch set cannot be undone because its executor was not confirmed stopped"
            }
            Some(Self::Overlap) => {
                "patch set cannot be undone because another run shared its directory"
            }
            Some(Self::PathUnsupported) => {
                "patch set cannot be undone because a changed path has no lossless key"
            }
            Some(Self::FidelityUnknown) => {
                "patch set cannot be undone because the original bytes are unknown"
            }
        }
    }
}

impl PatchSet {
    /// Mark the patch not reversible for `reason`. A run-scoped reason is
    /// never replaced by an apply-scoped one.
    pub(crate) fn mark_irreversible(&mut self, reason: IrreversibleReason) {
        let keeps_existing = !self.reversible
            && self
                .irreversible_reason
                .is_some_and(|existing| !existing.is_apply_scoped());
        self.reversible = false;
        if !keeps_existing {
            self.irreversible_reason = Some(reason);
        }
    }

    /// Record whether an apply retained its inverse data, or reset that
    /// outcome before a retry (`retained == true`). Only apply-scoped
    /// irreversibility is lifted; a run-scoped reason survives.
    pub(crate) fn record_inverse_retention(&mut self, retained: bool) {
        if !retained {
            self.mark_irreversible(IrreversibleReason::Capacity);
        } else if self
            .irreversible_reason
            .is_none_or(IrreversibleReason::is_apply_scoped)
        {
            self.reversible = true;
            self.irreversible_reason = None;
        }
    }
}

fn default_true() -> bool {
    true
}

/// Caller selection specifying which file or subset of hunk IDs to apply from a `PatchSet`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct PatchSelection {
    pub path: String,
    /// Empty means the whole file. Non-empty IDs select textual hunks.
    pub hunk_ids: Vec<String>,
}

/// Per-file conflict detail reported when a patch cannot be cleanly applied or reverted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct PatchConflict {
    pub path: String,
    pub reason: String,
}

/// Result returned after attempting to apply or revert a `PatchSet`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct ApplyOutcome {
    pub state: PatchState,
    pub revision: u64,
    pub conflicts: Vec<PatchConflict>,
}

/// Net file change kind across a conversation's applied runs (ADR-0267).
/// `renamed` never appears: a net change is a create, a delete, or an edit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum SessionNetFileKind {
    Created,
    Modified,
    Deleted,
}

/// One path a conversation's applied runs changed, compared from before the
/// earliest of those runs touched it to what is on disk now (ADR-0267).
/// Net file-level delta accumulated across all runs in a session for a single workspace path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct SessionNetFile {
    pub workspace_root: String,
    pub path: String,
    pub kind: SessionNetFileKind,
    pub binary: bool,
    pub sensitive: bool,
    pub run_ids: Vec<String>,
    pub additions: u32,
    pub deletions: u32,
}

/// A conversation's net change across every applied ledger run (ADR-0267).
/// Aggregated net file changes across a session's applied and pending workspaces.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct SessionNetChanges {
    pub files: Vec<SessionNetFile>,
    pub applied_run_ids: Vec<String>,
    pub excluded_run_ids: Vec<String>,
    pub unavailable_roots: Vec<String>,
    /// Paths touched by applied runs whose pre-conversation baseline blob was
    /// missing or evicted, so they could not be diffed truthfully.
    #[serde(default)]
    pub missing_baseline_paths: Vec<String>,
}

/// Summary of expired task workspaces and reclaimed storage removed by a prune pass.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct PruneOutcome {
    pub removed_task_ids: Vec<String>,
    pub removed_blob_count: u64,
    pub reclaimed_bytes: u64,
}

// ---------------------------------------------------------------------------
// ADR-0111 Managed Workspace Registry types
// ---------------------------------------------------------------------------
//
// These types are additive — the existing Task Workspace surface stays intact.
// The Registry (see `registry.rs`) is the single owner of managed workspace
// lifecycle; `bundle.rs` composes them into a multi-root atomic apply unit.
//
// Fields are named to match the ADR-0111 record layout so wire encodings stay
// stable across Rust/TS boundaries.

/// Who created this managed workspace. Ownership determines whether the
/// Registry may prune or unlock the workspace during reconciliation.
///
/// `Imported` is reserved for worktrees discovered on disk that the Registry
/// cannot verify as its own — those rows never participate in auto-prune.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceOwnerType {
    User,
    Imported,
    Session,
    Team,
    Scheduled,
}

/// Product lifecycle of a physical execution environment.
/// Execution environment backing a managed workspace (local worktree, container, or remote).
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceEnvironmentKind {
    #[default]
    Managed,
    Permanent,
    Imported,
}

/// Managed workspace lifecycle state. Transitions outside the Registry's
/// controlled paths are rejected fail-closed.
///
/// Legal transitions (all others error):
///
/// - `Provisioning → Active | Removing`
/// - `Active → Archived | Conflict | Removing`
/// - `Archived → Restorable | Removing`
/// - `Restorable → Active | Removing`
/// - `Conflict → Active | Removing`   (via `ConflictResolution`)
/// - `Removing → Removed`
///
/// `Removed` is terminal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceState {
    Provisioning,
    Active,
    Archived,
    Conflict,
    Restorable,
    Removing,
    Removed,
}

impl WorkspaceState {
    /// Returns `true` iff a workspace in this state may be automatically
    /// reclaimed by directory/snapshot retention.
    ///
    /// The ADR-0111 ineligibility list is the source of truth; this helper is
    /// the enforcement point everywhere retention runs.
    pub fn is_prunable(self) -> bool {
        matches!(self, WorkspaceState::Archived | WorkspaceState::Restorable)
    }
}

/// The base ref a managed workspace was materialized against.
///
/// Interactive worktrees default to `WorkingState` (dirty local content is
/// carried into the isolated root). Background and scheduled Git tasks
/// default to `RemoteDefault` and refresh `origin/HEAD` at fire time.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum WorkspaceBaseSpec {
    /// Snapshot of the current working tree, including uncommitted edits.
    #[default]
    WorkingState,
    /// The current HEAD of the local branch.
    LocalHead,
    /// `origin/HEAD` (or the configured default branch), refreshed at
    /// acquisition.
    RemoteDefault,
    /// A specific git ref (branch, tag, commit).
    #[serde(rename_all = "camelCase")]
    GitRef { git_ref: String },
    /// A pull request head that the Registry will fetch.
    #[serde(rename_all = "camelCase")]
    PullRequest {
        provider: String,
        repo: String,
        number: u64,
        #[serde(default)]
        fetch_ref: Option<String>,
        #[serde(default)]
        head_sha: Option<String>,
    },
}

impl WorkspaceBaseSpec {
    /// Encode the spec as a `(kind, ref)` pair for storage.
    ///
    /// `ref` is optional: it carries the git ref name for `GitRef` and a
    /// synthetic `<provider>#<repo>#<number>` for `PullRequest`. The other
    /// variants encode as `(kind, None)`.
    pub fn to_storage(&self) -> (WorkspaceBaseKind, Option<String>) {
        match self {
            WorkspaceBaseSpec::WorkingState => (WorkspaceBaseKind::WorkingState, None),
            WorkspaceBaseSpec::LocalHead => (WorkspaceBaseKind::LocalHead, None),
            WorkspaceBaseSpec::RemoteDefault => (WorkspaceBaseKind::RemoteDefault, None),
            WorkspaceBaseSpec::GitRef { git_ref } => {
                (WorkspaceBaseKind::GitRef, Some(git_ref.clone()))
            }
            WorkspaceBaseSpec::PullRequest {
                provider,
                repo,
                number,
                fetch_ref,
                head_sha,
            } => (
                WorkspaceBaseKind::PullRequest,
                Some(format!(
                    "{provider}#{repo}#{number}#{}#{}",
                    fetch_ref.as_deref().unwrap_or_default(),
                    head_sha.as_deref().unwrap_or_default()
                )),
            ),
        }
    }

    /// Rebuild a spec from its stored `(kind, ref)` pair.
    ///
    /// Returns an error if `ref` is missing when required by `kind`, or if a
    /// `PullRequest` marker fails to parse. This is the load-side inverse of
    /// `to_storage`.
    pub fn from_storage(kind: WorkspaceBaseKind, base_ref: Option<&str>) -> Result<Self, String> {
        match kind {
            WorkspaceBaseKind::WorkingState => Ok(WorkspaceBaseSpec::WorkingState),
            WorkspaceBaseKind::LocalHead => Ok(WorkspaceBaseSpec::LocalHead),
            WorkspaceBaseKind::RemoteDefault => Ok(WorkspaceBaseSpec::RemoteDefault),
            WorkspaceBaseKind::GitRef => base_ref
                .map(|value| WorkspaceBaseSpec::GitRef {
                    git_ref: value.to_string(),
                })
                .ok_or_else(|| "gitRef base spec is missing its ref".to_string()),
            WorkspaceBaseKind::PullRequest => {
                let value = base_ref
                    .ok_or_else(|| "pullRequest base spec is missing its marker".to_string())?;
                let mut parts = value.splitn(5, '#');
                let provider = parts
                    .next()
                    .ok_or_else(|| "pullRequest marker missing provider".to_string())?;
                let repo = parts
                    .next()
                    .ok_or_else(|| "pullRequest marker missing repo".to_string())?;
                let number = parts
                    .next()
                    .ok_or_else(|| "pullRequest marker missing number".to_string())?
                    .parse::<u64>()
                    .map_err(|error| format!("pullRequest marker number: {error}"))?;
                let fetch_ref = parts
                    .next()
                    .filter(|value| !value.is_empty())
                    .map(ToString::to_string);
                let head_sha = parts
                    .next()
                    .filter(|value| !value.is_empty())
                    .map(ToString::to_string);
                Ok(WorkspaceBaseSpec::PullRequest {
                    provider: provider.to_string(),
                    repo: repo.to_string(),
                    number,
                    fetch_ref,
                    head_sha,
                })
            }
        }
    }
}

/// Storage-side discriminant for `WorkspaceBaseSpec`. Kept as its own enum so
/// SQLite rows encode a stable short string independent of the JSON shape.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceBaseKind {
    WorkingState,
    LocalHead,
    RemoteDefault,
    GitRef,
    PullRequest,
}

/// One row in the Registry. Combines ownership, lifecycle, and the physical
/// isolation location.
///
/// `execution_root` is the on-disk path handed to executors. For Git
/// workspaces it is the worktree path; for `Shadow` it is the materialized
/// scratch directory. Trust is a separate axis and is not encoded here.
/// Canonical persisted record for a managed workspace environment in the workspace catalog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_sparse_object)]
pub struct WorkspaceRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port_lease: Option<crate::WorkspacePortLease>,
    pub workspace_id: String,
    #[serde(default)]
    pub environment_kind: WorkspaceEnvironmentKind,
    /// Owning Workspace (the frontend `Project.id`), when it is known.
    ///
    /// The crate addresses rows by path and `(owner_type, owner_ref)`, neither
    /// of which can answer "which execution slots does this project own" —
    /// several worktrees of one repository share a `git_common_dir`, and an
    /// owner ref is a session or a team, never a project. Without it, deleting
    /// a workspace cannot find the directories it produced and the inventory
    /// can only be shown machine-wide.
    ///
    /// Optional because the frontend owns the Project table: rows created
    /// before this column, or found on disk with no matching project, stay
    /// `None` and are classified `imported` — never auto-pruned (ADR-0111).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub owner_type: WorkspaceOwnerType,
    pub owner_ref: Option<String>,
    pub state: WorkspaceState,
    pub source_root: String,
    pub git_common_dir: Option<String>,
    pub base: WorkspaceBaseSpec,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub isolation_kind: IsolationKind,
    pub execution_root: String,
    pub snapshot_task_id: Option<String>,
    pub size_bytes: Option<u64>,
    pub last_used_at: i64,
    pub locked_by: Option<String>,
    pub pinned: bool,
    pub created_at: i64,
}

/// Product ownership of one row in the canonical workspace inventory.
///
/// This is intentionally distinct from [`WorkspaceOwnerType`]: it describes
/// which lifecycle controller owns the directory, not which product actor
/// requested it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceEnvironmentOwnership {
    Main,
    Manual,
    Managed,
    Imported,
    Permanent,
}

/// Server-authoritative actions that may be offered for an environment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceEnvironmentAction {
    Open,
    Remove,
    Prune,
    Adopt,
    Pin,
    MakePermanent,
    Archive,
    Restore,
    Delete,
    /// Reserved. `environment_actions` never emits `Review`, `Handoff` or
    /// `Publish`, and `environment_actions_only_advertise_executable_lifecycle_and_git_operations`
    /// pins that it must not: an inventory row is a directory, and reviewing or
    /// handing off a *turn's* changes is the bundle handoff API's job, not this
    /// one's. They stay in the vocabulary because the transport contract is
    /// shared with that API. Adding one here without a producer would put a
    /// button in the UI that nothing answers.
    Review,
    Handoff,
    CreateBranchHere,
    Publish,
}

/// Canonical inventory row joining Git's worktree porcelain with Registry
/// ownership. Callers must use `allowed_actions` rather than reimplementing
/// lifecycle policy in a UI or transport adapter.
/// Compact UI-facing summary of a workspace environment, its ownership, and allowed actions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_sparse_object)]
pub struct WorkspaceEnvironmentSummary {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port_lease: Option<crate::WorkspacePortLease>,
    pub environment_id: String,
    pub workspace_id: Option<String>,
    /// Owning Workspace, so the inventory can be scoped to one project instead
    /// of only ever being shown machine-wide. `None` for a directory found on
    /// disk that no project claims.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub path: String,
    pub source_root: String,
    pub ownership: WorkspaceEnvironmentOwnership,
    pub owner_type: Option<WorkspaceOwnerType>,
    pub owner_ref: Option<String>,
    pub state: Option<WorkspaceState>,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub locked: bool,
    pub lock_reason: Option<String>,
    pub prunable: bool,
    pub prune_reason: Option<String>,
    pub base: Option<WorkspaceBaseSpec>,
    pub pinned: bool,
    /// On-disk size of the environment, when the Registry knows it.
    ///
    /// Present on `WorkspaceRecord` since the registry shipped, and dropped by
    /// this projection until now, which left the one surface that lists
    /// worktrees unable to answer "what is actually taking up the disk". `None`
    /// for a directory found on disk that no Registry row claims, and for a
    /// managed row whose size has not been measured yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    /// When the environment was last acquired, same provenance and same reason
    /// as `size_bytes`. `None` for an unclaimed directory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<i64>,
    pub allowed_actions: Vec<WorkspaceEnvironmentAction>,
}

/// A worker-local mapping from a stable repository ref to a trusted Git root.
/// Paths never leave the worker; remote callers use `binding_ref` only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct WorkspaceSourceBinding {
    pub binding_ref: String,
    pub source_root: String,
    pub git_common_dir: String,
    pub repository_fingerprint: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// The role a logical root plays inside a Bundle.
///
/// Exactly one lease must be `Primary`; the rest are `Additional` (forwarded
/// as `additionalDirectories` when the executor spawns).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceRootRole {
    Primary,
    Additional,
}

/// One logical root inside a Bundle, resolved to its physical execution
/// location.
///
/// `alias_path` is the path executors see. Multiple leases may point at the
/// same physical worktree when they share a Git common dir — the Bundle
/// composer collapses roots by `git_common_dir` before creating worktrees.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct WorkspaceRootLease {
    pub bundle_id: String,
    pub workspace_id: String,
    pub logical_root_id: String,
    pub role: WorkspaceRootRole,
    pub alias_path: String,
}

/// One logical root requested for transactional bundle acquisition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_sparse_object)]
pub struct WorkspaceBundleRootInput {
    pub logical_root_id: String,
    pub role: WorkspaceRootRole,
    pub source_root: String,
    /// The declaration read at this root, under its own approval (ADR-0147,
    /// 2026-11-08 amendment): a second repository in the workspace has one of
    /// its own. It applies to the repository the root is in, unless the
    /// bundle's `provisioning` is that repository's; of several roots of one
    /// repository, the one at the repository's top wins, and different ones
    /// with none at the top are refused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provisioning: Option<WorkspaceProvisioning>,
}

/// One directory linked into an execution root instead of copied.
///
/// The use case is a package cache — `node_modules`, `target`, `.venv` — that a
/// worktree would otherwise have to rebuild from nothing on every acquisition.
/// Both halves are repository-relative and are re-validated host-side; a
/// declaration arriving over the wire is never trusted to have been checked by
/// whoever wrote it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct WorkspaceCacheLink {
    pub source: String,
    pub target: String,
}

/// How a repository wants its managed worktrees provisioned.
///
/// Applied only to a Git worktree isolation — a shadow workspace already
/// materializes an explicit snapshot, so narrowing it or linking into it would
/// contradict the snapshot it was built from.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct WorkspaceProvisioning {
    /// Cone-mode sparse-checkout paths. Empty means a full checkout.
    #[serde(default)]
    pub sparse_paths: Vec<String>,
    /// Directories symlinked from the source checkout into the worktree.
    #[serde(default)]
    pub cache_links: Vec<WorkspaceCacheLink>,
    /// Paths copied in from the source checkout — the gitignored files a build
    /// needs (`.env`, local certificates) and that a worktree therefore lacks.
    #[serde(default)]
    pub include: Vec<String>,
}

impl WorkspaceProvisioning {
    pub fn is_empty(&self) -> bool {
        self.sparse_paths.is_empty() && self.cache_links.is_empty() && self.include.is_empty()
    }
}

/// Service-only request for a session's private scratch environment. Paths
/// are always chosen by the service; a known bundle is an ownership assertion.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schemars(transform = cognia_problem::wire_schema::closed_sparse_object)]
pub struct EnsureSessionScratchWorkspace {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
}

/// Filesystem-bound request to provision every writable root for one task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_sparse_object)]
pub struct AcquireWorkspaceBundle {
    pub owner_type: WorkspaceOwnerType,
    pub owner_ref: Option<String>,
    /// Owning Workspace (frontend `Project.id`) stamped onto every Registry row
    /// this bundle provisions. Optional: a caller with no Workspace (a headless
    /// worker, an imported repository) leaves the rows unowned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default)]
    pub environment_kind: WorkspaceEnvironmentKind,
    #[serde(default)]
    pub base: WorkspaceBaseSpec,
    pub roots: Vec<WorkspaceBundleRootInput>,
    /// What the workspace's primary repository declares about provisioning,
    /// forwarded only after the user approved that declaration on the calling
    /// device. Applied to the repository `provisioning_source` is in; another
    /// repository gets its root's own `provisioning`. Absent for every caller
    /// that has none — the overwhelmingly common case.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provisioning: Option<WorkspaceProvisioning>,
    /// Where `provisioning` was read: the checkout whose
    /// `.cognia/workspace.json` it is. The host applies it to the repository
    /// that path is in, and to none when no root of the bundle is in it.
    /// Absent (older callers) means the primary-role root's repository.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provisioning_source: Option<String>,
    /// Caller-chosen name for the created worktree's branch. Absent keeps the
    /// ADR-0111 default (detached head, host-generated identity); present puts
    /// each Git worktree in the bundle onto a branch of this name. Rejected
    /// when no root in the bundle is a Git repository — a Shadow workspace has
    /// no branch to name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_name: Option<String>,
}

/// A collection of `WorkspaceRootLease`s acquired atomically for one execution.
///
/// The Registry acquires a Bundle in one call; on failure it rolls back every
/// lease it already provisioned. See `bundle.rs` for the acquisition and
/// atomic-apply implementations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct WorkspaceBundle {
    pub bundle_id: String,
    #[serde(default)]
    pub environment_kind: WorkspaceEnvironmentKind,
    pub owner_type: WorkspaceOwnerType,
    pub owner_ref: Option<String>,
    pub state: WorkspaceState,
    pub leases: Vec<WorkspaceRootLease>,
    pub last_used_at: i64,
    pub pinned: bool,
    pub created_at: i64,
    /// How the bundle lays out its physical roots (ADR-0111, 2026-11-08
    /// amendment). [`BUNDLE_LAYOUT_STORAGE_KEY`]: each root under a storage
    /// key, as every bundle created before the amendment does until it ends.
    /// [`BUNDLE_LAYOUT_RELATIVE`]: each root at its path relative to the roots'
    /// nearest common parent, or side by side when [`Self::flat_layout`] says
    /// why not.
    #[serde(default = "storage_key_layout")]
    pub layout_version: u32,
    /// Why a [`BUNDLE_LAYOUT_RELATIVE`] bundle put its roots side by side,
    /// named after their directories, instead of keeping their relative
    /// layout. A relative path from one root to another (`file:../sdk`) may
    /// then not resolve. Absent when the layout was kept.
    #[serde(default)]
    pub flat_layout: Option<FlatBundleLayout>,
}

/// The layout every bundle had before the ADR-0111 2026-11-08 amendment.
pub const BUNDLE_LAYOUT_STORAGE_KEY: u32 = 1;
/// Roots keep their relative layout (ADR-0111, 2026-11-08 amendment).
pub const BUNDLE_LAYOUT_RELATIVE: u32 = 2;

fn storage_key_layout() -> u32 {
    BUNDLE_LAYOUT_STORAGE_KEY
}

/// Why a bundle's roots could not keep their relative layout.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum FlatBundleLayout {
    /// The roots' nearest common parent is the filesystem root, the home
    /// directory, or above it: keeping that layout would copy a home
    /// directory's worth of path into the bundle.
    ShallowParent,
    /// The roots are on different volumes, so they share no parent to keep.
    SpansVolumes,
    /// One root lies inside another, so its worktree would sit inside the
    /// other's checkout.
    NestedRoots,
    /// A directory on the way has a name that cannot be recreated safely
    /// inside the bundle, or two roots' paths differ only in letter case
    /// (the bundle's volume may be case-insensitive).
    UnportableName,
}

/// Outcome of a `WorkspaceBundle` apply. On compensation failure the bundle
/// ends up in `state = Conflict` and `conflicts` is non-empty.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct WorkspaceBundleOutcome {
    pub bundle_id: String,
    pub applied: Vec<String>,
    pub rolled_back: Vec<String>,
    pub conflicts: Vec<PatchConflict>,
    pub state: WorkspaceState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct BundleHandoffRootSelection {
    pub workspace_id: String,
    pub logical_root_id: String,
    #[serde(default)]
    pub selection: Vec<PatchSelection>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct BundleHandoffRequest {
    pub bundle_turn_id: String,
    #[serde(default)]
    pub selections: Vec<BundleHandoffRootSelection>,
    #[serde(default)]
    pub allow_irreversible: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct BundleHandoffOutcome {
    pub bundle_turn_id: String,
    pub request: BundleHandoffRequest,
    pub outcome: WorkspaceBundleOutcome,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct BundleHandoffUndoOutcome {
    pub bundle_turn_id: String,
    pub bundle_id: String,
    pub reverted: Vec<String>,
    pub re_applied: Vec<String>,
    pub conflicts: Vec<PatchConflict>,
    pub state: WorkspaceState,
}

/// Request to begin one execution turn across every unique physical
/// workspace in a Bundle. The service derives collision-free task/run ids
/// from the supplied template and persists the resulting group.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct BeginWorkspaceBundleTurn {
    pub primary_logical_root_id: String,
    pub run: BeginTaskRun,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct WorkspaceBundleTurnRunLease {
    pub workspace_id: String,
    pub logical_root_ids: Vec<String>,
    pub run: TaskRun,
}

/// Persisted grouping for all TaskRuns opened for one Bundle turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct WorkspaceBundleTurnLease {
    pub bundle_turn_id: String,
    pub bundle_id: String,
    pub primary_logical_root_id: String,
    pub primary_alias: String,
    pub additional_aliases: Vec<String>,
    pub runs: Vec<WorkspaceBundleTurnRunLease>,
    pub state: RunState,
    pub created_at: i64,
    pub settled_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct WorkspaceBundleTurnRunOutcome {
    pub workspace_id: String,
    pub logical_root_ids: Vec<String>,
    pub run_id: String,
    pub state: RunState,
    pub resources: Vec<ResourceChange>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct WorkspaceBundleTurnOutcome {
    pub bundle_turn_id: String,
    pub bundle_id: String,
    pub state: RunState,
    pub runs: Vec<WorkspaceBundleTurnRunOutcome>,
    pub resources: Vec<ResourceChange>,
    pub settled_at: i64,
}

/// Retention and new-lease port allocation settings. Existing leases keep their numbers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct WorkspaceLifecyclePolicy {
    pub active_directory_cap: u32,
    pub snapshot_retention_days: u32,
    pub blob_budget_bytes: u64,
    #[serde(default = "default_sandbox_snapshot_budget")]
    pub sandbox_snapshot_budget_bytes: u64,
    #[serde(default = "default_port_range_start")]
    pub port_range_start: u32,
    #[serde(default = "default_port_range_end")]
    pub port_range_end: u32,
    #[serde(default = "default_port_block_size")]
    pub port_block_size: u32,
}

fn default_sandbox_snapshot_budget() -> u64 {
    1 << 30
}

fn default_port_range_start() -> u32 {
    41000
}
fn default_port_range_end() -> u32 {
    48999
}
fn default_port_block_size() -> u32 {
    10
}

impl WorkspaceLifecyclePolicy {
    pub fn validate_ports(&self) -> Result<(), crate::PortLeaseError> {
        let message = if self.port_range_start < 1024 {
            Some("portRangeStart must be at least 1024")
        } else if self.port_range_end > 65535 || self.port_range_end == 0 {
            Some("portRangeEnd must be between 1024 and 65535")
        } else if self.port_range_start > self.port_range_end {
            Some("portRangeStart must not exceed portRangeEnd")
        } else if self.port_block_size == 0 {
            Some("portBlockSize must be greater than zero")
        } else if self.port_block_size > self.port_range_end - self.port_range_start + 1 {
            Some("portBlockSize must fit within portRangeStart..=portRangeEnd")
        } else {
            None
        };
        match message {
            Some(message) => Err(crate::PortLeaseError::InvalidPolicy(message.into())),
            None => Ok(()),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceMaintenanceEventKind {
    Reconciled,
    DirectoryReclaimed,
    SnapshotExpired,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct WorkspaceMaintenanceEvent {
    pub event_id: String,
    pub kind: WorkspaceMaintenanceEventKind,
    pub workspace_id: Option<String>,
    pub occurred_at: i64,
    pub detail: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct WorkspaceMaintenanceRequest {
    pub now: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct WorkspaceMaintenanceResult {
    pub started_at: i64,
    pub finished_at: i64,
    pub reconcile: crate::ReconcileOutcome,
    pub reclaimed_workspace_ids: Vec<String>,
    pub expired_snapshot_task_ids: Vec<String>,
    pub removed_blob_count: u64,
    pub reclaimed_bytes: u64,
    pub events: Vec<WorkspaceMaintenanceEvent>,
}

impl Default for WorkspaceLifecyclePolicy {
    /// ADR-0111 defaults: 15 active directories, 30-day snapshot retention,
    /// 1 GiB blob budget.
    fn default() -> Self {
        Self {
            active_directory_cap: 15,
            snapshot_retention_days: 30,
            blob_budget_bytes: 1 << 30,
            sandbox_snapshot_budget_bytes: default_sandbox_snapshot_budget(),
            port_range_start: default_port_range_start(),
            port_range_end: default_port_range_end(),
            port_block_size: default_port_block_size(),
        }
    }
}

// ADR-0227 host-owned integration transactions.

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum IntegrationStrategy {
    Merge,
    Rebase,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum IntegrationConflictPolicy {
    Skip,
    Stop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum IntegrationState {
    Planned,
    Preparing,
    Prepared,
    Publishing,
    Published,
    Stale,
    Conflicted,
    Failed,
    Aborted,
    Interrupted,
    RolledBack,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum IntegrationItemOutcome {
    Pending,
    Merged,
    RerereResolved,
    Conflicted,
    Skipped,
    Dropped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum IntegrationPrediction {
    MergeTree,
    OverlapOnly,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct IntegrationRun {
    pub integration_id: String,
    pub repo_common_dir: String,
    pub target_ref: String,
    pub strategy: IntegrationStrategy,
    pub on_conflict: IntegrationConflictPolicy,
    pub expected_old_sha: String,
    pub candidate_sha: Option<String>,
    pub result_sha: Option<String>,
    pub state: IntegrationState,
    pub items: Vec<IntegrationItem>,
    pub worktree_path: Option<String>,
    pub attempt: u32,
    pub op_log: Vec<RefTransition>,
    pub checks: Vec<ChangesetCheck>,
    #[serde(default)]
    pub required_checks: Vec<String>,
    /// Explicit prepare-time checks, retained when items are dropped or rebuilt.
    #[serde(default)]
    pub requested_checks: Vec<String>,
    pub error: Option<IntegrationFailure>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct IntegrationItem {
    pub changeset_id: String,
    pub head_sha: String,
    pub outcome: IntegrationItemOutcome,
    pub conflict_files: Vec<String>,
    pub commit_sha: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct RefTransition {
    pub ref_name: String,
    pub old_sha: String,
    pub new_sha: String,
    pub reason: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct IntegrationFailure {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct IntegrationAnalysis {
    pub order: Vec<String>,
    pub predicted_conflicts: Vec<IntegrationOverlap>,
    pub overlaps: Vec<IntegrationOverlap>,
    pub prediction: IntegrationPrediction,
    pub cycles: Vec<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct IntegrationOverlap {
    pub a: String,
    pub b: String,
    pub files: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct PrepareIntegration {
    pub changeset_ids: Vec<String>,
    #[serde(default)]
    pub required_checks: Vec<String>,
    pub target_ref: String,
    pub strategy: IntegrationStrategy,
    pub on_conflict: IntegrationConflictPolicy,
    pub provisioning: Option<WorkspaceProvisioning>,
    pub integration_id: Option<String>,
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turn_diff_wire_shapes_match_companion_response_catalog() {
        fn normalize(value: &mut serde_json::Value) {
            match value {
                serde_json::Value::Object(object) => {
                    object.remove("$schema");
                    object.remove("title");
                    object.remove("description");
                    if let Some(serde_json::Value::Array(required)) = object.get_mut("required") {
                        required.sort_by_key(|value| value.to_string());
                    }
                    for value in object.values_mut() {
                        normalize(value);
                    }
                }
                serde_json::Value::Array(values) => {
                    for value in values {
                        normalize(value);
                    }
                }
                _ => {},
            }
        }
        let catalog: serde_json::Value = serde_json::from_str(include_str!("../../../protocol/companion-response-schemas.json")).unwrap();
        for (name, schema) in [
            ("IsolationKind", schemars::schema_for!(IsolationKind)),
            ("PatchFile", schemars::schema_for!(PatchFile)),
            ("PatchSet", schemars::schema_for!(PatchSet)),
        ] {
            let mut expected = serde_json::to_value(schema).unwrap();
            let defs = expected.as_object_mut().unwrap().remove("$defs");
            let mut actual = catalog["$defs"][name].clone();
            normalize(&mut expected);
            normalize(&mut actual);
            assert_eq!(actual, expected, "{name} response schema drift");
            if let Some(serde_json::Value::Object(defs)) = defs {
                for (name, mut expected) in defs {
                    let mut actual = catalog["$defs"][&name].clone();
                    normalize(&mut expected);
                    normalize(&mut actual);
                    assert_eq!(actual, expected, "{name} response schema drift");
                }
            }
        }
    }

    #[test]
    fn scratch_request_accepts_identity_but_refuses_caller_paths() {
        let request: EnsureSessionScratchWorkspace =
            serde_json::from_str(r#"{"sessionId":"session-1"}"#).unwrap();
        assert_eq!(request.session_id, "session-1");
        assert_eq!(request.bundle_id, None);
        assert!(serde_json::from_str::<EnsureSessionScratchWorkspace>(
            r#"{"sessionId":"session-1","sourceRoot":"/tmp/other"}"#,
        )
        .is_err());
    }

    #[test]
    fn tracking_policy_defaults_to_safe_auto_detection() {
        let policy: ResourceTrackingPolicy = serde_json::from_str("{}").unwrap();
        assert!(policy.auto_detect);
        assert!(!policy.self_contained);
        assert!(policy.generated_output_roots.is_empty());
    }

    #[test]
    fn workspace_environment_contract_uses_camel_case_wire_values() {
        assert_eq!(
            serde_json::to_string(&WorkspaceEnvironmentOwnership::Permanent).unwrap(),
            "\"permanent\""
        );
        assert_eq!(
            serde_json::to_string(&WorkspaceEnvironmentAction::CreateBranchHere).unwrap(),
            "\"createBranchHere\""
        );
        assert_eq!(
            serde_json::to_string(&WorkspaceEnvironmentAction::MakePermanent).unwrap(),
            "\"makePermanent\""
        );
    }

    #[test]
    fn bundle_layout_matches_the_companion_response_schema() {
        let catalog: serde_json::Value = serde_json::from_str(include_str!(
            "../../../protocol/companion-response-schemas.json"
        ))
        .unwrap();
        let schema = &catalog["$defs"]["WorkspaceBundle"];
        // A payload from before the amendment reads as the storage-key layout.
        let mut bundle: WorkspaceBundle = serde_json::from_value(serde_json::json!({
            "bundleId": "b", "ownerType": "session", "ownerRef": null, "state": "active",
            "leases": [], "lastUsedAt": 1, "pinned": false, "createdAt": 1
        }))
        .unwrap();
        assert_eq!(bundle.layout_version, BUNDLE_LAYOUT_STORAGE_KEY);
        assert_eq!(bundle.flat_layout, None);
        let reasons = schema["properties"]["flatLayout"]["enum"]
            .as_array()
            .unwrap();
        for reason in [
            FlatBundleLayout::ShallowParent,
            FlatBundleLayout::SpansVolumes,
            FlatBundleLayout::NestedRoots,
            FlatBundleLayout::UnportableName,
        ] {
            assert!(
                reasons.contains(&serde_json::to_value(reason).unwrap()),
                "{reason:?}"
            );
            bundle.layout_version = BUNDLE_LAYOUT_RELATIVE;
            bundle.flat_layout = Some(reason);
            let value = serde_json::to_value(&bundle).unwrap();
            let object = value.as_object().unwrap();
            assert!(
                object
                    .keys()
                    .all(|key| schema["properties"].get(key).is_some()),
                "{object:?}"
            );
            assert!(schema["required"]
                .as_array()
                .unwrap()
                .iter()
                .all(|key| object.contains_key(key.as_str().unwrap())));
        }
        assert!(reasons.contains(&serde_json::Value::Null));
    }

    #[test]
    fn task_run_overlap_mark_matches_companion_response_schema() {
        let catalog: serde_json::Value = serde_json::from_str(include_str!(
            "../../../protocol/companion-response-schemas.json"
        ))
        .unwrap();
        let schema = &catalog["$defs"]["TaskRun"];
        let property = &schema["properties"]["overlapped"];
        assert_eq!(property["type"], "boolean");
        assert_eq!(property["default"], false);
        let mut run: TaskRun = serde_json::from_value(serde_json::json!({
            "runId":"run", "taskId":"task", "parentRunId":null,
            "agentId":"agent", "agentKind":"cli", "executionRoot":"/workspace",
            "isolationKind":"observed", "isolationRef":null,
            "baselineRevision":0, "state":"running", "createdAt":1, "settledAt":null
        }))
        .unwrap();
        assert!(!run.overlapped, "a run stored before the mark existed did not overlap");
        run.overlapped = true;
        assert_eq!(serde_json::to_value(&run).unwrap()["overlapped"], true);
    }

    #[test]
    fn task_run_stop_quarantine_matches_companion_response_schema() {
        let catalog: serde_json::Value = serde_json::from_str(include_str!(
            "../../../protocol/companion-response-schemas.json"
        ))
        .unwrap();
        let schema = &catalog["$defs"]["TaskRun"];
        let property = &schema["properties"]["executorStopUnconfirmed"];
        assert_eq!(schema["additionalProperties"], false);
        assert_eq!(property["type"], "boolean", "serialized stop quarantine must be accepted by the closed response schema");
        assert_eq!(property["default"], false);
        assert!(!schema["required"].as_array().unwrap().iter().any(|name| name == "executorStopUnconfirmed"));
        let mut run: TaskRun = serde_json::from_value(serde_json::json!({
            "runId":"run", "taskId":"task", "parentRunId":null,
            "agentId":"agent", "agentKind":"cli", "executionRoot":"/workspace",
            "isolationKind":"observed", "isolationRef":null,
            "baselineRevision":0, "state":"running", "createdAt":1, "settledAt":null
        })).unwrap();
        assert!(!run.executor_stop_unconfirmed);
        for quarantined in [false, true] {
            run.executor_stop_unconfirmed = quarantined;
            let value = serde_json::to_value(&run).unwrap();
            assert_eq!(value["executorStopUnconfirmed"], quarantined);
            assert!(schema["properties"].get("executorStopUnconfirmed").is_some());
        }
    }

    #[test]
    fn task_run_stop_quarantine_round_trips_and_defaults_for_legacy_rows() {
        let mut run: TaskRun = serde_json::from_value(serde_json::json!({
            "runId":"run", "taskId":"task", "parentRunId":null,
            "agentId":"agent", "agentKind":"cli", "executionRoot":"/workspace",
            "isolationKind":"observed", "isolationRef":null,
            "baselineRevision":0, "state":"running", "createdAt":1, "settledAt":null
        }))
        .unwrap();
        assert!(!run.executor_stop_unconfirmed);
        run.executor_stop_unconfirmed = true;
        assert_eq!(
            serde_json::to_value(&run).unwrap()["executorStopUnconfirmed"],
            true
        );
        assert_eq!(
            serde_json::from_str::<TaskRun>(&serde_json::to_string(&run).unwrap()).unwrap(),
            run
        );
    }
    #[test]
    fn legacy_resource_changes_default_to_captured_source() {
        let mut value = serde_json::to_value(ResourceChange {
            run_id: "run-1".into(),
            path: "src/a.ts".into(),
            old_path: None,
            kind: ChangeKind::Modified,
            origin: ContributionOrigin::Agent,
            agent_id: Some("agent-1".into()),
            media_type: "text/typescript".into(),
            size: 1,
            hash: None,
            before_hash: None,
            insertions: None,
            deletions: None,
            binary: false,
            resource_kind: ResourceKind::File,
            before_mode: None,
            after_mode: None,
            sensitive: false,
            revision: 1,
            capture_class: ResourceCaptureClass::Source,
            content_captured: true,
        })
        .unwrap();
        let object = value.as_object_mut().unwrap();
        object.remove("captureClass");
        object.remove("contentCaptured");
        let decoded: ResourceChange = serde_json::from_value(value).unwrap();
        assert_eq!(decoded.capture_class, ResourceCaptureClass::Source);
        assert!(decoded.content_captured);
    }

    #[test]
    fn base_spec_round_trips_through_storage_encoding() {
        for spec in [
            WorkspaceBaseSpec::WorkingState,
            WorkspaceBaseSpec::LocalHead,
            WorkspaceBaseSpec::RemoteDefault,
            WorkspaceBaseSpec::GitRef {
                git_ref: "refs/heads/main".into(),
            },
            WorkspaceBaseSpec::PullRequest {
                provider: "github".into(),
                repo: "acme/app".into(),
                number: 42,
                fetch_ref: Some("refs/pull/42/head".into()),
                head_sha: Some("0123456789abcdef0123456789abcdef01234567".into()),
            },
        ] {
            let (kind, base_ref) = spec.to_storage();
            let decoded = WorkspaceBaseSpec::from_storage(kind, base_ref.as_deref()).unwrap();
            assert_eq!(spec, decoded, "spec {spec:?} did not round-trip");
        }
    }

    #[test]
    fn legacy_pull_request_base_decodes_without_claiming_resolution() {
        let decoded = WorkspaceBaseSpec::from_storage(
            WorkspaceBaseKind::PullRequest,
            Some("github#acme/app#42"),
        )
        .unwrap();
        assert_eq!(
            decoded,
            WorkspaceBaseSpec::PullRequest {
                provider: "github".into(),
                repo: "acme/app".into(),
                number: 42,
                fetch_ref: None,
                head_sha: None,
            }
        );
    }

    #[test]
    fn base_spec_rejects_missing_git_ref() {
        let error = WorkspaceBaseSpec::from_storage(WorkspaceBaseKind::GitRef, None)
            .expect_err("must reject missing ref");
        assert!(error.contains("gitRef"));
    }

    #[test]
    fn base_spec_rejects_malformed_pull_request_marker() {
        let error = WorkspaceBaseSpec::from_storage(WorkspaceBaseKind::PullRequest, Some("bad"))
            .expect_err("must reject malformed marker");
        assert!(error.contains("pullRequest"));
    }

    #[test]
    fn only_archived_and_restorable_are_prunable() {
        for state in [
            WorkspaceState::Provisioning,
            WorkspaceState::Active,
            WorkspaceState::Conflict,
            WorkspaceState::Removing,
            WorkspaceState::Removed,
        ] {
            assert!(!state.is_prunable(), "{state:?} must be protected");
        }
        assert!(WorkspaceState::Archived.is_prunable());
        assert!(WorkspaceState::Restorable.is_prunable());
    }

    #[test]
    fn lifecycle_policy_defaults_match_adr_0111() {
        let policy = WorkspaceLifecyclePolicy::default();
        assert_eq!(policy.active_directory_cap, 15);
        assert_eq!(policy.snapshot_retention_days, 30);
        assert_eq!(policy.blob_budget_bytes, 1 << 30);
    }
}

// ADR-0227 pinned changesets and head-bound gate evidence.

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ChangesetState {
    Draft,
    Ready,
    Approved,
    ChangesRequested,
    Queued,
    Integrating,
    Merged,
    Conflicted,
    Failed,
    RolledBack,
    Abandoned,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ChangesetFileStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    TypeChanged,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct ChangesetFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: ChangesetFileStatus,
    pub insertions: Option<u32>,
    pub deletions: Option<u32>,
    pub binary: bool,
    pub sensitive: bool,
    pub excluded: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ChangesetReviewVerdict {
    Approve,
    RequestChanges,
    Comment,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ChangesetReviewer {
    Agent,
    User,
    Deterministic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ChangesetRiskTier {
    Low,
    Medium,
    High,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ChangesetFindingSeverity {
    Info,
    Warning,
    Critical,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct ChangesetFinding {
    pub path: String,
    pub severity: ChangesetFindingSeverity,
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct ChangesetReview {
    pub head_sha: String,
    pub verdict: ChangesetReviewVerdict,
    pub reviewer: ChangesetReviewer,
    pub risk_tier: ChangesetRiskTier,
    pub reasons: Vec<String>,
    pub findings: Vec<ChangesetFinding>,
    pub requires_human_approval: bool,
    pub recorded_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ChangesetCheckOutcome {
    Passed,
    Failed,
    Inconclusive,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct ChangesetCheck {
    pub head_sha: String,
    pub profile_id: String,
    pub outcome: ChangesetCheckOutcome,
    pub tier: Option<String>,
    pub report_digest: Option<String>,
    pub log_tail: Option<String>,
    pub ran_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct ChangesetApproval {
    pub head_sha: String,
    pub approver: String,
    pub approved_at: i64,
}

/// The pull request a changeset head was published as (ADR-0264 §6).
///
/// The operation receipt of a publish: written only after the pull request's
/// head was confirmed to equal the changeset head. A later publish of a
/// re-captured head replaces it; a merge adds `merge` and ends the changeset.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct ChangesetPullRequest {
    /// This receipt's id among the changeset's records.
    pub receipt_id: String,
    /// `github`.
    pub forge: String,
    /// The forge deployment, e.g. `github.com`.
    pub host: String,
    /// `owner/name`.
    pub repository: String,
    pub number: u64,
    pub url: String,
    /// The branch the head was pushed to.
    pub branch: String,
    /// The branch the pull request merges into.
    pub base_branch: String,
    /// The changeset head the pull request was confirmed at.
    pub head_sha: String,
    pub published_at: i64,
    pub merge: Option<ChangesetPullRequestMerge>,
}

/// The receipt of a pull request merged at its confirmed head (ADR-0264 §6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct ChangesetPullRequestMerge {
    pub receipt_id: String,
    pub head_sha: String,
    /// The commit the merge produced on the base branch.
    pub merge_sha: String,
    /// Who decided the merge (the acceptance decision's actor).
    pub merged_by: String,
    pub merged_at: i64,
}

/// A publish to record: the pull request was opened (or found) and its head
/// confirmed to equal `head_sha`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct RecordChangesetPullRequest {
    pub forge: String,
    pub host: String,
    pub repository: String,
    pub number: u64,
    pub url: String,
    pub branch: String,
    pub base_branch: String,
    pub head_sha: String,
}

/// A merge to record for the changeset's published pull request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct RecordChangesetPullRequestMerge {
    pub number: u64,
    pub head_sha: String,
    pub merge_sha: String,
    pub merged_by: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct AgentChangeset {
    pub changeset_id: String,
    pub run_id: Option<String>,
    pub task_id: Option<String>,
    pub session_id: Option<String>,
    pub agent_id: Option<String>,
    pub agent_kind: Option<String>,
    pub owner_ref: Option<String>,
    pub workspace_id: String,
    pub execution_root: String,
    pub repo_common_dir: String,
    pub source_root: String,
    pub target_ref: String,
    pub base_sha: String,
    pub head_sha: String,
    pub change_ref: String,
    pub title: String,
    pub files: Vec<ChangesetFile>,
    pub depends_on: Vec<String>,
    pub state: ChangesetState,
    pub review: Option<ChangesetReview>,
    pub checks: Vec<ChangesetCheck>,
    pub required_checks: Vec<String>,
    pub approval: Option<ChangesetApproval>,
    /// The pull request the head was published as (ADR-0264 §6). Absent on
    /// records written before publishing existed.
    #[serde(default)]
    pub pull_request: Option<ChangesetPullRequest>,
    pub integration_id: Option<String>,
    pub merged_sha: Option<String>,
    pub version: u64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct CaptureChangeset {
    pub workspace_id: String,
    pub target_ref: Option<String>,
    pub title: String,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub required_checks: Vec<String>,
    pub changeset_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
#[schemars(transform = cognia_problem::wire_schema::closed_object)]
pub struct ChangesetFilter {
    pub repo_common_dir: Option<String>,
    pub owner_ref: Option<String>,
    pub session_id: Option<String>,
    pub states: Option<Vec<ChangesetState>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum EligibilityGap {
    MissingReview,
    ReviewNotApproved,
    MissingCheck {
        profile: String,
    },
    CheckNotPassed {
        profile: String,
        outcome: ChangesetCheckOutcome,
    },
    MissingHumanApproval,
    StaleHead,
}

#[cfg(test)]
mod port_policy_tests {
    use super::*;

    #[test]
    fn legacy_policy_json_uses_port_defaults() {
        let policy: WorkspaceLifecyclePolicy = serde_json::from_str(
            r#"{"activeDirectoryCap":3,"snapshotRetentionDays":7,"blobBudgetBytes":1024}"#,
        )
        .unwrap();
        assert_eq!(
            (
                policy.port_range_start,
                policy.port_range_end,
                policy.port_block_size
            ),
            (41000, 48999, 10)
        );
        assert_eq!(
            serde_json::to_value(policy).unwrap()["portRangeStart"],
            41000
        );
    }

    #[test]
    fn port_policy_validation_rejects_invalid_bounds_and_block_sizes() {
        for (start, end, size, setting) in [
            (0, 48999, 10, "portRangeStart"),
            (1023, 48999, 10, "portRangeStart"),
            (41000, 65536, 10, "portRangeEnd"),
            (41000, 0, 10, "portRangeEnd"),
            (41001, 41000, 1, "portRangeStart"),
            (41000, 48999, 0, "portBlockSize"),
            (41000, 41008, 10, "portBlockSize"),
            (41000, 48999, u32::MAX, "portBlockSize"),
        ] {
            let policy = WorkspaceLifecyclePolicy {
                port_range_start: start,
                port_range_end: end,
                port_block_size: size,
                ..Default::default()
            };
            assert!(policy
                .validate_ports()
                .unwrap_err()
                .to_string()
                .contains(setting));
        }
        WorkspaceLifecyclePolicy {
            port_range_start: 1024,
            port_range_end: 65535,
            port_block_size: 64512,
            ..Default::default()
        }
        .validate_ports()
        .unwrap();
    }
}

#[cfg(test)]
mod irreversible_reason_tests {
    use super::*;

    fn patch_set_json(extra: &str) -> String {
        format!(
            r#"{{"patchId":"p","taskId":"t","runId":"r","state":"ready","baseRevision":0,
            "appliedRevision":null,"files":[],"appliedFiles":[],"createdAt":1{extra}}}"#
        )
    }

    #[test]
    fn a_patch_row_without_a_reason_stays_irreversible_with_the_reason_unknown() {
        let legacy: PatchSet =
            serde_json::from_str(&patch_set_json(r#","reversible":false"#)).unwrap();
        assert!(!legacy.reversible);
        assert_eq!(legacy.irreversible_reason, None);

        let oldest: PatchSet = serde_json::from_str(&patch_set_json("")).unwrap();
        assert!(oldest.reversible);
        assert_eq!(oldest.irreversible_reason, None);
    }

    #[test]
    fn irreversible_reasons_use_camel_case_on_the_wire() {
        let mut patch: PatchSet = serde_json::from_str(&patch_set_json("")).unwrap();
        patch.mark_irreversible(IrreversibleReason::StopUnproven);
        let wire = serde_json::to_value(&patch).unwrap();
        assert_eq!(wire["reversible"], false);
        assert_eq!(wire["irreversibleReason"], "stopUnproven");
        for (reason, name) in [
            (IrreversibleReason::Capacity, "capacity"),
            (IrreversibleReason::Overlap, "overlap"),
            (IrreversibleReason::PathUnsupported, "pathUnsupported"),
            (IrreversibleReason::FidelityUnknown, "fidelityUnknown"),
        ] {
            assert_eq!(serde_json::to_value(reason).unwrap(), name);
        }
    }

    #[test]
    fn an_apply_that_retains_its_inverse_lifts_only_apply_scoped_irreversibility() {
        let mut patch: PatchSet = serde_json::from_str(&patch_set_json("")).unwrap();
        patch.record_inverse_retention(false);
        assert!(!patch.reversible);
        assert_eq!(
            patch.irreversible_reason,
            Some(IrreversibleReason::Capacity)
        );
        patch.record_inverse_retention(true);
        assert!(patch.reversible);
        assert_eq!(patch.irreversible_reason, None);

        let mut legacy: PatchSet =
            serde_json::from_str(&patch_set_json(r#","reversible":false"#)).unwrap();
        legacy.record_inverse_retention(true);
        assert!(legacy.reversible);

        for reason in [
            IrreversibleReason::StopUnproven,
            IrreversibleReason::Overlap,
            IrreversibleReason::PathUnsupported,
            IrreversibleReason::FidelityUnknown,
        ] {
            let mut patch: PatchSet = serde_json::from_str(&patch_set_json("")).unwrap();
            patch.mark_irreversible(reason);
            patch.record_inverse_retention(true);
            assert!(!patch.reversible, "{reason:?} must survive a clean apply");
            patch.record_inverse_retention(false);
            assert_eq!(
                patch.irreversible_reason,
                Some(reason),
                "{reason:?} must outrank capacity"
            );
        }
    }

    #[test]
    fn a_run_scoped_reason_replaces_an_apply_scoped_one() {
        let mut patch: PatchSet = serde_json::from_str(&patch_set_json("")).unwrap();
        patch.record_inverse_retention(false);
        patch.mark_irreversible(IrreversibleReason::Overlap);
        assert_eq!(patch.irreversible_reason, Some(IrreversibleReason::Overlap));
    }

    #[test]
    fn every_reason_has_its_own_undo_refusal() {
        let texts: std::collections::BTreeSet<_> = [
            Some(IrreversibleReason::Capacity),
            Some(IrreversibleReason::StopUnproven),
            Some(IrreversibleReason::Overlap),
            Some(IrreversibleReason::PathUnsupported),
            Some(IrreversibleReason::FidelityUnknown),
        ]
        .into_iter()
        .map(IrreversibleReason::undo_refusal)
        .collect();
        assert_eq!(texts.len(), 5);
        assert_eq!(
            IrreversibleReason::undo_refusal(None),
            IrreversibleReason::undo_refusal(Some(IrreversibleReason::Capacity))
        );
    }
}
