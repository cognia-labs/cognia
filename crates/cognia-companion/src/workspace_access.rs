//! Asking the collaboration plane what one person may do in one workspace —
//! ADR-0182 approvals over ADR-0149 §4.
//!
//! A shared cloud Host approves the container image a repository declares
//! (the companion RPC's `environment.approval.*` arms, in the app). Who may approve
//! is a collaboration-plane fact: a Workspace Maintainer, an Org owner or
//! admin, or — on a single-tenant deployment with no plane at all — the Host's
//! own owner principal.
//!
//! # Why this asks a server instead of reading a local table
//!
//! The brain mirrors memberships into Dexie, and `lib/db/identity.ts` carries
//! the warning that its `resolveWorkspaceAccessFor` is a **UI affordance**: it
//! reads a projection the renderer itself writes. Approving an image that a
//! credentialed sandbox then runs is not an affordance. The answer has to come
//! from the side of the wire that owns the membership rows, which is what
//! `GET /internal/v1/orgs/{org}/workspaces/{ws}/access/{user}` is for.
//!
//! # Why a service credential
//!
//! The Host is not the person. A paired client asks it to approve something;
//! the Host knows which device asked and which person that device is bound to,
//! but holds no grant for them and could not verify one — the collaboration
//! server's grant key never leaves it. So the Host authenticates as itself
//! with `COGNIA_COLLAB_SERVICE_CREDENTIAL` and names the person it asks about.
//!
//! A Host with no credential configured has no approval authority, and every
//! call here refuses. That is the safe default: the approval is then refused
//! rather than granted on a local guess.

use std::time::Duration;

use axum::{http::StatusCode, Json};
use cognia_environment::approval::ApprovalAuthority;
use cognia_tenant_auth::actions::Action;
use cognia_tenant_auth::membership::EffectiveWorkspaceAccess;
use cognia_tenant_auth::{OrgId, UserId};
use serde::Deserialize;

use super::deployment::{deployment_mode, DeploymentMode};
use super::rpc_error::RpcError;

/// The clear credential this Host presents. The collaboration server stores
/// only its SHA-256 (`COLLAB_INTERNAL_SERVICE_CREDENTIAL_SHA256`).
pub const ENV_COLLAB_SERVICE_CREDENTIAL: &str = "COGNIA_COLLAB_SERVICE_CREDENTIAL";

/// An approval decision is on the interactive path, so the wait is bounded
/// tightly: a plane that is slow is, for this purpose, a plane that is down.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// Why the plane could not answer. Every variant is a refusal, never a
/// fallback: an approval that cannot be verified must not be granted.
#[derive(Debug, thiserror::Error)]
pub enum WorkspaceAccessError {
    #[error("this Host is not configured to reach a collaboration plane")]
    NotConfigured,
    #[error("{0}")]
    InvalidTarget(String),
    #[error("the collaboration plane did not accept this Host's service credential")]
    Unauthorized,
    #[error("the collaboration plane could not be reached: {0}")]
    Unreachable(String),
    #[error("the collaboration plane answered {status}")]
    Upstream { status: u16 },
    #[error("the collaboration plane's answer is not readable: {0}")]
    Malformed(String),
    #[error("the authenticated identity is not linked to this organization")]
    IdentityUnlinked,
    /// ADR-0253 §4: the operator suspended the organization. Not an outage:
    /// every member of it is refused until the operator resumes it.
    #[error("the organization is suspended")]
    OrgSuspended,
}

impl WorkspaceAccessError {
    /// The stable code the RPC refuses with and the UI localizes.
    pub fn code(&self) -> &'static str {
        match self {
            Self::IdentityUnlinked => "oidc_identity_unlinked",
            Self::OrgSuspended => "org_suspended",
            Self::NotConfigured => "approval_authority_unconfigured",
            Self::InvalidTarget(_) => "approval_authority_invalid_target",
            Self::Unauthorized => "approval_authority_unauthorized",
            Self::Unreachable(_) | Self::Upstream { .. } | Self::Malformed(_) => {
                "approval_authority_unavailable"
            }
        }
    }
}

/// Resolve only ids asserted by the configured collaboration service. The
/// access token is forwarded transiently and never stored or logged.
pub async fn resolve_oidc_device_person(
    token: &str,
    organization: &str,
    subject: &str,
) -> Result<crate::security_store::VerifiedDevicePerson, WorkspaceAccessError> {
    let config = CollabServiceConfig::from_env().ok_or(WorkspaceAccessError::NotConfigured)?;
    resolve_oidc_device_person_with(&config, token, organization, subject).await
}

async fn resolve_oidc_device_person_with(
    config: &CollabServiceConfig,
    token: &str,
    organization: &str,
    subject: &str,
) -> Result<crate::security_store::VerifiedDevicePerson, WorkspaceAccessError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Identity {
        user_id: String,
        org_id: String,
        subject: String,
        organization_id: String,
    }
    let identity: Identity = identity_request(config, token).await?;
    if identity.subject != subject
        || identity.organization_id != organization
        || organization.is_empty()
    {
        return Err(WorkspaceAccessError::IdentityUnlinked);
    }
    Ok(crate::security_store::VerifiedDevicePerson {
        user_id: UserId::parse(identity.user_id)
            .map_err(|error| WorkspaceAccessError::Malformed(error.to_string()))?,
        org_id: OrgId::parse(identity.org_id)
            .map_err(|error| WorkspaceAccessError::Malformed(error.to_string()))?,
    })
}

/// The same Host identity accompanies identity exchange, standing, stream
/// and execution requests. The plane checks it against the credential hash.
fn host_headers() -> Result<reqwest::header::HeaderMap, WorkspaceAccessError> {
    let mut headers = reqwest::header::HeaderMap::new();
    if let Ok(host) = std::env::var("COGNIA_DEPLOYMENT_ID") {
        let id = reqwest::header::HeaderValue::from_str(&host)
            .map_err(|_| WorkspaceAccessError::NotConfigured)?;
        headers.insert("x-cognia-host-id", id);
    }
    Ok(headers)
}

pub(crate) fn collab_client(endpoint: &str) -> Result<reqwest::Client, WorkspaceAccessError> {
    cognia_net::proxy_config::managed_client(
        reqwest::Client::builder()
            .default_headers(host_headers()?)
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none()),
        endpoint,
    )
    .map_err(|error| WorkspaceAccessError::Unreachable(error.to_string()))
}

