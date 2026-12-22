//! Persistent folder entities, restricted-folder ACLs, direct recipient share
//! grants, access requests, cross-folder/org search, and grant-backed
//! "Shared with me" storage implementations (ADR-0262 §2–§3 amendment, F09/F10/F11b).

use std::collections::{HashMap, HashSet};

use cognia_tenant_auth::WorkspaceCapability;
use serde::Serialize;
use tokio_postgres::{Row, Transaction};

use crate::admission::{self, Requirement};
use crate::rollout::FeatureKey;
use crate::store::{insert_authorization_audit, PgStore, StoreError, Tables};
use crate::team_files::{
    ancestor_keys, conflict, conflict_body, is_inside, like_prefix, new_id, normalize_path,
    path_key, resolve_effective_access, AccessRequestStatus, TeamFileAccessLevel,
    TeamFileAccessRequest, TeamFileActorContext, TeamFileEntry, TeamFileFolder, TeamFileGrant,
    TeamFileGrantPermission, TeamFileResourceKind, TeamFileSearchHit, TeamFileSearchPage,
    TeamFileSharedItem, TeamFileSharedPage, TeamPath,
};
use crate::team_files_store::{
    make_audit_event, purge_entry, AuditContext, FolderTrashed, MemoryTeamFiles, PATH_INVALID,
    TRASHED,
};

const CONTRACT: i32 = admission::COLLAB_PROTOCOL_VERSION as i32;

// ── Inputs & Outputs ─────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct CreateFolder {
    pub org_id: String,
    pub workspace_id: String,
    pub path: TeamPath,
    pub restricted: bool,
    pub actor_user_id: String,
    pub now: i64,
    pub audit: Option<AuditContext>,
}

#[derive(Debug, Clone)]
pub struct UpdateFolder {
    pub org_id: String,
    pub workspace_id: String,
    pub folder_id: String,
    pub target_path: Option<TeamPath>,
    pub restricted: Option<bool>,
    pub base_revision: Option<i64>,
    pub actor_user_id: String,
    pub now: i64,
    pub audit: Option<AuditContext>,
}

#[derive(Debug, Clone)]
pub struct TrashFolderById {
    pub org_id: String,
    pub workspace_id: String,
    pub folder_id: String,
    pub base_revision: Option<i64>,
    pub base_seq: Option<i64>,
    pub actor_user_id: String,
    pub now: i64,
}

#[derive(Debug, Clone)]
pub struct RestoreFolder {
    pub org_id: String,
    pub workspace_id: String,
    pub folder_id: String,
    pub target_path: Option<TeamPath>,
    pub base_revision: Option<i64>,
    pub actor_user_id: String,
    pub now: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderRestored {
    pub folder: TeamFileFolder,
    pub restored_entries: u64,
    pub entry_ids: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct PurgeFolder {
    pub org_id: String,
    pub workspace_id: String,
    pub folder_id: String,
    pub base_revision: Option<i64>,
    pub audit: Option<AuditContext>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderPurged {
    pub folder: TeamFileFolder,
    pub purged_entries: u64,
}

#[derive(Debug, Clone)]
pub struct UpsertGrant {
    pub org_id: String,
    pub workspace_id: String,
    pub resource_kind: TeamFileResourceKind,
    pub resource_id: String,
    pub grantee_user_id: String,
    pub permission: TeamFileGrantPermission,
    pub expires_at: Option<i64>,
    pub actor_user_id: String,
    pub now: i64,
    pub audit: Option<AuditContext>,
}

#[derive(Debug, Clone)]
pub struct CreateAccessRequest {
    pub org_id: String,
    pub workspace_id: String,
    pub resource_kind: TeamFileResourceKind,
    pub resource_id: String,
    pub requester_user_id: String,
    pub requested_permission: TeamFileGrantPermission,
    pub reason: String,
    pub now: i64,
    pub audit: Option<AuditContext>,
}

#[derive(Debug, Clone)]
pub struct ReviewAccessRequest {
    pub org_id: String,
    pub workspace_id: String,
    pub request_id: String,
    pub approve: bool,
    pub permission: Option<TeamFileGrantPermission>,
    pub expires_at: Option<i64>,
    pub note: Option<String>,
    pub reviewer_user_id: String,
    pub now: i64,
    pub audit: Option<AuditContext>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewedAccessRequest {
    pub request: TeamFileAccessRequest,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant: Option<TeamFileGrant>,
}

#[derive(Debug, Clone)]
pub struct SearchWorkspaceQuery {
    pub org_id: String,
    pub workspace_id: String,
    pub workspace_name: Option<String>,
    pub query: String,
    pub folder_id: Option<String>,
    pub actor: TeamFileActorContext,
    pub cursor: Option<String>,
    pub limit: usize,
}

#[derive(Debug, Clone)]
pub struct SearchOrgQuery {
    pub org_id: String,
    pub query: String,
    pub actor_user_id: String,
    /// `workspace_id -> (workspace_name, capability)` for workspaces the caller belongs to.
    pub workspace_caps: HashMap<String, (String, WorkspaceCapability)>,
    /// `workspace_id -> workspace_name` for any workspace in the org (used to label direct grants).
    pub workspace_names: HashMap<String, String>,
    pub now: i64,
    pub cursor: Option<String>,
    pub limit: usize,
}

fn folder_conflict(reason: &str, folder: Option<&TeamFileFolder>) -> StoreError {
    match folder {
        Some(f) => StoreError::Conflict(serde_json::json!({ "reason": reason, "folder": f })),
        None => StoreError::Conflict(serde_json::json!({ "reason": reason })),
    }
}

fn db(error: impl std::fmt::Display) -> StoreError {
    StoreError::Database(error.to_string())
}

fn parent_key_of(key: &str) -> Option<&str> {
    key.rsplit_once('/').map(|(parent, _)| parent)
}

// Each resource kind and workspace occupies one range of the global cursor.
/// A shared item's place in `granted_at DESC, id ASC`, as text that sorts the
/// same way.
fn shared_cursor(grant: &TeamFileGrant) -> String {
    format!("{:020}:{}", i64::MAX - grant.granted_at, grant.id)
}

/// The `(granted_at, grant id)` a [`shared_cursor`] names.
pub(crate) fn parse_shared_cursor(raw: &str) -> Option<(i64, &str)> {
    let (inverted, id) = raw.split_once(':')?;
    let inverted = inverted.parse::<i64>().ok().filter(|value| *value >= 0)?;
    Some((i64::MAX - inverted, id))
}

/// One workspace a search reaches and the standing the actor has there
/// (`None` = only through direct grants).
struct SearchScope {
    workspace_id: String,
    workspace_name: Option<String>,
    capability: Option<WorkspaceCapability>,
}

/// A name match whose access is not decided yet.
enum SearchCandidate {
    Entry(TeamFileEntry),
    Folder(TeamFileFolder),
}

impl SearchCandidate {
    fn place(&self) -> (&str, &str) {
        match self {
            Self::Entry(entry) => (&entry.workspace_id, &entry.path_key),
            Self::Folder(folder) => (&folder.workspace_id, &folder.path_key),
        }
    }

    fn label(&self) -> (&str, &str) {
        match self {
            Self::Entry(entry) => (&entry.name, &entry.path),
            Self::Folder(folder) => (&folder.name, &folder.path),
        }
    }
}

fn search_start(prefix: &str, cursor: Option<&str>) -> Option<String> {
    match cursor {
        Some(cursor) if cursor >= prefix => cursor.strip_prefix(prefix).map(str::to_owned),
        _ => Some(String::new()),
    }
}

fn search_match_field(name: &str, path: &str, needle_lower: &str) -> Option<&'static str> {
    if name.to_lowercase().contains(needle_lower) {
        Some("name")
    } else if path.to_lowercase().contains(needle_lower) {
        Some("path")
    } else {
        None
    }
}

// ── In-memory helpers ────────────────────────────────────────────────────────

/// Ensure persistent `team_file_folders` rows exist for every ancestor folder
/// of `path`, returning the immediate parent folder id (`None` at root).
pub(crate) fn ensure_folder_chain_memory(
    files: &mut MemoryTeamFiles,
    org_id: &str,
    workspace_id: &str,
    path: &TeamPath,
    actor_user_id: Option<&str>,
    now: i64,
) -> Option<String> {
    let segments: Vec<&str> = path.path.split('/').collect();
    if segments.len() <= 1 {
        return None;
    }
    let mut parent_id: Option<String> = None;
    let mut cur_path = String::new();
    for seg in &segments[..segments.len() - 1] {
        if !cur_path.is_empty() {
            cur_path.push('/');
        }
        cur_path.push_str(seg);
        let cur_key = path_key(&cur_path);
        if let Some(existing) = files.live_folder_at(org_id, workspace_id, &cur_key) {
            cur_path = existing.path.clone();
            parent_id = Some(existing.id.clone());
        } else {
            let id = new_id("tff_");
            let folder = TeamFileFolder {
                id: id.clone(),
                org_id: org_id.to_owned(),
                workspace_id: workspace_id.to_owned(),
                parent_folder_id: parent_id.clone(),
                name: (*seg).to_owned(),
                path: cur_path.clone(),
                path_key: cur_key,
                revision: 1,
                restricted: false,
                trashed_at: None,
                trashed_by_user_id: None,
                trash_batch_id: None,
                created_by_user_id: actor_user_id.map(str::to_owned),
                updated_by_user_id: actor_user_id.map(str::to_owned),
                created_at: now,
                updated_at: now,
            };
            files.folders.insert(id.clone(), folder);
            parent_id = Some(id);
        }
    }
    parent_id
}

/// Ordered outermost-to-innermost live ancestor folders for `path_key`
/// (excluding `path_key` itself unless `include_self` is true).
pub(crate) fn folder_chain_memory<'a>(
    files: &'a MemoryTeamFiles,
    org_id: &str,
    workspace_id: &str,
    target_key: &str,
    include_self: bool,
) -> Vec<&'a TeamFileFolder> {
    let mut keys = ancestor_keys(target_key);
    if include_self && !target_key.is_empty() {
        keys.push(target_key.to_owned());
    }
    let mut chain = Vec::with_capacity(keys.len());
    for key in keys {
        if let Some(folder) = files.live_folder_at(org_id, workspace_id, &key) {
            chain.push(folder);
        }
    }
    chain
}

pub(crate) fn active_grants_memory<'a>(
    files: &'a MemoryTeamFiles,
    org_id: &str,
    workspace_id: &str,
    user_id: &str,
    now: i64,
) -> Vec<&'a TeamFileGrant> {
    files
        .grants
        .values()
        .filter(|g| {
            g.org_id == org_id
                && g.workspace_id == workspace_id
                && g.grantee_user_id == user_id
                && g.active_at(now)
        })
        .collect()
}

pub(crate) fn effective_access_for_path_memory(
    files: &MemoryTeamFiles,
    org_id: &str,
    workspace_id: &str,
    target_key: &str,
    entry_id: Option<&str>,
    include_self_as_folder: bool,
    actor: &TeamFileActorContext,
) -> TeamFileAccessLevel {
    let chain = folder_chain_memory(
        files,
        org_id,
        workspace_id,
        target_key,
        include_self_as_folder,
    );
    let grants = active_grants_memory(files, org_id, workspace_id, &actor.user_id, actor.now);
    resolve_effective_access(actor, &chain, entry_id, &grants)
}

pub(crate) fn mem_create_folder(
    tables: &mut Tables,
    input: CreateFolder,
) -> Result<TeamFileFolder, StoreError> {
    let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
    let files = &tables.team_files;
    if let Some(existing) = files.live_folder_at(org, ws, &input.path.key) {
        return Err(folder_conflict(conflict::EXISTS, Some(existing)));
    }
    // Check file clash along target or any ancestor.
    let mut blockers = input.path.ancestor_keys();
    blockers.push(input.path.key.clone());
    if let Some(occupant) = files
        .live(org, ws)
        .find(|row| blockers.contains(&row.path_key))
    {
        return Err(StoreError::Conflict(conflict_body(
            conflict::FOLDER_CLASH,
            Some(&files.assemble(occupant)?),
        )));
    }
    admission::memory(
        tables,
        FeatureKey::TeamFiles,
        org,
        ws,
        CONTRACT,
        Requirement::New,
    )?;
    let files = &mut tables.team_files;
    let parent_id = ensure_folder_chain_memory(
        files,
        org,
        ws,
        &input.path,
        Some(&input.actor_user_id),
        input.now,
    );
    let canonical_path = match &parent_id {
        Some(pid) => {
            let parent_path = files.folders[pid].path.clone();
            format!("{parent_path}/{}", input.path.name())
        }
        None => input.path.name().to_owned(),
    };
    let canonical_key = path_key(&canonical_path);
    let folder = TeamFileFolder {
        id: new_id("tff_"),
        org_id: org.to_owned(),
        workspace_id: ws.to_owned(),
        parent_folder_id: parent_id,
        name: input.path.name().to_owned(),
        path: canonical_path,
        path_key: canonical_key,
        revision: 1,
        restricted: input.restricted,
        trashed_at: None,
        trashed_by_user_id: None,
        trash_batch_id: None,
        created_by_user_id: Some(input.actor_user_id.clone()),
        updated_by_user_id: Some(input.actor_user_id.clone()),
        created_at: input.now,
        updated_at: input.now,
    };
    files.folders.insert(folder.id.clone(), folder.clone());
    files.bump_seq(org, ws);
    if input.restricted {
        if let Some(ctx) = input.audit {
            tables.authorization_audit.push(make_audit_event(
                &ctx,
                org,
                ws,
                "workspace.teamFiles.folder.restrict",
                serde_json::json!({
                    "resourceType": "team_file_folder",
                    "resourceId": folder.id,
                    "path": folder.path,
                    "restricted": true,
                }),
            ));
        }
    }
    Ok(folder)
}

