//! Team-files routes (ADR-0262), all under
//! `/v1/orgs/{org}/workspaces/{workspace}/team-files`.
//!
//! # Who is calling
//!
//! A bearer is either a collaboration grant (a person) or a team-files access
//! token (`cgtf_…`, for CI and Runners). Both are re-checked on every request:
//! a person's workspace role through `resolve_workspace_access`, a token's
//! scope capped by its issuer's *current* role, so removing the issuer from
//! the workspace kills their tokens. A token never reaches Maintainer actions
//! and cannot manage tokens.
//!
//! A caller who cannot read the workspace gets 404 for everything in it; one
//! who can read but not act gets 403.
//!
//! # Uploads
//!
//! `POST uploads` declares path, base, length and SHA-256; the early answer
//! refuses a conflict, a disabled org, a file over the cap or a full
//! workspace before any byte moves. Parts go up by number (`PUT
//! uploads/{id}/parts/{n}`, each with `x-cognia-sha256`), resumable after a
//! dropped connection (`GET uploads/{id}` lists the parts held). `POST
//! uploads/{id}/complete` verifies the whole file and commits it as the
//! path's new version in one transaction; a conflict there can be resolved
//! by completing again with a new base or path, without re-sending bytes.
//!
//! # Downloads
//!
//! `GET entries/{id}/content` (or `content?path=`) streams the current or a
//! named version with `Range` support and `x-cognia-sha256` /
//! `x-cognia-byte-length`, so a client can resume and verify.

use std::collections::HashMap;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use cognia_tenant_auth::membership::{resolve_workspace_access, EffectiveWorkspaceAccess};
use cognia_tenant_auth::{WorkspaceCapability, WorkspaceRole};
use serde::{Deserialize, Serialize};

use crate::api::{authorization, AppState};
use crate::auth::{authorize_workspace, bearer_token, verify_grant, AuthError};
use crate::file_sharing::{effective_policy, FileSharingSettings};
use crate::object_layer::{
    parse_byte_range, ObjectError, ObjectPurpose, ObjectUpload, Reservation, UploadPart,
    WorkspaceUsage, DEFAULT_PART_SIZE,
};
use crate::store::StoreError;
use crate::team_files::{
    generate_token, is_token, new_id, normalize_path, normalize_prefix, token_hash,
    AccessRequestStatus, ListCursor, PathError, PinHolderKind, Precondition, ResolvedAccess, Retention,
    SearchCursor, TeamFileAccessLevel, TeamFileAccessRequest, TeamFileActorContext, TeamFileEntry,
    TeamFileFolder, TeamFileGrant, TeamFileGrantPermission, TeamFileResourceKind,
    TeamFileSearchPage, TeamFileSettingsRow, TeamFileSharedPage, TeamFileToken, TeamFileVersion,
    TeamFileView, TokenScope, UploadMethod, DEFAULT_LIST_LIMIT, DEFAULT_MAX_QUOTA_BYTES,
    DEFAULT_PIN_TTL_MS, DEFAULT_QUOTA_BYTES, DEFAULT_TOKEN_TTL_MS, MAX_LIST_LIMIT, MAX_PIN_TTL_MS,
    MAX_SOURCE_ID_CHARS, MAX_TOKEN_NAME_CHARS, MAX_TOKEN_TTL_MS, MIN_PIN_TTL_MS, MIN_TOKEN_TTL_MS,
};
use crate::team_files_acl::{
    CreateAccessRequest, CreateFolder, FolderPurged, FolderRestored, PurgeFolder, RestoreFolder,
    ReviewAccessRequest, ReviewedAccessRequest, SearchOrgQuery, SearchWorkspaceQuery,
    TrashFolderById, UpdateFolder, UpsertGrant,
};
use crate::team_files_requests::AccessRequestFilter;
use crate::team_files_store::{
    AuditContext, CommitAuth, CommitUpload, FolderTrashed, ListQuery, MoveEntry, MoveFolder,
    NewPin, NewToken, PromoteVersion, PutSettings, RestoreEntry, UploadIntent, UploadSource, VersionsPage,
    PATH_INVALID,
};

/// JSON bodies are small; parts carry their own limit.
const MAX_JSON_BODY_BYTES: usize = 64 * 1024;
/// One part, plus room for a deployment that never changes the part size.
const MAX_PART_BODY_BYTES: usize = DEFAULT_PART_SIZE as usize + 64 * 1024;
/// Object-layer idempotency keys are per person across purposes; team-file
/// uploads keep to their own corner of that space.
const IDEMPOTENCY_PREFIX: &str = "tf:";

/// The deployment's team-file settings (`COLLAB_TEAM_FILES_*`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TeamFilesConfig {
    /// `COLLAB_TEAM_FILES_ENABLED`: the routes are served at all.
    pub enabled: bool,
    /// `COLLAB_TEAM_FILE_MAX_BYTES`: the largest file, at most
    /// `COLLAB_OBJECT_MAX_BYTES`. An org may set a lower cap.
    pub max_file_bytes: i64,
    /// `COLLAB_TEAM_FILES_DEFAULT_QUOTA_BYTES`: each workspace's quota until a
    /// Maintainer sets one.
    pub default_quota_bytes: i64,
    /// `COLLAB_TEAM_FILES_MAX_QUOTA_BYTES`: the highest quota a Maintainer may set.
    pub max_quota_bytes: i64,
}

impl Default for TeamFilesConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            max_file_bytes: crate::object_layer::DEFAULT_MAX_OBJECT_BYTES,
            default_quota_bytes: DEFAULT_QUOTA_BYTES,
            max_quota_bytes: DEFAULT_MAX_QUOTA_BYTES,
        }
    }
}

impl TeamFilesConfig {
    /// Why these settings cannot run, or `None`.
    pub fn validate(&self, max_object_bytes: i64) -> Option<String> {
        if !(1..=max_object_bytes).contains(&self.max_file_bytes) {
            return Some(format!(
                "COLLAB_TEAM_FILE_MAX_BYTES ({}) must be between 1 and COLLAB_OBJECT_MAX_BYTES ({max_object_bytes})",
                self.max_file_bytes
            ));
        }
        if self.max_quota_bytes < 0
            || !(0..=self.max_quota_bytes).contains(&self.default_quota_bytes)
        {
            return Some(format!(
                "COLLAB_TEAM_FILES_DEFAULT_QUOTA_BYTES ({}) must be between 0 and COLLAB_TEAM_FILES_MAX_QUOTA_BYTES ({})",
                self.default_quota_bytes, self.max_quota_bytes
            ));
        }
        None
    }
}

pub fn routes() -> Router<AppState> {
    const BASE: &str = "/v1/orgs/{org_id}/workspaces/{workspace_id}/team-files";
    let at = |suffix: &str| format!("{BASE}{suffix}");
    Router::new()
        .route("/v1/orgs/{org_id}/team-files/token", get(token_self))
        .route("/v1/orgs/{org_id}/team-files/search", get(search_org))
        .route(
            "/v1/orgs/{org_id}/team-files/shared-with-me",
            get(shared_with_me),
        )
        .route(
            "/v1/orgs/{org_id}/team-files/access-requests",
            get(list_org_access_requests),
        )
        .route(
            "/v1/orgs/{org_id}/team-files/recipients",
            get(list_recipients),
        )
        .route(&at(""), get(list))
        .route(&at("/search"), get(search_workspace))
        .route(&at("/lookup"), get(lookup))
        .route(&at("/content"), get(download_by_path))
        .route(&at("/entries/{entry_id}"), get(get_entry).delete(purge))
        .route(&at("/entries/{entry_id}/versions"), get(versions))
        .route(&at("/entries/{entry_id}/content"), get(download_entry))
        .route(&at("/entries/{entry_id}/move"), post(move_entry))
        .route(&at("/entries/{entry_id}/trash"), post(trash_entry))
        .route(&at("/entries/{entry_id}/restore"), post(restore))
        .route(
            &at("/entries/{entry_id}/versions/{version_id}/promote"),
            post(promote),
        )
        .route(&at("/folders"), post(create_folder))
        .route(
            &at("/folders/{folder_id}"),
            get(get_folder).patch(update_folder).delete(purge_folder),
        )
        .route(
            &at("/folders/{folder_id}/trash"),
            post(trash_folder_by_id),
        )
        .route(
            &at("/folders/{folder_id}/restore"),
            post(restore_folder),
        )
        .route(&at("/folders/move"), post(move_folder))
        .route(&at("/folders/trash"), post(trash_folder))
        .route(&at("/access"), get(resource_access))
        .route(&at("/access/people/{user_id}"), get(person_access))
        .route(&at("/grants"), get(list_grants).post(upsert_grant))
        .route(&at("/grants/{grant_id}"), delete(revoke_grant))
        .route(
            &at("/access-requests"),
            get(list_access_requests).post(create_access_request),
        )
        .route(
            &at("/access-requests/{request_id}/review"),
            post(review_access_request),
        )
        .route(&at("/uploads"), post(reserve))
        .route(
            &at("/uploads/{upload_id}"),
            get(get_upload).delete(abort_upload),
        )
        .route(&at("/uploads/{upload_id}/complete"), post(complete_upload))
        .route(&at("/trash"), get(trash).delete(empty_trash))
        .route(&at("/trash/summary"), get(trash_summary))
        .route(&at("/settings"), get(get_settings).put(put_settings))
        .route(&at("/tokens"), get(list_tokens).post(issue_token))
        .route(
            &at("/tokens/{token_id}"),
            axum::routing::delete(revoke_token),
        )
        .route(&at("/versions/{version_id}/pins"), post(pin))
        .route(
            &at("/versions/{version_id}/pins/{holder_kind}/{holder_id}"),
            axum::routing::delete(unpin),
        )
        .layer(DefaultBodyLimit::max(MAX_JSON_BODY_BYTES))
        .route(
            &at("/uploads/{upload_id}/parts/{part_number}"),
            put(put_part).layer(DefaultBodyLimit::max(MAX_PART_BODY_BYTES)),
        )
}

// ── Failures ─────────────────────────────────────────────────────────────────

#[derive(Debug)]
pub(crate) enum TeamFailure {
    Unauthorized,
    Forbidden(Option<&'static str>),
    ResourceDenied {
        reason: &'static str,
        resource_kind: TeamFileResourceKind,
        resource_id: String,
        /// Where it is: the folder that is restricted, which may be above what
        /// was opened.
        resource_path: Option<String>,
    },
    Hidden,
    BadRequest(String),
    TooLarge(i64),
    RangeNotSatisfiable(i64),
    ObjectStore,
    Store(StoreError),
}

impl From<StoreError> for TeamFailure {
    fn from(error: StoreError) -> Self {
        Self::Store(error)
    }
}

impl From<ObjectError> for TeamFailure {
    fn from(error: ObjectError) -> Self {
        match error {
            ObjectError::NotFound => Self::Hidden,
            ObjectError::BadRequest(message) | ObjectError::Mismatch(message) => {
                Self::BadRequest(message)
            }
            ObjectError::TooLarge(limit) => Self::TooLarge(limit),
            ObjectError::RangeNotSatisfiable { byte_length } => {
                Self::RangeNotSatisfiable(byte_length)
            }
            ObjectError::Storage(error) => {
                tracing::error!(error = %format!("{error:#}"), "team files: object storage failure");
                Self::ObjectStore
            }
            ObjectError::Store(error) => Self::Store(error),
        }
    }
}

impl From<PathError> for TeamFailure {
    fn from(error: PathError) -> Self {
        Self::BadRequest(error.to_string())
    }
}

impl IntoResponse for TeamFailure {
    fn into_response(self) -> Response {
        let (status, body) = match self {
            Self::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                serde_json::json!({"error": "unauthorized"}),
            ),
            Self::Forbidden(reason) => (
                StatusCode::FORBIDDEN,
                serde_json::json!({"error": "forbidden", "reason": reason}),
            ),
            Self::ResourceDenied {
                reason,
                resource_kind,
                resource_id,
                resource_path,
            } => (
                StatusCode::FORBIDDEN,
                serde_json::json!({
                    "error": "forbidden",
                    "reason": reason,
                    "resourceKind": resource_kind.as_str(),
                    "resourceId": resource_id,
                    "resourcePath": resource_path,
                    "canRequestAccess": true,
                }),
            ),
            Self::Hidden | Self::Store(StoreError::NotFound) => (
                StatusCode::NOT_FOUND,
                serde_json::json!({"error": "not found"}),
            ),
            Self::Store(StoreError::Forbidden) => (
                StatusCode::FORBIDDEN,
                serde_json::json!({"error": "forbidden", "reason": null}),
            ),
            Self::BadRequest(error) => (
                StatusCode::UNPROCESSABLE_ENTITY,
                serde_json::json!({"error": error}),
            ),
            Self::TooLarge(limit) => (
                StatusCode::PAYLOAD_TOO_LARGE,
                serde_json::json!({"error": "too_large", "maxBytes": limit}),
            ),
            Self::RangeNotSatisfiable(length) => {
                let mut response = (
                    StatusCode::RANGE_NOT_SATISFIABLE,
                    Json(serde_json::json!({"error": "range not satisfiable"})),
                )
                    .into_response();
                if let Ok(value) = HeaderValue::from_str(&format!("bytes */{length}")) {
                    response.headers_mut().insert(header::CONTENT_RANGE, value);
                }
                return response;
            }
            Self::ObjectStore => (
                StatusCode::SERVICE_UNAVAILABLE,
                serde_json::json!({"error": "object storage unavailable"}),
            ),
            Self::Store(StoreError::Conflict(detail)) => {
                let mut body = serde_json::json!({"error": "conflict"});
                if let (Some(body), Some(detail)) = (body.as_object_mut(), detail.as_object()) {
                    body.extend(detail.clone());
                }
                (StatusCode::CONFLICT, body)
            }
            Self::Store(StoreError::FeatureUnavailable(decision)) => {
                return crate::admission::response(decision)
            }
            Self::Store(StoreError::Refused(reason)) => return crate::api::refused_response(reason),
            Self::Store(StoreError::Policy(reason)) => {
                if reason == "unauthorized" {
                    (
                        StatusCode::UNAUTHORIZED,
                        serde_json::json!({"error": "unauthorized"}),
                    )
                } else if let Some(cap) = reason
                    .strip_prefix("too_large:")
                    .and_then(|value| value.parse::<i64>().ok())
                {
                    (
                        StatusCode::PAYLOAD_TOO_LARGE,
                        serde_json::json!({"error": "too_large", "maxBytes": cap}),
                    )
                } else {
                    let status = match reason.as_str() {
                        "too_many_uploads" => StatusCode::TOO_MANY_REQUESTS,
                        PATH_INVALID => StatusCode::UNPROCESSABLE_ENTITY,
                        _ => StatusCode::FORBIDDEN,
                    };
                    (
                        status,
                        serde_json::json!({"error": "forbidden", "reason": reason}),
                    )
                }
            }
            Self::Store(StoreError::OrgSuspended) => (
                StatusCode::FORBIDDEN,
                serde_json::json!({"error": "org_suspended"}),
            ),
            Self::Store(error) => {
                tracing::error!(error = %error, "team files: storage failure");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    serde_json::json!({"error": "storage unavailable"}),
                )
            }
        };
        let mut response = (status, Json(body)).into_response();
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        );
        response
    }
}

type Result<T> = std::result::Result<T, TeamFailure>;

// ── Principals ───────────────────────────────────────────────────────────────

/// Who a request acts as.
#[derive(Debug, Clone)]
pub(crate) struct Principal {
    /// The person, or the token's issuer.
    pub user_id: String,
    pub capability: WorkspaceCapability,
    pub token_id: Option<String>,
    /// A person's resolved access; absent for a token.
    pub access: Option<EffectiveWorkspaceAccess>,
    pub grant_id: Option<String>,
}

impl Principal {
    fn allows(&self, required: WorkspaceCapability) -> bool {
        self.capability.permits(required)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Bearer {
    /// A grant or a token.
    Either,
    /// Token management and Maintainer settings take a person.
    PersonOnly,
}

async fn principal(
    state: &AppState,
    headers: &HeaderMap,
    org_id: &str,
    workspace_id: &str,
    required: WorkspaceCapability,
    bearer: Bearer,
) -> Result<Principal> {
    let header = authorization(headers);
    let secret = bearer_token(header).map_err(|_| TeamFailure::Unauthorized)?;
    let now = (state.now)();
    if is_token(secret) {
        if bearer == Bearer::PersonOnly {
            return Err(TeamFailure::Forbidden(Some("person_required")));
        }
        let token = state
            .team_file_store
            .token_by_hash(org_id, &token_hash(secret))
            .await?
            .filter(|token| token.workspace_id == workspace_id && token.usable(now))
            .ok_or(TeamFailure::Unauthorized)?;
        let standing = state
            .store
            .membership(org_id, &token.issued_by_user_id, Some(workspace_id))
            .await?;
        let issuer = resolve_workspace_access(standing.org_role, standing.workspace_role);
        let capability = token
            .scope
            .effective(issuer.as_ref())
            .ok_or(TeamFailure::Unauthorized)?;
        if !capability.permits(required) {
            return Err(TeamFailure::Forbidden(Some("token_scope")));
        }
        if let Err(error) = state
            .team_file_store
            .touch_token(org_id, &token.id, now)
            .await
        {
            tracing::warn!(%error, token_id = %token.id, "team files: could not note a token's use");
        }
        return Ok(Principal {
            user_id: token.issued_by_user_id,
            capability,
            token_id: Some(token.id),
            access: None,
            grant_id: None,
        });
    }
    let claims = verify_grant(&state.signer, header, org_id)
        .await
        .map_err(|_| TeamFailure::Unauthorized)?;
    let caller = authorize_workspace(
        state.store.as_ref(),
        &claims,
        workspace_id,
        WorkspaceCapability::Read,
    )
    .await
    .map_err(|error| match error {
        AuthError::Forbidden => TeamFailure::Hidden,
        AuthError::Store(error) => TeamFailure::Store(error),
        _ => TeamFailure::Unauthorized,
    })?;
    if !caller.access.allows(required) {
        return Err(TeamFailure::Forbidden(None));
    }
    Ok(Principal {
        user_id: caller.user_id,
        capability: caller.access.capability,
        token_id: None,
        access: Some(caller.access),
        grant_id: Some(claims.grant_id.to_string()),
    })
}

#[derive(Debug, Clone)]
struct ResolvedActor {
    user_id: String,
    workspace_capability: Option<WorkspaceCapability>,
    token_id: Option<String>,
    token_scope: Option<TokenScope>,
    grant_id: Option<String>,
    now: i64,
}

impl ResolvedActor {
    fn context(&self) -> TeamFileActorContext {
        TeamFileActorContext {
            user_id: self.user_id.clone(),
            workspace_capability: self.workspace_capability,
            token_scope: self.token_scope,
            now: self.now,
        }
    }

    fn upload_method(&self, declared_agent: bool) -> UploadMethod {
        if self.token_id.is_some() {
            UploadMethod::Token
        } else if declared_agent {
            UploadMethod::Agent
        } else {
            UploadMethod::Person
        }
    }

    fn audit(&self, state: &AppState, headers: &HeaderMap) -> AuditContext {
        let request_id = headers
            .get("x-request-id")
            .and_then(|value| value.to_str().ok())
            .filter(|value| !value.is_empty())
            .map_or_else(
                || format!("req_{}", uuid::Uuid::new_v4().simple()),
                str::to_owned,
            );
        AuditContext {
            actor_user_id: self.user_id.clone(),
            request_id,
            grant_id: self.grant_id.clone(),
            now: (state.now)(),
        }
    }

    fn is_maintainer(&self) -> bool {
        self.token_id.is_none() && self.workspace_capability == Some(WorkspaceCapability::Manage)
    }

    fn as_principal_for_log(&self) -> Principal {
        Principal {
            user_id: self.user_id.clone(),
            capability: self.workspace_capability.unwrap_or(WorkspaceCapability::Read),
            token_id: self.token_id.clone(),
            access: None,
            grant_id: self.grant_id.clone(),
        }
    }
}

/// A person's own access to a workspace, if they have any. Its files are
/// hidden, grants on them included, from whoever has neither that nor a role
/// in the organization.
async fn workspace_access(
    state: &AppState,
    org_id: &str,
    workspace_id: &str,
    user_id: &str,
) -> Result<Option<EffectiveWorkspaceAccess>> {
    let standing = state.store.membership(org_id, user_id, Some(workspace_id)).await?;
    let access = resolve_workspace_access(standing.org_role, standing.workspace_role);
    if access.is_none() && standing.org_role.is_none() {
        return Err(TeamFailure::Hidden);
    }
    Ok(access)
}

/// Authenticate a caller for a workspace resource, allowing BOTH workspace
/// members and org members who may hold an explicit resource grant.
async fn resolve_actor(
    state: &AppState,
    headers: &HeaderMap,
    org_id: &str,
    workspace_id: &str,
    bearer: Bearer,
) -> Result<ResolvedActor> {
    let header = authorization(headers);
    let secret = bearer_token(header).map_err(|_| TeamFailure::Unauthorized)?;
    let now = (state.now)();
    if is_token(secret) {
        if bearer == Bearer::PersonOnly {
            return Err(TeamFailure::Forbidden(Some("person_required")));
        }
        let token = state
            .team_file_store
            .token_by_hash(org_id, &token_hash(secret))
            .await?
            .filter(|token| token.workspace_id == workspace_id && token.usable(now))
            .ok_or(TeamFailure::Unauthorized)?;
        let standing = state
            .store
            .membership(org_id, &token.issued_by_user_id, Some(workspace_id))
            .await?;
        let issuer = resolve_workspace_access(standing.org_role, standing.workspace_role);
        let effective_ws = token
            .scope
            .effective(issuer.as_ref())
            .ok_or(TeamFailure::Unauthorized)?;
        let _ = effective_ws;
        if let Err(error) = state
            .team_file_store
            .touch_token(org_id, &token.id, now)
            .await
        {
            tracing::warn!(%error, token_id = %token.id, "team files: could not note a token's use");
        }
        return Ok(ResolvedActor {
            user_id: token.issued_by_user_id,
            workspace_capability: issuer.map(|a| a.capability),
            token_id: Some(token.id),
            token_scope: Some(token.scope),
            grant_id: None,
            now,
        });
    }
    let claims = verify_grant(&state.signer, header, org_id)
        .await
        .map_err(|_| TeamFailure::Unauthorized)?;
    if !crate::auth::grant_covers(&claims, Some(workspace_id)) {
        return Err(TeamFailure::Hidden);
    }
    let ws_access = workspace_access(state, org_id, workspace_id, claims.user_id.as_str()).await?;
    Ok(ResolvedActor {
        user_id: claims.user_id.to_string(),
        workspace_capability: ws_access.map(|a| a.capability),
        token_id: None,
        token_scope: None,
        grant_id: Some(claims.grant_id.to_string()),
        now,
    })
}

/// Authenticate a person belonging to `org_id` for org-wide Team Files routes
/// (`search`, `shared-with-me`, `recipients`).
async fn require_org_person(
    state: &AppState,
    headers: &HeaderMap,
    org_id: &str,
) -> Result<(String, Option<String>, Option<cognia_tenant_auth::OrgRole>)> {
    let header = authorization(headers);
    let secret = bearer_token(header).map_err(|_| TeamFailure::Unauthorized)?;
    if is_token(secret) {
        return Err(TeamFailure::Forbidden(Some("person_required")));
    }
    let claims = verify_grant(&state.signer, header, org_id)
        .await
        .map_err(|_| TeamFailure::Unauthorized)?;
    // Org-wide routes search across workspaces; a workspace-scoped grant
    // reaches one workspace and so none of them.
    if !crate::auth::grant_covers(&claims, None) {
        return Err(TeamFailure::Forbidden(Some("org_grant_required")));
    }
    let standing = state
        .store
        .membership(org_id, claims.user_id.as_str(), None)
        .await?;
    if standing.org_role.is_none() && standing.workspace_role.is_none() {
        // Also allow guests who belong to at least one workspace in the org.
        let ws = state
            .store
            .list_workspace_memberships(org_id, claims.user_id.as_str())
            .await?;
        if ws.is_empty() {
            return Err(TeamFailure::Hidden);
        }
    }
    Ok((
        claims.user_id.to_string(),
        Some(claims.grant_id.to_string()),
        standing.org_role,
    ))
}

/// Refuse unless `resolved` reaches `needed`, saying no more than the caller
/// may know. `entry_id` names what was asked for when it is an entry.
fn require_level(
    actor: &ResolvedActor,
    resolved: ResolvedAccess,
    needed: TeamFileAccessLevel,
    entry_id: Option<&str>,
) -> Result<TeamFileAccessLevel> {
    if resolved.level >= needed {
        return Ok(resolved.level);
    }
    if actor.workspace_capability.is_none() && resolved.level == TeamFileAccessLevel::None {
        return Err(TeamFailure::Hidden);
    }
    if actor.token_scope == Some(TokenScope::Read) && needed.can_write() {
        return Err(TeamFailure::Forbidden(Some("token_scope")));
    }
    if let Some(folder) = resolved.restricted {
        return Err(TeamFailure::ResourceDenied {
            reason: "restricted_folder",
            resource_kind: TeamFileResourceKind::Folder,
            resource_id: folder.id,
            resource_path: Some(folder.path),
        });
    }
    match entry_id {
        Some(entry_id) if actor.workspace_capability.is_none() => Err(TeamFailure::ResourceDenied {
            reason: "access_denied",
            resource_kind: TeamFileResourceKind::Entry,
            resource_id: entry_id.to_owned(),
            resource_path: None,
        }),
        _ => Err(TeamFailure::Forbidden(None)),
    }
}

async fn require_path_access(
    state: &AppState,
    org_id: &str,
    workspace_id: &str,
    target_key: &str,
    include_self_as_folder: bool,
    actor: &ResolvedActor,
    needed: TeamFileAccessLevel,
) -> Result<TeamFileAccessLevel> {
    let resolved = state
        .team_file_store
        .path_access(org_id, workspace_id, target_key, include_self_as_folder, &actor.context())
        .await?;
    require_level(actor, resolved, needed, None)
}

/// Somebody's access to an entry or a folder, live or in the Trash.
async fn access_to(
    state: &AppState,
    org_id: &str,
    workspace_id: &str,
    kind: TeamFileResourceKind,
    id: &str,
    actor: &TeamFileActorContext,
) -> Result<ResolvedAccess> {
    let files = &state.team_file_store;
    match kind {
        TeamFileResourceKind::Entry => files.entry_access(org_id, workspace_id, id, actor).await?,
        TeamFileResourceKind::Folder => files.folder_access(org_id, workspace_id, id, actor).await?,
    }
    .ok_or(TeamFailure::Hidden)
}

async fn require_entry_access(
    state: &AppState,
    org_id: &str,
    workspace_id: &str,
    entry_id: &str,
    actor: &ResolvedActor,
    needed: TeamFileAccessLevel,
) -> Result<TeamFileAccessLevel> {
    let context = actor.context();
    let resolved = access_to(state, org_id, workspace_id, TeamFileResourceKind::Entry, entry_id, &context).await?;
    require_level(actor, resolved, needed, Some(entry_id))
}

async fn require_folder_access(
    state: &AppState,
    org_id: &str,
    workspace_id: &str,
    folder_id: &str,
    actor: &ResolvedActor,
    needed: TeamFileAccessLevel,
) -> Result<TeamFileAccessLevel> {
    let context = actor.context();
    let resolved = access_to(state, org_id, workspace_id, TeamFileResourceKind::Folder, folder_id, &context).await?;
    require_level(actor, resolved, needed, None)
}

/// The org's file-sharing policy, as it governs team files.
async fn org_policy(state: &AppState, org_id: &str) -> Result<FileSharingSettings> {
    Ok(effective_policy(state.file_sharing_store.as_ref(), org_id)
        .await?
        .settings)
}

/// Refuse anything that writes while the org has team files off.
async fn require_enabled(state: &AppState, org_id: &str) -> Result<FileSharingSettings> {
    let policy = org_policy(state, org_id).await?;
    if !policy.allow_team_files {
        return Err(TeamFailure::Forbidden(Some("team_files_disabled")));
    }
    Ok(policy)
}

fn max_file_bytes(state: &AppState, policy: &FileSharingSettings) -> i64 {
    policy
        .max_team_file_bytes
        .map_or(state.team_files.max_file_bytes, |org| {
            org.min(state.team_files.max_file_bytes)
        })
}

fn quota_of(state: &AppState, settings: &TeamFileSettingsRow) -> i64 {
    settings
        .quota_bytes
        .unwrap_or(state.team_files.default_quota_bytes)
}

fn request_id(headers: &HeaderMap) -> String {
    headers
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("req_{}", uuid::Uuid::new_v4().simple()))
}

/// Request context passed into transactional store mutations so the
/// authorization audit row commits atomically with the state change.
fn audit_context(state: &AppState, headers: &HeaderMap, actor: &Principal) -> AuditContext {
    AuditContext {
        actor_user_id: actor.user_id.clone(),
        request_id: request_id(headers),
        grant_id: actor.grant_id.clone(),
        now: (state.now)(),
    }
}

/// A write made with a token is logged under its issuer.
fn note_token_write(principal: &Principal, action: &str, target: &str) {
    if let Some(token_id) = &principal.token_id {
        tracing::info!(token_id = %token_id, issuer = %principal.user_id, action, target, "team files: token write");
    }
}

// ── Listing and reading ──────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListParams {
    prefix: Option<String>,
    #[serde(default)]
    recursive: bool,
    #[serde(default)]
    folders_only: bool,
    #[serde(default)]
    view: TeamFileView,
    cursor: Option<String>,
    since: Option<String>,
    limit: Option<usize>,
}