async fn identity_request<T: serde::de::DeserializeOwned>(
    config: &CollabServiceConfig,
    token: &str,
) -> Result<T, WorkspaceAccessError> {
    let endpoint = format!("{}/internal/v1/device-person", config.base_url);
    let response = collab_client(&endpoint)?
        .post(&endpoint)
        .bearer_auth(&config.credential)
        .json(&serde_json::json!({"accessToken": token}))
        .send()
        .await
        .map_err(|error| WorkspaceAccessError::Unreachable(error.to_string()))?;
    let status = response.status().as_u16();
    // Identity responses contain ids, never an unbounded collaboration dump.
    let mut response = response;
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| WorkspaceAccessError::Unreachable(error.to_string()))?
    {
        if body.len().saturating_add(chunk.len()) > 256 * 1024 {
            return Err(WorkspaceAccessError::Malformed(
                "identity response is too large".into(),
            ));
        }
        body.extend_from_slice(&chunk);
    }
    if matches!(status, 401 | 403) {
        let error: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
        return Err(
            match error.get("code").and_then(serde_json::Value::as_str) {
                Some("oidc_authentication_failed" | "oidc_identity_unlinked") => {
                    WorkspaceAccessError::IdentityUnlinked
                }
                _ => WorkspaceAccessError::Unauthorized,
            },
        );
    }
    if !(200..300).contains(&status) {
        return Err(WorkspaceAccessError::Upstream { status });
    }
    serde_json::from_slice(&body)
        .map_err(|error| WorkspaceAccessError::Malformed(error.to_string()))
}

/// Where this Host's collaboration plane is, and what it presents to it.
#[derive(Clone)]
pub struct CollabServiceConfig {
    pub base_url: String,
    pub(crate) credential: String,
}

impl std::fmt::Debug for CollabServiceConfig {
    /// Hand-written so the credential cannot reach a log line through a `{:?}`
    /// on some enclosing struct.
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("CollabServiceConfig")
            .field("base_url", &self.base_url)
            .field("credential", &"<redacted>")
            .finish()
    }
}

impl CollabServiceConfig {
    /// Both halves or nothing: a base URL without a credential would produce
    /// a 401 on every approval, which reads like an outage rather than like
    /// the missing configuration it is.
    pub fn from_env() -> Option<Self> {
        Self::from_parts(
            std::env::var(super::api::ENV_COLLAB_SERVICE_URL).ok(),
            std::env::var(ENV_COLLAB_SERVICE_CREDENTIAL).ok(),
        )
    }

    pub fn from_parts(base_url: Option<String>, credential: Option<String>) -> Option<Self> {
        let non_empty = |value: Option<String>| {
            value
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        };
        Some(Self {
            base_url: non_empty(base_url)?.trim_end_matches('/').to_string(),
            credential: non_empty(credential)?,
        })
    }
}

/// What `user_id` may do in `workspace_id`: the plane's resolved access and
/// the action preset it derived from the same standing.
pub async fn workspace_access(
    org_id: &str,
    workspace_id: &str,
    user_id: &str,
) -> Result<WorkspaceStanding, WorkspaceAccessError> {
    let config = CollabServiceConfig::from_env().ok_or(WorkspaceAccessError::NotConfigured)?;
    workspace_access_with(&config, org_id, workspace_id, user_id).await
}

/// [`workspace_access`] against an explicit config, for a caller that already
/// resolved one (and for tests, which point it at a local server).
pub async fn workspace_access_with(
    config: &CollabServiceConfig,
    org_id: &str,
    workspace_id: &str,
    user_id: &str,
) -> Result<WorkspaceStanding, WorkspaceAccessError> {
    let endpoint = access_endpoint(&config.base_url, org_id, workspace_id, user_id)?;
    let client = collab_client(&endpoint)?;
    let response = client
        .get(&endpoint)
        .header(
            reqwest::header::AUTHORIZATION,
            format!("Bearer {}", config.credential),
        )
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|error| WorkspaceAccessError::Unreachable(error.to_string()))?;
    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Err(WorkspaceAccessError::Unauthorized);
    }
    if !status.is_success() {
        return Err(WorkspaceAccessError::Upstream {
            status: status.as_u16(),
        });
    }
    let body = response
        .bytes()
        .await
        .map_err(|error| WorkspaceAccessError::Unreachable(error.to_string()))?;
    parse_workspace_standing(&body)
}

/// One person's standing in one workspace as the plane publishes it.
///
/// `actions` is the plane's `actions_for` preset (`cognia_tenant_auth::actions`)
/// for the same two memberships `access` was resolved from, so a Host decision
/// that names an action answers from the rule the plane's own routes, its
/// capability list and its invitation issuer use — including the guest
/// exclusions a bare capability comparison cannot see.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceStanding {
    /// `None` when this person has no access at all.
    #[serde(default)]
    pub access: Option<EffectiveWorkspaceAccess>,
    /// Required: a plane answer without it is unreadable, never "no actions"
    /// that a later reader could mistake for a complete preset. Kept as
    /// strings so an action a newer plane adds does not make the whole answer
    /// unreadable to this Host.
    pub actions: Vec<String>,
}

impl WorkspaceStanding {
    /// Whether the plane granted `action` in this workspace.
    pub fn allows(&self, action: Action) -> bool {
        let Ok(serde_json::Value::String(wire)) = serde_json::to_value(action) else {
            return false;
        };
        self.actions.contains(&wire)
    }
}

fn parse_workspace_standing(body: &[u8]) -> Result<WorkspaceStanding, WorkspaceAccessError> {
    serde_json::from_slice::<WorkspaceStanding>(body)
        .map_err(|error| WorkspaceAccessError::Malformed(error.to_string()))
}

/// The URL for one lookup, refusing anything that could leave the path it
/// names.
///
/// Org and user ids are parsed with the collaboration plane's own patterns;
/// workspace ids are plane-assigned opaque strings (a Cognia project id), so
/// they are checked against the character set a single path segment may hold.
/// Refusing beats percent-encoding here: an id with a slash in it is not a
/// legal id, and encoding one would send a request nobody meant.
fn access_endpoint(
    base_url: &str,
    org_id: &str,
    workspace_id: &str,
    user_id: &str,
) -> Result<String, WorkspaceAccessError> {
    let org = OrgId::parse(org_id)
        .map_err(|error| WorkspaceAccessError::InvalidTarget(error.to_string()))?;
    let user = UserId::parse(user_id)
        .map_err(|error| WorkspaceAccessError::InvalidTarget(error.to_string()))?;
    if !is_path_segment(workspace_id) {
        return Err(WorkspaceAccessError::InvalidTarget(format!(
            "workspace id {workspace_id:?} is not a single path segment"
        )));
    }
    Ok(format!(
        "{base_url}/internal/v1/orgs/{}/workspaces/{workspace_id}/access/{}",
        org.as_str(),
        user.as_str()
    ))
}

fn is_path_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b':'))
        && value != "."
        && value != ".."
}

/// Actions are collaboration-owned standing, not a renderer projection.
/// This deliberately shares the approval client's proxy, timeout, credential
/// and no-redirect policy. Every Host caller goes through the standing
/// authority (`crate::standing`), which owns the cache and its invalidation.
pub async fn standing_actions(
    org_id: &str,
    workspace_id: Option<&str>,
    user_id: &str,
) -> Result<Vec<String>, WorkspaceAccessError> {
    let config = CollabServiceConfig::from_env().ok_or(WorkspaceAccessError::NotConfigured)?;
    let actions = standing_actions_with(&config, org_id, workspace_id, user_id).await?;
    if crate::deployment::deployment_mode() == crate::deployment::DeploymentMode::MultiTenant {
        let partition = crate::person_partition::PersonPartition::new(org_id.into(), user_id.into());
        let version = cognia_external_agent::person_workspace::person_volume_generation(&partition.local_account_id);
        if version.is_some() || workspace_id.is_some() {
            require_current_partition(&config, org_id, user_id, version).await?;
        }
    }
    Ok(actions)
}

