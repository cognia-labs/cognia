//! Requests for access to a restricted folder or a file (ADR-0262 §3, F11b):
//! asking, listing, and deciding, in both stores.
//!
//! A request keeps what was asked for and what its approval gave. What that
//! access is worth now is read from the grant beside it, because a grant can
//! be changed, revoked or run out after the decision.

use tokio_postgres::Row;

use crate::admission::Requirement;
use crate::paging;
use crate::store::{insert_authorization_audit, PgStore, StoreError, Tables};
use crate::team_files::{
    conflict, new_id, AccessRequestStatus, TeamFileAccessRequest, TeamFileGrant,
    TeamFileGrantPermission, TeamFileRequestGrant, TeamFileResourceKind,
};
use crate::team_files_acl::{
    grant_in_memory, resource_is_live, resource_is_live_in_memory, CreateAccessRequest,
    ReviewAccessRequest, ReviewedAccessRequest, UpsertGrant,
};
use crate::team_files_store::{make_audit_event, unfrozen, AuditContext, MemoryTeamFiles};

/// Where a listing continues: the time a request was made, and its id.
pub type RequestKey = (i64, String);

/// Which requests of one organization to read.
#[derive(Debug, Clone, Default)]
pub struct AccessRequestFilter {
    /// Only these workspaces; `None` is every one.
    pub workspace_ids: Option<Vec<String>>,
    pub requester_user_id: Option<String>,
    pub status: Option<AccessRequestStatus>,
    /// Longest waiting first, for whoever decides; newest first otherwise.
    pub oldest_first: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessRequestPage {
    pub requests: Vec<TeamFileAccessRequest>,
    /// How many the filter matches, on every page together.
    pub total: i64,
    pub next: Option<RequestKey>,
}

fn key_of(request: &TeamFileAccessRequest) -> RequestKey {
    (request.created_at, request.id.clone())
}

fn already_decided(request: &TeamFileAccessRequest) -> StoreError {
    StoreError::Conflict(serde_json::json!({
        "reason": conflict::REVISION_MISMATCH,
        "request": request,
    }))
}

fn unavailable(request: &TeamFileAccessRequest) -> StoreError {
    StoreError::Conflict(serde_json::json!({
        "reason": conflict::RESOURCE_UNAVAILABLE,
        "request": request,
    }))
}

fn grant_for(request: &TeamFileAccessRequest, input: &ReviewAccessRequest) -> UpsertGrant {
    UpsertGrant {
        org_id: request.org_id.clone(),
        workspace_id: request.workspace_id.clone(),
        resource_kind: request.resource_kind,
        resource_id: request.resource_id.clone(),
        grantee_user_id: request.requester_user_id.clone(),
        permission: input.permission.unwrap_or(request.requested_permission),
        expires_at: input.expires_at,
        actor_user_id: input.reviewer_user_id.clone(),
        now: input.now,
        audit: None,
    }
}

fn created_event(request: &TeamFileAccessRequest) -> serde_json::Value {
    serde_json::json!({
        "requestId": request.id,
        "resourceKind": request.resource_kind.as_str(),
        "resourceId": request.resource_id,
        "requestedPermission": request.requested_permission.as_str(),
    })
}

fn decided_event(request: &TeamFileAccessRequest) -> serde_json::Value {
    serde_json::json!({
        "requestId": request.id,
        "resourceKind": request.resource_kind.as_str(),
        "resourceId": request.resource_id,
        "requesterUserId": request.requester_user_id,
        "grantId": request.grant_id,
        "grantedPermission": request.granted_permission.map(TeamFileGrantPermission::as_str),
        "grantedExpiresAt": request.granted_expires_at,
    })
}

const CREATED: &str = "workspace.teamFiles.accessRequest.create";

fn decided_action(approve: bool) -> &'static str {
    if approve {
        "workspace.teamFiles.accessRequest.approve"
    } else {
        "workspace.teamFiles.accessRequest.deny"
    }
}

// ── In memory ────────────────────────────────────────────────────────────────

/// `request` with what is read beside it: the resource, the grant and the name
/// of the workspace.
fn as_it_stands(tables: &Tables, request: &TeamFileAccessRequest) -> TeamFileAccessRequest {
    let files = &tables.team_files;
    let place = match request.resource_kind {
        TeamFileResourceKind::Folder => files
            .folder_in(&request.org_id, &request.workspace_id, &request.resource_id)
            .map(|folder| (folder.path.clone(), folder.trashed_at.is_some())),
        TeamFileResourceKind::Entry => files
            .entries
            .get(&request.resource_id)
            .map(|entry| (entry.path.clone(), entry.trashed_at.is_some())),
    };
    let mut request = request.clone();
    request.workspace_name = tables
        .workspaces
        .get(&(request.org_id.clone(), request.workspace_id.clone()))
        .map(|workspace| workspace.name.clone());
    request.resource_trashed = place.as_ref().is_some_and(|(_, trashed)| *trashed);
    request.resource_path = place.map(|(path, _)| path);
    request.grant = request
        .grant_id
        .as_ref()
        .and_then(|id| files.grants.get(id))
        .map(|grant| TeamFileRequestGrant {
            permission: grant.permission,
            expires_at: grant.expires_at,
            revoked_at: grant.revoked_at,
        });
    request
}

