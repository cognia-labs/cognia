//! Storage for team files (ADR-0262): entries, versions, pins, upload
//! intents, workspace settings and access tokens.
//!
//! # One transaction per decision
//!
//! Every write that decides on a path (committing an upload, moving, restoring,
//! promoting a version) takes the workspace's path lock, re-reads what lives at
//! the paths it touches, and writes in the same transaction. Two people saving
//! the same path at once therefore resolve as one new version and one
//! conflict, never as two entries or a lost write.
//!
//! # Bytes belong to the object layer
//!
//! An upload is reserved and assembled by [`crate::object_layer::ObjectLayer`];
//! this store records where it will land ([`UploadIntent`]) and, on commit,
//! marks the object referenced in the same transaction that writes the version.
//! Deleting the last version that names an object deletes the object, which
//! queues its bytes for the reaper (migration 0022's trigger, and
//! `object_layer::memory::delete_object` in memory).
//!
//! # What admission gates
//!
//! Creating an entry needs the `team-files` feature available; changing one
//! needs it at least existing-only. Reads, trashing, purging, unpinning and
//! revoking are never refused by rollout, so an emergency stop still lets
//! people read and clean up.
//!
//! An archived or retired workspace is another matter: it takes no change at
//! all. Trashing, purging, sharing and asking for access therefore ask
//! [`Requirement::Unfrozen`], which the other requirements include. Revoking,
//! unpinning, denying, aborting an upload and the sweepers ask nothing.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use async_trait::async_trait;
use cognia_tenant_auth::{
    membership::resolve_workspace_access, OrgRole, WorkspaceCapability, WorkspaceRole,
};
use parking_lot::RwLock;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio_postgres::Row;

use crate::admission::{self, Requirement};
use crate::object_layer::{ObjectPurpose, ObjectRecord, ObjectStatus, QUOTA_EXCEEDED};
use crate::rollout::FeatureKey;
use crate::store::{
    insert_authorization_audit, AuthorizationAuditEvent, PgStore, StoreError, Tables,
};
use crate::team_files::{
    ancestor_keys, conflict, conflict_body, is_inside, like_prefix, new_id, path_key, prunable,
    GrantsByResource, ListCursor, PinHolderKind, Precondition, ResolvedAccess, Retention, TeamFileAccessLevel,
    TeamFileAccessRequest, TeamFileActorContext, TeamFileEntry, TeamFileFolder, TeamFileGrant,
    TeamFileListItem, TeamFileListPage, TeamFilePin, TeamFileResourceKind, TeamFileSearchPage,
    TeamFileSettingsRow, TeamFileSharedPage, TeamFileToken, TeamFileVersion,
    TeamFileVersionWithPins, TeamFileView, TeamPath, TokenScope, UploadMethod,
    DEFAULT_RETENTION_VERSIONS, TOKEN_TOUCH_INTERVAL_MS, TRASH_RETENTION_MS,
};
use crate::team_files_acl::{
    self, CreateAccessRequest, CreateFolder, FolderPurged, FolderRestored, PurgeFolder,
    RestoreFolder, ReviewAccessRequest, ReviewedAccessRequest, SearchOrgQuery,
    SearchWorkspaceQuery, TrashFolderById, UpdateFolder, UpsertGrant,
};
use crate::team_files_requests::{
    self, AccessRequestFilter, AccessRequestPage, RequestKey,
};

const CONTRACT: i32 = admission::COLLAB_PROTOCOL_VERSION as i32;
/// A trashed entry's own conflict reason: restore it before changing it.
pub const TRASHED: &str = "trashed";
/// The policy reason for a path that a folder move would make invalid.
pub const PATH_INVALID: &str = "path_invalid";

// ── Inputs and outputs ───────────────────────────────────────────────────────

/// Where an upload came from, kept with its version.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UploadSource {
    pub host_id: Option<String>,
    pub session_id: Option<String>,
    pub run_id: Option<String>,
}

/// Where a reserved upload will be committed, and on what base.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadIntent {
    pub upload_id: String,
    pub org_id: String,
    pub workspace_id: String,
    pub path: TeamPath,
    pub precondition: Precondition,
    pub method: UploadMethod,
    pub token_id: Option<String>,
    pub source: UploadSource,
    pub created_by_user_id: String,
    pub committed_version_id: Option<String>,
    /// Final committed path when a conflict override redirected `commit_upload`
    /// away from the original reservation path.
    pub committed_path: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl UploadIntent {
    /// Whether a retried reservation asks for the same commit.
    pub fn same_request(&self, other: &UploadIntent) -> bool {
        self.workspace_id == other.workspace_id
            && self.path.key == other.path.key
            && self.precondition == other.precondition
            && self.method == other.method
            && self.token_id == other.token_id
    }

    fn precondition_columns(&self) -> (Option<String>, bool, bool) {
        match &self.precondition {
            Precondition::MustNotExist => (None, true, false),
            Precondition::BaseVersion(base) => (Some(base.clone()), false, false),
            Precondition::Force => (None, false, true),
        }
    }
}

/// Request context for writing an authorization audit row inside the same
/// transaction as a state mutation.
#[derive(Debug, Clone)]
pub struct AuditContext {
    pub actor_user_id: String,
    pub request_id: String,
    pub grant_id: Option<String>,
    pub now: i64,
}

pub(crate) fn make_audit_event(
    ctx: &AuditContext,
    org_id: &str,
    workspace_id: &str,
    action: &str,
    source: serde_json::Value,
) -> AuthorizationAuditEvent {
    AuthorizationAuditEvent {
        id: format!("aud_{}", uuid::Uuid::new_v4().simple()),
        org_id: org_id.to_owned(),
        workspace_id: Some(workspace_id.to_owned()),
        actor_user_id: ctx.actor_user_id.clone(),
        target_user_id: None,
        invitation_id: None,
        action: action.to_owned(),
        old_role: None,
        new_role: None,
        reason: "team_files".into(),
        request_id: ctx.request_id.clone(),
        grant_id: ctx.grant_id.clone(),
        source,
        created_at: ctx.now,
    }
}

/// Re-verified authorization & policy parameters checked inside `commit_upload`
/// after object assembly finishes.
#[derive(Debug, Clone)]
pub struct CommitAuth {
    pub actor_user_id: String,
    pub token_id: Option<String>,
    pub deployment_max_file_bytes: i64,
    pub default_quota_bytes: i64,
}