#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PartitionPurgePhase {
    Check,
    Begin,
    Resume,
    Complete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PartitionPurgeState {
    Active,
    Purging,
    Purged,
    Quarantined,
}

impl CollabServiceConfig {
    pub async fn purge_partition(
        &self,
        person: &crate::person_partition::PersonPartition,
        version: (u64, u64),
        phase: PartitionPurgePhase,
    ) -> Result<PartitionPurgeState, WorkspaceAccessError> {
        #[derive(Deserialize)]
        struct Progress {
            state: PartitionPurgeState,
        }
        let org = OrgId::parse(&person.org_id)
            .map_err(|error| WorkspaceAccessError::InvalidTarget(error.to_string()))?;
        let endpoint = format!(
            "{}/internal/v1/orgs/{}/execution/partition/purge",
            self.base_url,
            org.as_str()
        );
        let response = collab_client(&endpoint)?
            .post(endpoint)
            .bearer_auth(&self.credential)
            .json(&serde_json::json!({
                "ownerId": person.user_id, "version": version, "phase": phase
            }))
            .send()
            .await
            .map_err(|error| WorkspaceAccessError::Unreachable(error.to_string()))?;
        if !response.status().is_success() {
            return Err(WorkspaceAccessError::Upstream {
                status: response.status().as_u16(),
            });
        }
        let progress: Progress = response
            .json()
            .await
            .map_err(|error| WorkspaceAccessError::Malformed(error.to_string()))?;
        use PartitionPurgePhase::{Begin, Check, Complete, Resume};
        use PartitionPurgeState::{Active, Purged, Purging, Quarantined};
        match (phase, progress.state) {
            (Check, Active)
            | (Begin | Resume, Purging)
            | (Begin | Resume | Complete, Purged)
            | (Resume, Quarantined) => Ok(progress.state),
            _ => Err(WorkspaceAccessError::Malformed(
                "partition purge was not acknowledged".into(),
            )),
        }
    }
}

/// Only a typed retirement from the scoped plane constitutes a withdrawal.
/// A missing route, an old plane, or a malformed reply is an outage.
async fn require_current_partition(config: &CollabServiceConfig, org_id: &str, user_id: &str,
    version: Option<(u64, u64)>) -> Result<(), WorkspaceAccessError> {
    #[derive(Deserialize)]
    struct PartitionStatus { current: bool }
    let org = OrgId::parse(org_id)
        .map_err(|error| WorkspaceAccessError::InvalidTarget(error.to_string()))?;
    let endpoint = format!("{}/internal/v1/orgs/{}/execution/partition", config.base_url, org.as_str());
    let status: PartitionStatus = collab_client(&endpoint)?.post(endpoint)
        .bearer_auth(&config.credential)
        .json(&serde_json::json!({"ownerId":user_id,"version":version}))
        .send().await.and_then(|response| response.error_for_status())
        .map_err(|error| WorkspaceAccessError::Unreachable(error.to_string()))?
        .json().await.map_err(|error| WorkspaceAccessError::Unreachable(error.to_string()))?;
    if !status.current { return Err(WorkspaceAccessError::Upstream { status: 404 }); }
    Ok(())
}

/// [`standing_actions`] against an explicit config (tests point it at a local
/// server).
pub async fn standing_actions_with(
    config: &CollabServiceConfig,
    org_id: &str,
    workspace_id: Option<&str>,
    user_id: &str,
) -> Result<Vec<String>, WorkspaceAccessError> {
    let endpoint = match workspace_id {
        Some(workspace) => access_endpoint(&config.base_url, org_id, workspace, user_id)?,
        None => {
            let org = OrgId::parse(org_id)
                .map_err(|error| WorkspaceAccessError::InvalidTarget(error.to_string()))?;
            let user = UserId::parse(user_id)
                .map_err(|error| WorkspaceAccessError::InvalidTarget(error.to_string()))?;
            format!("{}/internal/v1/orgs/{}/access/{}", config.base_url, org.as_str(), user.as_str())
        }
    };
    let client = collab_client(&endpoint)?;
    let response = client
        .get(&endpoint)
        .bearer_auth(&config.credential)
        .header(reqwest::header::ACCEPT, "application/json")
        .send().await
        .map_err(|error| WorkspaceAccessError::Unreachable(error.to_string()))?;
    let status = response.status().as_u16();
    if !response.status().is_success() {
        // A suspended organization is the one 403 that names its cause; any
        // other refusal keeps its bare status.
        if status == 403 && refusal_code(response).await.as_deref() == Some("org_suspended") {
            return Err(WorkspaceAccessError::OrgSuspended);
        }
        return Err(WorkspaceAccessError::Upstream { status });
    }
    let body = response.bytes().await
        .map_err(|error| WorkspaceAccessError::Unreachable(error.to_string()))?;
    parse_standing_actions(&body)
}

/// The `code` of a refusal body, read within a small bound.
async fn refusal_code(mut response: reqwest::Response) -> Option<String> {
    #[derive(Deserialize)]
    struct Refusal { code: Option<String> }
    let mut body = Vec::new();
    while let Ok(Some(chunk)) = response.chunk().await {
        if body.len() + chunk.len() > 4096 { return None; }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice::<Refusal>(&body).ok()?.code
}

/// ADR-0253 §2: open the collaboration plane's standing-change stream after
/// `after` (`None`: from wherever the plane says to start, with a `resync`).
/// The stream is long-lived, so only connecting is bounded here; the reader
/// bounds silence itself.
pub async fn open_standing_changes(after: Option<i64>) -> Result<reqwest::Response, WorkspaceAccessError> {
    let config = CollabServiceConfig::from_env().ok_or(WorkspaceAccessError::NotConfigured)?;
    open_standing_changes_with(&config, after).await
}

pub async fn open_standing_changes_with(
    config: &CollabServiceConfig,
    after: Option<i64>,
) -> Result<reqwest::Response, WorkspaceAccessError> {
    let endpoint = match after {
        Some(after) => format!("{}/internal/v1/standing-changes?after={after}", config.base_url),
        None => format!("{}/internal/v1/standing-changes", config.base_url),
    };
    let client = cognia_net::proxy_config::managed_client(
        reqwest::Client::builder()
            .default_headers(host_headers()?)
            .connect_timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none()),
        &endpoint,
    )
    .map_err(|error| WorkspaceAccessError::Unreachable(error.to_string()))?;
    // Until the headers arrive; the body is bounded by the reader's silence
    // limit.
    let response = tokio::time::timeout(REQUEST_TIMEOUT, client
        .get(&endpoint)
        .bearer_auth(&config.credential)
        .header(reqwest::header::ACCEPT, "application/x-ndjson")
        .send())
        .await
        .map_err(|_| WorkspaceAccessError::Unreachable("no answer from the standing stream".into()))?
        .map_err(|error| WorkspaceAccessError::Unreachable(error.to_string()))?;
    match response.status().as_u16() {
        200..=299 => Ok(response),
        401 | 403 => Err(WorkspaceAccessError::Unauthorized),
        status => Err(WorkspaceAccessError::Upstream { status }),
    }
}