/// What deleting a resource for good does to the access given and asked for:
/// migration 0042's triggers.
pub(crate) fn forget_resource(files: &mut MemoryTeamFiles, kind: TeamFileResourceKind, id: &str) {
    files.grants.retain(|_, grant| !(grant.resource_kind == kind && grant.resource_id == id));
    for request in files.access_requests.values_mut() {
        if request.resource_kind == kind && request.resource_id == id && request.status == AccessRequestStatus::Pending {
            request.status = AccessRequestStatus::Closed;
        }
    }
}

pub(crate) fn mem_list(
    tables: &Tables,
    org_id: &str,
    filter: &AccessRequestFilter,
) -> Vec<TeamFileAccessRequest> {
    let mut rows: Vec<TeamFileAccessRequest> = tables
        .team_files
        .access_requests
        .values()
        .filter(|request| {
            request.org_id == org_id
                && filter.workspace_ids.as_ref().is_none_or(|ids| ids.contains(&request.workspace_id))
                && filter.requester_user_id.as_ref().is_none_or(|user| *user == request.requester_user_id)
                && filter.status.is_none_or(|status| status == request.status)
        })
        .map(|request| as_it_stands(tables, request))
        .collect();
    rows.sort_by_key(key_of);
    if !filter.oldest_first {
        rows.reverse();
    }
    rows
}

pub(crate) fn mem_page(
    tables: &Tables,
    org_id: &str,
    filter: &AccessRequestFilter,
    after: Option<&RequestKey>,
) -> AccessRequestPage {
    let mut requests = mem_list(tables, org_id, filter);
    let total = requests.len() as i64;
    if let Some(after) = after {
        requests.retain(|request| if filter.oldest_first { key_of(request) > *after } else { key_of(request) < *after });
    }
    let next = paging::cut(&mut requests, key_of);
    AccessRequestPage { requests, total, next }
}

pub(crate) fn mem_create(
    tables: &mut Tables,
    input: CreateAccessRequest,
) -> Result<TeamFileAccessRequest, StoreError> {
    let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
    if !resource_is_live_in_memory(&tables.team_files, org, ws, input.resource_kind, &input.resource_id) {
        return Err(StoreError::NotFound);
    }
    if let Some(existing) = tables.team_files.access_requests.values().find(|request| {
        request.org_id == org
            && request.workspace_id == ws
            && request.resource_kind == input.resource_kind
            && request.resource_id == input.resource_id
            && request.requester_user_id == input.requester_user_id
            && request.status == AccessRequestStatus::Pending
    }) {
        return Err(StoreError::Conflict(serde_json::json!({
            "reason": conflict::ACCESS_REQUEST_EXISTS,
            "request": as_it_stands(tables, existing),
        })));
    }
    unfrozen(tables, org, ws)?;
    let request = TeamFileAccessRequest {
        id: new_id("tfar_"),
        org_id: org.to_owned(),
        workspace_id: ws.to_owned(),
        workspace_name: None,
        resource_kind: input.resource_kind,
        resource_id: input.resource_id.clone(),
        resource_path: None,
        resource_trashed: false,
        requester_user_id: input.requester_user_id.clone(),
        requested_permission: input.requested_permission,
        reason: input.reason.clone(),
        status: AccessRequestStatus::Pending,
        reviewed_by_user_id: None,
        reviewed_at: None,
        review_note: None,
        granted_permission: None,
        granted_expires_at: None,
        grant_id: None,
        grant: None,
        created_at: input.now,
        updated_at: input.now,
    };
    tables.team_files.access_requests.insert(request.id.clone(), request.clone());
    if let Some(ctx) = input.audit {
        let event = make_audit_event(&ctx, org, ws, CREATED, created_event(&request));
        tables.authorization_audit.push(event);
    }
    Ok(as_it_stands(tables, &request))
}

pub(crate) fn mem_review(
    tables: &mut Tables,
    input: ReviewAccessRequest,
) -> Result<ReviewedAccessRequest, StoreError> {
    let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
    let request = tables
        .team_files
        .access_requests
        .get(&input.request_id)
        .filter(|request| request.org_id == org && request.workspace_id == ws)
        .map(|request| as_it_stands(tables, request))
        .ok_or(StoreError::NotFound)?;
    if request.status != AccessRequestStatus::Pending {
        return Err(already_decided(&request));
    }
    let grant = if input.approve {
        if !resource_is_live_in_memory(&tables.team_files, org, ws, request.resource_kind, &request.resource_id) {
            return Err(unavailable(&request));
        }
        Some(grant_in_memory(tables, &grant_for(&request, &input))?)
    } else {
        None
    };
    let stored = tables
        .team_files
        .access_requests
        .get_mut(&request.id)
        .ok_or(StoreError::NotFound)?;
    stored.status = if input.approve { AccessRequestStatus::Approved } else { AccessRequestStatus::Denied };
    stored.reviewed_by_user_id = Some(input.reviewer_user_id.clone());
    stored.reviewed_at = Some(input.now);
    stored.review_note = input.note.clone();
    stored.granted_permission = grant.as_ref().map(|grant| grant.permission);
    stored.granted_expires_at = grant.as_ref().and_then(|grant| grant.expires_at);
    stored.grant_id = grant.as_ref().map(|grant| grant.id.clone());
    stored.updated_at = input.now;
    let decided = stored.clone();
    if let Some(ctx) = &input.audit {
        let event = make_audit_event(ctx, org, ws, decided_action(input.approve), decided_event(&decided));
        tables.authorization_audit.push(event);
    }
    Ok(ReviewedAccessRequest { request: as_it_stands(tables, &decided), grant })
}

