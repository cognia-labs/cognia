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
    ancestor_keys, conflict, conflict_body, is_inside, like_prefix, new_id, path_key,
    resolve_access, resolve_effective_access, GrantsByResource, ResolvedAccess, SearchCursor, TeamFileAccessLevel,
    TeamFileAccessRequest, TeamFileActorContext, TeamFileEntry, TeamFileFolder, TeamFileGrant,
    TeamFileGrantPermission, TeamFileResourceKind, TeamFileSearchHit, TeamFileSearchPage,
    TeamFileSharedItem, TeamFileSharedPage, TeamPath,
};
use crate::team_files_store::{
    make_audit_event, purge_entry, rebase_all, unfrozen, AuditContext, EntryRow, FolderTrashed,
    MemoryTeamFiles, Placed, TrashedFolder, TRASHED,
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
    pub now: i64,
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
    pub cursor: Option<SearchCursor>,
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
    pub cursor: Option<SearchCursor>,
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

pub(crate) async fn resource_is_live(
    tx: &Transaction<'_>,
    org_id: &str,
    workspace_id: &str,
    kind: TeamFileResourceKind,
    id: &str,
) -> Result<bool, StoreError> {
    let table = match kind {
        TeamFileResourceKind::Folder => "team_file_folders",
        TeamFileResourceKind::Entry => "team_file_entries",
    };
    Ok(tx
        .query_one(
            &format!(
                "SELECT EXISTS (SELECT 1 FROM {table} \
                 WHERE org_id = $1 AND workspace_id = $2 AND id = $3 AND trashed_at IS NULL)"
            ),
            &[&org_id, &workspace_id, &id],
        )
        .await
        .map_err(db)?
        .get(0))
}

/// The folders from the outermost down to `id`, whether live or in the Trash.
/// What is in the Trash is no longer where its path says, so its restrictions
/// are read from the folders it was in.
pub(crate) fn folders_down_to<'a>(
    folders: &'a HashMap<String, TeamFileFolder>,
    id: Option<&str>,
) -> Vec<&'a TeamFileFolder> {
    let mut chain: Vec<&TeamFileFolder> = Vec::new();
    let mut next = id.and_then(|id| folders.get(id));
    while let Some(folder) = next {
        if chain.iter().any(|seen| seen.id == folder.id) {
            break;
        }
        chain.push(folder);
        next = folder.parent_folder_id.as_deref().and_then(|parent| folders.get(parent));
    }
    chain.reverse();
    chain
}

/// Of the folders deleted for good together, the ids whose rows stay and the
/// ids whose rows go: one stays while it is in `inside`, which names those
/// that something else in the Trash is directly in, or is above one that is.
/// They went to the Trash together, so their paths tell them apart.
fn split_held(doomed: &[Placed], inside: &HashSet<String>) -> (Vec<String>, Vec<String>) {
    let held: HashSet<String> = doomed
        .iter()
        .filter(|(id, _)| inside.contains(id))
        .flat_map(|(_, path)| path.ancestor_keys().into_iter().chain([path.key.clone()]))
        .collect();
    let (stay, go): (Vec<_>, Vec<_>) = doomed.iter().partition(|(_, path)| held.contains(&path.key));
    let ids = |rows: Vec<&Placed>| rows.into_iter().map(|(id, _)| id.clone()).collect();
    (ids(stay), ids(go))
}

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

/// The folders `path` is in that are not among the `existing` live ones, each
/// before the ones inside it, and the id of the innermost (`None` at the
/// root). A new folder is spelled below the folder found above it.
fn missing_folders(
    existing: &[&TeamFileFolder],
    org_id: &str,
    workspace_id: &str,
    path: &TeamPath,
    actor_user_id: Option<&str>,
    now: i64,
) -> (Vec<TeamFileFolder>, Option<String>) {
    let mut missing: Vec<TeamFileFolder> = Vec::new();
    let mut above: Option<(String, String)> = None;
    for (name, key) in path.path.split('/').zip(path.ancestor_keys()) {
        if let Some(found) = existing.iter().find(|folder| folder.path_key == key) {
            above = Some((found.id.clone(), found.path.clone()));
            continue;
        }
        let (parent_folder_id, path) = match above {
            Some((id, parent)) => (Some(id), format!("{parent}/{name}")),
            None => (None, name.to_owned()),
        };
        let folder = TeamFileFolder {
            id: new_id("tff_"),
            org_id: org_id.to_owned(),
            workspace_id: workspace_id.to_owned(),
            parent_folder_id,
            name: name.to_owned(),
            path,
            path_key: key,
            revision: 1,
            restricted: false,
            trashed_at: None,
            trashed_by_user_id: None,
            trash_batch_id: None,
            purged_at: None,
            created_by_user_id: actor_user_id.map(str::to_owned),
            updated_by_user_id: actor_user_id.map(str::to_owned),
            created_at: now,
            updated_at: now,
            access: None,
        };
        above = Some((folder.id.clone(), folder.path.clone()));
        missing.push(folder);
    }
    (missing, above.map(|(id, _)| id))
}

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
    let existing = folder_chain_memory(files, org_id, workspace_id, &path.key, false);
    let (missing, parent_id) = missing_folders(&existing, org_id, workspace_id, path, actor_user_id, now);
    files.folders.extend(missing.into_iter().map(|folder| (folder.id.clone(), folder)));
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

pub(crate) fn access_for_path_memory(
    files: &MemoryTeamFiles,
    org_id: &str,
    workspace_id: &str,
    target_key: &str,
    entry_id: Option<&str>,
    include_self_as_folder: bool,
    actor: &TeamFileActorContext,
) -> ResolvedAccess {
    let chain = folder_chain_memory(
        files,
        org_id,
        workspace_id,
        target_key,
        include_self_as_folder,
    );
    let grants = active_grants_memory(files, org_id, workspace_id, &actor.user_id, actor.now);
    resolve_access(actor, &chain, entry_id, &grants)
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
    access_for_path_memory(files, org_id, workspace_id, target_key, entry_id, include_self_as_folder, actor).level
}

