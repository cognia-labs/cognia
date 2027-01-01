//! Wire DTOs shared with the renderer-side seam (`packages/plugin-contract/src/types/git/index.ts`).
//!
//! Every struct is `#[serde(rename_all = "camelCase")]` so the TypeScript
//! types mirror these 1:1. None of these carry logic — they are pure data
//! crossing the Tauri IPC boundary.

use serde::{Deserialize, Serialize};

use super::submodule::SubmoduleChange;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitIdentity {
    pub name: Option<String>,
    pub email: Option<String>,
}

/// Per-file change classification, mirroring VSCode's decoration letters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GitFileStatus {
    Modified,
    Added,
    Deleted,
    Renamed,
    Untracked,
    Conflicted,
    TypeChanged,
}

/// Which of the three VSCode change groups a file belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GitStatusGroup {
    Staged,
    Changes,
    Merge,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFileChange {
    /// Repo-relative path, forward slashes.
    pub path: String,
    /// Original path for renames; `None` otherwise.
    pub orig_path: Option<String>,
    pub status: GitFileStatus,
    pub staged: bool,
    pub group: GitStatusGroup,
    /// Identity of the two sides this row compares: it changes whenever the
    /// diff could. `None` when that is not known, which a reader has to take
    /// as "changed".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stamp: Option<String>,
    /// Set for a submodule, whose row stands for a commit and not for a file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub submodule: Option<SubmoduleChange>,
}

/// The branch and commit a person was looking at when they confirmed
/// something. `branch: None` is a detached HEAD, `head: None` a repository
/// without commits; both are states to match, not "unknown".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadExpectation {
    pub branch: Option<String>,
    pub head: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    /// Short branch name, or `None` when HEAD is detached/unborn.
    pub branch: Option<String>,
    /// Commit HEAD is on, or `None` before the first commit. With `branch`,
    /// what a confirmation is bound to (see [`HeadExpectation`]).
    pub head_oid: Option<String>,
    /// Upstream tracking ref (e.g. `origin/main`), if any.
    pub upstream: Option<String>,
    /// Commit OID of the upstream tracking ref when status was read, used to
    /// pin force-with-lease confirmations against concurrent fetches.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream_oid: Option<String>,
    /// Default remote that publishing the current branch will target
    /// (`branch.<name>.pushRemote` → `remote.pushDefault` → fallback).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publish_remote: Option<String>,
    pub ahead: usize,
    pub behind: usize,
    pub staged: Vec<GitFileChange>,
    pub changes: Vec<GitFileChange>,
    pub merge: Vec<GitFileChange>,
    pub is_rebasing: bool,
    pub is_merging: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFileDiffStat {
    /// Final repo-relative path, normalized to forward slashes.
    pub path: String,
    pub insertions: usize,
    pub deletions: usize,
}

/// One display line inside a hunk. `content` excludes the leading
/// origin character (`+`/`-`/space).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiffLine {
    /// `"context"` | `"add"` | `"del"`.
    pub kind: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHunk {
    /// The `@@ -a,b +c,d @@` header line (trimmed of trailing newline).
    pub header: String,
    pub old_start: u32,
    pub old_lines: u32,
    pub new_start: u32,
    pub new_lines: u32,
    /// A self-contained unified-diff patch for exactly this hunk — file
    /// header + the single `@@` block — ready to feed back to
    /// `git apply --cached`.
    pub patch: String,
    pub lines: Vec<GitDiffLine>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitDiff {
    pub path: String,
    /// Full original-side text for the Monaco DiffEditor. Empty when
    /// `content_omitted` (or binary).
    pub old_content: String,
    /// Full modified-side text for the Monaco DiffEditor. Empty when
    /// `content_omitted` (or binary).
    pub new_content: String,
    pub hunks: Vec<GitHunk>,
    pub is_binary: bool,
    /// The diff would have exceeded `diff::FULL_CONTENT_CAP`, so the full texts
    /// were left out and only the hunks travel; the client renders them without
    /// Monaco.
    pub content_omitted: bool,
    /// The hunks did not fit either and end early. The last one has no `patch`
    /// when it was cut in the middle. Whoever reads them for a decision, or
    /// writes anything back, has to ask for the whole file first.
    pub hunks_truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranch {
    pub name: String,
    pub is_current: bool,
    pub is_remote: bool,
    /// The commit it points at; what deleting it is confirmed against.
    pub tip_oid: Option<String>,
    pub upstream: Option<String>,
    pub ahead: usize,
    pub behind: usize,
    /// Working directory of the worktree that has this branch checked out, or
    /// `None` when no worktree holds it.
    ///
    /// Git refuses to check out a branch a second worktree already has, and
    /// this application creates those worktrees itself for isolated runs
    /// (ADR-0111), so a caller that cannot see the placement offers a checkout
    /// it knows will fail. The main checkout fills this too, alongside
    /// `is_current`, so "where does this branch live" has one answer rather
    /// than two half-answers.
    ///
    /// Always `None` for a remote-tracking ref: a worktree checks out a local
    /// branch or a detached HEAD, never `origin/x`.
    pub checked_out_in: Option<String>,
    /// Whether that worktree is protected by `git worktree lock`.
    ///
    /// A Cognia-managed row carries `cognia:<workspaceId>` as its lock reason
    /// and is owned by the Registry, so removal is refused. Meaningless, and
    /// always `false`, when `checked_out_in` is `None`.
    pub checkout_locked: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStashEntry {
    pub index: usize,
    /// Immutable commit OID of the stash entry so apply/pop/drop never act on a
    /// shifted stack slot.
    pub oid: String,
    /// The commit holding the untracked files it took along, when it did.
    pub untracked_oid: Option<String>,
    pub message: String,
    pub branch: Option<String>,
}

/// One place HEAD has been, newest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitReflogEntry {
    pub oid: String,
    /// What moved it there, in Git's words: `commit: …`, `reset: moving to …`.
    pub action: String,
    /// Subject of the commit, `None` once the commit itself is gone.
    pub subject: Option<String>,
    pub at_ms: i64,
}

/// One entry from `git worktree list --porcelain`. Used by the agent-team
/// per-dispatch isolation layer to enumerate the worktrees allocated for a run
/// (branch names encode `agent/<runId>/<teammate>/<taskId>`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktree {
    /// Absolute path of the worktree's working directory.
    pub path: String,
    /// Short branch name checked out (e.g. `agent/run_x/alice/t1`), or `None`
    /// when the worktree is in a detached-HEAD state.
    pub branch: Option<String>,
    /// HEAD commit SHA, or `None` for a freshly-`add`ed worktree with no commit.
    pub head: Option<String>,
    /// Whether Git currently protects this worktree with `worktree lock`.
    pub locked: bool,
    /// Optional lock reason. Cognia-managed rows use `cognia:<workspaceId>`.
    pub lock_reason: Option<String>,
    /// Whether Git considers the administrative entry safe to prune.
    pub prunable: bool,
    /// Optional diagnostic emitted after the `prunable` porcelain field.
    pub prune_reason: Option<String>,
    /// `true` for the repository's main worktree (always listed first by git).
    pub is_main: bool,
}

/// Presence and encoding of one side (base/ours/theirs) in a merge conflict.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictSideState {
    Text,
    Binary,
    Absent,
}