// ── PostgreSQL ───────────────────────────────────────────────────────────────

fn db(error: tokio_postgres::Error) -> StoreError {
    StoreError::Database(error.to_string())
}

/// A request and what is read beside it, whoever asks.
const REQUEST: &str = "SELECT r.id, r.org_id, r.workspace_id, w.name AS workspace_name, r.resource_kind, r.resource_id, \
      coalesce(f.path, e.path) AS resource_path, coalesce(f.trashed_at, e.trashed_at) IS NOT NULL AS resource_trashed, \
      r.requester_user_id, r.requested_permission, r.reason, r.status, r.reviewed_by_user_id, r.reviewed_at, r.review_note, \
      r.granted_permission, r.granted_expires_at, r.grant_id, \
      g.permission AS grant_permission, g.expires_at AS grant_expires_at, g.revoked_at AS grant_revoked_at, \
      r.created_at, r.updated_at \
    FROM team_file_access_requests r \
    LEFT JOIN workspaces w ON w.org_id = r.org_id AND w.id = r.workspace_id \
    LEFT JOIN team_file_folders f ON r.resource_kind = 'folder' AND f.id = r.resource_id AND f.org_id = r.org_id AND f.purged_at IS NULL \
    LEFT JOIN team_file_entries e ON r.resource_kind = 'entry' AND e.id = r.resource_id AND e.org_id = r.org_id \
    LEFT JOIN team_file_grants g ON g.id = r.grant_id AND g.org_id = r.org_id";

const MATCHES: &str = "r.org_id = $1 AND ($2::text[] IS NULL OR r.workspace_id = ANY($2)) \
    AND ($3::text IS NULL OR r.requester_user_id = $3) AND ($4::text IS NULL OR r.status = $4)";

fn permission(raw: &str) -> Result<TeamFileGrantPermission, StoreError> {
    TeamFileGrantPermission::parse(raw).ok_or_else(|| StoreError::Corrupt(format!("team file permission {raw:?}")))
}

fn request_from_row(row: &Row) -> Result<TeamFileAccessRequest, StoreError> {
    let kind: String = row.get("resource_kind");
    let status: String = row.get("status");
    let granted: Option<String> = row.get("granted_permission");
    let grant: Option<String> = row.get("grant_permission");
    Ok(TeamFileAccessRequest {
        id: row.get("id"),
        org_id: row.get("org_id"),
        workspace_id: row.get("workspace_id"),
        workspace_name: row.get("workspace_name"),
        resource_kind: TeamFileResourceKind::parse(&kind)
            .ok_or_else(|| StoreError::Corrupt(format!("request resource_kind {kind:?}")))?,
        resource_id: row.get("resource_id"),
        resource_path: row.get("resource_path"),
        resource_trashed: row.get("resource_trashed"),
        requester_user_id: row.get("requester_user_id"),
        requested_permission: permission(row.get("requested_permission"))?,
        reason: row.get("reason"),
        status: AccessRequestStatus::parse(&status)
            .ok_or_else(|| StoreError::Corrupt(format!("request status {status:?}")))?,
        reviewed_by_user_id: row.get("reviewed_by_user_id"),
        reviewed_at: row.get("reviewed_at"),
        review_note: row.get("review_note"),
        granted_permission: granted.as_deref().map(permission).transpose()?,
        granted_expires_at: row.get("granted_expires_at"),
        grant_id: row.get("grant_id"),
        grant: grant
            .as_deref()
            .map(|held| {
                Ok::<_, StoreError>(TeamFileRequestGrant {
                    permission: permission(held)?,
                    expires_at: row.get("grant_expires_at"),
                    revoked_at: row.get("grant_revoked_at"),
                })
            })
            .transpose()?,
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    })
}

async fn read_request(
    tx: &tokio_postgres::Transaction<'_>,
    org_id: &str,
    id: &str,
) -> Result<Option<TeamFileAccessRequest>, StoreError> {
    tx.query_opt(&format!("{REQUEST} WHERE r.org_id = $1 AND r.id = $2"), &[&org_id, &id])
        .await
        .map_err(db)?
        .as_ref()
        .map(request_from_row)
        .transpose()
}

async fn audit(
    tx: &tokio_postgres::Transaction<'_>,
    ctx: Option<&AuditContext>,
    request: &TeamFileAccessRequest,
    action: &str,
    source: serde_json::Value,
) -> Result<(), StoreError> {
    let Some(ctx) = ctx else { return Ok(()) };
    let event = make_audit_event(ctx, &request.org_id, &request.workspace_id, action, source);
    insert_authorization_audit(tx, &event).await
}

impl PgStore {
    /// Everything `filter` matches at once, for one workspace.
    pub(crate) async fn pg_access_requests(
        &self,
        org_id: &str,
        filter: &AccessRequestFilter,
    ) -> Result<Vec<TeamFileAccessRequest>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let status = filter.status.map(AccessRequestStatus::as_str);
        let order = if filter.oldest_first { "ASC" } else { "DESC" };
        let rows = tx
            .query(
                &format!("{REQUEST} WHERE {MATCHES} ORDER BY r.created_at {order}, r.id COLLATE \"C\" {order}"),
                &[&org_id, &filter.workspace_ids, &filter.requester_user_id, &status],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        rows.iter().map(request_from_row).collect()
    }