/// Commit a completed upload. `path` and `precondition` replace the
/// reservation's, so a conflict can be resolved without sending the bytes again.
#[derive(Debug, Clone)]
pub struct CommitUpload {
    pub org_id: String,
    pub workspace_id: String,
    pub upload_id: String,
    pub object: ObjectRecord,
    pub path: Option<TeamPath>,
    pub precondition: Option<Precondition>,
    /// The workspace's quota; a commit that finds it passed is refused.
    /// Overridden by fresh transactional settings when `auth` is provided.
    pub quota_bytes: i64,
    pub now: i64,
    /// When set (all HTTP API commits), membership/role, token validity, org
    /// file-sharing policy, and workspace quota are re-checked atomically
    /// inside the commit transaction.
    pub auth: Option<CommitAuth>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Committed {
    pub entry: TeamFileEntry,
    pub version: TeamFileVersion,
}

/// Make an older version current again, as a new version over the same object.
#[derive(Debug, Clone)]
pub struct PromoteVersion {
    pub org_id: String,
    pub workspace_id: String,
    pub entry_id: String,
    pub version_id: String,
    /// The current version the caller read; `None` forces.
    pub base_version_id: Option<String>,
    pub actor_user_id: String,
    pub method: UploadMethod,
    pub token_id: Option<String>,
    pub now: i64,
}

#[derive(Debug, Clone)]
pub struct MoveEntry {
    pub org_id: String,
    pub workspace_id: String,
    pub entry_id: String,
    pub to: TeamPath,
    /// The revision the caller read; `None` forces.
    pub base_revision: Option<i64>,
    pub actor_user_id: String,
    pub now: i64,
}

#[derive(Debug, Clone)]
pub struct RestoreEntry {
    pub org_id: String,
    pub workspace_id: String,
    pub entry_id: String,
    /// Restore here instead of the entry's own path.
    pub to: Option<TeamPath>,
    pub base_revision: Option<i64>,
    pub actor_user_id: String,
    pub now: i64,
}

#[derive(Debug, Clone)]
pub struct MoveFolder {
    pub org_id: String,
    pub workspace_id: String,
    pub from: TeamPath,
    pub to: TeamPath,
    /// When set, refuse with `folder_changed` if any live entry under `from`
    /// was created or modified after `base_seq`.
    pub base_seq: Option<i64>,
    pub actor_user_id: String,
    pub now: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderMoved {
    /// The folder's path after the move, in the case it now has.
    pub path: String,
    pub moved: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderTrashed {
    pub trashed: u64,
    pub entry_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trash_batch_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ListQuery {
    pub org_id: String,
    pub workspace_id: String,
    pub prefix: Option<TeamPath>,
    pub recursive: bool,
    /// When true (non-recursive), return only subfolders.
    pub folders_only: bool,
    pub view: TeamFileView,
    pub user_id: String,
    /// When set, applies restricted-folder & direct-grant ACL filtering.
    pub actor: Option<TeamFileActorContext>,
    pub cursor: Option<ListCursor>,
    /// The `snapshot` of the listing the caller holds. When it still is the
    /// current one, page 1 is an empty `unchanged: true` page.
    pub since: Option<String>,
    pub limit: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionsPage {
    pub versions: Vec<TeamFileVersionWithPins>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashPage {
    pub items: Vec<TeamFileEntry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub folders: Vec<TrashedFolder>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// A folder in the Trash, and what restoring it or deleting it for good takes
/// along: the files and the folders in it that went there with it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashedFolder {
    #[serde(flatten)]
    pub folder: TeamFileFolder,
    pub entry_count: i64,
    pub folder_count: i64,
}

/// What is in the whole Trash, and up to which deletion.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashSummary {
    /// Every trashed entry, the pinned ones too.
    pub files: i64,
    pub folders: i64,
    /// Entries that emptying the Trash keeps.
    pub pinned: i64,
    /// When the newest of these went there. Handed back as `trashed_before`,
    /// it empties what was counted and not what came later.
    pub as_of: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmptiedTrash {
    pub purged: u64,
    pub purged_folders: u64,
    /// Trashed entries a run input still pins; they stay until unpinned.
    pub skipped_pinned: u64,
}

impl EmptiedTrash {
    fn audit_source(self, trashed_before: i64) -> serde_json::Value {
        serde_json::json!({
            "resourceType": "team_files_trash",
            "purged": self.purged,
            "purgedFolders": self.purged_folders,
            "skippedPinned": self.skipped_pinned,
            "trashedBefore": trashed_before,
        })
    }
}

#[derive(Debug, Clone)]
pub struct PutSettings {
    pub org_id: String,
    pub workspace_id: String,
    pub quota_bytes: Option<i64>,
    pub retention: Retention,
    pub base_revision: i64,
    pub actor_user_id: String,
    pub now: i64,
    pub audit: Option<AuditContext>,
}

#[derive(Debug, Clone)]
pub struct NewPin {
    pub org_id: String,
    pub workspace_id: String,
    pub version_id: String,
    pub holder_kind: PinHolderKind,
    pub holder_id: String,
    pub actor_user_id: String,
    pub now: i64,
    /// When the lease lapses. Pinning again renews the maker's own pin to
    /// whichever of the two ends is later; someone else's stays as it is.
    pub expires_at: i64,
}

#[derive(Debug, Clone)]
pub struct NewToken {
    pub id: String,
    pub org_id: String,
    pub workspace_id: String,
    pub issued_by_user_id: String,
    pub name: String,
    pub scope: TokenScope,
    pub token_hash: String,
    pub idempotency_key: Option<String>,
    pub expires_at: i64,
    pub now: i64,
    pub audit: Option<AuditContext>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TeamFileSweep {
    pub purged_entries: u64,
    pub pruned_versions: u64,
    /// Pins whose lease lapsed, removed before anything else so they hold
    /// back neither retention nor old trash.
    pub expired_pins: u64,
}

#[async_trait]
pub trait TeamFileStore: Send + Sync {
    /// Files and folders under a prefix (live entries only).
    async fn list(&self, query: ListQuery) -> Result<TeamFileListPage, StoreError>;
    /// One entry, live or trashed.
    async fn entry(
        &self,
        org_id: &str,
        workspace_id: &str,
        entry_id: &str,
    ) -> Result<TeamFileEntry, StoreError>;
    /// The live entry at a path key.
    async fn entry_at(
        &self,
        org_id: &str,
        workspace_id: &str,
        path_key: &str,
    ) -> Result<TeamFileEntry, StoreError>;
    /// An entry's versions, newest first, with their pins (optional keyset pagination by `entry_revision`, A17).
    async fn versions(
        &self,
        org_id: &str,
        workspace_id: &str,
        entry_id: &str,
        cursor: Option<i64>,
        limit: Option<usize>,
    ) -> Result<VersionsPage, StoreError>;
    async fn version(
        &self,
        org_id: &str,
        workspace_id: &str,
        version_id: &str,
    ) -> Result<TeamFileVersion, StoreError>;
    /// Trashed entries, most recently trashed first.
    async fn trash(
        &self,
        org_id: &str,
        workspace_id: &str,
        actor: &TeamFileActorContext,
        cursor: Option<(i64, String)>,
        limit: usize,
    ) -> Result<TrashPage, StoreError>;
    /// Check rollout admission for `team-files` in this workspace.
    async fn check_admission(
        &self,
        org_id: &str,
        workspace_id: &str,
        new_entry: bool,
    ) -> Result<(), StoreError>;
    /// Whether an upload to `path` on `precondition` would commit today: the
    /// early answer before any byte is sent. The commit decides again.
    async fn check_upload(
        &self,
        org_id: &str,
        workspace_id: &str,
        path: &TeamPath,
        precondition: &Precondition,
    ) -> Result<(), StoreError>;
    /// Record an upload's intent, or return the one already recorded for it.
    async fn record_upload(&self, intent: UploadIntent) -> Result<UploadIntent, StoreError>;
    async fn upload_intent(
        &self,
        org_id: &str,
        upload_id: &str,
    ) -> Result<UploadIntent, StoreError>;
    /// Write the completed object as the path's new version. Committing again
    /// returns the version the first commit wrote.
    async fn commit_upload(&self, commit: CommitUpload) -> Result<Committed, StoreError>;
    async fn promote(&self, input: PromoteVersion) -> Result<Committed, StoreError>;
    async fn move_entry(&self, input: MoveEntry) -> Result<TeamFileEntry, StoreError>;
    /// Move every live path under `from` to `to`, all or nothing.
    async fn move_folder(&self, input: MoveFolder) -> Result<FolderMoved, StoreError>;
    async fn trash_entry(
        &self,
        org_id: &str,
        workspace_id: &str,
        entry_id: &str,
        base_revision: Option<i64>,
        actor_user_id: &str,
        now: i64,
    ) -> Result<TeamFileEntry, StoreError>;
    /// Trash every live path under a folder; refuses with `folder_changed` when
    /// `base_seq` is set and an entry under `folder` changed after `base_seq`.
    async fn trash_folder(
        &self,
        org_id: &str,
        workspace_id: &str,
        folder: &TeamPath,
        base_seq: Option<i64>,
        actor_user_id: &str,
        now: i64,
    ) -> Result<FolderTrashed, StoreError>;
    /// Restore a trashed entry. Another revision than the base is a conflict,
    /// and so is an occupied target, naming the occupant.
    async fn restore(&self, input: RestoreEntry) -> Result<TeamFileEntry, StoreError>;
    /// Delete a trashed entry and every version now. Refused when live (`not_trashed`),
    /// when `base_revision` does not match (`revision_mismatch`), or while any version is pinned (`pinned`, A04).
    async fn purge(
        &self,
        org_id: &str,
        workspace_id: &str,
        entry_id: &str,
        base_revision: Option<i64>,
        audit: Option<AuditContext>,
    ) -> Result<TeamFileEntry, StoreError>;
    /// What the whole Trash holds, whoever put it there.
    async fn trash_summary(&self, org_id: &str, workspace_id: &str, now: i64) -> Result<TrashSummary, StoreError>;
    /// Delete for good what went to the Trash by `trashed_before` and is not
    /// pinned. A folder goes with it once nothing is left in it, whether what
    /// is left is pinned or came later.
    async fn empty_trash(
        &self,
        org_id: &str,
        workspace_id: &str,
        trashed_before: i64,
        audit: Option<AuditContext>,
    ) -> Result<EmptiedTrash, StoreError>;
    async fn settings(
        &self,
        org_id: &str,
        workspace_id: &str,
    ) -> Result<TeamFileSettingsRow, StoreError>;
    async fn put_settings(&self, input: PutSettings) -> Result<TeamFileSettingsRow, StoreError>;
    /// Pin a version for a holder, or renew the lease of the caller's own pin.
    async fn pin(&self, input: NewPin) -> Result<TeamFilePin, StoreError>;
    /// Remove a pin. `only_created_by` refuses (as forbidden) a pin someone
    /// else made.
    async fn unpin(
        &self,
        org_id: &str,
        workspace_id: &str,
        version_id: &str,
        holder_kind: PinHolderKind,
        holder_id: &str,
        only_created_by: Option<&str>,
    ) -> Result<(), StoreError>;
    async fn issue_token(&self, input: NewToken) -> Result<TeamFileToken, StoreError>;
    /// A workspace's tokens, newest first; only `issued_by`'s when given.
    async fn tokens(
        &self,
        org_id: &str,
        workspace_id: &str,
        issued_by: Option<&str>,
    ) -> Result<Vec<TeamFileToken>, StoreError>;
    /// Revoke a token. `only_issued_by` hides (as not found) another's token.
    async fn revoke_token(
        &self,
        org_id: &str,
        workspace_id: &str,
        token_id: &str,
        actor_user_id: &str,
        only_issued_by: Option<&str>,
        now: i64,
        audit: Option<AuditContext>,
    ) -> Result<TeamFileToken, StoreError>;
    async fn token_by_hash(
        &self,
        org_id: &str,
        token_hash: &str,
    ) -> Result<Option<TeamFileToken>, StoreError>;
    /// Note a token's use, at most every [`TOKEN_TOUCH_INTERVAL_MS`].
    async fn touch_token(&self, org_id: &str, token_id: &str, now: i64) -> Result<(), StoreError>;
    /// One pass over every organization: drop pins whose lease lapsed, then
    /// purge entries trashed longer than [`TRASH_RETENTION_MS`] and versions
    /// past their workspace's retention, never a pinned version nor an
    /// entry's current one.
    async fn sweep(&self, now: i64, limit: i64) -> Result<TeamFileSweep, StoreError>;

    // ── Persistent Folders, ACL Grants, Access Requests, Search & Shared-with-me ──

    async fn create_folder(&self, input: CreateFolder) -> Result<TeamFileFolder, StoreError>;
    async fn folder(
        &self,
        org_id: &str,
        workspace_id: &str,
        folder_id: &str,
    ) -> Result<Option<TeamFileFolder>, StoreError>;
    async fn update_folder(&self, input: UpdateFolder) -> Result<TeamFileFolder, StoreError>;
    async fn trash_folder_by_id(
        &self,
        input: TrashFolderById,
    ) -> Result<FolderTrashed, StoreError>;
    async fn restore_folder(&self, input: RestoreFolder) -> Result<FolderRestored, StoreError>;
    async fn purge_folder(&self, input: PurgeFolder) -> Result<FolderPurged, StoreError>;

    /// `actor`'s access to an entry, live or in the Trash; `None` when there is
    /// no such entry.
    async fn entry_access(
        &self,
        org_id: &str,
        workspace_id: &str,
        entry_id: &str,
        actor: &TeamFileActorContext,
    ) -> Result<Option<ResolvedAccess>, StoreError>;
    /// The same for a folder.
    async fn folder_access(
        &self,
        org_id: &str,
        workspace_id: &str,
        folder_id: &str,
        actor: &TeamFileActorContext,
    ) -> Result<Option<ResolvedAccess>, StoreError>;
    /// The same for a path, whether or not anything is there.
    async fn path_access(
        &self,
        org_id: &str,
        workspace_id: &str,
        path_key: &str,
        include_self_as_folder: bool,
        actor: &TeamFileActorContext,
    ) -> Result<ResolvedAccess, StoreError>;

    async fn list_grants(
        &self,
        org_id: &str,
        workspace_id: &str,
        resource: Option<(TeamFileResourceKind, &str)>,
        now: i64,
    ) -> Result<Vec<TeamFileGrant>, StoreError>;
    async fn upsert_grant(&self, input: UpsertGrant) -> Result<TeamFileGrant, StoreError>;
    async fn revoke_grant(
        &self,
        org_id: &str,
        workspace_id: &str,
        grant_id: &str,
        actor_user_id: &str,
        now: i64,
        audit: Option<AuditContext>,
    ) -> Result<TeamFileGrant, StoreError>;

    /// Every request `filter` matches, for one workspace's own listing.
    async fn access_requests(
        &self,
        org_id: &str,
        filter: &AccessRequestFilter,
    ) -> Result<Vec<TeamFileAccessRequest>, StoreError>;
    /// The page of them after `after`, across workspaces.
    async fn access_request_page(
        &self,
        org_id: &str,
        filter: &AccessRequestFilter,
        after: Option<&RequestKey>,
    ) -> Result<AccessRequestPage, StoreError>;
    async fn create_access_request(
        &self,
        input: CreateAccessRequest,
    ) -> Result<TeamFileAccessRequest, StoreError>;
    async fn review_access_request(
        &self,
        input: ReviewAccessRequest,
    ) -> Result<ReviewedAccessRequest, StoreError>;

    async fn search_workspace(
        &self,
        query: SearchWorkspaceQuery,
    ) -> Result<TeamFileSearchPage, StoreError>;
    async fn search_org(&self, query: SearchOrgQuery) -> Result<TeamFileSearchPage, StoreError>;
    async fn shared_with_me(
        &self,
        org_id: &str,
        user_id: &str,
        now: i64,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<TeamFileSharedPage, StoreError>;
}

fn conflict_error(reason: &str, current: Option<&TeamFileEntry>) -> StoreError {
    StoreError::Conflict(conflict_body(reason, current))
}

fn check_precondition(
    precondition: &Precondition,
    live: Option<&TeamFileEntry>,
) -> Result<(), StoreError> {
    match (precondition, live) {
        (Precondition::MustNotExist, Some(entry)) => {
            Err(conflict_error(conflict::EXISTS, Some(entry)))
        }
        (Precondition::BaseVersion(_), None) => Err(conflict_error(conflict::MISSING, None)),
        (Precondition::BaseVersion(base), Some(entry)) if entry.current_version.id != *base => {
            Err(conflict_error(conflict::VERSION_MISMATCH, Some(entry)))
        }
        _ => Ok(()),
    }
}

fn check_revision(entry: &TeamFileEntry, base_revision: Option<i64>) -> Result<(), StoreError> {
    match base_revision {
        Some(base) if base != entry.revision => {
            Err(conflict_error(conflict::REVISION_MISMATCH, Some(entry)))
        }
        _ => Ok(()),
    }
}

fn settings_conflict(current: &TeamFileSettingsRow) -> StoreError {
    StoreError::Conflict(serde_json::json!({
        "reason": conflict::REVISION_MISMATCH,
        "current": {
            "quotaBytes": current.quota_bytes,
            "retentionMode": current.retention.mode(),
            "retentionValue": current.retention.value(),
            "revision": current.revision,
        },
    }))
}

// Both input streams are ordered by (trashed_at, id) descending and fetched
// with one extra row. A single cursor covers the merged page.
fn cut_trash(
    mut items: Vec<TeamFileEntry>,
    mut folders: Vec<TeamFileFolder>,
    limit: usize,
) -> (Vec<TeamFileEntry>, Vec<TeamFileFolder>, Option<String>) {
    let mut keys: Vec<_> = items
        .iter()
        .map(|e| (e.trashed_at.unwrap(), e.id.as_str()))
        .chain(
            folders
                .iter()
                .map(|f| (f.trashed_at.unwrap(), f.id.as_str())),
        )
        .collect();
    let next_cursor = if keys.len() > limit {
        keys.sort_unstable_by(|a, b| b.cmp(a));
        let (at, id) = keys[limit - 1];
        let count = items.partition_point(|e| (e.trashed_at.unwrap(), e.id.as_str()) >= (at, id));
        let cursor = format!("{at}:{id}");
        items.truncate(count);
        folders.truncate(limit - count);
        Some(cursor)
    } else {
        None
    };
    // Cut first: what is left out still moves the cursor, so the rows behind it
    // stay reachable.
    let readable = |access: Option<TeamFileAccessLevel>| access.is_none_or(TeamFileAccessLevel::can_read);
    items.retain(|entry| readable(entry.access));
    folders.retain(|folder| readable(folder.access));
    (items, folders, next_cursor)
}

fn page<T>(
    mut items: Vec<T>,
    limit: usize,
    cursor_of: impl Fn(&T) -> String,
) -> (Vec<T>, Option<String>) {
    if items.len() > limit {
        items.truncate(limit);
        let next = items.last().map(&cursor_of);
        (items, next)
    } else {
        (items, None)
    }
}

/// The id of a folder or a file, and its path.
pub(crate) type Placed = (String, TeamPath);

/// Paths at or under `from` moved to `to`, or why not.
pub(crate) fn rebase_all(
    moved: &[Placed],
    from: &TeamPath,
    to: &TeamPath,
) -> Result<Vec<Placed>, StoreError> {
    moved
        .iter()
        .map(|(id, path)| {
            path.rebased(from, to)
                .map(|new| (id.clone(), new))
                .map_err(|_| StoreError::Policy(PATH_INVALID.into()))
        })
        .collect()
}

/// A folder move worked out before anything is written.
struct FolderMove {
    entries: Vec<Placed>,
    /// Folders that keep their rows, each before the ones inside it.
    folders: Vec<Placed>,
    /// Folders that arrive where one already is, and the id of that one.
    merged: HashMap<String, String>,
}

/// What a folder move comes to when `entries` and `folders` arrive at these
/// paths and `staying_*` is what is live there already. A folder becomes the
/// one it meets and takes its spelling; anything else in the way refuses the
/// move, naming the file if it is one. Time grows with the number of paths.
fn plan_folder_move(
    mut entries: Vec<Placed>,
    mut folders: Vec<Placed>,
    staying_entries: &[Placed],
    staying_folders: &[Placed],
) -> Result<FolderMove, (&'static str, Option<String>)> {
    let ids = |rows: &[Placed]| -> HashMap<String, String> {
        rows.iter().map(|(id, path)| (path.key.clone(), id.clone())).collect()
    };
    let (files, there) = (ids(staying_entries), ids(staying_folders));
    let mut spelled: HashMap<String, String> =
        staying_folders.iter().map(|(_, path)| (path.key.clone(), path.path.clone())).collect();
    let spell = |path: &TeamPath, spelled: &HashMap<String, String>| {
        let parent = path.key.rsplit_once('/').and_then(|(parent, _)| spelled.get(parent));
        match parent.map(|parent| format!("{parent}/{}", path.name())) {
            Some(path) => TeamPath { key: path_key(&path), path },
            None => path.clone(),
        }
    };
    let mut plan = FolderMove { entries: Vec::new(), folders: Vec::new(), merged: HashMap::new() };
    folders.sort_by_key(|(_, path)| path.depth());
    for (id, path) in folders {
        if let Some(file) = files.get(&path.key) {
            return Err((conflict::FOLDER_CLASH, Some(file.clone())));
        }
        if let Some(met) = there.get(&path.key) {
            plan.merged.insert(id, met.clone());
            continue;
        }
        let path = spell(&path, &spelled);
        spelled.insert(path.key.clone(), path.path.clone());
        plan.folders.push((id, path));
    }
    for (_, path) in &mut entries {
        if let Some(file) = files.get(&path.key) {
            return Err((conflict::PATH_OCCUPIED, Some(file.clone())));
        }
        if there.contains_key(&path.key) {
            let inside = staying_entries.iter().find(|(_, other)| is_inside(&other.key, &path.key));
            return Err((conflict::FOLDER_CLASH, inside.map(|(id, _)| id.clone())));
        }
        *path = spell(path, &spelled);
    }
    plan.entries = entries;
    Ok(plan)
}

/// How many folders of a move's target `to` are spelled as the folders already
/// there: all of them, unless the move only respells its own name.
fn levels_to_respell(from: &TeamPath, to: &TeamPath) -> usize {
    to.depth() - usize::from(from.key == to.key)
}

// ── In-memory ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub(crate) struct EntryRow {
    pub(crate) id: String,
    pub(crate) org_id: String,
    pub(crate) workspace_id: String,
    pub(crate) folder_id: Option<String>,
    pub(crate) path: String,
    pub(crate) path_key: String,
    pub(crate) current_version_id: String,
    pub(crate) revision: i64,
    pub(crate) change_seq: i64,
    pub(crate) trashed_at: Option<i64>,
    pub(crate) trashed_by_user_id: Option<String>,
    pub(crate) trash_batch_id: Option<String>,
    pub(crate) created_by_user_id: Option<String>,
    pub(crate) updated_by_user_id: Option<String>,
    pub(crate) created_at: i64,
    pub(crate) updated_at: i64,
}

impl EntryRow {
    pub(crate) fn place(&self) -> TeamPath {
        TeamPath { path: self.path.clone(), key: self.path_key.clone() }
    }
}

#[derive(Debug, Clone)]
struct PinRow {
    org_id: String,
    workspace_id: String,
    pin: TeamFilePin,
}

/// What migrations 0022–0025's tables hold, for the in-memory store. Every
/// caller holds the shared tables' write lock, which is its transaction.
#[derive(Default)]
pub(crate) struct MemoryTeamFiles {
    pub(crate) entries: HashMap<String, EntryRow>,
    pub(crate) folders: HashMap<String, TeamFileFolder>,
    pub(crate) grants: HashMap<String, TeamFileGrant>,
    pub(crate) access_requests: HashMap<String, TeamFileAccessRequest>,
    versions: HashMap<String, TeamFileVersion>,
    /// `(version, holder kind, holder) -> pin`
    pins: BTreeMap<(String, &'static str, String), PinRow>,
    uploads: HashMap<String, UploadIntent>,
    settings: HashMap<(String, String), TeamFileSettingsRow>,
    tokens: HashMap<String, TeamFileToken>,
    /// `(org_id, workspace_id, issued_by_user_id, idempotency_key) -> token_id`.
    token_idempotency: HashMap<(String, String, String, String), String>,
    /// `(org_id, workspace_id) -> monotonic change sequence`.
    change_seq: HashMap<(String, String), i64>,
}

impl MemoryTeamFiles {
    pub(crate) fn current_seq(&self, org_id: &str, workspace_id: &str) -> i64 {
        self.change_seq
            .get(&(org_id.to_owned(), workspace_id.to_owned()))
            .copied()
            .unwrap_or(0)
    }

    pub(crate) fn bump_seq(&mut self, org_id: &str, workspace_id: &str) -> i64 {
        let entry = self
            .change_seq
            .entry((org_id.to_owned(), workspace_id.to_owned()))
            .or_insert(0);
        *entry += 1;
        *entry
    }

    /// Remove a folder row for good.
    pub(crate) fn remove_folder(&mut self, id: &str) {
        self.folders.remove(id);
        team_files_requests::forget_resource(self, TeamFileResourceKind::Folder, id);
    }

    /// The folder `id`, live or in the Trash, unless it was deleted for good.
    pub(crate) fn folder_in(&self, org_id: &str, workspace_id: &str, id: &str) -> Option<&TeamFileFolder> {
        self.folders
            .get(id)
            .filter(|f| f.org_id == org_id && f.workspace_id == workspace_id && f.purged_at.is_none())
    }

    pub(crate) fn live_folder_at(
        &self,
        org_id: &str,
        workspace_id: &str,
        key: &str,
    ) -> Option<&TeamFileFolder> {
        self.folders.values().find(|f| {
            f.org_id == org_id
                && f.workspace_id == workspace_id
                && f.trashed_at.is_none()
                && f.path_key == key
        })
    }

    pub(crate) fn assemble(&self, row: &EntryRow) -> Result<TeamFileEntry, StoreError> {
        let version = self
            .versions
            .get(&row.current_version_id)
            .cloned()
            .ok_or_else(|| {
                StoreError::Corrupt(format!("team file {} has no current version", row.id))
            })?;
        Ok(TeamFileEntry {
            id: row.id.clone(),
            org_id: row.org_id.clone(),
            workspace_id: row.workspace_id.clone(),
            folder_id: row.folder_id.clone(),
            name: row.path.rsplit('/').next().unwrap_or(&row.path).to_owned(),
            path: row.path.clone(),
            path_key: row.path_key.clone(),
            revision: row.revision,
            trashed_at: row.trashed_at,
            trashed_by_user_id: row.trashed_by_user_id.clone(),
            created_by_user_id: row.created_by_user_id.clone(),
            updated_by_user_id: row.updated_by_user_id.clone(),
            created_at: row.created_at,
            updated_at: row.updated_at,
            current_version: version,
            access: None,
        })
    }

    pub(crate) fn live<'a, 'b>(
        &'a self,
        org_id: &'b str,
        workspace_id: &'b str,
    ) -> impl Iterator<Item = &'a EntryRow> + 'b
    where
        'a: 'b,
    {
        self.entries.values().filter(move |row| {
            row.org_id == org_id && row.workspace_id == workspace_id && row.trashed_at.is_none()
        })
    }

    fn live_at(&self, org_id: &str, workspace_id: &str, key: &str) -> Option<&EntryRow> {
        self.live(org_id, workspace_id)
            .find(|row| row.path_key == key)
    }

    fn row_in(&self, org_id: &str, workspace_id: &str, entry_id: &str) -> Option<&EntryRow> {
        self.entries
            .get(entry_id)
            .filter(|row| row.org_id == org_id && row.workspace_id == workspace_id)
    }

    /// Refuse a file at `key` where there is a folder, or below another file.
    /// `moving` is a file that leaves its own place for this one.
    fn check_file_place(
        &self,
        org_id: &str,
        workspace_id: &str,
        key: &str,
        moving: Option<&str>,
    ) -> Result<(), StoreError> {
        if self.live_folder_at(org_id, workspace_id, key).is_some() {
            return Err(conflict_error(conflict::FOLDER_CLASH, None));
        }
        let ancestors = ancestor_keys(key);
        let occupant = self
            .live(org_id, workspace_id)
            .filter(|row| Some(row.id.as_str()) != moving)
            .find(|row| ancestors.contains(&row.path_key) || is_inside(&row.path_key, key));
        match occupant {
            Some(row) => Err(conflict_error(conflict::FOLDER_CLASH, Some(&self.assemble(row)?))),
            None => Ok(()),
        }
    }

    /// `path` with its first `levels` folders spelled as the deepest one that
    /// exists already spells them.
    pub(crate) fn canonical(
        &self,
        org_id: &str,
        workspace_id: &str,
        path: &TeamPath,
        levels: usize,
    ) -> TeamPath {
        let segments: Vec<&str> = path.key.split('/').collect();
        for depth in (1..=levels.min(segments.len())).rev() {
            if let Some(folder) = self.live_folder_at(org_id, workspace_id, &segments[..depth].join("/")) {
                return path.with_folder_case(&folder.path, depth);
            }
        }
        path.clone()
    }

    pub(crate) fn entry_pinned(&self, entry_id: &str) -> bool {
        self.pins.values().any(|pin| {
            self.versions
                .get(&pin.pin.version_id)
                .is_some_and(|version| version.entry_id == entry_id)
        })
    }

    fn version_pinned(&self, version_id: &str) -> bool {
        self.pins
            .values()
            .any(|pin| pin.pin.version_id == version_id)
    }
}

/// Refuse a change in a workspace that takes none. Removing things and giving
/// access ask only this; adding and changing ask the rollout as well.
pub(crate) fn unfrozen(tables: &Tables, org_id: &str, workspace_id: &str) -> Result<(), StoreError> {
    admission::memory(tables, FeatureKey::TeamFiles, org_id, workspace_id, CONTRACT, Requirement::Unfrozen)
}

/// Delete one version; the last version naming an object takes the object.
fn delete_version(tables: &mut Tables, version_id: &str, now: i64) {
    let Some(version) = tables.team_files.versions.remove(version_id) else {
        return;
    };
    if !tables
        .team_files
        .versions
        .values()
        .any(|other| other.object_id == version.object_id)
    {
        crate::object_layer::memory::delete_object(tables, &version.object_id, now);
    }
}

/// What the cascade from a purged workspace does to its team files.
pub(crate) fn purge_workspace(tables: &mut Tables, org_id: &str, workspace_id: &str, now: i64) {
    let in_workspace = |org: &str, workspace: &str| org == org_id && workspace == workspace_id;
    let entries: Vec<String> = tables
        .team_files
        .entries
        .values()
        .filter(|entry| in_workspace(&entry.org_id, &entry.workspace_id))
        .map(|entry| entry.id.clone())
        .collect();
    for entry in entries {
        purge_entry(tables, &entry, now);
    }
    let files = &mut tables.team_files;
    files.folders.retain(|_, folder| !in_workspace(&folder.org_id, &folder.workspace_id));
    files.grants.retain(|_, grant| !in_workspace(&grant.org_id, &grant.workspace_id));
    files.access_requests.retain(|_, request| !in_workspace(&request.org_id, &request.workspace_id));
    files.pins.retain(|_, pin| !in_workspace(&pin.org_id, &pin.workspace_id));
    files.uploads.retain(|_, upload| !in_workspace(&upload.org_id, &upload.workspace_id));
    files.settings.retain(|(org, workspace), _| !in_workspace(org, workspace));
    files.tokens.retain(|_, token| !in_workspace(&token.org_id, &token.workspace_id));
    files.token_idempotency.retain(|(org, workspace, _, _), _| !in_workspace(org, workspace));
    files.change_seq.retain(|(org, workspace), _| !in_workspace(org, workspace));
}

pub(crate) fn purge_entry(tables: &mut Tables, entry_id: &str, now: i64) {
    tables.team_files.entries.remove(entry_id);
    team_files_requests::forget_resource(&mut tables.team_files, TeamFileResourceKind::Entry, entry_id);
    let doomed: Vec<String> = tables
        .team_files
        .versions
        .values()
        .filter(|version| version.entry_id == entry_id)
        .map(|version| version.id.clone())
        .collect();
    for id in doomed {
        delete_version(tables, &id, now);
    }
}

#[derive(Default, Clone)]
pub struct InMemoryTeamFileStore {
    tables: Arc<RwLock<Tables>>,
}

impl InMemoryTeamFileStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub(crate) fn from_tables(tables: Arc<RwLock<Tables>>) -> Self {
        Self { tables }
    }

    pub fn from_store(store: &crate::store::InMemoryStore) -> Self {
        Self {
            tables: store.tables.clone(),
        }
    }
}

/// Names the workspace's files as of `seq` together with what the reader may
/// see of them. A grant that runs out and a role that changes write nothing to
/// the files, so the sequence alone would call the old listing current.
fn snapshot_of(seq: i64, actor: Option<&TeamFileActorContext>, grants: &[&TeamFileGrant]) -> String {
    let mut held: Vec<&str> = grants.iter().map(|grant| grant.id.as_str()).collect();
    held.sort_unstable();
    let standing = actor.map(|actor| (actor.workspace_capability, actor.token_scope, held));
    let digest = hex::encode(Sha256::digest(format!("{standing:?}")));
    format!("{seq}.{}", &digest[..16])
}

/// The page that answers a caller who holds this very listing already.
fn unchanged_page(
    query: &ListQuery,
    snapshot_seq: i64,
    snapshot: &str,
    access: Option<TeamFileAccessLevel>,
) -> Option<TeamFileListPage> {
    (query.cursor.is_none() && query.since.as_deref() == Some(snapshot)).then(|| TeamFileListPage {
        items: Vec::new(),
        next_cursor: None,
        snapshot_seq,
        snapshot: snapshot.to_owned(),
        changed_before_cursor: Vec::new(),
        unchanged: true,
        access,
        folder: None,
    })
}

fn list_page(files: &MemoryTeamFiles, query: &ListQuery) -> Result<TeamFileListPage, StoreError> {
    let access = query.actor.as_ref().map(|actor| {
        team_files_acl::effective_access_for_path_memory(
            files,
            &query.org_id,
            &query.workspace_id,
            query.prefix.as_ref().map_or("", |prefix| &prefix.key),
            None,
            true,
            actor,
        )
    });
    if access.is_some_and(|access| !access.can_read()) {
        return Err(StoreError::Forbidden);
    }
    let snapshot_seq = files.current_seq(&query.org_id, &query.workspace_id);
    let grants = query.actor.as_ref().map_or_else(Vec::new, |actor| {
        team_files_acl::active_grants_memory(files, &query.org_id, &query.workspace_id, &actor.user_id, actor.now)
    });
    let snapshot = snapshot_of(snapshot_seq, query.actor.as_ref(), &grants);
    if let Some(page) = unchanged_page(query, snapshot_seq, &snapshot, access) {
        return Ok(page);
    }
    let depth = query.prefix.as_ref().map_or(0, TeamPath::depth);
    let listed = query
        .prefix
        .as_ref()
        .and_then(|prefix| files.live_folder_at(&query.org_id, &query.workspace_id, &prefix.key));
    let mut items: BTreeMap<String, (TeamFileListItem, i64)> = BTreeMap::new();

    // Include persistent folders (even empty ones) when browsing non-recursively
    // under the All view.
    if !query.recursive && query.view == TeamFileView::All {
        for folder in files.folders.values() {
            if folder.org_id != query.org_id
                || folder.workspace_id != query.workspace_id
                || folder.trashed_at.is_some()
            {
                continue;
            }
            let is_direct_child = match &query.prefix {
                Some(prefix) => {
                    listed.map(|f| f.id.as_str()) == folder.parent_folder_id.as_deref()
                        && is_inside(&folder.path_key, &prefix.key)
                        && folder.path_key.split('/').count() == depth + 1
                }
                None => folder.parent_folder_id.is_none() && !folder.path_key.contains('/'),
            };
            if !is_direct_child {
                continue;
            }
            let access = query
                .actor
                .as_ref()
                .map(|actor| team_files_acl::folder_access_memory(files, folder, actor).level);
            let can_access = access.map(TeamFileAccessLevel::can_read);
            // Non-workspace outsiders do not see ungranted restricted sibling stubs.
            if can_access == Some(false)
                && query
                    .actor
                    .as_ref()
                    .is_some_and(|a| a.workspace_capability.is_none())
            {
                continue;
            }
            items.insert(
                folder.path_key.clone(),
                (
                    TeamFileListItem::Folder {
                        name: folder.name.clone(),
                        path: folder.path.clone(),
                        id: Some(folder.id.clone()),
                        parent_folder_id: folder.parent_folder_id.clone(),
                        revision: Some(folder.revision),
                        restricted: folder.restricted,
                        can_access,
                        access,
                    },
                    snapshot_seq,
                ),
            );
        }
    }

    for row in files.live(&query.org_id, &query.workspace_id) {
        if let Some(prefix) = &query.prefix {
            if !is_inside(&row.path_key, &prefix.key) {
                continue;
            }
        }
        let mut entry = files.assemble(row)?;
        if !query.view.matches(&entry.current_version, &query.user_id) {
            continue;
        }
        let segments: Vec<&str> = row.path.split('/').collect();
        if query.recursive || segments.len() == depth + 1 {
            if query.folders_only && !query.recursive {
                continue;
            }
            if let Some(actor) = &query.actor {
                let access = team_files_acl::entry_access_memory(files, row, actor).level;
                if !access.can_read() {
                    continue;
                }
                entry.access = Some(access);
            }
            items.insert(
                row.path_key.clone(),
                (TeamFileListItem::File(Box::new(entry)), row.change_seq),
            );
        } else {
            let keys: Vec<&str> = row.path_key.split('/').collect();
            let folder_key = keys[..=depth].join("/");
            let folder_meta = files.live_folder_at(&query.org_id, &query.workspace_id, &folder_key);
            let access = query.actor.as_ref().map(|actor| {
                team_files_acl::effective_access_for_path_memory(
                    files,
                    &query.org_id,
                    &query.workspace_id,
                    &folder_key,
                    None,
                    true,
                    actor,
                )
            });
            let can_access = access.map(TeamFileAccessLevel::can_read);
            if can_access == Some(false)
                && query
                    .actor
                    .as_ref()
                    .is_some_and(|a| a.workspace_capability.is_none())
            {
                continue;
            }
            items
                .entry(folder_key)
                .and_modify(|(_, seq)| *seq = (*seq).max(row.change_seq))
                .or_insert_with(|| {
                    (
                        TeamFileListItem::Folder {
                            name: folder_meta
                                .map(|f| f.name.clone())
                                .unwrap_or_else(|| segments[depth].to_owned()),
                            path: folder_meta
                                .map(|f| f.path.clone())
                                .unwrap_or_else(|| segments[..=depth].join("/")),
                            id: folder_meta.map(|f| f.id.clone()),
                            parent_folder_id: folder_meta.and_then(|f| f.parent_folder_id.clone()),
                            revision: folder_meta.map(|f| f.revision),
                            restricted: folder_meta.is_some_and(|f| f.restricted),
                            can_access,
                            access,
                        },
                        row.change_seq,
                    )
                });
        }
    }
    let mut changed_before_cursor = Vec::new();
    if let Some(cursor) = &query.cursor {
        if snapshot_seq > cursor.snapshot_seq {
            for (key, (item, seq)) in &items {
                if key.as_str() <= cursor.key.as_str() && *seq > cursor.snapshot_seq {
                    changed_before_cursor.push(item.clone());
                }
            }
        }
    }
    let cursor_seq = query
        .cursor
        .as_ref()
        .map_or(snapshot_seq, |cursor| cursor.snapshot_seq);
    let after: Vec<TeamFileListItem> = items
        .into_iter()
        .filter(|(key, _)| {
            query
                .cursor
                .as_ref()
                .is_none_or(|cursor| key.as_str() > cursor.key.as_str())
        })
        .map(|(_, (item, _))| item)
        .take(query.limit + 1)
        .collect();
    let (items, next_cursor) = page(after, query.limit, |item| {
        ListCursor {
            snapshot_seq: cursor_seq,
            key: item.sort_key(),
        }
        .encode()
    });
    Ok(TeamFileListPage {
        items,
        next_cursor,
        snapshot_seq,
        snapshot,
        changed_before_cursor,
        unchanged: false,
        access,
        folder: listed.map(|folder| TeamFileFolder { access, ..folder.clone() }),
    })
}

fn verify_commit_auth_memory(
    tables: &Tables,
    org_id: &str,
    workspace_id: &str,
    auth: &CommitAuth,
    target_key: &str,
    live_entry_id: Option<&str>,
    now: i64,
) -> Result<i64, StoreError> {
    let org_role = tables.active_org_role(org_id, &auth.actor_user_id);
    let ws_role = tables.active_workspace_role(org_id, workspace_id, &auth.actor_user_id, now);
    let access = resolve_workspace_access(org_role, ws_role);
    if access.is_none() && org_role.is_none() {
        return Err(StoreError::NotFound);
    }
    let token_scope = if let Some(token_id) = &auth.token_id {
        let token = tables
            .team_files
            .tokens
            .get(token_id)
            .filter(|t| t.org_id == org_id && t.workspace_id == workspace_id)
            .filter(|t| t.usable(now))
            .ok_or_else(|| StoreError::Policy("unauthorized".into()))?;
        let access_ref = access.as_ref().ok_or(StoreError::NotFound)?;
        let cap = token
            .scope
            .effective(Some(access_ref))
            .ok_or(StoreError::NotFound)?;
        if !cap.permits(WorkspaceCapability::Write) {
            return Err(StoreError::Forbidden);
        }
        Some(token.scope)
    } else {
        None
    };
    let actor = TeamFileActorContext {
        user_id: auth.actor_user_id.clone(),
        workspace_capability: access.as_ref().map(|a| a.capability),
        token_scope,
        now,
    };
    let effective = team_files_acl::effective_access_for_path_memory(
        &tables.team_files,
        org_id,
        workspace_id,
        target_key,
        live_entry_id,
        false,
        &actor,
    );
    if !effective.can_write() {
        return Err(StoreError::Forbidden);
    }
    let quota = tables
        .team_files
        .settings
        .get(&(org_id.to_owned(), workspace_id.to_owned()))
        .and_then(|s| s.quota_bytes)
        .unwrap_or(auth.default_quota_bytes);
    Ok(quota)
}

#[async_trait]
impl TeamFileStore for InMemoryTeamFileStore {
    async fn list(&self, query: ListQuery) -> Result<TeamFileListPage, StoreError> {
        list_page(&self.tables.read().team_files, &query)
    }

    async fn entry(
        &self,
        org_id: &str,
        workspace_id: &str,
        entry_id: &str,
    ) -> Result<TeamFileEntry, StoreError> {
        let tables = self.tables.read();
        let files = &tables.team_files;
        let row = files
            .row_in(org_id, workspace_id, entry_id)
            .ok_or(StoreError::NotFound)?;
        files.assemble(row)
    }

    async fn entry_at(
        &self,
        org_id: &str,
        workspace_id: &str,
        path_key: &str,
    ) -> Result<TeamFileEntry, StoreError> {
        let tables = self.tables.read();
        let files = &tables.team_files;
        let row = files
            .live_at(org_id, workspace_id, path_key)
            .ok_or(StoreError::NotFound)?;
        files.assemble(row)
    }

    async fn versions(
        &self,
        org_id: &str,
        workspace_id: &str,
        entry_id: &str,
        cursor: Option<i64>,
        limit: Option<usize>,
    ) -> Result<VersionsPage, StoreError> {
        let tables = self.tables.read();
        let files = &tables.team_files;
        let row = files
            .row_in(org_id, workspace_id, entry_id)
            .ok_or(StoreError::NotFound)?;
        let mut versions: Vec<&TeamFileVersion> = files
            .versions
            .values()
            .filter(|v| v.entry_id == entry_id)
            .filter(|v| cursor.is_none_or(|before| v.entry_revision < before))
            .collect();
        versions.sort_by_key(|version| std::cmp::Reverse(version.entry_revision));
        let (versions, next_cursor) = match limit {
            Some(limit) => {
                let mut sliced: Vec<&TeamFileVersion> = versions.into_iter().take(limit + 1).collect();
                if sliced.len() > limit {
                    sliced.truncate(limit);
                    let next = sliced.last().map(|v| v.entry_revision.to_string());
                    (sliced, next)
                } else {
                    (sliced, None)
                }
            }
            None => (versions, None),
        };
        let mut pins_by_version: HashMap<&str, Vec<TeamFilePin>> = HashMap::new();
        for pin in files.pins.values() {
            if pin.org_id == org_id && pin.workspace_id == workspace_id {
                pins_by_version
                    .entry(pin.pin.version_id.as_str())
                    .or_default()
                    .push(pin.pin.clone());
            }
        }
        let versions = versions
            .into_iter()
            .map(|version| {
                let mut pins = pins_by_version
                    .remove(version.id.as_str())
                    .unwrap_or_default();
                pins.sort_by(|a, b| a.created_at.cmp(&b.created_at).then(a.holder_id.cmp(&b.holder_id)));
                TeamFileVersionWithPins {
                    current: version.id == row.current_version_id,
                    pins,
                    version: version.clone(),
                }
            })
            .collect();
        Ok(VersionsPage {
            versions,
            next_cursor,
        })
    }

    async fn version(
        &self,
        org_id: &str,
        workspace_id: &str,
        version_id: &str,
    ) -> Result<TeamFileVersion, StoreError> {
        self.tables
            .read()
            .team_files
            .versions
            .get(version_id)
            .filter(|version| version.org_id == org_id && version.workspace_id == workspace_id)
            .cloned()
            .ok_or(StoreError::NotFound)
    }

    async fn trash(
        &self,
        org_id: &str,
        workspace_id: &str,
        actor: &TeamFileActorContext,
        cursor: Option<(i64, String)>,
        limit: usize,
    ) -> Result<TrashPage, StoreError> {
        let tables = self.tables.read();
        let files = &tables.team_files;
        let mut rows: Vec<&EntryRow> = files
            .entries
            .values()
            .filter(|row| {
                row.org_id == org_id && row.workspace_id == workspace_id && row.trashed_at.is_some()
            })
            .filter(|row| {
                cursor.as_ref().is_none_or(|(at, id)| {
                    let key = (row.trashed_at.unwrap_or_default(), row.id.as_str());
                    key < (*at, id.as_str())
                })
            })
            .collect();
        rows.sort_by(|a, b| b.trashed_at.cmp(&a.trashed_at).then(b.id.cmp(&a.id)));
        let items = rows
            .into_iter()
            .take(limit + 1)
            .map(|row| {
                let mut entry = files.assemble(row)?;
                entry.access = Some(team_files_acl::entry_access_memory(files, row, actor).level);
                Ok(entry)
            })
            .collect::<Result<Vec<_>, StoreError>>()?;
        let mut folders: Vec<TeamFileFolder> = files
            .folders
            .values()
            .filter(|f| {
                f.org_id == org_id
                    && f.workspace_id == workspace_id
                    && f.purged_at.is_none()
                    && f.trashed_at.is_some_and(|at| {
                        cursor
                            .as_ref()
                            .is_none_or(|(time, id)| (at, &f.id) < (*time, id))
                    })
            })
            .map(|folder| TeamFileFolder {
                access: Some(team_files_acl::folder_access_memory(files, folder, actor).level),
                ..folder.clone()
            })
            .collect();
        folders.sort_by(|a, b| b.trashed_at.cmp(&a.trashed_at).then(b.id.cmp(&a.id)));
        let (items, folders, next_cursor) = cut_trash(items, folders, limit);
        let folders = folders
            .into_iter()
            .map(|folder| {
                let (inner, entries) = team_files_acl::trashed_with_memory(files, &folder);
                TrashedFolder { folder, entry_count: entries.len() as i64, folder_count: inner.len() as i64 }
            })
            .collect();
        Ok(TrashPage { items, folders, next_cursor })
    }

    async fn check_admission(
        &self,
        org_id: &str,
        workspace_id: &str,
        new_entry: bool,
    ) -> Result<(), StoreError> {
        let tables = self.tables.read();
        let requirement = if new_entry {
            Requirement::New
        } else {
            Requirement::Write
        };
        admission::memory(
            &tables,
            FeatureKey::TeamFiles,
            org_id,
            workspace_id,
            CONTRACT,
            requirement,
        )
    }

    async fn check_upload(
        &self,
        org_id: &str,
        workspace_id: &str,
        path: &TeamPath,
        precondition: &Precondition,
    ) -> Result<(), StoreError> {
        let tables = self.tables.read();
        let files = &tables.team_files;
        let live = files
            .live_at(org_id, workspace_id, &path.key)
            .map(|row| files.assemble(row))
            .transpose()?;
        check_precondition(precondition, live.as_ref())?;
        if live.is_none() {
            files.check_file_place(org_id, workspace_id, &path.key, None)?;
        }
        let requirement = if live.is_none() {
            Requirement::New
        } else {
            Requirement::Write
        };
        admission::memory(
            &tables,
            FeatureKey::TeamFiles,
            org_id,
            workspace_id,
            CONTRACT,
            requirement,
        )
    }

    async fn record_upload(&self, intent: UploadIntent) -> Result<UploadIntent, StoreError> {
        let mut tables = self.tables.write();
        let uploads = &mut tables.team_files.uploads;
        if let Some(existing) = uploads.get(&intent.upload_id) {
            return if existing.same_request(&intent) {
                Ok(existing.clone())
            } else {
                Err(StoreError::Conflict(conflict_body(
                    conflict::UPLOAD_MISMATCH,
                    None,
                )))
            };
        }
        uploads.insert(intent.upload_id.clone(), intent.clone());
        Ok(intent)
    }

    async fn upload_intent(
        &self,
        org_id: &str,
        upload_id: &str,
    ) -> Result<UploadIntent, StoreError> {
        self.tables
            .read()
            .team_files
            .uploads
            .get(upload_id)
            .filter(|intent| intent.org_id == org_id)
            .cloned()
            .ok_or(StoreError::NotFound)
    }

    async fn commit_upload(&self, commit: CommitUpload) -> Result<Committed, StoreError> {
        let mut guard = self.tables.write();
        let tables = &mut *guard;
        let (org, ws) = (commit.org_id.as_str(), commit.workspace_id.as_str());
        let mut intent = tables
            .team_files
            .uploads
            .get(&commit.upload_id)
            .filter(|intent| intent.org_id == org && intent.workspace_id == ws)
            .cloned()
            .ok_or(StoreError::NotFound)?;
        if let Some(version_id) = &intent.committed_version_id {
            let files = &tables.team_files;
            let version = files
                .versions
                .get(version_id)
                .cloned()
                .ok_or(StoreError::NotFound)?;
            let row = files
                .entries
                .get(&version.entry_id)
                .ok_or(StoreError::NotFound)?;
            return Ok(Committed {
                entry: files.assemble(row)?,
                version,
            });
        }
        // Keep `intent.path` and `intent.precondition` as the original
        // reservation declaration; apply any override only to this commit.
        let target_path = commit.path.as_ref().unwrap_or(&intent.path);
        let effective_precondition = commit.precondition.as_ref().unwrap_or(&intent.precondition);
        let live = tables.team_files.live_at(org, ws, &target_path.key).cloned();
        // Re-check membership/role, restricted-folder/direct-grant ACL, token
        // validity, and fresh workspace quota atomically at commit time.
        let quota_bytes = match &commit.auth {
            Some(auth) => verify_commit_auth_memory(
                tables,
                org,
                ws,
                auth,
                &target_path.key,
                live.as_ref().map(|r| r.id.as_str()),
                commit.now,
            )?,
            None => commit.quota_bytes,
        };
        let files = &tables.team_files;
        let live_entry = live.as_ref().map(|row| files.assemble(row)).transpose()?;
        check_precondition(effective_precondition, live_entry.as_ref())?;
        let path = match &live {
            Some(row) => TeamPath {
                path: row.path.clone(),
                key: row.path_key.clone(),
            },
            None => {
                files.check_file_place(org, ws, &target_path.key, None)?;
                files.canonical(org, ws, target_path, target_path.depth() - 1)
            }
        };
        let requirement = if live.is_none() {
            Requirement::New
        } else {
            Requirement::Write
        };
        admission::memory(
            tables,
            FeatureKey::TeamFiles,
            org,
            ws,
            CONTRACT,
            requirement,
        )?;
        let usage = crate::object_layer::memory::usage(&tables.objects, org, ws);
        if usage.byte_count + usage.reserved_bytes > quota_bytes {
            return Err(StoreError::Policy(QUOTA_EXCEEDED.into()));
        }
        let object = &commit.object;
        let fits = tables
            .objects
            .objects
            .get(&object.id)
            .is_some_and(|stored| {
                stored.org_id == org
                    && stored.workspace_id == ws
                    && stored.purpose == ObjectPurpose::TeamFile
                    && stored.status == ObjectStatus::Stored
                    && stored.byte_length == object.byte_length
                    && stored.sha256 == object.sha256
            });
        if !fits
            || !crate::object_layer::memory::reference(
                tables,
                org,
                std::slice::from_ref(&object.id),
                commit.now,
            )
        {
            return Err(StoreError::NotFound);
        }
        let version = TeamFileVersion {
            id: new_id("tfv_"),
            entry_id: live
                .as_ref()
                .map_or_else(|| new_id("tfe_"), |row| row.id.clone()),
            entry_revision: live.as_ref().map_or(1, |row| row.revision + 1),
            org_id: org.to_owned(),
            workspace_id: ws.to_owned(),
            object_id: object.id.clone(),
            byte_length: object.byte_length,
            sha256: object.sha256.clone(),
            media_type: object.media_type.clone(),
            uploaded_by_user_id: Some(intent.created_by_user_id.clone()),
            upload_method: intent.method,
            token_id: intent.token_id.clone(),
            source_host_id: intent.source.host_id.clone(),
            source_session_id: intent.source.session_id.clone(),
            source_run_id: intent.source.run_id.clone(),
            promoted_from_version_id: None,
            created_at: commit.now,
        };
        let files = &mut tables.team_files;
        let folder_id = team_files_acl::ensure_folder_chain_memory(
            files,
            org,
            ws,
            &path,
            Some(&intent.created_by_user_id),
            commit.now,
        );
        let seq = files.bump_seq(org, ws);
        match live {
            Some(row) => {
                let stored = files.entries.get_mut(&row.id).ok_or(StoreError::NotFound)?;
                stored.folder_id = folder_id;
                stored.current_version_id = version.id.clone();
                stored.revision += 1;
                stored.change_seq = seq;
                stored.updated_by_user_id = Some(intent.created_by_user_id.clone());
                stored.updated_at = commit.now;
            }
            None => {
                files.entries.insert(
                    version.entry_id.clone(),
                    EntryRow {
                        id: version.entry_id.clone(),
                        org_id: org.to_owned(),
                        workspace_id: ws.to_owned(),
                        folder_id,
                        path: path.path.clone(),
                        path_key: path.key.clone(),
                        current_version_id: version.id.clone(),
                        revision: 1,
                        change_seq: seq,
                        trashed_at: None,
                        trashed_by_user_id: None,
                        trash_batch_id: None,
                        created_by_user_id: Some(intent.created_by_user_id.clone()),
                        updated_by_user_id: Some(intent.created_by_user_id.clone()),
                        created_at: commit.now,
                        updated_at: commit.now,
                    },
                );
            }
        }
        files.versions.insert(version.id.clone(), version.clone());
        intent.committed_version_id = Some(version.id.clone());
        intent.committed_path = Some(path.path.clone());
        intent.updated_at = commit.now;
        files.uploads.insert(intent.upload_id.clone(), intent);
        let entry = files.assemble(&files.entries[&version.entry_id])?;
        Ok(Committed { entry, version })
    }

    async fn promote(&self, input: PromoteVersion) -> Result<Committed, StoreError> {
        let mut guard = self.tables.write();
        let tables = &mut *guard;
        let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
        let files = &tables.team_files;
        let row = files
            .row_in(org, ws, &input.entry_id)
            .ok_or(StoreError::NotFound)?;
        let entry = files.assemble(row)?;
        if entry.trashed_at.is_some() {
            return Err(conflict_error(TRASHED, Some(&entry)));
        }
        let source = files
            .versions
            .get(&input.version_id)
            .filter(|version| version.entry_id == entry.id)
            .cloned()
            .ok_or(StoreError::NotFound)?;
        if let Some(base) = &input.base_version_id {
            check_precondition(&Precondition::BaseVersion(base.clone()), Some(&entry))?;
        }
        admission::memory(
            tables,
            FeatureKey::TeamFiles,
            org,
            ws,
            CONTRACT,
            Requirement::Write,
        )?;
        let version = TeamFileVersion {
            id: new_id("tfv_"),
            entry_revision: entry.revision + 1,
            uploaded_by_user_id: Some(input.actor_user_id.clone()),
            upload_method: input.method,
            token_id: input.token_id.clone(),
            source_host_id: None,
            source_session_id: None,
            source_run_id: None,
            promoted_from_version_id: Some(source.id.clone()),
            created_at: input.now,
            ..source
        };
        let files = &mut tables.team_files;
        let seq = files.bump_seq(org, ws);
        let stored = files
            .entries
            .get_mut(&entry.id)
            .ok_or(StoreError::NotFound)?;
        stored.current_version_id = version.id.clone();
        stored.revision += 1;
        stored.change_seq = seq;
        stored.updated_by_user_id = Some(input.actor_user_id.clone());
        stored.updated_at = input.now;
        files.versions.insert(version.id.clone(), version.clone());
        let entry = files.assemble(&files.entries[&entry.id])?;
        Ok(Committed { entry, version })
    }

    async fn move_entry(&self, input: MoveEntry) -> Result<TeamFileEntry, StoreError> {
        let mut guard = self.tables.write();
        let tables = &mut *guard;
        let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
        let files = &tables.team_files;
        let row = files
            .row_in(org, ws, &input.entry_id)
            .ok_or(StoreError::NotFound)?;
        let entry = files.assemble(row)?;
        if entry.trashed_at.is_some() {
            return Err(conflict_error(TRASHED, Some(&entry)));
        }
        check_revision(&entry, input.base_revision)?;
        if input.to.key != entry.path_key {
            if let Some(occupant) = files.live_at(org, ws, &input.to.key) {
                return Err(conflict_error(
                    conflict::PATH_OCCUPIED,
                    Some(&files.assemble(occupant)?),
                ));
            }
            files.check_file_place(org, ws, &input.to.key, Some(&entry.id))?;
        }
        let to = files.canonical(org, ws, &input.to, input.to.depth() - 1);
        if to.path == entry.path {
            return Ok(entry);
        }
        admission::memory(
            tables,
            FeatureKey::TeamFiles,
            org,
            ws,
            CONTRACT,
            Requirement::Write,
        )?;
        let files = &mut tables.team_files;
        let folder_id = team_files_acl::ensure_folder_chain_memory(
            files,
            org,
            ws,
            &to,
            Some(&input.actor_user_id),
            input.now,
        );
        let seq = files.bump_seq(org, ws);
        let stored = files
            .entries
            .get_mut(&entry.id)
            .ok_or(StoreError::NotFound)?;
        stored.folder_id = folder_id;
        stored.path = to.path;
        stored.path_key = to.key;
        stored.revision += 1;
        stored.change_seq = seq;
        stored.updated_by_user_id = Some(input.actor_user_id);
        stored.updated_at = input.now;
        files.assemble(&files.entries[&entry.id])
    }

    async fn move_folder(&self, input: MoveFolder) -> Result<FolderMoved, StoreError> {
        let mut guard = self.tables.write();
        let tables = &mut *guard;
        let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
        if is_inside(&input.to.key, &input.from.key) {
            return Err(StoreError::Conflict(conflict_body(
                conflict::INTO_ITSELF,
                None,
            )));
        }
        let files = &tables.team_files;
        let (from, to) = (&input.from, &input.to);
        let moving = |key: &str| key == from.key || is_inside(key, &from.key);
        let (moved, staying): (Vec<&EntryRow>, Vec<&EntryRow>) =
            files.live(org, ws).partition(|row| is_inside(&row.path_key, &from.key));
        let (moving_folders, staying_folders): (Vec<&TeamFileFolder>, Vec<&TeamFileFolder>) = files
            .folders
            .values()
            .filter(|f| f.org_id == org && f.workspace_id == ws && f.trashed_at.is_none())
            .partition(|f| moving(&f.path_key));
        if moved.is_empty() && moving_folders.is_empty() {
            return Err(StoreError::NotFound);
        }
        if let Some(base_seq) = input.base_seq {
            if moved.iter().any(|row| row.change_seq > base_seq) {
                return Err(conflict_error(conflict::FOLDER_CHANGED, None));
            }
        }
        let mut blockers = to.ancestor_keys();
        blockers.push(to.key.clone());
        if let Some(occupant) = staying.iter().find(|row| blockers.contains(&row.path_key)) {
            return Err(conflict_error(
                conflict::FOLDER_CLASH,
                Some(&files.assemble(occupant)?),
            ));
        }
        let to = files.canonical(org, ws, to, levels_to_respell(from, to));
        let at_target = |key: &str| key == to.key || is_inside(key, &to.key);
        let placed = |rows: Vec<&EntryRow>| -> Vec<Placed> {
            rows.into_iter().map(|row| (row.id.clone(), row.place())).collect()
        };
        let placed_folders = |rows: Vec<&TeamFileFolder>| -> Vec<Placed> {
            rows.into_iter().map(|f| (f.id.clone(), f.place())).collect()
        };
        let plan = plan_folder_move(
            rebase_all(&placed(moved), from, &to)?,
            rebase_all(&placed_folders(moving_folders), from, &to)?,
            &placed(staying.into_iter().filter(|row| at_target(&row.path_key)).collect()),
            &placed_folders(staying_folders.into_iter().filter(|f| at_target(&f.path_key)).collect()),
        )
        .map_err(|(reason, occupant)| {
            let occupant = occupant.and_then(|id| files.assemble(files.entries.get(&id)?).ok());
            conflict_error(reason, occupant.as_ref())
        })?;
        admission::memory(
            tables,
            FeatureKey::TeamFiles,
            org,
            ws,
            CONTRACT,
            Requirement::Write,
        )?;
        let files = &mut tables.team_files;
        let parent_id = team_files_acl::ensure_folder_chain_memory(
            files,
            org,
            ws,
            &to,
            Some(&input.actor_user_id),
            input.now,
        );
        let seq = files.bump_seq(org, ws);
        // What is in the Trash was in these folders too, and goes with them.
        let met = |id: &mut Option<String>| {
            if let Some(there) = id.as_ref().and_then(|id| plan.merged.get(id)) {
                *id = Some(there.clone());
            }
        };
        files.folders.values_mut().for_each(|f| met(&mut f.parent_folder_id));
        files.entries.values_mut().for_each(|row| met(&mut row.folder_id));
        for id in plan.merged.keys() {
            files.remove_folder(id);
        }
        for (id, path) in plan.folders {
            if let Some(f) = files.folders.get_mut(&id) {
                if path.key == to.key {
                    f.parent_folder_id = parent_id.clone();
                }
                f.name = path.name().to_owned();
                f.path = path.path;
                f.path_key = path.key;
                f.revision += 1;
                f.updated_by_user_id = Some(input.actor_user_id.clone());
                f.updated_at = input.now;
            }
        }
        let moved = plan.entries.len() as u64;
        for (id, path) in plan.entries {
            if let Some(row) = files.entries.get_mut(&id) {
                row.path = path.path;
                row.path_key = path.key;
                row.revision += 1;
                row.change_seq = seq;
                row.updated_by_user_id = Some(input.actor_user_id.clone());
                row.updated_at = input.now;
            }
        }
        Ok(FolderMoved { path: to.path, moved })
    }

    async fn trash_entry(
        &self,
        org_id: &str,
        workspace_id: &str,
        entry_id: &str,
        base_revision: Option<i64>,
        actor_user_id: &str,
        now: i64,
    ) -> Result<TeamFileEntry, StoreError> {
        let mut tables = self.tables.write();
        let files = &tables.team_files;
        let row = files
            .row_in(org_id, workspace_id, entry_id)
            .ok_or(StoreError::NotFound)?;
        let entry = files.assemble(row)?;
        check_revision(&entry, base_revision)?;
        if entry.trashed_at.is_some() {
            return Ok(entry);
        }
        unfrozen(&tables, org_id, workspace_id)?;
        let files = &mut tables.team_files;
        let seq = files.bump_seq(org_id, workspace_id);
        let stored = files
            .entries
            .get_mut(entry_id)
            .ok_or(StoreError::NotFound)?;
        stored.trashed_at = Some(now);
        stored.trashed_by_user_id = Some(actor_user_id.to_owned());
        stored.revision += 1;
        stored.change_seq = seq;
        stored.updated_by_user_id = Some(actor_user_id.to_owned());
        stored.updated_at = now;
        files.assemble(&files.entries[entry_id])
    }

    async fn trash_folder(
        &self,
        org_id: &str,
        workspace_id: &str,
        folder: &TeamPath,
        base_seq: Option<i64>,
        actor_user_id: &str,
        now: i64,
    ) -> Result<FolderTrashed, StoreError> {
        let mut tables = self.tables.write();
        let folder_id = tables
            .team_files
            .live_folder_at(org_id, workspace_id, &folder.key)
            .map(|f| f.id.clone())
            .ok_or(StoreError::NotFound)?;
        team_files_acl::mem_trash_folder_by_id(
            &mut tables,
            TrashFolderById {
                org_id: org_id.to_owned(),
                workspace_id: workspace_id.to_owned(),
                folder_id,
                base_revision: None,
                base_seq,
                actor_user_id: actor_user_id.to_owned(),
                now,
            },
        )
    }

    async fn restore(&self, input: RestoreEntry) -> Result<TeamFileEntry, StoreError> {
        let RestoreEntry { to, base_revision, now, .. } = input;
        let (org_id, workspace_id, entry_id) = (input.org_id.as_str(), input.workspace_id.as_str(), input.entry_id.as_str());
        let actor_user_id = input.actor_user_id.as_str();
        let mut guard = self.tables.write();
        let tables = &mut *guard;
        let files = &tables.team_files;
        let row = files
            .row_in(org_id, workspace_id, entry_id)
            .ok_or(StoreError::NotFound)?;
        let entry = files.assemble(row)?;
        check_revision(&entry, base_revision)?;
        if entry.trashed_at.is_none() {
            return Ok(entry);
        }
        let target = to.unwrap_or_else(|| TeamPath {
            path: entry.path.clone(),
            key: entry.path_key.clone(),
        });
        if let Some(occupant) = files.live_at(org_id, workspace_id, &target.key) {
            return Err(conflict_error(
                conflict::PATH_OCCUPIED,
                Some(&files.assemble(occupant)?),
            ));
        }
        files.check_file_place(org_id, workspace_id, &target.key, None)?;
        let target = files.canonical(org_id, workspace_id, &target, target.depth() - 1);
        admission::memory(
            tables,
            FeatureKey::TeamFiles,
            org_id,
            workspace_id,
            CONTRACT,
            Requirement::Write,
        )?;
        let files = &mut tables.team_files;
        let folder_id = team_files_acl::ensure_folder_chain_memory(
            files,
            org_id,
            workspace_id,
            &target,
            Some(actor_user_id),
            now,
        );
        let seq = files.bump_seq(org_id, workspace_id);
        let stored = files
            .entries
            .get_mut(entry_id)
            .ok_or(StoreError::NotFound)?;
        stored.folder_id = folder_id;
        stored.trashed_at = None;
        stored.trashed_by_user_id = None;
        stored.trash_batch_id = None;
        stored.path = target.path;
        stored.path_key = target.key;
        stored.revision += 1;
        stored.change_seq = seq;
        stored.updated_by_user_id = Some(actor_user_id.to_owned());
        stored.updated_at = now;
        files.assemble(&files.entries[entry_id])
    }

    async fn purge(
        &self,
        org_id: &str,
        workspace_id: &str,
        entry_id: &str,
        base_revision: Option<i64>,
        audit: Option<AuditContext>,
    ) -> Result<TeamFileEntry, StoreError> {
        let mut guard = self.tables.write();
        let tables = &mut *guard;
        let files = &tables.team_files;
        let row = files
            .row_in(org_id, workspace_id, entry_id)
            .ok_or(StoreError::NotFound)?;
        let entry = files.assemble(row)?;
        if entry.trashed_at.is_none() {
            return Err(conflict_error(conflict::NOT_TRASHED, Some(&entry)));
        }
        check_revision(&entry, base_revision)?;
        if files.entry_pinned(entry_id) {
            return Err(conflict_error(conflict::PINNED, Some(&entry)));
        }
        unfrozen(tables, org_id, workspace_id)?;
        purge_entry(tables, entry_id, i64::MIN);
        tables.team_files.bump_seq(org_id, workspace_id);
        if let Some(ctx) = audit {
            tables.authorization_audit.push(make_audit_event(
                &ctx,
                org_id,
                workspace_id,
                "workspace.teamFiles.purge",
                serde_json::json!({
                    "resourceType": "team_file",
                    "resourceId": entry.id,
                    "path": entry.path,
                }),
            ));
        }
        Ok(entry)
    }

    async fn trash_summary(&self, org_id: &str, workspace_id: &str, now: i64) -> Result<TrashSummary, StoreError> {
        let tables = self.tables.read();
        let files = &tables.team_files;
        let (mut newest, mut trash) = (None, TrashSummary { files: 0, folders: 0, pinned: 0, as_of: now });
        for row in files.entries.values() {
            if row.org_id == org_id && row.workspace_id == workspace_id && row.trashed_at.is_some() {
                newest = newest.max(row.trashed_at);
                trash.files += 1;
                trash.pinned += i64::from(files.entry_pinned(&row.id));
            }
        }
        for folder in files.folders.values() {
            if folder.org_id == org_id
                && folder.workspace_id == workspace_id
                && folder.trashed_at.is_some()
                && folder.purged_at.is_none()
            {
                newest = newest.max(folder.trashed_at);
                trash.folders += 1;
            }
        }
        trash.as_of = newest.unwrap_or(now);
        Ok(trash)
    }

    async fn empty_trash(
        &self,
        org_id: &str,
        workspace_id: &str,
        trashed_before: i64,
        audit: Option<AuditContext>,
    ) -> Result<EmptiedTrash, StoreError> {
        let mut guard = self.tables.write();
        let tables = &mut *guard;
        unfrozen(tables, org_id, workspace_id)?;
        let due = |trashed_at: Option<i64>| trashed_at.is_some_and(|at| at <= trashed_before);
        let files = &tables.team_files;
        let trashed: Vec<String> = files
            .entries
            .values()
            .filter(|row| row.org_id == org_id && row.workspace_id == workspace_id && due(row.trashed_at))
            .map(|row| row.id.clone())
            .collect();
        let (pinned, doomed): (Vec<String>, Vec<String>) =
            trashed.into_iter().partition(|id| files.entry_pinned(id));
        for id in &doomed {
            purge_entry(tables, id, i64::MIN);
        }
        // A folder stays for what is still in it, however deep.
        let files = &tables.team_files;
        let in_trash: Vec<&TeamFileFolder> = files
            .folders
            .values()
            .filter(|f| f.org_id == org_id && f.workspace_id == workspace_id && f.trashed_at.is_some())
            .collect();
        let held: HashSet<&str> = files
            .entries
            .values()
            .filter(|row| row.org_id == org_id && row.workspace_id == workspace_id && row.trashed_at.is_some())
            .map(|row| row.folder_id.as_deref())
            .chain(in_trash.iter().filter(|f| !due(f.trashed_at)).map(|f| f.parent_folder_id.as_deref()))
            .flat_map(|inside| team_files_acl::folders_down_to(&files.folders, inside))
            .map(|folder| folder.id.as_str())
            .collect();
        let doomed_folders: Vec<(String, bool)> = in_trash
            .into_iter()
            .filter(|f| due(f.trashed_at) && !held.contains(f.id.as_str()))
            .map(|f| (f.id.clone(), f.purged_at.is_none()))
            .collect();
        for (fid, _) in &doomed_folders {
            tables.team_files.remove_folder(fid);
        }
        if !doomed.is_empty() || !doomed_folders.is_empty() {
            tables.team_files.bump_seq(org_id, workspace_id);
        }
        let emptied = EmptiedTrash {
            purged: doomed.len() as u64,
            purged_folders: doomed_folders.iter().filter(|(_, shown)| *shown).count() as u64,
            skipped_pinned: pinned.len() as u64,
        };
        if let Some(ctx) = audit {
            tables.authorization_audit.push(make_audit_event(
                &ctx,
                org_id,
                workspace_id,
                "workspace.teamFiles.emptyTrash",
                emptied.audit_source(trashed_before),
            ));
        }
        Ok(emptied)
    }

    async fn settings(
        &self,
        org_id: &str,
        workspace_id: &str,
    ) -> Result<TeamFileSettingsRow, StoreError> {
        Ok(self
            .tables
            .read()
            .team_files
            .settings
            .get(&(org_id.to_owned(), workspace_id.to_owned()))
            .cloned()
            .unwrap_or_else(TeamFileSettingsRow::unset))
    }

    async fn put_settings(&self, input: PutSettings) -> Result<TeamFileSettingsRow, StoreError> {
        let mut tables = self.tables.write();
        let key = (input.org_id.clone(), input.workspace_id.clone());
        let current = tables
            .team_files
            .settings
            .get(&key)
            .cloned()
            .unwrap_or_else(TeamFileSettingsRow::unset);
        if current.revision != input.base_revision {
            return Err(settings_conflict(&current));
        }
        admission::memory(
            &tables,
            FeatureKey::TeamFiles,
            &input.org_id,
            &input.workspace_id,
            CONTRACT,
            Requirement::Write,
        )?;
        let saved = TeamFileSettingsRow {
            quota_bytes: input.quota_bytes,
            retention: input.retention,
            revision: current.revision + 1,
            updated_by_user_id: Some(input.actor_user_id),
            updated_at: Some(input.now),
        };
        tables.team_files.settings.insert(key, saved.clone());
        if let Some(ctx) = input.audit {
            tables.authorization_audit.push(make_audit_event(
                &ctx,
                &input.org_id,
                &input.workspace_id,
                "workspace.teamFiles.settings.update",
                serde_json::json!({
                    "resourceType": "team_file_settings",
                    "revision": saved.revision,
                    "before": {
                        "quotaBytes": current.quota_bytes,
                        "retentionMode": current.retention.mode(),
                        "retentionValue": current.retention.value(),
                    },
                    "after": {
                        "quotaBytes": saved.quota_bytes,
                        "retentionMode": saved.retention.mode(),
                        "retentionValue": saved.retention.value(),
                    },
                }),
            ));
        }
        Ok(saved)
    }

    async fn pin(&self, input: NewPin) -> Result<TeamFilePin, StoreError> {
        let mut tables = self.tables.write();
        let exists = tables
            .team_files
            .versions
            .get(&input.version_id)
            .is_some_and(|version| {
                version.org_id == input.org_id && version.workspace_id == input.workspace_id
            });
        if !exists {
            return Err(StoreError::NotFound);
        }
        admission::memory(
            &tables,
            FeatureKey::TeamFiles,
            &input.org_id,
            &input.workspace_id,
            CONTRACT,
            Requirement::Write,
        )?;
        let key = (
            input.version_id.clone(),
            input.holder_kind.as_str(),
            input.holder_id.clone(),
        );
        let row = tables.team_files.pins.entry(key).or_insert_with(|| PinRow {
            org_id: input.org_id.clone(),
            workspace_id: input.workspace_id.clone(),
            pin: TeamFilePin {
                version_id: input.version_id.clone(),
                holder_kind: input.holder_kind,
                holder_id: input.holder_id.clone(),
                created_by_user_id: Some(input.actor_user_id.clone()),
                created_at: input.now,
                expires_at: input.expires_at,
            },
        });
        // Renewal: only the pin's maker moves its lease, and never earlier.
        if row.pin.created_by_user_id.as_deref() == Some(input.actor_user_id.as_str()) {
            row.pin.expires_at = row.pin.expires_at.max(input.expires_at);
        }
        Ok(row.pin.clone())
    }

    async fn unpin(
        &self,
        org_id: &str,
        workspace_id: &str,
        version_id: &str,
        holder_kind: PinHolderKind,
        holder_id: &str,
        only_created_by: Option<&str>,
    ) -> Result<(), StoreError> {
        let mut tables = self.tables.write();
        let key = (
            version_id.to_owned(),
            holder_kind.as_str(),
            holder_id.to_owned(),
        );
        let pins = &mut tables.team_files.pins;
        let row = pins
            .get(&key)
            .filter(|row| row.org_id == org_id && row.workspace_id == workspace_id)
            .ok_or(StoreError::NotFound)?;
        if only_created_by.is_some_and(|user| row.pin.created_by_user_id.as_deref() != Some(user)) {
            return Err(StoreError::Forbidden);
        }
        pins.remove(&key);
        Ok(())
    }

    async fn issue_token(&self, input: NewToken) -> Result<TeamFileToken, StoreError> {
        let mut tables = self.tables.write();
        if let Some(idem) = input.idempotency_key.as_ref() {
            let key = (
                input.org_id.clone(),
                input.workspace_id.clone(),
                input.issued_by_user_id.clone(),
                idem.clone(),
            );
            if let Some(existing_id) = tables.team_files.token_idempotency.get(&key) {
                if let Some(existing) = tables.team_files.tokens.get(existing_id) {
                    return Err(StoreError::Conflict(serde_json::json!({
                        "reason": conflict::TOKEN_ALREADY_ISSUED,
                        "token": existing,
                    })));
                }
            }
        }
        admission::memory(
            &tables,
            FeatureKey::TeamFiles,
            &input.org_id,
            &input.workspace_id,
            CONTRACT,
            Requirement::Write,
        )?;
        let token = TeamFileToken {
            id: input.id,
            org_id: input.org_id.clone(),
            workspace_id: input.workspace_id.clone(),
            issued_by_user_id: input.issued_by_user_id.clone(),
            name: input.name,
            scope: input.scope,
            token_hash: input.token_hash,
            expires_at: input.expires_at,
            revoked_at: None,
            revoked_by_user_id: None,
            last_used_at: None,
            created_at: input.now,
        };
        if let Some(idem) = input.idempotency_key {
            tables.team_files.token_idempotency.insert(
                (
                    input.org_id.clone(),
                    input.workspace_id.clone(),
                    input.issued_by_user_id,
                    idem,
                ),
                token.id.clone(),
            );
        }
        tables
            .team_files
            .tokens
            .insert(token.id.clone(), token.clone());
        if let Some(ctx) = input.audit {
            tables.authorization_audit.push(make_audit_event(
                &ctx,
                &input.org_id,
                &input.workspace_id,
                "workspace.teamFiles.token.issue",
                serde_json::json!({
                    "resourceType": "team_file_token",
                    "resourceId": token.id,
                    "scope": token.scope,
                    "expiresAt": token.expires_at,
                }),
            ));
        }
        Ok(token)
    }

    async fn tokens(
        &self,
        org_id: &str,
        workspace_id: &str,
        issued_by: Option<&str>,
    ) -> Result<Vec<TeamFileToken>, StoreError> {
        let tables = self.tables.read();
        let mut tokens: Vec<TeamFileToken> = tables
            .team_files
            .tokens
            .values()
            .filter(|token| token.org_id == org_id && token.workspace_id == workspace_id)
            .filter(|token| issued_by.is_none_or(|user| token.issued_by_user_id == user))
            .cloned()
            .collect();
        tokens.sort_by(|a, b| b.created_at.cmp(&a.created_at).then(b.id.cmp(&a.id)));
        Ok(tokens)
    }

    async fn revoke_token(
        &self,
        org_id: &str,
        workspace_id: &str,
        token_id: &str,
        actor_user_id: &str,
        only_issued_by: Option<&str>,
        now: i64,
        audit: Option<AuditContext>,
    ) -> Result<TeamFileToken, StoreError> {
        let mut tables = self.tables.write();
        let token = tables
            .team_files
            .tokens
            .get_mut(token_id)
            .filter(|token| token.org_id == org_id && token.workspace_id == workspace_id)
            .filter(|token| only_issued_by.is_none_or(|user| token.issued_by_user_id == user))
            .ok_or(StoreError::NotFound)?;
        let transitioned = token.revoked_at.is_none();
        if transitioned {
            token.revoked_at = Some(now);
            token.revoked_by_user_id = Some(actor_user_id.to_owned());
        }
        let cloned = token.clone();
        if transitioned {
            if let Some(ctx) = audit {
                tables.authorization_audit.push(make_audit_event(
                    &ctx,
                    org_id,
                    workspace_id,
                    "workspace.teamFiles.token.revoke",
                    serde_json::json!({
                        "resourceType": "team_file_token",
                        "resourceId": cloned.id,
                    }),
                ));
            }
        }
        Ok(cloned)
    }

    async fn token_by_hash(
        &self,
        org_id: &str,
        token_hash: &str,
    ) -> Result<Option<TeamFileToken>, StoreError> {
        Ok(self
            .tables
            .read()
            .team_files
            .tokens
            .values()
            .find(|token| token.org_id == org_id && token.token_hash == token_hash)
            .cloned())
    }

    async fn touch_token(&self, org_id: &str, token_id: &str, now: i64) -> Result<(), StoreError> {
        let mut tables = self.tables.write();
        if let Some(token) = tables
            .team_files
            .tokens
            .get_mut(token_id)
            .filter(|token| token.org_id == org_id)
        {
            if token
                .last_used_at
                .is_none_or(|at| at < now - TOKEN_TOUCH_INTERVAL_MS)
            {
                token.last_used_at = Some(now);
            }
        }
        Ok(())
    }

    async fn sweep(&self, now: i64, limit: i64) -> Result<TeamFileSweep, StoreError> {
        let mut guard = self.tables.write();
        let tables = &mut *guard;
        let limit = limit.max(0) as usize;
        let mut counts = TeamFileSweep::default();
        let lapsed = tables.team_files.pins.len();
        tables
            .team_files
            .pins
            .retain(|_, row| row.pin.expires_at > now);
        counts.expired_pins = (lapsed - tables.team_files.pins.len()) as u64;
        let files = &tables.team_files;
        let mut expired: Vec<&EntryRow> = files
            .entries
            .values()
            .filter(|row| {
                row.trashed_at
                    .is_some_and(|at| at <= now - TRASH_RETENTION_MS)
            })
            .filter(|row| !files.entry_pinned(&row.id))
            .collect();
        expired.sort_by_key(|row| row.trashed_at);
        let doomed: Vec<String> = expired
            .into_iter()
            .take(limit)
            .map(|row| row.id.clone())
            .collect();
        for id in &doomed {
            purge_entry(tables, id, now);
            counts.purged_entries += 1;
        }
        let files = &tables.team_files;
        let mut by_entry: HashMap<&str, Vec<&TeamFileVersion>> = HashMap::new();
        for version in files.versions.values() {
            by_entry
                .entry(version.entry_id.as_str())
                .or_default()
                .push(version);
        }
        let mut prune = Vec::new();
        for (entry_id, mut newest_first) in by_entry {
            let Some(row) = files.entries.get(entry_id) else {
                continue;
            };
            newest_first.sort_by_key(|version| std::cmp::Reverse(version.entry_revision));
            let versions: Vec<(String, i64)> = newest_first
                .iter()
                .map(|version| (version.id.clone(), version.created_at))
                .collect();
            let retention = files
                .settings
                .get(&(row.org_id.clone(), row.workspace_id.clone()))
                .map_or(
                    Retention::Versions(DEFAULT_RETENTION_VERSIONS),
                    |settings| settings.retention,
                );
            let pinned: HashSet<String> = versions
                .iter()
                .filter(|(id, _)| files.version_pinned(id))
                .map(|(id, _)| id.clone())
                .collect();
            prune.extend(prunable(
                &versions,
                &row.current_version_id,
                &pinned,
                retention,
                now,
            ));
        }
        prune.sort();
        for id in prune.into_iter().take(limit) {
            delete_version(tables, &id, now);
            counts.pruned_versions += 1;
        }
        // A folder goes once nothing is in it, so the inner ones go first.
        let mut left = limit;
        while left > 0 {
            let files = &tables.team_files;
            let holding: HashSet<&str> = files
                .entries
                .values()
                .filter_map(|row| row.folder_id.as_deref())
                .chain(files.folders.values().filter_map(|f| f.parent_folder_id.as_deref()))
                .collect();
            let due: Vec<String> = files
                .folders
                .values()
                .filter(|f| f.purged_at.is_some() || f.trashed_at.is_some_and(|at| at <= now - TRASH_RETENTION_MS))
                .filter(|f| !holding.contains(f.id.as_str()))
                .take(left)
                .map(|f| f.id.clone())
                .collect();
            if due.is_empty() {
                break;
            }
            left -= due.len();
            for id in due {
                tables.team_files.remove_folder(&id);
            }
        }
        Ok(counts)
    }

    async fn create_folder(&self, input: CreateFolder) -> Result<TeamFileFolder, StoreError> {
        team_files_acl::mem_create_folder(&mut self.tables.write(), input)
    }

    async fn folder(
        &self,
        org_id: &str,
        workspace_id: &str,
        folder_id: &str,
    ) -> Result<Option<TeamFileFolder>, StoreError> {
        Ok(self
            .tables
            .read()
            .team_files
            .folder_in(org_id, workspace_id, folder_id)
            .cloned())
    }

    async fn update_folder(&self, input: UpdateFolder) -> Result<TeamFileFolder, StoreError> {
        team_files_acl::mem_update_folder(&mut self.tables.write(), input)
    }

    async fn trash_folder_by_id(
        &self,
        input: TrashFolderById,
    ) -> Result<FolderTrashed, StoreError> {
        team_files_acl::mem_trash_folder_by_id(&mut self.tables.write(), input)
    }

    async fn restore_folder(&self, input: RestoreFolder) -> Result<FolderRestored, StoreError> {
        team_files_acl::mem_restore_folder(&mut self.tables.write(), input)
    }

    async fn purge_folder(&self, input: PurgeFolder) -> Result<FolderPurged, StoreError> {
        team_files_acl::mem_purge_folder(&mut self.tables.write(), input)
    }

    async fn entry_access(
        &self,
        org_id: &str,
        workspace_id: &str,
        entry_id: &str,
        actor: &TeamFileActorContext,
    ) -> Result<Option<ResolvedAccess>, StoreError> {
        let tables = self.tables.read();
        let files = &tables.team_files;
        Ok(files
            .row_in(org_id, workspace_id, entry_id)
            .map(|row| team_files_acl::entry_access_memory(files, row, actor)))
    }

    async fn folder_access(
        &self,
        org_id: &str,
        workspace_id: &str,
        folder_id: &str,
        actor: &TeamFileActorContext,
    ) -> Result<Option<ResolvedAccess>, StoreError> {
        let tables = self.tables.read();
        let files = &tables.team_files;
        Ok(files
            .folder_in(org_id, workspace_id, folder_id)
            .map(|folder| team_files_acl::folder_access_memory(files, folder, actor)))
    }

    async fn path_access(
        &self,
        org_id: &str,
        workspace_id: &str,
        target_key: &str,
        include_self_as_folder: bool,
        actor: &TeamFileActorContext,
    ) -> Result<ResolvedAccess, StoreError> {
        let tables = self.tables.read();
        let files = &tables.team_files;
        let live_id = files
            .live_at(org_id, workspace_id, target_key)
            .map(|r| r.id.as_str());
        Ok(team_files_acl::access_for_path_memory(
            files,
            org_id,
            workspace_id,
            target_key,
            live_id,
            include_self_as_folder,
            actor,
        ))
    }

    async fn list_grants(
        &self,
        org_id: &str,
        workspace_id: &str,
        resource: Option<(TeamFileResourceKind, &str)>,
        now: i64,
    ) -> Result<Vec<TeamFileGrant>, StoreError> {
        Ok(team_files_acl::mem_list_grants(
            &self.tables.read().team_files,
            org_id,
            workspace_id,
            resource,
            now,
        ))
    }

    async fn upsert_grant(&self, input: UpsertGrant) -> Result<TeamFileGrant, StoreError> {
        team_files_acl::mem_upsert_grant(&mut self.tables.write(), input)
    }

    async fn revoke_grant(
        &self,
        org_id: &str,
        workspace_id: &str,
        grant_id: &str,
        actor_user_id: &str,
        now: i64,
        audit: Option<AuditContext>,
    ) -> Result<TeamFileGrant, StoreError> {
        team_files_acl::mem_revoke_grant(
            &mut self.tables.write(),
            org_id,
            workspace_id,
            grant_id,
            actor_user_id,
            now,
            audit,
        )
    }

    async fn access_requests(
        &self,
        org_id: &str,
        filter: &AccessRequestFilter,
    ) -> Result<Vec<TeamFileAccessRequest>, StoreError> {
        Ok(team_files_requests::mem_list(&self.tables.read(), org_id, filter))
    }

    async fn access_request_page(
        &self,
        org_id: &str,
        filter: &AccessRequestFilter,
        after: Option<&RequestKey>,
    ) -> Result<AccessRequestPage, StoreError> {
        Ok(team_files_requests::mem_page(&self.tables.read(), org_id, filter, after))
    }

    async fn create_access_request(
        &self,
        input: CreateAccessRequest,
    ) -> Result<TeamFileAccessRequest, StoreError> {
        team_files_requests::mem_create(&mut self.tables.write(), input)
    }

    async fn review_access_request(
        &self,
        input: ReviewAccessRequest,
    ) -> Result<ReviewedAccessRequest, StoreError> {
        team_files_requests::mem_review(&mut self.tables.write(), input)
    }

    async fn search_workspace(
        &self,
        query: SearchWorkspaceQuery,
    ) -> Result<TeamFileSearchPage, StoreError> {
        team_files_acl::mem_search_workspace(&self.tables.read().team_files, &query)
    }

    async fn search_org(&self, query: SearchOrgQuery) -> Result<TeamFileSearchPage, StoreError> {
        team_files_acl::mem_search_org(&self.tables.read().team_files, &query)
    }

    async fn shared_with_me(
        &self,
        org_id: &str,
        user_id: &str,
        now: i64,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<TeamFileSharedPage, StoreError> {
        team_files_acl::mem_shared_with_me(
            &self.tables.read(),
            org_id,
            user_id,
            now,
            cursor,
            limit,
        )
    }
}

// ── PostgreSQL ───────────────────────────────────────────────────────────────

pub(crate) const PG_ENTRY_COLS: &str = "e.id AS e_id, e.org_id AS e_org_id, e.workspace_id AS e_workspace_id, \
     e.folder_id AS e_folder_id, e.path AS e_path, \
     e.path_key AS e_path_key, e.revision AS e_revision, e.trashed_at AS e_trashed_at, \
     e.trashed_by_user_id AS e_trashed_by_user_id, e.created_by_user_id AS e_created_by_user_id, \
     e.updated_by_user_id AS e_updated_by_user_id, e.created_at AS e_created_at, e.updated_at AS e_updated_at";
pub(crate) const PG_VERSION_COLS: &str = "v.id AS v_id, v.entry_id AS v_entry_id, v.entry_revision AS v_entry_revision, v.org_id AS v_org_id, \
     v.workspace_id AS v_workspace_id, v.object_id AS v_object_id, v.byte_length AS v_byte_length, \
     v.sha256 AS v_sha256, v.media_type AS v_media_type, v.uploaded_by_user_id AS v_uploaded_by_user_id, \
     v.upload_method AS v_upload_method, v.token_id AS v_token_id, v.source_host_id AS v_source_host_id, \
     v.source_session_id AS v_source_session_id, v.source_run_id AS v_source_run_id, \
     v.promoted_from_version_id AS v_promoted_from_version_id, v.created_at AS v_created_at";
pub(crate) const PG_FROM_ENTRY: &str =
    "team_file_entries e JOIN team_file_versions v ON v.id = e.current_version_id";
/// Whether a run input still pins a version of the entry `e`.
const PINNED: &str = "EXISTS (SELECT 1 FROM team_file_pins p JOIN team_file_versions v ON v.id = p.version_id \
     WHERE p.org_id = e.org_id AND v.entry_id = e.id)";
const ENTRY: &str = PG_ENTRY_COLS;
const VERSION: &str = PG_VERSION_COLS;
const FROM_ENTRY: &str = PG_FROM_ENTRY;
const INTENT: &str = "upload_id, org_id, workspace_id, path, path_key, base_version_id, must_not_exist, force, \
     upload_method, token_id, source_host_id, source_session_id, source_run_id, created_by_user_id, \
     committed_version_id, committed_path, created_at, updated_at";
const TOKEN: &str = "id, org_id, workspace_id, issued_by_user_id, name, scope, token_hash, expires_at, revoked_at, \
     revoked_by_user_id, last_used_at, created_at";
const PIN: &str =
    "version_id, holder_kind, holder_id, created_by_user_id, created_at, expires_at";
const SETTINGS: &str =
    "quota_bytes, retention_mode, retention_value, revision, updated_by_user_id, updated_at";
/// `$n` the view's name, `$m` the caller: the view's filter on `v`.
fn view_filter(view_param: usize, user_param: usize) -> String {
    format!(
        "(CASE ${view_param}::text \
           WHEN 'mine' THEN v.uploaded_by_user_id = ${user_param}::text AND v.upload_method <> 'agent' \
           WHEN 'others' THEN v.uploaded_by_user_id IS DISTINCT FROM ${user_param}::text AND v.upload_method <> 'agent' \
           WHEN 'agent' THEN v.upload_method = 'agent' \
           ELSE true END)"
    )
}

fn view_name(view: TeamFileView) -> &'static str {
    match view {
        TeamFileView::All => "all",
        TeamFileView::Mine => "mine",
        TeamFileView::Others => "others",
        TeamFileView::Agent => "agent",
    }
}

fn db(error: impl std::fmt::Display) -> StoreError {
    StoreError::Database(error.to_string())
}

fn version_from_row(row: &Row) -> Result<TeamFileVersion, StoreError> {
    let method: String = row.get("v_upload_method");
    Ok(TeamFileVersion {
        id: row.get("v_id"),
        entry_id: row.get("v_entry_id"),
        entry_revision: row.get("v_entry_revision"),
        org_id: row.get("v_org_id"),
        workspace_id: row.get("v_workspace_id"),
        object_id: row.get("v_object_id"),
        byte_length: row.get("v_byte_length"),
        sha256: row.get("v_sha256"),
        media_type: row.get("v_media_type"),
        uploaded_by_user_id: row.get("v_uploaded_by_user_id"),
        upload_method: UploadMethod::parse(&method)
            .ok_or_else(|| StoreError::Corrupt(format!("team file upload method {method:?}")))?,
        token_id: row.get("v_token_id"),
        source_host_id: row.get("v_source_host_id"),
        source_session_id: row.get("v_source_session_id"),
        source_run_id: row.get("v_source_run_id"),
        promoted_from_version_id: row.get("v_promoted_from_version_id"),
        created_at: row.get("v_created_at"),
    })
}

pub(crate) fn pg_entry_from_row(row: &Row) -> Result<TeamFileEntry, StoreError> {
    entry_from_row(row)
}

fn entry_from_row(row: &Row) -> Result<TeamFileEntry, StoreError> {
    let path: String = row.get("e_path");
    Ok(TeamFileEntry {
        id: row.get("e_id"),
        org_id: row.get("e_org_id"),
        workspace_id: row.get("e_workspace_id"),
        folder_id: row.get("e_folder_id"),
        name: path.rsplit('/').next().unwrap_or(&path).to_owned(),
        path,
        path_key: row.get("e_path_key"),
        revision: row.get("e_revision"),
        trashed_at: row.get("e_trashed_at"),
        trashed_by_user_id: row.get("e_trashed_by_user_id"),
        created_by_user_id: row.get("e_created_by_user_id"),
        updated_by_user_id: row.get("e_updated_by_user_id"),
        created_at: row.get("e_created_at"),
        updated_at: row.get("e_updated_at"),
        current_version: version_from_row(row)?,
        access: None,
    })
}

fn intent_from_row(row: &Row) -> Result<UploadIntent, StoreError> {
    let base: Option<String> = row.get("base_version_id");
    let precondition = Precondition::from_fields(base, row.get("must_not_exist"), row.get("force"))
        .map_err(StoreError::Corrupt)?;
    let method: String = row.get("upload_method");
    Ok(UploadIntent {
        upload_id: row.get("upload_id"),
        org_id: row.get("org_id"),
        workspace_id: row.get("workspace_id"),
        path: TeamPath {
            path: row.get("path"),
            key: row.get("path_key"),
        },
        precondition,
        method: UploadMethod::parse(&method)
            .ok_or_else(|| StoreError::Corrupt(format!("team file upload method {method:?}")))?,
        token_id: row.get("token_id"),
        source: UploadSource {
            host_id: row.get("source_host_id"),
            session_id: row.get("source_session_id"),
            run_id: row.get("source_run_id"),
        },
        created_by_user_id: row.get("created_by_user_id"),
        committed_version_id: row.get("committed_version_id"),
        committed_path: row.get("committed_path"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    })
}

fn token_from_row(row: &Row) -> Result<TeamFileToken, StoreError> {
    let scope: String = row.get("scope");
    Ok(TeamFileToken {
        id: row.get("id"),
        org_id: row.get("org_id"),
        workspace_id: row.get("workspace_id"),
        issued_by_user_id: row.get("issued_by_user_id"),
        name: row.get("name"),
        scope: TokenScope::parse(&scope)
            .ok_or_else(|| StoreError::Corrupt(format!("token scope {scope:?}")))?,
        token_hash: row.get("token_hash"),
        expires_at: row.get("expires_at"),
        revoked_at: row.get("revoked_at"),
        revoked_by_user_id: row.get("revoked_by_user_id"),
        last_used_at: row.get("last_used_at"),
        created_at: row.get("created_at"),
    })
}

fn pin_from_row(row: &Row) -> Result<TeamFilePin, StoreError> {
    let kind: String = row.get("holder_kind");
    Ok(TeamFilePin {
        version_id: row.get("version_id"),
        holder_kind: PinHolderKind::parse(&kind)
            .ok_or_else(|| StoreError::Corrupt(format!("pin holder {kind:?}")))?,
        holder_id: row.get("holder_id"),
        created_by_user_id: row.get("created_by_user_id"),
        created_at: row.get("created_at"),
        expires_at: row.get("expires_at"),
    })
}

fn settings_from_row(row: &Row) -> Result<TeamFileSettingsRow, StoreError> {
    let mode: String = row.get("retention_mode");
    Ok(TeamFileSettingsRow {
        quota_bytes: row.get("quota_bytes"),
        retention: Retention::parse(&mode, row.get("retention_value"))
            .map_err(StoreError::Corrupt)?,
        revision: row.get("revision"),
        updated_by_user_id: row.get("updated_by_user_id"),
        updated_at: Some(row.get("updated_at")),
    })
}

type Tx<'a> = tokio_postgres::Transaction<'a>;

impl PgStore {
    /// Serialize path decisions in one workspace.
    pub(crate) async fn team_files_lock(
        &self,
        tx: &Tx<'_>,
        org: &str,
        ws: &str,
    ) -> Result<(), StoreError> {
        tx.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended('cognia.team_files:' || $1 || ':' || $2, 0))",
            &[&org, &ws],
        )
        .await
        .map_err(db)?;
        Ok(())
    }

    async fn team_entry_in(
        &self,
        tx: &Tx<'_>,
        org: &str,
        ws: &str,
        id: &str,
        lock: bool,
    ) -> Result<Option<TeamFileEntry>, StoreError> {
        let lock = if lock { " FOR UPDATE OF e" } else { "" };
        tx.query_opt(
            &format!("SELECT {ENTRY}, {VERSION} FROM {FROM_ENTRY} WHERE e.org_id = $1 AND e.workspace_id = $2 AND e.id = $3{lock}"),
            &[&org, &ws, &id],
        )
        .await
        .map_err(db)?
        .as_ref()
        .map(entry_from_row)
        .transpose()
    }

    /// The live entry at `key`. `lock` holds its row, so a concurrent trash
    /// either lands first (and the path reads as free) or waits.
    async fn team_live_at(
        &self,
        tx: &Tx<'_>,
        org: &str,
        ws: &str,
        key: &str,
        lock: bool,
    ) -> Result<Option<TeamFileEntry>, StoreError> {
        let lock = if lock { " FOR UPDATE OF e" } else { "" };
        tx.query_opt(
            &format!(
                "SELECT {ENTRY}, {VERSION} FROM {FROM_ENTRY} \
                 WHERE e.org_id = $1 AND e.workspace_id = $2 AND e.path_key = $3 AND e.trashed_at IS NULL{lock}"
            ),
            &[&org, &ws, &key],
        )
        .await
        .map_err(db)?
        .as_ref()
        .map(entry_from_row)
        .transpose()
    }

    /// As [`MemoryTeamFiles::check_file_place`].
    async fn team_check_file_place(
        &self,
        tx: &Tx<'_>,
        org: &str,
        ws: &str,
        key: &str,
        moving: Option<&str>,
    ) -> Result<(), StoreError> {
        let folder = tx
            .query_opt(
                "SELECT id FROM team_file_folders \
                 WHERE org_id = $1 AND workspace_id = $2 AND path_key = $3 AND trashed_at IS NULL",
                &[&org, &ws, &key],
            )
            .await
            .map_err(db)?;
        if folder.is_some() {
            return Err(conflict_error(conflict::FOLDER_CLASH, None));
        }
        let occupant = tx
            .query_opt(
                &format!(
                    "SELECT {ENTRY}, {VERSION} FROM {FROM_ENTRY} \
                     WHERE e.org_id = $1 AND e.workspace_id = $2 AND e.trashed_at IS NULL AND e.id IS DISTINCT FROM $3 \
                       AND (e.path_key = ANY($4) OR e.path_key LIKE $5) LIMIT 1"
                ),
                &[&org, &ws, &moving, &ancestor_keys(key), &like_prefix(key)],
            )
            .await
            .map_err(db)?;
        match occupant {
            Some(row) => Err(conflict_error(conflict::FOLDER_CLASH, Some(&entry_from_row(&row)?))),
            None => Ok(()),
        }
    }

    /// As [`MemoryTeamFiles::canonical`].
    pub(crate) async fn team_canonical(
        &self,
        tx: &Tx<'_>,
        org: &str,
        ws: &str,
        path: &TeamPath,
        levels: usize,
    ) -> Result<TeamPath, StoreError> {
        let segments: Vec<&str> = path.key.split('/').collect();
        let above: Vec<String> = (1..=levels.min(segments.len())).map(|depth| segments[..depth].join("/")).collect();
        let deepest = tx
            .query_opt(
                "SELECT path FROM team_file_folders \
                 WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NULL AND path_key = ANY($3) \
                 ORDER BY octet_length(path_key) DESC LIMIT 1",
                &[&org, &ws, &above],
            )
            .await
            .map_err(db)?;
        Ok(match deepest {
            Some(row) => {
                let spelled: &str = row.get("path");
                path.with_folder_case(spelled, spelled.split('/').count())
            }
            None => path.clone(),
        })
    }

    /// The live folders at and under `key`, `except` these, held for a change.
    async fn team_folders_from(
        &self,
        tx: &Tx<'_>,
        org: &str,
        ws: &str,
        key: &str,
        except: &[&str],
    ) -> Result<Vec<Placed>, StoreError> {
        let rows = tx
            .query(
                "SELECT id, path, path_key FROM team_file_folders \
                 WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NULL \
                   AND (path_key = $3 OR path_key LIKE $4) AND id <> ALL($5) FOR UPDATE",
                &[&org, &ws, &key, &like_prefix(key), &except],
            )
            .await
            .map_err(db)?;
        Ok(rows.iter().map(team_files_acl::placed_from_row).collect())
    }

    async fn team_entry_pinned(
        &self,
        tx: &Tx<'_>,
        org: &str,
        entry_id: &str,
    ) -> Result<bool, StoreError> {
        Ok(tx
            .query_one(
                "SELECT EXISTS (SELECT 1 FROM team_file_pins p JOIN team_file_versions v ON v.id = p.version_id \
                 WHERE p.org_id = $1 AND v.entry_id = $2)",
                &[&org, &entry_id],
            )
            .await
            .map_err(db)?
            .get(0))
    }

    pub(crate) async fn team_admit(
        &self,
        tx: &Tx<'_>,
        org: &str,
        ws: &str,
        requirement: Requirement,
    ) -> Result<(), StoreError> {
        self.admit(tx, FeatureKey::TeamFiles, org, ws, CONTRACT, requirement)
            .await
    }

    async fn team_insert_version(
        &self,
        tx: &Tx<'_>,
        version: &TeamFileVersion,
    ) -> Result<(), StoreError> {
        tx.execute(
            "INSERT INTO team_file_versions (id, org_id, workspace_id, entry_id, object_id, byte_length, sha256, \
               media_type, uploaded_by_user_id, upload_method, token_id, source_host_id, source_session_id, \
               source_run_id, promoted_from_version_id, created_at, entry_revision) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)",
            &[
                &version.id,
                &version.org_id,
                &version.workspace_id,
                &version.entry_id,
                &version.object_id,
                &version.byte_length,
                &version.sha256,
                &version.media_type,
                &version.uploaded_by_user_id,
                &version.upload_method.as_str(),
                &version.token_id,
                &version.source_host_id,
                &version.source_session_id,
                &version.source_run_id,
                &version.promoted_from_version_id,
                &version.created_at,
                &version.entry_revision,
            ],
        )
        .await
        .map_err(db)?;
        Ok(())
    }

    async fn team_set_current(
        &self,
        tx: &Tx<'_>,
        org: &str,
        entry_id: &str,
        version_id: &str,
        actor: &str,
        seq: i64,
        now: i64,
    ) -> Result<(), StoreError> {
        tx.execute(
            "UPDATE team_file_entries SET current_version_id = $3, revision = revision + 1, \
               change_seq = $5, updated_by_user_id = $4, updated_at = $6 WHERE org_id = $1 AND id = $2",
            &[&org, &entry_id, &version_id, &actor, &seq, &now],
        )
        .await
        .map_err(db)?;
        Ok(())
    }

    async fn team_current_seq(&self, tx: &Tx<'_>, org: &str, ws: &str) -> Result<i64, StoreError> {
        Ok(tx
            .query_one(
                "SELECT coalesce((SELECT seq FROM workspace_team_file_seq WHERE org_id = $1 AND workspace_id = $2), 0)::bigint",
                &[&org, &ws],
            )
            .await
            .map_err(db)?
            .get(0))
    }

    pub(crate) async fn team_bump_seq(
        &self,
        tx: &Tx<'_>,
        org: &str,
        ws: &str,
    ) -> Result<i64, StoreError> {
        Ok(tx
            .query_one(
                "INSERT INTO workspace_team_file_seq (org_id, workspace_id, seq) VALUES ($1, $2, 1) \
                 ON CONFLICT (org_id, workspace_id) DO UPDATE SET seq = workspace_team_file_seq.seq + 1 \
                 RETURNING seq",
                &[&org, &ws],
            )
            .await
            .map_err(db)?
            .get(0))
    }

    /// Atomically re-check caller standing, restricted-folder/direct-grant ACL,
    /// token validity/revocation, org file-sharing policy, and fresh workspace
    /// quota inside `commit_upload`.
    async fn team_verify_commit_auth(
        &self,
        tx: &Tx<'_>,
        org: &str,
        ws: &str,
        auth: &CommitAuth,
        target_key: &str,
        live_entry_id: Option<&str>,
        byte_length: i64,
        now: i64,
    ) -> Result<i64, StoreError> {
        let org_role = tx
            .query_opt(
                "SELECT role FROM org_memberships WHERE org_id = $1 AND user_id = $2 AND paused_at IS NULL",
                &[&org, &auth.actor_user_id],
            )
            .await
            .map_err(db)?
            .map(|row| {
                OrgRole::parse(&row.get::<_, String>("role"))
                    .map_err(|e| StoreError::Corrupt(e.to_string()))
            })
            .transpose()?;
        let ws_role = tx
            .query_opt(
                "SELECT role FROM unpaused_workspace_memberships WHERE org_id = $1 AND workspace_id = $2 AND user_id = $3 AND (expires_at IS NULL OR expires_at > $4)",
                &[&org, &ws, &auth.actor_user_id, &now],
            )
            .await
            .map_err(db)?
            .map(|row| {
                WorkspaceRole::parse(&row.get::<_, String>("role"))
                    .map_err(|e| StoreError::Corrupt(e.to_string()))
            })
            .transpose()?;
        let access = resolve_workspace_access(org_role, ws_role);
        if access.is_none() && org_role.is_none() {
            return Err(StoreError::NotFound);
        }
        let token_scope = if let Some(token_id) = &auth.token_id {
            let row = tx
                .query_opt(
                    &format!("SELECT {TOKEN} FROM team_file_tokens WHERE org_id = $1 AND workspace_id = $2 AND id = $3"),
                    &[&org, &ws, token_id],
                )
                .await
                .map_err(db)?
                .ok_or_else(|| StoreError::Policy("unauthorized".into()))?;
            let token = token_from_row(&row)?;
            if !token.usable(now) {
                return Err(StoreError::Policy("unauthorized".into()));
            }
            let access_ref = access.as_ref().ok_or(StoreError::NotFound)?;
            let cap = token
                .scope
                .effective(Some(access_ref))
                .ok_or(StoreError::NotFound)?;
            if !cap.permits(WorkspaceCapability::Write) {
                return Err(StoreError::Forbidden);
            }
            Some(token.scope)
        } else {
            None
        };
        let actor = TeamFileActorContext {
            user_id: auth.actor_user_id.clone(),
            workspace_capability: access.as_ref().map(|a| a.capability),
            token_scope,
            now,
        };
        let effective = self
            .pg_effective_access_in_tx(tx, org, ws, target_key, live_entry_id, false, &actor)
            .await?;
        if !effective.can_write() {
            return Err(StoreError::Forbidden);
        }
        let policy_row = tx
            .query_opt(
                "SELECT allow_team_files, max_team_file_bytes FROM org_file_sharing_policies WHERE org_id = $1",
                &[&org],
            )
            .await
            .map_err(db)?;
        let (allow_team_files, org_cap): (bool, Option<i64>) = match policy_row {
            Some(row) => (row.get(0), row.get(1)),
            None => (true, None),
        };
        if !allow_team_files {
            return Err(StoreError::Policy("team_files_disabled".into()));
        }
        let cap = org_cap.map_or(auth.deployment_max_file_bytes, |org_limit| {
            org_limit.min(auth.deployment_max_file_bytes)
        });
        if byte_length > cap {
            return Err(StoreError::Policy(format!("too_large:{cap}")));
        }
        let quota: Option<i64> = tx
            .query_opt(
                "SELECT quota_bytes FROM workspace_team_file_settings WHERE org_id = $1 AND workspace_id = $2",
                &[&org, &ws],
            )
            .await
            .map_err(db)?
            .and_then(|row| row.get(0));
        Ok(quota.unwrap_or(auth.default_quota_bytes))
    }
}

#[async_trait]
impl TeamFileStore for PgStore {
    async fn list(&self, query: ListQuery) -> Result<TeamFileListPage, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped_snapshot(&mut client, &query.org_id).await?;
        let (org, ws) = (query.org_id.as_str(), query.workspace_id.as_str());
        let grants = match &query.actor {
            Some(actor) => self.pg_active_grants_for_user(&tx, org, ws, &actor.user_id, actor.now).await?,
            None => Vec::new(),
        };
        let held: Vec<&TeamFileGrant> = grants.iter().collect();
        let prefix = query.prefix.as_ref().map_or("", |prefix| prefix.key.as_str());
        let chain = self.pg_folder_chain_for_key(&tx, org, ws, prefix, true).await?;
        let access = query.actor.as_ref().map(|actor| {
            let chain: Vec<&TeamFileFolder> = chain.iter().collect();
            crate::team_files::resolve_effective_access(actor, &chain, None, &held)
        });
        if access.is_some_and(|access| !access.can_read()) {
            return Err(StoreError::Forbidden);
        }
        let listed = chain.into_iter().find(|folder| folder.path_key == prefix);
        let snapshot_seq = self.team_current_seq(&tx, org, ws).await?;
        let snapshot = snapshot_of(snapshot_seq, query.actor.as_ref(), &held);
        if let Some(page) = unchanged_page(&query, snapshot_seq, &snapshot, access) {
            tx.commit().await.map_err(db)?;
            return Ok(page);
        }
        let prefix_like = query.prefix.as_ref().map(|prefix| like_prefix(&prefix.key));
        let limit = (query.limit + 1) as i64;
        let view = view_name(query.view);
        let cursor_key = query.cursor.as_ref().map(|c| c.key.as_str());
        let cursor_seq = query
            .cursor
            .as_ref()
            .map_or(snapshot_seq, |cursor| cursor.snapshot_seq);
        let depth = query.prefix.as_ref().map_or(0, TeamPath::depth) as i32 + 1;
        let base = query
            .prefix
            .as_ref()
            .map_or_else(String::new, |prefix| format!("{}/", prefix.key));

        // Load persistent direct child folders for enrichment and empty-folder visibility.
        let folder_map: HashMap<String, TeamFileFolder> = if !query.recursive
            && query.view == TeamFileView::All
        {
            let frows = match (&query.prefix, listed.as_ref().map(|folder| &folder.id)) {
                (None, _) => tx
                    .query(
                        &format!(
                            "SELECT {} FROM team_file_folders \
                             WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NULL \
                               AND parent_folder_id IS NULL \
                               AND ($3::text IS NULL OR path_key COLLATE \"C\" > $3::text) \
                             ORDER BY path_key COLLATE \"C\" LIMIT $4",
                            team_files_acl::FOLDER_COLUMNS
                        ),
                        &[&query.org_id, &query.workspace_id, &cursor_key, &limit],
                    )
                    .await
                    .map_err(db)?,
                (Some(_), Some(pid)) => tx
                    .query(
                        &format!(
                            "SELECT {} FROM team_file_folders \
                             WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NULL \
                               AND parent_folder_id = $3 \
                               AND ($4::text IS NULL OR path_key COLLATE \"C\" > $4::text) \
                             ORDER BY path_key COLLATE \"C\" LIMIT $5",
                            team_files_acl::FOLDER_COLUMNS
                        ),
                        &[&query.org_id, &query.workspace_id, pid, &cursor_key, &limit],
                    )
                    .await
                    .map_err(db)?,
                (Some(_), None) => Vec::new(),
            };
            frows
                .iter()
                .map(|r| {
                    let f = team_files_acl::folder_from_row(r);
                    (f.path_key.clone(), f)
                })
                .collect()
        } else {
            HashMap::new()
        };

        let rows = if query.recursive {
            tx.query(
                &format!(
                    "SELECT {ENTRY}, {VERSION} FROM {FROM_ENTRY} \
                     WHERE e.org_id = $1 AND e.workspace_id = $2 AND e.trashed_at IS NULL \
                       AND ($3::text IS NULL OR e.path_key LIKE $3) \
                       AND ($4::text IS NULL OR e.path_key COLLATE \"C\" > $4::text COLLATE \"C\") \
                       AND {} \
                     ORDER BY e.path_key COLLATE \"C\" LIMIT $5",
                    view_filter(6, 7)
                ),
                &[
                    &query.org_id,
                    &query.workspace_id,
                    &prefix_like,
                    &cursor_key,
                    &limit,
                    &view,
                    &query.user_id,
                ],
            )
            .await
            .map_err(db)?
        } else if query.view == TeamFileView::All {
            tx.query(
                &format!(
                    "WITH children AS ( \
                       SELECT e.id AS e_id, e.org_id AS e_org_id, e.workspace_id AS e_workspace_id, \
                              e.folder_id AS e_folder_id, \
                              e.path AS e_path, e.path_key AS e_path_key, e.revision AS e_revision, \
                              e.trashed_at AS e_trashed_at, e.trashed_by_user_id AS e_trashed_by_user_id, \
                              e.created_by_user_id AS e_created_by_user_id, e.updated_by_user_id AS e_updated_by_user_id, \
                              e.created_at AS e_created_at, e.updated_at AS e_updated_at, \
                              e.current_version_id AS e_current_version_id, \
                              $6::text || split_part(e.path_key, '/', $7) AS child_key, \
                              split_part(e.path, '/', $7) AS child_name, \
                              array_to_string((string_to_array(e.path, '/'))[1:$7], '/') AS child_path, \
                              cardinality(string_to_array(e.path_key, '/')) > $7 AS is_folder \
                       FROM team_file_entries e \
                       WHERE e.org_id = $1 AND e.workspace_id = $2 AND e.trashed_at IS NULL \
                         AND ($3::text IS NULL OR e.path_key LIKE $3) \
                         AND (NOT $8::boolean OR cardinality(string_to_array(e.path_key, '/')) > $7)), \
                     deduped AS ( \
                       SELECT DISTINCT ON (child_key COLLATE \"C\") * FROM children \
                       WHERE ($4::text IS NULL OR child_key COLLATE \"C\" > $4::text COLLATE \"C\") \
                       ORDER BY child_key COLLATE \"C\", is_folder, e_path_key COLLATE \"C\" \
                       LIMIT $5) \
                     SELECT d.e_id, d.e_org_id, d.e_workspace_id, d.e_folder_id, d.e_path, d.e_path_key, d.e_revision, \
                            d.e_trashed_at, d.e_trashed_by_user_id, d.e_created_by_user_id, \
                            d.e_updated_by_user_id, d.e_created_at, d.e_updated_at, \
                            d.child_key, d.child_name, d.child_path, d.is_folder, {VERSION} \
                     FROM deduped d \
                     LEFT JOIN team_file_versions v ON NOT d.is_folder AND v.id = d.e_current_version_id \
                     ORDER BY d.child_key COLLATE \"C\""
                ),
                &[
                    &query.org_id,
                    &query.workspace_id,
                    &prefix_like,
                    &cursor_key,
                    &limit,
                    &base,
                    &depth,
                    &query.folders_only,
                ],
            )
            .await
            .map_err(db)?
        } else {
            tx.query(
                &format!(
                    "WITH children AS ( \
                       SELECT {ENTRY}, {VERSION}, \
                              $8::text || split_part(e.path_key, '/', $9) AS child_key, \
                              split_part(e.path, '/', $9) AS child_name, \
                              array_to_string((string_to_array(e.path, '/'))[1:$9], '/') AS child_path, \
                              cardinality(string_to_array(e.path_key, '/')) > $9 AS is_folder \
                       FROM {FROM_ENTRY} \
                       WHERE e.org_id = $1 AND e.workspace_id = $2 AND e.trashed_at IS NULL \
                         AND ($3::text IS NULL OR e.path_key LIKE $3) \
                         AND (NOT $10::boolean OR cardinality(string_to_array(e.path_key, '/')) > $9) \
                         AND {}) \
                     SELECT DISTINCT ON (child_key COLLATE \"C\") * FROM children \
                     WHERE ($4::text IS NULL OR child_key COLLATE \"C\" > $4::text COLLATE \"C\") \
                     ORDER BY child_key COLLATE \"C\", is_folder, e_path_key COLLATE \"C\" LIMIT $5",
                    view_filter(6, 7)
                ),
                &[
                    &query.org_id,
                    &query.workspace_id,
                    &prefix_like,
                    &cursor_key,
                    &limit,
                    &view,
                    &query.user_id,
                    &base,
                    &depth,
                    &query.folders_only,
                ],
            )
            .await
            .map_err(db)?
        };

        let mut reconciled_rows = Vec::new();
        if let Some(cursor) = &query.cursor {
            if snapshot_seq > cursor.snapshot_seq {
                reconciled_rows = if query.recursive {
                    tx.query(
                        &format!(
                            "SELECT {ENTRY}, {VERSION} FROM {FROM_ENTRY} \
                             WHERE e.org_id = $1 AND e.workspace_id = $2 AND e.trashed_at IS NULL \
                               AND e.change_seq > $8 \
                               AND ($3::text IS NULL OR e.path_key LIKE $3) \
                               AND e.path_key COLLATE \"C\" <= $4::text COLLATE \"C\" \
                               AND {} \
                             ORDER BY e.path_key COLLATE \"C\" LIMIT $5",
                            view_filter(6, 7)
                        ),
                        &[
                            &query.org_id,
                            &query.workspace_id,
                            &prefix_like,
                            &cursor.key,
                            &limit,
                            &view,
                            &query.user_id,
                            &cursor.snapshot_seq,
                        ],
                    )
                    .await
                    .map_err(db)?
                } else {
                    tx.query(
                        &format!(
                            "WITH children AS ( \
                               SELECT {ENTRY}, {VERSION}, \
                                      $8::text || split_part(e.path_key, '/', $9) AS child_key, \
                                      split_part(e.path, '/', $9) AS child_name, \
                                      array_to_string((string_to_array(e.path, '/'))[1:$9], '/') AS child_path, \
                                      cardinality(string_to_array(e.path_key, '/')) > $9 AS is_folder \
                               FROM {FROM_ENTRY} \
                               WHERE e.org_id = $1 AND e.workspace_id = $2 AND e.trashed_at IS NULL \
                                 AND e.change_seq > $11 \
                                 AND ($3::text IS NULL OR e.path_key LIKE $3) \
                                 AND (NOT $10::boolean OR cardinality(string_to_array(e.path_key, '/')) > $9) \
                                 AND {}) \
                             SELECT DISTINCT ON (child_key COLLATE \"C\") * FROM children \
                             WHERE child_key COLLATE \"C\" <= $4::text COLLATE \"C\" \
                             ORDER BY child_key COLLATE \"C\", is_folder, e_path_key COLLATE \"C\" LIMIT $5",
                            view_filter(6, 7)
                        ),
                        &[
                            &query.org_id,
                            &query.workspace_id,
                            &prefix_like,
                            &cursor.key,
                            &limit,
                            &view,
                            &query.user_id,
                            &base,
                            &depth,
                            &query.folders_only,
                            &cursor.snapshot_seq,
                        ],
                    )
                    .await
                    .map_err(db)?
                };
            }
        }

        // Load metadata for exactly these two windows. The direct-folder
        // window already carries its own metadata, including for empty folders.
        let mut keys = HashSet::new();
        for row in rows.iter().chain(&reconciled_rows) {
            let folder = !query.recursive && row.get::<_, bool>("is_folder");
            let key: String = row.get(if folder { "child_key" } else { "e_path_key" });
            if query.actor.is_some() {
                keys.extend(ancestor_keys(&key));
            }
            if folder && !folder_map.contains_key(&key) {
                keys.insert(key);
            }
        }
        if let Some(prefix) = &query.prefix {
            if query.actor.is_some() && !folder_map.is_empty() {
                keys.extend(ancestor_keys(&prefix.key));
                keys.insert(prefix.key.clone());
            }
        }
        let ancestors = self
            .pg_folders_for_keys(
                &tx,
                &query.org_id,
                &query.workspace_id,
                &keys.into_iter().collect::<Vec<_>>(),
            )
            .await?;
        let parse_items = |rows: &[Row]| -> Result<Vec<TeamFileListItem>, StoreError> {
            rows.iter()
                .map(|row| {
                    if !query.recursive && row.get::<_, bool>("is_folder") {
                        let name: String = row.get("child_name");
                        let path: String = row.get("child_path");
                        let key = path_key(&path);
                        let meta = folder_map.get(&key).or_else(|| ancestors.get(&key));
                        Ok(TeamFileListItem::Folder {
                            name: meta.map(|f| f.name.clone()).unwrap_or(name),
                            path: meta.map(|f| f.path.clone()).unwrap_or(path),
                            id: meta.map(|f| f.id.clone()),
                            parent_folder_id: meta.and_then(|f| f.parent_folder_id.clone()),
                            revision: meta.map(|f| f.revision),
                            restricted: meta.is_some_and(|f| f.restricted),
                            can_access: None,
                            access: None,
                        })
                    } else {
                        entry_from_row(row).map(|entry| TeamFileListItem::File(Box::new(entry)))
                    }
                })
                .collect()
        };

        let mut changed_before_cursor = parse_items(&reconciled_rows)?;

        // Merge any empty persistent direct child folders (All view, non-recursive).
        let mut merged_map: BTreeMap<String, TeamFileListItem> = BTreeMap::new();
        for item in parse_items(&rows)? {
            merged_map.insert(item.sort_key(), item);
        }
        if !query.recursive && query.view == TeamFileView::All {
            for (fkey, f) in &folder_map {
                if cursor_key.is_some_and(|c| fkey.as_str() <= c) {
                    continue;
                }
                merged_map.entry(fkey.clone()).or_insert_with(|| TeamFileListItem::Folder {
                    name: f.name.clone(),
                    path: f.path.clone(),
                    id: Some(f.id.clone()),
                    parent_folder_id: f.parent_folder_id.clone(),
                    revision: Some(f.revision),
                    restricted: f.restricted,
                    can_access: None,
                    access: None,
                });
            }
        }

        // Limit candidates, not just visible rows. A filtered page still
        // advances over the scanned keys so later windows remain reachable.
        let more = merged_map.len() > query.limit;
        let mut items: Vec<_> = merged_map.into_values().take(query.limit).collect();
        let next_cursor = if more {
            items.last().map(|item| {
                ListCursor {
                    snapshot_seq: cursor_seq,
                    key: item.sort_key(),
                }
                .encode()
            })
        } else {
            None
        };
        if let Some(actor) = &query.actor {
            let grants = GrantsByResource::new(&grants);
            let level = |chain: &[&TeamFileFolder], entry_id: Option<&str>| {
                let near = grants.around(ws, chain, entry_id);
                crate::team_files::resolve_effective_access(actor, chain, entry_id, &near)
            };
            let visible = |item: &mut TeamFileListItem| {
                let key = item.sort_key();
                let mut chain: Vec<_> = ancestor_keys(&key)
                    .iter()
                    .filter_map(|path| ancestors.get(path))
                    .collect();
                match item {
                    TeamFileListItem::File(entry) => {
                        let level = level(&chain, Some(&entry.id));
                        entry.access = Some(level);
                        level.can_read()
                    }
                    TeamFileListItem::Folder { can_access, access, .. } => {
                        if let Some(folder) = folder_map.get(&key).or_else(|| ancestors.get(&key)) {
                            chain.push(folder);
                        }
                        let level = level(&chain, None);
                        *access = Some(level);
                        *can_access = Some(level.can_read());
                        level.can_read() || actor.workspace_capability.is_some()
                    }
                }
            };
            items.retain_mut(visible);
            changed_before_cursor.retain_mut(visible);
        }
        tx.commit().await.map_err(db)?;
        Ok(TeamFileListPage {
            items,
            next_cursor,
            snapshot_seq,
            snapshot,
            changed_before_cursor,
            unchanged: false,
            access,
            folder: listed.map(|folder| TeamFileFolder { access, ..folder }),
        })
    }

    async fn entry(
        &self,
        org_id: &str,
        workspace_id: &str,
        entry_id: &str,
    ) -> Result<TeamFileEntry, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let entry = self
            .team_entry_in(&tx, org_id, workspace_id, entry_id, false)
            .await?;
        tx.commit().await.map_err(db)?;
        entry.ok_or(StoreError::NotFound)
    }

    async fn entry_at(
        &self,
        org_id: &str,
        workspace_id: &str,
        path_key: &str,
    ) -> Result<TeamFileEntry, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let entry = self
            .team_live_at(&tx, org_id, workspace_id, path_key, false)
            .await?;
        tx.commit().await.map_err(db)?;
        entry.ok_or(StoreError::NotFound)
    }

    async fn versions(
        &self,
        org_id: &str,
        workspace_id: &str,
        entry_id: &str,
        cursor: Option<i64>,
        limit: Option<usize>,
    ) -> Result<VersionsPage, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped_snapshot(&mut client, org_id).await?;
        let entry = self
            .team_entry_in(&tx, org_id, workspace_id, entry_id, false)
            .await?
            .ok_or(StoreError::NotFound)?;
        let rows = match limit {
            Some(limit) => {
                let take = (limit + 1) as i64;
                tx.query(
                    &format!(
                        "SELECT {VERSION} FROM team_file_versions v \
                         WHERE v.org_id = $1 AND v.entry_id = $2 \
                           AND ($3::bigint IS NULL OR v.entry_revision < $3) \
                         ORDER BY v.entry_revision DESC LIMIT $4"
                    ),
                    &[&org_id, &entry_id, &cursor, &take],
                )
                .await
                .map_err(db)?
            }
            None => {
                tx.query(
                    &format!(
                        "SELECT {VERSION} FROM team_file_versions v \
                         WHERE v.org_id = $1 AND v.entry_id = $2 \
                           AND ($3::bigint IS NULL OR v.entry_revision < $3) \
                         ORDER BY v.entry_revision DESC"
                    ),
                    &[&org_id, &entry_id, &cursor],
                )
                .await
                .map_err(db)?
            }
        };
        let mut versions: Vec<TeamFileVersion> = rows
            .iter()
            .map(version_from_row)
            .collect::<Result<Vec<_>, _>>()?;
        let next_cursor = match limit {
            Some(limit) if versions.len() > limit => {
                versions.truncate(limit);
                versions.last().map(|v| v.entry_revision.to_string())
            }
            _ => None,
        };
        let version_ids: Vec<&str> = versions.iter().map(|v| v.id.as_str()).collect();
        let pins = if version_ids.is_empty() {
            Vec::new()
        } else {
            tx.query(
                &format!(
                    "SELECT {PIN} FROM team_file_pins WHERE org_id = $1 AND version_id = ANY($2) \
                     ORDER BY created_at, holder_id"
                ),
                &[&org_id, &version_ids],
            )
            .await
            .map_err(db)?
            .iter()
            .map(pin_from_row)
            .collect::<Result<Vec<_>, _>>()?
        };
        tx.commit().await.map_err(db)?;
        let mut pins_by_version: HashMap<String, Vec<TeamFilePin>> = HashMap::new();
        for pin in pins {
            pins_by_version
                .entry(pin.version_id.clone())
                .or_default()
                .push(pin);
        }
        let versions = versions
            .into_iter()
            .map(|version| {
                let current = version.id == entry.current_version.id;
                let pins = pins_by_version.remove(&version.id).unwrap_or_default();
                TeamFileVersionWithPins {
                    current,
                    pins,
                    version,
                }
            })
            .collect();
        Ok(VersionsPage {
            versions,
            next_cursor,
        })
    }

    async fn version(
        &self,
        org_id: &str,
        workspace_id: &str,
        version_id: &str,
    ) -> Result<TeamFileVersion, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                &format!("SELECT {VERSION} FROM team_file_versions v WHERE v.org_id = $1 AND v.workspace_id = $2 AND v.id = $3"),
                &[&org_id, &workspace_id, &version_id],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        row.as_ref()
            .map(version_from_row)
            .transpose()?
            .ok_or(StoreError::NotFound)
    }