pub(crate) fn entry_access_memory(
    files: &MemoryTeamFiles,
    row: &EntryRow,
    actor: &TeamFileActorContext,
) -> ResolvedAccess {
    let (org, ws) = (row.org_id.as_str(), row.workspace_id.as_str());
    if row.trashed_at.is_none() || row.folder_id.is_none() {
        return access_for_path_memory(files, org, ws, &row.path_key, Some(&row.id), false, actor);
    }
    let chain = folders_down_to(&files.folders, row.folder_id.as_deref());
    let grants = active_grants_memory(files, org, ws, &actor.user_id, actor.now);
    resolve_access(actor, &chain, Some(&row.id), &grants)
}

pub(crate) fn folder_access_memory(
    files: &MemoryTeamFiles,
    folder: &TeamFileFolder,
    actor: &TeamFileActorContext,
) -> ResolvedAccess {
    let (org, ws) = (folder.org_id.as_str(), folder.workspace_id.as_str());
    if folder.trashed_at.is_none() {
        return access_for_path_memory(files, org, ws, &folder.path_key, None, true, actor);
    }
    let chain = folders_down_to(&files.folders, Some(&folder.id));
    let grants = active_grants_memory(files, org, ws, &actor.user_id, actor.now);
    resolve_access(actor, &chain, None, &grants)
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
        purged_at: None,
        created_by_user_id: Some(input.actor_user_id.clone()),
        updated_by_user_id: Some(input.actor_user_id.clone()),
        created_at: input.now,
        updated_at: input.now,
        access: None,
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
        .folder_in(org, ws, &input.folder_id)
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
    let old_path = existing.place();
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
            let moved_from = |rows: Vec<Placed>, to: &TeamPath| rebase_all(&rows, &old_path, to);
            let folders = files
                .folders
                .values()
                .filter(|f| f.id != existing.id && moved_folder_ids.contains(&f.id))
                .map(|f| (f.id.clone(), f.place()))
                .collect();
            let entries = moved_entry_ids.iter().map(|id| (id.clone(), files.entries[id].place())).collect();
            let target = files.canonical(org, ws, &target, target.depth() - 1);
            let (folders, entries) = (moved_from(folders, &target)?, moved_from(entries, &target)?);
            let files = &mut tables.team_files;
            place_folder_memory(files, &existing, &target, folders, entries, &input.actor_user_id, input.now);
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

/// What `folder` went to the Trash with and holds: folders and entries, by
/// path. Its path may be in the Trash several times over, and what was trashed
/// on its own before is an item of its own, so restoring the folder and
/// deleting it for good both take exactly this. A folder inside that was
/// deleted for good since stays gone.
pub(crate) fn trashed_with_memory(
    files: &MemoryTeamFiles,
    folder: &TeamFileFolder,
) -> (Vec<Placed>, Vec<Placed>) {
    let with = |org: &str, ws: &str, batch: Option<&str>, key: &str| {
        org == folder.org_id
            && ws == folder.workspace_id
            && batch.is_some()
            && batch == folder.trash_batch_id.as_deref()
            && is_inside(key, &folder.path_key)
    };
    let mut folders: Vec<Placed> = files
        .folders
        .values()
        .filter(|f| f.purged_at.is_none())
        .filter(|f| with(&f.org_id, &f.workspace_id, f.trash_batch_id.as_deref(), &f.path_key))
        .map(|f| (f.id.clone(), f.place()))
        .collect();
    let mut entries: Vec<Placed> = files
        .entries
        .values()
        .filter(|e| with(&e.org_id, &e.workspace_id, e.trash_batch_id.as_deref(), &e.path_key))
        .map(|e| (e.id.clone(), e.place()))
        .collect();
    folders.sort_by(|a, b| a.1.key.cmp(&b.1.key));
    entries.sort_by(|a, b| a.1.key.cmp(&b.1.key));
    (folders, entries)
}

/// Put `folder` at `target`, with the folders and entries that go with it at
/// their new paths. All of them are live from now on.
fn place_folder_memory(
    files: &mut MemoryTeamFiles,
    folder: &TeamFileFolder,
    target: &TeamPath,
    folders: Vec<Placed>,
    entries: Vec<Placed>,
    actor_user_id: &str,
    now: i64,
) {
    let (org, ws) = (folder.org_id.as_str(), folder.workspace_id.as_str());
    let parent_id = ensure_folder_chain_memory(files, org, ws, target, Some(actor_user_id), now);
    let seq = files.bump_seq(org, ws);
    if let Some(f) = files.folders.get_mut(&folder.id) {
        f.parent_folder_id = parent_id;
        f.name = target.name().to_owned();
    }
    for (id, path) in folders.into_iter().chain([(folder.id.clone(), target.clone())]) {
        if let Some(f) = files.folders.get_mut(&id) {
            f.path = path.path;
            f.path_key = path.key;
            f.trashed_at = None;
            f.trashed_by_user_id = None;
            f.trash_batch_id = None;
            f.revision += 1;
            f.updated_by_user_id = Some(actor_user_id.to_owned());
            f.updated_at = now;
        }
    }
    for (id, path) in entries {
        if let Some(e) = files.entries.get_mut(&id) {
            e.path = path.path;
            e.path_key = path.key;
            e.trashed_at = None;
            e.trashed_by_user_id = None;
            e.trash_batch_id = None;
            e.revision += 1;
            e.change_seq = seq;
            e.updated_by_user_id = Some(actor_user_id.to_owned());
            e.updated_at = now;
        }
    }
}

pub(crate) fn mem_trash_folder_by_id(
    tables: &mut Tables,
    input: TrashFolderById,
) -> Result<FolderTrashed, StoreError> {
    let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
    let files = &tables.team_files;
    let folder = files.folder_in(org, ws, &input.folder_id).cloned().ok_or(StoreError::NotFound)?;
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
    unfrozen(tables, org, ws)?;
    let files = &mut tables.team_files;
    entry_rows.sort_by(|a, b| a.1.cmp(&b.1));
    let batch_id = new_id("tbt_");
    let seq = files.bump_seq(org, ws);
    for f in files.folders.values_mut() {
        if f.org_id == org
            && f.workspace_id == ws
            && f.trashed_at.is_none()
            && (f.id == folder.id || is_inside(&f.path_key, &folder.path_key))
        {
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
    let files = &tables.team_files;
    let folder = files.folder_in(org, ws, &input.folder_id).cloned().ok_or(StoreError::NotFound)?;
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
    let old_path = folder.place();
    let target = input.target_path.unwrap_or_else(|| old_path.clone());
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
    let target = files.canonical(org, ws, &target, target.depth() - 1);
    let (folders, entries) = trashed_with_memory(files, &folder);
    let folders = rebase_all(&folders, &old_path, &target)?;
    let entries = rebase_all(&entries, &old_path, &target)?;
    let entry_ids: Vec<String> = entries.iter().map(|(id, _)| id.clone()).collect();
    place_folder_memory(files, &folder, &target, folders, entries, &input.actor_user_id, input.now);
    Ok(FolderRestored {
        folder: files.folders.get(&folder.id).cloned().ok_or(StoreError::NotFound)?,
        restored_entries: entry_ids.len() as u64,
        entry_ids,
    })
}

pub(crate) fn mem_purge_folder(
    tables: &mut Tables,
    input: PurgeFolder,
) -> Result<FolderPurged, StoreError> {
    let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
    let files = &tables.team_files;
    let folder = files.folder_in(org, ws, &input.folder_id).cloned().ok_or(StoreError::NotFound)?;
    if folder.trashed_at.is_none() {
        return Err(folder_conflict(conflict::NOT_TRASHED, Some(&folder)));
    }
    if let Some(base) = input.base_revision {
        if base != folder.revision {
            return Err(folder_conflict(conflict::REVISION_MISMATCH, Some(&folder)));
        }
    }
    let (mut folders, entries) = trashed_with_memory(files, &folder);
    if entries.iter().any(|(id, _)| files.entry_pinned(id)) {
        return Err(folder_conflict(conflict::PINNED, Some(&folder)));
    }
    unfrozen(tables, org, ws)?;
    for (id, _) in &entries {
        purge_entry(tables, id, i64::MIN);
    }
    folders.push((folder.id.clone(), folder.place()));
    let files = &mut tables.team_files;
    let doomed: HashSet<&str> = folders.iter().map(|(id, _)| id.as_str()).collect();
    let inside: HashSet<String> = files
        .entries
        .values()
        .filter_map(|entry| entry.folder_id.as_deref())
        .chain(
            files
                .folders
                .values()
                .filter(|other| !doomed.contains(other.id.as_str()))
                .filter_map(|other| other.parent_folder_id.as_deref()),
        )
        .filter(|id| doomed.contains(id))
        .map(str::to_owned)
        .collect();
    let (stay, go) = split_held(&folders, &inside);
    for id in &stay {
        if let Some(held) = files.folders.get_mut(id) {
            held.purged_at = Some(input.now);
        }
        crate::team_files_requests::forget_resource(files, TeamFileResourceKind::Folder, id);
    }
    for id in &go {
        files.remove_folder(id);
    }
    files.bump_seq(org, ws);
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
                "purgedEntries": entries.len(),
            }),
        ));
    }
    Ok(FolderPurged {
        folder,
        purged_entries: entries.len() as u64,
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

pub(crate) fn resource_is_live_in_memory(
    files: &MemoryTeamFiles,
    org_id: &str,
    workspace_id: &str,
    kind: TeamFileResourceKind,
    id: &str,
) -> bool {
    match kind {
        TeamFileResourceKind::Folder => files
            .folders
            .get(id)
            .is_some_and(|f| f.org_id == org_id && f.workspace_id == workspace_id && f.trashed_at.is_none()),
        TeamFileResourceKind::Entry => files
            .entries
            .get(id)
            .is_some_and(|e| e.org_id == org_id && e.workspace_id == workspace_id && e.trashed_at.is_none()),
    }
}

/// Give the access, on the grant the person already holds there if any. A
/// listing somebody holds shows what they may do, so it is out of date now.
pub(crate) fn grant_in_memory(tables: &mut Tables, input: &UpsertGrant) -> Result<TeamFileGrant, StoreError> {
    let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
    unfrozen(tables, org, ws)?;
    let files = &mut tables.team_files;
    files.bump_seq(org, ws);
    let held = files.grants.values_mut().find(|g| {
        g.org_id == org
            && g.workspace_id == ws
            && g.resource_kind == input.resource_kind
            && g.resource_id == input.resource_id
            && g.grantee_user_id == input.grantee_user_id
            && g.revoked_at.is_none()
    });
    if let Some(grant) = held {
        grant.permission = input.permission;
        grant.expires_at = input.expires_at;
        grant.granted_by_user_id = Some(input.actor_user_id.clone());
        grant.granted_at = input.now;
        return Ok(grant.clone());
    }
    let grant = TeamFileGrant {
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
    files.grants.insert(grant.id.clone(), grant.clone());
    Ok(grant)
}

fn granted_event(grant: &TeamFileGrant) -> serde_json::Value {
    serde_json::json!({
        "grantId": grant.id,
        "resourceKind": grant.resource_kind.as_str(),
        "resourceId": grant.resource_id,
        "granteeUserId": grant.grantee_user_id,
        "permission": grant.permission.as_str(),
        "expiresAt": grant.expires_at,
    })
}

pub(crate) fn mem_upsert_grant(
    tables: &mut Tables,
    input: UpsertGrant,
) -> Result<TeamFileGrant, StoreError> {
    let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
    if !resource_is_live_in_memory(&tables.team_files, org, ws, input.resource_kind, &input.resource_id) {
        return Err(StoreError::NotFound);
    }
    let grant = grant_in_memory(tables, &input)?;
    if let Some(ctx) = input.audit {
        let event = make_audit_event(&ctx, org, ws, "workspace.teamFiles.grant.create", granted_event(&grant));
        tables.authorization_audit.push(event);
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
    tables.team_files.bump_seq(org_id, workspace_id);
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

    let mut hits: Vec<TeamFileSearchHit> = Vec::new();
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
        let access = folder_access_memory(files, folder, &query.actor).level;
        if !access.can_read() {
            continue;
        }
        hits.push(TeamFileSearchHit {
            workspace_id: query.workspace_id.clone(),
            workspace_name: query.workspace_name.clone(),
            kind: TeamFileResourceKind::Folder,
            entry: None,
            folder: Some(TeamFileFolder { access: Some(access), ..folder.clone() }),
            match_field,
        });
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
        let access = entry_access_memory(files, row, &query.actor).level;
        if !access.can_read() {
            continue;
        }
        let mut entry = files.assemble(row)?;
        entry.access = Some(access);
        hits.push(TeamFileSearchHit {
            workspace_id: query.workspace_id.clone(),
            workspace_name: query.workspace_name.clone(),
            kind: TeamFileResourceKind::Entry,
            entry: Some(Box::new(entry)),
            folder: None,
            match_field,
        });
    }

    Ok(TeamFileSearchPage::of(hits, query.cursor.as_ref(), query.limit))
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
    let mut hits: Vec<TeamFileSearchHit> = Vec::new();
    for ws_id in candidate_ws {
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
        hits.extend(sub.items);
    }
    Ok(TeamFileSearchPage::of(hits, None, query.limit))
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
                let mut entry = files.assemble(entry_row)?;
                entry.access = Some(grant.permission.into());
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
                    folder: Some(TeamFileFolder { access: Some(grant.permission.into()), ..folder.clone() }),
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
     revision, restricted, trashed_at, trashed_by_user_id, trash_batch_id, purged_at, \
     created_by_user_id, updated_by_user_id, created_at, updated_at";

const GRANT_COLUMNS: &str =
    "id, org_id, workspace_id, resource_kind, resource_id, grantee_user_id, \
     permission, granted_by_user_id, granted_at, expires_at, revoked_at, revoked_by_user_id";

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
        purged_at: row.get("purged_at"),
        created_by_user_id: row.get("created_by_user_id"),
        updated_by_user_id: row.get("updated_by_user_id"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
        access: None,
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

pub(crate) fn placed_from_row(row: &Row) -> Placed {
    (row.get("id"), TeamPath { path: row.get("path"), key: row.get("path_key") })
}

/// `(ids, paths, keys)` for `unnest`.
fn columns_of(rows: &[Placed]) -> (Vec<&str>, Vec<&str>, Vec<&str>) {
    let ids = rows.iter().map(|(id, _)| id.as_str()).collect();
    let paths = rows.iter().map(|(_, path)| path.path.as_str()).collect();
    (ids, paths, rows.iter().map(|(_, path)| path.key.as_str()).collect())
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
        let existing = self.pg_folder_chain_for_key(tx, org_id, workspace_id, &path.key, false).await?;
        let existing: Vec<&TeamFileFolder> = existing.iter().collect();
        let (missing, parent_id) = missing_folders(&existing, org_id, workspace_id, path, actor_user_id, now);
        if !missing.is_empty() {
            let rows: Vec<Placed> = missing.iter().map(|folder| (folder.id.clone(), folder.place())).collect();
            let (ids, paths, keys) = columns_of(&rows);
            let names: Vec<&str> = missing.iter().map(|folder| folder.name.as_str()).collect();
            let parents: Vec<Option<&str>> = missing.iter().map(|folder| folder.parent_folder_id.as_deref()).collect();
            tx.execute(
                "INSERT INTO team_file_folders \
                 (id, org_id, workspace_id, parent_folder_id, name, path, path_key, revision, \
                  restricted, created_by_user_id, updated_by_user_id, created_at, updated_at) \
                 SELECT n.id, $1::text, $2::text, n.parent, n.name, n.path, n.key, 1, false, \
                        $8::text, $8::text, $9::bigint, $9::bigint \
                 FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[]) \
                   AS n(id, parent, name, path, key)",
                &[&org_id, &workspace_id, &ids, &parents, &names, &paths, &keys, &actor_user_id, &now],
            )
            .await
            .map_err(db)?;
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

    /// Every folder `ids` are in, and themselves, live or in the Trash, by id.
    pub(crate) async fn pg_folders_above(
        &self,
        tx: &Transaction<'_>,
        org_id: &str,
        workspace_id: &str,
        ids: &[&str],
    ) -> Result<HashMap<String, TeamFileFolder>, StoreError> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        // UNION drops rows already reached, so shared parents are read once
        // and the walk always ends.
        let rows = tx
            .query(
                &format!(
                    "WITH RECURSIVE above AS ( \
                       SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                       WHERE org_id = $1 AND workspace_id = $2 AND id = ANY($3) \
                       UNION \
                       SELECT p.{} FROM above \
                       JOIN team_file_folders p ON p.org_id = $1 AND p.workspace_id = $2 AND p.id = above.parent_folder_id) \
                     SELECT {FOLDER_COLUMNS} FROM above",
                    FOLDER_COLUMNS.replace(", ", ", p.")
                ),
                &[&org_id, &workspace_id, &ids],
            )
            .await
            .map_err(db)?;
        Ok(rows.iter().map(folder_from_row).map(|folder| (folder.id.clone(), folder)).collect())
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn pg_access_in_tx(
        &self,
        tx: &Transaction<'_>,
        org_id: &str,
        workspace_id: &str,
        target_key: &str,
        entry_id: Option<&str>,
        include_self_as_folder: bool,
        actor: &TeamFileActorContext,
    ) -> Result<ResolvedAccess, StoreError> {
        let folders = self
            .pg_folder_chain_for_key(tx, org_id, workspace_id, target_key, include_self_as_folder)
            .await?;
        let grants = self
            .pg_active_grants_for_user(tx, org_id, workspace_id, &actor.user_id, actor.now)
            .await?;
        let folder_refs: Vec<&TeamFileFolder> = folders.iter().collect();
        let grant_refs: Vec<&TeamFileGrant> = grants.iter().collect();
        Ok(resolve_access(actor, &folder_refs, entry_id, &grant_refs))
    }

    #[allow(clippy::too_many_arguments)]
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
        let resolved = self
            .pg_access_in_tx(tx, org_id, workspace_id, target_key, entry_id, include_self_as_folder, actor)
            .await?;
        Ok(resolved.level)
    }

    /// An entry's access: by its path while it is live, and by the folder it
    /// was in once it is in the Trash.
    pub(crate) async fn pg_entry_access_in_tx(
        &self,
        tx: &Transaction<'_>,
        entry: &TeamFileEntry,
        actor: &TeamFileActorContext,
    ) -> Result<ResolvedAccess, StoreError> {
        let (org, ws) = (entry.org_id.as_str(), entry.workspace_id.as_str());
        let Some(folder_id) = entry.folder_id.as_deref().filter(|_| entry.trashed_at.is_some()) else {
            return self.pg_access_in_tx(tx, org, ws, &entry.path_key, Some(&entry.id), false, actor).await;
        };
        self.pg_access_below(tx, org, ws, folder_id, Some(&entry.id), actor).await
    }

    /// A folder's access, read the way [`Self::pg_entry_access_in_tx`] reads an
    /// entry's.
    pub(crate) async fn pg_folder_access_in_tx(
        &self,
        tx: &Transaction<'_>,
        folder: &TeamFileFolder,
        actor: &TeamFileActorContext,
    ) -> Result<ResolvedAccess, StoreError> {
        let (org, ws) = (folder.org_id.as_str(), folder.workspace_id.as_str());
        if folder.trashed_at.is_none() {
            return self.pg_access_in_tx(tx, org, ws, &folder.path_key, None, true, actor).await;
        }
        self.pg_access_below(tx, org, ws, &folder.id, None, actor).await
    }

    /// Access to what is in the folder `folder_id`: the entry named, or the
    /// folder itself.
    async fn pg_access_below(
        &self,
        tx: &Transaction<'_>,
        org_id: &str,
        workspace_id: &str,
        folder_id: &str,
        entry_id: Option<&str>,
        actor: &TeamFileActorContext,
    ) -> Result<ResolvedAccess, StoreError> {
        let folders = self.pg_folders_above(tx, org_id, workspace_id, &[folder_id]).await?;
        let grants = self
            .pg_active_grants_for_user(tx, org_id, workspace_id, &actor.user_id, actor.now)
            .await?;
        let grant_refs: Vec<&TeamFileGrant> = grants.iter().collect();
        Ok(resolve_access(actor, &folders_down_to(&folders, Some(folder_id)), entry_id, &grant_refs))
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
        let folder = self.pg_folder_in(&tx, org_id, workspace_id, folder_id, false).await?;
        tx.commit().await.map_err(db)?;
        Ok(folder)
    }

    /// The folder, live or in the Trash, unless it was deleted for good. `lock`
    /// holds its row for a change.
    pub(crate) async fn pg_folder_in(
        &self,
        tx: &Transaction<'_>,
        org_id: &str,
        workspace_id: &str,
        folder_id: &str,
        lock: bool,
    ) -> Result<Option<TeamFileFolder>, StoreError> {
        let lock = if lock { " FOR UPDATE" } else { "" };
        let row = tx
            .query_opt(
                &format!(
                    "SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                     WHERE org_id = $1 AND workspace_id = $2 AND id = $3 AND purged_at IS NULL{lock}"
                ),
                &[&org_id, &workspace_id, &folder_id],
            )
            .await
            .map_err(db)?;
        Ok(row.as_ref().map(folder_from_row))
    }

    /// As [`trashed_with_memory`], holding the entries' rows.
    async fn pg_trashed_with(
        &self,
        tx: &Transaction<'_>,
        folder: &TeamFileFolder,
    ) -> Result<(Vec<Placed>, Vec<Placed>), StoreError> {
        let mut found = Vec::with_capacity(2);
        for (table, kept) in [("team_file_folders", "purged_at IS NULL"), ("team_file_entries", "true")] {
            let rows = tx
                .query(
                    &format!(
                        "SELECT id, path, path_key FROM {table} \
                         WHERE org_id = $1 AND workspace_id = $2 AND trash_batch_id = $3 AND path_key LIKE $4 AND {kept} \
                         ORDER BY path_key COLLATE \"C\" FOR UPDATE"
                    ),
                    &[&folder.org_id, &folder.workspace_id, &folder.trash_batch_id, &like_prefix(&folder.path_key)],
                )
                .await
                .map_err(db)?;
            found.push(rows.iter().map(placed_from_row).collect());
        }
        let entries = found.pop().unwrap_or_default();
        Ok((found.pop().unwrap_or_default(), entries))
    }

    /// The folders with how much of [`trashed_with_memory`] each has, in one
    /// statement for all of them.
    pub(crate) async fn pg_trashed_folders(
        &self,
        tx: &Transaction<'_>,
        org_id: &str,
        workspace_id: &str,
        folders: Vec<TeamFileFolder>,
    ) -> Result<Vec<TrashedFolder>, StoreError> {
        if folders.is_empty() {
            return Ok(Vec::new());
        }
        let ids: Vec<&str> = folders.iter().map(|folder| folder.id.as_str()).collect();
        let batches: Vec<Option<&str>> = folders.iter().map(|folder| folder.trash_batch_id.as_deref()).collect();
        let insides: Vec<String> = folders.iter().map(|folder| like_prefix(&folder.path_key)).collect();
        let counts: HashMap<String, (i64, i64)> = tx
            .query(
                "SELECT p.id, \
                   (SELECT count(*) FROM team_file_entries e \
                    WHERE e.org_id = $1 AND e.workspace_id = $2 AND e.trash_batch_id = p.batch \
                      AND e.path_key LIKE p.inside) AS entries, \
                   (SELECT count(*) FROM team_file_folders f \
                    WHERE f.org_id = $1 AND f.workspace_id = $2 AND f.trash_batch_id = p.batch \
                      AND f.path_key LIKE p.inside AND f.purged_at IS NULL) AS folders \
                 FROM unnest($3::text[], $4::text[], $5::text[]) AS p(id, batch, inside)",
                &[&org_id, &workspace_id, &ids, &batches, &insides],
            )
            .await
            .map_err(db)?
            .iter()
            .map(|row| (row.get("id"), (row.get("entries"), row.get("folders"))))
            .collect();
        Ok(folders
            .into_iter()
            .map(|folder| {
                let (entry_count, folder_count) = counts.get(&folder.id).copied().unwrap_or_default();
                TrashedFolder { folder, entry_count, folder_count }
            })
            .collect())
    }

    /// As [`place_folder_memory`].
    #[allow(clippy::too_many_arguments)]
    async fn pg_place_folder(
        &self,
        tx: &Transaction<'_>,
        folder: &TeamFileFolder,
        target: &TeamPath,
        mut folders: Vec<Placed>,
        entries: &[Placed],
        actor_user_id: &str,
        now: i64,
    ) -> Result<(), StoreError> {
        let (org, ws) = (folder.org_id.as_str(), folder.workspace_id.as_str());
        let parent_id = self.pg_ensure_folder_chain(tx, org, ws, target, Some(actor_user_id), now).await?;
        let seq = self.team_bump_seq(tx, org, ws).await?;
        folders.push((folder.id.clone(), target.clone()));
        self.pg_put_folders(tx, org, &folders, Some((&folder.id, parent_id.as_deref())), actor_user_id, now).await?;
        self.pg_put_entries(tx, org, entries, seq, actor_user_id, now).await
    }

    /// Put folders at these paths, live, in one statement. `parent` names the
    /// one whose parent changes, and that parent.
    pub(crate) async fn pg_put_folders(
        &self,
        tx: &Transaction<'_>,
        org_id: &str,
        folders: &[Placed],
        parent: Option<(&str, Option<&str>)>,
        actor_user_id: &str,
        now: i64,
    ) -> Result<(), StoreError> {
        let (ids, paths, keys) = columns_of(folders);
        let names: Vec<&str> = folders.iter().map(|(_, path)| path.name()).collect();
        let (moved, parent_id) = parent.unzip();
        tx.execute(
            "UPDATE team_file_folders f SET name = n.name, path = n.path, path_key = n.key, \
               parent_folder_id = CASE WHEN f.id = $6 THEN $7 ELSE f.parent_folder_id END, \
               trashed_at = NULL, trashed_by_user_id = NULL, trash_batch_id = NULL, \
               revision = f.revision + 1, updated_by_user_id = $8, updated_at = $9 \
             FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) AS n(id, name, path, key) \
             WHERE f.org_id = $1 AND f.id = n.id",
            &[&org_id, &ids, &names, &paths, &keys, &moved, &parent_id.flatten(), &actor_user_id, &now],
        )
        .await
        .map_err(db)?;
        Ok(())
    }

    /// Put entries at these paths, live, in one statement.
    pub(crate) async fn pg_put_entries(
        &self,
        tx: &Transaction<'_>,
        org_id: &str,
        entries: &[Placed],
        seq: i64,
        actor_user_id: &str,
        now: i64,
    ) -> Result<(), StoreError> {
        let (ids, paths, keys) = columns_of(entries);
        tx.execute(
            "UPDATE team_file_entries e SET path = n.path, path_key = n.key, \
               trashed_at = NULL, trashed_by_user_id = NULL, trash_batch_id = NULL, \
               revision = e.revision + 1, change_seq = $5, updated_by_user_id = $6, updated_at = $7 \
             FROM unnest($2::text[], $3::text[], $4::text[]) AS n(id, path, key) \
             WHERE e.org_id = $1 AND e.id = n.id",
            &[&org_id, &ids, &paths, &keys, &seq, &actor_user_id, &now],
        )
        .await
        .map_err(db)?;
        Ok(())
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
        let existing =
            self.pg_folder_in(&tx, org, ws, &input.folder_id, true).await?.ok_or(StoreError::NotFound)?;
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

        let old_path = existing.place();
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
                let target = self.team_canonical(&tx, org, ws, &target, target.depth() - 1).await?;
                let mut below = Vec::with_capacity(2);
                for table in ["team_file_folders", "team_file_entries"] {
                    let rows = tx
                        .query(
                            &format!(
                                "SELECT id, path, path_key FROM {table} \
                                 WHERE org_id = $1 AND workspace_id = $2 AND trashed_at IS NULL AND path_key LIKE $3"
                            ),
                            &[&org, &ws, &like_prefix(&old_path.key)],
                        )
                        .await
                        .map_err(db)?;
                    let rows: Vec<Placed> = rows.iter().map(placed_from_row).collect();
                    below.push(rebase_all(&rows, &old_path, &target)?);
                }
                let entries = below.pop().unwrap_or_default();
                let folders = below.pop().unwrap_or_default();
                self.pg_place_folder(&tx, &existing, &target, folders, &entries, &input.actor_user_id, input.now)
                    .await?;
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
        let folder = self.pg_folder_in(&tx, org, ws, &input.folder_id, true).await?.ok_or(StoreError::NotFound)?;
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
        self.team_admit(&tx, org, ws, Requirement::Unfrozen).await?;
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
        let folder = self.pg_folder_in(&tx, org, ws, &input.folder_id, true).await?.ok_or(StoreError::NotFound)?;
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
        let old_path = folder.place();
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
        let target = self.team_canonical(&tx, org, ws, &target, target.depth() - 1).await?;
        let (folders, entries) = self.pg_trashed_with(&tx, &folder).await?;
        let folders = rebase_all(&folders, &old_path, &target)?;
        let entries = rebase_all(&entries, &old_path, &target)?;
        self.pg_place_folder(&tx, &folder, &target, folders, &entries, &input.actor_user_id, input.now).await?;
        let entry_ids: Vec<String> = entries.into_iter().map(|(id, _)| id).collect();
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
        let folder = self.pg_folder_in(&tx, org, ws, &input.folder_id, true).await?.ok_or(StoreError::NotFound)?;
        if folder.trashed_at.is_none() {
            return Err(folder_conflict(conflict::NOT_TRASHED, Some(&folder)));
        }
        if let Some(base) = input.base_revision {
            if base != folder.revision {
                return Err(folder_conflict(conflict::REVISION_MISMATCH, Some(&folder)));
            }
        }
        let (mut folders, entries) = self.pg_trashed_with(&tx, &folder).await?;
        let entry_ids: Vec<&str> = entries.iter().map(|(id, _)| id.as_str()).collect();
        // As in `purge`: against a pin being put on one of these versions.
        tx.execute(
            "SELECT 1 FROM team_file_versions WHERE org_id = $1 AND entry_id = ANY($2) ORDER BY id FOR UPDATE",
            &[&org, &entry_ids],
        )
        .await
        .map_err(db)?;
        let pinned: bool = tx
            .query_one(
                "SELECT EXISTS (SELECT 1 FROM team_file_pins p \
                   JOIN team_file_versions v ON v.id = p.version_id \
                   WHERE p.org_id = $1 AND v.entry_id = ANY($2))",
                &[&org, &entry_ids],
            )
            .await
            .map_err(db)?
            .get(0);
        if pinned {
            return Err(folder_conflict(conflict::PINNED, Some(&folder)));
        }
        self.team_admit(&tx, org, ws, Requirement::Unfrozen).await?;
        tx.execute("DELETE FROM team_file_entries WHERE org_id = $1 AND id = ANY($2)", &[&org, &entry_ids])
            .await
            .map_err(db)?;
        folders.push((folder.id.clone(), folder.place()));
        let doomed: Vec<&str> = folders.iter().map(|(id, _)| id.as_str()).collect();
        let inside: HashSet<String> = tx
            .query(
                "WITH doomed AS (SELECT id FROM unnest($2::text[]) AS d(id)) \
                 SELECT e.folder_id FROM team_file_entries e JOIN doomed d ON d.id = e.folder_id WHERE e.org_id = $1 \
                 UNION \
                 SELECT c.parent_folder_id FROM team_file_folders c JOIN doomed d ON d.id = c.parent_folder_id \
                 WHERE c.org_id = $1 AND NOT EXISTS (SELECT 1 FROM doomed o WHERE o.id = c.id)",
                &[&org, &doomed],
            )
            .await
            .map_err(db)?
            .iter()
            .map(|row| row.get(0))
            .collect();
        let (stay, go) = split_held(&folders, &inside);
        tx.execute(
            "UPDATE team_file_folders SET purged_at = $3 WHERE org_id = $1 AND id = ANY($2)",
            &[&org, &stay, &input.now],
        )
        .await
        .map_err(db)?;
        tx.execute("DELETE FROM team_file_folders WHERE org_id = $1 AND id = ANY($2)", &[&org, &go])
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

    /// Give the access, on the grant the person already holds there if any. A
    /// listing somebody holds shows what they may do, so it is out of date now.
    /// The caller holds the workspace's team-files lock.
    pub(crate) async fn pg_grant_in_tx(
        &self,
        tx: &Transaction<'_>,
        input: &UpsertGrant,
    ) -> Result<TeamFileGrant, StoreError> {
        let (org, ws, kind) = (input.org_id.as_str(), input.workspace_id.as_str(), input.resource_kind.as_str());
        self.team_admit(tx, org, ws, Requirement::Unfrozen).await?;
        let perm = input.permission.as_str();
        let held = tx
            .query_opt(
                &format!(
                    "UPDATE team_file_grants SET permission = $6, expires_at = $7, granted_by_user_id = $8, granted_at = $9 \
                     WHERE org_id = $1 AND workspace_id = $2 AND resource_kind = $3 \
                       AND resource_id = $4 AND grantee_user_id = $5 AND revoked_at IS NULL \
                     RETURNING {GRANT_COLUMNS}"
                ),
                &[
                    &org,
                    &ws,
                    &kind,
                    &input.resource_id,
                    &input.grantee_user_id,
                    &perm,
                    &input.expires_at,
                    &input.actor_user_id,
                    &input.now,
                ],
            )
            .await
            .map_err(db)?;
        let row = match held {
            Some(row) => row,
            None => tx
                .query_one(
                    &format!(
                        "INSERT INTO team_file_grants \
                         (id, org_id, workspace_id, resource_kind, resource_id, grantee_user_id, \
                          permission, granted_by_user_id, granted_at, expires_at) \
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING {GRANT_COLUMNS}"
                    ),
                    &[
                        &new_id("tfg_"),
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
                .map_err(db)?,
        };
        self.team_bump_seq(tx, org, ws).await?;
        grant_from_row(&row)
    }

    pub(crate) async fn pg_upsert_grant(
        &self,
        input: UpsertGrant,
    ) -> Result<TeamFileGrant, StoreError> {
        let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        self.team_files_lock(&tx, org, ws).await?;
        if !resource_is_live(&tx, org, ws, input.resource_kind, &input.resource_id).await? {
            return Err(StoreError::NotFound);
        }
        let grant = self.pg_grant_in_tx(&tx, &input).await?;
        if let Some(ctx) = &input.audit {
            let event = make_audit_event(ctx, org, ws, "workspace.teamFiles.grant.create", granted_event(&grant));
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
        self.team_files_lock(&tx, org_id, workspace_id).await?;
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
        self.team_bump_seq(&tx, org_id, workspace_id).await?;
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
                query.cursor.as_ref(),
                query.limit,
            )
            .await?;
        tx.commit().await.map_err(db)?;
        Ok(page)
    }

    /// One page of name matches across `scopes`, in the cursor's order.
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
        cursor: Option<&SearchCursor>,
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
        let grants = tx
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
            .iter()
            .map(grant_from_row)
            .collect::<Result<Vec<_>, _>>()?;
        let grants = GrantsByResource::new(&grants);
        let escaped_needle = needle
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        let pattern = format!("%{escaped_needle}%");
        let mut folders: HashMap<(String, String), Option<TeamFileFolder>> = HashMap::new();
        let mut hits: Vec<TeamFileSearchHit> = Vec::new();
        for kind in [TeamFileResourceKind::Entry, TeamFileResourceKind::Folder] {
            let sql = match kind {
                TeamFileResourceKind::Entry => format!(
                    "SELECT {}, {} FROM {} \
                     WHERE e.org_id = $1 AND e.workspace_id = ANY($2) AND e.trashed_at IS NULL \
                       AND e.path_key LIKE $3 ESCAPE '\\' \
                       AND ($4::text IS NULL OR e.path_key LIKE $4) \
                       AND ($6::text IS NULL \
                            OR (e.workspace_id COLLATE \"C\", e.path_key COLLATE \"C\") > ($6::text, $7::text)) \
                     ORDER BY e.workspace_id COLLATE \"C\", e.path_key COLLATE \"C\" LIMIT $5",
                    crate::team_files_store::PG_ENTRY_COLS,
                    crate::team_files_store::PG_VERSION_COLS,
                    crate::team_files_store::PG_FROM_ENTRY
                ),
                TeamFileResourceKind::Folder => format!(
                    "SELECT {FOLDER_COLUMNS} FROM team_file_folders \
                     WHERE org_id = $1 AND workspace_id = ANY($2) AND trashed_at IS NULL \
                       AND path_key LIKE $3 ESCAPE '\\' \
                       AND ($4::text IS NULL OR path_key LIKE $4) \
                       AND ($6::text IS NULL \
                            OR (workspace_id COLLATE \"C\", path_key COLLATE \"C\") > ($6::text, $7::text)) \
                     ORDER BY workspace_id COLLATE \"C\", path_key COLLATE \"C\" LIMIT $5"
                ),
            };
            let folders_now = kind == TeamFileResourceKind::Folder;
            let mut after = match cursor {
                // Its files were all shown already.
                Some(cursor) if cursor.folder && !folders_now => continue,
                Some(cursor) if cursor.folder == folders_now => {
                    Some((cursor.workspace_id.clone(), cursor.path_key.clone()))
                }
                _ => None,
            };
            let mut batch = limit + 1;
            while hits.len() <= limit {
                let (after_workspace, after_path) = after.as_ref().map(|(ws, path)| (ws, path)).unzip();
                let rows = tx
                    .query(
                        &sql,
                        &[
                            &org_id,
                            &workspace_ids,
                            &pattern,
                            &path_scope,
                            &(batch as i64),
                            &after_workspace,
                            &after_path,
                        ],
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
                    after = Some((workspace_id.to_owned(), path_key.to_owned()));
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
                    let near = grants.around(workspace_id, &chain, entry_id);
                    let access = resolve_effective_access(actor, &chain, entry_id, &near);
                    if !access.can_read() {
                        continue;
                    }
                    let (name, path) = candidate.label();
                    let match_field = search_match_field(name, path, needle).unwrap_or("path");
                    let (entry, folder) = match candidate {
                        SearchCandidate::Entry(entry) => {
                            (Some(Box::new(TeamFileEntry { access: Some(access), ..entry })), None)
                        }
                        SearchCandidate::Folder(folder) => {
                            (None, Some(TeamFileFolder { access: Some(access), ..folder }))
                        }
                    };
                    hits.push(TeamFileSearchHit {
                        workspace_id: scope.workspace_id.clone(),
                        workspace_name: scope.workspace_name.clone(),
                        kind,
                        entry,
                        folder,
                        match_field,
                    });
                    if hits.len() > limit {
                        break;
                    }
                }
                if exhausted {
                    break;
                }
            }
        }
        Ok(TeamFileSearchPage::of(hits, None, limit))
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
                query.cursor.as_ref(),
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
                TeamFileResourceKind::Entry => (
                    entries
                        .get(&place)
                        .cloned()
                        .map(|entry| Box::new(TeamFileEntry { access: Some(grant.permission.into()), ..entry })),
                    None,
                ),
                TeamFileResourceKind::Folder => (
                    None,
                    folders
                        .get(&place)
                        .cloned()
                        .map(|folder| TeamFileFolder { access: Some(grant.permission.into()), ..folder }),
                ),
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::team_files::normalize_path;

    #[test]
    fn a_shared_cursor_names_the_place_it_was_made_from() {
        assert_eq!(parse_shared_cursor(&format!("{:020}:tfg:1", i64::MAX - 42)), Some((42, "tfg:1")));
        for raw in ["", "tfg_1", "abc:tfg_1", "-1:tfg_1"] {
            assert_eq!(parse_shared_cursor(raw), None, "{raw}");
        }
    }

    #[test]
    fn ids_and_paths_that_read_the_same_together_are_found_one_after_the_other() {
        let mut mem = MemoryTeamFiles::default();
        // `a` + `b:cat` and `a:b` + `cat`.
        for (workspace, path) in [("a", "b:cat/x.txt"), ("a:b", "cat/x.txt"), ("a-b", "cat/x.txt")] {
            let path = normalize_path(path).unwrap();
            ensure_folder_chain_memory(&mut mem, "org_1", workspace, &path, Some("usr_lead"), 100);
        }
        let caps = ["a", "a:b", "a-b"].map(|ws| (ws.to_owned(), (ws.to_owned(), WorkspaceCapability::Read)));
        let mut query = SearchOrgQuery {
            org_id: "org_1".into(), query: "cat".into(), actor_user_id: "usr_lead".into(),
            workspace_caps: HashMap::from(caps), workspace_names: HashMap::new(), now: 101, cursor: None, limit: 1,
        };
        let mut found = Vec::new();
        loop {
            let page = mem_search_org(&mem, &query).unwrap();
            found.extend(page.items.iter().map(|hit| hit.workspace_id.clone()));
            // As a client hands it back.
            let Some(cursor) = page.next_cursor.map(String::from) else { break };
            query.cursor = Some(SearchCursor::parse(&cursor).unwrap());
        }
        assert_eq!(found, ["a", "a-b", "a:b"]);
        assert_eq!(SearchCursor::parse("f:a:b:cat"), None);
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
            workspace_names: HashMap::new(), now: 101, limit: 1,
            cursor: Some(SearchCursor { folder: true, workspace_id: "ws_1".into(), path_key: "folder101".into() }),
        };
        let page = mem_search_org(&mem, &query).unwrap();
        assert_eq!(page.items[0].folder.as_ref().unwrap().path_key, "folder102");
        assert!(page.next_cursor.is_none());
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