pub(crate) fn mem_update_folder(
    tables: &mut Tables,
    input: UpdateFolder,
) -> Result<TeamFileFolder, StoreError> {
    let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
    let existing = tables
        .team_files
        .folders
        .get(&input.folder_id)
        .filter(|f| f.org_id == org && f.workspace_id == ws)
        .cloned()
        .ok_or(StoreError::NotFound)?;
    if existing.trashed_at.is_some() {
        return Err(folder_conflict(TRASHED, Some(&existing)));
    }
    if let Some(base) = input.base_revision {
        if base != existing.revision {
            return Err(folder_conflict(
                conflict::REVISION_MISMATCH,
                Some(&existing),
            ));
        }
    }
    admission::memory(
        tables,
        FeatureKey::TeamFiles,
        org,
        ws,
        CONTRACT,
        Requirement::Write,
    )?;

    let mut changed = false;
    let old_path = TeamPath {
        path: existing.path.clone(),
        key: existing.path_key.clone(),
    };
    if let Some(target) = input.target_path {
        if target.key != old_path.key || target.path != old_path.path {
            if is_inside(&target.key, &old_path.key) {
                return Err(folder_conflict(conflict::INTO_ITSELF, Some(&existing)));
            }
            let files = &tables.team_files;
            let moved_folder_ids: HashSet<String> = files
                .folders
                .values()
                .filter(|f| {
                    f.org_id == org
                        && f.workspace_id == ws
                        && f.trashed_at.is_none()
                        && (f.id == existing.id || is_inside(&f.path_key, &old_path.key))
                })
                .map(|f| f.id.clone())
                .collect();
            let moved_entry_ids: HashSet<String> = files
                .live(org, ws)
                .filter(|e| is_inside(&e.path_key, &old_path.key))
                .map(|e| e.id.clone())
                .collect();
            // Cannot clash with another live folder at exact target (unless case-only rename of self).
            if target.key != old_path.key {
                if let Some(occ) = files
                    .live_folder_at(org, ws, &target.key)
                    .filter(|f| !moved_folder_ids.contains(&f.id))
                {
                    return Err(folder_conflict(conflict::PATH_OCCUPIED, Some(occ)));
                }
            }
            // Cannot clash with a live file at target or any ancestor.
            let mut blockers = target.ancestor_keys();
            blockers.push(target.key.clone());
            if let Some(occ) = files
                .live(org, ws)
                .filter(|e| !moved_entry_ids.contains(&e.id))
                .find(|e| blockers.contains(&e.path_key))
            {
                return Err(StoreError::Conflict(conflict_body(
                    conflict::FOLDER_CLASH,
                    Some(&files.assemble(occ)?),
                )));
            }
            let files = &mut tables.team_files;
            let new_parent_id = ensure_folder_chain_memory(
                files,
                org,
                ws,
                &target,
                Some(&input.actor_user_id),
                input.now,
            );
            let canonical_target_path = match &new_parent_id {
                Some(pid) => format!("{}/{}", files.folders[pid].path, target.name()),
                None => target.name().to_owned(),
            };
            let canonical_target = normalize_path(&canonical_target_path)
                .map_err(|_| StoreError::Policy(PATH_INVALID.into()))?;
            let seq = files.bump_seq(org, ws);

            // Rebase descendant folders.
            let desc_ids: Vec<String> = moved_folder_ids
                .iter()
                .filter(|id| *id != &existing.id)
                .cloned()
                .collect();
            for did in desc_ids {
                if let Some(df) = files.folders.get_mut(&did) {
                    let cur = TeamPath {
                        path: df.path.clone(),
                        key: df.path_key.clone(),
                    };
                    let rebased = cur
                        .rebased(&old_path, &canonical_target)
                        .map_err(|_| StoreError::Policy(PATH_INVALID.into()))?;
                    df.path = rebased.path;
                    df.path_key = rebased.key;
                    df.revision += 1;
                    df.updated_by_user_id = Some(input.actor_user_id.clone());
                    df.updated_at = input.now;
                }
            }
            // Update the folder itself.
            if let Some(f) = files.folders.get_mut(&existing.id) {
                f.parent_folder_id = new_parent_id;
                f.name = canonical_target.name().to_owned();
                f.path = canonical_target.path.clone();
                f.path_key = canonical_target.key.clone();
                f.revision += 1;
                f.updated_by_user_id = Some(input.actor_user_id.clone());
                f.updated_at = input.now;
            }
            // Rebase descendant entries.
            for eid in moved_entry_ids {
                if let Some(entry) = files.entries.get_mut(&eid) {
                    let cur = TeamPath {
                        path: entry.path.clone(),
                        key: entry.path_key.clone(),
                    };
                    let rebased = cur
                        .rebased(&old_path, &canonical_target)
                        .map_err(|_| StoreError::Policy(PATH_INVALID.into()))?;
                    entry.path = rebased.path;
                    entry.path_key = rebased.key;
                    entry.revision += 1;
                    entry.change_seq = seq;
                    entry.updated_by_user_id = Some(input.actor_user_id.clone());
                    entry.updated_at = input.now;
                }
            }
            changed = true;
        }
    }

    if let Some(restricted) = input.restricted {
        let mut restricted_audit_path: Option<String> = None;
        {
            let files = &mut tables.team_files;
            if let Some(f) = files.folders.get_mut(&existing.id) {
                if f.restricted != restricted {
                    f.restricted = restricted;
                    if !changed {
                        f.revision += 1;
                    }
                    f.updated_by_user_id = Some(input.actor_user_id.clone());
                    f.updated_at = input.now;
                    restricted_audit_path = Some(f.path.clone());
                }
            }
            if restricted_audit_path.is_some() {
                files.bump_seq(org, ws);
            }
        }
        if let Some(path_snapshot) = restricted_audit_path {
            if let Some(ctx) = input.audit {
                tables.authorization_audit.push(make_audit_event(
                    &ctx,
                    org,
                    ws,
                    "workspace.teamFiles.folder.restrict",
                    serde_json::json!({
                        "resourceType": "team_file_folder",
                        "resourceId": existing.id,
                        "path": path_snapshot,
                        "restricted": restricted,
                    }),
                ));
            }
        }
    }

    tables
        .team_files
        .folders
        .get(&existing.id)
        .cloned()
        .ok_or(StoreError::NotFound)
}

pub(crate) fn mem_trash_folder_by_id(
    tables: &mut Tables,
    input: TrashFolderById,
) -> Result<FolderTrashed, StoreError> {
    let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
    let files = &mut tables.team_files;
    let folder = files
        .folders
        .get(&input.folder_id)
        .filter(|f| f.org_id == org && f.workspace_id == ws)
        .cloned()
        .ok_or(StoreError::NotFound)?;
    if let Some(base) = input.base_revision {
        if base != folder.revision {
            return Err(folder_conflict(conflict::REVISION_MISMATCH, Some(&folder)));
        }
    }
    if folder.trashed_at.is_some() {
        return Ok(FolderTrashed {
            trashed: 0,
            entry_ids: Vec::new(),
            folder_id: Some(folder.id),
            trash_batch_id: folder.trash_batch_id,
        });
    }
    let mut entry_rows: Vec<(String, String, i64)> = files
        .live(org, ws)
        .filter(|row| is_inside(&row.path_key, &folder.path_key))
        .map(|row| (row.id.clone(), row.path_key.clone(), row.change_seq))
        .collect();
    if let Some(base) = input.base_seq {
        if entry_rows.iter().any(|(_, _, seq)| *seq > base) {
            return Err(folder_conflict(conflict::FOLDER_CHANGED, Some(&folder)));
        }
    }
    entry_rows.sort_by(|a, b| a.1.cmp(&b.1));
    let sub_folder_ids: Vec<String> = files
        .folders
        .values()
        .filter(|f| {
            f.org_id == org
                && f.workspace_id == ws
                && f.trashed_at.is_none()
                && (f.id == folder.id || is_inside(&f.path_key, &folder.path_key))
        })
        .map(|f| f.id.clone())
        .collect();
    let batch_id = new_id("tbt_");
    let seq = files.bump_seq(org, ws);
    for fid in sub_folder_ids {
        if let Some(f) = files.folders.get_mut(&fid) {
            f.trashed_at = Some(input.now);
            f.trashed_by_user_id = Some(input.actor_user_id.clone());
            f.trash_batch_id = Some(batch_id.clone());
            f.revision += 1;
            f.updated_by_user_id = Some(input.actor_user_id.clone());
            f.updated_at = input.now;
        }
    }
    let mut entry_ids = Vec::with_capacity(entry_rows.len());
    for (eid, _, _) in entry_rows {
        if let Some(row) = files.entries.get_mut(&eid) {
            row.trashed_at = Some(input.now);
            row.trashed_by_user_id = Some(input.actor_user_id.clone());
            row.trash_batch_id = Some(batch_id.clone());
            row.revision += 1;
            row.change_seq = seq;
            row.updated_by_user_id = Some(input.actor_user_id.clone());
            row.updated_at = input.now;
            entry_ids.push(eid);
        }
    }
    Ok(FolderTrashed {
        trashed: entry_ids.len() as u64,
        entry_ids,
        folder_id: Some(folder.id),
        trash_batch_id: Some(batch_id),
    })
}