    pub(crate) async fn pg_access_request_page(
        &self,
        org_id: &str,
        filter: &AccessRequestFilter,
        after: Option<&RequestKey>,
    ) -> Result<AccessRequestPage, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped_snapshot(&mut client, org_id).await?;
        let status = filter.status.map(AccessRequestStatus::as_str);
        let total: i64 = tx
            .query_one(
                &format!("SELECT count(*) FROM team_file_access_requests r WHERE {MATCHES}"),
                &[&org_id, &filter.workspace_ids, &filter.requester_user_id, &status],
            )
            .await
            .map_err(db)?
            .get(0);
        let (order, past) = if filter.oldest_first { ("ASC", ">") } else { ("DESC", "<") };
        let (at, id) = after.map(|(at, id)| (*at, id.as_str())).unzip();
        let rows = tx
            .query(
                &format!(
                    "{REQUEST} WHERE {MATCHES} AND ($5::bigint IS NULL OR (r.created_at, r.id COLLATE \"C\") {past} ($5, $6::text)) \
                     ORDER BY r.created_at {order}, r.id COLLATE \"C\" {order} LIMIT $7"
                ),
                &[
                    &org_id,
                    &filter.workspace_ids,
                    &filter.requester_user_id,
                    &status,
                    &at,
                    &id,
                    &(paging::PAGE_ROWS as i64 + 1),
                ],
            )
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        let mut requests = rows.iter().map(request_from_row).collect::<Result<Vec<_>, _>>()?;
        let next = paging::cut(&mut requests, key_of);
        Ok(AccessRequestPage { requests, total, next })
    }

    pub(crate) async fn pg_create_access_request(
        &self,
        input: CreateAccessRequest,
    ) -> Result<TeamFileAccessRequest, StoreError> {
        let (org, ws, kind) = (input.org_id.as_str(), input.workspace_id.as_str(), input.resource_kind.as_str());
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        // Against a purge, which would leave nothing to close this request.
        self.team_files_lock(&tx, org, ws).await?;
        if !resource_is_live(&tx, org, ws, input.resource_kind, &input.resource_id).await? {
            return Err(StoreError::NotFound);
        }
        let waiting = tx
            .query_opt(
                "SELECT id FROM team_file_access_requests \
                 WHERE org_id = $1 AND workspace_id = $2 AND resource_kind = $3 \
                   AND resource_id = $4 AND requester_user_id = $5 AND status = 'pending'",
                &[&org, &ws, &kind, &input.resource_id, &input.requester_user_id],
            )
            .await
            .map_err(db)?;
        if let Some(row) = waiting {
            return Err(StoreError::Conflict(serde_json::json!({
                "reason": conflict::ACCESS_REQUEST_EXISTS,
                "request": read_request(&tx, org, row.get(0)).await?,
            })));
        }
        self.team_admit(&tx, org, ws, Requirement::Unfrozen).await?;
        let id = new_id("tfar_");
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
                &input.requested_permission.as_str(),
                &input.reason,
                &input.now,
            ],
        )
        .await
        .map_err(db)?;
        let request = read_request(&tx, org, &id)
            .await?
            .ok_or_else(|| StoreError::Corrupt("new team file access request vanished".into()))?;
        audit(&tx, input.audit.as_ref(), &request, CREATED, created_event(&request)).await?;
        tx.commit().await.map_err(db)?;
        Ok(request)
    }

    pub(crate) async fn pg_review_access_request(
        &self,
        input: ReviewAccessRequest,
    ) -> Result<ReviewedAccessRequest, StoreError> {
        let (org, ws) = (input.org_id.as_str(), input.workspace_id.as_str());
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org).await?;
        self.team_files_lock(&tx, org, ws).await?;
        tx.query_opt(
            "SELECT 1 FROM team_file_access_requests \
             WHERE org_id = $1 AND workspace_id = $2 AND id = $3 FOR UPDATE",
            &[&org, &ws, &input.request_id],
        )
        .await
        .map_err(db)?
        .ok_or(StoreError::NotFound)?;
        let request = read_request(&tx, org, &input.request_id).await?.ok_or(StoreError::NotFound)?;
        if request.status != AccessRequestStatus::Pending {
            return Err(already_decided(&request));
        }
        let grant: Option<TeamFileGrant> = if input.approve {
            if !resource_is_live(&tx, org, ws, request.resource_kind, &request.resource_id).await? {
                return Err(unavailable(&request));
            }
            Some(self.pg_grant_in_tx(&tx, &grant_for(&request, &input)).await?)
        } else {
            None
        };
        let status = if input.approve { AccessRequestStatus::Approved } else { AccessRequestStatus::Denied };
        tx.execute(
            "UPDATE team_file_access_requests \
             SET status = $3, reviewed_by_user_id = $4, reviewed_at = $5, review_note = $6, \
                 granted_permission = $7, granted_expires_at = $8, grant_id = $9, updated_at = $5 \
             WHERE org_id = $1 AND id = $2",
            &[
                &org,
                &request.id,
                &status.as_str(),
                &input.reviewer_user_id,
                &input.now,
                &input.note,
                &grant.as_ref().map(|grant| grant.permission.as_str()),
                &grant.as_ref().and_then(|grant| grant.expires_at),
                &grant.as_ref().map(|grant| grant.id.as_str()),
            ],
        )
        .await
        .map_err(db)?;
        let request = read_request(&tx, org, &request.id)
            .await?
            .ok_or_else(|| StoreError::Corrupt("decided team file access request vanished".into()))?;
        audit(&tx, input.audit.as_ref(), &request, decided_action(input.approve), decided_event(&request)).await?;
        tx.commit().await.map_err(db)?;
        Ok(ReviewedAccessRequest { request, grant })
    }
}