    async fn trash(
        &self,
        org_id: &str,
        workspace_id: &str,
        actor: &TeamFileActorContext,
        cursor: Option<(i64, String)>,
        limit: usize,
    ) -> Result<TrashPage, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped_snapshot(&mut client, org_id).await?;
        let (at, id) = match cursor {
            Some((at, id)) => (Some(at), Some(id)),
            None => (None, None),
        };
        let rows = tx
            .query(
                &format!(
                    "SELECT {ENTRY}, {VERSION} FROM {FROM_ENTRY} \
                     WHERE e.org_id = $1 AND e.workspace_id = $2 AND e.trashed_at IS NOT NULL \
                       AND ($3::bigint IS NULL OR e.trashed_at < $3 OR (e.trashed_at = $3 AND e.id COLLATE \"C\" < $4::text COLLATE \"C\")) \
                     ORDER BY e.trashed_at DESC, e.id COLLATE \"C\" DESC LIMIT $5"
                ),
                &[&org_id, &workspace_id, &at, &id, &((limit + 1) as i64)],
            )
            .await
            .map_err(db)?;
        let folder_rows = tx
            .query(
                &format!(
                    "SELECT {} FROM team_file_folders \
                     WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NOT NULL AND purged_at IS NULL \
                       AND ($3::bigint IS NULL OR trashed_at < $3 OR (trashed_at = $3 AND id COLLATE \"C\" < $4::text COLLATE \"C\")) \
                     ORDER BY trashed_at DESC, id COLLATE \"C\" DESC LIMIT $5",
                    team_files_acl::FOLDER_COLUMNS
                ),
                &[&org_id, &workspace_id, &at, &id, &((limit + 1) as i64)],
            )
            .await
            .map_err(db)?;
        let mut items = rows
            .iter()
            .map(entry_from_row)
            .collect::<Result<Vec<_>, _>>()?;
        let mut folders: Vec<TeamFileFolder> = folder_rows
            .iter()
            .map(team_files_acl::folder_from_row)
            .collect();
        let ids: Vec<&str> = items
            .iter()
            .filter_map(|entry| entry.folder_id.as_deref())
            .chain(folders.iter().map(|folder| folder.id.as_str()))
            .collect();
        let above = self.pg_folders_above(&tx, org_id, workspace_id, &ids).await?;
        // Trashed before folders had rows of their own: judged by their paths.
        let keys: Vec<String> = items
            .iter()
            .filter(|entry| entry.folder_id.is_none())
            .flat_map(|entry| ancestor_keys(&entry.path_key))
            .collect();
        let by_path = self.pg_folders_for_keys(&tx, org_id, workspace_id, &keys).await?;
        let grants = self
            .pg_active_grants_for_user(&tx, org_id, workspace_id, &actor.user_id, actor.now)
            .await?;
        let grants = GrantsByResource::new(&grants);
        let level = |chain: &[&TeamFileFolder], entry_id: Option<&str>| {
            let near = grants.around(workspace_id, chain, entry_id);
            crate::team_files::resolve_effective_access(actor, chain, entry_id, &near)
        };
        for entry in &mut items {
            let chain = if entry.folder_id.is_some() {
                team_files_acl::folders_down_to(&above, entry.folder_id.as_deref())
            } else {
                ancestor_keys(&entry.path_key).iter().filter_map(|key| by_path.get(key)).collect()
            };
            entry.access = Some(level(&chain, Some(&entry.id)));
        }
        for folder in &mut folders {
            let chain = team_files_acl::folders_down_to(&above, Some(&folder.id));
            folder.access = Some(level(&chain, None));
        }
        let (items, folders, next_cursor) = cut_trash(items, folders, limit);
        let folders = self.pg_trashed_folders(&tx, org_id, workspace_id, folders).await?;
        tx.commit().await.map_err(db)?;
        Ok(TrashPage { items, folders, next_cursor })
    }