async fn list(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    Query(params): Query<ListParams>,
    headers: HeaderMap,
) -> Result<Json<crate::team_files::TeamFileListPage>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    let prefix = normalize_prefix(params.prefix.as_deref().unwrap_or(""))?;
    if let Some(pref) = &prefix {
        require_path_access(
            &state,
            &org_id,
            &workspace_id,
            &pref.key,
            true,
            &caller,
            TeamFileAccessLevel::Read,
        )
        .await?;
    } else if caller.workspace_capability.is_none() {
        return Err(TeamFailure::Hidden);
    }
    let cursor = params
        .cursor
        .as_deref()
        .map(|raw| ListCursor::parse(raw).map_err(|msg| TeamFailure::BadRequest(msg.into())))
        .transpose()?;
    let limit = params
        .limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_LIST_LIMIT);
    let actor_ctx = caller.context();
    Ok(Json(
        state
            .team_file_store
            .list(ListQuery {
                org_id,
                workspace_id,
                prefix,
                recursive: params.recursive,
                folders_only: params.folders_only,
                view: params.view,
                user_id: caller.user_id,
                actor: Some(actor_ctx),
                cursor,
                since: params.since,
                limit,
            })
            .await?,
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PathParams {
    path: String,
    version: Option<String>,
}

async fn lookup(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    Query(params): Query<PathParams>,
    headers: HeaderMap,
) -> Result<Json<TeamFileEntry>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    let path = normalize_path(&params.path)?;
    let access = require_path_access(
        &state,
        &org_id,
        &workspace_id,
        &path.key,
        false,
        &caller,
        TeamFileAccessLevel::Read,
    )
    .await?;
    let entry = state
        .team_file_store
        .entry_at(&org_id, &workspace_id, &path.key)
        .await?;
    Ok(Json(TeamFileEntry { access: Some(access), ..entry }))
}

async fn get_entry(
    State(state): State<AppState>,
    Path((org_id, workspace_id, entry_id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Result<Json<TeamFileEntry>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    let access = require_entry_access(
        &state,
        &org_id,
        &workspace_id,
        &entry_id,
        &caller,
        TeamFileAccessLevel::Read,
    )
    .await?;
    let entry = state
        .team_file_store
        .entry(&org_id, &workspace_id, &entry_id)
        .await?;
    Ok(Json(TeamFileEntry { access: Some(access), ..entry }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VersionsParams {
    cursor: Option<String>,
    limit: Option<usize>,
}

async fn versions(
    State(state): State<AppState>,
    Path((org_id, workspace_id, entry_id)): Path<(String, String, String)>,
    Query(params): Query<VersionsParams>,
    headers: HeaderMap,
) -> Result<Json<VersionsPage>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    require_entry_access(
        &state,
        &org_id,
        &workspace_id,
        &entry_id,
        &caller,
        TeamFileAccessLevel::Read,
    )
    .await?;
    let cursor = params
        .cursor
        .as_deref()
        .map(|raw| {
            raw.parse::<i64>()
                .ok()
                .filter(|rev| *rev >= 1)
                .ok_or_else(|| TeamFailure::BadRequest("cursor must be a version revision".into()))
        })
        .transpose()?;
    let limit = params.limit.map(|l| l.clamp(1, MAX_LIST_LIMIT));
    Ok(Json(
        state
            .team_file_store
            .versions(&org_id, &workspace_id, &entry_id, cursor, limit)
            .await?,
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VersionParam {
    version: Option<String>,
}

async fn download_entry(
    State(state): State<AppState>,
    Path((org_id, workspace_id, entry_id)): Path<(String, String, String)>,
    Query(params): Query<VersionParam>,
    headers: HeaderMap,
) -> Result<Response> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    require_entry_access(
        &state,
        &org_id,
        &workspace_id,
        &entry_id,
        &caller,
        TeamFileAccessLevel::Read,
    )
    .await?;
    let entry = state
        .team_file_store
        .entry(&org_id, &workspace_id, &entry_id)
        .await?;
    stream_version(
        &state,
        &headers,
        &org_id,
        &workspace_id,
        &entry,
        params.version.as_deref(),
    )
    .await
}

async fn download_by_path(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    Query(params): Query<PathParams>,
    headers: HeaderMap,
) -> Result<Response> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    let path = normalize_path(&params.path)?;
    require_path_access(
        &state,
        &org_id,
        &workspace_id,
        &path.key,
        false,
        &caller,
        TeamFileAccessLevel::Read,
    )
    .await?;
    let entry = state
        .team_file_store
        .entry_at(&org_id, &workspace_id, &path.key)
        .await?;
    stream_version(
        &state,
        &headers,
        &org_id,
        &workspace_id,
        &entry,
        params.version.as_deref(),
    )
    .await
}

/// `filename*` for a `Content-Disposition` (RFC 8187): UTF-8, percent-encoded
/// outside the attribute characters.
fn disposition(name: &str) -> String {
    let mut encoded = String::with_capacity(name.len());
    for byte in name.bytes() {
        if byte.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&byte) {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    format!("attachment; filename*=UTF-8''{encoded}")
}

async fn stream_version(
    state: &AppState,
    headers: &HeaderMap,
    org_id: &str,
    workspace_id: &str,
    entry: &TeamFileEntry,
    version_id: Option<&str>,
) -> Result<Response> {
    let version: TeamFileVersion = match version_id {
        Some(id) if id != entry.current_version.id => {
            let version = state
                .team_file_store
                .version(org_id, workspace_id, id)
                .await?;
            if version.entry_id != entry.id {
                return Err(TeamFailure::Hidden);
            }
            version
        }
        _ => entry.current_version.clone(),
    };
    let object = state
        .objects
        .records()
        .object(org_id, &version.object_id)
        .await?
        .ok_or_else(|| {
            tracing::error!(org_id, version_id = %version.id, "team files: a version's object is gone");
            TeamFailure::ObjectStore
        })?;
    let range = parse_byte_range(
        headers
            .get(header::RANGE)
            .and_then(|value| value.to_str().ok()),
        object.byte_length,
    )
    .map_err(|_| TeamFailure::RangeNotSatisfiable(object.byte_length))?;
    let partial = range.is_some();
    let read = state.objects.read(&object, range, (state.now)()).await?;
    let mut response = Response::new(axum::body::Body::from_stream(read.stream));
    if partial {
        *response.status_mut() = StatusCode::PARTIAL_CONTENT;
    }
    let out = response.headers_mut();
    if let Ok(value) = HeaderValue::from_str(&version.media_type) {
        out.insert(header::CONTENT_TYPE, value);
    }
    if let Ok(value) = HeaderValue::from_str(&disposition(&entry.name)) {
        out.insert(header::CONTENT_DISPOSITION, value);
    }
    out.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    out.insert(
        header::CONTENT_LENGTH,
        HeaderValue::from(read.range.end - read.range.start),
    );
    out.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    if partial {
        if let Ok(value) = HeaderValue::from_str(&format!(
            "bytes {}-{}/{}",
            read.range.start,
            read.range.end.saturating_sub(1),
            object.byte_length
        )) {
            out.insert(header::CONTENT_RANGE, value);
        }
    }
    if let Ok(value) = HeaderValue::from_str(&format!("\"{}\"", version.sha256)) {
        out.insert(header::ETAG, value);
    }
    if let Ok(value) = HeaderValue::from_str(&version.sha256) {
        out.insert("x-cognia-sha256", value);
    }
    out.insert(
        "x-cognia-byte-length",
        HeaderValue::from(version.byte_length),
    );
    if let Ok(value) = HeaderValue::from_str(&version.id) {
        out.insert("x-cognia-version-id", value);
    }
    Ok(response)
}

// ── Uploads ──────────────────────────────────────────────────────────────────

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SourceBody {
    /// `agent` when an agent tool is uploading; anything else is the person.
    method: Option<String>,
    host_id: Option<String>,
    session_id: Option<String>,
    run_id: Option<String>,
}

impl SourceBody {
    fn parse(self) -> Result<(bool, UploadSource)> {
        let agent = match self.method.as_deref() {
            None | Some("person") => false,
            Some("agent") => true,
            Some(other) => {
                return Err(TeamFailure::BadRequest(format!(
                    "source.method {other:?} is not person or agent"
                )))
            }
        };
        for (name, value) in [
            ("hostId", &self.host_id),
            ("sessionId", &self.session_id),
            ("runId", &self.run_id),
        ] {
            if value.as_ref().is_some_and(|value| {
                value.is_empty() || value.chars().count() > MAX_SOURCE_ID_CHARS
            }) {
                return Err(TeamFailure::BadRequest(format!(
                    "source.{name} must be 1..={MAX_SOURCE_ID_CHARS} characters"
                )));
            }
        }
        Ok((
            agent,
            UploadSource {
                host_id: self.host_id,
                session_id: self.session_id,
                run_id: self.run_id,
            },
        ))
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReserveBody {
    path: String,
    base_version_id: Option<String>,
    #[serde(default)]
    must_not_exist: bool,
    #[serde(default)]
    force: bool,
    byte_length: i64,
    sha256: String,
    media_type: String,
    idempotency_key: String,
    #[serde(default)]
    source: Option<SourceBody>,
}

/// An upload as its uploader sees it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UploadView {
    upload: ObjectUpload,
    part_count: i64,
    parts: Vec<UploadPart>,
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    committed_version_id: Option<String>,
}

impl UploadView {
    fn new(mut upload: ObjectUpload, parts: Vec<UploadPart>, intent: &UploadIntent) -> Self {
        if let Some(key) = upload.idempotency_key.strip_prefix(IDEMPOTENCY_PREFIX) {
            upload.idempotency_key = key.to_owned();
        }
        Self {
            part_count: upload.part_count(),
            upload,
            parts,
            path: intent
                .committed_path
                .clone()
                .unwrap_or_else(|| intent.path.path.clone()),
            committed_version_id: intent.committed_version_id.clone(),
        }
    }
}

async fn reserve(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<ReserveBody>,
) -> Result<(StatusCode, Json<UploadView>)> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    let path = normalize_path(&body.path)?;
    require_path_access(
        &state,
        &org_id,
        &workspace_id,
        &path.key,
        false,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    let policy = require_enabled(&state, &org_id).await?;
    let cap = max_file_bytes(&state, &policy);
    if body.byte_length < 0 {
        return Err(TeamFailure::BadRequest(
            "byteLength must not be negative".into(),
        ));
    }
    if body.byte_length > cap {
        return Err(TeamFailure::TooLarge(cap));
    }
    let precondition =
        Precondition::from_fields(body.base_version_id, body.must_not_exist, body.force)
            .map_err(TeamFailure::BadRequest)?;
    let (agent, source) = body.source.unwrap_or_default().parse()?;
    let key = body.idempotency_key.trim();
    if key.is_empty() || key.len() > 200 - IDEMPOTENCY_PREFIX.len() {
        return Err(TeamFailure::BadRequest(
            "idempotencyKey must be 1..=197 bytes".into(),
        ));
    }
    let prefixed_key = format!("{IDEMPOTENCY_PREFIX}{key}");
    let media_type = body.media_type.trim();
    let method = caller.upload_method(agent);
    let now = (state.now)();

    // Check idempotency replay BEFORE path/version `check_upload`, so
    // replaying an already-reserved or already-committed reservation returns
    // the original upload (and `committedVersionId`) rather than `409 exists`.
    if let Some(existing) = state
        .objects
        .records()
        .upload_by_idempotency_key(&org_id, &caller.user_id, &prefixed_key)
        .await?
    {
        if existing.workspace_id != workspace_id
            || existing.purpose != ObjectPurpose::TeamFile
            || existing.byte_length != body.byte_length
            || existing.sha256 != body.sha256
            || existing.media_type != media_type
        {
            return Err(TeamFailure::Store(StoreError::Conflict(
                serde_json::json!({
                    "reason": crate::team_files::conflict::UPLOAD_MISMATCH
                }),
            )));
        }
        let requested_intent = UploadIntent {
            upload_id: existing.id.clone(),
            org_id: org_id.clone(),
            workspace_id: workspace_id.clone(),
            path,
            precondition,
            method,
            token_id: caller.token_id.clone(),
            source,
            created_by_user_id: caller.user_id.clone(),
            committed_version_id: None,
            committed_path: None,
            created_at: now,
            updated_at: now,
        };
        let intent = state
            .team_file_store
            .record_upload(requested_intent)
            .await?;
        let parts = state.objects.records().parts(&org_id, &existing.id).await?;
        return Ok((
            StatusCode::CREATED,
            Json(UploadView::new(existing, parts, &intent)),
        ));
    }

    state
        .team_file_store
        .check_upload(&org_id, &workspace_id, &path, &precondition)
        .await?;
    let settings = state
        .team_file_store
        .settings(&org_id, &workspace_id)
        .await?;
    let upload = state
        .objects
        .reserve(
            Reservation {
                org_id: org_id.clone(),
                workspace_id: workspace_id.clone(),
                purpose: ObjectPurpose::TeamFile,
                created_by_user_id: caller.user_id.clone(),
                idempotency_key: prefixed_key,
                byte_length: body.byte_length,
                sha256: body.sha256,
                media_type: body.media_type,
                quota_bytes: Some(quota_of(&state, &settings)),
            },
            now,
        )
        .await?;
    if upload.workspace_id != workspace_id || upload.purpose != ObjectPurpose::TeamFile {
        return Err(TeamFailure::Store(StoreError::Conflict(
            serde_json::json!({
                "reason": crate::team_files::conflict::UPLOAD_MISMATCH
            }),
        )));
    }
    let intent = state
        .team_file_store
        .record_upload(UploadIntent {
            upload_id: upload.id.clone(),
            org_id: org_id.clone(),
            workspace_id: workspace_id.clone(),
            path,
            precondition,
            method,
            token_id: caller.token_id.clone(),
            source,
            created_by_user_id: caller.user_id.clone(),
            committed_version_id: None,
            committed_path: None,
            created_at: now,
            updated_at: now,
        })
        .await?;
    let parts = state.objects.records().parts(&org_id, &upload.id).await?;
    Ok((
        StatusCode::CREATED,
        Json(UploadView::new(upload, parts, &intent)),
    ))
}

/// The upload, if this caller started it in this workspace.
async fn own_upload(
    state: &AppState,
    user_id: &str,
    org_id: &str,
    workspace_id: &str,
    upload_id: &str,
) -> Result<(ObjectUpload, UploadIntent)> {
    let intent = state
        .team_file_store
        .upload_intent(org_id, upload_id)
        .await?;
    if intent.workspace_id != workspace_id || intent.created_by_user_id != user_id {
        return Err(TeamFailure::Hidden);
    }
    let upload = state
        .objects
        .records()
        .upload(org_id, upload_id)
        .await?
        .ok_or(TeamFailure::Hidden)?;
    Ok((upload, intent))
}

async fn get_upload(
    State(state): State<AppState>,
    Path((org_id, workspace_id, upload_id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Result<Json<UploadView>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    let (upload, intent) =
        own_upload(&state, &caller.user_id, &org_id, &workspace_id, &upload_id).await?;
    require_path_access(
        &state,
        &org_id,
        &workspace_id,
        &intent.path.key,
        false,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    let parts = state.objects.records().parts(&org_id, &upload_id).await?;
    Ok(Json(UploadView::new(upload, parts, &intent)))
}

async fn put_part(
    State(state): State<AppState>,
    Path((org_id, workspace_id, upload_id, part_number)): Path<(String, String, String, i32)>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<UploadPart>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    let (_, intent) =
        own_upload(&state, &caller.user_id, &org_id, &workspace_id, &upload_id).await?;
    require_path_access(
        &state,
        &org_id,
        &workspace_id,
        &intent.path.key,
        false,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    require_enabled(&state, &org_id).await?;
    // An emergency rollout stop blocks new parts on already-reserved
    // uploads while keeping reads and aborts available.
    state
        .team_file_store
        .check_admission(&org_id, &workspace_id, false)
        .await?;
    let sha256 = headers
        .get("x-cognia-sha256")
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| TeamFailure::BadRequest("x-cognia-sha256 is required".into()))?;
    Ok(Json(
        state
            .objects
            .put_part(
                &org_id,
                &upload_id,
                part_number,
                sha256,
                body,
                (state.now)(),
            )
            .await?,
    ))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CompleteBody {
    /// Commit to this path instead of the reserved one.
    path: Option<String>,
    /// A new base instead of the reserved one (after a conflict).
    base_version_id: Option<String>,
    #[serde(default)]
    must_not_exist: bool,
    #[serde(default)]
    force: bool,
}

async fn complete_upload(
    State(state): State<AppState>,
    Path((org_id, workspace_id, upload_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    body: Option<Json<CompleteBody>>,
) -> Result<Json<crate::team_files_store::Committed>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    require_enabled(&state, &org_id).await?;
    let Json(body) = body.unwrap_or_default();
    let (_, intent) =
        own_upload(&state, &caller.user_id, &org_id, &workspace_id, &upload_id).await?;
    let path = body.path.as_deref().map(normalize_path).transpose()?;
    let effective_path = path.as_ref().unwrap_or(&intent.path);
    require_path_access(
        &state,
        &org_id,
        &workspace_id,
        &effective_path.key,
        false,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    let precondition = if body.base_version_id.is_some() || body.must_not_exist || body.force {
        Some(
            Precondition::from_fields(body.base_version_id, body.must_not_exist, body.force)
                .map_err(TeamFailure::BadRequest)?,
        )
    } else {
        None
    };
    let now = (state.now)();
    if intent.committed_version_id.is_none() {
        // Reject rollout-killed or paused new-file uploads BEFORE
        // assembling and hashing up to 2 GiB of object bytes.
        let new_entry = match state
            .team_file_store
            .entry_at(&org_id, &workspace_id, &effective_path.key)
            .await
        {
            Ok(_) => false,
            Err(StoreError::NotFound) => true,
            Err(error) => return Err(error.into()),
        };
        state
            .team_file_store
            .check_admission(&org_id, &workspace_id, new_entry)
            .await?;
    }
    let object = state.objects.complete(&org_id, &upload_id, now).await?;
    if intent.committed_version_id.is_none() {
        // Re-check org file-sharing policy & size cap AFTER assembly so a
        // policy change during the long assembly window still blocks publish.
        let fresh_policy = require_enabled(&state, &org_id).await?;
        let cap = max_file_bytes(&state, &fresh_policy);
        if object.byte_length > cap {
            return Err(TeamFailure::TooLarge(cap));
        }
    }
    let settings = state
        .team_file_store
        .settings(&org_id, &workspace_id)
        .await?;
    let committed = state
        .team_file_store
        .commit_upload(CommitUpload {
            org_id: org_id.clone(),
            workspace_id: workspace_id.clone(),
            upload_id: upload_id.clone(),
            object,
            path,
            precondition,
            quota_bytes: quota_of(&state, &settings),
            now: (state.now)(),
            auth: Some(CommitAuth {
                actor_user_id: caller.user_id.clone(),
                token_id: caller.token_id.clone(),
                deployment_max_file_bytes: state.team_files.max_file_bytes,
                default_quota_bytes: state.team_files.default_quota_bytes,
            }),
        })
        .await?;
    note_token_write(&caller.as_principal_for_log(), "upload", &committed.entry.id);
    Ok(Json(committed))
}

async fn abort_upload(
    State(state): State<AppState>,
    Path((org_id, workspace_id, upload_id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Result<StatusCode> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    own_upload(&state, &caller.user_id, &org_id, &workspace_id, &upload_id).await?;
    state
        .objects
        .abort(&org_id, &upload_id, (state.now)())
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

// ── Changing entries ─────────────────────────────────────────────────────────

/// `baseRevision`, or `force`: exactly one.
fn base_revision(base_revision: Option<i64>, force: bool) -> Result<Option<i64>> {
    match (base_revision, force) {
        (Some(base), false) => Ok(Some(base)),
        (None, true) => Ok(None),
        (None, false) => Err(TeamFailure::BadRequest(
            "state the base: baseRevision or force".into(),
        )),
        (Some(_), true) => Err(TeamFailure::BadRequest(
            "give only one of baseRevision and force".into(),
        )),
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MoveBody {
    path: String,
    base_revision: Option<i64>,
    #[serde(default)]
    force: bool,
}

async fn move_entry(
    State(state): State<AppState>,
    Path((org_id, workspace_id, entry_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<MoveBody>,
) -> Result<Json<TeamFileEntry>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    require_entry_access(
        &state,
        &org_id,
        &workspace_id,
        &entry_id,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    require_enabled(&state, &org_id).await?;
    let to = normalize_path(&body.path)?;
    require_path_access(
        &state,
        &org_id,
        &workspace_id,
        &to.key,
        false,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    let base = base_revision(body.base_revision, body.force)?;
    let entry = state
        .team_file_store
        .move_entry(MoveEntry {
            org_id,
            workspace_id,
            entry_id,
            to,
            base_revision: base,
            actor_user_id: caller.user_id.clone(),
            now: (state.now)(),
        })
        .await?;
    note_token_write(&caller.as_principal_for_log(), "move", &entry.id);
    Ok(Json(entry))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MoveFolderBody {
    from: String,
    to: String,
    base_seq: Option<i64>,
}

async fn move_folder(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<MoveFolderBody>,
) -> Result<Json<crate::team_files_store::FolderMoved>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    require_enabled(&state, &org_id).await?;
    let from = normalize_path(&body.from)?;
    let to = normalize_path(&body.to)?;
    require_path_access(
        &state,
        &org_id,
        &workspace_id,
        &from.key,
        true,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    require_path_access(
        &state,
        &org_id,
        &workspace_id,
        &to.key,
        true,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    let moved = state
        .team_file_store
        .move_folder(MoveFolder {
            org_id,
            workspace_id,
            from: from.clone(),
            to,
            base_seq: body.base_seq,
            actor_user_id: caller.user_id.clone(),
            now: (state.now)(),
        })
        .await?;
    note_token_write(&caller.as_principal_for_log(), "move_folder", &from.path);
    Ok(Json(moved))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TrashBody {
    base_revision: Option<i64>,
    #[serde(default)]
    force: bool,
}

async fn trash_entry(
    State(state): State<AppState>,
    Path((org_id, workspace_id, entry_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<TrashBody>,
) -> Result<Json<TeamFileEntry>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    require_entry_access(
        &state,
        &org_id,
        &workspace_id,
        &entry_id,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    let base = base_revision(body.base_revision, body.force)?;
    let entry = state
        .team_file_store
        .trash_entry(
            &org_id,
            &workspace_id,
            &entry_id,
            base,
            &caller.user_id,
            (state.now)(),
        )
        .await?;
    note_token_write(&caller.as_principal_for_log(), "trash", &entry.id);
    Ok(Json(entry))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FolderBody {
    path: String,
    base_seq: Option<i64>,
}

async fn trash_folder(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<FolderBody>,
) -> Result<Json<FolderTrashed>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    let folder = normalize_path(&body.path)?;
    require_path_access(
        &state,
        &org_id,
        &workspace_id,
        &folder.key,
        true,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    let trashed = state
        .team_file_store
        .trash_folder(
            &org_id,
            &workspace_id,
            &folder,
            body.base_seq,
            &caller.user_id,
            (state.now)(),
        )
        .await?;
    note_token_write(&caller.as_principal_for_log(), "trash_folder", &folder.path);
    Ok(Json(trashed))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RestoreBody {
    /// Restore here instead of the entry's own path.
    path: Option<String>,
    base_revision: Option<i64>,
}

async fn restore(
    State(state): State<AppState>,
    Path((org_id, workspace_id, entry_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    body: Option<Json<RestoreBody>>,
) -> Result<Json<TeamFileEntry>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    require_entry_access(
        &state,
        &org_id,
        &workspace_id,
        &entry_id,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    require_enabled(&state, &org_id).await?;
    let Json(body) = body.unwrap_or_default();
    let to = body.path.as_deref().map(normalize_path).transpose()?;
    // Where it lands may be restricted by now, its own old place included.
    let target_key = match &to {
        Some(target) => target.key.clone(),
        None => state.team_file_store.entry(&org_id, &workspace_id, &entry_id).await?.path_key,
    };
    require_path_access(
        &state,
        &org_id,
        &workspace_id,
        &target_key,
        false,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    let entry = state
        .team_file_store
        .restore(RestoreEntry {
            org_id,
            workspace_id,
            entry_id,
            to,
            base_revision: body.base_revision,
            actor_user_id: caller.user_id.clone(),
            now: (state.now)(),
        })
        .await?;
    note_token_write(&caller.as_principal_for_log(), "restore", &entry.id);
    Ok(Json(entry))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PromoteBody {
    base_version_id: Option<String>,
    #[serde(default)]
    force: bool,
}

async fn promote(
    State(state): State<AppState>,
    Path((org_id, workspace_id, entry_id, version_id)): Path<(String, String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<PromoteBody>,
) -> Result<Json<crate::team_files_store::Committed>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    require_entry_access(
        &state,
        &org_id,
        &workspace_id,
        &entry_id,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    require_enabled(&state, &org_id).await?;
    let base_version_id = match Precondition::from_fields(body.base_version_id, false, body.force) {
        Ok(Precondition::BaseVersion(base)) => Some(base),
        Ok(_) => None,
        Err(error) => return Err(TeamFailure::BadRequest(error)),
    };
    let committed = state
        .team_file_store
        .promote(PromoteVersion {
            org_id,
            workspace_id,
            entry_id,
            version_id,
            base_version_id,
            actor_user_id: caller.user_id.clone(),
            method: caller.upload_method(false),
            token_id: caller.token_id.clone(),
            now: (state.now)(),
        })
        .await?;
    note_token_write(&caller.as_principal_for_log(), "promote", &committed.entry.id);
    Ok(Json(committed))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PurgeParams {
    base_revision: Option<i64>,
}

async fn purge(
    State(state): State<AppState>,
    Path((org_id, workspace_id, entry_id)): Path<(String, String, String)>,
    Query(params): Query<PurgeParams>,
    headers: HeaderMap,
) -> Result<StatusCode> {
    let caller = principal(
        &state,
        &headers,
        &org_id,
        &workspace_id,
        WorkspaceCapability::Manage,
        Bearer::PersonOnly,
    )
    .await?;
    let audit = audit_context(&state, &headers, &caller);
    state
        .team_file_store
        .purge(
            &org_id,
            &workspace_id,
            &entry_id,
            params.base_revision,
            Some(audit),
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TrashParams {
    cursor: Option<String>,
    limit: Option<usize>,
}

async fn trash(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    Query(params): Query<TrashParams>,
    headers: HeaderMap,
) -> Result<Json<crate::team_files_store::TrashPage>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    if caller.workspace_capability.is_none() {
        return Err(TeamFailure::Hidden);
    }
    let cursor = match params.cursor.as_deref() {
        None => None,
        Some(cursor) => {
            let (at, id) = cursor
                .split_once(':')
                .and_then(|(at, id)| Some((at.parse::<i64>().ok()?, id.to_owned())))
                .ok_or_else(|| TeamFailure::BadRequest("invalid cursor".into()))?;
            Some((at, id))
        }
    };
    let limit = params
        .limit
        .unwrap_or(DEFAULT_LIST_LIMIT)
        .clamp(1, MAX_LIST_LIMIT);
    Ok(Json(
        state
            .team_file_store
            .trash(&org_id, &workspace_id, &caller.context(), cursor, limit)
            .await?,
    ))
}

/// What emptying the Trash would delete, for whoever may empty it.
async fn trash_summary(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<crate::team_files_store::TrashSummary>> {
    principal(
        &state,
        &headers,
        &org_id,
        &workspace_id,
        WorkspaceCapability::Manage,
        Bearer::PersonOnly,
    )
    .await?;
    let now = (state.now)();
    Ok(Json(state.team_file_store.trash_summary(&org_id, &workspace_id, now).await?))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EmptyTrashParams {
    /// The `asOf` of the summary that was agreed to. What goes to the Trash
    /// later stays there.
    trashed_before: i64,
}

async fn empty_trash(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    Query(params): Query<EmptyTrashParams>,
    headers: HeaderMap,
) -> Result<Json<crate::team_files_store::EmptiedTrash>> {
    let caller = principal(
        &state,
        &headers,
        &org_id,
        &workspace_id,
        WorkspaceCapability::Manage,
        Bearer::PersonOnly,
    )
    .await?;
    let audit = audit_context(&state, &headers, &caller);
    let emptied = state
        .team_file_store
        .empty_trash(&org_id, &workspace_id, params.trashed_before, Some(audit))
        .await?;
    Ok(Json(emptied))
}

// ── Settings ─────────────────────────────────────────────────────────────────

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SettingsView {
    /// What a Maintainer set; `null` follows the deployment default.
    quota_bytes: Option<i64>,
    effective_quota_bytes: i64,
    default_quota_bytes: i64,
    max_quota_bytes: i64,
    retention_mode: &'static str,
    retention_value: Option<i64>,
    revision: i64,
    updated_by_user_id: Option<String>,
    updated_at: Option<i64>,
    usage: WorkspaceUsage,
    /// The largest file this workspace accepts now (deployment and org caps).
    max_file_bytes: i64,
    /// The org's file-sharing policy allows team files.
    enabled: bool,
}

async fn settings_view(
    state: &AppState,
    org_id: &str,
    workspace_id: &str,
    settings: TeamFileSettingsRow,
) -> Result<SettingsView> {
    let policy = org_policy(state, org_id).await?;
    let usage = state.objects.records().usage(org_id, workspace_id).await?;
    Ok(SettingsView {
        effective_quota_bytes: quota_of(state, &settings),
        quota_bytes: settings.quota_bytes,
        default_quota_bytes: state.team_files.default_quota_bytes,
        max_quota_bytes: state.team_files.max_quota_bytes,
        retention_mode: settings.retention.mode(),
        retention_value: settings.retention.value(),
        revision: settings.revision,
        updated_by_user_id: settings.updated_by_user_id,
        updated_at: settings.updated_at,
        usage,
        max_file_bytes: max_file_bytes(state, &policy),
        enabled: policy.allow_team_files,
    })
}

async fn get_settings(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<SettingsView>> {
    principal(
        &state,
        &headers,
        &org_id,
        &workspace_id,
        WorkspaceCapability::Read,
        Bearer::Either,
    )
    .await?;
    let settings = state
        .team_file_store
        .settings(&org_id, &workspace_id)
        .await?;
    Ok(Json(
        settings_view(&state, &org_id, &workspace_id, settings).await?,
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PutSettingsBody {
    /// `null`: follow the deployment default.
    quota_bytes: Option<i64>,
    retention_mode: String,
    retention_value: Option<i64>,
    base_revision: i64,
}

async fn put_settings(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<PutSettingsBody>,
) -> Result<Json<SettingsView>> {
    let caller = principal(
        &state,
        &headers,
        &org_id,
        &workspace_id,
        WorkspaceCapability::Manage,
        Bearer::PersonOnly,
    )
    .await?;
    if let Some(quota) = body.quota_bytes {
        if !(0..=state.team_files.max_quota_bytes).contains(&quota) {
            return Err(TeamFailure::BadRequest(format!(
                "quotaBytes must be between 0 and {}",
                state.team_files.max_quota_bytes
            )));
        }
    }
    if body.base_revision < 0 {
        return Err(TeamFailure::BadRequest(
            "baseRevision must not be negative".into(),
        ));
    }
    let retention = Retention::parse(&body.retention_mode, body.retention_value)
        .map_err(TeamFailure::BadRequest)?;
    let audit = audit_context(&state, &headers, &caller);
    let saved = state
        .team_file_store
        .put_settings(PutSettings {
            org_id: org_id.clone(),
            workspace_id: workspace_id.clone(),
            quota_bytes: body.quota_bytes,
            retention,
            base_revision: body.base_revision,
            actor_user_id: caller.user_id.clone(),
            now: (state.now)(),
            audit: Some(audit),
        })
        .await?;
    Ok(Json(
        settings_view(&state, &org_id, &workspace_id, saved).await?,
    ))
}

// ── Access tokens ────────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssueTokenBody {
    name: String,
    scope: TokenScope,
    /// Epoch milliseconds; at most a year away. Default: 90 days.
    expires_at: Option<i64>,
    /// Optional idempotency key so a retried issue request never mints a
    /// duplicate active token.
    idempotency_key: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct IssuedToken {
    token: TeamFileToken,
    /// Shown once. Send it as `Authorization: Bearer <secret>`.
    secret: String,
}

async fn issue_token(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<IssueTokenBody>,
) -> Result<(StatusCode, Json<IssuedToken>)> {
    let caller = principal(
        &state,
        &headers,
        &org_id,
        &workspace_id,
        WorkspaceCapability::Read,
        Bearer::PersonOnly,
    )
    .await?;
    require_enabled(&state, &org_id).await?;
    let access = caller
        .access
        .ok_or(TeamFailure::Forbidden(Some("person_required")))?;
    if !body.scope.issuable_by(&access) {
        return Err(TeamFailure::Forbidden(Some("scope_exceeds_role")));
    }
    let name = body.name.trim();
    if name.is_empty()
        || name.chars().count() > MAX_TOKEN_NAME_CHARS
        || name.chars().any(char::is_control)
    {
        return Err(TeamFailure::BadRequest(format!(
            "name must be 1..={MAX_TOKEN_NAME_CHARS} characters"
        )));
    }
    let now = (state.now)();
    let expires_at = body.expires_at.unwrap_or(now + DEFAULT_TOKEN_TTL_MS);
    if !(now + MIN_TOKEN_TTL_MS..=now + MAX_TOKEN_TTL_MS).contains(&expires_at) {
        return Err(TeamFailure::BadRequest(
            "expiresAt must be between an hour and a year from now".into(),
        ));
    }
    let idempotency_key = match body.idempotency_key {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() || trimmed.len() > 200 {
                return Err(TeamFailure::BadRequest(
                    "idempotencyKey must be 1..=200 bytes".into(),
                ));
            }
            Some(trimmed.to_owned())
        }
        None => None,
    };
    let (secret, hash) = generate_token();
    let audit = audit_context(&state, &headers, &caller);
    let token = state
        .team_file_store
        .issue_token(NewToken {
            id: new_id("tft_"),
            org_id: org_id.clone(),
            workspace_id: workspace_id.clone(),
            issued_by_user_id: caller.user_id.clone(),
            name: name.to_owned(),
            scope: body.scope,
            token_hash: hash,
            idempotency_key,
            expires_at,
            now,
            audit: Some(audit),
        })
        .await?;
    Ok((StatusCode::CREATED, Json(IssuedToken { token, secret })))
}

/// What an access token is for, as its own bearer may ask: the workspace it
/// opens (id and name), its scope, and what that scope allows today. A CI job
/// then needs only the server, the org and the secret; the workspace follows.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TokenSelf {
    token: TeamFileToken,
    workspace_name: String,
    /// The scope narrowed by the issuer's current role.
    effective_scope: TokenScope,
}

async fn token_self(
    State(state): State<AppState>,
    Path(org_id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<TokenSelf>> {
    let secret = bearer_token(authorization(&headers)).map_err(|_| TeamFailure::Unauthorized)?;
    if !is_token(secret) {
        // A person's grant is not a token; there is nothing to describe.
        return Err(TeamFailure::Forbidden(Some("token_required")));
    }
    let now = (state.now)();
    let token = state
        .team_file_store
        .token_by_hash(&org_id, &token_hash(secret))
        .await?
        .filter(|token| token.usable(now))
        .ok_or(TeamFailure::Unauthorized)?;
    let standing = state
        .store
        .membership(&org_id, &token.issued_by_user_id, Some(&token.workspace_id))
        .await?;
    let issuer = resolve_workspace_access(standing.org_role, standing.workspace_role);
    let capability = token
        .scope
        .effective(issuer.as_ref())
        .ok_or(TeamFailure::Unauthorized)?;
    let workspace_name = state
        .store
        .list_workspaces(&org_id, Some(std::slice::from_ref(&token.workspace_id)))
        .await?
        .into_iter()
        .find(|workspace| workspace.id == token.workspace_id)
        .map(|workspace| workspace.name)
        .ok_or(TeamFailure::Unauthorized)?;
    if let Err(error) = state
        .team_file_store
        .touch_token(&org_id, &token.id, now)
        .await
    {
        tracing::warn!(%error, token_id = %token.id, "team files: could not note a token's use");
    }
    Ok(Json(TokenSelf {
        token,
        workspace_name,
        effective_scope: if capability == WorkspaceCapability::Write {
            TokenScope::ReadWrite
        } else {
            TokenScope::Read
        },
    }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TokensResponse {
    tokens: Vec<TeamFileToken>,
}

async fn list_tokens(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<TokensResponse>> {
    let caller = principal(
        &state,
        &headers,
        &org_id,
        &workspace_id,
        WorkspaceCapability::Read,
        Bearer::PersonOnly,
    )
    .await?;
    let only = (!caller.allows(WorkspaceCapability::Manage)).then_some(caller.user_id.as_str());
    Ok(Json(TokensResponse {
        tokens: state
            .team_file_store
            .tokens(&org_id, &workspace_id, only)
            .await?,
    }))
}

async fn revoke_token(
    State(state): State<AppState>,
    Path((org_id, workspace_id, token_id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Result<Json<TeamFileToken>> {
    let caller = principal(
        &state,
        &headers,
        &org_id,
        &workspace_id,
        WorkspaceCapability::Read,
        Bearer::PersonOnly,
    )
    .await?;
    let only = (!caller.allows(WorkspaceCapability::Manage)).then_some(caller.user_id.as_str());
    let audit = audit_context(&state, &headers, &caller);
    let token = state
        .team_file_store
        .revoke_token(
            &org_id,
            &workspace_id,
            &token_id,
            &caller.user_id,
            only,
            (state.now)(),
            Some(audit),
        )
        .await?;
    Ok(Json(token))
}

// ── Pins ─────────────────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PinBody {
    holder_kind: PinHolderKind,
    holder_id: String,
    /// The lease, from now; [`DEFAULT_PIN_TTL_MS`] when absent.
    #[serde(default)]
    ttl_ms: Option<i64>,
}

fn pin_ttl(ttl_ms: Option<i64>) -> Result<i64> {
    let ttl = ttl_ms.unwrap_or(DEFAULT_PIN_TTL_MS);
    if !(MIN_PIN_TTL_MS..=MAX_PIN_TTL_MS).contains(&ttl) {
        return Err(TeamFailure::BadRequest(format!(
            "ttlMs must be {MIN_PIN_TTL_MS}..={MAX_PIN_TTL_MS}"
        )));
    }
    Ok(ttl)
}

fn holder_id_ok(holder_id: &str) -> Result<()> {
    if holder_id.is_empty() || holder_id.chars().count() > MAX_SOURCE_ID_CHARS {
        return Err(TeamFailure::BadRequest(format!(
            "holderId must be 1..={MAX_SOURCE_ID_CHARS} characters"
        )));
    }
    Ok(())
}

/// Pin a version for a run, or renew the caller's own pin (ADR-0262).
///
/// Reading is enough: a pin changes no bytes, and a Viewer may start a run on
/// a team file. The lease bounds how long one pin can hold back retention or
/// a purge; the Host running the run renews it and removes it at the end.
async fn pin(
    State(state): State<AppState>,
    Path((org_id, workspace_id, version_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<PinBody>,
) -> Result<(StatusCode, Json<crate::team_files::TeamFilePin>)> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    require_enabled(&state, &org_id).await?;
    let version = state
        .team_file_store
        .version(&org_id, &workspace_id, &version_id)
        .await?;
    require_entry_access(
        &state,
        &org_id,
        &workspace_id,
        &version.entry_id,
        &caller,
        TeamFileAccessLevel::Read,
    )
    .await?;
    holder_id_ok(&body.holder_id)?;
    let ttl = pin_ttl(body.ttl_ms)?;
    let now = (state.now)();
    let pin = state
        .team_file_store
        .pin(NewPin {
            org_id,
            workspace_id,
            version_id,
            holder_kind: body.holder_kind,
            holder_id: body.holder_id,
            actor_user_id: caller.user_id.clone(),
            now,
            expires_at: now.saturating_add(ttl),
        })
        .await?;
    Ok((StatusCode::CREATED, Json(pin)))
}

async fn unpin(
    State(state): State<AppState>,
    Path((org_id, workspace_id, version_id, holder_kind, holder_id)): Path<(
        String,
        String,
        String,
        String,
        String,
    )>,
    headers: HeaderMap,
) -> Result<StatusCode> {
    // Anyone who may pin removes their own pin; someone else's takes Manage.
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    let kind = PinHolderKind::parse(&holder_kind).ok_or(TeamFailure::Hidden)?;
    let only = (!caller.is_maintainer()).then_some(caller.user_id.as_str());
    state
        .team_file_store
        .unpin(&org_id, &workspace_id, &version_id, kind, &holder_id, only)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

// ── Persistent Folders ─────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateFolderBody {
    path: String,
    #[serde(default)]
    restricted: bool,
}

async fn create_folder(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<CreateFolderBody>,
) -> Result<(StatusCode, Json<TeamFileFolder>)> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    if body.restricted && !caller.is_maintainer() {
        return Err(TeamFailure::Forbidden(Some("maintainer_required")));
    }
    require_enabled(&state, &org_id).await?;
    let path = normalize_path(&body.path)?;
    require_path_access(
        &state,
        &org_id,
        &workspace_id,
        &path.key,
        true,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    let audit = body.restricted.then(|| caller.audit(&state, &headers));
    let folder = state
        .team_file_store
        .create_folder(CreateFolder {
            org_id,
            workspace_id,
            path,
            restricted: body.restricted,
            actor_user_id: caller.user_id.clone(),
            now: (state.now)(),
            audit,
        })
        .await?;
    Ok((StatusCode::CREATED, Json(folder)))
}

async fn get_folder(
    State(state): State<AppState>,
    Path((org_id, workspace_id, folder_id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Result<Json<TeamFileFolder>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    require_folder_access(
        &state,
        &org_id,
        &workspace_id,
        &folder_id,
        &caller,
        TeamFileAccessLevel::Read,
    )
    .await?;
    let folder = state
        .team_file_store
        .folder(&org_id, &workspace_id, &folder_id)
        .await?
        .ok_or(TeamFailure::Hidden)?;
    Ok(Json(folder))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateFolderBody {
    path: Option<String>,
    restricted: Option<bool>,
    base_revision: Option<i64>,
}

async fn update_folder(
    State(state): State<AppState>,
    Path((org_id, workspace_id, folder_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<UpdateFolderBody>,
) -> Result<Json<TeamFileFolder>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    if body.restricted.is_some() && !caller.is_maintainer() {
        return Err(TeamFailure::Forbidden(Some("maintainer_required")));
    }
    require_folder_access(
        &state,
        &org_id,
        &workspace_id,
        &folder_id,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    require_enabled(&state, &org_id).await?;
    let target_path = body.path.as_deref().map(normalize_path).transpose()?;
    if let Some(target) = &target_path {
        require_path_access(
            &state,
            &org_id,
            &workspace_id,
            &target.key,
            true,
            &caller,
            TeamFileAccessLevel::Write,
        )
        .await?;
    }
    let audit = body.restricted.map(|_| caller.audit(&state, &headers));
    let updated = state
        .team_file_store
        .update_folder(UpdateFolder {
            org_id,
            workspace_id,
            folder_id,
            target_path,
            restricted: body.restricted,
            base_revision: body.base_revision,
            actor_user_id: caller.user_id.clone(),
            now: (state.now)(),
            audit,
        })
        .await?;
    Ok(Json(updated))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TrashFolderByIdBody {
    base_revision: Option<i64>,
    base_seq: Option<i64>,
}

async fn trash_folder_by_id(
    State(state): State<AppState>,
    Path((org_id, workspace_id, folder_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    body: Option<Json<TrashFolderByIdBody>>,
) -> Result<Json<FolderTrashed>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    require_folder_access(
        &state,
        &org_id,
        &workspace_id,
        &folder_id,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    let Json(body) = body.unwrap_or_default();
    let trashed = state
        .team_file_store
        .trash_folder_by_id(TrashFolderById {
            org_id,
            workspace_id,
            folder_id,
            base_revision: body.base_revision,
            base_seq: body.base_seq,
            actor_user_id: caller.user_id.clone(),
            now: (state.now)(),
        })
        .await?;
    Ok(Json(trashed))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RestoreFolderBody {
    path: Option<String>,
    base_revision: Option<i64>,
}

async fn restore_folder(
    State(state): State<AppState>,
    Path((org_id, workspace_id, folder_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    body: Option<Json<RestoreFolderBody>>,
) -> Result<Json<FolderRestored>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    require_folder_access(
        &state,
        &org_id,
        &workspace_id,
        &folder_id,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    require_enabled(&state, &org_id).await?;
    let Json(body) = body.unwrap_or_default();
    let target_path = body.path.as_deref().map(normalize_path).transpose()?;
    // Where it lands may be restricted by now, its own old place included.
    let target_key = match &target_path {
        Some(target) => target.key.clone(),
        None => {
            let folder = state.team_file_store.folder(&org_id, &workspace_id, &folder_id).await?;
            folder.ok_or(TeamFailure::Hidden)?.path_key
        }
    };
    require_path_access(
        &state,
        &org_id,
        &workspace_id,
        &target_key,
        true,
        &caller,
        TeamFileAccessLevel::Write,
    )
    .await?;
    let restored = state
        .team_file_store
        .restore_folder(RestoreFolder {
            org_id,
            workspace_id,
            folder_id,
            target_path,
            base_revision: body.base_revision,
            actor_user_id: caller.user_id.clone(),
            now: (state.now)(),
        })
        .await?;
    Ok(Json(restored))
}

async fn purge_folder(
    State(state): State<AppState>,
    Path((org_id, workspace_id, folder_id)): Path<(String, String, String)>,
    Query(params): Query<PurgeParams>,
    headers: HeaderMap,
) -> Result<Json<FolderPurged>> {
    let caller = principal(
        &state,
        &headers,
        &org_id,
        &workspace_id,
        WorkspaceCapability::Manage,
        Bearer::PersonOnly,
    )
    .await?;
    let audit = audit_context(&state, &headers, &caller);
    let purged = state
        .team_file_store
        .purge_folder(PurgeFolder {
            org_id,
            workspace_id,
            folder_id,
            base_revision: params.base_revision,
            now: (state.now)(),
            audit: Some(audit),
        })
        .await?;
    Ok(Json(purged))
}

// ── Grants & Direct Recipient Sharing ─────────────────────────────────

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListGrantsParams {
    resource_kind: Option<TeamFileResourceKind>,
    resource_id: Option<String>,
}

async fn list_grants(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    Query(params): Query<ListGrantsParams>,
    headers: HeaderMap,
) -> Result<Json<Vec<TeamFileGrant>>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::PersonOnly).await?;
    let resource = match (params.resource_kind, params.resource_id.as_deref()) {
        (Some(kind), Some(rid)) if !rid.trim().is_empty() => {
            match kind {
                TeamFileResourceKind::Entry => {
                    require_entry_access(
                        &state,
                        &org_id,
                        &workspace_id,
                        rid,
                        &caller,
                        TeamFileAccessLevel::Read,
                    )
                    .await?;
                }
                TeamFileResourceKind::Folder => {
                    require_folder_access(
                        &state,
                        &org_id,
                        &workspace_id,
                        rid,
                        &caller,
                        TeamFileAccessLevel::Read,
                    )
                    .await?;
                }
            }
            Some((kind, rid))
        }
        (None, None) => {
            if !caller.is_maintainer() {
                return Err(TeamFailure::Forbidden(Some("maintainer_required")));
            }
            None
        }
        _ => {
            return Err(TeamFailure::BadRequest(
                "provide both resourceKind and resourceId, or neither".into(),
            ));
        }
    };
    let grants = state
        .team_file_store
        .list_grants(&org_id, &workspace_id, resource, (state.now)())
        .await?;
    Ok(Json(grants))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResourceAccessParams {
    resource_kind: TeamFileResourceKind,
    resource_id: String,
}

/// What the caller may do with one resource, so a client offers only that.
/// Every write is judged again when it is made.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ResourceAccess {
    access: TeamFileAccessLevel,
    /// May grant somebody access to it ([`require_share`]).
    can_share: bool,
    /// May revoke any grant on it, review requests and restrict it. Anyone may
    /// revoke a grant they gave.
    can_manage: bool,
    /// The innermost restricted folder it is in (or is): the workspace's own
    /// members reach it only through a grant or as maintainers.
    #[serde(skip_serializing_if = "Option::is_none")]
    restricted_folder_id: Option<String>,
}

async fn resource_access(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    Query(params): Query<ResourceAccessParams>,
    headers: HeaderMap,
) -> Result<Json<ResourceAccess>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::PersonOnly).await?;
    let (kind, id) = (params.resource_kind, params.resource_id.as_str());
    let resolved = access_to(&state, &org_id, &workspace_id, kind, id, &caller.context()).await?;
    let entry_id = (kind == TeamFileResourceKind::Entry).then_some(id);
    let access = require_level(&caller, resolved.clone(), TeamFileAccessLevel::Read, entry_id)?;
    let can_share = require_enabled(&state, &org_id).await.is_ok()
        && require_share(&caller, resolved.clone(), entry_id).is_ok();
    Ok(Json(ResourceAccess {
        access,
        can_share,
        can_manage: caller.is_maintainer(),
        restricted_folder_id: resolved.restricted.map(|folder| folder.id),
    }))
}

/// One thing that gives a person access to a resource now.
#[derive(Debug, Serialize)]
#[serde(tag = "via", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum AccessSource {
    Workspace {
        role: WorkspaceRole,
        access: TeamFileAccessLevel,
    },
    Grant {
        grant_id: String,
        /// What the grant is on: the resource, or a folder it is in.
        resource_kind: TeamFileResourceKind,
        resource_id: String,
        path: String,
        access: TeamFileGrantPermission,
        #[serde(skip_serializing_if = "Option::is_none")]
        expires_at: Option<i64>,
    },
}

/// What one person may do with one resource, and why.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PersonAccess {
    user_id: String,
    access: TeamFileAccessLevel,
    /// Everything that counts, strongest first.
    sources: Vec<AccessSource>,
}

/// Somebody else's access, for whoever decides about it: a caller who may
/// share the resource. Reading it is not sharing, so the organization's
/// file-sharing policy does not matter.
async fn person_access(
    State(state): State<AppState>,
    Path((org_id, workspace_id, user_id)): Path<(String, String, String)>,
    Query(params): Query<ResourceAccessParams>,
    headers: HeaderMap,
) -> Result<Json<PersonAccess>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::PersonOnly).await?;
    let (kind, id) = (params.resource_kind, params.resource_id.as_str());
    let resolved = access_to(&state, &org_id, &workspace_id, kind, id, &caller.context()).await?;
    let entry_id = (kind == TeamFileResourceKind::Entry).then_some(id);
    require_share(&caller, resolved, entry_id).map_err(|error| match error {
        TeamFailure::Hidden => TeamFailure::Hidden,
        _ => TeamFailure::Forbidden(Some("maintainer_required")),
    })?;
    let place = match workspace_access(&state, &org_id, &workspace_id, &user_id).await {
        Ok(place) => place,
        Err(TeamFailure::Hidden) => {
            return Ok(Json(PersonAccess {
                user_id,
                access: TeamFileAccessLevel::None,
                sources: Vec::new(),
            }));
        }
        Err(error) => return Err(error),
    };
    let person = TeamFileActorContext {
        user_id,
        workspace_capability: place.map(|place| place.capability),
        token_scope: None,
        now: caller.now,
    };
    let resolved = access_to(&state, &org_id, &workspace_id, kind, id, &person).await?;
    let entry_path = match entry_id {
        Some(id) => state.team_file_store.entry(&org_id, &workspace_id, id).await?.path,
        None => String::new(),
    };
    let stronger = resolved
        .grants
        .iter()
        .take_while(|reaching| TeamFileAccessLevel::from(reaching.grant.permission) > resolved.workspace)
        .count();
    let mut sources: Vec<AccessSource> = resolved
        .grants
        .into_iter()
        .map(|reaching| AccessSource::Grant {
            grant_id: reaching.grant.id,
            resource_kind: reaching.grant.resource_kind,
            resource_id: reaching.grant.resource_id,
            path: reaching.folder_path.unwrap_or_else(|| entry_path.clone()),
            access: reaching.grant.permission,
            expires_at: reaching.grant.expires_at,
        })
        .collect();
    if let Some(place) = place.filter(|_| resolved.workspace.can_read()) {
        let source = AccessSource::Workspace { role: place.role, access: resolved.workspace };
        sources.insert(stronger, source);
    }
    Ok(Json(PersonAccess { user_id: person.user_id, access: resolved.level, sources }))
}

/// May the caller give somebody access to this resource? Under a restricted
/// folder only a Maintainer may; elsewhere anyone who can write it (a Member
/// or a Maintainer).
fn require_share(caller: &ResolvedActor, resolved: ResolvedAccess, entry_id: Option<&str>) -> Result<()> {
    if resolved.restricted.is_some() && !caller.is_maintainer() && resolved.level.can_read() {
        return Err(TeamFailure::Forbidden(Some("maintainer_required")));
    }
    require_level(caller, resolved, TeamFileAccessLevel::Write, entry_id).map(drop)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpsertGrantBody {
    resource_kind: TeamFileResourceKind,
    resource_id: String,
    grantee_user_id: String,
    permission: TeamFileGrantPermission,
    expires_at: Option<i64>,
}

async fn upsert_grant(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<UpsertGrantBody>,
) -> Result<(StatusCode, Json<TeamFileGrant>)> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::PersonOnly).await?;
    require_enabled(&state, &org_id).await?;
    let now = (state.now)();
    if let Some(exp) = body.expires_at {
        if exp <= now {
            return Err(TeamFailure::BadRequest(
                "expiresAt must be in the future".into(),
            ));
        }
    }
    // Verify grantee belongs to this organization (never share across orgs).
    let grantee_standing = state
        .store
        .membership(&org_id, &body.grantee_user_id, None)
        .await?;
    if grantee_standing.org_role.is_none() {
        let ws = state
            .store
            .list_workspace_memberships(&org_id, &body.grantee_user_id)
            .await?;
        if ws.is_empty() {
            return Err(TeamFailure::BadRequest(
                "grantee must belong to this organization".into(),
            ));
        }
    }
    let resolved =
        access_to(&state, &org_id, &workspace_id, body.resource_kind, &body.resource_id, &caller.context())
            .await?;
    let entry_id = (body.resource_kind == TeamFileResourceKind::Entry).then_some(body.resource_id.as_str());
    require_share(&caller, resolved, entry_id)?;
    let audit = caller.audit(&state, &headers);
    let grant = state
        .team_file_store
        .upsert_grant(UpsertGrant {
            org_id,
            workspace_id,
            resource_kind: body.resource_kind,
            resource_id: body.resource_id,
            grantee_user_id: body.grantee_user_id,
            permission: body.permission,
            expires_at: body.expires_at,
            actor_user_id: caller.user_id,
            now,
            audit: Some(audit),
        })
        .await?;
    Ok((StatusCode::CREATED, Json(grant)))
}

async fn revoke_grant(
    State(state): State<AppState>,
    Path((org_id, workspace_id, grant_id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Result<Json<TeamFileGrant>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::PersonOnly).await?;
    let all = state
        .team_file_store
        .list_grants(&org_id, &workspace_id, None, 0)
        .await?;
    let target = all
        .into_iter()
        .find(|g| g.id == grant_id)
        .ok_or(TeamFailure::Hidden)?;
    if !caller.is_maintainer() && target.granted_by_user_id.as_deref() != Some(caller.user_id.as_str()) {
        return Err(TeamFailure::Forbidden(Some("maintainer_required")));
    }
    let audit = caller.audit(&state, &headers);
    let revoked = state
        .team_file_store
        .revoke_grant(
            &org_id,
            &workspace_id,
            &grant_id,
            &caller.user_id,
            (state.now)(),
            Some(audit),
        )
        .await?;
    Ok(Json(revoked))
}

// ── Access Requests ───────────────────────────────────────────────────

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListAccessRequestsParams {
    status: Option<AccessRequestStatus>,
}

async fn list_access_requests(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    Query(params): Query<ListAccessRequestsParams>,
    headers: HeaderMap,
) -> Result<Json<Vec<TeamFileAccessRequest>>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::PersonOnly).await?;
    let filter = AccessRequestFilter {
        requester_user_id: (!caller.is_maintainer()).then_some(caller.user_id),
        workspace_ids: Some(vec![workspace_id]),
        status: params.status,
        oldest_first: false,
    };
    Ok(Json(state.team_file_store.access_requests(&org_id, &filter).await?))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OrgAccessRequestsParams {
    /// The caller's own requests, instead of those waiting for them.
    #[serde(default)]
    mine: bool,
    status: Option<AccessRequestStatus>,
    cursor: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct OrgAccessRequests {
    requests: Vec<TeamFileAccessRequest>,
    total: i64,
    next_cursor: Option<String>,
}

/// Requests across the organization: the caller's own, newest first, or those
/// of the workspaces they maintain, longest waiting first.
async fn list_org_access_requests(
    State(state): State<AppState>,
    Path(org_id): Path<String>,
    Query(params): Query<OrgAccessRequestsParams>,
    headers: HeaderMap,
) -> Result<Json<OrgAccessRequests>> {
    let (user_id, _, org_role) = require_org_person(&state, &headers, &org_id).await?;
    let after = crate::paging::decode(params.cursor.as_deref())
        .map_err(|_| TeamFailure::BadRequest("cursor is not one this server issued".into()))?;
    let mut filter = AccessRequestFilter { status: params.status, ..Default::default() };
    if params.mine {
        filter.requester_user_id = Some(user_id);
    } else {
        filter.oldest_first = true;
        let manages = |role| {
            resolve_workspace_access(org_role, role)
                .is_some_and(|access| access.capability == WorkspaceCapability::Manage)
        };
        // An organization role that maintains every workspace needs no list.
        if !manages(None) {
            let seats = state.store.list_workspace_memberships(&org_id, &user_id).await?;
            filter.workspace_ids = Some(
                seats.into_iter().filter(|seat| manages(Some(seat.role))).map(|seat| seat.workspace_id).collect(),
            );
        }
    }
    let page = state.team_file_store.access_request_page(&org_id, &filter, after.as_ref()).await?;
    Ok(Json(OrgAccessRequests {
        requests: page.requests,
        total: page.total,
        next_cursor: page.next.as_ref().map(crate::paging::encode),
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateAccessRequestBody {
    resource_kind: TeamFileResourceKind,
    resource_id: String,
    #[serde(default = "default_read_perm")]
    requested_permission: TeamFileGrantPermission,
    #[serde(default)]
    reason: String,
}

fn default_read_perm() -> TeamFileGrantPermission {
    TeamFileGrantPermission::Read
}

async fn create_access_request(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(body): Json<CreateAccessRequestBody>,
) -> Result<(StatusCode, Json<TeamFileAccessRequest>)> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::PersonOnly).await?;
    if body.reason.chars().count() > 500 {
        return Err(TeamFailure::BadRequest(
            "reason must be at most 500 characters".into(),
        ));
    }
    let audit = caller.audit(&state, &headers);
    let req = state
        .team_file_store
        .create_access_request(CreateAccessRequest {
            org_id,
            workspace_id,
            resource_kind: body.resource_kind,
            resource_id: body.resource_id,
            requester_user_id: caller.user_id,
            requested_permission: body.requested_permission,
            reason: body.reason.trim().to_owned(),
            now: (state.now)(),
            audit: Some(audit),
        })
        .await?;
    Ok((StatusCode::CREATED, Json(req)))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewAccessRequestBody {
    decision: String,
    permission: Option<TeamFileGrantPermission>,
    expires_at: Option<i64>,
    note: Option<String>,
}

async fn review_access_request(
    State(state): State<AppState>,
    Path((org_id, workspace_id, request_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(body): Json<ReviewAccessRequestBody>,
) -> Result<Json<ReviewedAccessRequest>> {
    let caller = principal(
        &state,
        &headers,
        &org_id,
        &workspace_id,
        WorkspaceCapability::Manage,
        Bearer::PersonOnly,
    )
    .await?;
    let approve = match body.decision.as_str() {
        "approve" => true,
        "deny" => false,
        other => {
            return Err(TeamFailure::BadRequest(format!(
                "decision {other:?} must be approve or deny"
            )));
        }
    };
    let now = (state.now)();
    if approve {
        if let Some(exp) = body.expires_at {
            if exp <= now {
                return Err(TeamFailure::BadRequest(
                    "expiresAt must be in the future".into(),
                ));
            }
        }
    }
    if body.note.as_ref().is_some_and(|n| n.chars().count() > 500) {
        return Err(TeamFailure::BadRequest(
            "note must be at most 500 characters".into(),
        ));
    }
    let audit = audit_context(&state, &headers, &caller);
    let reviewed = state
        .team_file_store
        .review_access_request(ReviewAccessRequest {
            org_id,
            workspace_id,
            request_id,
            approve,
            permission: body.permission,
            expires_at: body.expires_at,
            note: body.note,
            reviewer_user_id: caller.user_id,
            now,
            audit: Some(audit),
        })
        .await?;
    Ok(Json(reviewed))
}

// ── Cross-Folder & Org-Wide Search + Shared-with-me ───────────

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchParams {
    q: String,
    folder_id: Option<String>,
    cursor: Option<String>,
    limit: Option<usize>,
}

fn search_cursor(raw: Option<&str>) -> Result<Option<SearchCursor>> {
    raw.map(|raw| {
        SearchCursor::parse(raw)
            .ok_or_else(|| TeamFailure::BadRequest("cursor is not one this server issued".into()))
    })
    .transpose()
}

async fn search_workspace(
    State(state): State<AppState>,
    Path((org_id, workspace_id)): Path<(String, String)>,
    Query(params): Query<SearchParams>,
    headers: HeaderMap,
) -> Result<Json<TeamFileSearchPage>> {
    let caller = resolve_actor(&state, &headers, &org_id, &workspace_id, Bearer::Either).await?;
    if caller.workspace_capability.is_none() && params.folder_id.is_none() {
        // Non-workspace members may search only inside a granted folder or via org search.
        let grants = state
            .team_file_store
            .list_grants(&org_id, &workspace_id, None, caller.now)
            .await?;
        let has_any = grants.iter().any(|g| g.grantee_user_id == caller.user_id);
        if !has_any {
            return Err(TeamFailure::Hidden);
        }
    }
    let ws_name = state
        .store
        .list_workspaces(&org_id, None)
        .await?
        .into_iter()
        .find(|w| w.id == workspace_id)
        .map(|w| w.name);
    let limit = params.limit.unwrap_or(50).clamp(1, 200);
    let page = state
        .team_file_store
        .search_workspace(SearchWorkspaceQuery {
            org_id,
            workspace_id,
            workspace_name: ws_name,
            query: params.q,
            folder_id: params.folder_id,
            actor: caller.context(),
            cursor: search_cursor(params.cursor.as_deref())?,
            limit,
        })
        .await?;
    Ok(Json(page))
}

async fn search_org(
    State(state): State<AppState>,
    Path(org_id): Path<String>,
    Query(params): Query<SearchParams>,
    headers: HeaderMap,
) -> Result<Json<TeamFileSearchPage>> {
    let (user_id, _, org_role) = require_org_person(&state, &headers, &org_id).await?;
    let workspaces = state.store.list_workspaces(&org_id, None).await?;
    let memberships = state.store.list_workspace_memberships(&org_id, &user_id).await?;
    let roles_by_ws: HashMap<String, cognia_tenant_auth::WorkspaceRole> = memberships
        .into_iter()
        .map(|m| (m.workspace_id, m.role))
        .collect();
    let mut workspace_caps = HashMap::new();
    let mut workspace_names = HashMap::new();
    for ws in workspaces {
        workspace_names.insert(ws.id.clone(), ws.name.clone());
        let ws_role = roles_by_ws.get(&ws.id).copied();
        if let Some(access) = resolve_workspace_access(org_role, ws_role) {
            workspace_caps.insert(ws.id, (ws.name, access.capability));
        }
    }
    let limit = params.limit.unwrap_or(50).clamp(1, 200);
    let page = state
        .team_file_store
        .search_org(SearchOrgQuery {
            org_id,
            query: params.q,
            actor_user_id: user_id,
            workspace_caps,
            workspace_names,
            now: (state.now)(),
            cursor: search_cursor(params.cursor.as_deref())?,
            limit,
        })
        .await?;
    Ok(Json(page))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SharedParams {
    cursor: Option<String>,
    limit: Option<usize>,
}

async fn shared_with_me(
    State(state): State<AppState>,
    Path(org_id): Path<String>,
    Query(params): Query<SharedParams>,
    headers: HeaderMap,
) -> Result<Json<TeamFileSharedPage>> {
    let (user_id, _, _) = require_org_person(&state, &headers, &org_id).await?;
    let limit = params.limit.unwrap_or(100).clamp(1, 200);
    if params.cursor.as_deref().is_some_and(|raw| crate::team_files_acl::parse_shared_cursor(raw).is_none()) {
        return Err(TeamFailure::BadRequest("cursor is not one this server issued".into()));
    }
    let page = state
        .team_file_store
        .shared_with_me(
            &org_id,
            &user_id,
            (state.now)(),
            params.cursor.as_deref(),
            limit,
        )
        .await?;
    Ok(Json(page))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecipientsParams {
    q: Option<String>,
    limit: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RecipientView {
    user_id: String,
    display_name: String,
}

async fn list_recipients(
    State(state): State<AppState>,
    Path(org_id): Path<String>,
    Query(params): Query<RecipientsParams>,
    headers: HeaderMap,
) -> Result<Json<Vec<RecipientView>>> {
    let _ = require_org_person(&state, &headers, &org_id).await?;
    let limit = params.limit.unwrap_or(50).clamp(1, 200);
    let matched = state
        .store
        .find_org_people(&org_id, params.q.as_deref().unwrap_or_default().trim(), limit)
        .await?
        .into_iter()
        .map(|p| RecipientView {
            user_id: p.user_id,
            display_name: p.display_name,
        })
        .collect();
    Ok(Json(matched))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicI64, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    use axum::body::{to_bytes, Body};
    use axum::http::Request;
    use cognia_tenant_auth::grant::{GrantClaims, GrantSigner};
    use cognia_tenant_auth::oidc::TestAuthenticator;
    use cognia_tenant_auth::{OrgId, OrgRole, UserId, WorkspaceRole};
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};
    use tower::ServiceExt;

    use super::*;
    use crate::object_layer::{InMemoryObjectRecords, ObjectLayer, ObjectLimits};
    use crate::object_storage::ObjectStorage;
    use crate::rollout::{self, FeatureKey, FeatureReason};
    use crate::store::{InMemoryStore, Store};
    use crate::team_files::{DAY_MS, TRASH_RETENTION_MS};

    const ORG: &str = "org_acme00000000000000000";
    const WS: &str = "w";
    const OWNER: &str = "usr_aaaaaaaaaaaaaaaaaaaaaaaa";
    const MEMBER: &str = "usr_bbbbbbbbbbbbbbbbbbbbbbbb";
    const VIEWER: &str = "usr_cccccccccccccccccccccccc";
    const OUTSIDER: &str = "usr_dddddddddddddddddddddddd";

    fn sha(bytes: &[u8]) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    struct Fixture {
        store: Arc<InMemoryStore>,
        state: AppState,
        clock: Arc<AtomicI64>,
    }

    impl Fixture {
        fn new() -> Self {
            let store = Arc::new(InMemoryStore::new());
            store.add_workspace(ORG, WS, "Design");
            for (user, role) in [
                (OWNER, Some(WorkspaceRole::Maintainer)),
                (MEMBER, Some(WorkspaceRole::Member)),
                (VIEWER, Some(WorkspaceRole::Viewer)),
                (OUTSIDER, None),
            ] {
                store.add_user(user, user);
                store.add_org_member(ORG, user, OrgRole::Member);
                if let Some(role) = role {
                    store.add_workspace_member(ORG, WS, user, role);
                }
            }
            let clock = Arc::new(AtomicI64::new(1_000_000));
            let mut state = AppState::new(
                store.clone(),
                GrantSigner::new(&[7; 32]).unwrap(),
                Arc::new(TestAuthenticator),
            );
            let tick = clock.clone();
            state.now = Arc::new(move || tick.load(Ordering::SeqCst));
            Self {
                store,
                state,
                clock,
            }
        }

        /// Parts of `part_size` bytes, so a small file spans several.
        fn with_part_size(mut self, part_size: i64) -> Self {
            self.state.objects = Arc::new(ObjectLayer::new(
                Arc::new(ObjectStorage::in_memory()),
                Arc::new(InMemoryObjectRecords::from_store(&self.store)),
                ObjectLimits {
                    part_size,
                    ..ObjectLimits::default()
                },
            ));
            self
        }

        fn advance(&self, ms: i64) {
            self.clock.fetch_add(ms, Ordering::SeqCst);
        }

        fn grant(&self, user: &str) -> String {
            let claims = GrantClaims::issue(
                UserId::parse(user).unwrap(),
                OrgId::parse(ORG).unwrap(),
                None,
                Duration::from_secs(300),
            )
            .unwrap();
            format!("Bearer {}", self.state.signer.sign(&claims).unwrap())
        }

        async fn send(
            &self,
            method: &str,
            suffix: &str,
            auth: &str,
            body: Body,
            headers: &[(&str, &str)],
        ) -> Response {
            let mut request = Request::builder()
                .method(method)
                .uri(format!("/v1/orgs/{ORG}/workspaces/{WS}/team-files{suffix}"))
                .header("authorization", auth);
            for (name, value) in headers {
                request = request.header(*name, *value);
            }
            crate::router(self.state.clone())
                .oneshot(request.body(body).unwrap())
                .await
                .unwrap()
        }

        async fn call(
            &self,
            method: &str,
            suffix: &str,
            auth: &str,
            body: Value,
        ) -> (StatusCode, Value) {
            let response = if body.is_null() {
                self.send(method, suffix, auth, Body::empty(), &[]).await
            } else {
                self.send(
                    method,
                    suffix,
                    auth,
                    Body::from(body.to_string()),
                    &[("content-type", "application/json")],
                )
                .await
            };
            let status = response.status();
            let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
            (
                status,
                serde_json::from_slice(&bytes).unwrap_or(Value::Null),
            )
        }

        async fn download(
            &self,
            suffix: &str,
            auth: &str,
            range: Option<&str>,
        ) -> (StatusCode, HeaderMap, Vec<u8>) {
            let headers: Vec<(&str, &str)> =
                range.map(|range| ("range", range)).into_iter().collect();
            let response = self
                .send("GET", suffix, auth, Body::empty(), &headers)
                .await;
            let status = response.status();
            let headers = response.headers().clone();
            (
                status,
                headers,
                to_bytes(response.into_body(), usize::MAX)
                    .await
                    .unwrap()
                    .to_vec(),
            )
        }

        async fn reserve(
            &self,
            auth: &str,
            path: &str,
            bytes: &[u8],
            base: Value,
            key: &str,
        ) -> (StatusCode, Value) {
            let mut body = json!({
                "path": path,
                "byteLength": bytes.len(),
                "sha256": sha(bytes),
                "mediaType": "text/plain",
                "idempotencyKey": key,
            });
            if let (Some(body), Some(base)) = (body.as_object_mut(), base.as_object()) {
                body.extend(base.clone());
            }
            self.call("POST", "/uploads", auth, body).await
        }

        async fn put_part(
            &self,
            auth: &str,
            upload_id: &str,
            number: usize,
            chunk: &[u8],
        ) -> (StatusCode, Value) {
            let digest = sha(chunk);
            let response = self
                .send(
                    "PUT",
                    &format!("/uploads/{upload_id}/parts/{number}"),
                    auth,
                    Body::from(chunk.to_vec()),
                    &[("x-cognia-sha256", digest.as_str())],
                )
                .await;
            let status = response.status();
            let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
            (
                status,
                serde_json::from_slice(&bytes).unwrap_or(Value::Null),
            )
        }

        async fn send_parts(&self, auth: &str, reserved: &Value, bytes: &[u8]) {
            let id = reserved["upload"]["id"].as_str().unwrap();
            let part = reserved["upload"]["partSize"].as_u64().unwrap() as usize;
            for (index, chunk) in bytes.chunks(part).enumerate() {
                let (status, body) = self.put_part(auth, id, index + 1, chunk).await;
                assert_eq!(status, StatusCode::OK, "{body}");
            }
        }

        /// Reserve, send every part, complete.
        async fn upload(
            &self,
            auth: &str,
            path: &str,
            bytes: &[u8],
            base: Value,
            key: &str,
        ) -> (StatusCode, Value) {
            let (status, reserved) = self.reserve(auth, path, bytes, base, key).await;
            if status != StatusCode::CREATED {
                return (status, reserved);
            }
            self.send_parts(auth, &reserved, bytes).await;
            let id = reserved["upload"]["id"].as_str().unwrap();
            self.call("POST", &format!("/uploads/{id}/complete"), auth, json!({}))
                .await
        }

        async fn put(&self, path: &str, bytes: &[u8]) -> Value {
            let (status, body) = self
                .upload(
                    &self.grant(MEMBER),
                    path,
                    bytes,
                    json!({"force": true}),
                    &format!("put:{path}:{}", sha(bytes)),
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            body
        }

        async fn token(&self, user: &str, scope: &str) -> (String, String) {
            let (status, body) = self
                .call(
                    "POST",
                    "/tokens",
                    &self.grant(user),
                    json!({"name": "ci", "scope": scope}),
                )
                .await;
            assert_eq!(status, StatusCode::CREATED, "{body}");
            (
                format!("Bearer {}", body["secret"].as_str().unwrap()),
                body["token"]["id"].as_str().unwrap().to_owned(),
            )
        }

        async fn policy(&self, key: FeatureKey, phase: rollout::Phase, kill: bool) {
            let base = self
                .store
                .feature_policies()
                .await
                .unwrap()
                .iter()
                .find(|policy| policy.feature_key == key)
                .map_or(0, |policy| policy.revision);
            let mut policy = rollout::tests::policy();
            policy.feature_key = key;
            policy.phase = phase;
            policy.kill = kill;
            let operation = format!("{}-{base}", key.as_str());
            self.store
                .apply_feature_policy(policy, base, &operation, "test", "operator")
                .await
                .unwrap();
        }
    }

    fn paths(list: &Value) -> Vec<String> {
        list["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| {
                format!(
                    "{}:{}",
                    item["kind"].as_str().unwrap(),
                    item["path"].as_str().unwrap()
                )
            })
            .collect()
    }

    #[tokio::test]
    async fn an_upload_lands_as_a_version_and_reads_back_whole_and_by_range() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        let (status, committed) = f
            .upload(
                &member,
                "/Reports/Q1 summary.txt",
                b"hello team",
                json!({"mustNotExist": true}),
                "k1",
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{committed}");
        let entry = &committed["entry"];
        assert_eq!(entry["path"], "Reports/Q1 summary.txt");
        assert_eq!(entry["name"], "Q1 summary.txt");
        assert_eq!(entry["revision"], 1);
        assert_eq!(entry["createdByUserId"], MEMBER);
        assert_eq!(committed["version"]["byteLength"], 10);
        assert_eq!(committed["version"]["sha256"], sha(b"hello team"));
        assert_eq!(committed["version"]["uploadMethod"], "person");
        assert!(
            committed["version"].get("objectId").is_none(),
            "object ids stay internal"
        );
        let entry_id = entry["id"].as_str().unwrap();

        let (status, headers, bytes) = f
            .download(
                &format!("/entries/{entry_id}/content"),
                &f.grant(VIEWER),
                None,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(bytes, b"hello team");
        assert_eq!(headers["x-cognia-sha256"], sha(b"hello team").as_str());
        assert_eq!(headers["x-cognia-byte-length"], "10");
        assert_eq!(headers[header::ACCEPT_RANGES], "bytes");
        assert_eq!(headers[header::CONTENT_TYPE], "text/plain");
        assert_eq!(
            headers[header::CONTENT_DISPOSITION],
            "attachment; filename*=UTF-8''Q1%20summary.txt"
        );
        assert_eq!(headers[header::CACHE_CONTROL], "private, no-store");

        let (status, headers, bytes) = f
            .download(
                &format!("/entries/{entry_id}/content"),
                &f.grant(VIEWER),
                Some("bytes=6-"),
            )
            .await;
        assert_eq!(status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(bytes, b"team");
        assert_eq!(headers[header::CONTENT_RANGE], "bytes 6-9/10");
        let (status, _, _) = f
            .download(
                &format!("/entries/{entry_id}/content"),
                &member,
                Some("bytes=10-"),
            )
            .await;
        assert_eq!(status, StatusCode::RANGE_NOT_SATISFIABLE);

        // By path, case-insensitively, and by lookup.
        let (status, _, bytes) = f
            .download("/content?path=reports/q1%20SUMMARY.txt", &member, None)
            .await;
        assert_eq!(
            (status, bytes.as_slice()),
            (StatusCode::OK, b"hello team".as_slice())
        );
        let (status, found) = f
            .call(
                "GET",
                "/lookup?path=REPORTS/Q1%20summary.txt",
                &member,
                Value::Null,
            )
            .await;
        assert_eq!(
            (status, found["id"].as_str()),
            (StatusCode::OK, Some(entry_id))
        );
        let (status, _) = f
            .call("GET", "/lookup?path=nope.txt", &member, Value::Null)
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);

        // An empty file has no parts.
        let (status, empty) = f
            .upload(
                &member,
                "empty.txt",
                b"",
                json!({"mustNotExist": true}),
                "k-empty",
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{empty}");
        let (status, _, bytes) = f.download("/content?path=empty.txt", &member, None).await;
        assert_eq!((status, bytes.len()), (StatusCode::OK, 0));
    }

    #[tokio::test]
    async fn every_write_states_its_base_and_a_stale_one_conflicts() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        let first = f.put("plan.md", b"v1").await;
        let v1 = first["version"]["id"].as_str().unwrap().to_owned();
        let entry_id = first["entry"]["id"].as_str().unwrap().to_owned();

        // No base at all is refused before anything is reserved.
        let (status, _) = f
            .reserve(&member, "plan.md", b"x", json!({}), "nobase")
            .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        let (status, body) = f
            .reserve(
                &member,
                "plan.md",
                b"x",
                json!({"mustNotExist": true}),
                "exists",
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::CONFLICT, Some("exists"))
        );
        assert_eq!(body["current"]["currentVersion"]["id"], v1.as_str());
        let (status, body) = f
            .reserve(
                &member,
                "other.md",
                b"x",
                json!({"baseVersionId": v1}),
                "missing",
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::CONFLICT, Some("missing"))
        );

        let (status, second) = f
            .upload(
                &member,
                "plan.md",
                b"v2",
                json!({"baseVersionId": v1}),
                "v2",
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{second}");
        assert_eq!(second["entry"]["id"], entry_id.as_str());
        assert_eq!(second["entry"]["revision"], 2);
        let v2 = second["version"]["id"].as_str().unwrap().to_owned();

        // A writer still on v1 reserves fine (the early check sees v2 only
        // at commit time when the race happens after it), but commit refuses.
        let (status, stale) = f
            .reserve(
                &member,
                "plan.md",
                b"v3-stale",
                json!({"baseVersionId": v2}),
                "stale",
            )
            .await;
        assert_eq!(status, StatusCode::CREATED);
        let racing = f.put("plan.md", b"v3-other").await;
        f.send_parts(&member, &stale, b"v3-stale").await;
        let stale_id = stale["upload"]["id"].as_str().unwrap();
        let (status, conflict) = f
            .call(
                "POST",
                &format!("/uploads/{stale_id}/complete"),
                &member,
                json!({}),
            )
            .await;
        assert_eq!(
            (status, conflict["reason"].as_str()),
            (StatusCode::CONFLICT, Some("version_mismatch"))
        );
        assert_eq!(
            conflict["current"]["currentVersion"]["id"],
            racing["version"]["id"]
        );
        // Resolved without sending the bytes again: as a new path, or forced.
        let (status, copy) = f
            .call(
                "POST",
                &format!("/uploads/{stale_id}/complete"),
                &member,
                json!({"path": "plan (mine).md", "mustNotExist": true}),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{copy}");
        assert_eq!(copy["entry"]["path"], "plan (mine).md");
        let (_, headers, bytes) = f
            .download("/content?path=plan%20(mine).md", &member, None)
            .await;
        assert_eq!(bytes, b"v3-stale");
        assert_eq!(
            headers["x-cognia-version-id"],
            copy["version"]["id"].as_str().unwrap()
        );

        let (status, versions) = f
            .call(
                "GET",
                &format!("/entries/{entry_id}/versions"),
                &member,
                Value::Null,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        let listed: Vec<&str> = versions["versions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["id"].as_str().unwrap())
            .collect();
        assert_eq!(
            listed,
            vec![
                racing["version"]["id"].as_str().unwrap(),
                v2.as_str(),
                v1.as_str()
            ]
        );
        assert_eq!(versions["versions"][0]["current"], true);
        assert_eq!(versions["versions"][1]["current"], false);
        // An old version still downloads by id.
        let (status, _, bytes) = f
            .download(
                &format!("/entries/{entry_id}/content?version={v1}"),
                &member,
                None,
            )
            .await;
        assert_eq!(
            (status, bytes.as_slice()),
            (StatusCode::OK, b"v1".as_slice())
        );
        let (status, _, _) = f
            .download(
                &format!("/entries/{entry_id}/content?version=tfv_nope"),
                &member,
                None,
            )
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn retries_are_idempotent() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        let (_, first) = f
            .reserve(
                &member,
                "a.txt",
                b"abc",
                json!({"mustNotExist": true}),
                "same",
            )
            .await;
        let (status, again) = f
            .reserve(
                &member,
                "a.txt",
                b"abc",
                json!({"mustNotExist": true}),
                "same",
            )
            .await;
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(again["upload"]["id"], first["upload"]["id"]);
        assert_eq!(again["upload"]["idempotencyKey"], "same");
        let (status, other) = f
            .reserve(
                &member,
                "b.txt",
                b"abc",
                json!({"mustNotExist": true}),
                "same",
            )
            .await;
        assert_eq!(
            (status, other["reason"].as_str()),
            (StatusCode::CONFLICT, Some("upload_mismatch"))
        );
        f.send_parts(&member, &first, b"abc").await;
        let id = first["upload"]["id"].as_str().unwrap();
        let (status, done) = f
            .call(
                "POST",
                &format!("/uploads/{id}/complete"),
                &member,
                Value::Null,
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{done}");
        let (status, retried) = f
            .call(
                "POST",
                &format!("/uploads/{id}/complete"),
                &member,
                json!({}),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{retried}");
        assert_eq!(retried["version"]["id"], done["version"]["id"]);
        let (_, status_view) = f
            .call("GET", &format!("/uploads/{id}"), &member, Value::Null)
            .await;
        assert_eq!(status_view["committedVersionId"], done["version"]["id"]);
        let (_, versions) = f
            .call(
                "GET",
                &format!(
                    "/entries/{}/versions",
                    done["entry"]["id"].as_str().unwrap()
                ),
                &member,
                Value::Null,
            )
            .await;
        assert_eq!(versions["versions"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_multi_part_upload_resumes_by_part_and_verifies_each() {
        let f = Fixture::new().with_part_size(4);
        let member = f.grant(MEMBER);
        let bytes = b"0123456789";
        let (status, reserved) = f
            .reserve(
                &member,
                "big.bin",
                bytes,
                json!({"mustNotExist": true}),
                "big",
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{reserved}");
        assert_eq!(reserved["partCount"], 3);
        let id = reserved["upload"]["id"].as_str().unwrap();
        assert_eq!(f.put_part(&member, id, 1, b"0123").await.0, StatusCode::OK);
        // A part whose bytes are not its digest, or not its length, is refused.
        let response = f
            .send(
                "PUT",
                &format!("/uploads/{id}/parts/2"),
                &member,
                Body::from("4567"),
                &[("x-cognia-sha256", &sha(b"nope"))],
            )
            .await;
        assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            f.put_part(&member, id, 2, b"45").await.0,
            StatusCode::UNPROCESSABLE_ENTITY
        );
        let response = f
            .send(
                "PUT",
                &format!("/uploads/{id}/parts/2"),
                &member,
                Body::from("4567"),
                &[],
            )
            .await;
        assert_eq!(
            response.status(),
            StatusCode::UNPROCESSABLE_ENTITY,
            "the digest header is required"
        );
        // Completing early names what is missing and keeps the upload open.
        let (status, _) = f
            .call(
                "POST",
                &format!("/uploads/{id}/complete"),
                &member,
                json!({}),
            )
            .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        // After a dropped connection the client asks what the server holds.
        let (_, view) = f
            .call("GET", &format!("/uploads/{id}"), &member, Value::Null)
            .await;
        let held: Vec<i64> = view["parts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|part| part["partNumber"].as_i64().unwrap())
            .collect();
        assert_eq!(held, vec![1]);
        assert_eq!(f.put_part(&member, id, 2, b"4567").await.0, StatusCode::OK);
        assert_eq!(f.put_part(&member, id, 3, b"89").await.0, StatusCode::OK);
        let (status, done) = f
            .call(
                "POST",
                &format!("/uploads/{id}/complete"),
                &member,
                json!({}),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{done}");
        let (_, _, read) = f.download("/content?path=big.bin", &member, None).await;
        assert_eq!(read, bytes);
        // Someone else's upload is not theirs to see or finish.
        let (status, _) = f
            .call(
                "GET",
                &format!("/uploads/{id}"),
                &f.grant(OWNER),
                Value::Null,
            )
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        // Abort drops an unfinished one.
        let (_, aborted) = f
            .reserve(
                &member,
                "gone.bin",
                b"zz",
                json!({"mustNotExist": true}),
                "gone",
            )
            .await;
        let gone = aborted["upload"]["id"].as_str().unwrap();
        let (status, _) = f
            .call("DELETE", &format!("/uploads/{gone}"), &member, Value::Null)
            .await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        assert_eq!(
            f.put_part(&member, gone, 1, b"zz").await.0,
            StatusCode::CONFLICT
        );
    }

    #[tokio::test]
    async fn paths_are_unique_without_case_and_folders_keep_their_spelling() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        f.put("Docs/Specs/A.txt", b"a").await;
        let (status, body) = f
            .upload(
                &member,
                "docs/specs/a.TXT",
                b"x",
                json!({"mustNotExist": true}),
                "case",
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::CONFLICT, Some("exists"))
        );
        assert_eq!(body["current"]["path"], "Docs/Specs/A.txt");
        // A sibling under a differently spelled folder takes the folder's spelling.
        let (status, sibling) = f
            .upload(
                &member,
                "DOCS/specs/b.txt",
                b"b",
                json!({"mustNotExist": true}),
                "sib",
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{sibling}");
        assert_eq!(sibling["entry"]["path"], "Docs/Specs/b.txt");
        // A new version keeps the entry's own spelling.
        let (status, version) = f
            .upload(
                &member,
                "docs/specs/a.txt",
                b"a2",
                json!({"force": true}),
                "v2",
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{version}");
        assert_eq!(version["entry"]["path"], "Docs/Specs/A.txt");
        // A file cannot sit where a folder is, nor under a file.
        let (status, body) = f
            .upload(
                &member,
                "docs",
                b"x",
                json!({"mustNotExist": true}),
                "file-at-folder",
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::CONFLICT, Some("folder_clash"))
        );
        let (status, body) = f
            .upload(
                &member,
                "Docs/Specs/A.txt/inner",
                b"x",
                json!({"force": true}),
                "under-file",
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::CONFLICT, Some("folder_clash"))
        );
        // Unsafe paths never reach the store.
        for bad in ["../escape", "a//b", "a/./b", "a\\b", "tab\there"] {
            let (status, _) = f
                .reserve(&member, bad, b"x", json!({"force": true}), bad)
                .await;
            assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{bad:?}");
        }
        // NFC: a decomposed name finds the composed one.
        f.put("caf\u{e9}.txt", b"c").await;
        let (status, body) = f
            .upload(
                &member,
                "cafe\u{301}.txt",
                b"x",
                json!({"mustNotExist": true}),
                "nfc",
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::CONFLICT, Some("exists"))
        );
    }

    #[tokio::test]
    async fn listing_derives_folders_pages_and_filters_by_view() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        let owner = f.grant(OWNER);
        f.put("readme.md", b"r").await;
        f.put("docs/a.md", b"a").await;
        f.put("docs/deep/b.md", b"b").await;
        f.put("Images/c.png", b"c").await;
        let (status, root) = f.call("GET", "", &member, Value::Null).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            paths(&root),
            vec!["folder:docs", "folder:Images", "file:readme.md"]
        );
        let (_, docs) = f.call("GET", "?prefix=DOCS/", &member, Value::Null).await;
        assert_eq!(paths(&docs), vec!["file:docs/a.md", "folder:docs/deep"]);
        let (_, all) = f.call("GET", "?recursive=true", &member, Value::Null).await;
        assert_eq!(
            paths(&all),
            vec![
                "file:docs/a.md",
                "file:docs/deep/b.md",
                "file:Images/c.png",
                "file:readme.md"
            ]
        );
        // Pages by cursor, in the same order.
        let (_, first) = f
            .call("GET", "?recursive=true&limit=3", &member, Value::Null)
            .await;
        assert_eq!(paths(&first).len(), 3);
        let cursor = first["nextCursor"].as_str().unwrap().to_owned();
        let (_, rest) = f
            .call(
                "GET",
                &format!("?recursive=true&limit=3&cursor={cursor}"),
                &member,
                Value::Null,
            )
            .await;
        assert_eq!(paths(&rest), vec!["file:readme.md"]);
        assert!(rest.get("nextCursor").is_none());
        let (_, page) = f.call("GET", "?limit=2", &member, Value::Null).await;
        let cursor = page["nextCursor"].as_str().unwrap().to_owned();
        let (_, more) = f
            .call(
                "GET",
                &format!("?limit=2&cursor={cursor}"),
                &member,
                Value::Null,
            )
            .await;
        assert_eq!(paths(&more), vec!["file:readme.md"]);

        // Views: an agent's upload, the owner's, the member's.
        let (status, _) = f
            .upload(
                &owner,
                "docs/agent.md",
                b"g",
                json!({"mustNotExist": true, "source": {"method": "agent", "runId": "run_1"}}),
                "agent",
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        f.upload(
            &owner,
            "owner.md",
            b"o",
            json!({"mustNotExist": true}),
            "own",
        )
        .await;
        let (_, mine) = f
            .call("GET", "?recursive=true&view=mine", &owner, Value::Null)
            .await;
        assert_eq!(paths(&mine), vec!["file:owner.md"]);
        let (_, others) = f
            .call("GET", "?recursive=true&view=others", &owner, Value::Null)
            .await;
        assert_eq!(paths(&others).len(), 4);
        let (_, agent) = f
            .call("GET", "?recursive=true&view=agent", &member, Value::Null)
            .await;
        assert_eq!(paths(&agent), vec!["file:docs/agent.md"]);
        assert_eq!(agent["items"][0]["currentVersion"]["sourceRunId"], "run_1");
        // A folder shows in a view only when something in it matches.
        let (_, agent_root) = f.call("GET", "?view=agent", &member, Value::Null).await;
        assert_eq!(paths(&agent_root), vec!["folder:docs"]);
        let (status, _) = f.call("GET", "?view=bogus", &member, Value::Null).await;
        assert!(status.is_client_error());
    }

    #[tokio::test]
    async fn a_folder_moves_all_or_nothing() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        f.put("Docs/a.md", b"a").await;
        f.put("Docs/sub/b.md", b"b").await;
        f.put("Archive/a.md", b"old").await;
        // One collision refuses the whole move.
        let (status, body) = f
            .call(
                "POST",
                "/folders/move",
                &member,
                json!({"from": "docs", "to": "archive"}),
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::CONFLICT, Some("path_occupied"))
        );
        assert_eq!(body["current"]["path"], "Archive/a.md");
        let (_, still) = f.call("GET", "?recursive=true", &member, Value::Null).await;
        assert_eq!(
            paths(&still),
            vec!["file:Archive/a.md", "file:Docs/a.md", "file:Docs/sub/b.md"]
        );
        let (status, body) = f
            .call(
                "POST",
                "/folders/move",
                &member,
                json!({"from": "Docs", "to": "Docs/sub/x"}),
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::CONFLICT, Some("into_itself"))
        );
        let (status, _) = f
            .call(
                "POST",
                "/folders/move",
                &member,
                json!({"from": "nothing", "to": "x"}),
            )
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        // Into a file is a clash.
        let (status, body) = f
            .call(
                "POST",
                "/folders/move",
                &member,
                json!({"from": "Docs", "to": "Archive/a.md/in"}),
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::CONFLICT, Some("folder_clash"))
        );
        // Merging into an existing folder takes its spelling.
        let (status, moved) = f
            .call(
                "POST",
                "/folders/move",
                &member,
                json!({"from": "docs/sub", "to": "ARCHIVE/sub"}),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{moved}");
        assert_eq!(moved, json!({"path": "Archive/sub", "moved": 1}));
        // A case-only rename of a folder.
        let (status, moved) = f
            .call(
                "POST",
                "/folders/move",
                &member,
                json!({"from": "Docs", "to": "docs"}),
            )
            .await;
        assert_eq!((status, moved["moved"].as_u64()), (StatusCode::OK, Some(1)));
        let (_, after) = f.call("GET", "?recursive=true", &member, Value::Null).await;
        assert_eq!(
            paths(&after),
            vec![
                "file:Archive/a.md",
                "file:Archive/sub/b.md",
                "file:docs/a.md"
            ]
        );
        assert_eq!(after["items"][1]["revision"], 2);
        // Moving one file needs its revision.
        let entry = &after["items"][2];
        let id = entry["id"].as_str().unwrap();
        let (status, body) = f
            .call(
                "POST",
                &format!("/entries/{id}/move"),
                &member,
                json!({"path": "Archive/a.md", "baseRevision": 2}),
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::CONFLICT, Some("path_occupied"))
        );
        let (status, body) = f
            .call(
                "POST",
                &format!("/entries/{id}/move"),
                &member,
                json!({"path": "renamed.md", "baseRevision": 1}),
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::CONFLICT, Some("revision_mismatch"))
        );
        let (status, body) = f
            .call(
                "POST",
                &format!("/entries/{id}/move"),
                &member,
                json!({"path": "renamed.md", "baseRevision": 2}),
            )
            .await;
        assert_eq!(
            (status, body["path"].as_str(), body["revision"].as_i64()),
            (StatusCode::OK, Some("renamed.md"), Some(3))
        );
        let (status, _) = f
            .call(
                "POST",
                &format!("/entries/{id}/move"),
                &member,
                json!({"path": "x.md"}),
            )
            .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[tokio::test]
    async fn trash_frees_the_path_and_restore_names_the_occupant() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        let first = f.put("notes.txt", b"one").await;
        let id = first["entry"]["id"].as_str().unwrap().to_owned();
        let (status, trashed) = f
            .call(
                "POST",
                &format!("/entries/{id}/trash"),
                &member,
                json!({"baseRevision": 1}),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{trashed}");
        assert_eq!(trashed["trashedByUserId"], MEMBER);
        let (_, listed) = f.call("GET", "", &member, Value::Null).await;
        assert!(paths(&listed).is_empty());
        let (_, trash) = f.call("GET", "/trash", &member, Value::Null).await;
        assert_eq!(trash["items"][0]["id"], id.as_str());
        // The path is free again.
        let second = f.put("notes.txt", b"two").await;
        let (status, body) = f
            .call(
                "POST",
                &format!("/entries/{id}/restore"),
                &member,
                Value::Null,
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::CONFLICT, Some("path_occupied"))
        );
        assert_eq!(body["current"]["id"], second["entry"]["id"]);
        let (status, restored) = f
            .call(
                "POST",
                &format!("/entries/{id}/restore"),
                &member,
                json!({"path": "notes (old).txt"}),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{restored}");
        assert_eq!(
            (restored["path"].as_str(), restored["trashedAt"].is_null()),
            (Some("notes (old).txt"), true)
        );
        let (_, _, bytes) = f
            .download("/content?path=notes%20(old).txt", &member, None)
            .await;
        assert_eq!(bytes, b"one");
        // A trashed entry must be restored before it changes.
        f.call(
            "POST",
            &format!("/entries/{id}/trash"),
            &member,
            json!({"force": true}),
        )
        .await;
        let (status, body) = f
            .call(
                "POST",
                &format!("/entries/{id}/move"),
                &member,
                json!({"path": "x", "force": true}),
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::CONFLICT, Some("trashed"))
        );
        // A folder trashes as a whole.
        f.put("old/a", b"a").await;
        f.put("old/b/c", b"c").await;
        let (status, body) = f
            .call("POST", "/folders/trash", &member, json!({"path": "OLD"}))
            .await;
        assert_eq!(
            (status, body["trashed"].as_u64()),
            (StatusCode::OK, Some(2))
        );
        let mut url = "/trash?limit=2".to_string();
        let mut files = std::collections::HashSet::new();
        let mut folders = std::collections::HashSet::new();
        loop {
            let (_, trash) = f.call("GET", &url, &member, Value::Null).await;
            let entries = trash["items"].as_array().unwrap();
            let dirs = trash["folders"]
                .as_array()
                .map_or(&[][..], |rows| rows.as_slice());
            assert!(entries.len() + dirs.len() <= 2);
            for entry in entries {
                assert!(files.insert(entry["path"].as_str().unwrap().to_owned()));
            }
            for dir in dirs {
                assert!(folders.insert(dir["path"].as_str().unwrap().to_owned()));
            }
            let Some(cursor) = trash["nextCursor"].as_str() else {
                break;
            };
            url = format!("/trash?limit=2&cursor={cursor}");
        }
        assert_eq!(files.len(), 3);
        assert_eq!(folders.len(), 2);
    }

    #[tokio::test]
    async fn the_trash_says_what_a_folder_takes_along_and_undo_names_its_deletion() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        let id = f.put("Plans/Notes/a.txt", b"a").await["entry"]["id"].as_str().unwrap().to_owned();
        f.put("Plans/b.txt", b"b").await;
        let (_, page) = f.call("GET", "?prefix=plans&limit=1", &member, Value::Null).await;
        let plans = page["folder"]["id"].as_str().unwrap().to_owned();
        assert_eq!((&page["folder"]["path"], &page["folder"]["access"]), (&json!("Plans"), &json!("write")));
        let (_, page) = f.call("GET", "", &member, Value::Null).await;
        assert!(page.get("folder").is_none(), "{page}");
        let (status, trashed) = f.call("POST", "/folders/trash", &member, json!({"path": "Plans"})).await;
        assert_eq!((status, &trashed["folderId"]), (StatusCode::OK, &json!(plans)));
        let (_, trash) = f.call("GET", "/trash", &member, Value::Null).await;
        let folder = trash["folders"].as_array().unwrap().iter().find(|folder| folder["id"] == plans.as_str()).unwrap();
        assert_eq!((&folder["entryCount"], &folder["folderCount"]), (&json!(2), &json!(1)));
        let (status, body) = f.call("POST", &format!("/folders/{plans}/restore"), &member, Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");

        let (trash, restore) = (format!("/entries/{id}/trash"), format!("/entries/{id}/restore"));
        let (_, first) = f.call("POST", &trash, &member, json!({"force": true})).await;
        let undo = json!({"baseRevision": first["revision"]});
        assert_eq!(f.call("POST", &restore, &member, undo.clone()).await.0, StatusCode::OK);
        let (_, second) = f.call("POST", &trash, &member, json!({"force": true})).await;
        let (status, refused) = f.call("POST", &restore, &member, undo).await;
        assert_eq!((status, &refused["reason"]), (StatusCode::CONFLICT, &json!("revision_mismatch")));
        assert_eq!((&refused["error"], &refused["current"]["revision"]), (&json!("conflict"), &second["revision"]));
    }

    #[tokio::test]
    async fn roles_bound_every_route() {
        let f = Fixture::new();
        let entry = f.put("a.txt", b"a").await;
        let id = entry["entry"]["id"].as_str().unwrap().to_owned();
        let viewer = f.grant(VIEWER);
        // A Viewer reads.
        assert_eq!(
            f.call("GET", "", &viewer, Value::Null).await.0,
            StatusCode::OK
        );
        assert_eq!(
            f.call(
                "GET",
                &format!("/entries/{id}/versions"),
                &viewer,
                Value::Null
            )
            .await
            .0,
            StatusCode::OK
        );
        assert_eq!(
            f.call("GET", "/settings", &viewer, Value::Null).await.0,
            StatusCode::OK
        );
        // … and nothing else.
        let (status, _) = f
            .reserve(&viewer, "b.txt", b"b", json!({"mustNotExist": true}), "v")
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        for (method, suffix, body) in [
            (
                "POST",
                format!("/entries/{id}/trash"),
                json!({"force": true}),
            ),
            (
                "POST",
                format!("/entries/{id}/move"),
                json!({"path": "b", "force": true}),
            ),
            ("POST", "/folders/trash".to_owned(), json!({"path": "x"})),
            ("DELETE", format!("/entries/{id}"), Value::Null),
            ("GET", "/trash/summary".to_owned(), Value::Null),
            ("DELETE", "/trash?trashedBefore=1".to_owned(), Value::Null),
            (
                "PUT",
                "/settings".to_owned(),
                json!({"quotaBytes": null, "retentionMode": "all", "baseRevision": 0}),
            ),
        ] {
            assert_eq!(
                f.call(method, &suffix, &viewer, body).await.0,
                StatusCode::FORBIDDEN,
                "{method} {suffix}"
            );
        }
        // Someone outside the workspace learns nothing about it.
        let outsider = f.grant(OUTSIDER);
        assert_eq!(
            f.call("GET", "", &outsider, Value::Null).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            f.call("GET", &format!("/entries/{id}"), &outsider, Value::Null)
                .await
                .0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            f.download(&format!("/entries/{id}/content"), &outsider, None)
                .await
                .0,
            StatusCode::NOT_FOUND
        );
        // No credentials, or a forged one.
        assert_eq!(
            f.call("GET", "", "Bearer nonsense", Value::Null).await.0,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            f.call("GET", "", "Bearer cgtf_forged", Value::Null).await.0,
            StatusCode::UNAUTHORIZED
        );
        // A Member cannot purge or empty the trash; a Maintainer can purge a trashed entry.
        let member = f.grant(MEMBER);
        for (method, suffix) in [("GET", "/trash/summary"), ("DELETE", "/trash?trashedBefore=1")] {
            assert_eq!(f.call(method, suffix, &member, Value::Null).await.0, StatusCode::FORBIDDEN, "{method} {suffix}");
        }
        assert_eq!(
            f.call("DELETE", &format!("/entries/{id}"), &member, Value::Null)
                .await
                .0,
            StatusCode::FORBIDDEN
        );
        // Live entries cannot be purged directly.
        let (status, live_err) = f
            .call(
                "DELETE",
                &format!("/entries/{id}"),
                &f.grant(OWNER),
                Value::Null,
            )
            .await;
        assert_eq!(
            (status, live_err["reason"].as_str()),
            (StatusCode::CONFLICT, Some("not_trashed"))
        );
        assert_eq!(
            f.call(
                "POST",
                &format!("/entries/{id}/trash"),
                &member,
                json!({"force": true}),
            )
            .await
            .0,
            StatusCode::OK
        );
        assert_eq!(
            f.call(
                "DELETE",
                &format!("/entries/{id}"),
                &f.grant(OWNER),
                Value::Null
            )
            .await
            .0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(
            f.call("GET", &format!("/entries/{id}"), &member, Value::Null)
                .await
                .0,
            StatusCode::NOT_FOUND
        );
        let audit = f.store.list_authorization_audit(ORG, 50).await.unwrap();
        assert!(audit.iter().any(
            |event| event.action == "workspace.teamFiles.purge" && event.actor_user_id == OWNER
        ));
        // An org admin reaches every workspace as a Maintainer.
        f.store.add_user("usr_eeeeeeeeeeeeeeeeeeeeeeee", "admin");
        f.store
            .add_org_member(ORG, "usr_eeeeeeeeeeeeeeeeeeeeeeee", OrgRole::Admin);
        assert_eq!(
            f.call(
                "DELETE",
                "/trash?trashedBefore=1",
                &f.grant("usr_eeeeeeeeeeeeeeeeeeeeeeee"),
                Value::Null
            )
            .await
            .0,
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn purge_and_empty_trash_respect_pins() {
        let f = Fixture::new();
        let owner = f.grant(OWNER);
        let member = f.grant(MEMBER);
        let kept = f.put("input.csv", b"rows").await;
        let version = kept["version"]["id"].as_str().unwrap().to_owned();
        let entry = kept["entry"]["id"].as_str().unwrap().to_owned();
        let (status, pin) = f
            .call(
                "POST",
                &format!("/versions/{version}/pins"),
                &member,
                json!({"holderKind": "run", "holderId": "run_1"}),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{pin}");
        assert_eq!(pin["createdByUserId"], MEMBER);
        // Pinning twice is one pin.
        assert_eq!(
            f.call(
                "POST",
                &format!("/versions/{version}/pins"),
                &member,
                json!({"holderKind": "run", "holderId": "run_1"})
            )
            .await
            .0,
            StatusCode::CREATED
        );
        let (_, versions) = f
            .call(
                "GET",
                &format!("/entries/{entry}/versions"),
                &member,
                Value::Null,
            )
            .await;
        assert_eq!(versions["versions"][0]["pins"].as_array().unwrap().len(), 1);
        let loose = f.put("loose.txt", b"x").await;
        for id in [&entry, loose["entry"]["id"].as_str().unwrap()] {
            f.call(
                "POST",
                &format!("/entries/{id}/trash"),
                &member,
                json!({"force": true}),
            )
            .await;
        }
        let (status, body) = f
            .call("DELETE", &format!("/entries/{entry}"), &owner, Value::Null)
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::CONFLICT, Some("pinned"))
        );
        let (status, trash) = f.call("GET", "/trash/summary", &owner, Value::Null).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(trash, json!({"files": 2, "folders": 0, "pinned": 1, "asOf": 1_000_000}));
        // Without saying up to when, nothing is emptied.
        let (status, _) = f.call("DELETE", "/trash", &owner, Value::Null).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        f.advance(1);
        let late = f.put("late.txt", b"late").await["entry"]["id"].as_str().unwrap().to_owned();
        f.call("POST", &format!("/entries/{late}/trash"), &member, json!({"force": true})).await;
        let (status, emptied) = f.call("DELETE", "/trash?trashedBefore=1000000", &owner, Value::Null).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(emptied, json!({"purged": 1, "purgedFolders": 0, "skippedPinned": 1}));
        let (_, trash) = f.call("GET", "/trash/summary", &owner, Value::Null).await;
        assert_eq!(trash, json!({"files": 2, "folders": 0, "pinned": 1, "asOf": 1_000_001}));
        let audit = f.store.list_authorization_audit(ORG, 50).await.unwrap();
        let emptied = audit.iter().find(|event| event.action == "workspace.teamFiles.emptyTrash").unwrap();
        for (field, value) in [("purged", 1), ("purgedFolders", 0), ("skippedPinned", 1), ("trashedBefore", 1_000_000)] {
            assert_eq!(emptied.source[field], value, "{field}");
        }
        // Only its maker or a Maintainer unpins.
        let (status, _) = f
            .call(
                "DELETE",
                &format!("/versions/{version}/pins/run/run_1"),
                &f.grant(VIEWER),
                Value::Null,
            )
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        f.store
            .add_workspace_member(ORG, WS, VIEWER, WorkspaceRole::Member);
        let (status, _) = f
            .call(
                "DELETE",
                &format!("/versions/{version}/pins/run/run_1"),
                &f.grant(VIEWER),
                Value::Null,
            )
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _) = f
            .call(
                "DELETE",
                &format!("/versions/{version}/pins/run/run_1"),
                &owner,
                Value::Null,
            )
            .await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        assert_eq!(
            f.call("DELETE", &format!("/entries/{entry}"), &owner, Value::Null)
                .await
                .0,
            StatusCode::NO_CONTENT
        );
        let (status, _) = f
            .call(
                "POST",
                "/versions/tfv_nope/pins",
                &member,
                json!({"holderKind": "run", "holderId": "r"}),
            )
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn a_viewer_pins_and_a_pin_is_a_lease_its_maker_renews() {
        let f = Fixture::new();
        let viewer = f.grant(VIEWER);
        let member = f.grant(MEMBER);
        let owner = f.grant(OWNER);
        let kept = f.put("input.csv", b"rows").await;
        let version = kept["version"]["id"].as_str().unwrap().to_owned();
        let entry = kept["entry"]["id"].as_str().unwrap().to_owned();
        let at = |pin: &Value| pin["expiresAt"].as_i64().unwrap();

        // A Viewer starts runs on team files, so reading is enough to pin.
        let (status, pin) = f
            .call(
                "POST",
                &format!("/versions/{version}/pins"),
                &viewer,
                json!({"holderKind": "run", "holderId": "run_v", "ttlMs": 60_000}),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{pin}");
        let start = (f.state.now)();
        assert_eq!(at(&pin), start + 60_000);
        // Without a lease the default applies; outside the bounds is refused.
        let (_, default) = f
            .call(
                "POST",
                &format!("/versions/{version}/pins"),
                &member,
                json!({"holderKind": "run", "holderId": "run_m"}),
            )
            .await;
        assert_eq!(at(&default), start + DEFAULT_PIN_TTL_MS);
        for ttl in [MIN_PIN_TTL_MS - 1, MAX_PIN_TTL_MS + 1] {
            let (status, _) = f
                .call(
                    "POST",
                    &format!("/versions/{version}/pins"),
                    &viewer,
                    json!({"holderKind": "run", "holderId": "run_x", "ttlMs": ttl}),
                )
                .await;
            assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "ttl {ttl}");
        }

        // Its maker renews it; never earlier, and nobody else moves it.
        f.advance(30_000);
        let (_, renewed) = f
            .call(
                "POST",
                &format!("/versions/{version}/pins"),
                &viewer,
                json!({"holderKind": "run", "holderId": "run_v", "ttlMs": 60_000}),
            )
            .await;
        assert_eq!(at(&renewed), start + 90_000);
        let (_, shorter) = f
            .call(
                "POST",
                &format!("/versions/{version}/pins"),
                &viewer,
                json!({"holderKind": "run", "holderId": "run_v", "ttlMs": MIN_PIN_TTL_MS}),
            )
            .await;
        assert_eq!(at(&shorter), start + 90_000, "a renewal never shortens");
        let (_, foreign) = f
            .call(
                "POST",
                &format!("/versions/{version}/pins"),
                &member,
                json!({"holderKind": "run", "holderId": "run_v", "ttlMs": MAX_PIN_TTL_MS}),
            )
            .await;
        assert_eq!(foreign["createdByUserId"], VIEWER);
        assert_eq!(at(&foreign), start + 90_000, "someone else's pin keeps its lease");

        // The Viewer removes their own pin.
        let (status, _) = f
            .call(
                "DELETE",
                &format!("/versions/{version}/pins/run/run_v"),
                &viewer,
                Value::Null,
            )
            .await;
        assert_eq!(status, StatusCode::NO_CONTENT);

        // A lapsed pin holds nothing back once the entry is trashed and the sweeper has been by.
        assert_eq!(
            f.call(
                "POST",
                &format!("/entries/{entry}/trash"),
                &member,
                json!({"force": true}),
            )
            .await
            .0,
            StatusCode::OK
        );
        let (status, body) = f
            .call("DELETE", &format!("/entries/{entry}"), &owner, Value::Null)
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::CONFLICT, Some("pinned"))
        );
        f.advance(DEFAULT_PIN_TTL_MS);
        let swept = f
            .state
            .team_file_store
            .sweep((f.state.now)(), 100)
            .await
            .unwrap();
        assert_eq!(swept.expired_pins, 1);
        let (_, versions) = f
            .call(
                "GET",
                &format!("/entries/{entry}/versions"),
                &member,
                Value::Null,
            )
            .await;
        assert!(versions["versions"][0]["pins"].as_array().unwrap().is_empty());
        assert_eq!(
            f.call("DELETE", &format!("/entries/{entry}"), &owner, Value::Null)
                .await
                .0,
            StatusCode::NO_CONTENT
        );
    }

    async fn token_self(f: &Fixture, auth: &str) -> (StatusCode, Value) {
        let request = Request::builder()
            .method("GET")
            .uri(format!("/v1/orgs/{ORG}/team-files/token"))
            .header("authorization", auth)
            .body(Body::empty())
            .unwrap();
        let response = crate::router(f.state.clone())
            .oneshot(request)
            .await
            .unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    #[tokio::test]
    async fn a_token_names_its_workspace_and_what_it_may_do_today() {
        let f = Fixture::new();
        let (token, token_id) = f.token(MEMBER, "read_write").await;
        let (status, body) = token_self(&f, &token).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["token"]["id"], token_id.as_str());
        assert_eq!(body["token"]["workspaceId"], WS);
        assert_eq!(body["token"]["scope"], "read_write");
        assert!(body["token"].get("tokenHash").is_none());
        assert_eq!(
            (
                body["workspaceName"].as_str(),
                body["effectiveScope"].as_str()
            ),
            (Some("Design"), Some("read_write"))
        );
        assert!(
            token_self(&f, &token).await.1["token"]["lastUsedAt"].is_number(),
            "asking counts as a use"
        );

        // The issuer's current role narrows it; leaving the workspace ends it.
        f.store
            .add_workspace_member(ORG, WS, MEMBER, WorkspaceRole::Viewer);
        assert_eq!(token_self(&f, &token).await.1["effectiveScope"], "read");
        f.store.tables.write().workspace_memberships.remove(&(
            ORG.into(),
            WS.into(),
            MEMBER.into(),
        ));
        assert_eq!(token_self(&f, &token).await.0, StatusCode::UNAUTHORIZED);

        // A grant is not a token; forged, revoked and expired ones are refused.
        let (status, body) = token_self(&f, &f.grant(MEMBER)).await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::FORBIDDEN, Some("token_required"))
        );
        assert_eq!(
            token_self(&f, "Bearer cgtf_forged").await.0,
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(token_self(&f, "Bearer").await.0, StatusCode::UNAUTHORIZED);
        let (owner_token, owner_token_id) = f.token(OWNER, "read").await;
        assert_eq!(token_self(&f, &owner_token).await.0, StatusCode::OK);
        let revoke = format!("/tokens/{owner_token_id}");
        assert_eq!(
            f.call("DELETE", &revoke, &f.grant(OWNER), Value::Null)
                .await
                .0,
            StatusCode::OK
        );
        assert_eq!(
            token_self(&f, &owner_token).await.0,
            StatusCode::UNAUTHORIZED
        );
        let (later, _) = f.token(OWNER, "read").await;
        f.advance(DEFAULT_TOKEN_TTL_MS + 1);
        assert_eq!(token_self(&f, &later).await.0, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn tokens_are_bounded_by_scope_issuer_and_expiry() {
        let f = Fixture::new();
        f.put("shared.txt", b"data").await;
        // A Viewer may issue only a read token.
        let (status, body) = f
            .call(
                "POST",
                "/tokens",
                &f.grant(VIEWER),
                json!({"name": "ci", "scope": "read_write"}),
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::FORBIDDEN, Some("scope_exceeds_role"))
        );
        let (viewer_token, _) = f.token(VIEWER, "read").await;
        assert_eq!(
            f.download("/content?path=shared.txt", &viewer_token, None)
                .await
                .0,
            StatusCode::OK
        );
        let (status, body) = f
            .reserve(
                &viewer_token,
                "x.txt",
                b"x",
                json!({"mustNotExist": true}),
                "t",
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::FORBIDDEN, Some("token_scope"))
        );

        let (token, token_id) = f.token(MEMBER, "read_write").await;
        let (status, uploaded) = f
            .upload(
                &token,
                "ci/out.bin",
                b"build",
                json!({"mustNotExist": true}),
                "ci",
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{uploaded}");
        assert_eq!(uploaded["version"]["uploadMethod"], "token");
        assert_eq!(uploaded["version"]["uploadedByUserId"], MEMBER);
        assert_eq!(uploaded["version"]["tokenId"], token_id.as_str());
        // A token never manages tokens, settings or purges.
        let (status, body) = f.call("GET", "/tokens", &token, Value::Null).await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::FORBIDDEN, Some("person_required"))
        );
        let (owner_token, _) = f.token(OWNER, "read_write").await;
        let id = uploaded["entry"]["id"].as_str().unwrap();
        assert_eq!(
            f.call(
                "DELETE",
                &format!("/entries/{id}"),
                &owner_token,
                Value::Null
            )
            .await
            .0,
            StatusCode::FORBIDDEN
        );
        // Members list their own tokens; a Maintainer sees all.
        let (_, own) = f
            .call("GET", "/tokens", &f.grant(MEMBER), Value::Null)
            .await;
        assert_eq!(own["tokens"].as_array().unwrap().len(), 1);
        assert!(
            own["tokens"][0].get("tokenHash").is_none(),
            "the hash never leaves the server"
        );
        assert!(own["tokens"][0]["lastUsedAt"].is_number());
        let (_, all) = f.call("GET", "/tokens", &f.grant(OWNER), Value::Null).await;
        assert_eq!(all["tokens"].as_array().unwrap().len(), 3);
        // Another member cannot see or revoke it.
        f.store
            .add_workspace_member(ORG, WS, OUTSIDER, WorkspaceRole::Member);
        assert_eq!(
            f.call(
                "DELETE",
                &format!("/tokens/{token_id}"),
                &f.grant(OUTSIDER),
                Value::Null
            )
            .await
            .0,
            StatusCode::NOT_FOUND
        );

        // Demoted to Viewer: the read-write token only reads.
        f.store
            .add_workspace_member(ORG, WS, MEMBER, WorkspaceRole::Viewer);
        assert_eq!(
            f.download("/content?path=shared.txt", &token, None).await.0,
            StatusCode::OK
        );
        assert_eq!(
            f.reserve(&token, "y.txt", b"y", json!({"mustNotExist": true}), "y")
                .await
                .0,
            StatusCode::FORBIDDEN
        );
        // Gone from the workspace: the token is dead.
        f.store.tables.write().workspace_memberships.remove(&(
            ORG.into(),
            WS.into(),
            MEMBER.into(),
        ));
        assert_eq!(
            f.call("GET", "", &token, Value::Null).await.0,
            StatusCode::UNAUTHORIZED
        );
        f.store
            .add_workspace_member(ORG, WS, MEMBER, WorkspaceRole::Member);
        assert_eq!(
            f.call("GET", "", &token, Value::Null).await.0,
            StatusCode::OK
        );
        // Revoked by its issuer.
        let (status, revoked) = f
            .call(
                "DELETE",
                &format!("/tokens/{token_id}"),
                &f.grant(MEMBER),
                Value::Null,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(revoked["revokedByUserId"], MEMBER);
        assert_eq!(
            f.call("GET", "", &token, Value::Null).await.0,
            StatusCode::UNAUTHORIZED
        );
        // A Maintainer revokes anyone's; expiry ends one by itself.
        let (status, _) = f
            .call(
                "DELETE",
                &format!("/tokens/{}", all["tokens"][2]["id"].as_str().unwrap()),
                &f.grant(OWNER),
                Value::Null,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        f.advance(DEFAULT_TOKEN_TTL_MS + 1);
        assert_eq!(
            f.call("GET", "", &owner_token, Value::Null).await.0,
            StatusCode::UNAUTHORIZED
        );
        // Expiry is required and bounded.
        let now = (f.state.now)();
        for expires_at in [now + 1_000, now + MAX_TOKEN_TTL_MS + 1] {
            let (status, _) = f
                .call(
                    "POST",
                    "/tokens",
                    &f.grant(OWNER),
                    json!({"name": "ci", "scope": "read", "expiresAt": expires_at}),
                )
                .await;
            assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        }
        // Another workspace's token does not open this one.
        f.store.add_workspace(ORG, "w2", "Other");
        f.store
            .add_workspace_member(ORG, "w2", OWNER, WorkspaceRole::Maintainer);
        let issued = crate::router(f.state.clone())
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri(format!("/v1/orgs/{ORG}/workspaces/w2/team-files/tokens"))
                    .header("authorization", f.grant(OWNER))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        json!({"name": "w2", "scope": "read"}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        let issued: Value =
            serde_json::from_slice(&to_bytes(issued.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        let other = format!("Bearer {}", issued["secret"].as_str().unwrap());
        assert_eq!(
            f.call("GET", "", &other, Value::Null).await.0,
            StatusCode::UNAUTHORIZED
        );
        let audit = f.store.list_authorization_audit(ORG, 100).await.unwrap();
        assert!(audit
            .iter()
            .any(|event| event.action == "workspace.teamFiles.token.issue"));
        assert!(audit
            .iter()
            .any(|event| event.action == "workspace.teamFiles.token.revoke"));
    }

    #[tokio::test]
    async fn quota_refuses_new_bytes_but_not_reads_or_deletes() {
        let f = Fixture::new();
        let owner = f.grant(OWNER);
        let member = f.grant(MEMBER);
        let (status, saved) = f
            .call("PUT", "/settings", &owner, json!({"quotaBytes": 10, "retentionMode": "versions", "retentionValue": 5, "baseRevision": 0}))
            .await;
        assert_eq!(status, StatusCode::OK, "{saved}");
        assert_eq!(
            (
                saved["effectiveQuotaBytes"].as_i64(),
                saved["revision"].as_i64()
            ),
            (Some(10), Some(1))
        );
        let (_, reserved) = f
            .reserve(
                &member,
                "a.bin",
                b"123456",
                json!({"mustNotExist": true}),
                "a",
            )
            .await;
        // 6 reserved: 5 more do not fit, 4 do.
        let (status, body) = f
            .reserve(
                &member,
                "b.bin",
                b"12345",
                json!({"mustNotExist": true}),
                "b",
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::FORBIDDEN, Some("quota_exceeded"))
        );
        let (_, settings) = f.call("GET", "/settings", &member, Value::Null).await;
        assert_eq!(settings["usage"]["reservedBytes"], 6);
        f.send_parts(&member, &reserved, b"123456").await;
        let id = reserved["upload"]["id"].as_str().unwrap();
        let (status, done) = f
            .call(
                "POST",
                &format!("/uploads/{id}/complete"),
                &member,
                json!({}),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{done}");
        let (_, settings) = f.call("GET", "/settings", &member, Value::Null).await;
        assert_eq!(
            (
                settings["usage"]["byteCount"].as_i64(),
                settings["usage"]["reservedBytes"].as_i64()
            ),
            (Some(6), Some(0))
        );
        // Lowered under what is stored: reads, trash and purge go on.
        f.call(
            "PUT",
            "/settings",
            &owner,
            json!({"quotaBytes": 2, "retentionMode": "all", "baseRevision": 1}),
        )
        .await;
        assert_eq!(
            f.reserve(&member, "c.bin", b"1", json!({"mustNotExist": true}), "c")
                .await
                .0,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            f.download("/content?path=a.bin", &member, None).await.0,
            StatusCode::OK
        );
        let entry = done["entry"]["id"].as_str().unwrap();
        assert_eq!(
            f.call(
                "POST",
                &format!("/entries/{entry}/trash"),
                &member,
                json!({"force": true})
            )
            .await
            .0,
            StatusCode::OK
        );
        assert_eq!(
            f.call("DELETE", &format!("/entries/{entry}"), &owner, Value::Null)
                .await
                .0,
            StatusCode::NO_CONTENT
        );
        let (_, settings) = f.call("GET", "/settings", &member, Value::Null).await;
        assert_eq!(settings["usage"]["byteCount"], 0);
        assert_eq!(
            f.reserve(&member, "c.bin", b"1", json!({"mustNotExist": true}), "c2")
                .await
                .0,
            StatusCode::CREATED
        );
        // A stale settings save conflicts; a quota past the ceiling is refused.
        let (status, body) = f
            .call(
                "PUT",
                "/settings",
                &owner,
                json!({"quotaBytes": 5, "retentionMode": "all", "baseRevision": 1}),
            )
            .await;
        assert_eq!(
            (status, body["current"]["revision"].as_i64()),
            (StatusCode::CONFLICT, Some(2))
        );
        let (status, _) = f
            .call("PUT", "/settings", &owner, json!({"quotaBytes": DEFAULT_MAX_QUOTA_BYTES + 1, "retentionMode": "all", "baseRevision": 2}))
            .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        let (status, _) = f
            .call(
                "PUT",
                "/settings",
                &owner,
                json!({"quotaBytes": null, "retentionMode": "days", "baseRevision": 2}),
            )
            .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
        let (status, reset) = f.call("PUT", "/settings", &owner, json!({"quotaBytes": null, "retentionMode": "days", "retentionValue": 7, "baseRevision": 2})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            (
                reset["quotaBytes"].is_null(),
                reset["effectiveQuotaBytes"].as_i64()
            ),
            (true, Some(DEFAULT_QUOTA_BYTES))
        );
        let audit = f.store.list_authorization_audit(ORG, 50).await.unwrap();
        assert_eq!(
            audit
                .iter()
                .filter(|event| event.action == "workspace.teamFiles.settings.update")
                .count(),
            3
        );
    }

    #[tokio::test]
    async fn the_org_policy_turns_team_files_off_and_caps_a_file() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        let existing = f.put("keep.txt", b"keep").await;
        f.state
            .file_sharing_store
            .put_file_sharing_policy(
                ORG,
                FileSharingSettings {
                    max_team_file_bytes: Some(3),
                    ..Default::default()
                },
                0,
                OWNER,
                1,
            )
            .await
            .unwrap();
        let (status, body) = f
            .reserve(
                &member,
                "big.txt",
                b"four",
                json!({"mustNotExist": true}),
                "big",
            )
            .await;
        assert_eq!(
            (status, body["maxBytes"].as_i64()),
            (StatusCode::PAYLOAD_TOO_LARGE, Some(3))
        );
        assert_eq!(
            f.reserve(
                &member,
                "ok.txt",
                b"abc",
                json!({"mustNotExist": true}),
                "ok"
            )
            .await
            .0,
            StatusCode::CREATED
        );
        let (_, settings) = f.call("GET", "/settings", &member, Value::Null).await;
        assert_eq!(
            (
                settings["maxFileBytes"].as_i64(),
                settings["enabled"].as_bool()
            ),
            (Some(3), Some(true))
        );
        f.state
            .file_sharing_store
            .put_file_sharing_policy(
                ORG,
                FileSharingSettings {
                    allow_team_files: false,
                    ..Default::default()
                },
                1,
                OWNER,
                2,
            )
            .await
            .unwrap();
        let (status, body) = f
            .reserve(
                &member,
                "new.txt",
                b"x",
                json!({"mustNotExist": true}),
                "new",
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::FORBIDDEN, Some("team_files_disabled"))
        );
        let (status, _) = f
            .call(
                "POST",
                "/tokens",
                &f.grant(MEMBER),
                json!({"name": "ci", "scope": "read"}),
            )
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        // Off means nothing new is written; people still read and clean up.
        assert_eq!(
            f.download("/content?path=keep.txt", &member, None).await.0,
            StatusCode::OK
        );
        let id = existing["entry"]["id"].as_str().unwrap();
        assert_eq!(
            f.call(
                "POST",
                &format!("/entries/{id}/trash"),
                &member,
                json!({"force": true})
            )
            .await
            .0,
            StatusCode::OK
        );
        assert_eq!(
            f.call(
                "POST",
                &format!("/entries/{id}/restore"),
                &member,
                Value::Null
            )
            .await
            .0,
            StatusCode::FORBIDDEN
        );
    }

    #[tokio::test]
    async fn a_member_removed_mid_upload_cannot_finish_it() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        let (_, reserved) = f
            .reserve(
                &member,
                "half.bin",
                b"half",
                json!({"mustNotExist": true}),
                "half",
            )
            .await;
        let id = reserved["upload"]["id"].as_str().unwrap();
        f.store.tables.write().workspace_memberships.remove(&(
            ORG.into(),
            WS.into(),
            MEMBER.into(),
        ));
        assert_eq!(
            f.put_part(&member, id, 1, b"half").await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            f.call(
                "POST",
                &format!("/uploads/{id}/complete"),
                &member,
                json!({})
            )
            .await
            .0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            f.call("GET", "?recursive=true", &f.grant(OWNER), Value::Null)
                .await
                .1["items"],
            json!([])
        );
    }

    #[tokio::test]
    async fn rollout_paused_keeps_existing_paths_writable_and_killed_stops_writes() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        let existing = f.put("old.txt", b"old").await;
        f.policy(FeatureKey::TeamFiles, rollout::Phase::Paused, false)
            .await;
        let (status, body) = f
            .reserve(
                &member,
                "new.txt",
                b"n",
                json!({"mustNotExist": true}),
                "new",
            )
            .await;
        assert_eq!(
            (status, body["feature"].as_str(), body["reason"].as_str()),
            (
                StatusCode::FORBIDDEN,
                Some("team-files"),
                Some("feature_paused")
            )
        );
        let (status, body) = f
            .upload(&member, "old.txt", b"old2", json!({"force": true}), "old2")
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        f.policy(FeatureKey::TeamFiles, rollout::Phase::General, true)
            .await;
        let (status, body) = f
            .upload(&member, "old.txt", b"old3", json!({"force": true}), "old3")
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (
                StatusCode::FORBIDDEN,
                Some(
                    serde_json::to_value(FeatureReason::FeatureKilled)
                        .unwrap()
                        .as_str()
                        .unwrap()
                )
            )
        );
        // Reading and cleaning up survive an emergency stop.
        assert_eq!(
            f.download("/content?path=old.txt", &member, None).await.0,
            StatusCode::OK
        );
        let id = existing["entry"]["id"].as_str().unwrap();
        assert_eq!(
            f.call(
                "POST",
                &format!("/entries/{id}/trash"),
                &member,
                json!({"force": true})
            )
            .await
            .0,
            StatusCode::OK
        );
        // With the deployment switch off the routes are not served at all.
        let mut off = Fixture::new();
        off.state.team_files.enabled = false;
        assert_eq!(
            off.call("GET", "", &off.grant(MEMBER), Value::Null).await.0,
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn promote_makes_an_old_version_current_over_the_same_object() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        let first = f.put("doc.txt", b"first").await;
        let second = f.put("doc.txt", b"second").await;
        let entry = first["entry"]["id"].as_str().unwrap();
        let (v1, v2) = (
            first["version"]["id"].as_str().unwrap(),
            second["version"]["id"].as_str().unwrap(),
        );
        let (status, body) = f
            .call(
                "POST",
                &format!("/entries/{entry}/versions/{v1}/promote"),
                &member,
                json!({"baseVersionId": v1}),
            )
            .await;
        assert_eq!(
            (status, body["reason"].as_str()),
            (StatusCode::CONFLICT, Some("version_mismatch"))
        );
        let (status, promoted) = f
            .call(
                "POST",
                &format!("/entries/{entry}/versions/{v1}/promote"),
                &member,
                json!({"baseVersionId": v2}),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{promoted}");
        assert_eq!(promoted["version"]["promotedFromVersionId"], v1);
        assert_eq!(promoted["entry"]["revision"], 3);
        let (_, _, bytes) = f.download("/content?path=doc.txt", &member, None).await;
        assert_eq!(bytes, b"first");
        // No new bytes: usage counts the two objects only.
        let (_, settings) = f.call("GET", "/settings", &member, Value::Null).await;
        assert_eq!(
            (
                settings["usage"]["objectCount"].as_i64(),
                settings["usage"]["byteCount"].as_i64()
            ),
            (Some(2), Some(11))
        );
        let (status, _) = f
            .call(
                "POST",
                &format!("/entries/{entry}/versions/{v1}/promote"),
                &member,
                json!({}),
            )
            .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[tokio::test]
    async fn the_sweep_prunes_past_retention_and_purges_old_trash_but_never_a_pin() {
        let f = Fixture::new();
        let owner = f.grant(OWNER);
        f.call("PUT", "/settings", &owner, json!({"quotaBytes": null, "retentionMode": "versions", "retentionValue": 2, "baseRevision": 0}))
            .await;
        let mut versions = Vec::new();
        for body in [b"v1".as_slice(), b"v2", b"v3", b"v4"] {
            versions.push(f.put("log.txt", body).await);
            f.advance(1);
        }
        let entry = versions[0]["entry"]["id"].as_str().unwrap().to_owned();
        let pinned = versions[0]["version"]["id"].as_str().unwrap().to_owned();
        f.call(
            "POST",
            &format!("/versions/{pinned}/pins"),
            &owner,
            json!({"holderKind": "run", "holderId": "r"}),
        )
        .await;
        let swept = f
            .state
            .team_file_store
            .sweep((f.state.now)(), 100)
            .await
            .unwrap();
        assert_eq!(swept.pruned_versions, 1);
        let (_, listed) = f
            .call(
                "GET",
                &format!("/entries/{entry}/versions"),
                &owner,
                Value::Null,
            )
            .await;
        let kept: Vec<&str> = listed["versions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["id"].as_str().unwrap())
            .collect();
        assert_eq!(
            kept,
            vec![
                versions[3]["version"]["id"].as_str().unwrap(),
                versions[2]["version"]["id"].as_str().unwrap(),
                pinned.as_str()
            ]
        );
        // The pruned version's bytes went with it.
        let (_, settings) = f.call("GET", "/settings", &owner, Value::Null).await;
        assert_eq!(settings["usage"]["objectCount"], 3);

        // Days: older than N days goes, the current version never does. The
        // run holding the pin is still going, so it renews its lease.
        let renew = || async {
            f.call(
                "POST",
                &format!("/versions/{pinned}/pins"),
                &owner,
                json!({"holderKind": "run", "holderId": "r"}),
            )
            .await
        };
        f.call("PUT", "/settings", &owner, json!({"quotaBytes": null, "retentionMode": "days", "retentionValue": 1, "baseRevision": 1})).await;
        f.advance(2 * DAY_MS);
        renew().await;
        let swept = f
            .state
            .team_file_store
            .sweep((f.state.now)(), 100)
            .await
            .unwrap();
        assert_eq!(swept.pruned_versions, 1);
        let (_, listed) = f
            .call(
                "GET",
                &format!("/entries/{entry}/versions"),
                &owner,
                Value::Null,
            )
            .await;
        assert_eq!(listed["versions"].as_array().unwrap().len(), 2);

        // Trash older than 30 days is purged, unless pinned.
        let loose = f.put("loose.txt", b"x").await;
        for id in [entry.as_str(), loose["entry"]["id"].as_str().unwrap()] {
            f.call(
                "POST",
                &format!("/entries/{id}/trash"),
                &owner,
                json!({"force": true}),
            )
            .await;
        }
        f.advance(TRASH_RETENTION_MS - 1);
        renew().await;
        assert_eq!(
            f.state
                .team_file_store
                .sweep((f.state.now)(), 100)
                .await
                .unwrap()
                .purged_entries,
            0
        );
        f.advance(2);
        let swept = f
            .state
            .team_file_store
            .sweep((f.state.now)(), 100)
            .await
            .unwrap();
        assert_eq!(swept.purged_entries, 1);
        assert_eq!(
            f.call("GET", &format!("/entries/{entry}"), &owner, Value::Null)
                .await
                .0,
            StatusCode::OK
        );
        assert_eq!(
            f.call(
                "GET",
                &format!("/entries/{}", loose["entry"]["id"].as_str().unwrap()),
                &owner,
                Value::Null
            )
            .await
            .0,
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn health_and_capabilities_advertise_team_files() {
        let f = Fixture::new();
        let response = crate::router(f.state.clone())
            .oneshot(
                Request::builder()
                    .uri("/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let health: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        assert!(health["features"]
            .as_array()
            .unwrap()
            .contains(&json!("team-files")));
        let response = crate::router(f.state.clone())
            .oneshot(
                Request::builder()
                    .uri(format!("/v1/orgs/{ORG}/capabilities?workspaceId={WS}"))
                    .header("authorization", f.grant(MEMBER))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let capabilities: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap())
                .unwrap();
        let feature = capabilities["features"]
            .as_array()
            .unwrap()
            .iter()
            .find(|feature| feature["key"] == "team-files")
            .cloned();
        assert_eq!(feature.unwrap()["state"], "available");
    }

    #[test]
    fn file_names_are_encoded_for_content_disposition() {
        assert_eq!(
            disposition("plain.txt"),
            "attachment; filename*=UTF-8''plain.txt"
        );
        assert_eq!(
            disposition("报告 v2.pdf"),
            "attachment; filename*=UTF-8''%E6%8A%A5%E5%91%8A%20v2.pdf"
        );
        assert_eq!(
            disposition("a\"b;c"),
            "attachment; filename*=UTF-8''a%22b%3Bc"
        );
    }

    #[test]
    fn deployment_settings_are_checked_at_startup() {
        let config = TeamFilesConfig {
            enabled: true,
            ..TeamFilesConfig::default()
        };
        assert_eq!(
            config.validate(crate::object_layer::DEFAULT_MAX_OBJECT_BYTES),
            None
        );
        assert!(config
            .validate(1024)
            .unwrap()
            .contains("COLLAB_TEAM_FILE_MAX_BYTES"));
        let quota = TeamFilesConfig {
            default_quota_bytes: 10,
            max_quota_bytes: 5,
            ..config
        };
        assert!(quota
            .validate(crate::object_layer::DEFAULT_MAX_OBJECT_BYTES)
            .unwrap()
            .contains("DEFAULT_QUOTA"));
    }

    // ── Audit hardening regression tests ──

    #[tokio::test]
    async fn a04_purge_refuses_restored_live_entry_and_stale_revision() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        let owner = f.grant(OWNER);
        let entry = f.put("spec.md", b"v1").await;
        let id = entry["entry"]["id"].as_str().unwrap().to_owned();

        // Trash, then restore — entry is live again at revision 3.
        let (status, trashed) = f
            .call(
                "POST",
                &format!("/entries/{id}/trash"),
                &member,
                json!({"force": true}),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        let trashed_rev = trashed["revision"].as_i64().unwrap();
        let (status, _) = f
            .call("POST", &format!("/entries/{id}/restore"), &member, json!({}))
            .await;
        assert_eq!(status, StatusCode::OK);

        // Stale Trash-view purge (even without baseRevision) MUST fail because entry is live.
        let (status, err) = f
            .call("DELETE", &format!("/entries/{id}"), &owner, Value::Null)
            .await;
        assert_eq!(
            (status, err["reason"].as_str()),
            (StatusCode::CONFLICT, Some("not_trashed"))
        );

        // Trash again -> revision advances past trashed_rev.
        let (status, trashed_again) = f
            .call(
                "POST",
                &format!("/entries/{id}/trash"),
                &member,
                json!({"force": true}),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        let current_rev = trashed_again["revision"].as_i64().unwrap();
        assert!(current_rev > trashed_rev);

        // Stale baseRevision fails with revision_mismatch; current baseRevision succeeds.
        let (status, err) = f
            .call(
                "DELETE",
                &format!("/entries/{id}?baseRevision={trashed_rev}"),
                &owner,
                Value::Null,
            )
            .await;
        assert_eq!(
            (status, err["reason"].as_str()),
            (StatusCode::CONFLICT, Some("revision_mismatch"))
        );
        let (status, _) = f
            .call(
                "DELETE",
                &format!("/entries/{id}?baseRevision={current_rev}"),
                &owner,
                Value::Null,
            )
            .await;
        assert_eq!(status, StatusCode::NO_CONTENT);
    }

    #[tokio::test]
    async fn a07_replaying_reserve_after_commit_returns_original_upload() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        let (status, reserved) = f
            .reserve(
                &member,
                "report.md",
                b"v1-body",
                json!({"mustNotExist": true}),
                "idem-a07",
            )
            .await;
        assert_eq!(status, StatusCode::CREATED);
        let upload_id = reserved["upload"]["id"].as_str().unwrap().to_owned();
        f.send_parts(&member, &reserved, b"v1-body").await;
        let (status, committed) = f
            .call(
                "POST",
                &format!("/uploads/{upload_id}/complete"),
                &member,
                json!({"path": "report-renamed.md", "force": true}),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{committed}");
        let committed_ver = committed["version"]["id"].as_str().unwrap().to_owned();

        // Also create an entry at the original reserved path to prove check_upload
        // doesn't reject idempotent replay with 409 exists.
        f.put("report.md", b"other").await;

        let (status, replayed) = f
            .reserve(
                &member,
                "report.md",
                b"v1-body",
                json!({"mustNotExist": true}),
                "idem-a07",
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{replayed}");
        assert_eq!(replayed["upload"]["id"], upload_id);
        assert_eq!(replayed["committedVersionId"], committed_ver);
        assert_eq!(replayed["path"], "report-renamed.md");
    }

    #[tokio::test]
    async fn a03_commit_rechecks_membership_token_org_policy_and_quota() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        // Helper: reserve, send parts, assemble via objects.complete directly, then
        // mutate authorization/policy before invoking commit_upload (simulating revocation
        // during long assembly).
        let assemble = |path: &str, body: &[u8], key: &str, auth: &str| {
            let f = &f;
            let path = path.to_owned();
            let body = body.to_vec();
            let key = key.to_owned();
            let auth = auth.to_owned();
            async move {
                let (status, reserved) = f
                    .reserve(&auth, &path, &body, json!({"mustNotExist": true}), &key)
                    .await;
                assert_eq!(status, StatusCode::CREATED, "{reserved}");
                f.send_parts(&auth, &reserved, &body).await;
                let id = reserved["upload"]["id"].as_str().unwrap().to_owned();
                let obj = f
                    .state
                    .objects
                    .complete(ORG, &id, (f.state.now)())
                    .await
                    .unwrap();
                (id, obj)
            }
        };

        // 1. Demoted to Viewer between assembly and commit.
        let (upload_id, object) = assemble("demoted.txt", b"hello", "a03-1", &member).await;
        f.store
            .add_workspace_member(ORG, WS, MEMBER, WorkspaceRole::Viewer);
        let err = f
            .state
            .team_file_store
            .commit_upload(CommitUpload {
                org_id: ORG.into(),
                workspace_id: WS.into(),
                upload_id,
                object,
                path: None,
                precondition: None,
                quota_bytes: f.state.team_files.default_quota_bytes,
                now: (f.state.now)(),
                auth: Some(CommitAuth {
                    actor_user_id: MEMBER.into(),
                    token_id: None,
                    deployment_max_file_bytes: f.state.team_files.max_file_bytes,
                    default_quota_bytes: f.state.team_files.default_quota_bytes,
                }),
            })
            .await
            .unwrap_err();
        assert!(matches!(err, StoreError::Forbidden), "got {err:?}");
        // Restore Member role for remaining checks.
        f.store
            .add_workspace_member(ORG, WS, MEMBER, WorkspaceRole::Member);

        // 2. Token revoked between assembly and commit.
        let (tok_auth, tok_id) = f.token(MEMBER, "read_write").await;
        let (upload_id, object) = assemble("tok.txt", b"hello", "a03-2", &tok_auth).await;
        let (status, _) = f
            .call(
                "DELETE",
                &format!("/tokens/{tok_id}"),
                &member,
                Value::Null,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        let err = f
            .state
            .team_file_store
            .commit_upload(CommitUpload {
                org_id: ORG.into(),
                workspace_id: WS.into(),
                upload_id,
                object,
                path: None,
                precondition: None,
                quota_bytes: f.state.team_files.default_quota_bytes,
                now: (f.state.now)(),
                auth: Some(CommitAuth {
                    actor_user_id: MEMBER.into(),
                    token_id: Some(tok_id),
                    deployment_max_file_bytes: f.state.team_files.max_file_bytes,
                    default_quota_bytes: f.state.team_files.default_quota_bytes,
                }),
            })
            .await
            .unwrap_err();
        assert!(
            matches!(err, StoreError::Policy(ref msg) if msg == "unauthorized"),
            "got {err:?}"
        );

        // 3. Lowering workspace quota after assembly blocks commit_upload even when
        //    the caller passed an older quota_bytes value.
        let (upload_id, object) = assemble("overquota.txt", b"0123456789", "a03-3", &member).await;
        let (status, _) = f
            .call(
                "PUT",
                "/settings",
                &f.grant(OWNER),
                json!({"quotaBytes": 5, "retentionMode": "all", "baseRevision": 0}),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        let err = f
            .state
            .team_file_store
            .commit_upload(CommitUpload {
                org_id: ORG.into(),
                workspace_id: WS.into(),
                upload_id,
                object,
                path: None,
                precondition: None,
                quota_bytes: f.state.team_files.default_quota_bytes,
                now: (f.state.now)(),
                auth: Some(CommitAuth {
                    actor_user_id: MEMBER.into(),
                    token_id: None,
                    deployment_max_file_bytes: f.state.team_files.max_file_bytes,
                    default_quota_bytes: f.state.team_files.default_quota_bytes,
                }),
            })
            .await
            .unwrap_err();
        assert!(
            matches!(err, StoreError::Policy(ref msg) if msg == crate::object_layer::QUOTA_EXCEEDED),
            "got {err:?}"
        );
        // Restore default quota before testing org size-cap reduction.
        let (status, _) = f
            .call(
                "PUT",
                "/settings",
                &f.grant(OWNER),
                json!({"quotaBytes": null, "retentionMode": "all", "baseRevision": 1}),
            )
            .await;
        assert_eq!(status, StatusCode::OK);

        // 4. Org policy lowering max_team_file_bytes after reserve blocks complete_upload with 413.
        let (status, reserved) = f
            .reserve(
                &member,
                "capped.txt",
                b"0123456789",
                json!({"mustNotExist": true}),
                "a03-4",
            )
            .await;
        assert_eq!(status, StatusCode::CREATED);
        f.send_parts(&member, &reserved, b"0123456789").await;
        let cap_upload_id = reserved["upload"]["id"].as_str().unwrap().to_owned();
        f.state
            .file_sharing_store
            .put_file_sharing_policy(
                ORG,
                FileSharingSettings {
                    allow_team_files: true,
                    max_team_file_bytes: Some(5),
                    ..Default::default()
                },
                0,
                OWNER,
                (f.state.now)(),
            )
            .await
            .unwrap();
        let (status, cap_err) = f
            .call(
                "POST",
                &format!("/uploads/{cap_upload_id}/complete"),
                &member,
                json!({}),
            )
            .await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{cap_err}");
    }

    #[tokio::test]
    async fn a14_a15_cursor_reconciles_cross_page_rename_and_folders_only_omits_files() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        f.put("alpha/one.txt", b"1").await;
        let b = f.put("bravo.txt", b"2").await;
        let c = f.put("charlie.txt", b"3").await;
        let b_id = b["entry"]["id"].as_str().unwrap().to_owned();
        let c_id = c["entry"]["id"].as_str().unwrap().to_owned();

        // FoldersOnly returns only folder rows.
        let (status, folders_page) = f
            .call("GET", "?foldersOnly=true", &member, Value::Null)
            .await;
        assert_eq!(status, StatusCode::OK, "{folders_page}");
        assert_eq!(paths(&folders_page), vec!["folder:alpha"]);

        // A listing that is still current is not sent again.
        let snapshot = folders_page["snapshot"].as_str().unwrap();
        let (status, unchanged) = f
            .call("GET", &format!("?since={snapshot}"), &member, Value::Null)
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(unchanged["unchanged"], true);
        assert!(unchanged["items"].as_array().unwrap().is_empty());

        // Paginate with limit=2 (gets folder:alpha, file:bravo.txt).
        let (status, page1) = f.call("GET", "?limit=2", &member, Value::Null).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(paths(&page1), vec!["folder:alpha", "file:bravo.txt"]);
        let cursor = page1["nextCursor"].as_str().unwrap().to_owned();
        assert!(cursor.starts_with("v1:"));

        // Rename charlie.txt -> a-charlie.txt (moves before cursor) and bravo.txt -> z-bravo.txt.
        assert_eq!(
            f.call(
                "POST",
                &format!("/entries/{c_id}/move"),
                &member,
                json!({"path": "a-charlie.txt", "force": true})
            )
            .await
            .0,
            StatusCode::OK
        );
        assert_eq!(
            f.call(
                "POST",
                &format!("/entries/{b_id}/move"),
                &member,
                json!({"path": "z-bravo.txt", "force": true})
            )
            .await
            .0,
            StatusCode::OK
        );

        let (status, page2) = f
            .call("GET", &format!("?limit=2&cursor={cursor}"), &member, Value::Null)
            .await;
        assert_eq!(status, StatusCode::OK, "{page2}");
        assert_eq!(paths(&page2), vec!["file:z-bravo.txt"]);
        let reconciled: Vec<&str> = page2["changedBeforeCursor"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["path"].as_str().unwrap())
            .collect();
        assert!(
            reconciled.contains(&"a-charlie.txt"),
            "moved-before-cursor entry must appear in changedBeforeCursor: {page2}"
        );

        // Invalid cursor is rejected with 422.
        let (status, _) = f
            .call("GET", "?cursor=not-a-valid-cursor", &member, Value::Null)
            .await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[tokio::test]
    async fn a17_versions_supports_pagination_with_pins() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        let v1 = f.put("notes.md", b"v1").await;
        let entry_id = v1["entry"]["id"].as_str().unwrap().to_owned();
        let v1_id = v1["version"]["id"].as_str().unwrap().to_owned();
        f.put("notes.md", b"v2").await;
        let v3 = f.put("notes.md", b"v3").await;
        let v3_id = v3["version"]["id"].as_str().unwrap().to_owned();
        assert_eq!(
            f.call(
                "POST",
                &format!("/versions/{v1_id}/pins"),
                &member,
                json!({"holderKind": "run", "holderId": "r1"}),
            )
            .await
            .0,
            StatusCode::CREATED
        );

        let (status, p1) = f
            .call(
                "GET",
                &format!("/entries/{entry_id}/versions?limit=2"),
                &member,
                Value::Null,
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{p1}");
        assert_eq!(p1["versions"].as_array().unwrap().len(), 2);
        assert_eq!(p1["versions"][0]["id"], v3_id);
        let cursor = p1["nextCursor"].as_str().unwrap();

        let (status, p2) = f
            .call(
                "GET",
                &format!("/entries/{entry_id}/versions?limit=2&cursor={cursor}"),
                &member,
                Value::Null,
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{p2}");
        assert_eq!(p2["versions"].as_array().unwrap().len(), 1);
        assert_eq!(p2["versions"][0]["id"], v1_id);
        assert_eq!(p2["versions"][0]["pins"].as_array().unwrap().len(), 1);
        assert!(p2["nextCursor"].is_null());
    }

    #[tokio::test]
    async fn a18_emergency_kill_stops_parts_and_complete_before_assembly_but_allows_abort_and_reads()
    {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        let existing = f.put("existing.txt", b"ok").await;
        let entry_id = existing["entry"]["id"].as_str().unwrap().to_owned();

        let (status, reserved) = f
            .reserve(
                &member,
                "inflight.bin",
                b"payload",
                json!({"mustNotExist": true}),
                "a18-key",
            )
            .await;
        assert_eq!(status, StatusCode::CREATED);
        let upload_id = reserved["upload"]["id"].as_str().unwrap().to_owned();

        // Trigger emergency kill.
        f.policy(FeatureKey::TeamFiles, rollout::Phase::General, true)
            .await;

        // Sending a new part and attempting complete are both refused with 403 feature_unavailable.
        let (status, part_err) = f.put_part(&member, &upload_id, 1, b"payload").await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{part_err}");
        assert_eq!(part_err["error"], "feature_unavailable");

        let (status, complete_err) = f
            .call(
                "POST",
                &format!("/uploads/{upload_id}/complete"),
                &member,
                json!({}),
            )
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{complete_err}");
        assert_eq!(complete_err["error"], "feature_unavailable");

        // Reads and upload abort stay available.
        assert_eq!(
            f.call("GET", "", &member, Value::Null).await.0,
            StatusCode::OK
        );
        assert_eq!(
            f.download(&format!("/entries/{entry_id}/content"), &member, None)
                .await
                .0,
            StatusCode::OK
        );
        assert_eq!(
            f.call(
                "DELETE",
                &format!("/uploads/{upload_id}"),
                &member,
                Value::Null,
            )
            .await
            .0,
            StatusCode::NO_CONTENT
        );
    }

    #[tokio::test]
    async fn a19_token_issue_is_idempotent_and_duplicate_revoke_audits_once() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        let (status, first) = f
            .call(
                "POST",
                "/tokens",
                &member,
                json!({"name": "ci-bot", "scope": "read", "idempotencyKey": "tok-key-1"}),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{first}");
        let tok_id = first["token"]["id"].as_str().unwrap().to_owned();

        // Retry with the same idempotencyKey returns 409 token_already_issued + original token metadata, without minting a second token.
        let (status, second) = f
            .call(
                "POST",
                "/tokens",
                &member,
                json!({"name": "ci-bot", "scope": "read", "idempotencyKey": "tok-key-1"}),
            )
            .await;
        assert_eq!(status, StatusCode::CONFLICT, "{second}");
        assert_eq!(second["reason"], "token_already_issued");
        assert_eq!(second["token"]["id"], tok_id);
        assert!(second.get("secret").is_none());

        let (_, listed) = f.call("GET", "/tokens", &member, Value::Null).await;
        assert_eq!(listed["tokens"].as_array().unwrap().len(), 1);

        // Revoking twice writes only one revoke audit event.
        assert_eq!(
            f.call("DELETE", &format!("/tokens/{tok_id}"), &member, Value::Null)
                .await
                .0,
            StatusCode::OK
        );
        assert_eq!(
            f.call("DELETE", &format!("/tokens/{tok_id}"), &member, Value::Null)
                .await
                .0,
            StatusCode::OK
        );
        let audit = f.store.list_authorization_audit(ORG, 50).await.unwrap();
        let revoke_events = audit
            .iter()
            .filter(|event| event.action == "workspace.teamFiles.token.revoke")
            .count();
        assert_eq!(revoke_events, 1);
    }

    #[tokio::test]
    async fn f09_folder_trash_and_move_check_base_seq_and_return_trashed_ids() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);
        let a = f.put("docs/a.md", b"a").await;
        let a_id = a["entry"]["id"].as_str().unwrap().to_owned();
        let (_, listed) = f.call("GET", "?prefix=docs", &member, Value::Null).await;
        let base_seq = listed["snapshotSeq"].as_i64().unwrap();

        // A teammate uploads a new file into docs/ after the user opened the confirm dialog.
        f.put("docs/new.md", b"new").await;

        let (status, err) = f
            .call(
                "POST",
                "/folders/trash",
                &member,
                json!({"path": "docs", "baseSeq": base_seq}),
            )
            .await;
        assert_eq!(
            (status, err["reason"].as_str()),
            (StatusCode::CONFLICT, Some("folder_changed"))
        );

        let (status, err) = f
            .call(
                "POST",
                "/folders/move",
                &member,
                json!({"from": "docs", "to": "archive", "baseSeq": base_seq}),
            )
            .await;
        assert_eq!(
            (status, err["reason"].as_str()),
            (StatusCode::CONFLICT, Some("folder_changed"))
        );

        // Refreshing baseSeq allows trash and returns every trashed entry ID.
        let (_, fresh) = f.call("GET", "?prefix=docs", &member, Value::Null).await;
        let fresh_seq = fresh["snapshotSeq"].as_i64().unwrap();
        let (status, trashed) = f
            .call(
                "POST",
                "/folders/trash",
                &member,
                json!({"path": "docs", "baseSeq": fresh_seq}),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{trashed}");
        assert_eq!(trashed["trashed"], 2);
        let ids: Vec<&str> = trashed["entryIds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(ids.len(), 2);
        assert!(ids.contains(&a_id.as_str()));
    }

    #[tokio::test]
    async fn f05_list_workspaces_include_team_files_returns_roles_and_feature_state_in_one_call() {
        let f = Fixture::new();
        let member = f.grant(MEMBER);

        // Bare route omits teamFiles projection fields.
        let resp = crate::router(f.state.clone())
            .oneshot(
                Request::builder()
                    .uri(format!("/v1/orgs/{ORG}/workspaces"))
                    .header("authorization", &member)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let bare: Value =
            serde_json::from_slice(&to_bytes(resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(bare.as_array().unwrap().len(), 1);
        assert!(bare[0].get("workspaceRole").is_none());
        assert!(bare[0].get("teamFilesFeatureState").is_none());

        // ?include=teamFiles returns workspaceRole and teamFilesFeatureState with private, no-store.
        let resp = crate::router(f.state.clone())
            .oneshot(
                Request::builder()
                    .uri(format!("/v1/orgs/{ORG}/workspaces?include=teamFiles"))
                    .header("authorization", &member)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("private, no-store")
        );
        let enriched: Value =
            serde_json::from_slice(&to_bytes(resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(enriched[0]["id"], WS);
        assert_eq!(enriched[0]["workspaceRole"], "member");
        assert_eq!(enriched[0]["teamFilesFeatureState"], "available");
    }

    #[tokio::test]
    async fn f09_persistent_folders_crud_and_whole_folder_restore() {
        let f = Fixture::new();
        let owner = f.grant(OWNER);
        let member = f.grant(MEMBER);

        // Create an empty persistent folder; it immediately shows in listing with id & revision.
        let (status, folder) = f
            .call(
                "POST",
                "/folders",
                &member,
                json!({"path": "Specs/Q1"}),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{folder}");
        let folder_id = folder["id"].as_str().unwrap().to_owned();
        assert_eq!(folder["path"], "Specs/Q1");
        assert_eq!(folder["revision"], 1);
        assert_eq!(folder["restricted"], false);

        let (status, root_list) = f.call("GET", "", &member, Value::Null).await;
        assert_eq!(status, StatusCode::OK);
        let specs = root_list["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["kind"] == "folder" && i["path"] == "Specs")
            .expect("empty parent folder must appear in root listing");
        assert!(specs["id"].as_str().is_some());

        // Upload a file inside, rename the folder via PATCH with baseRevision, verify stale revision rejects.
        let uploaded = f.put("Specs/Q1/plan.md", b"v1").await;
        let entry_id = uploaded["entry"]["id"].as_str().unwrap().to_owned();
        assert_eq!(uploaded["entry"]["folderId"], folder_id);

        let (status, renamed) = f
            .call(
                "PATCH",
                &format!("/folders/{folder_id}"),
                &member,
                json!({"path": "Specs/Q2", "baseRevision": 1}),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{renamed}");
        assert_eq!(renamed["path"], "Specs/Q2");
        assert_eq!(renamed["revision"], 2);

        let (status, stale) = f
            .call(
                "PATCH",
                &format!("/folders/{folder_id}"),
                &member,
                json!({"path": "Specs/Q3", "baseRevision": 1}),
            )
            .await;
        assert_eq!(
            (status, stale["reason"].as_str()),
            (StatusCode::CONFLICT, Some("revision_mismatch"))
        );

        // Trash folder by id -> appears in trash alongside entry -> whole-folder restore recovers both.
        let (status, trashed) = f
            .call(
                "POST",
                &format!("/folders/{folder_id}/trash"),
                &member,
                json!({"baseRevision": 2}),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{trashed}");
        assert_eq!(trashed["trashed"], 1);
        assert_eq!(trashed["folderId"], folder_id);

        let (status, trash_page) = f.call("GET", "/trash", &member, Value::Null).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(trash_page["folders"].as_array().unwrap().len(), 1);
        assert_eq!(trash_page["folders"][0]["id"], folder_id);

        let (status, restored) = f
            .call(
                "POST",
                &format!("/folders/{folder_id}/restore"),
                &member,
                json!({}),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{restored}");
        assert_eq!(restored["restoredEntries"], 1);
        assert_eq!(restored["folder"]["path"], "Specs/Q2");
        let (status, entry_after) = f
            .call("GET", &format!("/entries/{entry_id}"), &member, Value::Null)
            .await;
        assert_eq!(status, StatusCode::OK);
        assert!(entry_after["trashedAt"].is_null());
        assert_eq!(entry_after["path"], "Specs/Q2/plan.md");

        // Trash again and purge folder forever as Maintainer.
        let (status, _) = f
            .call("POST", &format!("/folders/{folder_id}/trash"), &member, json!({}))
            .await;
        assert_eq!(status, StatusCode::OK);
        let (status, purged) = f
            .call("DELETE", &format!("/folders/{folder_id}"), &owner, Value::Null)
            .await;
        assert_eq!(status, StatusCode::OK, "{purged}");
        assert_eq!(purged["purgedEntries"], 1);
    }

    #[tokio::test]
    async fn f11b_restricted_folder_enforces_acl_and_unlocks_via_access_request() {
        let f = Fixture::new();
        let owner = f.grant(OWNER);
        let member = f.grant(MEMBER);

        // Maintainer creates a restricted folder and uploads a confidential file into it.
        let (status, sec) = f
            .call(
                "POST",
                "/folders",
                &owner,
                json!({"path": "Finance", "restricted": true}),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{sec}");
        let sec_id = sec["id"].as_str().unwrap().to_owned();

        // Non-maintainer cannot create or toggle restricted folders.
        let (status, _) = f
            .call(
                "POST",
                "/folders",
                &member,
                json!({"path": "Private", "restricted": true}),
            )
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);

        // Owner uploads Finance/payroll.csv.
        let bytes = b"alice,100\n";
        let (status, res) = f
            .call(
                "POST",
                "/uploads",
                &owner,
                json!({
                    "path": "Finance/payroll.csv",
                    "mustNotExist": true,
                    "byteLength": bytes.len(),
                    "sha256": sha(bytes),
                    "mediaType": "text/csv",
                    "idempotencyKey": "owner-payroll"
                }),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{res}");
        let uid = res["upload"]["id"].as_str().unwrap();
        let req = Request::builder()
            .method("PUT")
            .uri(format!(
                "/v1/orgs/{ORG}/workspaces/{WS}/team-files/uploads/{uid}/parts/1"
            ))
            .header("authorization", &owner)
            .header("x-cognia-sha256", sha(bytes))
            .body(Body::from(bytes.to_vec()))
            .unwrap();
        assert_eq!(
            crate::router(f.state.clone())
                .oneshot(req)
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        let (status, committed) = f
            .call("POST", &format!("/uploads/{uid}/complete"), &owner, json!({}))
            .await;
        assert_eq!(status, StatusCode::OK, "{committed}");
        let entry_id = committed["entry"]["id"].as_str().unwrap().to_owned();

        // Member sees restricted stub in root listing with canAccess=false,
        // and gets 403 restricted_folder + canRequestAccess=true when opening/downloading/uploading.
        let (status, root) = f.call("GET", "", &member, Value::Null).await;
        assert_eq!(status, StatusCode::OK);
        let stub = root["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["path"] == "Finance")
            .unwrap();
        assert_eq!(stub["restricted"], true);
        assert_eq!(stub["canAccess"], false);

        let (status, denied_list) = f
            .call("GET", "?prefix=Finance", &member, Value::Null)
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(denied_list["reason"], "restricted_folder");
        assert_eq!(denied_list["resourceKind"], "folder");
        assert_eq!(denied_list["resourceId"], sec_id);
        assert_eq!(denied_list["canRequestAccess"], true);

        let (status, denied_entry) = f
            .call("GET", &format!("/entries/{entry_id}"), &member, Value::Null)
            .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(denied_entry["reason"], "restricted_folder");

        // Member submits access request; Maintainer approves -> Member immediately gains read access.
        let (status, req_row) = f
            .call(
                "POST",
                "/access-requests",
                &member,
                json!({
                    "resourceKind": "folder",
                    "resourceId": sec_id,
                    "requestedPermission": "read",
                    "reason": "Need Q1 audit"
                }),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{req_row}");
        let req_id = req_row["id"].as_str().unwrap().to_owned();

        let (status, pending) = f
            .call("GET", "/access-requests?status=pending", &owner, Value::Null)
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(pending.as_array().unwrap().len(), 1);
        assert_eq!(pending[0]["id"], req_id);

        let (status, reviewed) = f
            .call(
                "POST",
                &format!("/access-requests/{req_id}/review"),
                &owner,
                json!({"decision": "approve", "note": "Approved for Q1"}),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{reviewed}");
        assert_eq!(reviewed["request"]["status"], "approved");
        assert!(reviewed["grant"]["id"].as_str().is_some());

        let (status, ok_entry) = f
            .call("GET", &format!("/entries/{entry_id}"), &member, Value::Null)
            .await;
        assert_eq!(status, StatusCode::OK, "{ok_entry}");
        assert_eq!(ok_entry["path"], "Finance/payroll.csv");

        // Workspace Maintainer (non-org-admin) can inspect workspace-scoped Team Files audit events.
        let resp = crate::router(f.state.clone())
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/v1/orgs/{ORG}/audit-events?workspaceId={WS}&actionPrefix=workspace.teamFiles."
                    ))
                    .header("authorization", &owner)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let events: Value =
            serde_json::from_slice(&to_bytes(resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        let actions: Vec<&str> = events
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["action"].as_str().unwrap())
            .collect();
        assert!(actions.contains(&"workspace.teamFiles.folder.restrict"));
        assert!(actions.contains(&"workspace.teamFiles.accessRequest.approve"));
    }

    #[tokio::test]
    async fn f11b_f10b_f10a_direct_share_shared_with_me_and_acl_filtered_search() {
        let f = Fixture::new();
        let owner = f.grant(OWNER);
        let member = f.grant(MEMBER);
        let outsider = f.grant(OUTSIDER);

        let shared_file = f.put("Reports/q1-public.md", b"q1").await;
        let shared_id = shared_file["entry"]["id"].as_str().unwrap().to_owned();
        let sibling_file = f.put("Reports/q1-sibling.md", b"sibling").await;
        let sibling_id = sibling_file["entry"]["id"].as_str().unwrap().to_owned();

        // Also create a restricted folder with a matching filename.
        let (status, _) = f
            .call(
                "POST",
                "/folders",
                &owner,
                json!({"path": "Secret", "restricted": true}),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED);
        let secret_bytes = b"top-secret";
        let (_, res) = f
            .call(
                "POST",
                "/uploads",
                &owner,
                json!({
                    "path": "Secret/q1-hidden.md",
                    "mustNotExist": true,
                    "byteLength": secret_bytes.len(),
                    "sha256": sha(secret_bytes),
                    "mediaType": "text/markdown",
                    "idempotencyKey": "owner-secret-q1"
                }),
            )
            .await;
        let uid = res["upload"]["id"].as_str().unwrap();
        let _ = crate::router(f.state.clone())
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri(format!(
                        "/v1/orgs/{ORG}/workspaces/{WS}/team-files/uploads/{uid}/parts/1"
                    ))
                    .header("authorization", &owner)
                    .header("x-cognia-sha256", sha(secret_bytes))
                    .body(Body::from(secret_bytes.to_vec()))
                    .unwrap(),
            )
            .await
            .unwrap();
        let (status, _) = f
            .call("POST", &format!("/uploads/{uid}/complete"), &owner, json!({}))
            .await;
        assert_eq!(status, StatusCode::OK);

        // Member shares q1-public.md directly with OUTSIDER (non-workspace org member).
        let (status, grant) = f
            .call(
                "POST",
                "/grants",
                &member,
                json!({
                    "resourceKind": "entry",
                    "resourceId": shared_id,
                    "granteeUserId": OUTSIDER,
                    "permission": "read"
                }),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{grant}");
        let grant_id = grant["id"].as_str().unwrap().to_owned();

        // OUTSIDER sees it in /shared-with-me and can read the shared file, but NOT sibling or workspace root.
        let resp = crate::router(f.state.clone())
            .oneshot(
                Request::builder()
                    .uri(format!("/v1/orgs/{ORG}/team-files/shared-with-me"))
                    .header("authorization", &outsider)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let inbox: Value =
            serde_json::from_slice(&to_bytes(resp.into_body(), usize::MAX).await.unwrap()).unwrap();
        assert_eq!(inbox["items"].as_array().unwrap().len(), 1);
        assert_eq!(inbox["items"][0]["entry"]["id"], shared_id);

        let (status, got) = f
            .call("GET", &format!("/entries/{shared_id}"), &outsider, Value::Null)
            .await;
        assert_eq!(status, StatusCode::OK, "{got}");
        let (status, _) = f
            .call("GET", &format!("/entries/{sibling_id}"), &outsider, Value::Null)
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _) = f.call("GET", "", &outsider, Value::Null).await;
        assert_eq!(status, StatusCode::NOT_FOUND);

        // Org search:
        // - OUTSIDER sees ONLY q1-public.md
        // - MEMBER sees q1-public.md & q1-sibling.md, NOT Secret/q1-hidden.md
        // - OWNER sees all 3
        for (tok, expected_paths) in [
            (&outsider, vec!["Reports/q1-public.md"]),
            (&member, vec!["Reports/q1-public.md", "Reports/q1-sibling.md"]),
            (
                &owner,
                vec![
                    "Reports/q1-public.md",
                    "Reports/q1-sibling.md",
                    "Secret/q1-hidden.md",
                ],
            ),
        ] {
            let resp = crate::router(f.state.clone())
                .oneshot(
                    Request::builder()
                        .uri(format!("/v1/orgs/{ORG}/team-files/search?q=q1"))
                        .header("authorization", tok)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK);
            let page: Value =
                serde_json::from_slice(&to_bytes(resp.into_body(), usize::MAX).await.unwrap())
                    .unwrap();
            let got_paths: Vec<&str> = page["items"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|h| h["entry"]["path"].as_str())
                .collect();
            assert_eq!(got_paths, expected_paths);
        }

        // Revoking the grant immediately removes OUTSIDER's access and clears inbox.
        let (status, _) = f
            .call("DELETE", &format!("/grants/{grant_id}"), &member, Value::Null)
            .await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = f
            .call("GET", &format!("/entries/{shared_id}"), &outsider, Value::Null)
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn resource_access_names_only_what_the_caller_may_do() {
        let f = Fixture::new();
        let (owner, member, viewer, outsider) =
            (f.grant(OWNER), f.grant(MEMBER), f.grant(VIEWER), f.grant(OUTSIDER));
        let open = f.put("Reports/open.md", b"open").await["entry"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let inside = f.put("Board/minutes.md", b"minutes").await["entry"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let access = |kind: &str, id: &str| format!("/access?resourceKind={kind}&resourceId={id}");
        let facts = |body: &Value| {
            (
                body["access"].as_str().unwrap_or_default().to_owned(),
                body["canShare"] == true,
                body["canManage"] == true,
            )
        };

        let (status, body) = f.call("GET", &access("entry", &open), &viewer, Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(facts(&body), ("read".into(), false, false));
        assert!(body.get("restrictedFolderId").is_none());
        let (_, body) = f.call("GET", &access("entry", &open), &member, Value::Null).await;
        assert_eq!(facts(&body), ("write".into(), true, false));
        let (_, body) = f.call("GET", &access("entry", &open), &owner, Value::Null).await;
        assert_eq!(facts(&body), ("manage".into(), true, true));
        let (status, _) = f.call("GET", &access("entry", &open), &outsider, Value::Null).await;
        assert_eq!(status, StatusCode::NOT_FOUND);

        // Restricted: a writer let in by a grant still may not let anybody else in.
        let (_, page) = f.call("GET", "", &owner, Value::Null).await;
        let board = page["items"]
            .as_array()
            .unwrap_or_else(|| panic!("{page}"))
            .iter()
            .find(|folder| folder["path"] == "Board")
            .unwrap_or_else(|| panic!("{page}"))
            .clone();
        let board_id = board["id"].as_str().unwrap().to_owned();
        let (status, body) = f
            .call(
                "PATCH",
                &format!("/folders/{board_id}"),
                &owner,
                json!({"restricted": true, "baseRevision": board["revision"]}),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, _) = f.call("GET", &access("entry", &inside), &member, Value::Null).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let grant = |resource: &str, grantee: &str| {
            json!({
                "resourceKind": "entry",
                "resourceId": resource,
                "granteeUserId": grantee,
                "permission": "write"
            })
        };
        let (status, body) = f.call("POST", "/grants", &owner, grant(&inside, MEMBER)).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        let (status, body) =
            f.call("GET", &access("entry", &inside), &member, Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(facts(&body), ("write".into(), false, false));
        assert_eq!(body["restrictedFolderId"], board_id);
        let (status, _) = f.call("POST", "/grants", &member, grant(&inside, VIEWER)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "the answer matches the write");
        let (_, body) = f.call("GET", &access("folder", &board_id), &owner, Value::Null).await;
        assert_eq!(facts(&body), ("manage".into(), true, true));
        assert_eq!(body["restrictedFolderId"], board_id);
    }

    #[tokio::test]
    async fn another_persons_access_says_what_gives_it_now() {
        let f = Fixture::new();
        let (owner, member, viewer) = (f.grant(OWNER), f.grant(MEMBER), f.grant(VIEWER));
        let file = f.put("Board/Plans/minutes.md", b"minutes").await["entry"]["id"].as_str().unwrap().to_owned();
        let folder = |path: &'static str| {
            let (f, owner) = (&f, &owner);
            async move {
                let (_, page) = f.call("GET", &format!("?prefix={path}"), owner, Value::Null).await;
                page["folder"].clone()
            }
        };
        let (board, plans) = (folder("Board").await, folder("Board/Plans").await);
        let (board_id, plans_id) = (board["id"].as_str().unwrap(), plans["id"].as_str().unwrap());
        let about = |user: &str, kind: &str, id: &str| {
            format!("/access/people/{user}?resourceKind={kind}&resourceId={id}")
        };
        let grant = |kind: &str, id: &str, permission: &str, expires_at: Option<i64>| {
            json!({
                "resourceKind": kind,
                "resourceId": id,
                "granteeUserId": OUTSIDER,
                "permission": permission,
                "expiresAt": expires_at,
            })
        };
        let nobody = |user: &str| json!({"userId": user, "access": "none", "sources": []});

        // A place in the workspace is what gives it, and whoever may share the
        // file may ask, whatever the organization says about sharing now.
        let (token, _) = f.token(MEMBER, "read").await;
        let policy = |allow_team_files: bool, base: i64| {
            let settings = FileSharingSettings { allow_team_files, ..Default::default() };
            f.state.file_sharing_store.put_file_sharing_policy(ORG, settings, base, OWNER, 1)
        };
        policy(false, 0).await.unwrap();
        for (user, role, access) in [(OWNER, "maintainer", "manage"), (MEMBER, "member", "write"), (VIEWER, "viewer", "read")] {
            let (status, body) = f.call("GET", &about(user, "entry", &file), &member, Value::Null).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            let source = json!({"via": "workspace", "role": role, "access": access});
            assert_eq!(body, json!({"userId": user, "access": access, "sources": [source]}));
        }
        for user in [OUTSIDER, "usr_ffffffffffffffffffffffff", "nobody"] {
            let (status, body) = f.call("GET", &about(user, "entry", &file), &member, Value::Null).await;
            assert_eq!((status, body), (StatusCode::OK, nobody(user)));
        }
        let (status, body) = f.call("GET", &about(MEMBER, "entry", &file), &viewer, Value::Null).await;
        assert_eq!((status, body["reason"].as_str()), (StatusCode::FORBIDDEN, Some("maintainer_required")));
        let (status, _) = f.call("GET", &about(MEMBER, "entry", &file), &f.grant(OUTSIDER), Value::Null).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _) = f.call("GET", &about(MEMBER, "entry", "tfe_unknown"), &owner, Value::Null).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, body) = f.call("GET", &about(MEMBER, "entry", &file), &token, Value::Null).await;
        assert_eq!((status, body["reason"].as_str()), (StatusCode::FORBIDDEN, Some("person_required")));

        // Grants, each with what it is on.
        policy(true, 1).await.unwrap();
        let mut grants = Vec::new();
        for (kind, id, permission, expires_at) in [
            ("folder", board_id, "write", None),
            ("folder", plans_id, "read", Some(1_000_100)),
            ("entry", file.as_str(), "read", None),
        ] {
            let (status, body) = f.call("POST", "/grants", &owner, grant(kind, id, permission, expires_at)).await;
            assert_eq!(status, StatusCode::CREATED, "{body}");
            grants.push(body["id"].clone());
        }
        let from = |grant: usize, kind: &str, id: &str, path: &str, access: &str| {
            json!({
                "via": "grant", "grantId": grants[grant], "resourceKind": kind, "resourceId": id, "path": path, "access": access,
            })
        };
        let from_board = from(0, "folder", board_id, "Board", "write");
        let mut from_plans = from(1, "folder", plans_id, "Board/Plans", "read");
        from_plans["expiresAt"] = json!(1_000_100);
        let from_file = from(2, "entry", &file, "Board/Plans/minutes.md", "read");
        let person = |kind: &'static str, id: String| {
            let (f, member, suffix) = (&f, &owner, about(OUTSIDER, kind, &id));
            async move { f.call("GET", &suffix, member, Value::Null).await.1 }
        };
        let body = person("entry", file.clone()).await;
        assert_eq!(body, json!({"userId": OUTSIDER, "access": "write", "sources": [from_board, from_file, from_plans]}));
        // Ended, and cut off by a restriction further in: neither counts.
        f.advance(100);
        let change = json!({"restricted": true, "baseRevision": plans["revision"]});
        let (status, body) = f.call("PATCH", &format!("/folders/{plans_id}"), &owner, change).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let body = person("entry", file.clone()).await;
        assert_eq!(body, json!({"userId": OUTSIDER, "access": "read", "sources": [from_file]}));
        assert_eq!(person("folder", plans_id.to_owned()).await, nobody(OUTSIDER));
        // A place in the workspace stands before a grant that gives no more.
        f.store.add_workspace_member(ORG, WS, OUTSIDER, WorkspaceRole::Member);
        let body = person("folder", board_id.to_owned()).await;
        let seat = json!({"via": "workspace", "role": "member", "access": "write"});
        assert_eq!(body, json!({"userId": OUTSIDER, "access": "write", "sources": [seat, from_board]}));
        // In the restricted folder only who manages it may ask.
        let (status, body) = f.call("GET", &about(OWNER, "entry", &file), &member, Value::Null).await;
        assert_eq!((status, body["reason"].as_str()), (StatusCode::FORBIDDEN, Some("maintainer_required")));
    }

    #[tokio::test]
    async fn shared_with_me_and_search_refuse_a_cursor_they_did_not_make() {
        let f = Fixture::new();
        for (who, path) in [
            (OUTSIDER, "team-files/shared-with-me?cursor=nonsense".to_owned()),
            (MEMBER, "team-files/search?q=plan&cursor=e:w:plan".to_owned()),
            (MEMBER, format!("workspaces/{WS}/team-files/search?q=plan&cursor=e:w:plan")),
        ] {
            let request = Request::builder()
                .uri(format!("/v1/orgs/{ORG}/{path}"))
                .header("authorization", f.grant(who))
                .body(Body::empty())
                .unwrap();
            let response = crate::router(f.state.clone()).oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY, "{path}");
        }
    }
}