#[cfg(test)]
mod tests {
    use std::{sync::Arc, time::Duration};

    use axum::{
        body::{to_bytes, Body},
        http::{Request, StatusCode},
    };
    use cognia_tenant_auth::{
        grant::{GrantClaims, GrantSigner},
        oidc::TestAuthenticator,
        OrgId, OrgRole, UserId, WorkspaceRole,
    };
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};
    use tower::ServiceExt;

    use super::*;
    use crate::api::AppState;
    use crate::object_layer::{InMemoryObjectRecords, ObjectLayer, ObjectLimits, ObjectRecordStore};
    use crate::object_storage::ObjectStorage;
    use crate::store::{InMemoryStore, OperatorBootstrap, PgConnectOptions};
    use crate::team_files_store::{InMemoryTeamFileStore, TeamFileStore};

    const ORG: &str = "org_aaaaaaaaaaaaaaaaaaaaaaaa";
    /// Owns the organization, so maintains every workspace.
    const OWNER: &str = "usr_aaaaaaaaaaaaaaaaaaaaaaaa";
    /// Maintains `w` and nothing else.
    const LEAD: &str = "usr_bbbbbbbbbbbbbbbbbbbbbbbb";
    const ANN: &str = "usr_cccccccccccccccccccccccc";
    const VIC: &str = "usr_dddddddddddddddddddddddd";
    /// How many more people the organization has, all named "Filler …".
    const CROWD: usize = 520;
    const NOW: i64 = 1_000_000;

    fn state_of(
        store: Arc<dyn crate::store::Store>,
        files: Arc<dyn TeamFileStore>,
        objects: Arc<dyn ObjectRecordStore>,
    ) -> AppState {
        let mut state = AppState::new(store, GrantSigner::new(&[7; 32]).unwrap(), Arc::new(TestAuthenticator))
            .with_team_file_store(files)
            .with_objects(Arc::new(ObjectLayer::new(
                Arc::new(ObjectStorage::in_memory()),
                objects,
                ObjectLimits::default(),
            )));
        state.now = Arc::new(|| NOW);
        state
    }

    fn in_memory() -> AppState {
        let store = Arc::new(InMemoryStore::new());
        store.add_workspace(ORG, "w", "Design");
        store.add_workspace(ORG, "x", "Sales");
        for (user, name, role) in [
            (OWNER, "Olive", OrgRole::Owner),
            (LEAD, "Lee", OrgRole::Member),
            (ANN, "Ann", OrgRole::Member),
            (VIC, "Vic 100%", OrgRole::Member),
        ] {
            store.add_user(user, name);
            store.add_org_member(ORG, user, role);
        }
        for (workspace, user, role) in [
            ("w", LEAD, WorkspaceRole::Maintainer),
            ("w", ANN, WorkspaceRole::Member),
            ("w", VIC, WorkspaceRole::Viewer),
            ("x", ANN, WorkspaceRole::Member),
        ] {
            store.add_workspace_member(ORG, workspace, user, role);
        }
        for n in 0..CROWD {
            let id = format!("usr_a{n:023}");
            store.add_user(&id, &format!("Filler {n}"));
            store.add_org_member(ORG, &id, OrgRole::Member);
        }
        state_of(
            store.clone(),
            Arc::new(InMemoryTeamFileStore::from_store(&store)),
            Arc::new(InMemoryObjectRecords::from_store(&store)),
        )
    }

    async fn in_postgres() -> AppState {
        let admin = std::env::var("COLLAB_RLS_ADMIN_DATABASE_URL").unwrap();
        let app = std::env::var("COLLAB_RLS_APP_DATABASE_URL").unwrap();
        let connect = |url: String| async move {
            let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls).await.unwrap();
            tokio::spawn(connection);
            client
        };
        let database = format!("requests_test_{}", uuid::Uuid::new_v4().simple());
        connect(admin.clone()).await.batch_execute(&format!("CREATE DATABASE {database}")).await.unwrap();
        let url = |base: &str| format!("{base}{}dbname={database}", if base.contains('?') { "&" } else { "?" });
        let (admin, app) = (url(&admin), url(&app));
        PgStore::connect_admin(&admin, 1).await.unwrap().bootstrap_operator(&OperatorBootstrap {
            org_id: ORG.into(), org_name: "Acme".into(), logto_organization_id: "acme".into(), user_id: OWNER.into(),
            user_name: "Olive".into(), user_email: None, identity_id: "ext_1".into(), identity_provider: "logto".into(),
            identity_subject: "subject-1".into(), workspace_id: "w".into(), workspace_name: "Design".into(), now: 1,
        }).await.unwrap();
        connect(admin.clone()).await.batch_execute(&format!("
            INSERT INTO users (id,display_name,created_at,updated_at) VALUES ('{LEAD}','Lee',1,1),('{ANN}','Ann',1,1),('{VIC}','Vic 100%',1,1);
            INSERT INTO users (id,display_name,created_at,updated_at) SELECT 'usr_a'||lpad(n::text,23,'0'),'Filler '||n,1,1 FROM generate_series(0,{CROWD}-1) n;
            INSERT INTO org_memberships (org_id,user_id,role,created_at,updated_at) SELECT '{ORG}',id,'member',1,1 FROM users WHERE id<>'{OWNER}';
            INSERT INTO workspaces (org_id,id,name,created_at,updated_at) VALUES ('{ORG}','x','Sales',1,1);
            INSERT INTO workspace_memberships (org_id,workspace_id,user_id,role,created_at,updated_at) VALUES
              ('{ORG}','w','{LEAD}','maintainer',1,1),('{ORG}','w','{ANN}','member',1,1),('{ORG}','w','{VIC}','viewer',1,1),('{ORG}','x','{ANN}','member',1,1);
        ")).await.unwrap();
        let options = PgConnectOptions { migration_database_url: Some(&admin), ..Default::default() };
        let store = Arc::new(PgStore::connect_with_options(&app, 4, options).await.unwrap());
        state_of(store.clone(), store.clone(), store)
    }

    async fn send(state: &AppState, method: &str, path: &str, user: &str, body: Body, digest: Option<&str>) -> (StatusCode, Value) {
        let grant = GrantClaims::issue(UserId::parse(user).unwrap(), OrgId::parse(ORG).unwrap(), None, Duration::from_secs(300)).unwrap();
        let mut request = Request::builder().method(method).uri(format!("/v1/orgs/{ORG}/{path}"))
            .header("authorization", format!("Bearer {}", state.signer.sign(&grant).unwrap()))
            .header("content-type", "application/json");
        if let Some(digest) = digest {
            request = request.header("x-cognia-sha256", digest);
        }
        let response = crate::router(state.clone()).oneshot(request.body(body).unwrap()).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    async fn call(state: &AppState, method: &str, path: &str, user: &str, body: Value) -> (StatusCode, Value) {
        let body = if body.is_null() { Body::empty() } else { Body::from(body.to_string()) };
        send(state, method, path, user, body, None).await
    }

    async fn get(state: &AppState, path: &str, user: &str) -> Value {
        let (status, body) = call(state, "GET", path, user, Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{path} {body}");
        body
    }

    async fn post(state: &AppState, path: &str, user: &str, body: Value) -> Value {
        let (status, answer) = call(state, "POST", path, user, body).await;
        assert!(status.is_success(), "{path} {status} {answer}");
        answer
    }

    /// Put a file there and answer its entry id.
    async fn upload(state: &AppState, workspace: &str, user: &str, path: &str) -> String {
        let files = format!("workspaces/{workspace}/team-files");
        let digest = hex::encode(Sha256::digest(path.as_bytes()));
        let reserved = post(state, &format!("{files}/uploads"), user, json!({
            "path": path, "mustNotExist": true, "byteLength": path.len(), "sha256": digest, "mediaType": "text/plain", "idempotencyKey": path,
        })).await;
        let id = reserved["upload"]["id"].as_str().unwrap();
        let part = format!("{files}/uploads/{id}/parts/1");
        assert_eq!(send(state, "PUT", &part, user, Body::from(path.to_owned()), Some(&digest)).await.0, StatusCode::OK);
        let done = post(state, &format!("{files}/uploads/{id}/complete"), user, json!({})).await;
        done["entry"]["id"].as_str().unwrap().to_owned()
    }

    async fn folder(state: &AppState, workspace: &str, user: &str, path: &str, restricted: bool) -> String {
        let body = json!({"path": path, "restricted": restricted});
        let folder = post(state, &format!("workspaces/{workspace}/team-files/folders"), user, body).await;
        folder["id"].as_str().unwrap().to_owned()
    }

    fn ids(rows: &Value, field: &str) -> Vec<String> {
        rows.as_array().into_iter().flatten().map(|row| row[field].as_str().unwrap_or_default().to_owned()).collect()
    }

    async fn a_request_says_what_became_of_it(state: AppState) {
        const W: &str = "workspaces/w/team-files";
        let finance = folder(&state, "w", LEAD, "Finance", true).await;
        folder(&state, "w", LEAD, "Finance/2026", false).await;
        // The restriction is above what was opened, so the refusal names it.
        let (status, denied) = call(&state, "GET", &format!("{W}?prefix=Finance/2026"), ANN, Value::Null).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!((&denied["resourceId"], &denied["resourcePath"]), (&json!(finance), &json!("Finance")));

        let ask = |permission: &str| json!({"resourceKind": "folder", "resourceId": finance, "requestedPermission": permission});
        let asked = post(&state, &format!("{W}/access-requests"), ANN, ask("write")).await;
        let review = |id: &Value| format!("{W}/access-requests/{}/review", id.as_str().unwrap());
        let decided = post(&state, &review(&asked["id"]), LEAD, json!({"decision": "approve", "permission": "read", "expiresAt": NOW + 9})).await;
        let request = &decided["request"];
        assert_eq!((&request["requestedPermission"], &request["grantedPermission"]), (&json!("write"), &json!("read")));
        assert_eq!((&request["grantedExpiresAt"], &request["resourcePath"]), (&json!(NOW + 9), &json!("Finance")));
        assert_eq!((&request["workspaceName"], &request["grant"]), (&json!("Design"), &json!({"permission": "read", "expiresAt": NOW + 9})));

        // The access is changed and then taken back; the decision stays as made.
        let mine = || get(&state, "team-files/access-requests?mine=true", ANN);
        let grant = post(&state, &format!("{W}/grants"), LEAD, json!({
            "resourceKind": "folder", "resourceId": finance, "granteeUserId": ANN, "permission": "write",
        })).await;
        let row = mine().await["requests"][0].clone();
        assert_eq!((&row["grantedPermission"], &row["grant"]), (&json!("read"), &json!({"permission": "write"})));
        let (status, _) = call(&state, "DELETE", &format!("{W}/grants/{}", grant["id"].as_str().unwrap()), LEAD, Value::Null).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(mine().await["requests"][0]["grant"], json!({"permission": "write", "revokedAt": NOW}));

        // Nobody is let into what is in the Trash, and what is gone is closed.
        let waiting = post(&state, &format!("{W}/access-requests"), VIC, ask("read")).await;
        post(&state, &format!("{W}/folders/{finance}/trash"), LEAD, json!({})).await;
        let queue = || get(&state, "team-files/access-requests?status=pending", LEAD);
        assert_eq!(queue().await["requests"][0]["resourceTrashed"], true);
        let approve = json!({"decision": "approve"});
        let (status, refused) = call(&state, "POST", &review(&waiting["id"]), LEAD, approve.clone()).await;
        assert_eq!((status, &refused["reason"]), (StatusCode::CONFLICT, &json!("resource_unavailable")));
        assert_eq!(queue().await["total"], 1, "still waiting");
        let (status, _) = call(&state, "DELETE", &format!("{W}/folders/{finance}"), LEAD, Value::Null).await;
        assert!(status.is_success());
        assert_eq!(queue().await["total"], 0);
        let closed = get(&state, "team-files/access-requests?mine=true", VIC).await["requests"][0].clone();
        assert_eq!((&closed["status"], &closed["resourcePath"]), (&json!("closed"), &Value::Null));
        let (status, refused) = call(&state, "POST", &review(&waiting["id"]), LEAD, approve).await;
        assert_eq!((status, &refused["reason"]), (StatusCode::CONFLICT, &json!("revision_mismatch")));
        assert_eq!(mine().await["requests"][0]["grant"], Value::Null, "the access went with the folder");
        assert_eq!(get(&state, &format!("{W}/grants"), LEAD).await, json!([]));
    }

    async fn requests_are_read_across_workspaces_page_by_page(state: AppState) {
        for (workspace, maintainer) in [("w", LEAD), ("x", OWNER)] {
            for path in ["A", "B"] {
                let id = folder(&state, workspace, maintainer, path, true).await;
                let body = json!({"resourceKind": "folder", "resourceId": id});
                post(&state, &format!("workspaces/{workspace}/team-files/access-requests"), ANN, body).await;
            }
        }
        // A maintainer hears about their own workspace, the organization's owner about all.
        for (user, expected) in [(LEAD, 2), (OWNER, 4), (ANN, 0)] {
            let page = get(&state, "team-files/access-requests?status=pending", user).await;
            assert_eq!((page["total"].as_i64(), page["requests"].as_array().unwrap().len()), (Some(expected), expected as usize), "{user}");
        }
        assert_eq!(get(&state, "team-files/access-requests?mine=true", ANN).await["total"], 4);
        assert_eq!(get(&state, "team-files/access-requests?mine=true&status=denied", ANN).await["total"], 0);
        let (status, _) = call(&state, "GET", "team-files/access-requests?cursor=zz", ANN, Value::Null).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        // All of one moment, so the id alone keeps their places.
        for oldest_first in [true, false] {
            let filter = AccessRequestFilter { requester_user_id: Some(ANN.into()), oldest_first, ..Default::default() };
            let all = state.team_file_store.access_request_page(ORG, &filter, None).await.unwrap().requests;
            let rest = state.team_file_store.access_request_page(ORG, &filter, Some(&key_of(&all[1]))).await.unwrap();
            assert_eq!((rest.requests.as_slice(), rest.total, rest.next), (&all[2..], 4, None));
        }
    }

    async fn the_trash_keeps_a_restriction(state: AppState) {
        const W: &str = "workspaces/w/team-files";
        let open = upload(&state, "w", LEAD, "open.txt").await;
        let vault = folder(&state, "w", LEAD, "Vault", true).await;
        folder(&state, "w", LEAD, "Vault/Inner", false).await;
        let secret = upload(&state, "w", LEAD, "Vault/Inner/secret.txt").await;
        post(&state, &format!("{W}/entries/{open}/trash"), LEAD, json!({"force": true})).await;
        post(&state, &format!("{W}/folders/{vault}/trash"), LEAD, json!({})).await;
        let seen = get(&state, &format!("{W}/trash"), ANN).await;
        assert_eq!((ids(&seen["items"], "id"), &seen["folders"]), (vec![open.clone()], &Value::Null));
        assert_eq!(seen["items"][0]["access"], "write");
        let seen = get(&state, &format!("{W}/trash"), LEAD).await;
        assert_eq!((seen["items"].as_array().unwrap().len(), seen["folders"].as_array().unwrap().len()), (2, 2));
        for (method, path) in [
            ("GET", format!("entries/{secret}")),
            ("GET", format!("entries/{secret}/content")),
            ("POST", format!("entries/{secret}/restore")),
            ("POST", format!("folders/{vault}/restore")),
        ] {
            let body = if method == "POST" { json!({}) } else { Value::Null };
            assert_eq!(call(&state, method, &format!("{W}/{path}"), ANN, body).await.0, StatusCode::FORBIDDEN, "{path}");
        }
        assert_eq!(get(&state, &format!("{W}/entries/{secret}"), LEAD).await["access"], "manage");
    }

    async fn a_listing_says_what_the_reader_may_do(state: AppState) {
        const W: &str = "workspaces/w/team-files";
        let notes = folder(&state, "w", LEAD, "Notes", false).await;
        let file = upload(&state, "w", LEAD, "Notes/a.txt").await;
        for (user, access) in [(LEAD, "manage"), (ANN, "write"), (VIC, "read")] {
            let root = get(&state, W, user).await;
            assert_eq!((&root["access"], &root["items"][0]["access"]), (&json!(access), &json!(access)), "{user}");
        }
        // Access given or taken back makes a held listing stale.
        let listed = get(&state, W, VIC).await;
        let since = format!("{W}?since={}", listed["snapshot"].as_str().unwrap());
        assert_eq!(get(&state, &since, VIC).await["unchanged"], true);
        let other_role = get(&state, &since, ANN).await;
        assert_eq!((&other_role["unchanged"], &other_role["snapshotSeq"]), (&Value::Null, &listed["snapshotSeq"]));
        let body = json!({"resourceKind": "entry", "resourceId": file, "granteeUserId": VIC, "permission": "write"});
        post(&state, &format!("{W}/grants"), LEAD, body).await;
        assert_eq!(get(&state, &since, VIC).await["unchanged"], Value::Null);
        let inside = get(&state, &format!("{W}?prefix=Notes"), VIC).await;
        assert_eq!((&inside["access"], &inside["items"][0]["access"]), (&json!("read"), &json!("write")));
        assert_eq!(get(&state, &format!("{W}/entries/{file}"), VIC).await["access"], "write");
        let shared = get(&state, "team-files/shared-with-me", VIC).await;
        assert_eq!(shared["items"][0]["entry"]["access"], "write");
        let hits = get(&state, "team-files/search?q=notes", VIC).await;
        let access: Vec<&Value> = hits["items"].as_array().unwrap().iter()
            .map(|hit| if hit["kind"] == "entry" { &hit["entry"]["access"] } else { &hit["folder"]["access"] }).collect();
        assert_eq!(access, [&json!("write"), &json!("read")]);
        let access = get(&state, &format!("{W}/access?resourceKind=folder&resourceId={notes}"), VIC).await;
        assert_eq!(access, json!({"access": "read", "canShare": false, "canManage": false}));
    }

    async fn anybody_in_the_organization_is_found_by_name(state: AppState) {
        let find = |query: &'static str| {
            let state = state.clone();
            async move { ids(&get(&state, &format!("team-files/recipients?{query}"), ANN).await, "displayName") }
        };
        // Their ids come after more people than any page holds.
        assert_eq!(find("q=vic").await, ["Vic 100%"]);
        assert_eq!(find("q=%25").await, ["Vic 100%"], "taken literally");
        assert_eq!(find("limit=2").await, ["Ann", "Filler 0"]);
        assert_eq!(find("q=nobody").await, Vec::<String>::new());
    }

    #[tokio::test]
    async fn a_request_says_what_became_of_it_in_memory() {
        a_request_says_what_became_of_it(in_memory()).await;
    }

    #[tokio::test]
    async fn requests_are_read_across_workspaces_page_by_page_in_memory() {
        requests_are_read_across_workspaces_page_by_page(in_memory()).await;
    }

    #[tokio::test]
    async fn the_trash_keeps_a_restriction_in_memory() {
        the_trash_keeps_a_restriction(in_memory()).await;
    }

    #[tokio::test]
    async fn a_listing_says_what_the_reader_may_do_in_memory() {
        a_listing_says_what_the_reader_may_do(in_memory()).await;
    }

    #[tokio::test]
    async fn anybody_in_the_organization_is_found_by_name_in_memory() {
        anybody_in_the_organization_is_found_by_name(in_memory()).await;
    }

    #[tokio::test]
    #[ignore = "requires isolated COLLAB_RLS_ADMIN_DATABASE_URL and COLLAB_RLS_APP_DATABASE_URL"]
    async fn database_team_file_access_reads_and_decides_as_in_memory() {
        a_request_says_what_became_of_it(in_postgres().await).await;
        requests_are_read_across_workspaces_page_by_page(in_postgres().await).await;
        the_trash_keeps_a_restriction(in_postgres().await).await;
        a_listing_says_what_the_reader_may_do(in_postgres().await).await;
        anybody_in_the_organization_is_found_by_name(in_postgres().await).await;
    }
}