    async fn check_admission(
        &self,
        org_id: &str,
        workspace_id: &str,
        new_entry: bool,
    ) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let requirement = if new_entry {
            Requirement::New
        } else {
            Requirement::Write
        };
        self.team_admit(&tx, org_id, workspace_id, requirement)
            .await?;
        tx.commit().await.map_err(db)?;
        Ok(())
    }

    async fn check_upload(
        &self,
        org_id: &str,
        workspace_id: &str,
        path: &TeamPath,
        precondition: &Precondition,
    ) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let live = self
            .team_live_at(&tx, org_id, workspace_id, &path.key, false)
            .await?;
        check_precondition(precondition, live.as_ref())?;
        if live.is_none() {
            self.team_check_file_place(&tx, org_id, workspace_id, &path.key, None).await?;
        }
        let requirement = if live.is_none() {
            Requirement::New
        } else {
            Requirement::Write
        };
        self.team_admit(&tx, org_id, workspace_id, requirement)
            .await?;
        tx.commit().await.map_err(db)?;
        Ok(())
    }

    async fn record_upload(&self, intent: UploadIntent) -> Result<UploadIntent, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &intent.org_id).await?;
        let (base, must_not_exist, force) = intent.precondition_columns();
        let inserted = tx
            .query_opt(
                &format!(
                    "INSERT INTO team_file_uploads ({INTENT}) \
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NULL,NULL,$15,$15) \
                     ON CONFLICT (upload_id) DO NOTHING RETURNING {INTENT}"
                ),
                &[
                    &intent.upload_id,
                    &intent.org_id,
                    &intent.workspace_id,
                    &intent.path.path,
                    &intent.path.key,
                    &base,
                    &must_not_exist,
                    &force,
                    &intent.method.as_str(),
                    &intent.token_id,
                    &intent.source.host_id,
                    &intent.source.session_id,
                    &intent.source.run_id,
                    &intent.created_by_user_id,
                    &intent.created_at,
                ],
            )
            .await
            .map_err(db)?;
        let stored = match inserted {
            Some(row) => intent_from_row(&row)?,
            None => {
                let row = tx
                    .query_one(
                        &format!("SELECT {INTENT} FROM team_file_uploads WHERE org_id = $1 AND upload_id = $2"),
                        &[&intent.org_id, &intent.upload_id],
                    )
                    .await
                    .map_err(db)?;
                let existing = intent_from_row(&row)?;
                if !existing.same_request(&intent) {
                    return Err(StoreError::Conflict(conflict_body(
                        conflict::UPLOAD_MISMATCH,
                        None,
                    )));
                }
                existing
            }
        };
        tx.commit().await.map_err(db)?;
        Ok(stored)
    }

    async fn upload_intent(
        &self,
        org_id: &str,
        upload_id: &str,
    ) -> Result<UploadIntent, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                &format!(
                    "SELECT {INTENT} FROM team_file_uploads WHERE org_id = $1 AND upload_id = $2"
                ),
                &[&org_id, &upload_id],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        row.as_ref()
            .map(intent_from_row)
            .transpose()?
            .ok_or(StoreError::NotFound)
    }

    async fn commit_upload(&self, commit: CommitUpload) -> Result<Committed, StoreError> {
        let (org, ws) = (commit.org_id.as_str(), commit.workspace_id.as_str());
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        let row = tx
            .query_opt(
                &format!("SELECT {INTENT} FROM team_file_uploads WHERE org_id = $1 AND upload_id = $2 FOR UPDATE"),
                &[&org, &commit.upload_id],
            )
            .await
            .map_err(db)?
            .ok_or(StoreError::NotFound)?;
        let intent = intent_from_row(&row)?;
        if intent.workspace_id != ws {
            return Err(StoreError::NotFound);
        }
        if let Some(version_id) = &intent.committed_version_id {
            let version = tx
                .query_opt(&format!("SELECT {VERSION} FROM team_file_versions v WHERE v.org_id = $1 AND v.id = $2"), &[&org, version_id])
                .await
                .map_err(db)?
                .as_ref()
                .map(version_from_row)
                .transpose()?
                .ok_or(StoreError::NotFound)?;
            let entry = self
                .team_entry_in(&tx, org, ws, &version.entry_id, false)
                .await?
                .ok_or(StoreError::NotFound)?;
            tx.commit().await.map_err(db)?;
            return Ok(Committed { entry, version });
        }
        let target_path = commit.path.as_ref().unwrap_or(&intent.path);
        let effective_precondition = commit.precondition.as_ref().unwrap_or(&intent.precondition);
        self.team_files_lock(&tx, org, ws).await?;
        let live = self
            .team_live_at(&tx, org, ws, &target_path.key, true)
            .await?;
        // Re-check caller standing, restricted-folder/direct-grant ACL, token
        // revocation/expiry, org policy, and fresh workspace quota inside commit.
        let quota_bytes = match &commit.auth {
            Some(auth) => {
                self.team_verify_commit_auth(
                    &tx,
                    org,
                    ws,
                    auth,
                    &target_path.key,
                    live.as_ref().map(|e| e.id.as_str()),
                    commit.object.byte_length,
                    commit.now,
                )
                .await?
            }
            None => commit.quota_bytes,
        };
        check_precondition(effective_precondition, live.as_ref())?;
        let path = match &live {
            Some(entry) => TeamPath {
                path: entry.path.clone(),
                key: entry.path_key.clone(),
            },
            None => {
                self.team_check_file_place(&tx, org, ws, &target_path.key, None).await?;
                self.team_canonical(&tx, org, ws, target_path, target_path.depth() - 1).await?
            }
        };
        let requirement = if live.is_none() {
            Requirement::New
        } else {
            Requirement::Write
        };
        self.team_admit(&tx, org, ws, requirement).await?;
        let used: i64 = tx
            .query_one(
                "SELECT coalesce((SELECT byte_count + reserved_bytes FROM workspace_object_usage \
                 WHERE org_id = $1 AND workspace_id = $2), 0)::bigint",
                &[&org, &ws],
            )
            .await
            .map_err(db)?
            .get(0);
        if used > quota_bytes {
            return Err(StoreError::Policy(QUOTA_EXCEEDED.into()));
        }
        let object = &commit.object;
        let referenced = tx
            .execute(
                "UPDATE objects SET status = 'referenced', updated_at = $4 \
                 WHERE org_id = $1 AND workspace_id = $2 AND id = $3 AND purpose = 'team_file' \
                   AND status = 'stored' AND byte_length = $5 AND sha256 = $6",
                &[
                    &org,
                    &ws,
                    &object.id,
                    &commit.now,
                    &object.byte_length,
                    &object.sha256,
                ],
            )
            .await
            .map_err(db)?;
        if referenced != 1 {
            return Err(StoreError::NotFound);
        }
        let entry_id = live
            .as_ref()
            .map_or_else(|| new_id("tfe_"), |entry| entry.id.clone());
        let version = TeamFileVersion {
            id: new_id("tfv_"),
            entry_id: entry_id.clone(),
            entry_revision: live.as_ref().map_or(1, |entry| entry.revision + 1),
            org_id: org.to_owned(),
            workspace_id: ws.to_owned(),
            object_id: object.id.clone(),
            byte_length: object.byte_length,
            sha256: object.sha256.clone(),
            media_type: object.media_type.clone(),
            uploaded_by_user_id: Some(intent.created_by_user_id.clone()),
            upload_method: intent.method,
            token_id: intent.token_id.clone(),
            source_host_id: intent.source.host_id.clone(),
            source_session_id: intent.source.session_id.clone(),
            source_run_id: intent.source.run_id.clone(),
            promoted_from_version_id: None,
            created_at: commit.now,
        };
        let folder_id = self
            .pg_ensure_folder_chain(&tx, org, ws, &path, Some(&intent.created_by_user_id), commit.now)
            .await?;
        let seq = self.team_bump_seq(&tx, org, ws).await?;
        if live.is_some() {
            self.team_set_current(
                &tx,
                org,
                &entry_id,
                &version.id,
                &intent.created_by_user_id,
                seq,
                commit.now,
            )
            .await?;
        } else {
            tx.execute(
                "INSERT INTO team_file_entries (id, org_id, workspace_id, folder_id, path, path_key, current_version_id, \
                   revision, change_seq, created_by_user_id, updated_by_user_id, created_at, updated_at) \
                 VALUES ($1,$2,$3,$10,$4,$5,$6,1,$7,$8,$8,$9,$9)",
                &[
                    &entry_id,
                    &org,
                    &ws,
                    &path.path,
                    &path.key,
                    &version.id,
                    &seq,
                    &intent.created_by_user_id,
                    &commit.now,
                    &folder_id,
                ],
            )
            .await
            .map_err(db)?;
        }
        self.team_insert_version(&tx, &version).await?;
        // Keep original reservation path & precondition immutable.
        tx.execute(
            "UPDATE team_file_uploads SET committed_version_id = $3, committed_path = $4, updated_at = $5 \
             WHERE org_id = $1 AND upload_id = $2",
            &[&org, &intent.upload_id, &version.id, &path.path, &commit.now],
        )
        .await
        .map_err(db)?;
        let entry = self
            .team_entry_in(&tx, org, ws, &entry_id, false)
            .await?
            .ok_or_else(|| StoreError::Corrupt("committed team file vanished".into()))?;
        tx.commit().await.map_err(db)?;
        Ok(Committed { entry, version })
    }

    async fn promote(&self, input: PromoteVersion) -> Result<Committed, StoreError> {
        let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        self.team_files_lock(&tx, org, ws).await?;
        let entry = self
            .team_entry_in(&tx, org, ws, &input.entry_id, true)
            .await?
            .ok_or(StoreError::NotFound)?;
        if entry.trashed_at.is_some() {
            return Err(conflict_error(TRASHED, Some(&entry)));
        }
        let source = tx
            .query_opt(
                &format!("SELECT {VERSION} FROM team_file_versions v WHERE v.org_id = $1 AND v.entry_id = $2 AND v.id = $3"),
                &[&org, &entry.id, &input.version_id],
            )
            .await
            .map_err(db)?
            .as_ref()
            .map(version_from_row)
            .transpose()?
            .ok_or(StoreError::NotFound)?;
        if let Some(base) = &input.base_version_id {
            check_precondition(&Precondition::BaseVersion(base.clone()), Some(&entry))?;
        }
        self.team_admit(&tx, org, ws, Requirement::Write).await?;
        let version = TeamFileVersion {
            id: new_id("tfv_"),
            entry_revision: entry.revision + 1,
            uploaded_by_user_id: Some(input.actor_user_id.clone()),
            upload_method: input.method,
            token_id: input.token_id.clone(),
            source_host_id: None,
            source_session_id: None,
            source_run_id: None,
            promoted_from_version_id: Some(source.id.clone()),
            created_at: input.now,
            ..source
        };
        self.team_insert_version(&tx, &version).await?;
        let seq = self.team_bump_seq(&tx, org, ws).await?;
        self.team_set_current(
            &tx,
            org,
            &entry.id,
            &version.id,
            &input.actor_user_id,
            seq,
            input.now,
        )
        .await?;
        let entry = self
            .team_entry_in(&tx, org, ws, &entry.id, false)
            .await?
            .ok_or_else(|| StoreError::Corrupt("promoted team file vanished".into()))?;
        tx.commit().await.map_err(db)?;
        Ok(Committed { entry, version })
    }

    async fn move_entry(&self, input: MoveEntry) -> Result<TeamFileEntry, StoreError> {
        let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        self.team_files_lock(&tx, org, ws).await?;
        let entry = self
            .team_entry_in(&tx, org, ws, &input.entry_id, true)
            .await?
            .ok_or(StoreError::NotFound)?;
        if entry.trashed_at.is_some() {
            return Err(conflict_error(TRASHED, Some(&entry)));
        }
        check_revision(&entry, input.base_revision)?;
        if input.to.key != entry.path_key {
            if let Some(occupant) = self
                .team_live_at(&tx, org, ws, &input.to.key, false)
                .await?
            {
                return Err(conflict_error(conflict::PATH_OCCUPIED, Some(&occupant)));
            }
            self.team_check_file_place(&tx, org, ws, &input.to.key, Some(&entry.id)).await?;
        }
        let to = self.team_canonical(&tx, org, ws, &input.to, input.to.depth() - 1).await?;
        if to.path == entry.path {
            tx.commit().await.map_err(db)?;
            return Ok(entry);
        }
        self.team_admit(&tx, org, ws, Requirement::Write).await?;
        let folder_id = self
            .pg_ensure_folder_chain(&tx, org, ws, &to, Some(&input.actor_user_id), input.now)
            .await?;
        let seq = self.team_bump_seq(&tx, org, ws).await?;
        tx.execute(
            "UPDATE team_file_entries SET folder_id = $8, path = $3, path_key = $4, revision = revision + 1, \
               change_seq = $7, updated_by_user_id = $5, updated_at = $6 WHERE org_id = $1 AND id = $2",
            &[
                &org,
                &entry.id,
                &to.path,
                &to.key,
                &input.actor_user_id,
                &input.now,
                &seq,
                &folder_id,
            ],
        )
        .await
        .map_err(db)?;
        let entry = self
            .team_entry_in(&tx, org, ws, &entry.id, false)
            .await?
            .ok_or_else(|| StoreError::Corrupt("moved team file vanished".into()))?;
        tx.commit().await.map_err(db)?;
        Ok(entry)
    }

    async fn move_folder(&self, input: MoveFolder) -> Result<FolderMoved, StoreError> {
        let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
        if is_inside(&input.to.key, &input.from.key) {
            return Err(StoreError::Conflict(conflict_body(
                conflict::INTO_ITSELF,
                None,
            )));
        }
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        self.team_files_lock(&tx, org, ws).await?;
        let (from, to) = (&input.from, &input.to);
        let mut newest: Option<i64> = None;
        let mut moved: Vec<Placed> = Vec::new();
        for row in tx
            .query(
                "SELECT id, path, path_key, change_seq FROM team_file_entries \
                 WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NULL AND path_key LIKE $3 \
                 ORDER BY path_key COLLATE \"C\" FOR UPDATE",
                &[&org, &ws, &like_prefix(&from.key)],
            )
            .await
            .map_err(db)?
        {
            newest = newest.max(Some(row.get("change_seq")));
            moved.push(team_files_acl::placed_from_row(&row));
        }
        let moving_folders = self.team_folders_from(&tx, org, ws, &from.key, &[]).await?;
        if moved.is_empty() && moving_folders.is_empty() {
            return Err(StoreError::NotFound);
        }
        if input.base_seq.is_some_and(|base| newest > Some(base)) {
            return Err(conflict_error(conflict::FOLDER_CHANGED, None));
        }
        let moved_ids: Vec<&str> = moved.iter().map(|(id, _)| id.as_str()).collect();
        let mut blockers = to.ancestor_keys();
        blockers.push(to.key.clone());
        if let Some(occupant) = tx
            .query_opt(
                &format!(
                    "SELECT {ENTRY}, {VERSION} FROM {FROM_ENTRY} \
                     WHERE e.org_id = $1 AND e.workspace_id = $2 AND e.trashed_at IS NULL \
                       AND e.id <> ALL($3) AND e.path_key = ANY($4) LIMIT 1"
                ),
                &[&org, &ws, &moved_ids, &blockers],
            )
            .await
            .map_err(db)?
        {
            return Err(conflict_error(
                conflict::FOLDER_CLASH,
                Some(&entry_from_row(&occupant)?),
            ));
        }
        let to = self.team_canonical(&tx, org, ws, to, levels_to_respell(from, to)).await?;
        // Paths only: a version is read for the file a refusal names.
        let staying: Vec<Placed> = tx
            .query(
                "SELECT id, path, path_key FROM team_file_entries \
                 WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NULL \
                   AND id <> ALL($3) AND path_key LIKE $4 \
                 ORDER BY path_key COLLATE \"C\"",
                &[&org, &ws, &moved_ids, &like_prefix(&to.key)],
            )
            .await
            .map_err(db)?
            .iter()
            .map(team_files_acl::placed_from_row)
            .collect();
        let moving_ids: Vec<&str> = moving_folders.iter().map(|(id, _)| id.as_str()).collect();
        let staying_folders = self.team_folders_from(&tx, org, ws, &to.key, &moving_ids).await?;
        let plan = match plan_folder_move(
            rebase_all(&moved, from, &to)?,
            rebase_all(&moving_folders, from, &to)?,
            &staying,
            &staying_folders,
        ) {
            Ok(plan) => plan,
            Err((reason, occupant)) => {
                let occupant = match occupant {
                    Some(id) => self.team_entry_in(&tx, org, ws, &id, false).await?,
                    None => None,
                };
                return Err(conflict_error(reason, occupant.as_ref()));
            }
        };
        self.team_admit(&tx, org, ws, Requirement::Write).await?;
        let seq = self.team_bump_seq(&tx, org, ws).await?;
        if !plan.merged.is_empty() {
            let (gone, met): (Vec<&str>, Vec<&str>) =
                plan.merged.iter().map(|(gone, met)| (gone.as_str(), met.as_str())).unzip();
            // What is in the Trash was in these folders too, and goes with them.
            for sql in [
                "UPDATE team_file_folders c SET parent_folder_id = m.met FROM unnest($2::text[], $3::text[]) AS m(gone, met) \
                 WHERE c.org_id = $1 AND c.parent_folder_id = m.gone",
                "UPDATE team_file_entries e SET folder_id = m.met FROM unnest($2::text[], $3::text[]) AS m(gone, met) \
                 WHERE e.org_id = $1 AND e.folder_id = m.gone",
            ] {
                tx.execute(sql, &[&org, &gone, &met]).await.map_err(db)?;
            }
            tx.execute("DELETE FROM team_file_folders WHERE org_id = $1 AND id = ANY($2)", &[&org, &gone])
                .await
                .map_err(db)?;
        }
        if is_inside(&from.key, &to.key) {
            // The live-path indexes are checked row by row, so a move whose new
            // paths overlap its old ones would trip them halfway: park every key
            // on a placeholder first.
            for (table, ids) in [("team_file_entries", &moved_ids), ("team_file_folders", &moving_ids)] {
                tx.execute(
                    &format!("UPDATE {table} SET path_key = '#moving/' || id WHERE org_id = $1 AND id = ANY($2)"),
                    &[&org, ids],
                )
                .await
                .map_err(db)?;
            }
        }
        let parent_id = self
            .pg_ensure_folder_chain(&tx, org, ws, &to, Some(&input.actor_user_id), input.now)
            .await?;
        let root = plan.folders.iter().find(|(_, path)| path.key == to.key);
        let parent = root.map(|(id, _)| (id.as_str(), parent_id.as_deref()));
        self.pg_put_folders(&tx, org, &plan.folders, parent, &input.actor_user_id, input.now).await?;
        self.pg_put_entries(&tx, org, &plan.entries, seq, &input.actor_user_id, input.now).await?;
        tx.commit().await.map_err(db)?;
        Ok(FolderMoved {
            path: to.path,
            moved: plan.entries.len() as u64,
        })
    }

    async fn trash_entry(
        &self,
        org_id: &str,
        workspace_id: &str,
        entry_id: &str,
        base_revision: Option<i64>,
        actor_user_id: &str,
        now: i64,
    ) -> Result<TeamFileEntry, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let entry = self
            .team_entry_in(&tx, org_id, workspace_id, entry_id, true)
            .await?
            .ok_or(StoreError::NotFound)?;
        check_revision(&entry, base_revision)?;
        if entry.trashed_at.is_some() {
            tx.commit().await.map_err(db)?;
            return Ok(entry);
        }
        self.team_admit(&tx, org_id, workspace_id, Requirement::Unfrozen).await?;
        let seq = self.team_bump_seq(&tx, org_id, workspace_id).await?;
        tx.execute(
            "UPDATE team_file_entries SET trashed_at = $3, trashed_by_user_id = $4, revision = revision + 1, \
               change_seq = $5, updated_by_user_id = $4, updated_at = $3 WHERE org_id = $1 AND id = $2",
            &[&org_id, &entry_id, &now, &actor_user_id, &seq],
        )
        .await
        .map_err(db)?;
        let entry = self
            .team_entry_in(&tx, org_id, workspace_id, entry_id, false)
            .await?
            .ok_or_else(|| StoreError::Corrupt("trashed team file vanished".into()))?;
        tx.commit().await.map_err(db)?;
        Ok(entry)
    }

    async fn trash_folder(
        &self,
        org_id: &str,
        workspace_id: &str,
        folder: &TeamPath,
        base_seq: Option<i64>,
        actor_user_id: &str,
        now: i64,
    ) -> Result<FolderTrashed, StoreError> {
        if let Some(existing) = self.pg_folder_at(org_id, workspace_id, &folder.key).await? {
            return self
                .pg_trash_folder_by_id(TrashFolderById {
                    org_id: org_id.to_owned(),
                    workspace_id: workspace_id.to_owned(),
                    folder_id: existing.id,
                    base_revision: None,
                    base_seq,
                    actor_user_id: actor_user_id.to_owned(),
                    now,
                })
                .await;
        }
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        self.team_files_lock(&tx, org_id, workspace_id).await?;
        let rows: Vec<(String, i64)> = tx
            .query(
                "SELECT id, change_seq FROM team_file_entries \
                 WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NULL AND path_key LIKE $3 \
                 ORDER BY path_key COLLATE \"C\" FOR UPDATE",
                &[&org_id, &workspace_id, &like_prefix(&folder.key)],
            )
            .await
            .map_err(db)?
            .iter()
            .map(|row| (row.get("id"), row.get("change_seq")))
            .collect();
        if rows.is_empty() {
            return Err(StoreError::NotFound);
        }
        if let Some(base) = base_seq {
            if rows.iter().any(|(_, seq)| *seq > base) {
                return Err(conflict_error(conflict::FOLDER_CHANGED, None));
            }
        }
        self.team_admit(&tx, org_id, workspace_id, Requirement::Unfrozen).await?;
        let entry_ids: Vec<String> = rows.into_iter().map(|(id, _)| id).collect();
        let seq = self.team_bump_seq(&tx, org_id, workspace_id).await?;
        tx.execute(
            "UPDATE team_file_entries SET trashed_at = $3, trashed_by_user_id = $4, revision = revision + 1, \
               change_seq = $5, updated_by_user_id = $4, updated_at = $3 \
             WHERE org_id = $1 AND id = ANY($2)",
            &[&org_id, &entry_ids, &now, &actor_user_id, &seq],
        )
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(FolderTrashed {
            trashed: entry_ids.len() as u64,
            entry_ids,
            folder_id: None,
            trash_batch_id: None,
        })
    }

    async fn restore(&self, input: RestoreEntry) -> Result<TeamFileEntry, StoreError> {
        let RestoreEntry { to, base_revision, now, .. } = input;
        let (org_id, workspace_id, entry_id) = (input.org_id.as_str(), input.workspace_id.as_str(), input.entry_id.as_str());
        let actor_user_id = input.actor_user_id.as_str();
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        self.team_files_lock(&tx, org_id, workspace_id).await?;
        let entry = self
            .team_entry_in(&tx, org_id, workspace_id, entry_id, true)
            .await?
            .ok_or(StoreError::NotFound)?;
        check_revision(&entry, base_revision)?;
        if entry.trashed_at.is_none() {
            tx.commit().await.map_err(db)?;
            return Ok(entry);
        }
        let target = to.unwrap_or_else(|| TeamPath {
            path: entry.path.clone(),
            key: entry.path_key.clone(),
        });
        if let Some(occupant) = self
            .team_live_at(&tx, org_id, workspace_id, &target.key, false)
            .await?
        {
            return Err(conflict_error(conflict::PATH_OCCUPIED, Some(&occupant)));
        }
        self.team_check_file_place(&tx, org_id, workspace_id, &target.key, None).await?;
        let target = self.team_canonical(&tx, org_id, workspace_id, &target, target.depth() - 1).await?;
        self.team_admit(&tx, org_id, workspace_id, Requirement::Write)
            .await?;
        let folder_id = self
            .pg_ensure_folder_chain(&tx, org_id, workspace_id, &target, Some(actor_user_id), now)
            .await?;
        let seq = self.team_bump_seq(&tx, org_id, workspace_id).await?;
        tx.execute(
            "UPDATE team_file_entries SET folder_id = $8, trashed_at = NULL, trashed_by_user_id = NULL, \
               trash_batch_id = NULL, path = $3, path_key = $4, \
               revision = revision + 1, change_seq = $7, updated_by_user_id = $5, updated_at = $6 \
             WHERE org_id = $1 AND id = $2",
            &[
                &org_id,
                &entry_id,
                &target.path,
                &target.key,
                &actor_user_id,
                &now,
                &seq,
                &folder_id,
            ],
        )
        .await
        .map_err(db)?;
        let entry = self
            .team_entry_in(&tx, org_id, workspace_id, entry_id, false)
            .await?
            .ok_or_else(|| StoreError::Corrupt("restored team file vanished".into()))?;
        tx.commit().await.map_err(db)?;
        Ok(entry)
    }

    async fn purge(
        &self,
        org_id: &str,
        workspace_id: &str,
        entry_id: &str,
        base_revision: Option<i64>,
        audit: Option<AuditContext>,
    ) -> Result<TeamFileEntry, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        self.team_files_lock(&tx, org_id, workspace_id).await?;
        let entry = self
            .team_entry_in(&tx, org_id, workspace_id, entry_id, true)
            .await?
            .ok_or(StoreError::NotFound)?;
        if entry.trashed_at.is_none() {
            return Err(conflict_error(conflict::NOT_TRASHED, Some(&entry)));
        }
        check_revision(&entry, base_revision)?;
        // Lock versions FOR UPDATE to serialize against concurrent `pin()`
        // (`FOR SHARE`), preventing NO ACTION FK violations from becoming 500s.
        tx.execute(
            "SELECT 1 FROM team_file_versions WHERE org_id = $1 AND entry_id = $2 ORDER BY id FOR UPDATE",
            &[&org_id, &entry_id],
        )
        .await
        .map_err(db)?;
        if self.team_entry_pinned(&tx, org_id, entry_id).await? {
            return Err(conflict_error(conflict::PINNED, Some(&entry)));
        }
        self.team_admit(&tx, org_id, workspace_id, Requirement::Unfrozen).await?;
        tx.execute(
            "DELETE FROM team_file_entries WHERE org_id = $1 AND id = $2 AND trashed_at IS NOT NULL",
            &[&org_id, &entry_id],
        )
        .await
        .map_err(db)?;
        self.team_bump_seq(&tx, org_id, workspace_id).await?;
        if let Some(ctx) = audit {
            let event = make_audit_event(
                &ctx,
                org_id,
                workspace_id,
                "workspace.teamFiles.purge",
                serde_json::json!({
                    "resourceType": "team_file",
                    "resourceId": entry.id,
                    "path": entry.path,
                }),
            );
            insert_authorization_audit(&tx, &event).await?;
        }
        tx.commit().await.map_err(db)?;
        Ok(entry)
    }

    async fn trash_summary(&self, org_id: &str, workspace_id: &str, now: i64) -> Result<TrashSummary, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_one(
                &format!(
                    "WITH trashed AS ( \
                       SELECT e.trashed_at, {PINNED} AS pinned FROM team_file_entries e \
                       WHERE e.org_id = $1 AND e.workspace_id = $2 AND e.trashed_at IS NOT NULL), \
                     files AS ( \
                       SELECT count(*) AS files, count(*) FILTER (WHERE pinned) AS pinned, max(trashed_at) AS newest \
                       FROM trashed), \
                     folders AS ( \
                       SELECT count(*) AS folders, max(trashed_at) AS newest FROM team_file_folders \
                       WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NOT NULL AND purged_at IS NULL) \
                     SELECT files.files, files.pinned, folders.folders, greatest(files.newest, folders.newest) AS newest \
                     FROM files, folders"
                ),
                &[&org_id, &workspace_id],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(TrashSummary {
            files: row.get("files"),
            folders: row.get("folders"),
            pinned: row.get("pinned"),
            as_of: row.get::<_, Option<i64>>("newest").unwrap_or(now),
        })
    }

    async fn empty_trash(
        &self,
        org_id: &str,
        workspace_id: &str,
        trashed_before: i64,
        audit: Option<AuditContext>,
    ) -> Result<EmptiedTrash, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        self.team_files_lock(&tx, org_id, workspace_id).await?;
        self.team_admit(&tx, org_id, workspace_id, Requirement::Unfrozen).await?;
        let skipped: i64 = tx
            .query_one(
                &format!(
                    "SELECT count(*) FROM team_file_entries e WHERE e.org_id = $1 AND e.workspace_id = $2 \
                     AND e.trashed_at <= $3 AND {PINNED}"
                ),
                &[&org_id, &workspace_id, &trashed_before],
            )
            .await
            .map_err(db)?
            .get(0);
        let purged = tx
            .execute(
                &format!(
                    "DELETE FROM team_file_entries e WHERE e.org_id = $1 AND e.workspace_id = $2 \
                     AND e.trashed_at <= $3 AND NOT {PINNED}"
                ),
                &[&org_id, &workspace_id, &trashed_before],
            )
            .await
            .map_err(db)?;
        // A folder stays for what is still in it, however deep.
        let folders = tx
            .query_one(
                "WITH RECURSIVE held AS ( \
                   SELECT inside.id FROM ( \
                     SELECT e.folder_id AS id FROM team_file_entries e \
                     WHERE e.org_id = $1 AND e.workspace_id = $2 AND e.trashed_at IS NOT NULL \
                     UNION ALL \
                     SELECT later.parent_folder_id FROM team_file_folders later \
                     WHERE later.org_id = $1 AND later.workspace_id = $2 AND later.trashed_at > $3) inside \
                   WHERE inside.id IS NOT NULL \
                   UNION \
                   SELECT f.parent_folder_id FROM held JOIN team_file_folders f ON f.org_id = $1 AND f.id = held.id \
                   WHERE f.parent_folder_id IS NOT NULL), \
                 gone AS ( \
                   DELETE FROM team_file_folders f \
                   WHERE f.org_id = $1 AND f.workspace_id = $2 AND f.trashed_at <= $3 \
                     AND NOT EXISTS (SELECT 1 FROM held WHERE held.id = f.id) \
                   RETURNING f.purged_at) \
                 SELECT count(*) AS removed, count(*) FILTER (WHERE purged_at IS NULL) AS shown FROM gone",
                &[&org_id, &workspace_id, &trashed_before],
            )
            .await
            .map_err(db)?;
        if purged > 0 || folders.get::<_, i64>("removed") > 0 {
            self.team_bump_seq(&tx, org_id, workspace_id).await?;
        }
        let emptied = EmptiedTrash {
            purged,
            purged_folders: folders.get::<_, i64>("shown") as u64,
            skipped_pinned: skipped as u64,
        };
        if let Some(ctx) = audit {
            let event = make_audit_event(
                &ctx,
                org_id,
                workspace_id,
                "workspace.teamFiles.emptyTrash",
                emptied.audit_source(trashed_before),
            );
            insert_authorization_audit(&tx, &event).await?;
        }
        tx.commit().await.map_err(db)?;
        Ok(emptied)
    }

    async fn settings(
        &self,
        org_id: &str,
        workspace_id: &str,
    ) -> Result<TeamFileSettingsRow, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                &format!("SELECT {SETTINGS} FROM workspace_team_file_settings WHERE org_id = $1 AND workspace_id = $2"),
                &[&org_id, &workspace_id],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        row.as_ref()
            .map(settings_from_row)
            .transpose()
            .map(|settings| settings.unwrap_or_else(TeamFileSettingsRow::unset))
    }

    async fn put_settings(&self, input: PutSettings) -> Result<TeamFileSettingsRow, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &input.org_id).await?;
        let current = tx
            .query_opt(
                &format!(
                    "SELECT {SETTINGS} FROM workspace_team_file_settings \
                     WHERE org_id = $1 AND workspace_id = $2 FOR UPDATE"
                ),
                &[&input.org_id, &input.workspace_id],
            )
            .await
            .map_err(db)?
            .as_ref()
            .map(settings_from_row)
            .transpose()?
            .unwrap_or_else(TeamFileSettingsRow::unset);
        if current.revision != input.base_revision {
            return Err(settings_conflict(&current));
        }
        self.team_admit(&tx, &input.org_id, &input.workspace_id, Requirement::Write)
            .await?;
        // Two first saves race on the primary key: the loser updates nothing
        // and reads as a conflict below.
        let row = tx
            .query_opt(
                &format!(
                    "INSERT INTO workspace_team_file_settings (org_id, workspace_id, {SETTINGS}) \
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
                     ON CONFLICT (org_id, workspace_id) DO UPDATE SET \
                       quota_bytes = EXCLUDED.quota_bytes, retention_mode = EXCLUDED.retention_mode, \
                       retention_value = EXCLUDED.retention_value, revision = EXCLUDED.revision, \
                       updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = EXCLUDED.updated_at \
                     WHERE workspace_team_file_settings.revision = $9 \
                     RETURNING {SETTINGS}"
                ),
                &[
                    &input.org_id,
                    &input.workspace_id,
                    &input.quota_bytes,
                    &input.retention.mode(),
                    &input.retention.value(),
                    &(input.base_revision + 1),
                    &input.actor_user_id,
                    &input.now,
                    &input.base_revision,
                ],
            )
            .await
            .map_err(db)?;
        let Some(row) = row else {
            let winner = tx
                .query_one(
                    &format!("SELECT {SETTINGS} FROM workspace_team_file_settings WHERE org_id = $1 AND workspace_id = $2"),
                    &[&input.org_id, &input.workspace_id],
                )
                .await
                .map_err(db)?;
            return Err(settings_conflict(&settings_from_row(&winner)?));
        };
        let saved = settings_from_row(&row)?;
        if let Some(ctx) = input.audit {
            let event = make_audit_event(
                &ctx,
                &input.org_id,
                &input.workspace_id,
                "workspace.teamFiles.settings.update",
                serde_json::json!({
                    "resourceType": "team_file_settings",
                    "revision": saved.revision,
                    "before": {
                        "quotaBytes": current.quota_bytes,
                        "retentionMode": current.retention.mode(),
                        "retentionValue": current.retention.value(),
                    },
                    "after": {
                        "quotaBytes": saved.quota_bytes,
                        "retentionMode": saved.retention.mode(),
                        "retentionValue": saved.retention.value(),
                    },
                }),
            );
            insert_authorization_audit(&tx, &event).await?;
        }
        tx.commit().await.map_err(db)?;
        Ok(saved)
    }

    async fn pin(&self, input: NewPin) -> Result<TeamFilePin, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &input.org_id).await?;
        let exists = tx
            .query_opt(
                "SELECT 1 FROM team_file_versions WHERE org_id = $1 AND workspace_id = $2 AND id = $3 FOR SHARE",
                &[&input.org_id, &input.workspace_id, &input.version_id],
            )
            .await
            .map_err(db)?
            .is_some();
        if !exists {
            return Err(StoreError::NotFound);
        }
        self.team_admit(&tx, &input.org_id, &input.workspace_id, Requirement::Write)
            .await?;
        // Renewal: only the pin's maker moves its lease, and never earlier.
        tx.execute(
            "INSERT INTO team_file_pins (org_id, workspace_id, version_id, holder_kind, holder_id, created_by_user_id, created_at, expires_at) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (version_id, holder_kind, holder_id) DO UPDATE \
             SET expires_at = greatest(team_file_pins.expires_at, excluded.expires_at) \
             WHERE team_file_pins.created_by_user_id IS NOT DISTINCT FROM excluded.created_by_user_id",
            &[
                &input.org_id,
                &input.workspace_id,
                &input.version_id,
                &input.holder_kind.as_str(),
                &input.holder_id,
                &input.actor_user_id,
                &input.now,
                &input.expires_at,
            ],
        )
        .await
        .map_err(db)?;
        let row = tx
            .query_one(
                &format!(
                    "SELECT {PIN} FROM team_file_pins WHERE org_id = $1 AND version_id = $2 \
                     AND holder_kind = $3 AND holder_id = $4"
                ),
                &[
                    &input.org_id,
                    &input.version_id,
                    &input.holder_kind.as_str(),
                    &input.holder_id,
                ],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        pin_from_row(&row)
    }

    async fn unpin(
        &self,
        org_id: &str,
        workspace_id: &str,
        version_id: &str,
        holder_kind: PinHolderKind,
        holder_id: &str,
        only_created_by: Option<&str>,
    ) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                &format!(
                    "SELECT {PIN} FROM team_file_pins WHERE org_id = $1 AND workspace_id = $2 AND version_id = $3 \
                     AND holder_kind = $4 AND holder_id = $5 FOR UPDATE"
                ),
                &[&org_id, &workspace_id, &version_id, &holder_kind.as_str(), &holder_id],
            )
            .await
            .map_err(db)?
            .ok_or(StoreError::NotFound)?;
        let pin = pin_from_row(&row)?;
        if only_created_by.is_some_and(|user| pin.created_by_user_id.as_deref() != Some(user)) {
            return Err(StoreError::Forbidden);
        }
        tx.execute(
            "DELETE FROM team_file_pins WHERE org_id = $1 AND version_id = $2 AND holder_kind = $3 AND holder_id = $4",
            &[&org_id, &version_id, &holder_kind.as_str(), &holder_id],
        )
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(())
    }

    async fn issue_token(&self, input: NewToken) -> Result<TeamFileToken, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, &input.org_id).await?;
        if let Some(idem) = input.idempotency_key.as_deref() {
            if let Some(existing) = tx
                .query_opt(
                    &format!(
                        "SELECT {TOKEN} FROM team_file_tokens \
                         WHERE org_id = $1 AND workspace_id = $2 AND issued_by_user_id = $3 AND idempotency_key = $4"
                    ),
                    &[&input.org_id, &input.workspace_id, &input.issued_by_user_id, &idem],
                )
                .await
                .map_err(db)?
            {
                let token = token_from_row(&existing)?;
                return Err(StoreError::Conflict(serde_json::json!({
                    "reason": conflict::TOKEN_ALREADY_ISSUED,
                    "token": token,
                })));
            }
        }
        self.team_admit(&tx, &input.org_id, &input.workspace_id, Requirement::Write)
            .await?;
        let inserted = tx
            .query_opt(
                &format!(
                    "INSERT INTO team_file_tokens (id, org_id, workspace_id, issued_by_user_id, name, scope, \
                       token_hash, idempotency_key, expires_at, created_at) \
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) \
                     ON CONFLICT (org_id, workspace_id, issued_by_user_id, idempotency_key) \
                     WHERE idempotency_key IS NOT NULL DO NOTHING \
                     RETURNING {TOKEN}"
                ),
                &[
                    &input.id,
                    &input.org_id,
                    &input.workspace_id,
                    &input.issued_by_user_id,
                    &input.name,
                    &input.scope.as_str(),
                    &input.token_hash,
                    &input.idempotency_key,
                    &input.expires_at,
                    &input.now,
                ],
            )
            .await
            .map_err(db)?;
        let Some(row) = inserted else {
            let existing = tx
                .query_one(
                    &format!(
                        "SELECT {TOKEN} FROM team_file_tokens \
                         WHERE org_id = $1 AND workspace_id = $2 AND issued_by_user_id = $3 AND idempotency_key = $4"
                    ),
                    &[
                        &input.org_id,
                        &input.workspace_id,
                        &input.issued_by_user_id,
                        &input.idempotency_key,
                    ],
                )
                .await
                .map_err(db)?;
            let token = token_from_row(&existing)?;
            return Err(StoreError::Conflict(serde_json::json!({
                "reason": conflict::TOKEN_ALREADY_ISSUED,
                "token": token,
            })));
        };
        let token = token_from_row(&row)?;
        if let Some(ctx) = input.audit {
            let event = make_audit_event(
                &ctx,
                &input.org_id,
                &input.workspace_id,
                "workspace.teamFiles.token.issue",
                serde_json::json!({
                    "resourceType": "team_file_token",
                    "resourceId": token.id,
                    "scope": token.scope,
                    "expiresAt": token.expires_at,
                }),
            );
            insert_authorization_audit(&tx, &event).await?;
        }
        tx.commit().await.map_err(db)?;
        Ok(token)
    }

    async fn tokens(
        &self,
        org_id: &str,
        workspace_id: &str,
        issued_by: Option<&str>,
    ) -> Result<Vec<TeamFileToken>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let rows = tx
            .query(
                &format!(
                    "SELECT {TOKEN} FROM team_file_tokens WHERE org_id = $1 AND workspace_id = $2 \
                     AND ($3::text IS NULL OR issued_by_user_id = $3) \
                     ORDER BY created_at DESC, id COLLATE \"C\" DESC"
                ),
                &[&org_id, &workspace_id, &issued_by],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        rows.iter().map(token_from_row).collect()
    }

    async fn revoke_token(
        &self,
        org_id: &str,
        workspace_id: &str,
        token_id: &str,
        actor_user_id: &str,
        only_issued_by: Option<&str>,
        now: i64,
        audit: Option<AuditContext>,
    ) -> Result<TeamFileToken, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let existing = tx
            .query_opt(
                &format!(
                    "SELECT {TOKEN} FROM team_file_tokens \
                     WHERE org_id = $1 AND workspace_id = $2 AND id = $3 \
                       AND ($4::text IS NULL OR issued_by_user_id = $4) FOR UPDATE"
                ),
                &[&org_id, &workspace_id, &token_id, &only_issued_by],
            )
            .await
            .map_err(db)?
            .ok_or(StoreError::NotFound)?;
        let before = token_from_row(&existing)?;
        if before.revoked_at.is_some() {
            tx.commit().await.map_err(db)?;
            return Ok(before);
        }
        let row = tx
            .query_one(
                &format!(
                    "UPDATE team_file_tokens SET revoked_at = $4, revoked_by_user_id = $5 \
                     WHERE org_id = $1 AND workspace_id = $2 AND id = $3 RETURNING {TOKEN}"
                ),
                &[&org_id, &workspace_id, &token_id, &now, &actor_user_id],
            )
            .await
            .map_err(db)?;
        let token = token_from_row(&row)?;
        if let Some(ctx) = audit {
            let event = make_audit_event(
                &ctx,
                org_id,
                workspace_id,
                "workspace.teamFiles.token.revoke",
                serde_json::json!({
                    "resourceType": "team_file_token",
                    "resourceId": token.id,
                }),
            );
            insert_authorization_audit(&tx, &event).await?;
        }
        tx.commit().await.map_err(db)?;
        Ok(token)
    }

    async fn token_by_hash(
        &self,
        org_id: &str,
        token_hash: &str,
    ) -> Result<Option<TeamFileToken>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                &format!(
                    "SELECT {TOKEN} FROM team_file_tokens WHERE org_id = $1 AND token_hash = $2"
                ),
                &[&org_id, &token_hash],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        row.as_ref().map(token_from_row).transpose()
    }

    async fn touch_token(&self, org_id: &str, token_id: &str, now: i64) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        tx.execute(
            "UPDATE team_file_tokens SET last_used_at = $3 WHERE org_id = $1 AND id = $2 \
             AND (last_used_at IS NULL OR last_used_at < $3::bigint - $4::bigint)",
            &[&org_id, &token_id, &now, &TOKEN_TOUCH_INTERVAL_MS],
        )
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(())
    }

    async fn sweep(&self, now: i64, limit: i64) -> Result<TeamFileSweep, StoreError> {
        let mut client = self.client().await?;
        // Every organization at once: the sweeper's own door, plus the object
        // layer's for the objects its deletions release.
        let tx = self
            .settings_scoped(
                &mut client,
                &[
                    ("app.team_files_maintenance", "sweep"),
                    ("app.object_maintenance", "reap"),
                ],
            )
            .await?;
        let expired_pins = tx
            .execute(
                "DELETE FROM team_file_pins WHERE expires_at <= $1",
                &[&now],
            )
            .await
            .map_err(db)?;
        // Lock candidate rows with FOR UPDATE SKIP LOCKED and repeat the
        // trashed/cutoff/unpinned predicate on the outer DELETE so PostgreSQL
        // READ COMMITTED EvalPlanQual can never delete a concurrently restored
        // or pinned entry.
        let purged_entries = tx
            .execute(
                "WITH doomed AS ( \
                   SELECT e.id FROM team_file_entries e \
                   WHERE e.trashed_at IS NOT NULL AND e.trashed_at <= $1 \
                     AND NOT EXISTS (SELECT 1 FROM team_file_pins p JOIN team_file_versions v ON v.id = p.version_id \
                                     WHERE p.org_id = e.org_id AND v.entry_id = e.id) \
                   ORDER BY e.trashed_at LIMIT $2 FOR UPDATE OF e SKIP LOCKED) \
                 DELETE FROM team_file_entries e USING doomed \
                 WHERE e.id = doomed.id \
                   AND e.trashed_at IS NOT NULL AND e.trashed_at <= $1 \
                   AND NOT EXISTS (SELECT 1 FROM team_file_pins p JOIN team_file_versions v ON v.id = p.version_id \
                                   WHERE p.org_id = e.org_id AND v.entry_id = e.id)",
                &[&(now - TRASH_RETENTION_MS), &limit],
            )
            .await
            .map_err(db)?;
        let pruned_versions = tx
            .execute(
                "WITH ranked AS ( \
                   SELECT v.id, v.org_id, v.entry_id, v.created_at, e.current_version_id, \
                          coalesce(s.retention_mode, 'versions') AS mode, \
                          coalesce(s.retention_value, $3) AS keep, \
                          row_number() OVER (PARTITION BY v.entry_id ORDER BY v.entry_revision DESC) AS rank \
                   FROM team_file_versions v \
                   JOIN team_file_entries e ON e.id = v.entry_id \
                   LEFT JOIN workspace_team_file_settings s \
                     ON s.org_id = v.org_id AND s.workspace_id = v.workspace_id), \
                 doomed AS ( \
                   SELECT v.id FROM team_file_versions v \
                   JOIN ranked r ON r.id = v.id \
                   WHERE r.id <> r.current_version_id \
                     AND NOT EXISTS (SELECT 1 FROM team_file_pins p WHERE p.org_id = r.org_id AND p.version_id = r.id) \
                     AND ((r.mode = 'versions' AND r.rank > r.keep) \
                          OR (r.mode = 'days' AND r.created_at < $1 - r.keep * 86400000)) \
                   ORDER BY v.id LIMIT $2 FOR UPDATE OF v SKIP LOCKED) \
                 DELETE FROM team_file_versions v USING doomed \
                 WHERE v.id = doomed.id \
                   AND v.id <> (SELECT current_version_id FROM team_file_entries e WHERE e.id = v.entry_id) \
                   AND NOT EXISTS (SELECT 1 FROM team_file_pins p WHERE p.org_id = v.org_id AND p.version_id = v.id)",
                &[&now, &limit, &DEFAULT_RETENTION_VERSIONS],
            )
            .await
            .map_err(db)?;
        // A folder goes once nothing is in it, so the inner ones go first.
        let mut left = limit;
        while left > 0 {
            let removed = tx
                .execute(
                    "WITH doomed AS ( \
                       SELECT f.id FROM team_file_folders f \
                       WHERE f.trashed_at IS NOT NULL AND (f.purged_at IS NOT NULL OR f.trashed_at <= $1) \
                         AND NOT EXISTS (SELECT 1 FROM team_file_entries e WHERE e.folder_id = f.id) \
                         AND NOT EXISTS (SELECT 1 FROM team_file_folders c WHERE c.parent_folder_id = f.id) \
                       ORDER BY f.trashed_at LIMIT $2 FOR UPDATE OF f SKIP LOCKED) \
                     DELETE FROM team_file_folders f USING doomed \
                     WHERE f.id = doomed.id AND f.trashed_at IS NOT NULL \
                       AND (f.purged_at IS NOT NULL OR f.trashed_at <= $1)",
                    &[&(now - TRASH_RETENTION_MS), &left],
                )
                .await
                .map_err(db)?;
            if removed == 0 {
                break;
            }
            left -= removed as i64;
        }
        tx.commit().await.map_err(db)?;
        Ok(TeamFileSweep {
            purged_entries,
            pruned_versions,
            expired_pins,
        })
    }

    async fn create_folder(&self, input: CreateFolder) -> Result<TeamFileFolder, StoreError> {
        self.pg_create_folder(input).await
    }

    async fn folder(
        &self,
        org_id: &str,
        workspace_id: &str,
        folder_id: &str,
    ) -> Result<Option<TeamFileFolder>, StoreError> {
        self.pg_folder(org_id, workspace_id, folder_id).await
    }

    async fn update_folder(&self, input: UpdateFolder) -> Result<TeamFileFolder, StoreError> {
        self.pg_update_folder(input).await
    }

    async fn trash_folder_by_id(
        &self,
        input: TrashFolderById,
    ) -> Result<FolderTrashed, StoreError> {
        self.pg_trash_folder_by_id(input).await
    }

    async fn restore_folder(&self, input: RestoreFolder) -> Result<FolderRestored, StoreError> {
        self.pg_restore_folder(input).await
    }

    async fn purge_folder(&self, input: PurgeFolder) -> Result<FolderPurged, StoreError> {
        self.pg_purge_folder(input).await
    }

    async fn entry_access(
        &self,
        org_id: &str,
        workspace_id: &str,
        entry_id: &str,
        actor: &TeamFileActorContext,
    ) -> Result<Option<ResolvedAccess>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped_snapshot(&mut client, org_id).await?;
        let resolved = match self.team_entry_in(&tx, org_id, workspace_id, entry_id, false).await? {
            Some(entry) => Some(self.pg_entry_access_in_tx(&tx, &entry, actor).await?),
            None => None,
        };
        tx.commit().await.map_err(db)?;
        Ok(resolved)
    }

    async fn folder_access(
        &self,
        org_id: &str,
        workspace_id: &str,
        folder_id: &str,
        actor: &TeamFileActorContext,
    ) -> Result<Option<ResolvedAccess>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped_snapshot(&mut client, org_id).await?;
        let resolved = match self.pg_folder_in(&tx, org_id, workspace_id, folder_id, false).await? {
            Some(folder) => Some(self.pg_folder_access_in_tx(&tx, &folder, actor).await?),
            None => None,
        };
        tx.commit().await.map_err(db)?;
        Ok(resolved)
    }

    async fn path_access(
        &self,
        org_id: &str,
        workspace_id: &str,
        target_key: &str,
        include_self_as_folder: bool,
        actor: &TeamFileActorContext,
    ) -> Result<ResolvedAccess, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped_snapshot(&mut client, org_id).await?;
        let live_id = self
            .team_live_at(&tx, org_id, workspace_id, target_key, false)
            .await?
            .map(|e| e.id);
        let resolved = self
            .pg_access_in_tx(
                &tx,
                org_id,
                workspace_id,
                target_key,
                live_id.as_deref(),
                include_self_as_folder,
                actor,
            )
            .await?;
        tx.commit().await.map_err(db)?;
        Ok(resolved)
    }

    async fn list_grants(
        &self,
        org_id: &str,
        workspace_id: &str,
        resource: Option<(TeamFileResourceKind, &str)>,
        now: i64,
    ) -> Result<Vec<TeamFileGrant>, StoreError> {
        self.pg_list_grants(org_id, workspace_id, resource, now)
            .await
    }

    async fn upsert_grant(&self, input: UpsertGrant) -> Result<TeamFileGrant, StoreError> {
        self.pg_upsert_grant(input).await
    }

    async fn revoke_grant(
        &self,
        org_id: &str,
        workspace_id: &str,
        grant_id: &str,
        actor_user_id: &str,
        now: i64,
        audit: Option<AuditContext>,
    ) -> Result<TeamFileGrant, StoreError> {
        self.pg_revoke_grant(org_id, workspace_id, grant_id, actor_user_id, now, audit)
            .await
    }

    async fn access_requests(
        &self,
        org_id: &str,
        filter: &AccessRequestFilter,
    ) -> Result<Vec<TeamFileAccessRequest>, StoreError> {
        self.pg_access_requests(org_id, filter).await
    }

    async fn access_request_page(
        &self,
        org_id: &str,
        filter: &AccessRequestFilter,
        after: Option<&RequestKey>,
    ) -> Result<AccessRequestPage, StoreError> {
        self.pg_access_request_page(org_id, filter, after).await
    }

    async fn create_access_request(
        &self,
        input: CreateAccessRequest,
    ) -> Result<TeamFileAccessRequest, StoreError> {
        self.pg_create_access_request(input).await
    }

    async fn review_access_request(
        &self,
        input: ReviewAccessRequest,
    ) -> Result<ReviewedAccessRequest, StoreError> {
        self.pg_review_access_request(input).await
    }

    async fn search_workspace(
        &self,
        query: SearchWorkspaceQuery,
    ) -> Result<TeamFileSearchPage, StoreError> {
        self.pg_search_workspace(query).await
    }

    async fn search_org(&self, query: SearchOrgQuery) -> Result<TeamFileSearchPage, StoreError> {
        self.pg_search_org(query).await
    }

    async fn shared_with_me(
        &self,
        org_id: &str,
        user_id: &str,
        now: i64,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<TeamFileSharedPage, StoreError> {
        self.pg_shared_with_me(org_id, user_id, now, cursor, limit)
            .await
    }
}