pub(crate) fn mem_restore_folder(
    tables: &mut Tables,
    input: RestoreFolder,
) -> Result<FolderRestored, StoreError> {
    let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
    let folder = tables
        .team_files
        .folders
        .get(&input.folder_id)
        .filter(|f| f.org_id == org && f.workspace_id == ws)
        .cloned()
        .ok_or(StoreError::NotFound)?;
    if let Some(base) = input.base_revision {
        if base != folder.revision {
            return Err(folder_conflict(conflict::REVISION_MISMATCH, Some(&folder)));
        }
    }
    if folder.trashed_at.is_none() {
        return Ok(FolderRestored {
            folder,
            restored_entries: 0,
            entry_ids: Vec::new(),
        });
    }
    let old_path = TeamPath {
        path: folder.path.clone(),
        key: folder.path_key.clone(),
    };
    let target = input.target_path.unwrap_or_else(|| old_path.clone());
    let files = &tables.team_files;
    if let Some(occ) = files.live_folder_at(org, ws, &target.key) {
        return Err(folder_conflict(conflict::PATH_OCCUPIED, Some(occ)));
    }
    let mut blockers = target.ancestor_keys();
    blockers.push(target.key.clone());
    if let Some(occ) = files
        .live(org, ws)
        .find(|row| blockers.contains(&row.path_key) || is_inside(&row.path_key, &target.key))
    {
        return Err(StoreError::Conflict(conflict_body(
            conflict::FOLDER_CLASH,
            Some(&files.assemble(occ)?),
        )));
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
    let new_parent_id = ensure_folder_chain_memory(
        files,
        org,
        ws,
        &target,
        Some(&input.actor_user_id),
        input.now,
    );
    let canonical_target_path = match &new_parent_id {
        Some(pid) => format!("{}/{}", files.folders[pid].path, target.name()),
        None => target.name().to_owned(),
    };
    let canonical_target = normalize_path(&canonical_target_path)
        .map_err(|_| StoreError::Policy(PATH_INVALID.into()))?;
    let batch_id = folder.trash_batch_id.clone();

    let desc_folder_ids: Vec<String> = files
        .folders
        .values()
        .filter(|f| {
            f.org_id == org
                && f.workspace_id == ws
                && f.trashed_at.is_some()
                && f.id != folder.id
                && is_inside(&f.path_key, &old_path.key)
                && batch_id
                    .as_ref()
                    .map_or(true, |b| f.trash_batch_id.as_deref() == Some(b.as_str()))
        })
        .map(|f| f.id.clone())
        .collect();
    let desc_entry_ids: Vec<String> = files
        .entries
        .values()
        .filter(|e| {
            e.org_id == org
                && e.workspace_id == ws
                && e.trashed_at.is_some()
                && is_inside(&e.path_key, &old_path.key)
                && batch_id
                    .as_ref()
                    .map_or(true, |b| e.trash_batch_id.as_deref() == Some(b.as_str()))
        })
        .map(|e| e.id.clone())
        .collect();

    let seq = files.bump_seq(org, ws);
    if let Some(f) = files.folders.get_mut(&folder.id) {
        f.parent_folder_id = new_parent_id;
        f.name = canonical_target.name().to_owned();
        f.path = canonical_target.path.clone();
        f.path_key = canonical_target.key.clone();
        f.trashed_at = None;
        f.trashed_by_user_id = None;
        f.trash_batch_id = None;
        f.revision += 1;
        f.updated_by_user_id = Some(input.actor_user_id.clone());
        f.updated_at = input.now;
    }
    for fid in desc_folder_ids {
        if let Some(f) = files.folders.get_mut(&fid) {
            let cur = TeamPath {
                path: f.path.clone(),
                key: f.path_key.clone(),
            };
            let rebased = cur
                .rebased(&old_path, &canonical_target)
                .map_err(|_| StoreError::Policy(PATH_INVALID.into()))?;
            f.path = rebased.path;
            f.path_key = rebased.key;
            f.trashed_at = None;
            f.trashed_by_user_id = None;
            f.trash_batch_id = None;
            f.revision += 1;
            f.updated_by_user_id = Some(input.actor_user_id.clone());
            f.updated_at = input.now;
        }
    }
    let mut restored_ids = Vec::with_capacity(desc_entry_ids.len());
    for eid in desc_entry_ids {
        if let Some(e) = files.entries.get_mut(&eid) {
            let cur = TeamPath {
                path: e.path.clone(),
                key: e.path_key.clone(),
            };
            let rebased = cur
                .rebased(&old_path, &canonical_target)
                .map_err(|_| StoreError::Policy(PATH_INVALID.into()))?;
            e.path = rebased.path;
            e.path_key = rebased.key;
            e.trashed_at = None;
            e.trashed_by_user_id = None;
            e.trash_batch_id = None;
            e.revision += 1;
            e.change_seq = seq;
            e.updated_by_user_id = Some(input.actor_user_id.clone());
            e.updated_at = input.now;
            restored_ids.push(eid);
        }
    }
    let restored_folder = files
        .folders
        .get(&folder.id)
        .cloned()
        .ok_or(StoreError::NotFound)?;
    Ok(FolderRestored {
        folder: restored_folder,
        restored_entries: restored_ids.len() as u64,
        entry_ids: restored_ids,
    })
}

pub(crate) fn mem_purge_folder(
    tables: &mut Tables,
    input: PurgeFolder,
) -> Result<FolderPurged, StoreError> {
    let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
    let files = &tables.team_files;
    let folder = files
        .folders
        .get(&input.folder_id)
        .filter(|f| f.org_id == org && f.workspace_id == ws)
        .cloned()
        .ok_or(StoreError::NotFound)?;
    if folder.trashed_at.is_none() {
        return Err(folder_conflict(conflict::NOT_TRASHED, Some(&folder)));
    }
    if let Some(base) = input.base_revision {
        if base != folder.revision {
            return Err(folder_conflict(conflict::REVISION_MISMATCH, Some(&folder)));
        }
    }
    let doomed_entries: Vec<String> = files
        .entries
        .values()
        .filter(|e| {
            e.org_id == org
                && e.workspace_id == ws
                && e.trashed_at.is_some()
                && (e.folder_id.as_deref() == Some(folder.id.as_str())
                    || is_inside(&e.path_key, &folder.path_key))
        })
        .map(|e| e.id.clone())
        .collect();
    for eid in &doomed_entries {
        if files.entry_pinned(eid) {
            return Err(folder_conflict(conflict::PINNED, Some(&folder)));
        }
    }
    let doomed_folders: Vec<String> = files
        .folders
        .values()
        .filter(|f| {
            f.org_id == org
                && f.workspace_id == ws
                && f.trashed_at.is_some()
                && (f.id == folder.id || is_inside(&f.path_key, &folder.path_key))
        })
        .map(|f| f.id.clone())
        .collect();
    for eid in &doomed_entries {
        purge_entry(tables, eid, i64::MIN);
    }
    for fid in &doomed_folders {
        tables.team_files.folders.remove(fid);
        tables.team_files.grants.retain(|_, g| {
            !(g.resource_kind == TeamFileResourceKind::Folder && g.resource_id == *fid)
        });
    }
    tables.team_files.bump_seq(org, ws);
    if let Some(ctx) = input.audit {
        tables.authorization_audit.push(make_audit_event(
            &ctx,
            org,
            ws,
            "workspace.teamFiles.folder.purge",
            serde_json::json!({
                "resourceType": "team_file_folder",
                "resourceId": folder.id,
                "path": folder.path,
                "purgedEntries": doomed_entries.len(),
            }),
        ));
    }
    Ok(FolderPurged {
        folder,
        purged_entries: doomed_entries.len() as u64,
    })
}

pub(crate) fn mem_list_grants(
    files: &MemoryTeamFiles,
    org_id: &str,
    workspace_id: &str,
    resource: Option<(TeamFileResourceKind, &str)>,
    now: i64,
) -> Vec<TeamFileGrant> {
    let mut grants: Vec<TeamFileGrant> = files
        .grants
        .values()
        .filter(|g| {
            g.org_id == org_id
                && g.workspace_id == workspace_id
                && g.active_at(now)
                && resource.map_or(true, |(kind, rid)| {
                    g.resource_kind == kind && g.resource_id == rid
                })
        })
        .cloned()
        .collect();
    grants.sort_by(|a, b| {
        b.granted_at
            .cmp(&a.granted_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    grants
}

pub(crate) fn mem_upsert_grant(
    tables: &mut Tables,
    input: UpsertGrant,
) -> Result<TeamFileGrant, StoreError> {
    let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
    // Verify target resource exists and is live.
    match input.resource_kind {
        TeamFileResourceKind::Folder => {
            let exists = tables
                .team_files
                .folders
                .get(&input.resource_id)
                .is_some_and(|f| f.org_id == org && f.workspace_id == ws && f.trashed_at.is_none());
            if !exists {
                return Err(StoreError::NotFound);
            }
        }
        TeamFileResourceKind::Entry => {
            let exists = tables
                .team_files
                .entries
                .get(&input.resource_id)
                .is_some_and(|e| e.org_id == org && e.workspace_id == ws && e.trashed_at.is_none());
            if !exists {
                return Err(StoreError::NotFound);
            }
        }
    }
    let existing_id = tables
        .team_files
        .grants
        .values()
        .find(|g| {
            g.org_id == org
                && g.workspace_id == ws
                && g.resource_kind == input.resource_kind
                && g.resource_id == input.resource_id
                && g.grantee_user_id == input.grantee_user_id
                && g.revoked_at.is_none()
        })
        .map(|g| g.id.clone());

    let grant = if let Some(id) = existing_id {
        let g = tables.team_files.grants.get_mut(&id).unwrap();
        g.permission = input.permission;
        g.expires_at = input.expires_at;
        g.granted_by_user_id = Some(input.actor_user_id.clone());
        g.granted_at = input.now;
        g.clone()
    } else {
        let g = TeamFileGrant {
            id: new_id("tfg_"),
            org_id: org.to_owned(),
            workspace_id: ws.to_owned(),
            resource_kind: input.resource_kind,
            resource_id: input.resource_id.clone(),
            grantee_user_id: input.grantee_user_id.clone(),
            permission: input.permission,
            granted_by_user_id: Some(input.actor_user_id.clone()),
            granted_at: input.now,
            expires_at: input.expires_at,
            revoked_at: None,
            revoked_by_user_id: None,
        };
        tables.team_files.grants.insert(g.id.clone(), g.clone());
        g
    };
    if let Some(ctx) = input.audit {
        tables.authorization_audit.push(make_audit_event(
            &ctx,
            org,
            ws,
            "workspace.teamFiles.grant.create",
            serde_json::json!({
                "grantId": grant.id,
                "resourceKind": grant.resource_kind.as_str(),
                "resourceId": grant.resource_id,
                "granteeUserId": grant.grantee_user_id,
                "permission": grant.permission.as_str(),
                "expiresAt": grant.expires_at,
            }),
        ));
    }
    Ok(grant)
}

pub(crate) fn mem_revoke_grant(
    tables: &mut Tables,
    org_id: &str,
    workspace_id: &str,
    grant_id: &str,
    actor_user_id: &str,
    now: i64,
    audit: Option<AuditContext>,
) -> Result<TeamFileGrant, StoreError> {
    let grant = tables
        .team_files
        .grants
        .get_mut(grant_id)
        .filter(|g| g.org_id == org_id && g.workspace_id == workspace_id)
        .ok_or(StoreError::NotFound)?;
    if grant.revoked_at.is_none() {
        grant.revoked_at = Some(now);
        grant.revoked_by_user_id = Some(actor_user_id.to_owned());
    }
    let out = grant.clone();
    if let Some(ctx) = audit {
        tables.authorization_audit.push(make_audit_event(
            &ctx,
            org_id,
            workspace_id,
            "workspace.teamFiles.grant.revoke",
            serde_json::json!({
                "grantId": out.id,
                "resourceKind": out.resource_kind.as_str(),
                "resourceId": out.resource_id,
                "granteeUserId": out.grantee_user_id,
            }),
        ));
    }
    Ok(out)
}

pub(crate) fn mem_list_access_requests(
    files: &MemoryTeamFiles,
    org_id: &str,
    workspace_id: &str,
    requester_only: Option<&str>,
    status: Option<AccessRequestStatus>,
) -> Vec<TeamFileAccessRequest> {
    let mut rows: Vec<TeamFileAccessRequest> = files
        .access_requests
        .values()
        .filter(|r| {
            r.org_id == org_id
                && r.workspace_id == workspace_id
                && requester_only.map_or(true, |u| r.requester_user_id == u)
                && status.map_or(true, |s| r.status == s)
        })
        .cloned()
        .map(|mut r| {
            r.resource_path = match r.resource_kind {
                TeamFileResourceKind::Folder => {
                    files.folders.get(&r.resource_id).map(|f| f.path.clone())
                }
                TeamFileResourceKind::Entry => {
                    files.entries.get(&r.resource_id).map(|e| e.path.clone())
                }
            };
            r
        })
        .collect();
    rows.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    rows
}

pub(crate) fn mem_create_access_request(
    tables: &mut Tables,
    input: CreateAccessRequest,
) -> Result<TeamFileAccessRequest, StoreError> {
    let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
    let resource_path = match input.resource_kind {
        TeamFileResourceKind::Folder => tables
            .team_files
            .folders
            .get(&input.resource_id)
            .filter(|f| f.org_id == org && f.workspace_id == ws && f.trashed_at.is_none())
            .map(|f| f.path.clone())
            .ok_or(StoreError::NotFound)?,
        TeamFileResourceKind::Entry => tables
            .team_files
            .entries
            .get(&input.resource_id)
            .filter(|e| e.org_id == org && e.workspace_id == ws && e.trashed_at.is_none())
            .map(|e| e.path.clone())
            .ok_or(StoreError::NotFound)?,
    };
    if let Some(existing) = tables.team_files.access_requests.values().find(|r| {
        r.org_id == org
            && r.workspace_id == ws
            && r.resource_kind == input.resource_kind
            && r.resource_id == input.resource_id
            && r.requester_user_id == input.requester_user_id
            && r.status == AccessRequestStatus::Pending
    }) {
        return Err(StoreError::Conflict(serde_json::json!({
            "reason": conflict::ACCESS_REQUEST_EXISTS,
            "request": existing,
        })));
    }
    let req = TeamFileAccessRequest {
        id: new_id("tfar_"),
        org_id: org.to_owned(),
        workspace_id: ws.to_owned(),
        resource_kind: input.resource_kind,
        resource_id: input.resource_id,
        resource_path: Some(resource_path),
        requester_user_id: input.requester_user_id,
        requested_permission: input.requested_permission,
        reason: input.reason,
        status: AccessRequestStatus::Pending,
        reviewed_by_user_id: None,
        reviewed_at: None,
        review_note: None,
        grant_id: None,
        created_at: input.now,
        updated_at: input.now,
    };
    tables
        .team_files
        .access_requests
        .insert(req.id.clone(), req.clone());
    if let Some(ctx) = input.audit {
        tables.authorization_audit.push(make_audit_event(
            &ctx,
            org,
            ws,
            "workspace.teamFiles.accessRequest.create",
            serde_json::json!({
                "requestId": req.id,
                "resourceKind": req.resource_kind.as_str(),
                "resourceId": req.resource_id,
                "requestedPermission": req.requested_permission.as_str(),
            }),
        ));
    }
    Ok(req)
}

pub(crate) fn mem_review_access_request(
    tables: &mut Tables,
    input: ReviewAccessRequest,
) -> Result<ReviewedAccessRequest, StoreError> {
    let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
    let req = tables
        .team_files
        .access_requests
        .get(&input.request_id)
        .filter(|r| r.org_id == org && r.workspace_id == ws)
        .cloned()
        .ok_or(StoreError::NotFound)?;
    if req.status != AccessRequestStatus::Pending {
        return Err(StoreError::Conflict(serde_json::json!({
            "reason": conflict::REVISION_MISMATCH,
            "request": req,
        })));
    }
    let grant = if input.approve {
        let perm = input.permission.unwrap_or(req.requested_permission);
        Some(mem_upsert_grant(
            tables,
            UpsertGrant {
                org_id: org.to_owned(),
                workspace_id: ws.to_owned(),
                resource_kind: req.resource_kind,
                resource_id: req.resource_id.clone(),
                grantee_user_id: req.requester_user_id.clone(),
                permission: perm,
                expires_at: input.expires_at,
                actor_user_id: input.reviewer_user_id.clone(),
                now: input.now,
                audit: None,
            },
        )?)
    } else {
        None
    };

    let stored = tables
        .team_files
        .access_requests
        .get_mut(&req.id)
        .ok_or(StoreError::NotFound)?;
    stored.status = if input.approve {
        AccessRequestStatus::Approved
    } else {
        AccessRequestStatus::Denied
    };
    stored.reviewed_by_user_id = Some(input.reviewer_user_id);
    stored.reviewed_at = Some(input.now);
    stored.review_note = input.note;
    stored.grant_id = grant.as_ref().map(|g| g.id.clone());
    stored.updated_at = input.now;
    let updated = stored.clone();

    if let Some(ctx) = input.audit {
        let action = if input.approve {
            "workspace.teamFiles.accessRequest.approve"
        } else {
            "workspace.teamFiles.accessRequest.deny"
        };
        tables.authorization_audit.push(make_audit_event(
            &ctx,
            org,
            ws,
            action,
            serde_json::json!({
                "requestId": updated.id,
                "resourceKind": updated.resource_kind.as_str(),
                "resourceId": updated.resource_id,
                "requesterUserId": updated.requester_user_id,
                "grantId": updated.grant_id,
            }),
        ));
    }
    Ok(ReviewedAccessRequest {
        request: updated,
        grant,
    })
}

pub(crate) fn mem_search_workspace(
    files: &MemoryTeamFiles,
    query: &SearchWorkspaceQuery,
) -> Result<TeamFileSearchPage, StoreError> {
    let needle = query.query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(TeamFileSearchPage {
            items: Vec::new(),
            next_cursor: None,
        });
    }
    let scope_prefix = match &query.folder_id {
        Some(fid) => {
            let folder = files
                .folders
                .get(fid)
                .filter(|f| {
                    f.org_id == query.org_id
                        && f.workspace_id == query.workspace_id
                        && f.trashed_at.is_none()
                })
                .ok_or(StoreError::NotFound)?;
            if !effective_access_for_path_memory(
                files,
                &query.org_id,
                &query.workspace_id,
                &folder.path_key,
                None,
                true,
                &query.actor,
            )
            .can_read()
            {
                return Err(StoreError::Forbidden);
            }
            Some(folder.path_key.clone())
        }
        None => None,
    };

    let mut hits: Vec<(String, TeamFileSearchHit)> = Vec::new();
    for folder in files.folders.values() {
        if folder.org_id != query.org_id
            || folder.workspace_id != query.workspace_id
            || folder.trashed_at.is_some()
        {
            continue;
        }
        if let Some(prefix) = &scope_prefix {
            if !is_inside(&folder.path_key, prefix) {
                continue;
            }
        }
        let Some(match_field) = search_match_field(&folder.name, &folder.path, &needle) else {
            continue;
        };
        if !effective_access_for_path_memory(
            files,
            &query.org_id,
            &query.workspace_id,
            &folder.path_key,
            None,
            true,
            &query.actor,
        )
        .can_read()
        {
            continue;
        }
        let sort_key = format!("f:{}:{}", query.workspace_id, folder.path_key);
        hits.push((
            sort_key,
            TeamFileSearchHit {
                workspace_id: query.workspace_id.clone(),
                workspace_name: query.workspace_name.clone(),
                kind: TeamFileResourceKind::Folder,
                entry: None,
                folder: Some(folder.clone()),
                match_field,
            },
        ));
    }

    for row in files.live(&query.org_id, &query.workspace_id) {
        if let Some(prefix) = &scope_prefix {
            if !is_inside(&row.path_key, prefix) {
                continue;
            }
        }
        let name = row.path.rsplit('/').next().unwrap_or(&row.path);
        let Some(match_field) = search_match_field(name, &row.path, &needle) else {
            continue;
        };
        if !effective_access_for_path_memory(
            files,
            &query.org_id,
            &query.workspace_id,
            &row.path_key,
            Some(&row.id),
            false,
            &query.actor,
        )
        .can_read()
        {
            continue;
        }
        let entry = files.assemble(row)?;
        let sort_key = format!("e:{}:{}", query.workspace_id, row.path_key);
        hits.push((
            sort_key,
            TeamFileSearchHit {
                workspace_id: query.workspace_id.clone(),
                workspace_name: query.workspace_name.clone(),
                kind: TeamFileResourceKind::Entry,
                entry: Some(Box::new(entry)),
                folder: None,
                match_field,
            },
        ));
    }

    hits.sort_by(|a, b| a.0.cmp(&b.0));
    let filtered: Vec<(String, TeamFileSearchHit)> = hits
        .into_iter()
        .filter(|(k, _)| query.cursor.as_deref().is_none_or(|c| k.as_str() > c))
        .take(query.limit + 1)
        .collect();
    let has_more = filtered.len() > query.limit;
    let slice: Vec<(String, TeamFileSearchHit)> = filtered.into_iter().take(query.limit).collect();
    let next_cursor = if has_more {
        slice.last().map(|(k, _)| k.clone())
    } else {
        None
    };
    Ok(TeamFileSearchPage {
        items: slice.into_iter().map(|(_, hit)| hit).collect(),
        next_cursor,
    })
}

pub(crate) fn mem_search_org(
    files: &MemoryTeamFiles,
    query: &SearchOrgQuery,
) -> Result<TeamFileSearchPage, StoreError> {
    let needle = query.query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(TeamFileSearchPage {
            items: Vec::new(),
            next_cursor: None,
        });
    }
    let mut candidate_ws: HashSet<String> = query.workspace_caps.keys().cloned().collect();
    for grant in files.grants.values() {
        if grant.org_id == query.org_id
            && grant.grantee_user_id == query.actor_user_id
            && grant.active_at(query.now)
        {
            candidate_ws.insert(grant.workspace_id.clone());
        }
    }
    let mut all_hits: Vec<(String, TeamFileSearchHit)> = Vec::new();
    let mut ws_list: Vec<String> = candidate_ws.into_iter().collect();
    ws_list.sort();
    for ws_id in ws_list {
        let ws_cap = query.workspace_caps.get(&ws_id).map(|(_, cap)| *cap);
        let ws_name = query
            .workspace_caps
            .get(&ws_id)
            .map(|(n, _)| n.clone())
            .or_else(|| query.workspace_names.get(&ws_id).cloned());
        let actor = TeamFileActorContext {
            user_id: query.actor_user_id.clone(),
            workspace_capability: ws_cap,
            token_scope: None,
            now: query.now,
        };
        let sub = mem_search_workspace(
            files,
            &SearchWorkspaceQuery {
                org_id: query.org_id.clone(),
                workspace_id: ws_id.clone(),
                workspace_name: ws_name,
                query: query.query.clone(),
                folder_id: None,
                actor,
                cursor: query.cursor.clone(),
                limit: query.limit + 1,
            },
        )?;
        for hit in sub.items {
            let key = match (&hit.kind, &hit.folder, &hit.entry) {
                (TeamFileResourceKind::Folder, Some(f), _) => format!("f:{}:{}", ws_id, f.path_key),
                (TeamFileResourceKind::Entry, _, Some(e)) => format!("e:{}:{}", ws_id, e.path_key),
                _ => continue,
            };
            all_hits.push((key, hit));
        }
    }
    all_hits.sort_by(|a, b| a.0.cmp(&b.0));
    let filtered: Vec<(String, TeamFileSearchHit)> = all_hits
        .into_iter()
        .filter(|(k, _)| query.cursor.as_deref().is_none_or(|c| k.as_str() > c))
        .take(query.limit + 1)
        .collect();
    let has_more = filtered.len() > query.limit;
    let slice: Vec<(String, TeamFileSearchHit)> = filtered.into_iter().take(query.limit).collect();
    let next_cursor = if has_more {
        slice.last().map(|(k, _)| k.clone())
    } else {
        None
    };
    Ok(TeamFileSearchPage {
        items: slice.into_iter().map(|(_, h)| h).collect(),
        next_cursor,
    })
}

pub(crate) fn mem_shared_with_me(
    tables: &Tables,
    org_id: &str,
    user_id: &str,
    now: i64,
    cursor: Option<&str>,
    limit: usize,
) -> Result<TeamFileSharedPage, StoreError> {
    let files = &tables.team_files;
    let mut rows: Vec<(String, TeamFileSharedItem)> = Vec::new();
    for grant in files.grants.values() {
        if grant.org_id != org_id || grant.grantee_user_id != user_id || !grant.active_at(now) {
            continue;
        }
        let ws_name = tables
            .workspaces
            .get(&(org_id.to_owned(), grant.workspace_id.clone()))
            .map(|w| w.name.clone());
        let item = match grant.resource_kind {
            TeamFileResourceKind::Entry => {
                let Some(entry_row) = files.entries.get(&grant.resource_id).filter(|e| {
                    e.org_id == org_id
                        && e.workspace_id == grant.workspace_id
                        && e.trashed_at.is_none()
                }) else {
                    continue;
                };
                let entry = files.assemble(entry_row)?;
                TeamFileSharedItem {
                    workspace_id: grant.workspace_id.clone(),
                    workspace_name: ws_name,
                    grant: grant.clone(),
                    entry: Some(Box::new(entry)),
                    folder: None,
                }
            }
            TeamFileResourceKind::Folder => {
                let Some(folder) = files.folders.get(&grant.resource_id).filter(|f| {
                    f.org_id == org_id
                        && f.workspace_id == grant.workspace_id
                        && f.trashed_at.is_none()
                }) else {
                    continue;
                };
                TeamFileSharedItem {
                    workspace_id: grant.workspace_id.clone(),
                    workspace_name: ws_name,
                    grant: grant.clone(),
                    entry: None,
                    folder: Some(folder.clone()),
                }
            }
        };
        // Sort newest grant first using inverted timestamp + id.
        let sort_key = shared_cursor(grant);
        rows.push((sort_key, item));
    }
    rows.sort_by(|a, b| a.0.cmp(&b.0));
    let filtered: Vec<(String, TeamFileSharedItem)> = rows
        .into_iter()
        .filter(|(k, _)| cursor.is_none_or(|c| k.as_str() > c))
        .take(limit + 1)
        .collect();
    let has_more = filtered.len() > limit;
    let slice: Vec<(String, TeamFileSharedItem)> = filtered.into_iter().take(limit).collect();
    let next_cursor = if has_more {
        slice.last().map(|(k, _)| k.clone())
    } else {
        None
    };
    Ok(TeamFileSharedPage {
        items: slice.into_iter().map(|(_, i)| i).collect(),
        next_cursor,
    })
}

// ── PostgreSQL helpers ───────────────────────────────────────────────────────

pub(crate) const FOLDER_COLUMNS: &str =
    "id, org_id, workspace_id, parent_folder_id, name, path, path_key, \
     revision, restricted, trashed_at, trashed_by_user_id, trash_batch_id, \
     created_by_user_id, updated_by_user_id, created_at, updated_at";

const GRANT_COLUMNS: &str =
    "id, org_id, workspace_id, resource_kind, resource_id, grantee_user_id, \
     permission, granted_by_user_id, granted_at, expires_at, revoked_at, revoked_by_user_id";

const REQUEST_COLUMNS: &str =
    "id, org_id, workspace_id, resource_kind, resource_id, requester_user_id, \
     requested_permission, reason, status, reviewed_by_user_id, reviewed_at, review_note, \
     grant_id, created_at, updated_at";

pub(crate) fn folder_from_row(row: &Row) -> TeamFileFolder {
    TeamFileFolder {
        id: row.get("id"),
        org_id: row.get("org_id"),
        workspace_id: row.get("workspace_id"),
        parent_folder_id: row.get("parent_folder_id"),
        name: row.get("name"),
        path: row.get("path"),
        path_key: row.get("path_key"),
        revision: row.get("revision"),
        restricted: row.get("restricted"),
        trashed_at: row.get("trashed_at"),
        trashed_by_user_id: row.get("trashed_by_user_id"),
        trash_batch_id: row.get("trash_batch_id"),
        created_by_user_id: row.get("created_by_user_id"),
        updated_by_user_id: row.get("updated_by_user_id"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    }
}

fn grant_from_row(row: &Row) -> Result<TeamFileGrant, StoreError> {
    let kind: String = row.get("resource_kind");
    let perm: String = row.get("permission");
    Ok(TeamFileGrant {
        id: row.get("id"),
        org_id: row.get("org_id"),
        workspace_id: row.get("workspace_id"),
        resource_kind: TeamFileResourceKind::parse(&kind)
            .ok_or_else(|| StoreError::Corrupt(format!("grant resource_kind {kind:?}")))?,
        resource_id: row.get("resource_id"),
        grantee_user_id: row.get("grantee_user_id"),
        permission: TeamFileGrantPermission::parse(&perm)
            .ok_or_else(|| StoreError::Corrupt(format!("grant permission {perm:?}")))?,
        granted_by_user_id: row.get("granted_by_user_id"),
        granted_at: row.get("granted_at"),
        expires_at: row.get("expires_at"),
        revoked_at: row.get("revoked_at"),
        revoked_by_user_id: row.get("revoked_by_user_id"),
    })
}

fn request_from_row(
    row: &Row,
    resource_path: Option<String>,
) -> Result<TeamFileAccessRequest, StoreError> {
    let kind: String = row.get("resource_kind");
    let perm: String = row.get("requested_permission");
    let status: String = row.get("status");
    Ok(TeamFileAccessRequest {
        id: row.get("id"),
        org_id: row.get("org_id"),
        workspace_id: row.get("workspace_id"),
        resource_kind: TeamFileResourceKind::parse(&kind)
            .ok_or_else(|| StoreError::Corrupt(format!("request resource_kind {kind:?}")))?,
        resource_id: row.get("resource_id"),
        resource_path,
        requester_user_id: row.get("requester_user_id"),
        requested_permission: TeamFileGrantPermission::parse(&perm)
            .ok_or_else(|| StoreError::Corrupt(format!("request permission {perm:?}")))?,
        reason: row.get("reason"),
        status: AccessRequestStatus::parse(&status)
            .ok_or_else(|| StoreError::Corrupt(format!("request status {status:?}")))?,
        reviewed_by_user_id: row.get("reviewed_by_user_id"),
        reviewed_at: row.get("reviewed_at"),
        review_note: row.get("review_note"),
        grant_id: row.get("grant_id"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    })
}

impl PgStore {
    /// Ensure persistent ancestor folder rows exist for `path` inside an open
    /// transaction holding the workspace advisory lock; returns parent `folder_id`.
    pub(crate) async fn pg_ensure_folder_chain(
        &self,
        tx: &Transaction<'_>,
        org_id: &str,
        workspace_id: &str,
        path: &TeamPath,
        actor_user_id: Option<&str>,
        now: i64,
    ) -> Result<Option<String>, StoreError> {
        let segments: Vec<&str> = path.path.split('/').collect();
        if segments.len() <= 1 {
            return Ok(None);
        }
        let mut parent_id: Option<String> = None;
        let mut cur_path = String::new();
        for seg in &segments[..segments.len() - 1] {
            if !cur_path.is_empty() {
                cur_path.push('/');
            }
            cur_path.push_str(seg);
            let cur_key = path_key(&cur_path);
            let existing = tx
                .query_opt(
                    "SELECT id, path FROM team_file_folders \
                     WHERE org_id = $1 AND workspace_id = $2 AND path_key = $3 AND trashed_at IS NULL",
                    &[&org_id, &workspace_id, &cur_key],
                )
                .await
                .map_err(db)?;
            if let Some(row) = existing {
                cur_path = row.get("path");
                parent_id = Some(row.get("id"));
            } else {
                let id = new_id("tff_");
                tx.execute(
                    "INSERT INTO team_file_folders \
                     (id, org_id, workspace_id, parent_folder_id, name, path, path_key, revision, \
                      restricted, created_by_user_id, updated_by_user_id, created_at, updated_at) \
                     VALUES ($1,$2,$3,$4,$5,$6,$7,1,false,$8,$8,$9,$9)",
                    &[
                        &id,
                        &org_id,
                        &workspace_id,
                        &parent_id,
                        &seg,
                        &cur_path,
                        &cur_key,
                        &actor_user_id,
                        &now,
                    ],
                )
                .await
                .map_err(db)?;
                parent_id = Some(id);
            }
        }
        Ok(parent_id)
    }

    pub(crate) async fn pg_folders_for_keys(
        &self,
        tx: &Transaction<'_>,
        org_id: &str,
        workspace_id: &str,
        keys: &[String],
    ) -> Result<HashMap<String, TeamFileFolder>, StoreError> {
        if keys.is_empty() {
            return Ok(HashMap::new());
        }
        let rows = tx
            .query(
                &format!(
                    "SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                 WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NULL \
                   AND path_key = ANY($3)"
                ),
                &[&org_id, &workspace_id, &keys],
            )
            .await
            .map_err(db)?;
        Ok(rows
            .iter()
            .map(|row| {
                let folder = folder_from_row(row);
                (folder.path_key.clone(), folder)
            })
            .collect())
    }

    pub(crate) async fn pg_folder_chain_for_key(
        &self,
        tx: &Transaction<'_>,
        org_id: &str,
        workspace_id: &str,
        target_key: &str,
        include_self: bool,
    ) -> Result<Vec<TeamFileFolder>, StoreError> {
        let mut keys = ancestor_keys(target_key);
        if include_self && !target_key.is_empty() {
            keys.push(target_key.to_owned());
        }
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let rows = tx
            .query(
                &format!(
                    "SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                     WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NULL \
                       AND path_key = ANY($3) \
                     ORDER BY octet_length(path_key) ASC"
                ),
                &[&org_id, &workspace_id, &keys],
            )
            .await
            .map_err(db)?;
        Ok(rows.iter().map(folder_from_row).collect())
    }

    pub(crate) async fn pg_active_grants_for_user(
        &self,
        tx: &Transaction<'_>,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
        now: i64,
    ) -> Result<Vec<TeamFileGrant>, StoreError> {
        let rows = tx
            .query(
                &format!(
                    "SELECT {GRANT_COLUMNS} FROM team_file_grants \
                     WHERE org_id = $1 AND workspace_id = $2 AND grantee_user_id = $3 \
                       AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $4)"
                ),
                &[&org_id, &workspace_id, &user_id, &now],
            )
            .await
            .map_err(db)?;
        rows.iter().map(grant_from_row).collect()
    }

    pub(crate) async fn pg_effective_access_in_tx(
        &self,
        tx: &Transaction<'_>,
        org_id: &str,
        workspace_id: &str,
        target_key: &str,
        entry_id: Option<&str>,
        include_self_as_folder: bool,
        actor: &TeamFileActorContext,
    ) -> Result<TeamFileAccessLevel, StoreError> {
        let folders = self
            .pg_folder_chain_for_key(tx, org_id, workspace_id, target_key, include_self_as_folder)
            .await?;
        let grants = self
            .pg_active_grants_for_user(tx, org_id, workspace_id, &actor.user_id, actor.now)
            .await?;
        let folder_refs: Vec<&TeamFileFolder> = folders.iter().collect();
        let grant_refs: Vec<&TeamFileGrant> = grants.iter().collect();
        Ok(resolve_effective_access(
            actor,
            &folder_refs,
            entry_id,
            &grant_refs,
        ))
    }

    pub(crate) async fn pg_create_folder(
        &self,
        input: CreateFolder,
    ) -> Result<TeamFileFolder, StoreError> {
        let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        self.team_files_lock(&tx, org, ws).await?;
        if let Some(row) = tx
            .query_opt(
                &format!(
                    "SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                     WHERE org_id = $1 AND workspace_id = $2 AND path_key = $3 AND trashed_at IS NULL"
                ),
                &[&org, &ws, &input.path.key],
            )
            .await
            .map_err(db)?
        {
            return Err(folder_conflict(conflict::EXISTS, Some(&folder_from_row(&row))));
        }
        let mut blockers = input.path.ancestor_keys();
        blockers.push(input.path.key.clone());
        let clash = tx
            .query_opt(
                "SELECT id FROM team_file_entries \
                 WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NULL AND path_key = ANY($3) LIMIT 1",
                &[&org, &ws, &blockers],
            )
            .await
            .map_err(db)?;
        if clash.is_some() {
            return Err(folder_conflict(conflict::FOLDER_CLASH, None));
        }
        self.team_admit(&tx, org, ws, Requirement::New).await?;
        let parent_id = self
            .pg_ensure_folder_chain(
                &tx,
                org,
                ws,
                &input.path,
                Some(&input.actor_user_id),
                input.now,
            )
            .await?;
        let canonical_path = if let Some(pid) = &parent_id {
            let parent_path: String = tx
                .query_one(
                    "SELECT path FROM team_file_folders WHERE org_id = $1 AND id = $2",
                    &[&org, pid],
                )
                .await
                .map_err(db)?
                .get("path");
            format!("{parent_path}/{}", input.path.name())
        } else {
            input.path.name().to_owned()
        };
        let canonical_key = path_key(&canonical_path);
        let id = new_id("tff_");
        let name = input.path.name().to_owned();
        tx.execute(
            "INSERT INTO team_file_folders \
             (id, org_id, workspace_id, parent_folder_id, name, path, path_key, revision, \
              restricted, created_by_user_id, updated_by_user_id, created_at, updated_at) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8,$9,$9,$10,$10)",
            &[
                &id,
                &org,
                &ws,
                &parent_id,
                &name,
                &canonical_path,
                &canonical_key,
                &input.restricted,
                &input.actor_user_id,
                &input.now,
            ],
        )
        .await
        .map_err(db)?;
        self.team_bump_seq(&tx, org, ws).await?;
        if input.restricted {
            if let Some(ctx) = input.audit {
                let event = make_audit_event(
                    &ctx,
                    org,
                    ws,
                    "workspace.teamFiles.folder.restrict",
                    serde_json::json!({
                        "resourceType": "team_file_folder",
                        "resourceId": id,
                        "path": canonical_path,
                        "restricted": true,
                    }),
                );
                insert_authorization_audit(&tx, &event).await?;
            }
        }
        let row = tx
            .query_one(
                &format!(
                    "SELECT {FOLDER_COLUMNS} FROM team_file_folders WHERE org_id = $1 AND id = $2"
                ),
                &[&org, &id],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(folder_from_row(&row))
    }

    pub(crate) async fn pg_folder(
        &self,
        org_id: &str,
        workspace_id: &str,
        folder_id: &str,
    ) -> Result<Option<TeamFileFolder>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                &format!(
                    "SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                     WHERE org_id = $1 AND workspace_id = $2 AND id = $3"
                ),
                &[&org_id, &workspace_id, &folder_id],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(row.as_ref().map(folder_from_row))
    }

    pub(crate) async fn pg_folder_at(
        &self,
        org_id: &str,
        workspace_id: &str,
        target_key: &str,
    ) -> Result<Option<TeamFileFolder>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                &format!(
                    "SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                     WHERE org_id = $1 AND workspace_id = $2 AND path_key = $3 AND trashed_at IS NULL"
                ),
                &[&org_id, &workspace_id, &target_key],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(row.as_ref().map(folder_from_row))
    }

    pub(crate) async fn pg_update_folder(
        &self,
        input: UpdateFolder,
    ) -> Result<TeamFileFolder, StoreError> {
        let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        self.team_files_lock(&tx, org, ws).await?;
        let existing = tx
            .query_opt(
                &format!(
                    "SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                     WHERE org_id = $1 AND workspace_id = $2 AND id = $3 FOR UPDATE"
                ),
                &[&org, &ws, &input.folder_id],
            )
            .await
            .map_err(db)?
            .as_ref()
            .map(folder_from_row)
            .ok_or(StoreError::NotFound)?;
        if existing.trashed_at.is_some() {
            return Err(folder_conflict(TRASHED, Some(&existing)));
        }
        if let Some(base) = input.base_revision {
            if base != existing.revision {
                return Err(folder_conflict(
                    conflict::REVISION_MISMATCH,
                    Some(&existing),
                ));
            }
        }
        self.team_admit(&tx, org, ws, Requirement::Write).await?;

        let old_path = TeamPath {
            path: existing.path.clone(),
            key: existing.path_key.clone(),
        };
        let mut bumped_rev = false;
        if let Some(target) = input.target_path {
            if target.key != old_path.key || target.path != old_path.path {
                if is_inside(&target.key, &old_path.key) {
                    return Err(folder_conflict(conflict::INTO_ITSELF, Some(&existing)));
                }
                if target.key != old_path.key {
                    if let Some(occ) = tx
                        .query_opt(
                            &format!(
                                "SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                                 WHERE org_id = $1 AND workspace_id = $2 AND path_key = $3 \
                                   AND trashed_at IS NULL AND id <> $4"
                            ),
                            &[&org, &ws, &target.key, &existing.id],
                        )
                        .await
                        .map_err(db)?
                    {
                        return Err(folder_conflict(
                            conflict::PATH_OCCUPIED,
                            Some(&folder_from_row(&occ)),
                        ));
                    }
                }
                let mut blockers = target.ancestor_keys();
                blockers.push(target.key.clone());
                let file_clash = tx
                    .query_opt(
                        "SELECT id FROM team_file_entries \
                         WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NULL \
                           AND path_key = ANY($3) AND NOT (path_key LIKE $4) LIMIT 1",
                        &[&org, &ws, &blockers, &like_prefix(&old_path.key)],
                    )
                    .await
                    .map_err(db)?;
                if file_clash.is_some() {
                    return Err(folder_conflict(conflict::FOLDER_CLASH, None));
                }
                let new_parent_id = self
                    .pg_ensure_folder_chain(
                        &tx,
                        org,
                        ws,
                        &target,
                        Some(&input.actor_user_id),
                        input.now,
                    )
                    .await?;
                let canonical_target_path = if let Some(pid) = &new_parent_id {
                    let p: String = tx
                        .query_one(
                            "SELECT path FROM team_file_folders WHERE org_id = $1 AND id = $2",
                            &[&org, pid],
                        )
                        .await
                        .map_err(db)?
                        .get("path");
                    format!("{p}/{}", target.name())
                } else {
                    target.name().to_owned()
                };
                let canonical_target = normalize_path(&canonical_target_path)
                    .map_err(|_| StoreError::Policy(PATH_INVALID.into()))?;
                let seq = self.team_bump_seq(&tx, org, ws).await?;
                let desc_folders = tx
                    .query(
                        "SELECT id, path, path_key FROM team_file_folders \
                         WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NULL AND path_key LIKE $3",
                        &[&org, &ws, &like_prefix(&old_path.key)],
                    )
                    .await
                    .map_err(db)?;
                for row in desc_folders {
                    let fid: String = row.get("id");
                    let cur = TeamPath {
                        path: row.get("path"),
                        key: row.get("path_key"),
                    };
                    let rebased = cur
                        .rebased(&old_path, &canonical_target)
                        .map_err(|_| StoreError::Policy(PATH_INVALID.into()))?;
                    tx.execute(
                        "UPDATE team_file_folders SET path = $3, path_key = $4, revision = revision + 1, \
                           updated_by_user_id = $5, updated_at = $6 WHERE org_id = $1 AND id = $2",
                        &[&org, &fid, &rebased.path, &rebased.key, &input.actor_user_id, &input.now],
                    )
                    .await
                    .map_err(db)?;
                }
                let target_name = canonical_target.name().to_owned();
                tx.execute(
                    "UPDATE team_file_folders SET parent_folder_id = $3, name = $4, path = $5, path_key = $6, \
                       revision = revision + 1, updated_by_user_id = $7, updated_at = $8 WHERE org_id = $1 AND id = $2",
                    &[
                        &org,
                        &existing.id,
                        &new_parent_id,
                        &target_name,
                        &canonical_target.path,
                        &canonical_target.key,
                        &input.actor_user_id,
                        &input.now,
                    ],
                )
                .await
                .map_err(db)?;
                let desc_entries = tx
                    .query(
                        "SELECT id, path, path_key FROM team_file_entries \
                         WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NULL AND path_key LIKE $3",
                        &[&org, &ws, &like_prefix(&old_path.key)],
                    )
                    .await
                    .map_err(db)?;
                for row in desc_entries {
                    let eid: String = row.get("id");
                    let cur = TeamPath {
                        path: row.get("path"),
                        key: row.get("path_key"),
                    };
                    let rebased = cur
                        .rebased(&old_path, &canonical_target)
                        .map_err(|_| StoreError::Policy(PATH_INVALID.into()))?;
                    tx.execute(
                        "UPDATE team_file_entries SET path = $3, path_key = $4, revision = revision + 1, \
                           change_seq = $5, updated_by_user_id = $6, updated_at = $7 WHERE org_id = $1 AND id = $2",
                        &[&org, &eid, &rebased.path, &rebased.key, &seq, &input.actor_user_id, &input.now],
                    )
                    .await
                    .map_err(db)?;
                }
                bumped_rev = true;
            }
        }
        if let Some(restricted) = input.restricted {
            if restricted != existing.restricted {
                let inc: i64 = if bumped_rev { 0 } else { 1 };
                tx.execute(
                    "UPDATE team_file_folders SET restricted = $3, revision = revision + $4, \
                       updated_by_user_id = $5, updated_at = $6 WHERE org_id = $1 AND id = $2",
                    &[
                        &org,
                        &existing.id,
                        &restricted,
                        &inc,
                        &input.actor_user_id,
                        &input.now,
                    ],
                )
                .await
                .map_err(db)?;
                self.team_bump_seq(&tx, org, ws).await?;
                if let Some(ctx) = input.audit {
                    let event = make_audit_event(
                        &ctx,
                        org,
                        ws,
                        "workspace.teamFiles.folder.restrict",
                        serde_json::json!({
                            "resourceType": "team_file_folder",
                            "resourceId": existing.id,
                            "restricted": restricted,
                        }),
                    );
                    insert_authorization_audit(&tx, &event).await?;
                }
            }
        }
        let row = tx
            .query_one(
                &format!(
                    "SELECT {FOLDER_COLUMNS} FROM team_file_folders WHERE org_id = $1 AND id = $2"
                ),
                &[&org, &existing.id],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(folder_from_row(&row))
    }

    pub(crate) async fn pg_trash_folder_by_id(
        &self,
        input: TrashFolderById,
    ) -> Result<FolderTrashed, StoreError> {
        let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        self.team_files_lock(&tx, org, ws).await?;
        let folder = tx
            .query_opt(
                &format!(
                    "SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                     WHERE org_id = $1 AND workspace_id = $2 AND id = $3 FOR UPDATE"
                ),
                &[&org, &ws, &input.folder_id],
            )
            .await
            .map_err(db)?
            .as_ref()
            .map(folder_from_row)
            .ok_or(StoreError::NotFound)?;
        if let Some(base) = input.base_revision {
            if base != folder.revision {
                return Err(folder_conflict(conflict::REVISION_MISMATCH, Some(&folder)));
            }
        }
        if folder.trashed_at.is_some() {
            tx.commit().await.map_err(db)?;
            return Ok(FolderTrashed {
                trashed: 0,
                entry_ids: Vec::new(),
                folder_id: Some(folder.id),
                trash_batch_id: folder.trash_batch_id,
            });
        }
        let rows: Vec<(String, i64)> = tx
            .query(
                "SELECT id, change_seq FROM team_file_entries \
                 WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NULL AND path_key LIKE $3 \
                 ORDER BY path_key COLLATE \"C\" FOR UPDATE",
                &[&org, &ws, &like_prefix(&folder.path_key)],
            )
            .await
            .map_err(db)?
            .iter()
            .map(|r| (r.get("id"), r.get("change_seq")))
            .collect();
        if let Some(base) = input.base_seq {
            if rows.iter().any(|(_, seq)| *seq > base) {
                return Err(folder_conflict(conflict::FOLDER_CHANGED, Some(&folder)));
            }
        }
        let entry_ids: Vec<String> = rows.into_iter().map(|(id, _)| id).collect();
        let batch_id = new_id("tbt_");
        let seq = self.team_bump_seq(&tx, org, ws).await?;
        tx.execute(
            "UPDATE team_file_folders SET trashed_at = $4, trashed_by_user_id = $5, trash_batch_id = $6, \
               revision = revision + 1, updated_by_user_id = $5, updated_at = $4 \
             WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NULL \
               AND (id = $3 OR path_key LIKE $7)",
            &[
                &org,
                &ws,
                &folder.id,
                &input.now,
                &input.actor_user_id,
                &batch_id,
                &like_prefix(&folder.path_key),
            ],
        )
        .await
        .map_err(db)?;
        if !entry_ids.is_empty() {
            tx.execute(
                "UPDATE team_file_entries SET trashed_at = $3, trashed_by_user_id = $4, trash_batch_id = $6, \
                   revision = revision + 1, change_seq = $5, updated_by_user_id = $4, updated_at = $3 \
                 WHERE org_id = $1 AND id = ANY($2)",
                &[&org, &entry_ids, &input.now, &input.actor_user_id, &seq, &batch_id],
            )
            .await
            .map_err(db)?;
        }
        tx.commit().await.map_err(db)?;
        Ok(FolderTrashed {
            trashed: entry_ids.len() as u64,
            entry_ids,
            folder_id: Some(folder.id),
            trash_batch_id: Some(batch_id),
        })
    }

    pub(crate) async fn pg_restore_folder(
        &self,
        input: RestoreFolder,
    ) -> Result<FolderRestored, StoreError> {
        let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        self.team_files_lock(&tx, org, ws).await?;
        let folder = tx
            .query_opt(
                &format!(
                    "SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                     WHERE org_id = $1 AND workspace_id = $2 AND id = $3 FOR UPDATE"
                ),
                &[&org, &ws, &input.folder_id],
            )
            .await
            .map_err(db)?
            .as_ref()
            .map(folder_from_row)
            .ok_or(StoreError::NotFound)?;
        if let Some(base) = input.base_revision {
            if base != folder.revision {
                return Err(folder_conflict(conflict::REVISION_MISMATCH, Some(&folder)));
            }
        }
        if folder.trashed_at.is_none() {
            tx.commit().await.map_err(db)?;
            return Ok(FolderRestored {
                folder,
                restored_entries: 0,
                entry_ids: Vec::new(),
            });
        }
        let old_path = TeamPath {
            path: folder.path.clone(),
            key: folder.path_key.clone(),
        };
        let target = input.target_path.unwrap_or_else(|| old_path.clone());
        if let Some(occ) = tx
            .query_opt(
                &format!(
                    "SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                     WHERE org_id = $1 AND workspace_id = $2 AND path_key = $3 AND trashed_at IS NULL"
                ),
                &[&org, &ws, &target.key],
            )
            .await
            .map_err(db)?
        {
            return Err(folder_conflict(
                conflict::PATH_OCCUPIED,
                Some(&folder_from_row(&occ)),
            ));
        }
        let mut blockers = target.ancestor_keys();
        blockers.push(target.key.clone());
        let clash = tx
            .query_opt(
                "SELECT id FROM team_file_entries \
                 WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NULL \
                   AND (path_key = ANY($3) OR path_key LIKE $4) LIMIT 1",
                &[&org, &ws, &blockers, &like_prefix(&target.key)],
            )
            .await
            .map_err(db)?;
        if clash.is_some() {
            return Err(folder_conflict(conflict::FOLDER_CLASH, None));
        }
        self.team_admit(&tx, org, ws, Requirement::Write).await?;
        let new_parent_id = self
            .pg_ensure_folder_chain(&tx, org, ws, &target, Some(&input.actor_user_id), input.now)
            .await?;
        let canonical_target_path = if let Some(pid) = &new_parent_id {
            let p: String = tx
                .query_one(
                    "SELECT path FROM team_file_folders WHERE org_id = $1 AND id = $2",
                    &[&org, pid],
                )
                .await
                .map_err(db)?
                .get("path");
            format!("{p}/{}", target.name())
        } else {
            target.name().to_owned()
        };
        let canonical_target = normalize_path(&canonical_target_path)
            .map_err(|_| StoreError::Policy(PATH_INVALID.into()))?;
        let seq = self.team_bump_seq(&tx, org, ws).await?;
        let target_name = canonical_target.name().to_owned();
        tx.execute(
            "UPDATE team_file_folders SET parent_folder_id = $3, name = $4, path = $5, path_key = $6, \
               trashed_at = NULL, trashed_by_user_id = NULL, trash_batch_id = NULL, \
               revision = revision + 1, updated_by_user_id = $7, updated_at = $8 \
             WHERE org_id = $1 AND id = $2",
            &[
                &org,
                &folder.id,
                &new_parent_id,
                &target_name,
                &canonical_target.path,
                &canonical_target.key,
                &input.actor_user_id,
                &input.now,
            ],
        )
        .await
        .map_err(db)?;

        let desc_folders = tx
            .query(
                "SELECT id, path, path_key FROM team_file_folders \
                 WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NOT NULL \
                   AND id <> $3 AND path_key LIKE $4 \
                   AND ($5::text IS NULL OR trash_batch_id = $5)",
                &[
                    &org,
                    &ws,
                    &folder.id,
                    &like_prefix(&old_path.key),
                    &folder.trash_batch_id,
                ],
            )
            .await
            .map_err(db)?;
        for row in desc_folders {
            let fid: String = row.get("id");
            let cur = TeamPath {
                path: row.get("path"),
                key: row.get("path_key"),
            };
            let rebased = cur
                .rebased(&old_path, &canonical_target)
                .map_err(|_| StoreError::Policy(PATH_INVALID.into()))?;
            tx.execute(
                "UPDATE team_file_folders SET path = $3, path_key = $4, trashed_at = NULL, \
                   trashed_by_user_id = NULL, trash_batch_id = NULL, revision = revision + 1, \
                   updated_by_user_id = $5, updated_at = $6 WHERE org_id = $1 AND id = $2",
                &[
                    &org,
                    &fid,
                    &rebased.path,
                    &rebased.key,
                    &input.actor_user_id,
                    &input.now,
                ],
            )
            .await
            .map_err(db)?;
        }

        let desc_entries = tx
            .query(
                "SELECT id, path, path_key FROM team_file_entries \
                 WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NOT NULL \
                   AND path_key LIKE $3 AND ($4::text IS NULL OR trash_batch_id = $4)",
                &[
                    &org,
                    &ws,
                    &like_prefix(&old_path.key),
                    &folder.trash_batch_id,
                ],
            )
            .await
            .map_err(db)?;
        let mut entry_ids = Vec::with_capacity(desc_entries.len());
        for row in desc_entries {
            let eid: String = row.get("id");
            let cur = TeamPath {
                path: row.get("path"),
                key: row.get("path_key"),
            };
            let rebased = cur
                .rebased(&old_path, &canonical_target)
                .map_err(|_| StoreError::Policy(PATH_INVALID.into()))?;
            tx.execute(
                "UPDATE team_file_entries SET path = $3, path_key = $4, trashed_at = NULL, \
                   trashed_by_user_id = NULL, trash_batch_id = NULL, revision = revision + 1, \
                   change_seq = $5, updated_by_user_id = $6, updated_at = $7 WHERE org_id = $1 AND id = $2",
                &[&org, &eid, &rebased.path, &rebased.key, &seq, &input.actor_user_id, &input.now],
            )
            .await
            .map_err(db)?;
            entry_ids.push(eid);
        }
        let updated = tx
            .query_one(
                &format!(
                    "SELECT {FOLDER_COLUMNS} FROM team_file_folders WHERE org_id = $1 AND id = $2"
                ),
                &[&org, &folder.id],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(FolderRestored {
            folder: folder_from_row(&updated),
            restored_entries: entry_ids.len() as u64,
            entry_ids,
        })
    }

    pub(crate) async fn pg_purge_folder(
        &self,
        input: PurgeFolder,
    ) -> Result<FolderPurged, StoreError> {
        let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        self.team_files_lock(&tx, org, ws).await?;
        let folder = tx
            .query_opt(
                &format!(
                    "SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                     WHERE org_id = $1 AND workspace_id = $2 AND id = $3 FOR UPDATE"
                ),
                &[&org, &ws, &input.folder_id],
            )
            .await
            .map_err(db)?
            .as_ref()
            .map(folder_from_row)
            .ok_or(StoreError::NotFound)?;
        if folder.trashed_at.is_none() {
            return Err(folder_conflict(conflict::NOT_TRASHED, Some(&folder)));
        }
        if let Some(base) = input.base_revision {
            if base != folder.revision {
                return Err(folder_conflict(conflict::REVISION_MISMATCH, Some(&folder)));
            }
        }
        let entry_ids: Vec<String> = tx
            .query(
                "SELECT id FROM team_file_entries \
                 WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NOT NULL \
                   AND (folder_id = $3 OR path_key LIKE $4) FOR UPDATE",
                &[&org, &ws, &folder.id, &like_prefix(&folder.path_key)],
            )
            .await
            .map_err(db)?
            .iter()
            .map(|r| r.get("id"))
            .collect();
        if !entry_ids.is_empty() {
            let has_pin: bool = tx
                .query_one(
                    "SELECT EXISTS (SELECT 1 FROM team_file_pins p \
                       JOIN team_file_versions v ON v.id = p.version_id \
                       WHERE p.org_id = $1 AND v.entry_id = ANY($2))",
                    &[&org, &entry_ids],
                )
                .await
                .map_err(db)?
                .get(0);
            if has_pin {
                return Err(folder_conflict(conflict::PINNED, Some(&folder)));
            }
            tx.execute(
                "DELETE FROM team_file_entries WHERE org_id = $1 AND id = ANY($2)",
                &[&org, &entry_ids],
            )
            .await
            .map_err(db)?;
        }
        tx.execute(
            "DELETE FROM team_file_grants \
             WHERE org_id = $1 AND workspace_id = $2 AND resource_kind = 'folder' \
               AND resource_id IN (SELECT id FROM team_file_folders \
                 WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NOT NULL \
                   AND (id = $3 OR path_key LIKE $4))",
            &[&org, &ws, &folder.id, &like_prefix(&folder.path_key)],
        )
        .await
        .map_err(db)?;
        tx.execute(
            "DELETE FROM team_file_folders \
             WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NOT NULL \
               AND (id = $3 OR path_key LIKE $4)",
            &[&org, &ws, &folder.id, &like_prefix(&folder.path_key)],
        )
        .await
        .map_err(db)?;
        self.team_bump_seq(&tx, org, ws).await?;
        if let Some(ctx) = input.audit {
            let event = make_audit_event(
                &ctx,
                org,
                ws,
                "workspace.teamFiles.folder.purge",
                serde_json::json!({
                    "resourceType": "team_file_folder",
                    "resourceId": folder.id,
                    "path": folder.path,
                    "purgedEntries": entry_ids.len(),
                }),
            );
            insert_authorization_audit(&tx, &event).await?;
        }
        tx.commit().await.map_err(db)?;
        Ok(FolderPurged {
            folder,
            purged_entries: entry_ids.len() as u64,
        })
    }

    pub(crate) async fn pg_list_grants(
        &self,
        org_id: &str,
        workspace_id: &str,
        resource: Option<(TeamFileResourceKind, &str)>,
        now: i64,
    ) -> Result<Vec<TeamFileGrant>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let kind = resource.map(|(k, _)| k.as_str());
        let rid = resource.map(|(_, id)| id);
        let rows = tx
            .query(
                &format!(
                    "SELECT {GRANT_COLUMNS} FROM team_file_grants \
                     WHERE org_id = $1 AND workspace_id = $2 AND revoked_at IS NULL \
                       AND (expires_at IS NULL OR expires_at > $3) \
                       AND ($4::text IS NULL OR resource_kind = $4) \
                       AND ($5::text IS NULL OR resource_id = $5) \
                     ORDER BY granted_at DESC, id ASC"
                ),
                &[&org_id, &workspace_id, &now, &kind, &rid],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        rows.iter().map(grant_from_row).collect()
    }

    pub(crate) async fn pg_upsert_grant(
        &self,
        input: UpsertGrant,
    ) -> Result<TeamFileGrant, StoreError> {
        let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        let exists: bool = match input.resource_kind {
            TeamFileResourceKind::Folder => tx
                .query_one(
                    "SELECT EXISTS (SELECT 1 FROM team_file_folders \
                     WHERE org_id = $1 AND workspace_id = $2 AND id = $3 AND trashed_at IS NULL)",
                    &[&org, &ws, &input.resource_id],
                )
                .await
                .map_err(db)?
                .get(0),
            TeamFileResourceKind::Entry => tx
                .query_one(
                    "SELECT EXISTS (SELECT 1 FROM team_file_entries \
                     WHERE org_id = $1 AND workspace_id = $2 AND id = $3 AND trashed_at IS NULL)",
                    &[&org, &ws, &input.resource_id],
                )
                .await
                .map_err(db)?
                .get(0),
        };
        if !exists {
            return Err(StoreError::NotFound);
        }
        let kind = input.resource_kind.as_str();
        let perm = input.permission.as_str();
        let existing_id: Option<String> = tx
            .query_opt(
                "SELECT id FROM team_file_grants \
                 WHERE org_id = $1 AND workspace_id = $2 AND resource_kind = $3 \
                   AND resource_id = $4 AND grantee_user_id = $5 AND revoked_at IS NULL FOR UPDATE",
                &[&org, &ws, &kind, &input.resource_id, &input.grantee_user_id],
            )
            .await
            .map_err(db)?
            .map(|r| r.get("id"));
        let id = match existing_id {
            Some(existing) => {
                tx.execute(
                    "UPDATE team_file_grants SET permission = $3, expires_at = $4, \
                       granted_by_user_id = $5, granted_at = $6 WHERE org_id = $1 AND id = $2",
                    &[
                        &org,
                        &existing,
                        &perm,
                        &input.expires_at,
                        &input.actor_user_id,
                        &input.now,
                    ],
                )
                .await
                .map_err(db)?;
                existing
            }
            None => {
                let id = new_id("tfg_");
                tx.execute(
                    "INSERT INTO team_file_grants \
                     (id, org_id, workspace_id, resource_kind, resource_id, grantee_user_id, \
                      permission, granted_by_user_id, granted_at, expires_at) \
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
                    &[
                        &id,
                        &org,
                        &ws,
                        &kind,
                        &input.resource_id,
                        &input.grantee_user_id,
                        &perm,
                        &input.actor_user_id,
                        &input.now,
                        &input.expires_at,
                    ],
                )
                .await
                .map_err(db)?;
                id
            }
        };
        let row = tx
            .query_one(
                &format!(
                    "SELECT {GRANT_COLUMNS} FROM team_file_grants WHERE org_id = $1 AND id = $2"
                ),
                &[&org, &id],
            )
            .await
            .map_err(db)?;
        let grant = grant_from_row(&row)?;
        if let Some(ctx) = input.audit {
            let event = make_audit_event(
                &ctx,
                org,
                ws,
                "workspace.teamFiles.grant.create",
                serde_json::json!({
                    "grantId": grant.id,
                    "resourceKind": grant.resource_kind.as_str(),
                    "resourceId": grant.resource_id,
                    "granteeUserId": grant.grantee_user_id,
                    "permission": grant.permission.as_str(),
                    "expiresAt": grant.expires_at,
                }),
            );
            insert_authorization_audit(&tx, &event).await?;
        }
        tx.commit().await.map_err(db)?;
        Ok(grant)
    }

    pub(crate) async fn pg_revoke_grant(
        &self,
        org_id: &str,
        workspace_id: &str,
        grant_id: &str,
        actor_user_id: &str,
        now: i64,
        audit: Option<AuditContext>,
    ) -> Result<TeamFileGrant, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let row = tx
            .query_opt(
                &format!(
                    "UPDATE team_file_grants \
                     SET revoked_at = COALESCE(revoked_at, $4), \
                         revoked_by_user_id = COALESCE(revoked_by_user_id, $5) \
                     WHERE org_id = $1 AND workspace_id = $2 AND id = $3 \
                     RETURNING {GRANT_COLUMNS}"
                ),
                &[&org_id, &workspace_id, &grant_id, &now, &actor_user_id],
            )
            .await
            .map_err(db)?
            .ok_or(StoreError::NotFound)?;
        let grant = grant_from_row(&row)?;
        if let Some(ctx) = audit {
            let event = make_audit_event(
                &ctx,
                org_id,
                workspace_id,
                "workspace.teamFiles.grant.revoke",
                serde_json::json!({
                    "grantId": grant.id,
                    "resourceKind": grant.resource_kind.as_str(),
                    "resourceId": grant.resource_id,
                    "granteeUserId": grant.grantee_user_id,
                }),
            );
            insert_authorization_audit(&tx, &event).await?;
        }
        tx.commit().await.map_err(db)?;
        Ok(grant)
    }

    pub(crate) async fn pg_list_access_requests(
        &self,
        org_id: &str,
        workspace_id: &str,
        requester_only: Option<&str>,
        status: Option<AccessRequestStatus>,
    ) -> Result<Vec<TeamFileAccessRequest>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let status_str = status.map(AccessRequestStatus::as_str);
        let rows = tx
            .query(
                &format!(
                    "SELECT r.{}, COALESCE(f.path, e.path) AS resolved_path \
                     FROM team_file_access_requests r \
                     LEFT JOIN team_file_folders f ON r.resource_kind = 'folder' AND f.id = r.resource_id AND f.org_id = r.org_id \
                     LEFT JOIN team_file_entries e ON r.resource_kind = 'entry' AND e.id = r.resource_id AND e.org_id = r.org_id \
                     WHERE r.org_id = $1 AND r.workspace_id = $2 \
                       AND ($3::text IS NULL OR r.requester_user_id = $3) \
                       AND ($4::text IS NULL OR r.status = $4) \
                     ORDER BY r.created_at DESC, r.id ASC",
                    REQUEST_COLUMNS.replace(", ", ", r.")
                ),
                &[&org_id, &workspace_id, &requester_only, &status_str],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        rows.iter()
            .map(|row| request_from_row(row, row.get("resolved_path")))
            .collect()
    }

    pub(crate) async fn pg_create_access_request(
        &self,
        input: CreateAccessRequest,
    ) -> Result<TeamFileAccessRequest, StoreError> {
        let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        let resource_path: String = match input.resource_kind {
            TeamFileResourceKind::Folder => tx
                .query_opt(
                    "SELECT path FROM team_file_folders \
                     WHERE org_id = $1 AND workspace_id = $2 AND id = $3 AND trashed_at IS NULL",
                    &[&org, &ws, &input.resource_id],
                )
                .await
                .map_err(db)?
                .ok_or(StoreError::NotFound)?
                .get("path"),
            TeamFileResourceKind::Entry => tx
                .query_opt(
                    "SELECT path FROM team_file_entries \
                     WHERE org_id = $1 AND workspace_id = $2 AND id = $3 AND trashed_at IS NULL",
                    &[&org, &ws, &input.resource_id],
                )
                .await
                .map_err(db)?
                .ok_or(StoreError::NotFound)?
                .get("path"),
        };
        let kind = input.resource_kind.as_str();
        if let Some(existing) = tx
            .query_opt(
                &format!(
                    "SELECT {REQUEST_COLUMNS} FROM team_file_access_requests \
                     WHERE org_id = $1 AND workspace_id = $2 AND resource_kind = $3 \
                       AND resource_id = $4 AND requester_user_id = $5 AND status = 'pending'"
                ),
                &[
                    &org,
                    &ws,
                    &kind,
                    &input.resource_id,
                    &input.requester_user_id,
                ],
            )
            .await
            .map_err(db)?
        {
            let existing_req = request_from_row(&existing, Some(resource_path))?;
            return Err(StoreError::Conflict(serde_json::json!({
                "reason": conflict::ACCESS_REQUEST_EXISTS,
                "request": existing_req,
            })));
        }
        let id = new_id("tfar_");
        let perm = input.requested_permission.as_str();
        tx.execute(
            "INSERT INTO team_file_access_requests \
             (id, org_id, workspace_id, resource_kind, resource_id, requester_user_id, \
              requested_permission, reason, status, created_at, updated_at) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9,$9)",
            &[
                &id,
                &org,
                &ws,
                &kind,
                &input.resource_id,
                &input.requester_user_id,
                &perm,
                &input.reason,
                &input.now,
            ],
        )
        .await
        .map_err(db)?;
        let row = tx
            .query_one(
                &format!("SELECT {REQUEST_COLUMNS} FROM team_file_access_requests WHERE org_id = $1 AND id = $2"),
                &[&org, &id],
            )
            .await
            .map_err(db)?;
        let req = request_from_row(&row, Some(resource_path))?;
        if let Some(ctx) = input.audit {
            let event = make_audit_event(
                &ctx,
                org,
                ws,
                "workspace.teamFiles.accessRequest.create",
                serde_json::json!({
                    "requestId": req.id,
                    "resourceKind": req.resource_kind.as_str(),
                    "resourceId": req.resource_id,
                    "requestedPermission": req.requested_permission.as_str(),
                }),
            );
            insert_authorization_audit(&tx, &event).await?;
        }
        tx.commit().await.map_err(db)?;
        Ok(req)
    }

    pub(crate) async fn pg_review_access_request(
        &self,
        input: ReviewAccessRequest,
    ) -> Result<ReviewedAccessRequest, StoreError> {
        let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        let row = tx
            .query_opt(
                &format!(
                    "SELECT {REQUEST_COLUMNS} FROM team_file_access_requests \
                     WHERE org_id = $1 AND workspace_id = $2 AND id = $3 FOR UPDATE"
                ),
                &[&org, &ws, &input.request_id],
            )
            .await
            .map_err(db)?
            .ok_or(StoreError::NotFound)?;
        let req = request_from_row(&row, None)?;
        if req.status != AccessRequestStatus::Pending {
            return Err(StoreError::Conflict(serde_json::json!({
                "reason": conflict::REVISION_MISMATCH,
                "request": req,
            })));
        }
        let grant = if input.approve {
            let perm = input.permission.unwrap_or(req.requested_permission);
            let kind = req.resource_kind.as_str();
            let perm_str = perm.as_str();
            let existing_id: Option<String> = tx
                .query_opt(
                    "SELECT id FROM team_file_grants \
                     WHERE org_id = $1 AND workspace_id = $2 AND resource_kind = $3 \
                       AND resource_id = $4 AND grantee_user_id = $5 AND revoked_at IS NULL FOR UPDATE",
                    &[&org, &ws, &kind, &req.resource_id, &req.requester_user_id],
                )
                .await
                .map_err(db)?
                .map(|r| r.get("id"));
            let gid = match existing_id {
                Some(existing) => {
                    tx.execute(
                        "UPDATE team_file_grants SET permission = $3, expires_at = $4, \
                           granted_by_user_id = $5, granted_at = $6 WHERE org_id = $1 AND id = $2",
                        &[
                            &org,
                            &existing,
                            &perm_str,
                            &input.expires_at,
                            &input.reviewer_user_id,
                            &input.now,
                        ],
                    )
                    .await
                    .map_err(db)?;
                    existing
                }
                None => {
                    let gid = new_id("tfg_");
                    tx.execute(
                        "INSERT INTO team_file_grants \
                         (id, org_id, workspace_id, resource_kind, resource_id, grantee_user_id, \
                          permission, granted_by_user_id, granted_at, expires_at) \
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
                        &[
                            &gid,
                            &org,
                            &ws,
                            &kind,
                            &req.resource_id,
                            &req.requester_user_id,
                            &perm_str,
                            &input.reviewer_user_id,
                            &input.now,
                            &input.expires_at,
                        ],
                    )
                    .await
                    .map_err(db)?;
                    gid
                }
            };
            let grow = tx
                .query_one(
                    &format!("SELECT {GRANT_COLUMNS} FROM team_file_grants WHERE org_id = $1 AND id = $2"),
                    &[&org, &gid],
                )
                .await
                .map_err(db)?;
            Some(grant_from_row(&grow)?)
        } else {
            None
        };
        let status = if input.approve { "approved" } else { "denied" };
        let gid_ref = grant.as_ref().map(|g| g.id.as_str());
        tx.execute(
            "UPDATE team_file_access_requests \
             SET status = $3, reviewed_by_user_id = $4, reviewed_at = $5, review_note = $6, \
                 grant_id = $7, updated_at = $5 \
             WHERE org_id = $1 AND id = $2",
            &[
                &org,
                &req.id,
                &status,
                &input.reviewer_user_id,
                &input.now,
                &input.note,
                &gid_ref,
            ],
        )
        .await
        .map_err(db)?;
        let updated_row = tx
            .query_one(
                &format!("SELECT {REQUEST_COLUMNS} FROM team_file_access_requests WHERE org_id = $1 AND id = $2"),
                &[&org, &req.id],
            )
            .await
            .map_err(db)?;
        let updated = request_from_row(&updated_row, None)?;
        if let Some(ctx) = input.audit {
            let action = if input.approve {
                "workspace.teamFiles.accessRequest.approve"
            } else {
                "workspace.teamFiles.accessRequest.deny"
            };
            let event = make_audit_event(
                &ctx,
                org,
                ws,
                action,
                serde_json::json!({
                    "requestId": updated.id,
                    "resourceKind": updated.resource_kind.as_str(),
                    "resourceId": updated.resource_id,
                    "requesterUserId": updated.requester_user_id,
                    "grantId": updated.grant_id,
                }),
            );
            insert_authorization_audit(&tx, &event).await?;
        }
        tx.commit().await.map_err(db)?;
        Ok(ReviewedAccessRequest {
            request: updated,
            grant,
        })
    }

    pub(crate) async fn pg_search_workspace(
        &self,
        query: SearchWorkspaceQuery,
    ) -> Result<TeamFileSearchPage, StoreError> {
        let needle = query.query.trim().to_lowercase();
        if needle.is_empty() {
            return Ok(TeamFileSearchPage {
                items: Vec::new(),
                next_cursor: None,
            });
        }
        let mut client = self.client().await?;
        let tx = self.scoped_snapshot(&mut client, &query.org_id).await?;
        let scope_prefix = match &query.folder_id {
            Some(fid) => {
                let row = tx
                    .query_opt(
                        &format!(
                            "SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                             WHERE org_id = $1 AND workspace_id = $2 AND id = $3 AND trashed_at IS NULL"
                        ),
                        &[&query.org_id, &query.workspace_id, fid],
                    )
                    .await
                    .map_err(db)?
                    .ok_or(StoreError::NotFound)?;
                let folder = folder_from_row(&row);
                let level = self
                    .pg_effective_access_in_tx(
                        &tx,
                        &query.org_id,
                        &query.workspace_id,
                        &folder.path_key,
                        None,
                        true,
                        &query.actor,
                    )
                    .await?;
                if !level.can_read() {
                    return Err(StoreError::Forbidden);
                }
                Some(like_prefix(&folder.path_key))
            }
            None => None,
        };

        let page = self
            .pg_search_scopes(
                &tx,
                &query.org_id,
                &[SearchScope {
                    workspace_id: query.workspace_id.clone(),
                    workspace_name: query.workspace_name.clone(),
                    capability: query.actor.workspace_capability,
                }],
                &query.actor,
                scope_prefix.as_deref(),
                &needle,
                query.cursor.as_deref(),
                query.limit,
            )
            .await?;
        tx.commit().await.map_err(db)?;
        Ok(page)
    }

    /// One page of name matches across `scopes`, in the cursor's order:
    /// entries before folders, then `workspace:path_key` bytewise.
    ///
    /// The number of statements follows the page, not the number of
    /// workspaces: candidates of every scope come from one ordered read, and
    /// the grants and ancestor folders that decide access are read per batch.
    /// Batches grow while access filters candidates out, so a scope full of
    /// restricted matches does not turn into one read per page.
    #[allow(clippy::too_many_arguments)]
    async fn pg_search_scopes(
        &self,
        tx: &Transaction<'_>,
        org_id: &str,
        scopes: &[SearchScope],
        actor: &TeamFileActorContext,
        path_scope: Option<&str>,
        needle: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<TeamFileSearchPage, StoreError> {
        const MAX_BATCH: usize = 1_000;
        let workspace_ids: Vec<&str> = scopes.iter().map(|s| s.workspace_id.as_str()).collect();
        let actors: HashMap<&str, (&SearchScope, TeamFileActorContext)> = scopes
            .iter()
            .map(|scope| {
                let actor = TeamFileActorContext {
                    workspace_capability: scope.capability,
                    ..actor.clone()
                };
                (scope.workspace_id.as_str(), (scope, actor))
            })
            .collect();
        let mut grants: HashMap<String, Vec<TeamFileGrant>> = HashMap::new();
        for row in tx
            .query(
                &format!(
                    "SELECT {GRANT_COLUMNS} FROM team_file_grants \
                     WHERE org_id = $1 AND workspace_id = ANY($2) AND grantee_user_id = $3 \
                       AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $4)"
                ),
                &[&org_id, &workspace_ids, &actor.user_id, &actor.now],
            )
            .await
            .map_err(db)?
        {
            let grant = grant_from_row(&row)?;
            grants.entry(grant.workspace_id.clone()).or_default().push(grant);
        }
        let escaped_needle = needle
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        let pattern = format!("%{escaped_needle}%");
        let mut folders: HashMap<(String, String), Option<TeamFileFolder>> = HashMap::new();
        let mut hits: Vec<(String, TeamFileSearchHit)> = Vec::new();
        for kind in [TeamFileResourceKind::Entry, TeamFileResourceKind::Folder] {
            let (prefix, sql) = match kind {
                TeamFileResourceKind::Entry => (
                    "e:",
                    format!(
                        "SELECT {}, {} FROM {} \
                         WHERE e.org_id = $1 AND e.workspace_id = ANY($2) AND e.trashed_at IS NULL \
                           AND e.path_key LIKE $3 ESCAPE '\\' \
                           AND ($4::text IS NULL OR e.path_key LIKE $4) \
                           AND (e.workspace_id || ':' || e.path_key) COLLATE \"C\" > $6::text COLLATE \"C\" \
                         ORDER BY (e.workspace_id || ':' || e.path_key) COLLATE \"C\" LIMIT $5",
                        crate::team_files_store::PG_ENTRY_COLS,
                        crate::team_files_store::PG_VERSION_COLS,
                        crate::team_files_store::PG_FROM_ENTRY
                    ),
                ),
                TeamFileResourceKind::Folder => (
                    "f:",
                    format!(
                        "SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                         WHERE org_id = $1 AND workspace_id = ANY($2) AND trashed_at IS NULL \
                           AND path_key LIKE $3 ESCAPE '\\' \
                           AND ($4::text IS NULL OR path_key LIKE $4) \
                           AND (workspace_id || ':' || path_key) COLLATE \"C\" > $6::text COLLATE \"C\" \
                         ORDER BY (workspace_id || ':' || path_key) COLLATE \"C\" LIMIT $5"
                    ),
                ),
            };
            let Some(mut after) = search_start(prefix, cursor) else {
                continue;
            };
            let mut batch = limit + 1;
            while hits.len() <= limit {
                let rows = tx
                    .query(
                        &sql,
                        &[&org_id, &workspace_ids, &pattern, &path_scope, &(batch as i64), &after],
                    )
                    .await
                    .map_err(db)?;
                let exhausted = rows.len() < batch;
                batch = (batch * 2).min(MAX_BATCH.max(limit + 1));
                let candidates = rows
                    .iter()
                    .map(|row| match kind {
                        TeamFileResourceKind::Entry => {
                            crate::team_files_store::pg_entry_from_row(row).map(SearchCandidate::Entry)
                        }
                        TeamFileResourceKind::Folder => Ok(SearchCandidate::Folder(folder_from_row(row))),
                    })
                    .collect::<Result<Vec<_>, StoreError>>()?;
                self.pg_load_ancestors(tx, org_id, &candidates, &mut folders).await?;
                for candidate in candidates {
                    let (workspace_id, path_key) = candidate.place();
                    after = format!("{workspace_id}:{path_key}");
                    let Some((scope, actor)) = actors.get(workspace_id) else {
                        continue;
                    };
                    let mut chain: Vec<&TeamFileFolder> = ancestor_keys(path_key)
                        .into_iter()
                        .filter_map(|key| folders.get(&(workspace_id.to_owned(), key))?.as_ref())
                        .collect();
                    let entry_id = match &candidate {
                        SearchCandidate::Entry(entry) => Some(entry.id.as_str()),
                        SearchCandidate::Folder(folder) => {
                            chain.push(folder);
                            None
                        }
                    };
                    let held: Vec<&TeamFileGrant> = grants.get(workspace_id).into_iter().flatten().collect();
                    if !resolve_effective_access(actor, &chain, entry_id, &held).can_read() {
                        continue;
                    }
                    let (name, path) = candidate.label();
                    let match_field = search_match_field(name, path, needle).unwrap_or("path");
                    let (entry, folder) = match candidate {
                        SearchCandidate::Entry(entry) => (Some(Box::new(entry)), None),
                        SearchCandidate::Folder(folder) => (None, Some(folder)),
                    };
                    hits.push((
                        format!("{prefix}{after}"),
                        TeamFileSearchHit {
                            workspace_id: scope.workspace_id.clone(),
                            workspace_name: scope.workspace_name.clone(),
                            kind,
                            entry,
                            folder,
                            match_field,
                        },
                    ));
                    if hits.len() > limit {
                        break;
                    }
                }
                if exhausted {
                    break;
                }
            }
        }
        let has_more = hits.len() > limit;
        hits.truncate(limit);
        let next_cursor = if has_more { hits.last().map(|(key, _)| key.clone()) } else { None };
        Ok(TeamFileSearchPage {
            items: hits.into_iter().map(|(_, hit)| hit).collect(),
            next_cursor,
        })
    }

    /// Read the live ancestor folders of `candidates` that are not known yet,
    /// whichever workspaces they are in, with one statement. A path without a
    /// folder row is remembered as such.
    async fn pg_load_ancestors(
        &self,
        tx: &Transaction<'_>,
        org_id: &str,
        candidates: &[SearchCandidate],
        known: &mut HashMap<(String, String), Option<TeamFileFolder>>,
    ) -> Result<(), StoreError> {
        let mut missing: HashSet<(String, String)> = HashSet::new();
        for candidate in candidates {
            let (workspace_id, path_key) = candidate.place();
            for key in ancestor_keys(path_key) {
                let place = (workspace_id.to_owned(), key);
                if !known.contains_key(&place) {
                    missing.insert(place);
                }
            }
        }
        if missing.is_empty() {
            return Ok(());
        }
        let (workspaces, keys): (Vec<String>, Vec<String>) = missing.iter().cloned().unzip();
        for place in missing {
            known.insert(place, None);
        }
        for row in tx
            .query(
                &format!(
                    "SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                     WHERE org_id = $1 AND trashed_at IS NULL \
                       AND (workspace_id, path_key) IN (SELECT * FROM unnest($2::text[], $3::text[]))"
                ),
                &[&org_id, &workspaces, &keys],
            )
            .await
            .map_err(db)?
        {
            let folder = folder_from_row(&row);
            known.insert((folder.workspace_id.clone(), folder.path_key.clone()), Some(folder));
        }
        Ok(())
    }

    pub(crate) async fn pg_search_org(
        &self,
        query: SearchOrgQuery,
    ) -> Result<TeamFileSearchPage, StoreError> {
        let needle = query.query.trim().to_lowercase();
        if needle.is_empty() {
            return Ok(TeamFileSearchPage {
                items: Vec::new(),
                next_cursor: None,
            });
        }
        let mut client = self.client().await?;
        let tx = self.scoped_snapshot(&mut client, &query.org_id).await?;
        let granted_ws: Vec<String> = tx
            .query(
                "SELECT DISTINCT workspace_id FROM team_file_grants \
                 WHERE org_id = $1 AND grantee_user_id = $2 AND revoked_at IS NULL \
                   AND (expires_at IS NULL OR expires_at > $3)",
                &[&query.org_id, &query.actor_user_id, &query.now],
            )
            .await
            .map_err(db)?
            .iter()
            .map(|r| r.get("workspace_id"))
            .collect();
        let mut reachable: HashSet<String> = query.workspace_caps.keys().cloned().collect();
        reachable.extend(granted_ws);
        let scopes: Vec<SearchScope> = reachable
            .into_iter()
            .map(|workspace_id| {
                let own = query.workspace_caps.get(&workspace_id);
                SearchScope {
                    workspace_name: own
                        .map(|(name, _)| name.clone())
                        .or_else(|| query.workspace_names.get(&workspace_id).cloned()),
                    capability: own.map(|(_, capability)| *capability),
                    workspace_id,
                }
            })
            .collect();
        let actor = TeamFileActorContext {
            user_id: query.actor_user_id.clone(),
            workspace_capability: None,
            token_scope: None,
            now: query.now,
        };
        let page = self
            .pg_search_scopes(
                &tx,
                &query.org_id,
                &scopes,
                &actor,
                None,
                &needle,
                query.cursor.as_deref(),
                query.limit,
            )
            .await?;
        tx.commit().await.map_err(db)?;
        Ok(page)
    }

    pub(crate) async fn pg_shared_with_me(
        &self,
        org_id: &str,
        user_id: &str,
        now: i64,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<TeamFileSharedPage, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped_snapshot(&mut client, org_id).await?;
        let (after_at, after_id) = match cursor {
            Some(raw) => {
                let (at, id) = parse_shared_cursor(raw).ok_or(StoreError::Refused("invalid_cursor"))?;
                (Some(at), Some(id))
            }
            None => (None, None),
        };
        // A grant whose resource is in the trash or gone is no item, and is
        // left out before the page is cut.
        let live = |table: &str| {
            format!(
                "EXISTS (SELECT 1 FROM {table} r WHERE r.org_id = g.org_id \
                   AND r.workspace_id = g.workspace_id AND r.id = g.resource_id AND r.trashed_at IS NULL)"
            )
        };
        let grant_rows = tx
            .query(
                &format!(
                    "SELECT g.{}, w.name AS ws_name \
                     FROM team_file_grants g \
                     LEFT JOIN workspaces w ON w.org_id = g.org_id AND w.id = g.workspace_id \
                     WHERE g.org_id = $1 AND g.grantee_user_id = $2 \
                       AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > $3) \
                       AND ($4::bigint IS NULL OR g.granted_at < $4 \
                            OR (g.granted_at = $4 AND g.id COLLATE \"C\" > $5::text COLLATE \"C\")) \
                       AND CASE g.resource_kind WHEN 'entry' THEN {} ELSE {} END \
                     ORDER BY g.granted_at DESC, g.id COLLATE \"C\" ASC LIMIT $6",
                    GRANT_COLUMNS.replace(", ", ", g."),
                    live("team_file_entries"),
                    live("team_file_folders"),
                ),
                &[&org_id, &user_id, &now, &after_at, &after_id, &((limit + 1) as i64)],
            )
            .await
            .map_err(db)?;
        let grants = grant_rows
            .iter()
            .map(|row| Ok((grant_from_row(row)?, row.get::<_, Option<String>>("ws_name"))))
            .collect::<Result<Vec<_>, StoreError>>()?;
        let places = |kind: TeamFileResourceKind| -> (Vec<&str>, Vec<&str>) {
            grants
                .iter()
                .filter(|(grant, _)| grant.resource_kind == kind)
                .map(|(grant, _)| (grant.workspace_id.as_str(), grant.resource_id.as_str()))
                .unzip()
        };
        let (entry_workspaces, entry_ids) = places(TeamFileResourceKind::Entry);
        let mut entries: HashMap<(String, String), TeamFileEntry> = HashMap::new();
        if !entry_ids.is_empty() {
            for row in tx
                .query(
                    &format!(
                        "SELECT {}, {} FROM {} \
                         WHERE e.org_id = $1 AND e.trashed_at IS NULL \
                           AND (e.workspace_id, e.id) IN (SELECT * FROM unnest($2::text[], $3::text[]))",
                        crate::team_files_store::PG_ENTRY_COLS,
                        crate::team_files_store::PG_VERSION_COLS,
                        crate::team_files_store::PG_FROM_ENTRY
                    ),
                    &[&org_id, &entry_workspaces, &entry_ids],
                )
                .await
                .map_err(db)?
            {
                let entry = crate::team_files_store::pg_entry_from_row(&row)?;
                entries.insert((entry.workspace_id.clone(), entry.id.clone()), entry);
            }
        }
        let (folder_workspaces, folder_ids) = places(TeamFileResourceKind::Folder);
        let mut folders: HashMap<(String, String), TeamFileFolder> = HashMap::new();
        if !folder_ids.is_empty() {
            for row in tx
                .query(
                    &format!(
                        "SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                         WHERE org_id = $1 AND trashed_at IS NULL \
                           AND (workspace_id, id) IN (SELECT * FROM unnest($2::text[], $3::text[]))"
                    ),
                    &[&org_id, &folder_workspaces, &folder_ids],
                )
                .await
                .map_err(db)?
            {
                let folder = folder_from_row(&row);
                folders.insert((folder.workspace_id.clone(), folder.id.clone()), folder);
            }
        }
        let mut rows: Vec<(String, TeamFileSharedItem)> = Vec::new();
        for (grant, workspace_name) in grants {
            let place = (grant.workspace_id.clone(), grant.resource_id.clone());
            let (entry, folder) = match grant.resource_kind {
                TeamFileResourceKind::Entry => (entries.get(&place).cloned().map(Box::new), None),
                TeamFileResourceKind::Folder => (None, folders.get(&place).cloned()),
            };
            if entry.is_none() && folder.is_none() {
                // Selected in the same snapshot, so the row is always here.
                return Err(StoreError::Corrupt(format!("granted resource {} vanished", grant.resource_id)));
            }
            rows.push((
                shared_cursor(&grant),
                TeamFileSharedItem {
                    workspace_id: grant.workspace_id.clone(),
                    workspace_name,
                    grant,
                    entry,
                    folder,
                },
            ));
        }
        tx.commit().await.map_err(db)?;
        let has_more = rows.len() > limit;
        let slice: Vec<(String, TeamFileSharedItem)> = rows.into_iter().take(limit).collect();
        let next_cursor = if has_more {
            slice.last().map(|(k, _)| k.clone())
        } else {
            None
        };
        Ok(TeamFileSharedPage {
            items: slice.into_iter().map(|(_, i)| i).collect(),
            next_cursor,
        })
    }
}

/// Keep `parent_key_of` exposed for folder queries.
#[allow(dead_code)]
pub(crate) fn parent_path_key(key: &str) -> Option<&str> {
    parent_key_of(key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_shared_cursor_names_the_place_it_was_made_from() {
        assert_eq!(parse_shared_cursor(&format!("{:020}:tfg:1", i64::MAX - 42)), Some((42, "tfg:1")));
        for raw in ["", "tfg_1", "abc:tfg_1", "-1:tfg_1"] {
            assert_eq!(parse_shared_cursor(raw), None, "{raw}");
        }
    }

    #[test]
    fn workspace_search_starts_in_the_global_cursor_range() {
        let cursor = Some("e:ws_2:notes/file");
        assert_eq!(search_start("e:ws_1:", cursor), None);
        assert_eq!(
            search_start("e:ws_2:", cursor).as_deref(),
            Some("notes/file")
        );
        assert_eq!(search_start("e:ws_3:", cursor).as_deref(), Some(""));
        assert_eq!(search_start("f:ws_1:", cursor).as_deref(), Some(""));
    }

    #[test]
    fn org_search_continues_past_the_initial_candidate_window() {
        let mut mem = MemoryTeamFiles::default();
        for i in 0..103 {
            let path = normalize_path(&format!("Folder{i:03}/note.txt")).unwrap();
            ensure_folder_chain_memory(&mut mem, "org_1", "ws_1", &path, Some("usr_lead"), 100);
        }
        let query = SearchOrgQuery {
            org_id: "org_1".into(), query: "Folder".into(), actor_user_id: "usr_lead".into(),
            workspace_caps: HashMap::from([("ws_1".into(), ("ws".into(), WorkspaceCapability::Read))]),
            workspace_names: HashMap::new(), now: 101, cursor: Some("f:ws_1:folder101".into()), limit: 1,
        };
        let page = mem_search_org(&mem, &query).unwrap();
        assert_eq!(page.items[0].folder.as_ref().unwrap().path_key, "folder102");
        assert!(page.next_cursor.is_none());
    }

    #[test]
    fn parent_path_key_extracts_parent_or_root() {
        assert_eq!(parent_path_key("finance"), None);
        assert_eq!(parent_path_key("finance/q4"), Some("finance"));
        assert_eq!(parent_path_key("finance/q4/payroll"), Some("finance/q4"));
    }

    #[test]
    fn search_match_field_prefers_name_over_path() {
        assert_eq!(
            search_match_field("Budget.xlsx", "Finance/Budget.xlsx", "budget"),
            Some("name")
        );
        assert_eq!(
            search_match_field("Summary.xlsx", "Finance/Summary.xlsx", "finance"),
            Some("path")
        );
        assert_eq!(
            search_match_field("Summary.xlsx", "Finance/Summary.xlsx", "hr"),
            None
        );
    }

    #[test]
    fn ensure_folder_chain_memory_materializes_ancestors_and_reuses_case() {
        let mut mem = MemoryTeamFiles::default();
        let path = normalize_path("Finance/Q4/report.pdf").expect("valid path");
        let leaf_parent =
            ensure_folder_chain_memory(&mut mem, "org_1", "ws_1", &path, Some("usr_lead"), 100);
        assert!(leaf_parent.is_some());
        assert_eq!(mem.folders.len(), 2);

        // Second nested file with different casing reuses the existing folder rows.
        let path2 = normalize_path("finance/q4/notes.md").expect("valid path");
        let leaf_parent_2 =
            ensure_folder_chain_memory(&mut mem, "org_1", "ws_1", &path2, Some("usr_lead"), 101);
        assert_eq!(leaf_parent, leaf_parent_2);
        assert_eq!(mem.folders.len(), 2);

        let chain = folder_chain_memory(&mem, "org_1", "ws_1", "finance/q4/notes.md", false);
        assert_eq!(chain.len(), 2);
        assert_eq!(chain[0].path, "Finance");
        assert_eq!(chain[1].path, "Finance/Q4");
    }
}