/// The org's members as the collaboration plane lists them: user id → name.
///
/// For the Host's per-person accounting (P6: the usage panel lists everyone
/// in the org, named), never for an authorization decision: standing goes
/// through [`standing_actions`].
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct OrgMembers {
    pub names: std::collections::BTreeMap<String, String>,
    /// The plane cut the list off at its bound; some members are missing.
    pub truncated: bool,
}

pub async fn org_members(org_id: &str) -> Result<OrgMembers, WorkspaceAccessError> {
    let config = CollabServiceConfig::from_env().ok_or(WorkspaceAccessError::NotConfigured)?;
    org_members_with(&config, org_id).await
}

async fn org_members_with(
    config: &CollabServiceConfig,
    org_id: &str,
) -> Result<OrgMembers, WorkspaceAccessError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Person { user_id: String, display_name: String }
    #[derive(Deserialize)]
    struct People { people: Vec<Person>, #[serde(default)] truncated: bool }
    let org = OrgId::parse(org_id)
        .map_err(|error| WorkspaceAccessError::InvalidTarget(error.to_string()))?;
    let endpoint = format!("{}/internal/v1/orgs/{}/people", config.base_url, org.as_str());
    let mut response = collab_client(&endpoint)?
        .get(&endpoint)
        .bearer_auth(&config.credential)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|error| WorkspaceAccessError::Unreachable(error.to_string()))?;
    let status = response.status().as_u16();
    if matches!(status, 401 | 403) {
        return Err(WorkspaceAccessError::Unauthorized);
    }
    if !(200..300).contains(&status) {
        return Err(WorkspaceAccessError::Upstream { status });
    }
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| WorkspaceAccessError::Unreachable(error.to_string()))?
    {
        // 5 000 members at a bounded name length fit well inside this.
        if body.len().saturating_add(chunk.len()) > 4 * 1024 * 1024 {
            return Err(WorkspaceAccessError::Malformed("people response is too large".into()));
        }
        body.extend_from_slice(&chunk);
    }
    let people: People = serde_json::from_slice(&body)
        .map_err(|error| WorkspaceAccessError::Malformed(error.to_string()))?;
    // An id the plane could not have issued is a fault, not a person to list.
    Ok(OrgMembers {
        names: people
            .people
            .into_iter()
            .filter(|person| UserId::is_valid(&person.user_id))
            .map(|person| (person.user_id, person.display_name))
            .collect(),
        truncated: people.truncated,
    })
}

fn parse_standing_actions(body: &[u8]) -> Result<Vec<String>, WorkspaceAccessError> {
    #[derive(Deserialize)]
    struct Standing { actions: Vec<String> }
    serde_json::from_slice::<Standing>(body).map(|standing| standing.actions)
        .map_err(|error| WorkspaceAccessError::Malformed(error.to_string()))
}

/// Who may approve a repository-declared runtime environment (ADR-0182).
///
/// The bar is the plane's `environment.manage` action, read from the preset
/// it published for this person in this workspace rather than re-derived from
/// the capability: `environment.manage` is Manage **and not a guest**, so a
/// person who holds a Maintainer seat without Org membership may not approve,
/// exactly as the plane's own governance refuses them. Re-deriving it
/// here from `access.capability` was the second rule that let them through.
///
/// `host_owner` is the case the collaboration plane cannot see: on a
/// single-tenant Host the owner principal is the authority, and there may be
/// no plane at all.
pub fn may_approve_environment(standing: Option<&WorkspaceStanding>, host_owner: bool) -> bool {
    host_owner || standing.is_some_and(|standing| standing.allows(Action::EnvironmentManage))
}

// ---------------------------------------------------------------------------
// Authority checks the companion's arms and relays share
// ---------------------------------------------------------------------------

/// Revalidate the paired-device control grant on non-RPC streams such as the
/// managed IDE relay. Revocation therefore closes authority immediately rather
/// than only when a new code-server session is requested.
pub fn device_can_control(device_id: &str) -> bool {
    let Some(store) = super::security_store::security_store() else {
        return false;
    };
    device_can_control_in(&store, device_id)
}

/// The control grant is every capability [`GrantKind::Control`] maps to, not
/// only `workspace.write` (ADR-0253 G23): a device whose grant was partly
/// revoked no longer steers sessions.
///
/// [`GrantKind::Control`]: cognia_companion_security::device_grants::GrantKind::Control
fn device_can_control_in(store: &super::security_store::SecurityStore, device_id: &str) -> bool {
    let Ok(Some(tenant_id)) = store.active_device_tenant(device_id) else {
        return false;
    };
    cognia_companion_security::device_grants::GrantKind::Control
        .capabilities()
        .iter()
        .all(|capability| store.has_capability(&tenant_id, device_id, capability).unwrap_or(false))
}

/// The Host's own owner principal.
///
/// A single-tenant deployment has exactly one person behind it: pairing is
/// owner-driven and the environment write arms additionally require the
/// remote-control capability, so an authenticated caller on such a Host *is*
/// the owner. A multi-tenant Host has no owner principal — several tenants
/// share it, and only the collaboration plane can tell them apart.
pub fn host_owner() -> bool {
    deployment_mode() != DeploymentMode::MultiTenant
}

/// Who the caller is, as the collaboration plane knows them.
pub fn acting_person(
    name: &str,
    local_account_id: Option<&str>,
) -> Result<crate::host_identity::HostPerson, (StatusCode, Json<RpcError>)> {
    let unknown = |detail: String| {
        (
            StatusCode::FORBIDDEN,
            Json(RpcError::new(
                "approval_authority_unknown_person",
                format!("{name}: {detail}"),
            )),
        )
    };
    let namespace = match local_account_id {
        Some(id) if !id.trim().is_empty() => id.trim().to_string(),
        _ => {
            crate::host_identity::current()
                .map_err(|error| {
                    unknown(format!(
                        "this host has no account binding to act as: {error}"
                    ))
                })?
                .local_account_namespace
        }
    };
    crate::host_identity::person(&namespace)
        .map_err(|error| unknown(format!("no person is recorded for this account: {error}")))
}

/// Refuse unless the caller may approve for `workspace_id`.
///
/// On a multi-tenant Host this is a round trip to the collaboration plane, and
/// every way it can fail is a refusal — never an assumption of access. The
/// codes come from this module so a UI can tell
/// "you are not a maintainer" from "the plane is down".
pub async fn require_approval_authority(
    name: &str,
    workspace_id: &str,
    local_account_id: Option<&str>,
) -> Result<ApprovalAuthority, (StatusCode, Json<RpcError>)> {
    require_environment_authority(name, workspace_id, local_account_id, true).await
}