/// Blob ids of the three sides of a conflict. A side that deleted the file, or
/// a base that never had it, is `None`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictStages {
    pub ours: Option<String>,
    pub theirs: Option<String>,
    pub base: Option<String>,
}

/// A single conflicted path with its three sides extracted from the index
/// stages. `base` is `None` for add/add conflicts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitConflict {
    pub path: String,
    pub ours: String,
    pub theirs: String,
    pub base: Option<String>,
    pub ours_state: ConflictSideState,
    pub theirs_state: ConflictSideState,
    pub base_state: ConflictSideState,
    pub is_binary: bool,
    /// Which conflict this is; a resolution is only accepted for the same one.
    pub stages: ConflictStages,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommit {
    pub hash: String,
    pub short_hash: String,
    pub summary: String,
    pub body: String,
    pub author_name: String,
    pub author_email: String,
    /// Author time in milliseconds since the Unix epoch.
    pub authored_at_ms: i64,
    pub parents: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRemote {
    pub name: String,
    pub fetch_url: String,
    pub push_url: String,
}

/// A tag ref: name, the commit it points at, and (for annotated tags) message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitTag {
    pub name: String,
    pub target_hash: String,
    pub message: Option<String>,
    pub is_annotated: bool,
}

/// Classification of a ref decoration for the commit graph.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum GitRefKind {
    Branch,
    RemoteBranch,
    Tag,
    Head,
}

/// A ref pointing at a commit, used to decorate the commit graph rows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRef {
    pub name: String,
    /// Full unambiguous ref name (e.g. `refs/heads/main`, `refs/tags/v1`,
    /// `refs/remotes/origin/main`, or `HEAD`).
    pub full_name: String,
    pub kind: GitRefKind,
    pub target_hash: String,
}

/// Interactive-rebase action for a single commit (mirrors git's todo verbs).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RebaseAction {
    Pick,
    Reword,
    Squash,
    Fixup,
    Drop,
}

/// One row of an interactive-rebase plan, in final (top→bottom) order.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RebaseTodoEntry {
    pub sha: String,
    pub action: RebaseAction,
    /// New message for `reword` (collected up-front in the dialog).
    pub message: Option<String>,
}

/// One blamed line: which commit last touched it, author, time, and content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBlameLine {
    pub line_number: u32,
    pub commit_hash: String,
    pub short_hash: String,
    pub author_name: String,
    pub authored_at_ms: i64,
    pub summary: String,
    pub content: String,
}

/// Which operation, if any, the repo is in the middle of.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum GitOperation {
    Merge,
    Rebase,
    CherryPick,
    Revert,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRepoState {
    pub is_repo: bool,
    pub root_dir: Option<String>,
    pub detached_head: bool,
    pub operation_in_progress: Option<GitOperation>,
}

/// Everything the Source Control view shows about a repository, read together
/// so its parts describe the same moment. Only `repo_state` is filled for a
/// directory that is not a repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoSnapshot {
    pub repo_state: GitRepoState,
    pub status: Option<GitStatus>,
    pub branches: Vec<GitBranch>,
    pub stashes: Vec<GitStashEntry>,
    pub conflicts: Vec<GitConflict>,
    pub worktrees: Vec<GitWorktree>,
    /// `[child, parent]` pairs of the recorded stacks.
    pub stack_parents: Vec<(String, String)>,
}

/// Result of a sync (pull + push) — the post-sync divergence plus per-stage
/// outcome so a push failure after a successful pull still reports both.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AheadBehind {
    pub ahead: usize,
    pub behind: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pulled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pushed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub push_error: Option<String>,
}

/// How a single conflicted file should be resolved when the renderer does
/// not supply its own merged buffer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConflictSide {
    Ours,
    Theirs,
}