/// How often the sweeper runs, and how much one pass takes on.
pub const SWEEP_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5 * 60);
const SWEEP_BATCH: i64 = 500;

/// Prune versions past retention and purge old trash, every
/// [`SWEEP_INTERVAL`] until the process stops. The bytes go through the
/// object layer's reaper.
pub fn spawn_sweeper(
    store: Arc<dyn TeamFileStore>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(SWEEP_INTERVAL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            loop {
                match store.sweep(now(), SWEEP_BATCH).await {
                    Ok(counts) => {
                        if counts.purged_entries > 0
                            || counts.pruned_versions > 0
                            || counts.expired_pins > 0
                        {
                            tracing::info!(
                                purged_entries = counts.purged_entries,
                                pruned_versions = counts.pruned_versions,
                                expired_pins = counts.expired_pins,
                                "team files swept"
                            );
                        }
                        if (counts.purged_entries as i64) < SWEEP_BATCH
                            && (counts.pruned_versions as i64) < SWEEP_BATCH
                        {
                            break;
                        }
                    }
                    Err(error) => {
                        tracing::warn!(%error, "team files sweep failed");
                        break;
                    }
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use sha2::{Digest, Sha256};

    use super::*;
    use crate::object_layer::{InMemoryObjectRecords, ObjectLayer, ObjectLimits, Reservation};
    use crate::object_storage::ObjectStorage;
    use crate::store::InMemoryStore;
    use crate::team_files::{normalize_path, DAY_MS};
    use crate::team_files_scenarios as scenarios;

    const ORG: &str = "org_acme00000000000000000";
    const WS: &str = "w";
    const USER: &str = "usr_aaaaaaaaaaaaaaaaaaaaaaaa";

    struct Fixture {
        store: Arc<InMemoryStore>,
        files: InMemoryTeamFileStore,
        objects: ObjectLayer,
    }

    impl Fixture {
        fn new() -> Self {
            let store = Arc::new(InMemoryStore::new());
            store.add_workspace(ORG, WS, "Design");
            let objects = ObjectLayer::new(
                Arc::new(ObjectStorage::in_memory()),
                Arc::new(InMemoryObjectRecords::from_store(&store)),
                ObjectLimits::default(),
            );
            let files = InMemoryTeamFileStore::from_store(&store);
            Self {
                store,
                files,
                objects,
            }
        }

        fn object_count(&self) -> i64 {
            crate::object_layer::memory::usage(&self.store.tables.read().objects, ORG, WS)
                .object_count
        }

        /// Reserve, send and complete `body` in the object layer, record its
        /// intent, then commit it at `now`.
        async fn put(
            &self,
            path: &str,
            body: &[u8],
            precondition: Precondition,
            now: i64,
        ) -> Result<Committed, StoreError> {
            let sha = hex::encode(Sha256::digest(body));
            let upload = self
                .objects
                .reserve(
                    Reservation {
                        org_id: ORG.into(),
                        workspace_id: WS.into(),
                        purpose: ObjectPurpose::TeamFile,
                        created_by_user_id: USER.into(),
                        idempotency_key: new_id("key_"),
                        byte_length: body.len() as i64,
                        sha256: sha.clone(),
                        media_type: "text/plain".into(),
                        quota_bytes: None,
                    },
                    now,
                )
                .await
                .unwrap();
            if !body.is_empty() {
                self.objects
                    .put_part(
                        ORG,
                        &upload.id,
                        1,
                        &sha,
                        bytes::Bytes::copy_from_slice(body),
                        now,
                    )
                    .await
                    .unwrap();
            }
            let object = self.objects.complete(ORG, &upload.id, now).await.unwrap();
            let intent = UploadIntent {
                upload_id: upload.id.clone(),
                org_id: ORG.into(),
                workspace_id: WS.into(),
                path: normalize_path(path).unwrap(),
                precondition,
                method: UploadMethod::Person,
                token_id: None,
                source: UploadSource::default(),
                created_by_user_id: USER.into(),
                committed_version_id: None,
                committed_path: None,
                created_at: now,
                updated_at: now,
            };
            self.files.record_upload(intent).await.unwrap();
            self.commit(&upload.id, object, now).await
        }

        async fn commit(
            &self,
            upload_id: &str,
            object: ObjectRecord,
            now: i64,
        ) -> Result<Committed, StoreError> {
            self.files
                .commit_upload(CommitUpload {
                    org_id: ORG.into(),
                    workspace_id: WS.into(),
                    upload_id: upload_id.into(),
                    object,
                    path: None,
                    precondition: None,
                    quota_bytes: i64::MAX,
                    now,
                    auth: None,
                })
                .await
        }

        async fn paths(&self) -> Vec<String> {
            let page = self
                .files
                .list(ListQuery {
                    org_id: ORG.into(),
                    workspace_id: WS.into(),
                    prefix: None,
                    recursive: true,
                    folders_only: false,
                    view: TeamFileView::All,
                    user_id: USER.into(),
                    actor: None,
                    cursor: None,
                    since: None,
                    limit: 100,
                })
                .await
                .unwrap();
            page.items
                .iter()
                .map(|item| match item {
                    TeamFileListItem::File(entry) => entry.path.clone(),
                    TeamFileListItem::Folder { path, .. } => format!("{path}/"),
                })
                .collect()
        }

        async fn version_ids(&self, entry_id: &str) -> Vec<String> {
            let page = self
                .files
                .versions(ORG, WS, entry_id, None, None)
                .await
                .unwrap();
            page.versions
                .into_iter()
                .map(|version| version.version.id)
                .collect()
        }
    }

    fn reason(error: StoreError) -> String {
        match error {
            StoreError::Conflict(body) => body["reason"].as_str().unwrap_or_default().to_owned(),
            other => panic!("expected a conflict, got {other:?}"),
        }
    }

    fn reader() -> TeamFileActorContext {
        TeamFileActorContext {
            user_id: USER.into(),
            workspace_capability: Some(WorkspaceCapability::Read),
            token_scope: None,
            now: 20,
        }
    }

    fn site() -> scenarios::Site {
        let f = Fixture::new();
        f.store.add_user(USER, "Olive");
        f.store.add_org_member(ORG, USER, OrgRole::Owner);
        scenarios::Site::new(Arc::new(f.files), f.store, Arc::new(f.objects), (ORG, WS, USER))
    }

    #[tokio::test]
    async fn a_folder_deleted_for_good_leaves_the_others_from_its_path_in_memory() {
        scenarios::a_folder_deleted_for_good_leaves_the_others_from_its_path(&site()).await;
    }

    #[tokio::test]
    async fn what_was_trashed_on_its_own_outlives_its_folder_in_memory() {
        scenarios::what_was_trashed_on_its_own_outlives_its_folder(&site()).await;
    }

    #[tokio::test]
    async fn a_restriction_outlives_the_folder_deleted_for_good_in_memory() {
        scenarios::a_restriction_outlives_the_folder_deleted_for_good(&site()).await;
    }

    #[tokio::test]
    async fn emptying_the_trash_keeps_only_what_is_pinned_and_its_folders_in_memory() {
        scenarios::emptying_the_trash_keeps_only_what_is_pinned_and_its_folders(&site()).await;
    }

    #[tokio::test]
    async fn emptying_the_trash_spares_what_went_there_later_in_memory() {
        scenarios::emptying_the_trash_spares_what_went_there_later(&site()).await;
    }

    #[tokio::test]
    async fn an_entry_comes_back_only_from_the_deletion_that_was_seen_in_memory() {
        scenarios::an_entry_comes_back_only_from_the_deletion_that_was_seen(&site()).await;
    }

    #[tokio::test]
    async fn a_trashed_folder_counts_what_goes_with_it_in_memory() {
        scenarios::a_trashed_folder_counts_what_goes_with_it(&site()).await;
    }

    #[tokio::test]
    async fn a_folder_deleted_for_good_stays_gone_when_the_one_above_returns_in_memory() {
        scenarios::a_folder_deleted_for_good_stays_gone_when_the_one_above_returns(&site()).await;
    }

    #[tokio::test]
    async fn an_empty_folder_goes_to_the_trash_by_its_path_in_memory() {
        scenarios::an_empty_folder_goes_to_the_trash_by_its_path(&site()).await;
    }

    #[tokio::test]
    async fn a_listing_names_the_folder_it_lists_in_memory() {
        scenarios::a_listing_names_the_folder_it_lists(&site()).await;
    }

    #[tokio::test]
    async fn the_sweep_ends_each_deletion_by_its_own_age_in_memory() {
        scenarios::the_sweep_ends_each_deletion_by_its_own_age(&site()).await;
    }

    #[tokio::test]
    async fn a_purged_workspace_takes_its_trash_and_no_one_elses_in_memory() {
        scenarios::a_purged_workspace_takes_its_trash_and_no_one_elses(&site()).await;
    }

    #[tokio::test]
    async fn a_frozen_workspace_refuses_every_change_in_memory() {
        scenarios::a_frozen_workspace_refuses_every_change(&site()).await;
    }

    #[tokio::test]
    async fn a_moved_folder_meets_what_is_already_there_in_memory() {
        scenarios::a_moved_folder_meets_what_is_already_there(&site()).await;
    }

    #[tokio::test]
    async fn a_folder_change_that_cannot_finish_changes_nothing_in_memory() {
        scenarios::a_folder_change_that_cannot_finish_changes_nothing(&site()).await;
    }

    #[tokio::test]
    async fn a_listing_held_past_the_end_of_a_grant_is_read_again_in_memory() {
        scenarios::a_listing_held_past_the_end_of_a_grant_is_read_again(&site()).await;
    }

    #[tokio::test]
    async fn trashed_folders_share_the_file_page_budget_and_cursor() {
        let f = Fixture::new();
        let committed = f
            .put("Docs/file", b"x", Precondition::MustNotExist, 1)
            .await
            .unwrap();
        f.files
            .trash_entry(ORG, WS, &committed.entry.id, None, USER, 10)
            .await
            .unwrap();
        {
            let mut tables = f.store.tables.write();
            tables
                .team_files
                .folders
                .values_mut()
                .next()
                .unwrap()
                .trashed_at = Some(11);
        }
        let first = f.files.trash(ORG, WS, &reader(), None, 1).await.unwrap();
        assert_eq!(first.folders.len(), 1);
        assert!(first.items.is_empty());
        let key = (11, first.folders[0].folder.id.clone());
        assert_eq!(first.next_cursor, Some(format!("11:{}", key.1)));
        let last = f.files.trash(ORG, WS, &reader(), Some(key), 1).await.unwrap();
        assert_eq!(last.items[0].id, committed.entry.id);
        assert!(last.folders.is_empty());
        assert!(last.next_cursor.is_none());
    }

    #[tokio::test]
    async fn versions_order_by_revision_even_within_one_millisecond_and_a_retry_is_the_same_version(
    ) {
        let f = Fixture::new();
        let first = f
            .put("Plan.md", b"one", Precondition::MustNotExist, 5)
            .await
            .unwrap();
        let second = f
            .put(
                "plan.md",
                b"two",
                Precondition::BaseVersion(first.version.id.clone()),
                5,
            )
            .await
            .unwrap();
        assert_eq!(second.entry.id, first.entry.id);
        assert_eq!(
            second.entry.path, "Plan.md",
            "a new version keeps the entry's spelling"
        );
        assert_eq!(
            (first.version.entry_revision, second.version.entry_revision),
            (1, 2)
        );
        assert_eq!(
            f.version_ids(&first.entry.id).await,
            [second.version.id.clone(), first.version.id.clone()]
        );
        assert_eq!(
            f.files
                .entry_at(ORG, WS, "plan.md")
                .await
                .unwrap()
                .current_version
                .id,
            second.version.id
        );

        // A stale base conflicts and names what is current.
        let stale = f
            .put(
                "Plan.md",
                b"three",
                Precondition::BaseVersion(first.version.id.clone()),
                6,
            )
            .await
            .unwrap_err();
        assert_eq!(reason(stale), conflict::VERSION_MISMATCH);

        // Committing the same upload again returns the version it wrote.
        let upload_id = f
            .files
            .tables
            .read()
            .team_files
            .uploads
            .values()
            .find(|intent| {
                intent.committed_version_id.as_deref() == Some(second.version.id.as_str())
            })
            .map(|intent| intent.upload_id.clone())
            .unwrap();
        let object = f
            .store
            .tables
            .read()
            .objects
            .objects
            .get(&second.version.object_id)
            .cloned()
            .unwrap();
        let again = f.commit(&upload_id, object, 7).await.unwrap();
        assert_eq!(again.version.id, second.version.id);
        assert_eq!(f.version_ids(&first.entry.id).await.len(), 2);
    }

    #[tokio::test]
    async fn a_folder_move_whose_new_paths_overlap_its_old_ones_moves_every_path() {
        let f = Fixture::new();
        f.put("a/b/c", b"c", Precondition::MustNotExist, 1)
            .await
            .unwrap();
        f.put("a/b/b/c", b"bc", Precondition::MustNotExist, 1)
            .await
            .unwrap();
        let moved = f
            .files
            .move_folder(MoveFolder {
                org_id: ORG.into(),
                workspace_id: WS.into(),
                from: normalize_path("a/b").unwrap(),
                to: normalize_path("a").unwrap(),
                base_seq: None,
                actor_user_id: USER.into(),
                now: 2,
            })
            .await
            .unwrap();
        assert_eq!(
            moved,
            FolderMoved {
                path: "a".into(),
                moved: 2
            }
        );
        assert_eq!(f.paths().await, ["a/b/c", "a/c"]);
        let at = f.files.entry_at(ORG, WS, "a/b/c").await.unwrap();
        assert_eq!(
            at.current_version.byte_length, 2,
            "the old a/b/b/c now lives at a/b/c"
        );
        // Moving a folder into itself is refused, and nothing moves.
        let into = f
            .files
            .move_folder(MoveFolder {
                org_id: ORG.into(),
                workspace_id: WS.into(),
                from: normalize_path("a").unwrap(),
                to: normalize_path("a/b/x").unwrap(),
                base_seq: None,
                actor_user_id: USER.into(),
                now: 3,
            })
            .await
            .unwrap_err();
        assert_eq!(reason(into), conflict::INTO_ITSELF);
        assert_eq!(f.paths().await, ["a/b/c", "a/c"]);
    }

    #[tokio::test]
    async fn a_restore_onto_an_occupied_path_conflicts_with_the_occupant_and_never_renames() {
        let f = Fixture::new();
        let old = f
            .put("notes.txt", b"old", Precondition::MustNotExist, 1)
            .await
            .unwrap();
        f.files
            .trash_entry(ORG, WS, &old.entry.id, Some(1), USER, 2)
            .await
            .unwrap();
        let occupant = f
            .put("NOTES.txt", b"new", Precondition::MustNotExist, 3)
            .await
            .unwrap();
        let back = |to: Option<&str>, now: i64| RestoreEntry {
            org_id: ORG.into(),
            workspace_id: WS.into(),
            entry_id: old.entry.id.clone(),
            to: to.map(|to| normalize_path(to).unwrap()),
            base_revision: None,
            actor_user_id: USER.into(),
            now,
        };
        let refused = f
            .files
            .restore(back(None, 4))
            .await
            .unwrap_err();
        match refused {
            StoreError::Conflict(body) => {
                assert_eq!(body["reason"], conflict::PATH_OCCUPIED);
                assert_eq!(body["current"]["id"], occupant.entry.id.as_str());
            }
            other => panic!("expected a conflict, got {other:?}"),
        }
        let restored = f
            .files
            .restore(back(Some("notes (old).txt"), 5))
            .await
            .unwrap();
        assert_eq!(
            (restored.path.as_str(), restored.trashed_at),
            ("notes (old).txt", None)
        );
        // By key in byte order: a space sorts before the dot.
        assert_eq!(f.paths().await, ["notes (old).txt", "NOTES.txt"]);
    }

    #[tokio::test]
    async fn the_sweep_keeps_current_and_pinned_versions_and_old_trash_a_pin_holds() {
        let f = Fixture::new();
        let v1 = f
            .put("plan.md", b"1", Precondition::MustNotExist, 1)
            .await
            .unwrap();
        let v2 = f
            .put("plan.md", b"22", Precondition::Force, 2)
            .await
            .unwrap();
        let v3 = f
            .put("plan.md", b"333", Precondition::Force, 3)
            .await
            .unwrap();
        let other = f
            .put("other.md", b"o", Precondition::MustNotExist, 4)
            .await
            .unwrap();
        f.files
            .put_settings(PutSettings {
                org_id: ORG.into(),
                workspace_id: WS.into(),
                quota_bytes: None,
                retention: Retention::Versions(1),
                base_revision: 0,
                actor_user_id: USER.into(),
                now: 5,
                audit: None,
            })
            .await
            .unwrap();
        f.files
            .pin(NewPin {
                org_id: ORG.into(),
                workspace_id: WS.into(),
                version_id: v1.version.id.clone(),
                holder_kind: PinHolderKind::Run,
                holder_id: "run_1".into(),
                actor_user_id: USER.into(),
                now: 5,
                // Longer than this test runs: the pin stays put throughout.
                expires_at: 5 + 2 * TRASH_RETENTION_MS,
            })
            .await
            .unwrap();
        assert_eq!(f.object_count(), 4);
        let swept = f.files.sweep(6, 100).await.unwrap();
        assert_eq!(
            swept,
            TeamFileSweep {
                purged_entries: 0,
                pruned_versions: 1,
                expired_pins: 0,
            }
        );
        assert_eq!(
            f.version_ids(&v1.entry.id).await,
            [v3.version.id.clone(), v1.version.id.clone()]
        );
        assert!(f.files.version(ORG, WS, &v2.version.id).await.is_err());
        assert_eq!(f.object_count(), 3, "the pruned version took its object");
        // Nothing more to prune on a second pass.
        assert_eq!(
            f.files.sweep(7, 100).await.unwrap(),
            TeamFileSweep::default()
        );

        // Purging a live entry is refused; once trashed, a pinned entry
        // is refused with `pinned`; old trash goes only when nothing in it is pinned.
        assert_eq!(
            reason(
                f.files
                    .purge(ORG, WS, &v1.entry.id, None, None)
                    .await
                    .unwrap_err()
            ),
            conflict::NOT_TRASHED
        );
        f.files
            .trash_entry(ORG, WS, &v1.entry.id, None, USER, 10)
            .await
            .unwrap();
        assert_eq!(
            reason(
                f.files
                    .purge(ORG, WS, &v1.entry.id, None, None)
                    .await
                    .unwrap_err()
            ),
            conflict::PINNED
        );
        f.files
            .trash_entry(ORG, WS, &other.entry.id, None, USER, 10)
            .await
            .unwrap();
        assert_eq!(
            f.files
                .sweep(10 + TRASH_RETENTION_MS - 1, 100)
                .await
                .unwrap(),
            TeamFileSweep::default()
        );
        let swept = f
            .files
            .sweep(10 + TRASH_RETENTION_MS + 1, 100)
            .await
            .unwrap();
        assert_eq!(swept.purged_entries, 1);
        assert!(f.files.entry(ORG, WS, &other.entry.id).await.is_err());
        assert!(f
            .files
            .entry(ORG, WS, &v1.entry.id)
            .await
            .unwrap()
            .trashed_at
            .is_some());
        assert_eq!(f.object_count(), 2);

        // Retention by age counts days from each version's creation.
        let g = Fixture::new();
        let young = g
            .put("log.txt", b"a", Precondition::MustNotExist, 10 * DAY_MS)
            .await
            .unwrap();
        g.put("log.txt", b"b", Precondition::Force, 12 * DAY_MS)
            .await
            .unwrap();
        g.files
            .put_settings(PutSettings {
                org_id: ORG.into(),
                workspace_id: WS.into(),
                quota_bytes: None,
                retention: Retention::Days(3),
                base_revision: 0,
                actor_user_id: USER.into(),
                now: 12 * DAY_MS,
                audit: None,
            })
            .await
            .unwrap();
        assert_eq!(
            g.files
                .sweep(12 * DAY_MS, 100)
                .await
                .unwrap()
                .pruned_versions,
            0
        );
        assert_eq!(
            g.files
                .sweep(13 * DAY_MS + 1, 100)
                .await
                .unwrap()
                .pruned_versions,
            1
        );
        assert_eq!(g.version_ids(&young.entry.id).await.len(), 1);
    }

    #[tokio::test]
    async fn folder_merge_canonicalizes_nested_folder_spellings_and_detects_conflicts_in_linear_time() {
        let f = Fixture::new();
        f.put("Archive/Sub/a.md", b"a", Precondition::MustNotExist, 1)
            .await
            .unwrap();
        f.put("Incoming/sub/b.md", b"b", Precondition::MustNotExist, 2)
            .await
            .unwrap();
        f.put("Incoming/SUB/deep/c.md", b"c", Precondition::MustNotExist, 3)
            .await
            .unwrap();
        let moved = f
            .files
            .move_folder(MoveFolder {
                org_id: ORG.into(),
                workspace_id: WS.into(),
                from: normalize_path("Incoming").unwrap(),
                to: normalize_path("archive").unwrap(),
                base_seq: None,
                actor_user_id: USER.into(),
                now: 4,
            })
            .await
            .unwrap();
        assert_eq!(moved.moved, 2);
        assert_eq!(moved.path, "Archive");
        // Both nested paths inherit "Archive/Sub" spelling.
        assert_eq!(
            f.paths().await,
            ["Archive/Sub/a.md", "Archive/Sub/b.md", "Archive/Sub/deep/c.md"]
        );
    }
}