pub async fn require_environment_authority(
    name: &str,
    workspace_id: &str,
    local_account_id: Option<&str>,
    manage: bool,
) -> Result<ApprovalAuthority, (StatusCode, Json<RpcError>)> {
    if host_owner() {
        return Ok(ApprovalAuthority::HostOwner);
    }
    let person = acting_person(name, local_account_id)?;
    let (org_id, user_id) = match (
        person.canonical_org_id.or(person.org_id),
        person.canonical_user_id.or(person.user_id),
    ) {
        (Some(org), Some(user)) => (org, user),
        _ => {
            return Err((
                StatusCode::FORBIDDEN,
                Json(RpcError::new(
                    "approval_authority_unknown_person",
                    format!(
                        "{name}: this account is not signed in to a collaboration \
                         organization, so no approval authority can be established"
                    ),
                )),
            ))
        }
    };
    let standing = workspace_access(&org_id, workspace_id, &user_id)
        .await
        .map_err(|error| {
            (
                StatusCode::FORBIDDEN,
                Json(RpcError::new(error.code(), format!("{name}: {error}"))),
            )
        })?;
    // Reading an environment's records is `workspace.read` from the same
    // preset; changing or approving one is `environment.manage`.
    if !(may_approve_environment(Some(&standing), false)
        || (!manage && standing.allows(Action::WorkspaceRead)))
    {
        return Err((
            StatusCode::FORBIDDEN,
            Json(RpcError::new(
                "approval_authority_insufficient",
                format!(
                    "{name}: approving a runtime environment needs workspace management \
                     as an organization member"
                ),
            )),
        ));
    }
    Ok(ApprovalAuthority::WorkspaceMaintainer)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommittedPlacement {
    pub permit_id: String,
    pub host_id: String,
    pub request_digest: String,
}

async fn capacity_request(binding: &cognia_external_agent::spawn_authority::PlacementBinding,
    op: &str, body: serde_json::Value) -> Result<reqwest::Response, &'static str> {
    let config = CollabServiceConfig::from_env().ok_or("execution_authority_unavailable")?;
    let org = OrgId::parse(&binding.org_id).map_err(|_| "invalid_org_id")?;
    let endpoint = format!("{}/internal/v1/orgs/{}/execution/{}", config.base_url, org.as_str(), op);
    let response = collab_client(&endpoint).map_err(|_| "execution_authority_unavailable")?
        .post(endpoint).bearer_auth(config.credential).json(&body).send().await
        .map_err(|_| "execution_authority_unavailable")?;
    match response.status().as_u16() {
        200..=299 => Ok(response),
        409 => Err("execution_capacity_conflict"),
        403 => Err("execution_standing_changed"),
        _ => Err("execution_authority_unavailable"),
    }
}

pub(crate) async fn run_grant(
    binding: &cognia_external_agent::spawn_authority::PlacementBinding,
    recipient: &str, device: &str, action: cognia_tenant_auth::private_actions::PrivateAction,
) -> Option<cognia_tenant_auth::private_actions::ExplicitResourceGrant> {
    let config = CollabServiceConfig::from_env()?;
    let org = OrgId::parse(&binding.org_id).ok()?;
    let endpoint = format!("{}/internal/v1/orgs/{}/run-grants", config.base_url, org.as_str());
    let response = collab_client(&endpoint).ok()?.post(endpoint).bearer_auth(config.credential)
        .json(&serde_json::json!({"operation":"check","runId":binding.run_id,
            "ownerId":binding.actor_user_id,"recipientId":recipient,"deviceId":device,"action":action}))
        .send().await.ok()?.error_for_status().ok()?;
    let grant: cognia_tenant_auth::private_actions::ExplicitResourceGrant = response.json().await.ok()?;
    (grant.issuer_user_id == binding.actor_user_id && grant.resource_generation > 0).then_some(grant)
}

pub(crate) async fn reserve_execution(binding: &cognia_external_agent::spawn_authority::PlacementBinding,
    charge: &cognia_external_agent::spawn_authority::ExecutionCharge) -> Result<CommittedPlacement, &'static str> {
    let partition = crate::person_partition::PersonPartition::new(binding.org_id.clone(), binding.actor_user_id.clone());
    let personal = crate::host_surface_gate::person_execution_owner(binding).is_some();
    let version = cognia_external_agent::person_workspace::person_volume_generation(&partition.local_account_id);
    if personal && version.is_none() { return Err("person_partition_unavailable"); }
    let workspace = (!personal).then_some(&binding.workspace_id);
    let response = capacity_request(binding, "commit", serde_json::json!({
        "ownerId":binding.actor_user_id, "workspaceId":workspace, "partitionId":partition.local_account_id,
        "version":version, "operationId":binding.run_id, "requestDigest":binding.scratch_path(), "charge":charge,
    })).await?;
    response.json().await.map_err(|_| "execution_authority_malformed")
}

pub async fn settle_execution(binding: cognia_external_agent::spawn_authority::PlacementBinding) -> Result<(), &'static str> {
    let response = capacity_request(&binding, "release", serde_json::json!({
        "ownerId":binding.actor_user_id, "operationId":binding.run_id, "requestDigest":binding.scratch_path(),
    })).await?;
    let receipt: serde_json::Value = response.json().await.map_err(|_| "execution_authority_malformed")?;
    if receipt.get("settled").and_then(serde_json::Value::as_bool) != Some(true) {
        return Err("execution_authority_malformed");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use cognia_tenant_auth::membership::{resolve_workspace_access, WorkspaceAccessVia};
    use cognia_tenant_auth::{OrgRole, WorkspaceRole};

    const ORG: &str = "org_acme";
    const USER: &str = "usr_alice";

    #[tokio::test]
    async fn partition_purge_requires_the_confirmed_generation_before_completion() {
        use wiremock::{
            matchers::{body_json, header, method, path},
            Mock, MockServer, ResponseTemplate,
        };
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .unwrap();
        let server = MockServer::start().await;
        let config =
            CollabServiceConfig::from_parts(Some(server.uri()), Some("host-credential".into()))
                .unwrap();
        let person = crate::person_partition::PersonPartition::new(ORG.into(), USER.into());
        use PartitionPurgePhase::{Begin, Check, Complete, Resume};
        use PartitionPurgeState::{Active, Purged, Purging, Quarantined};
        for (phase, name, state, status, expected) in [
            (Check, "check", "active", 200, Some(Active)),
            (Check, "check", "active", 409, None),
            (Check, "check", "purging", 200, None),
            (Check, "check", "purged", 200, None),
            (Check, "check", "quarantined", 200, None),
            (Begin, "begin", "purging", 200, Some(Purging)),
            (Begin, "begin", "purged", 200, Some(Purged)),
            (Begin, "begin", "active", 200, None),
            (Begin, "begin", "quarantined", 200, None),
            (Begin, "begin", "purging", 409, None),
            (Resume, "resume", "purging", 200, Some(Purging)),
            (Resume, "resume", "purged", 200, Some(Purged)),
            (Resume, "resume", "quarantined", 200, Some(Quarantined)),
            (Resume, "resume", "quarantined", 403, None),
            (Resume, "resume", "unknown", 200, None),
            (Resume, "resume", "active", 200, None),
            (Complete, "complete", "purging", 200, None),
            (Complete, "complete", "quarantined", 200, None),
            (Complete, "complete", "purged", 403, None),
            (Complete, "complete", "purged", 200, Some(Purged)),
        ] {
            let scoped = Mock::given(method("POST"))
                .and(path("/internal/v1/orgs/org_acme/execution/partition/purge"))
                .and(header("authorization", "Bearer host-credential"))
                .and(body_json(serde_json::json!({
                    "ownerId":USER, "version":[3,7], "phase":name
                })))
                .respond_with(
                    ResponseTemplate::new(status).set_body_json(serde_json::json!({"state":state})),
                )
                .expect(1)
                .mount_as_scoped(&server)
                .await;
            let result = config.purge_partition(&person, (3, 7), phase).await;
            assert_eq!(result.as_ref().ok().copied(), expected, "{name} {state} {status}");
            if status == 409 {
                assert!(matches!(result, Err(WorkspaceAccessError::Upstream { status: 409 })));
            }
            drop(scoped);
        }
    }

    #[tokio::test]
    async fn org_members_list_the_plane_answer_and_drop_malformed_ids() {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .unwrap();
        use wiremock::{
            matchers::{header, method, path},
            Mock, MockServer, ResponseTemplate,
        };
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/internal/v1/orgs/org_acme/people"))
            .and(header("authorization", "Bearer host-credential"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "people": [
                    { "userId": USER, "displayName": "Alice" },
                    { "userId": "../usr_mallory", "displayName": "Not an id" },
                ],
                "truncated": true
            })))
            .expect(1)
            .mount(&server)
            .await;
        let config =
            CollabServiceConfig::from_parts(Some(server.uri()), Some("host-credential".into()))
                .unwrap();
        assert_eq!(
            org_members_with(&config, ORG).await.unwrap(),
            OrgMembers {
                names: std::collections::BTreeMap::from([(USER.to_string(), "Alice".to_string())]),
                truncated: true,
            }
        );
        // An org id the plane could not have issued never leaves the Host.
        assert!(matches!(
            org_members_with(&config, "../org_acme").await,
            Err(WorkspaceAccessError::InvalidTarget(_))
        ));
    }

    #[tokio::test]
    async fn org_members_refuse_a_credential_the_plane_rejects_or_an_upstream_failure() {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .unwrap();
        use wiremock::{matchers::path, Mock, MockServer, ResponseTemplate};
        for (status, expected) in [(401, "unauthorized"), (403, "unauthorized"), (502, "upstream")] {
            let server = MockServer::start().await;
            Mock::given(path("/internal/v1/orgs/org_acme/people"))
                .respond_with(ResponseTemplate::new(status))
                .mount(&server)
                .await;
            let config =
                CollabServiceConfig::from_parts(Some(server.uri()), Some("host-credential".into()))
                    .unwrap();
            let error = org_members_with(&config, ORG).await.unwrap_err();
            match expected {
                "unauthorized" => assert!(matches!(error, WorkspaceAccessError::Unauthorized)),
                _ => assert!(matches!(error, WorkspaceAccessError::Upstream { status: 502 })),
            }
        }
    }

    /// A credential for one Host counts only beside that Host's id.
    #[tokio::test]
    async fn every_request_to_the_plane_names_this_host() {
        use wiremock::{matchers::header, Mock, MockServer, ResponseTemplate};
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .unwrap();
        let server = MockServer::start().await;
        Mock::given(header("x-cognia-host-id", "host-bj-01"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "userId": USER, "orgId": ORG, "subject":"oidc-person", "organizationId":"logto-org"
            })))
            .expect(2)
            .mount(&server)
            .await;
        let config =
            CollabServiceConfig::from_parts(Some(server.uri()), Some("host-credential".into()))
                .unwrap();
        std::env::set_var("COGNIA_DEPLOYMENT_ID", "host-bj-01");
        let person =
            resolve_oidc_device_person_with(&config, "person-token", "logto-org", "oidc-person")
                .await;
        let stream = open_standing_changes_with(&config, None).await;
        std::env::remove_var("COGNIA_DEPLOYMENT_ID");
        person.unwrap();
        stream.unwrap();
    }

    #[tokio::test]
    async fn resolved_identity_registers_a_device_without_a_local_profile() {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .unwrap();
        use wiremock::{
            matchers::{body_json, header, method, path},
            Mock, MockServer, ResponseTemplate,
        };
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/internal/v1/device-person"))
            .and(header("authorization", "Bearer host-credential"))
            .and(body_json(serde_json::json!({"accessToken":"person-token"})))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "userId": USER, "orgId": ORG, "subject":"oidc-person", "organizationId":"logto-org"
            })))
            .expect(1)
            .mount(&server)
            .await;
        let config =
            CollabServiceConfig::from_parts(Some(server.uri()), Some("host-credential".into()))
                .unwrap();
        let person =
            resolve_oidc_device_person_with(&config, "person-token", "logto-org", "oidc-person")
                .await
                .unwrap();
        let store = crate::security_store::SecurityStore::in_memory().unwrap();
        let challenge = store.issue_challenge("logto-org", 100, 60).unwrap();
        store
            .register_oidc_device(
                "logto-org",
                "oidc-person",
                &person,
                &challenge.id,
                &challenge.nonce,
                "web",
                "Web",
                "pem",
                "thumb",
                "member",
                101,
            )
            .unwrap();
        assert_eq!(
            store.active_oidc_device_person("logto-org", "web").unwrap(),
            Some(person)
        );
        assert_eq!(
            store.device_user("logto-org", "web").unwrap().as_deref(),
            Some(USER)
        );
        assert!(!store
            .has_capability("logto-org", "web", "host.admin")
            .unwrap());
    }

    #[tokio::test]
    async fn identity_lookup_refuses_mismatch_malformed_status_and_redirect() {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .unwrap();
        use wiremock::{matchers::path, Mock, MockServer, ResponseTemplate};
        let good = serde_json::json!({"userId":USER,"orgId":ORG,"subject":"subject","organizationId":"lorg"});
        let mut bodies = vec![
            serde_json::json!({}),
            good.clone(),
            good.clone(),
            good.clone(),
        ];
        bodies[1]["subject"] = "another".into();
        bodies[2]["organizationId"] = "other-org".into();
        bodies[3]["userId"] = "not-an-id".into();
        for body in bodies {
            let server = MockServer::start().await;
            Mock::given(path("/internal/v1/device-person"))
                .respond_with(ResponseTemplate::new(200).set_body_json(body))
                .mount(&server)
                .await;
            let config =
                CollabServiceConfig::from_parts(Some(server.uri()), Some("host".into())).unwrap();
            assert!(
                resolve_oidc_device_person_with(&config, "token", "lorg", "subject")
                    .await
                    .is_err()
            );
        }
        for status in [301, 401, 403, 404, 503] {
            let server = MockServer::start().await;
            Mock::given(path("/internal/v1/device-person"))
                .respond_with(
                    ResponseTemplate::new(status)
                        .insert_header("location", format!("{}/redirected", server.uri())),
                )
                .mount(&server)
                .await;
            let config =
                CollabServiceConfig::from_parts(Some(server.uri()), Some("host".into())).unwrap();
            assert!(
                resolve_oidc_device_person_with(&config, "token", "lorg", "subject")
                    .await
                    .is_err()
            );
            assert_eq!(server.received_requests().await.unwrap().len(), 1);
        }
        let server = MockServer::start().await;
        Mock::given(path("/internal/v1/device-person"))
            .respond_with(ResponseTemplate::new(200).set_body_string("x".repeat(256 * 1024 + 1)))
            .mount(&server)
            .await;
        let config =
            CollabServiceConfig::from_parts(Some(server.uri()), Some("host".into())).unwrap();
        assert!(matches!(
            resolve_oidc_device_person_with(&config, "token", "lorg", "subject").await,
            Err(WorkspaceAccessError::Malformed(_))
        ));
    }

    #[tokio::test]
    async fn identity_lookup_distinguishes_host_credentials_from_person_denials() {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .unwrap();
        use wiremock::{matchers::path, Mock, MockServer, ResponseTemplate};
        for (status, code, unlinked) in [
            (401, "host_service_credential_invalid", false),
            (403, "host_service_credential_scope", false),
            (401, "oidc_authentication_failed", true),
            (403, "oidc_identity_unlinked", true),
        ] {
            let server = MockServer::start().await;
            Mock::given(path("/internal/v1/device-person"))
                .respond_with(
                    ResponseTemplate::new(status).set_body_json(serde_json::json!({"code":code})),
                )
                .mount(&server)
                .await;
            let config =
                CollabServiceConfig::from_parts(Some(server.uri()), Some("host".into())).unwrap();
            let error = resolve_oidc_device_person_with(&config, "token", "lorg", "subject")
                .await
                .unwrap_err();
            assert_eq!(
                matches!(error, WorkspaceAccessError::IdentityUnlinked),
                unlinked
            );
        }
    }

    #[test]
    fn admission_actions_fail_closed_on_missing_or_malformed_standing() {
        assert_eq!(parse_standing_actions(br#"{"actions":["execution.request"]}"#).unwrap(), vec!["execution.request"]);
        assert!(parse_standing_actions(br#"{"actions":[]}"#).unwrap().is_empty());
        for body in [b"{}".as_slice(), b"null", br#"{"actions":[true]}"#, b"not json"] {
            assert!(parse_standing_actions(body).is_err());
        }
    }

    #[tokio::test]
    async fn adr0253_a_suspended_organization_is_its_own_refusal() {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .unwrap();
        use wiremock::{matchers::path, Mock, MockServer, ResponseTemplate};
        let cases = [
            (403, serde_json::json!({"error":"org_suspended","code":"org_suspended"}), "suspended"),
            (403, serde_json::json!({"error":"forbidden"}), "403"),
            // The Host's credential does not cover the organization.
            (403, serde_json::json!({"error":"credential_scope"}), "403"),
            (404, serde_json::json!({"code":"org_suspended"}), "404"),
        ];
        for (status, body, expected) in cases {
            let server = MockServer::start().await;
            Mock::given(path("/internal/v1/orgs/org_acme/access/usr_alice"))
                .respond_with(ResponseTemplate::new(status).set_body_json(body))
                .mount(&server)
                .await;
            let config =
                CollabServiceConfig::from_parts(Some(server.uri()), Some("host-credential".into()))
                    .unwrap();
            let error = standing_actions_with(&config, ORG, None, USER).await.unwrap_err();
            match expected {
                "suspended" => {
                    assert!(matches!(error, WorkspaceAccessError::OrgSuspended));
                    assert_eq!(error.code(), "org_suspended");
                }
                "403" => assert!(matches!(error, WorkspaceAccessError::Upstream { status: 403 })),
                _ => assert!(matches!(error, WorkspaceAccessError::Upstream { status: 404 })),
            }
        }
    }

    #[tokio::test]
    async fn adr0253_the_standing_stream_presents_the_host_credential_and_its_cursor() {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .unwrap();
        use wiremock::{
            matchers::{header, method, path, query_param},
            Mock, MockServer, ResponseTemplate,
        };
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/internal/v1/standing-changes"))
            .and(query_param("after", "41"))
            .and(header("authorization", "Bearer host-credential"))
            .respond_with(ResponseTemplate::new(200).set_body_string("{\"type\":\"heartbeat\",\"seq\":41}\n"))
            .expect(1)
            .mount(&server)
            .await;
        let config =
            CollabServiceConfig::from_parts(Some(server.uri()), Some("host-credential".into()))
                .unwrap();
        let body = open_standing_changes_with(&config, Some(41)).await.unwrap().text().await.unwrap();
        assert_eq!(body, "{\"type\":\"heartbeat\",\"seq\":41}\n");
        for (status, unauthorized) in [(401, true), (403, true), (503, false)] {
            let server = MockServer::start().await;
            Mock::given(path("/internal/v1/standing-changes"))
                .respond_with(ResponseTemplate::new(status))
                .mount(&server)
                .await;
            let config =
                CollabServiceConfig::from_parts(Some(server.uri()), Some("host-credential".into()))
                    .unwrap();
            let error = open_standing_changes_with(&config, None).await.unwrap_err();
            assert_eq!(matches!(error, WorkspaceAccessError::Unauthorized), unauthorized, "{status}");
        }
    }

    #[test]
    fn adr0253_control_means_every_capability_of_the_control_grant() {
        use cognia_companion_security::device_grants::GrantKind;
        let store = crate::security_store::SecurityStore::in_memory().unwrap();
        let person = crate::security_store::VerifiedDevicePerson {
            org_id: OrgId::parse(ORG).unwrap(),
            user_id: UserId::parse(USER).unwrap(),
        };
        let challenge = store.issue_challenge("tenant-g23", 100, 60).unwrap();
        store
            .register_oidc_device("tenant-g23", "subject", &person, &challenge.id, &challenge.nonce,
                "g23-device", "Web", "pem", "thumb", "member", 101)
            .unwrap();
        let control: Vec<String> =
            GrantKind::Control.capabilities().iter().map(|capability| capability.to_string()).collect();
        store.replace_device_capabilities("tenant-g23", "owner", "g23-device", &control, 102).unwrap();
        assert!(device_can_control_in(&store, "g23-device"));
        // `workspace.write` alone used to pass; any missing part of the grant
        // now refuses.
        for missing in &control {
            let partial: Vec<String> = control.iter().filter(|c| *c != missing).cloned().collect();
            store.replace_device_capabilities("tenant-g23", "owner", "g23-device", &partial, 103).unwrap();
            assert!(!device_can_control_in(&store, "g23-device"), "without {missing}");
        }
        assert!(!device_can_control_in(&store, "unknown-device"));
    }

    fn config() -> CollabServiceConfig {
        CollabServiceConfig::from_parts(
            Some("https://collab.example.com/".into()),
            Some("secret".into()),
        )
        .expect("both halves present")
    }

    #[test]
    fn both_halves_of_the_configuration_are_required() {
        assert!(CollabServiceConfig::from_parts(Some("https://c".into()), None).is_none());
        assert!(CollabServiceConfig::from_parts(None, Some("s".into())).is_none());
        assert!(CollabServiceConfig::from_parts(Some("  ".into()), Some("s".into())).is_none());
        // The trailing slash is dropped once, here, so no endpoint doubles it.
        assert_eq!(config().base_url, "https://collab.example.com");
    }

    #[test]
    fn the_credential_never_reaches_a_debug_line() {
        let rendered = format!("{:?}", config());
        assert!(!rendered.contains("secret"), "{rendered}");
        assert!(rendered.contains("collab.example.com"), "{rendered}");
    }

    #[test]
    fn the_endpoint_names_the_person_being_asked_about() {
        assert_eq!(
            access_endpoint("https://collab.example.com", ORG, "proj-1", USER).unwrap(),
            "https://collab.example.com/internal/v1/orgs/org_acme/workspaces/proj-1/access/usr_alice"
        );
    }

    #[test]
    fn an_id_that_could_leave_its_path_segment_is_refused() {
        for (org, workspace, user) in [
            (ORG, "../../v1/orgs", USER),
            (ORG, "proj/1", USER),
            (ORG, "", USER),
            (ORG, ".", USER),
            ("org_acme/../other", "proj-1", USER),
            (ORG, "proj-1", "usr_alice/../bob"),
            // Not an id this plane issues at all.
            ("acme", "proj-1", USER),
            (ORG, "proj-1", "alice"),
        ] {
            let error = access_endpoint("https://collab.example.com", org, workspace, user)
                .expect_err("{workspace} must not reach a request");
            assert_eq!(error.code(), "approval_authority_invalid_target");
        }
    }

    #[test]
    fn a_missing_access_key_reads_as_no_access_but_missing_actions_are_unreadable() {
        let empty = parse_workspace_standing(br#"{"actions":[]}"#).unwrap();
        assert_eq!(empty.access, None);
        assert!(empty.actions.is_empty());
        assert_eq!(
            parse_workspace_standing(br#"{"access":null,"actions":[]}"#).unwrap().access,
            None
        );
        let standing = parse_workspace_standing(
            br#"{"access":{"role":"maintainer","capability":"manage","via":"org-admin","guest":false},
                "orgRole":"admin","actions":["workspace.read","environment.manage","a.future.action"],
                "features":[]}"#,
        )
        .unwrap();
        let access = standing.access.expect("an access object");
        assert_eq!(access.role, WorkspaceRole::Maintainer);
        assert_eq!(access.capability, cognia_tenant_auth::WorkspaceCapability::Manage);
        assert_eq!(access.via, WorkspaceAccessVia::OrgAdmin);
        // An action this build does not know is carried, not a parse failure.
        assert!(standing.allows(Action::EnvironmentManage));
        assert!(!standing.allows(Action::CredentialManage));
        // A body that is not the shape this endpoint answers with is a
        // refusal, never an empty preset that would read as "no" — and an
        // answer without its preset is not that shape.
        for body in [&b"not json"[..], b"{}", br#"{"access":null}"#] {
            assert_eq!(
                parse_workspace_standing(body).unwrap_err().code(),
                "approval_authority_unavailable",
                "{}",
                String::from_utf8_lossy(body)
            );
        }
    }

    /// The standing the plane's internal access route publishes for these two
    /// memberships (`internal_workspace_access`: `resolve_workspace_access` +
    /// `actions_for`).
    fn published(org: Option<OrgRole>, workspace: Option<WorkspaceRole>) -> WorkspaceStanding {
        let actions = cognia_tenant_auth::actions::actions_for(org, workspace)
            .into_iter()
            .map(|action| match serde_json::to_value(action).unwrap() {
                serde_json::Value::String(wire) => wire,
                other => panic!("an action serializes as a string, got {other}"),
            })
            .collect();
        WorkspaceStanding { access: resolve_workspace_access(org, workspace), actions }
    }

    /// The deny path is the point of this module: everyone below Maintainer
    /// is refused, including an ordinary Org member who happens to be in the
    /// workspace — and a guest holding a Maintainer seat, whom the plane's
    /// `environment.manage` excludes.
    #[test]
    fn only_workspace_management_or_the_host_owner_may_approve() {
        for (org, workspace) in [
            (Some(OrgRole::Owner), None),
            (Some(OrgRole::Admin), None),
            (Some(OrgRole::Member), Some(WorkspaceRole::Maintainer)),
        ] {
            assert!(
                may_approve_environment(Some(&published(org, workspace)), false),
                "{org:?}/{workspace:?}"
            );
        }
        for (org, workspace) in [
            (None, Some(WorkspaceRole::Maintainer)),
            (Some(OrgRole::Member), Some(WorkspaceRole::Member)),
            (Some(OrgRole::Member), Some(WorkspaceRole::Viewer)),
            (None, Some(WorkspaceRole::Member)),
            (Some(OrgRole::Member), None),
            (None, None),
        ] {
            assert!(
                !may_approve_environment(Some(&published(org, workspace)), false),
                "{org:?}/{workspace:?}"
            );
        }
        // No plane, no access — the single-tenant Host's owner principal.
        assert!(may_approve_environment(None, true));
        assert!(!may_approve_environment(None, false));
    }

    /// The preset is the authority, not the capability beside it: a guest
    /// Maintainer's access reads `manage`, and the Host still refuses because
    /// the plane did not publish `environment.manage` for them.
    #[test]
    fn a_guest_maintainer_seat_reads_manage_but_may_not_approve() {
        let guest = published(None, Some(WorkspaceRole::Maintainer));
        let access = guest.access.expect("a guest maintainer has access");
        assert!(access.guest);
        assert!(access.allows(cognia_tenant_auth::WorkspaceCapability::Manage));
        assert!(!guest.allows(Action::EnvironmentManage));
        assert!(!may_approve_environment(Some(&guest), false));
        // Reading an environment's records stays open to them.
        assert!(guest.allows(Action::WorkspaceRead));
    }

    /// `workspace_access` reads the process environment, which every other
    /// test in this binary also reads; the refusal is asserted through the
    /// same constructor it uses rather than by mutating that environment.
    #[test]
    fn an_unconfigured_host_refuses_instead_of_guessing() {
        assert!(CollabServiceConfig::from_parts(None, None).is_none());
        assert_eq!(
            WorkspaceAccessError::NotConfigured.code(),
            "approval_authority_unconfigured"
        );
    }
}
