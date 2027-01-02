//! Storage for the collaboration plane.
//!
//! Two implementations behind one trait, matching
//! `crates/cognia-ops-controller/src/store.rs`:
//!
//! - [`InMemoryStore`] — what the route tests run against.
//! - [`PgStore`] — production, and the only one that enforces row-level
//!   security.
//!
//! # The honest limitation of this split
//!
//! Tests exercise `InMemoryStore`, so they prove the *routes* and the
//! authorization chain but not the RLS policies, which live in Postgres and
//! only run under `PgStore`. `InMemoryStore` therefore filters by `org_id` in
//! Rust — deliberately duplicating what RLS does — so that a route which
//! forgets to scope a query fails a test rather than passing one and leaking in
//! production. That is a mitigation, not a substitute: the policies themselves
//! need a live database, the way `cognia-services/services/diagnostic-server` proves its own
//! through `compose-e2e`.

use std::collections::HashMap;
use std::sync::Arc;

use async_trait::async_trait;
use cognia_tenant_auth::rls::SET_TENANT_SQL;
pub mod access;
pub mod directory;
pub mod execution;
pub mod member_desktops;
pub mod resources;
pub mod reviews;
use cognia_tenant_auth::{OrgRole, WorkspaceRole};
use deadpool_postgres::{ManagerConfig, Pool, RecyclingMethod};
use parking_lot::RwLock;
use rustls::{ClientConfig, RootCertStore};
use tokio_postgres::Config;
use tokio_postgres_rustls::MakeRustlsConnect;

use crate::auth::{authorize_org_role_mutation, authorize_workspace_role_mutation};
use crate::rollout::{FeatureKey, FeaturePolicy};

use crate::model::{
    ActorError, CollabActor, Issue, IssueEvent, IssuePriority, IssueStatus, Plan, PlanStatus,
    PlanStep, PlanStepKind, PlanStepStatus, Run, RunArtifact, RunKind, RunStatus,
};

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("feature unavailable: {0:?}")]
    FeatureUnavailable(crate::rollout::FeatureDecision),
    #[error("not found")]
    NotFound,
    #[error("forbidden")]
    Forbidden,
    #[error("stored row is unreadable: {0}")]
    Corrupt(String),
    #[error("database error: {0}")]
    Database(String),
    #[error("revision conflict")]
    Conflict(serde_json::Value),
    /// A stale write clashed on these fields (ADR-0208). `current` is the whole
    /// record, as `Conflict` carries; `fields` names each clash.
    #[error("field conflict")]
    FieldConflict {
        current: serde_json::Value,
        fields: serde_json::Value,
    },
    #[error("the last active organization owner cannot be removed or downgraded")]
    LastOwner,
    #[error("ownership_conflict")]
    OwnershipConflict,
    #[error("invitation is expired, revoked, or already redeemed")]
    InvitationUnavailable,
    #[error("authorization policy rejected the mutation: {0}")]
    Policy(String),
    #[error("the deployment bootstrap credential was already used")]
    BootstrapCredentialConsumed,
    /// ADR-0253 §4: the deployment operator suspended this organization.
    #[error("org_suspended")]
    OrgSuspended,
    /// A membership rule refused the change as stated; the code names which
    /// (`last_maintainer`, `successor_ineligible`). Answered as 409 with the
    /// code in `reason`, so a client can say what to do next.
    #[error("{0}")]
    Refused(&'static str),
}

impl From<ActorError> for StoreError {
    fn from(error: ActorError) -> Self {
        Self::Corrupt(error.to_string())
    }
}

/// One person's standing in one org, as the store can see it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Membership {
    pub org_role: Option<OrgRole>,
    pub workspace_role: Option<WorkspaceRole>,
}

/// A workspace as the plane knows it — ADR-0149 §6.
///
/// Thin on purpose: roots, trust and provisioning stay local, because they
/// describe one machine's relationship to a checkout and a client acting on
/// somebody else's paths is not a feature.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    /// The local `projectId`, unchanged — ADR-0149 §1 froze that on purpose.
    pub id: String,
    pub org_id: String,
    pub name: String,
    pub created_at: i64,
    pub updated_at: i64,
    /// `active`, `archived` (read-only) or `retired` (read-only until
    /// `purge_after`, then purged).
    pub state: WorkspaceState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retired_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub purge_after: Option<i64>,
    /// How long after it is retired this server purges it, whatever its state:
    /// what a client tells before asking for it.
    pub retire_grace_ms: i64,
}

/// Where a shared workspace stands. Anything but `active` refuses
/// writes to its content; its seats can still be removed or left.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkspaceState {
    Active,
    Archived,
    Retired,
}

impl WorkspaceState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Archived => "archived",
            Self::Retired => "retired",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, StoreError> {
        match raw {
            "active" => Ok(Self::Active),
            "archived" => Ok(Self::Archived),
            "retired" => Ok(Self::Retired),
            other => Err(StoreError::Corrupt(format!("workspace state {other:?}"))),
        }
    }

    /// The refusal a write to a workspace in this state gets, if any.
    pub fn write_refusal(self) -> Option<StoreError> {
        match self {
            Self::Active => None,
            Self::Archived => Some(StoreError::Refused("workspace_archived")),
            Self::Retired => Some(StoreError::Refused("workspace_retired")),
        }
    }
}

/// How long a retired workspace stays readable before its content is purged.
pub const RETIRE_GRACE_MS: i64 = 30 * 86_400_000;

/// A rename and/or a state change asked of a workspace.
#[derive(Debug, Clone)]
pub struct WorkspaceChange {
    /// The `updated_at` of the workspace the change was decided on.
    pub expected_updated_at: i64,
    pub name: Option<String>,
    pub state: Option<WorkspaceState>,
}

/// Apply a change, returning the workspace as it would be and the
/// audit actions it is. A workspace changed since it was read is a conflict
/// with what it is now. Archive from active; retire from active or archived
/// (`purge_after` = now + [`RETIRE_GRACE_MS`]); restore from either before
/// the purge, a retired one also to the archive it was retired from. A rename
/// needs the workspace to end up active: an archived or retired one is
/// read-only, its name included. An unchanged request is no action at all.
pub fn apply_workspace_change(
    current: &Workspace,
    change: &WorkspaceChange,
    now: i64,
) -> Result<(Workspace, Vec<&'static str>), StoreError> {
    if change.expected_updated_at != current.updated_at {
        return Err(StoreError::Conflict(serde_json::to_value(current).unwrap_or_default()));
    }
    let mut next = current.clone();
    let mut actions = Vec::new();
    if let Some(state) = change.state.filter(|state| *state != current.state) {
        match (current.state, state) {
            (WorkspaceState::Active, WorkspaceState::Archived) => {
                next.archived_at = Some(now);
                actions.push("workspace.archived");
            }
            (WorkspaceState::Active | WorkspaceState::Archived, WorkspaceState::Retired) => {
                next.retired_at = Some(now);
                next.purge_after = Some(now + RETIRE_GRACE_MS);
                actions.push("workspace.retired");
            }
            (WorkspaceState::Archived | WorkspaceState::Retired, WorkspaceState::Active) => {
                next.archived_at = None;
                next.retired_at = None;
                next.purge_after = None;
                actions.push("workspace.restored");
            }
            (WorkspaceState::Retired, WorkspaceState::Archived) if current.archived_at.is_some() => {
                next.retired_at = None;
                next.purge_after = None;
                actions.push("workspace.restored");
            }
            _ => return Err(StoreError::Refused("invalid_transition")),
        }
        next.state = state;
    }
    if let Some(name) = change.name.as_deref().filter(|name| *name != current.name) {
        if let Some(refusal) = next.state.write_refusal() {
            return Err(refusal);
        }
        next.name = name.to_owned();
        actions.push("workspace.renamed");
    }
    if !actions.is_empty() {
        // Two changes in one millisecond are still two versions to expect.
        next.updated_at = now.max(current.updated_at + 1);
    }
    Ok((next, actions))
}

/// One audit row for a workspace lifecycle action, filed under the workspace.
fn workspace_audit_event(
    previous: Option<&Workspace>,
    next: &Workspace,
    action: &str,
    context: &AuthorizationContext,
) -> AuthorizationAuditEvent {
    let mut source = if context.source.is_object() { context.source.clone() } else { serde_json::json!({}) };
    source["resourceType"] = serde_json::json!("workspace");
    source["resourceId"] = serde_json::json!(next.id);
    source["name"] = serde_json::json!(next.name);
    source["state"] = serde_json::json!(next.state.as_str());
    if let Some(previous) = previous {
        source["previousName"] = serde_json::json!(previous.name);
        source["previousState"] = serde_json::json!(previous.state.as_str());
    }
    if let Some(purge_after) = next.purge_after {
        source["purgeAfter"] = serde_json::json!(purge_after);
    }
    AuthorizationAuditEvent {
        id: format!("aud_{}", uuid::Uuid::new_v4().simple()),
        org_id: next.org_id.clone(),
        workspace_id: Some(next.id.clone()),
        actor_user_id: context.actor_user_id.clone(),
        target_user_id: None,
        invitation_id: None,
        action: action.to_owned(),
        old_role: None,
        new_role: None,
        reason: context.reason.clone(),
        request_id: context.request_id.clone(),
        grant_id: context.grant_id.clone(),
        source,
        created_at: context.now,
    }
}

/// The org owners and admins administer shared workspaces, decided
/// again on the locked standing.
fn authorize_workspace_lifecycle(actor_org_role: Option<OrgRole>) -> Result<(), StoreError> {
    if actor_org_role.is_some_and(OrgRole::can_traverse_workspaces) {
        Ok(())
    } else {
        Err(StoreError::Forbidden)
    }
}

/// Refuse a write to a workspace that is not active. A workspace the
/// table does not hold is left to the caller's own lookup.
fn workspace_refusal(
    workspaces: &HashMap<(String, String), Workspace>,
    org_id: &str,
    workspace_id: &str,
) -> Result<(), StoreError> {
    match workspaces
        .get(&(org_id.to_owned(), workspace_id.to_owned()))
        .and_then(|workspace| workspace.state.write_refusal())
    {
        Some(refusal) => Err(refusal),
        None => Ok(()),
    }
}

/// [`workspace_refusal`] for the in-memory tables (the admission
/// chokepoint of shared chat, canvases and team files uses it).
pub(crate) fn memory_workspace_writable(
    tables: &Tables,
    org_id: &str,
    workspace_id: &str,
) -> Result<(), StoreError> {
    workspace_refusal(&tables.workspaces, org_id, workspace_id)
}

/// The same in Postgres, under a share lock on the workspace row: a
/// lifecycle change takes the row for update, so it waits for the writes in
/// flight, and a write that starts after it commits sees the new state.
pub(crate) async fn pg_workspace_writable(
    transaction: &tokio_postgres::Transaction<'_>,
    org_id: &str,
    workspace_id: &str,
) -> Result<(), StoreError> {
    let Some(row) = transaction
        .query_opt(
            "SELECT state FROM workspaces WHERE org_id = $1 AND id = $2 FOR SHARE",
            &[&org_id, &workspace_id],
        )
        .await
        .map_err(|error| StoreError::Database(error.to_string()))?
    else {
        return Ok(());
    };
    match WorkspaceState::parse(row.get::<_, &str>("state"))?.write_refusal() {
        Some(refusal) => Err(refusal),
        None => Ok(()),
    }
}

/// The audit context of the purge sweeper: nobody acted, the grace ran out.
fn workspace_purge_context(now: i64, workspace_id: &str) -> AuthorizationContext {
    AuthorizationContext {
        actor_user_id: "system".into(),
        reason: "retired workspace grace period ended".into(),
        request_id: format!("workspace-purge-{now}-{workspace_id}"),
        grant_id: None,
        source: serde_json::json!({ "trigger": "workspace-purge" }),
        now,
    }
}

/// What the Postgres cascade from a purged workspace does, for the
/// in-memory tables. Returns the users whose seat went.
fn memory_purge_workspace(tables: &mut Tables, org_id: &str, workspace_id: &str, now: i64) -> Vec<String> {
    let in_workspace = |org: &str, workspace: &str| org == org_id && workspace == workspace_id;
    let sessions: Vec<String> = tables
        .chat
        .sessions
        .values()
        .filter(|session| in_workspace(&session.org_id, &session.workspace_id))
        .map(|session| session.id.clone())
        .collect();
    for session in sessions {
        crate::chat_store::memory_drop_session(tables, &session, now);
    }
    tables
        .canvas
        .retain(|_, document| !in_workspace(&document.record.org_id, &document.record.workspace_id));
    crate::team_files_store::purge_workspace(tables, org_id, workspace_id, now);
    crate::object_layer::memory::purge_workspace(tables, org_id, workspace_id, now);
    let issues: Vec<String> = tables
        .issues
        .values()
        .filter(|issue| in_workspace(&issue.org_id, &issue.workspace_id))
        .map(|issue| issue.id.clone())
        .collect();
    for issue in &issues {
        tables.issues.remove(issue);
        tables.issue_field_revisions.remove(issue);
    }
    tables
        .events
        .retain(|(org, event)| !(org == org_id && issues.contains(&event.issue_id)));
    let plans: Vec<String> = tables
        .plans
        .values()
        .filter(|plan| in_workspace(&plan.org_id, &plan.workspace_id))
        .map(|plan| plan.id.clone())
        .collect();
    for plan in &plans {
        tables.plans.remove(plan);
        tables.plan_field_revisions.remove(plan);
    }
    tables.runs.retain(|_, run| {
        !(in_workspace(&run.org_id, &run.workspace_id)
            || (run.org_id == org_id && run.plan_id.as_ref().is_some_and(|plan| plans.contains(plan))))
    });
    tables.invitations.retain(|_, (_, invitation)| {
        !(invitation.org_id == org_id && invitation.workspace_id.as_deref() == Some(workspace_id))
    });
    tables.access_requests.retain(|_, request| !in_workspace(&request.org_id, &request.workspace_id));
    let mut seats: Vec<String> = tables
        .workspace_memberships
        .keys()
        .filter(|(org, workspace, _)| in_workspace(org, workspace))
        .map(|(_, _, user)| user.clone())
        .collect();
    seats.sort();
    tables
        .workspace_memberships
        .retain(|(org, workspace, _), _| !in_workspace(org, workspace));
    tables.seat_expiry.retain(|(org, workspace, _), _| !in_workspace(org, workspace));
    tables.workspaces.remove(&(org_id.to_owned(), workspace_id.to_owned()));
    seats
}

/// One person's seat in a workspace, as the roster reports it.
///
/// Carries the person, not just their id, so a roster renders without a second
/// round trip per member — and `guest` is absent because it is derived: the
/// reader knows the org memberships, and the server stating it too would be a
/// second implementation of one rule.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMember {
    pub user_id: String,
    pub display_name: String,
    pub role: WorkspaceRole,
    /// Whether this person also belongs to the org that owns the workspace.
    /// The raw fact; `personStandingFrom` on the client turns it into a word.
    pub org_member: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_role: Option<OrgRole>,
    /// When the seat ends; absent for a seat without an end.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
}

/// One person in an org's roster: their org standing and every seat
/// they hold there. A guest has seats and no org role.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrgRosterPerson {
    pub user_id: String,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_role: Option<OrgRole>,
    /// Paused members retain their role and seats in the management roster.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paused_at: Option<i64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub paused_by_directory: bool,
    pub seats: Vec<OrgRosterSeat>,
}

/// One workspace seat in an [`OrgRosterPerson`].
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrgRosterSeat {
    pub workspace_id: String,
    pub workspace_name: String,
    pub role: WorkspaceRole,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
}

/// A seat whose end has passed, as the seat-expiry sweeper finds it. Ordered
/// as the finder pages.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct LapsedSeat {
    pub expires_at: i64,
    pub org_id: String,
    pub workspace_id: String,
    pub user_id: String,
}

/// A retired workspace whose grace has passed, as the purge sweeper finds it.
/// Ordered as the finder pages.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct PurgeableWorkspace {
    pub purge_after: i64,
    pub org_id: String,
    pub workspace_id: String,
}

/// One org member's name, as a Host asks for it to label its own records.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OrgMemberName {
    pub user_id: String,
    pub display_name: String,
}

/// One workspace membership, as `GET …/memberships/me` reports it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMembershipRow {
    pub workspace_id: String,
    pub role: WorkspaceRole,
    /// When the seat ends, so its holder sees it coming.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
}

/// Complete, operator-supplied seed for one initial tenant and workspace.
/// Stable ids make repeated invocations idempotent.
#[derive(Debug, Clone)]
pub struct OperatorBootstrap {
    pub org_id: String,
    pub org_name: String,
    pub logto_organization_id: String,
    pub user_id: String,
    pub user_name: String,
    pub user_email: Option<String>,
    pub identity_id: String,
    pub identity_provider: String,
    pub identity_subject: String,
    pub workspace_id: String,
    pub workspace_name: String,
    pub now: i64,
}

/// A single-use organization or workspace invitation. The plaintext token is
/// never represented here because stores only receive and retain its SHA-256
/// digest.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invitation {
    pub id: String,
    pub org_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_role: Option<OrgRole>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_role: Option<WorkspaceRole>,
    pub created_by: String,
    pub expires_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redeemed_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub redeemed_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<i64>,
    pub created_at: i64,
    /// Only the person whose verified email this is may redeem it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipient_email: Option<String>,
    /// When the seat a workspace invitation gives ends. Always after the
    /// link's own `expires_at`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seat_expires_at: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct NewInvitation {
    pub invitation: Invitation,
    pub token_hash: String,
    /// Who issues it and why. The store re-checks the issuer's standing under
    /// its locks and records this reason, request and grant.
    pub context: AuthorizationContext,
}

/// Where an invitation stands. Expiry is a clock, so it is decided against
/// the query's `now`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InvitationState {
    Pending,
    Redeemed,
    Revoked,
    Expired,
}

/// One page of an org's invitations, filtered before it is cut.
#[derive(Debug, Clone)]
pub struct InvitationQuery {
    /// Only the ones this person issued (always set for a non-manager).
    pub created_by: Option<String>,
    pub workspace_id: Option<String>,
    /// Workspaces the caller currently has standing in (set for non-org-managers, F22/F37).
    pub visible_workspaces: Option<Vec<String>>,
    pub state: Option<InvitationState>,
    pub now: i64,
    /// Keyset cursor: rows strictly older than this `(created_at, id)`.
    pub before: Option<(i64, String)>,
    pub limit: usize,
}

impl InvitationQuery {
    fn matches(&self, invitation: &Invitation) -> bool {
        self.created_by.as_deref().is_none_or(|who| invitation.created_by == who)
            && self.workspace_id.as_deref().is_none_or(|ws| invitation.workspace_id.as_deref() == Some(ws))
            && self.visible_workspaces.as_deref().is_none_or(|allowed| {
                invitation
                    .workspace_id
                    .as_deref()
                    .is_some_and(|ws| allowed.iter().any(|id| id == ws))
            })
            && self.state.is_none_or(|state| invitation_state(invitation, self.now) == state)
            && self.before.as_ref().is_none_or(|(at, id)| {
                invitation.created_at < *at || (invitation.created_at == *at && invitation.id.as_str() < id.as_str())
            })
    }
}

pub fn invitation_state(invitation: &Invitation, now: i64) -> InvitationState {
    if invitation.redeemed_at.is_some() {
        InvitationState::Redeemed
    } else if invitation.revoked_at.is_some() {
        InvitationState::Revoked
    } else if invitation.expires_at <= now {
        InvitationState::Expired
    } else {
        InvitationState::Pending
    }
}

/// Whether `actor` (holding `actor_org` in the org and `actor_workspace` in the
/// invitation's workspace) may issue or withdraw `invitation`: the same rules
/// as changing the seat it hands out.
pub(crate) fn authorize_invitation_issue(
    invitation: &Invitation,
    actor_org: Option<OrgRole>,
    actor_workspace: Option<WorkspaceRole>,
) -> Result<(), StoreError> {
    match invitation.org_role {
        Some(role) => {
            // Only someone with org standing hands out org seats.
            if actor_org.is_none() {
                return Err(StoreError::Forbidden);
            }
            authorize_org_role_mutation(actor_org, None, Some(role))
        }
        None => authorize_workspace_role_mutation(actor_org, actor_workspace, None, invitation.workspace_role),
    }
}

#[derive(Debug, Clone)]
pub struct AcceptInvitation {
    pub org_id: String,
    pub token_hash: String,
    pub identity_provider: String,
    pub identity_tenant: String,
    pub identity_subject: String,
    pub display_name: String,
    pub now: i64,
    pub request_id: String,
    pub source: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcceptedInvitation {
    pub invitation: Invitation,
    pub user_id: String,
}

/// A verified identity-provider subject, before any org is known.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubjectRef {
    pub provider: String,
    pub tenant: Option<String>,
    pub subject: String,
}

impl SubjectRef {
    /// Same identity-provider principal, whichever organization the token
    /// was scoped to. This is the ownership test for provisioning operations.
    pub fn same_person(&self, other: &SubjectRef) -> bool {
        self.provider == other.provider && self.subject == other.subject
    }
}

/// One organization a subject holds standing in, as `GET /v1/account/memberships`
/// reports it. Raw facts only: `orgRole` absent with `workspaceCount > 0` is a
/// guest, and the client derives that word.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountMembership {
    pub org_id: String,
    pub org_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logto_organization_id: Option<String>,
    /// The canonical person id in that org. One subject is one person per
    /// deployment in practice, but the row carries it so a client never
    /// derives it locally.
    pub user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_role: Option<OrgRole>,
    pub workspace_count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProvisioningKind {
    Bootstrap,
    InvitationAccept,
}

impl ProvisioningKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Bootstrap => "bootstrap",
            Self::InvitationAccept => "invitation-accept",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "bootstrap" => Some(Self::Bootstrap),
            "invitation-accept" => Some(Self::InvitationAccept),
            _ => None,
        }
    }
}

/// Never backwards. A bootstrap goes `pending` → `idp_applied` →
/// `committed`. An invitation goes `pending` → `local_applied` → `committed`:
/// the seat is decided first, in the store's own transaction, where a
/// revocation, suspension or second redemption is settled by one lock, and
/// only then is the identity provider changed, by idempotent calls a retry
/// can repeat.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ProvisioningState {
    Pending,
    LocalApplied,
    IdpApplied,
    Committed,
}

impl ProvisioningState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::LocalApplied => "local_applied",
            Self::IdpApplied => "idp_applied",
            Self::Committed => "committed",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "pending" => Some(Self::Pending),
            "local_applied" => Some(Self::LocalApplied),
            "idp_applied" => Some(Self::IdpApplied),
            "committed" => Some(Self::Committed),
            _ => None,
        }
    }
}

/// One cross-system enrolment, resumable by id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProvisioningOperation {
    pub id: String,
    pub kind: ProvisioningKind,
    pub state: ProvisioningState,
    pub subject: SubjectRef,
    /// What the caller asked for, so a retry can be checked against it.
    pub payload: serde_json::Value,
    /// Set once Logto has been mutated. This is the resume point.
    pub logto_organization_id: Option<String>,
    /// Set once committed: the canonical ids the caller was answered with.
    pub result: Option<serde_json::Value>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// What the first owner's claim writes, all inside the new org's own scope.
#[derive(Debug, Clone)]
pub struct BootstrapAccount {
    pub operation_id: String,
    pub org_id: String,
    pub org_name: String,
    pub logto_organization_id: String,
    pub user_id: String,
    pub display_name: String,
    pub email: Option<String>,
    pub subject: SubjectRef,
    pub now: i64,
    pub request_id: String,
    pub source: serde_json::Value,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrappedAccount {
    pub org_id: String,
    pub user_id: String,
    pub logto_organization_id: String,
}

/// Context retained for every administrative authorization mutation.
#[derive(Debug, Clone)]
pub struct AuthorizationContext {
    pub actor_user_id: String,
    pub reason: String,
    pub request_id: String,
    pub grant_id: Option<String>,
    pub source: serde_json::Value,
    pub now: i64,
}

/// What an audit read narrows to. Every filter is applied before the page is
/// cut, so a busy org's other events never push the rows asked for out of
/// the page, and an operator can find one person's, one object's or
/// one period's events however old.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AuditQuery {
    pub workspace_id: Option<String>,
    pub action_prefix: Option<String>,
    /// Any of these exact actions; empty means every action.
    pub actions: Vec<String>,
    pub actor_user_id: Option<String>,
    pub target_user_id: Option<String>,
    /// The person as actor or as target.
    pub person_user_id: Option<String>,
    /// The object the event names (`resource_id`: a session, an invitation,
    /// a member, the org).
    pub resource_id: Option<String>,
    /// `created_at >= since`.
    pub since: Option<i64>,
    /// `created_at < until`.
    pub until: Option<i64>,
    /// Keyset cursor: events strictly older than this `(created_at, id)`.
    pub before: Option<(i64, String)>,
    pub limit: usize,
}

impl AuditQuery {
    /// The largest page any audit read returns.
    pub const MAX_LIMIT: usize = 500;

    fn matches(&self, event: &AuthorizationAuditEvent) -> bool {
        self.workspace_id.as_deref().is_none_or(|ws| event.workspace_id.as_deref() == Some(ws))
            && self.action_prefix.as_deref().is_none_or(|prefix| event.action.starts_with(prefix))
            && (self.actions.is_empty() || self.actions.iter().any(|action| action == &event.action))
            && self.actor_user_id.as_deref().is_none_or(|who| event.actor_user_id == who)
            && self.target_user_id.as_deref().is_none_or(|who| event.target_user_id.as_deref() == Some(who))
            && self.person_user_id.as_deref().is_none_or(|who| {
                event.actor_user_id == who || event.target_user_id.as_deref() == Some(who)
            })
            && self.resource_id.as_deref().is_none_or(|id| audit_resource_id(event) == id)
            && self.since.is_none_or(|since| event.created_at >= since)
            && self.until.is_none_or(|until| event.created_at < until)
            && self.before.as_ref().is_none_or(|(at, id)| {
                event.created_at < *at || (event.created_at == *at && event.id.as_str() < id.as_str())
            })
    }
}

/// The object an audit event names, derived the one way both stores store
/// it: what the writer declared in `source.resourceId`, else the invitation,
/// else the member, else the org.
pub(crate) fn audit_resource_id(event: &AuthorizationAuditEvent) -> String {
    event
        .source
        .get("resourceId")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| {
            event
                .invitation_id
                .as_ref()
                .or(event.target_user_id.as_ref())
                .unwrap_or(&event.org_id)
                .clone()
        })
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizationAuditEvent {
    pub id: String,
    pub org_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub actor_user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invitation_id: Option<String>,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_role: Option<String>,
    pub reason: String,
    pub request_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant_id: Option<String>,
    pub source: serde_json::Value,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub struct NewIssue {
    pub id: String,
    pub org_id: String,
    pub workspace_id: String,
    pub issue_project_id: String,
    pub title: String,
    pub body: Option<String>,
    pub status: IssueStatus,
    pub priority: IssuePriority,
    pub board_order: f64,
    pub assignee: Option<CollabActor>,
    pub created_by: CollabActor,
    pub now: i64,
    pub operation_id: String,
}

#[derive(Debug, Clone, Default)]
pub struct IssuePatch {
    pub title: Option<String>,
    pub body: Option<Option<String>>,
    pub status: Option<IssueStatus>,
    pub priority: Option<IssuePriority>,
    pub board_order: Option<f64>,
    /// `Some(None)` unassigns; `None` leaves the assignee alone.
    pub assignee: Option<Option<CollabActor>>,
}

#[derive(Debug, Clone)]
pub struct MutationGuard {
    pub operation_id: String,
    pub base_revision: i64,
    /// Who is writing, stamped on each field the write changes (ADR-0208).
    pub author: Option<String>,
}

/// Fields ordered by the server rather than merged: the later write wins.
const ISSUE_LAST_WRITER_WINS: &[&str] = &["board_order"];

impl IssuePatch {
    /// The fields this patch names, in their stored spelling.
    pub fn touched_fields(&self) -> Vec<String> {
        let mut fields = Vec::new();
        if self.title.is_some() {
            fields.push("title".to_owned());
        }
        if self.body.is_some() {
            fields.push("body".to_owned());
        }
        if self.status.is_some() {
            fields.push("status".to_owned());
        }
        if self.priority.is_some() {
            fields.push("priority".to_owned());
        }
        if self.board_order.is_some() {
            fields.push("board_order".to_owned());
        }
        if self.assignee.is_some() {
            fields.push("assignee".to_owned());
        }
        fields
    }

    /// This patch's values, keyed like the record, for a conflict report.
    fn values(&self) -> serde_json::Value {
        let mut map = serde_json::Map::new();
        if let Some(title) = &self.title {
            map.insert("title".into(), serde_json::json!(title));
        }
        if let Some(body) = &self.body {
            map.insert("body".into(), serde_json::json!(body));
        }
        if let Some(status) = self.status {
            map.insert("status".into(), serde_json::json!(status.as_str()));
        }
        if let Some(priority) = self.priority {
            map.insert("priority".into(), serde_json::json!(priority.as_str()));
        }
        if let Some(order) = self.board_order {
            map.insert("board_order".into(), serde_json::json!(order));
        }
        if let Some(assignee) = &self.assignee {
            map.insert(
                "assignee".into(),
                serde_json::to_value(assignee).unwrap_or(serde_json::Value::Null),
            );
        }
        serde_json::Value::Object(map)
    }
}

impl PlanPatch {
    /// The fields this patch names; a step's progress is its own field,
    /// `steps.<id>`, so reports on different steps never clash.
    pub fn touched_fields(&self) -> Vec<String> {
        let mut fields = Vec::new();
        if self.title.is_some() {
            fields.push("title".to_owned());
        }
        if self.description.is_some() {
            fields.push("description".to_owned());
        }
        if self.status.is_some() {
            fields.push("status".to_owned());
        }
        for step in &self.steps {
            fields.push(format!("steps.{}", step.id));
        }
        fields
    }

    fn values(&self) -> serde_json::Value {
        let mut map = serde_json::Map::new();
        if let Some(title) = &self.title {
            map.insert("title".into(), serde_json::json!(title));
        }
        if let Some(description) = &self.description {
            map.insert("description".into(), serde_json::json!(description));
        }
        if let Some(status) = self.status {
            map.insert(
                "status".into(),
                serde_json::to_value(status).unwrap_or_default(),
            );
        }
        if !self.steps.is_empty() {
            let steps: serde_json::Map<String, serde_json::Value> = self
                .steps
                .iter()
                .map(|step| {
                    (
                        step.id.clone(),
                        serde_json::to_value(step.status).unwrap_or_default(),
                    )
                })
                .collect();
            map.insert("steps".into(), serde_json::Value::Object(steps));
        }
        serde_json::Value::Object(map)
    }
}

/// The row's `field_revisions`, read inside the caller's transaction (which
/// already holds the row lock from its `FOR UPDATE`).
async fn read_field_revisions(
    transaction: &tokio_postgres::Transaction<'_>,
    table: &str,
    org_id: &str,
    id: &str,
) -> Result<crate::field_merge::FieldRevisions, StoreError> {
    let row = transaction
        .query_one(
            &format!("SELECT field_revisions FROM {table} WHERE org_id = $1 AND id = $2"),
            &[&org_id, &id],
        )
        .await
        .map_err(|error| StoreError::Database(error.to_string()))?;
    let value: serde_json::Value = row.get(0);
    Ok(crate::field_merge::parse(&value))
}

/// A plan record reshaped so `steps.<id>` resolves to that step's status, for
/// the "theirs" side of a conflict report.
fn plan_report_view(plan: &Plan) -> serde_json::Value {
    let mut view = serde_json::to_value(plan).unwrap_or_default();
    if let Some(steps) = &plan.steps {
        let by_id: serde_json::Map<String, serde_json::Value> = steps
            .iter()
            .map(|step| {
                (
                    step.id.clone(),
                    serde_json::to_value(step.status).unwrap_or_default(),
                )
            })
            .collect();
        view["steps"] = serde_json::Value::Object(by_id);
    }
    view
}

/// Run ADR-0208's merge rule. `Ok(())` means apply; a clash becomes
/// `FieldConflict`, an impossible base the pre-0208 whole-record `Conflict`.
/// What a conflict report is built from: the record as stored, the same
/// record shaped so field paths resolve (`steps.<id>`), and this write's values.
struct ConflictSides<'a> {
    current: serde_json::Value,
    report_view: &'a serde_json::Value,
    ours: serde_json::Value,
}

fn merge_gate(
    current_revision: i64,
    guard: &MutationGuard,
    stamps: &crate::field_merge::FieldRevisions,
    touched: &[String],
    last_writer_wins: &[&str],
    sides: ConflictSides<'_>,
) -> Result<(), StoreError> {
    use crate::field_merge::{clash_report, decide, MergeDecision};
    match decide(
        current_revision,
        guard.base_revision,
        stamps,
        touched,
        last_writer_wins,
    ) {
        MergeDecision::Apply => Ok(()),
        MergeDecision::InvalidBase => Err(StoreError::Conflict(sides.current)),
        MergeDecision::Clash(clashes) => Err(StoreError::FieldConflict {
            fields: clash_report(&clashes, &sides.ours, sides.report_view),
            current: sides.current,
        }),
    }
}

#[derive(Debug, Clone, Default)]
pub struct IssueQuery {
    pub workspace_id: Option<String>,
    pub issue_project_id: Option<String>,
    pub assignee_id: Option<String>,
    /// Restrict to these workspaces. `None` means unrestricted, which only a
    /// caller who traverses the whole org may ask for; the route decides that,
    /// and passing `Some(vec![])` legitimately yields nothing.
    pub workspace_scope: Option<Vec<String>>,
    /// Only rows whose `updated_at` is at or after this.
    pub updated_since: Option<i64>,
    pub after: Option<(f64, i64, String)>,
    pub limit: Option<i64>,
}

// ── Plans and Runs ────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct NewPlanStep {
    pub id: String,
    pub order: i32,
    pub title: String,
    pub description: Option<String>,
    pub kind: PlanStepKind,
    pub status: PlanStepStatus,
}

#[derive(Debug, Clone)]
pub struct NewPlan {
    pub id: String,
    pub org_id: String,
    pub workspace_id: String,
    pub title: String,
    pub description: Option<String>,
    pub status: PlanStatus,
    pub steps: Vec<NewPlanStep>,
    pub created_by: CollabActor,
    pub now: i64,
    pub operation_id: String,
}

/// One step's reported progress.
///
/// Carries no timestamps. `started_at` and `completed_at` are derived from the
/// transition by [`apply_step_progress`], on the server's clock — a plan whose
/// steps are reported by two machines would otherwise render a timeline that
/// runs backwards whenever their clocks disagree.
#[derive(Debug, Clone)]
pub struct PlanStepProgress {
    pub id: String,
    pub status: PlanStepStatus,
    pub result: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct PlanPatch {
    pub title: Option<String>,
    pub description: Option<Option<String>>,
    pub status: Option<PlanStatus>,
    /// Progress for the named steps only. Steps left out keep what they had —
    /// a driver reporting step 3 must not blank steps 1 and 2.
    pub steps: Vec<PlanStepProgress>,
}

#[derive(Debug, Clone, Default)]
pub struct PlanQuery {
    pub workspace_id: Option<String>,
    pub status: Option<PlanStatus>,
    /// Restrict to these workspaces, exactly as [`IssueQuery::workspace_scope`].
    pub workspace_scope: Option<Vec<String>>,
    /// Only rows whose `updated_at` is at or after this.
    pub updated_since: Option<i64>,
    pub after: Option<(f64, i64, String)>,
    pub limit: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct NewRun {
    pub id: String,
    pub org_id: String,
    pub workspace_id: String,
    pub issue_id: Option<String>,
    pub plan_id: Option<String>,
    pub title: String,
    pub kind: RunKind,
    pub status: RunStatus,
    pub started_by: CollabActor,
    pub artifacts: Vec<RunArtifact>,
    pub now: i64,
    pub operation_id: String,
}

#[derive(Debug, Clone, Default)]
pub struct RunPatch {
    pub status: Option<RunStatus>,
    pub summary: Option<Option<String>>,
    pub error: Option<Option<String>>,
    /// Replaces the whole set when present. Appending would make an engine that
    /// re-reports its artifacts — which a retried settle does — duplicate every
    /// link it had already published.
    pub artifacts: Option<Vec<RunArtifact>>,
}

#[derive(Debug, Clone, Default)]
pub struct RunQuery {
    pub workspace_id: Option<String>,
    pub issue_id: Option<String>,
    pub plan_id: Option<String>,
    /// Only `queued`/`running`, for the "N agents working" question.
    pub active_only: bool,
    pub workspace_scope: Option<Vec<String>>,
    /// Only rows whose `updated_at` is at or after this.
    pub updated_since: Option<i64>,
    pub after: Option<(f64, i64, String)>,
    pub limit: Option<i64>,
}

// ── Progress rules ───────────────────────────────────────────────────────────
//
// One implementation, used by BOTH stores. Expressing them a second time in
// SQL would give the test double and production two chances to disagree about
// what a plan's progress is, and only one of the two is ever under test.

/// Apply one report to a step, deriving the timestamps from the transition.
///
/// A step that is no longer terminal loses its outcome: `result`, `error` and
/// `completed_at` all clear. That is what a retry is — the step is running
/// again, so the previous answer is not its answer any more, and leaving a
/// stale error beside a step now marked `in_progress` is the shape that makes
/// a reader distrust the whole panel.
pub fn apply_step_progress(step: &mut PlanStep, report: &PlanStepProgress, now: i64) {
    step.status = report.status;
    if report.status == PlanStepStatus::InProgress && step.started_at.is_none() {
        step.started_at = Some(now);
    }
    if is_terminal_step(report.status) {
        step.completed_at = Some(step.completed_at.unwrap_or(now));
        step.result = report.result.clone();
        step.error = report.error.clone();
    } else {
        step.completed_at = None;
        step.result = None;
        step.error = None;
    }
}

/// Mirrors `isTerminalStepStatus` in `packages/plugin-contract/src/types/agent/plan.ts`.
pub fn is_terminal_step(status: PlanStepStatus) -> bool {
    matches!(
        status,
        PlanStepStatus::Completed | PlanStepStatus::Failed | PlanStepStatus::Skipped
    )
}

/// Mirrors `isTerminalPlanStatus`.
pub fn is_terminal_plan(status: PlanStatus) -> bool {
    matches!(
        status,
        PlanStatus::Completed | PlanStatus::Failed | PlanStatus::Cancelled | PlanStatus::Rejected
    )
}

/// `(total, completed)`, recomputed from the stored steps.
///
/// Never taken from a client: two writers reporting different progress for one
/// plan is a disagreement with no tiebreak, and the steps are the tiebreak.
pub fn plan_counts(steps: &[PlanStep]) -> (i32, i32) {
    let completed = steps
        .iter()
        .filter(|step| step.status == PlanStepStatus::Completed)
        .count();
    (steps.len() as i32, completed as i32)
}

/// When a plan or run ended, given where it just moved to.
///
/// Sticky while terminal — a plan that completes twice keeps the first
/// timestamp — and cleared on the way back out, because a plan that is
/// executing again has not ended.
pub fn ended_at_for(terminal: bool, previous: Option<i64>, now: i64) -> Option<i64> {
    if terminal {
        Some(previous.unwrap_or(now))
    } else {
        None
    }
}

#[async_trait]
pub trait Store: Send + Sync + crate::seat_reminders::ReminderStore + directory::DirectoryStore + access::AccessStore + reviews::ReviewStore + resources::ResourceStore {
    async fn run_grant(&self, _org: &str, _actor: &str, _host: Option<&str>, _request: execution::RunGrant)
        -> Result<serde_json::Value, StoreError> {
        Err(StoreError::Forbidden)
    }

    async fn partition_current(&self, _org: &str, _host: &str, _check: execution::PartitionCheck)
        -> Result<bool, StoreError> { Err(StoreError::Forbidden) }

    async fn purge_partition(
        &self,
        _org: &str,
        _host: &str,
        _request: execution::PartitionPurge,
    ) -> Result<&'static str, StoreError> {
        Err(StoreError::Forbidden)
    }

    /// A store without a persistent serialized ledger cannot admit a placement.
    async fn execution(&self, _org: &str, _host: &str, _request: execution::Request,
        _release: bool) -> Result<serde_json::Value, StoreError> {
        Err(StoreError::Forbidden)
    }

    /// A store without a database keeps no ledger of desktops.
    async fn member_desktops(&self, _org: &str, _host: &str, _request: member_desktops::Request)
        -> Result<serde_json::Value, StoreError> {
        Err(StoreError::Forbidden)
    }

    /// A memory store has no external dependency to probe.
    async fn ready(&self) -> Result<(), StoreError> {
        Ok(())
    }

    async fn feature_policy(&self, key: FeatureKey) -> Result<Option<FeaturePolicy>, StoreError>;
    async fn feature_policies(&self) -> Result<Vec<FeaturePolicy>, StoreError>;
    async fn apply_feature_policy(
        &self, document: FeaturePolicy, base_revision: i64, operation_id: &str,
        reason: &str, principal: &str,
    ) -> Result<FeaturePolicy, StoreError>;

    /// Database RLS is absent for stores without a PostgreSQL connection.
    fn rls_status(&self) -> RlsStatus { RlsStatus::Bypassed }
    fn in_memory_chat_store(&self) -> Option<crate::chat_store::InMemoryChatStore> { None }
    fn in_memory_session_file_store(&self) -> Option<crate::session_files::InMemorySessionFileStore> { None }
    fn in_memory_object_records(&self) -> Option<crate::object_layer::InMemoryObjectRecords> { None }
    /// What `user_id` may do in `org_id` / `workspace_id`.
    ///
    /// Returns the two raw memberships; collapsing them into a decision is
    /// `cognia_tenant_auth::resolve_workspace_access`'s job, and doing it here
    /// would put the authorization rule in two places.
    async fn membership(
        &self,
        org_id: &str,
        user_id: &str,
        workspace_id: Option<&str>,
    ) -> Result<Membership, StoreError>;

    /// ADR-0253 §4: whether the deployment operator suspended `org_id`.
    async fn org_suspended(&self, org_id: &str) -> Result<bool, StoreError>;

    /// ADR-0253 §4: suspend or resume an organization. Operator only: the
    /// application role cannot write the table. Idempotent per operation id.
    async fn set_org_suspension(
        &self,
        change: crate::standing::OrgSuspensionChange,
    ) -> Result<crate::standing::OrgSuspensionOutcome, StoreError>;

    /// ADR-0253 §2: committed standing changes after `after`, across
    /// organizations, for the internal stream to filter by credential.
    async fn standing_changes_after(
        &self,
        after: i64,
        limit: usize,
    ) -> Result<crate::standing::StandingChangePage, StoreError>;

    /// ADR-0253 §2: drop rows created before `created_before`.
    async fn prune_standing_changes(&self, created_before: i64) -> Result<u64, StoreError>;

    /// The Logto organization `org_id` mirrors, if it mirrors one.
    ///
    /// Read inside `org_id`'s own RLS scope, so a caller naming an org they do
    /// not belong to gets `None` rather than a fact about somebody else's org.
    async fn org_logto_id(&self, org_id: &str) -> Result<Option<String>, StoreError>;

    /// The user an external subject is linked to, within `org_id`.
    ///
    /// `None` means the subject has never been linked here. That is the normal
    /// answer for a stranger with a perfectly valid token: you join an org by
    /// invitation, not by presenting one.
    async fn user_for_external_identity(
        &self,
        org_id: &str,
        provider: &str,
        tenant: Option<&str>,
        subject: &str,
    ) -> Result<Option<String>, StoreError>;

    /// Every workspace in `org_id` this person was recruited into.
    ///
    /// Separate from [`Store::membership`] because a listing needs the whole
    /// set while a single-target check needs one row, and issuing the wide
    /// query on every request would be the more expensive of the two.
    /// Every workspace membership this person holds in `org_id`, with the role.
    ///
    /// The role is carried because `GET …/memberships/me` answers with it: the
    /// client's projection needs to know whether somebody is a viewer or a
    /// maintainer to render a roster, and re-deriving that from a list of ids
    /// would mean a second round trip per workspace.
    async fn list_workspace_memberships(
        &self,
        org_id: &str,
        user_id: &str,
    ) -> Result<Vec<WorkspaceMembershipRow>, StoreError>;

    /// Workspaces in this org, narrowed to `visible` when the caller cannot
    /// traverse. Alphabetical, so a roster page has a stable order.
    async fn list_workspaces(
        &self,
        org_id: &str,
        visible: Option<&[String]>,
    ) -> Result<Vec<Workspace>, StoreError>;

    /// Everyone in one workspace, with their name and whether they are also in
    /// the org. Empty for a workspace nobody was recruited into.
    async fn list_workspace_members(
        &self,
        org_id: &str,
        workspace_id: &str,
    ) -> Result<Vec<WorkspaceMember>, StoreError>;

    /// At most one page of seats. The caller has already scoped the IDs.
    async fn workspace_rosters(
        &self,
        org: &str,
        workspaces: &[String],
    ) -> Result<HashMap<String, Vec<WorkspaceMember>>, StoreError> {
        let mut rows = HashMap::new();
        for id in workspaces {
            rows.insert(id.clone(), self.list_workspace_members(org, id).await?);
        }
        Ok(rows)
    }

    /// Every member of `org_id` with their name, ordered by id, at most
    /// `limit` of them. A Host lists them to account for people who have not
    /// used it yet.
    async fn org_member_names(
        &self,
        org_id: &str,
        limit: usize,
    ) -> Result<Vec<OrgMemberName>, StoreError>;

    /// The members of `org_id` whose name or id contains `query` (literally, in
    /// any case), ordered by name, at most `limit` of them.
    async fn find_org_people(
        &self,
        org_id: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<OrgMemberName>, StoreError>;

    /// Everyone who holds standing in the org (members and guests), each
    /// with every seat, ordered by user id; at most `limit` people.
    async fn org_roster(&self, org_id: &str, after: &str, query: &str, paused_only: bool, limit: usize) -> Result<Vec<OrgRosterPerson>, StoreError>;

    /// Human assignees must be real users recruited into the target workspace.
    async fn human_is_workspace_member(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
    ) -> Result<bool, StoreError>;

    async fn create_invitation(&self, input: NewInvitation) -> Result<Invitation, StoreError>;

    async fn get_invitation(
        &self,
        org_id: &str,
        invitation_id: &str,
    ) -> Result<Option<Invitation>, StoreError>;

    /// The org's invitations matching `query`, newest first, one page. The
    /// filter runs before the page is cut, so an older outstanding
    /// invitation is never pushed out by newer ones the caller cannot see
    ///.
    async fn list_invitations(&self, org_id: &str, query: &InvitationQuery) -> Result<Vec<Invitation>, StoreError>;

    async fn revoke_invitation(
        &self,
        org_id: &str,
        invitation_id: &str,
        context: AuthorizationContext,
    ) -> Result<Invitation, StoreError>;

    async fn accept_invitation(
        &self,
        input: AcceptInvitation,
    ) -> Result<AcceptedInvitation, StoreError>;

    // ── Account control plane (ADR-0149, unified sign-in) ────────────────────

    /// Every org this verified subject holds standing in, across tenants.
    ///
    /// The one read that is not tenant-scoped. It is subject-scoped instead:
    /// the store binds the subject for the transaction and the policies in
    /// `0009_account_bootstrap.sql` expose exactly that person's rows.
    async fn list_account_memberships(
        &self,
        subject: &SubjectRef,
    ) -> Result<Vec<AccountMembership>, StoreError>;

    /// Find an invitation by its token hash, whichever org minted it.
    async fn find_invitation_by_token_hash(
        &self,
        token_hash: &str,
    ) -> Result<Option<Invitation>, StoreError>;

    /// Load an operation, only if this subject owns it.
    ///
    /// An operation id is a client-supplied resume handle. The store binds the
    /// subject with it so that another person's id, guessed or leaked, reads
    /// as absent rather than as somebody else's saga.
    async fn get_provisioning_operation(
        &self,
        operation_id: &str,
        subject: &SubjectRef,
    ) -> Result<Option<ProvisioningOperation>, StoreError>;

    /// Insert or advance an operation. State may only move forward.
    async fn put_provisioning_operation(
        &self,
        operation: ProvisioningOperation,
    ) -> Result<(), StoreError>;

    /// Hold the bootstrap credential for one operation.
    ///
    /// Idempotent for the same operation, consumed or not: a retry of the
    /// claim that spent the credential must still be able to finish its last
    /// write. Any OTHER operation is refused with `BootstrapCredentialConsumed`,
    /// and that refusal happens BEFORE Logto is touched.
    async fn reserve_bootstrap_credential(
        &self,
        credential_hash: &str,
        operation_id: &str,
        now: i64,
    ) -> Result<(), StoreError>;

    /// Mark the credential spent by the account that claimed it.
    async fn consume_bootstrap_credential(
        &self,
        credential_hash: &str,
        operation_id: &str,
        user_id: &str,
        org_id: &str,
        now: i64,
    ) -> Result<(), StoreError>;

    /// Create the first org, its owner, and the owner's identity link.
    ///
    /// Idempotent on every row so a retried operation converges.
    async fn bootstrap_account(
        &self,
        input: BootstrapAccount,
    ) -> Result<BootstrappedAccount, StoreError>;

    async fn set_org_member(
        &self,
        org_id: &str,
        user_id: &str,
        role: OrgRole,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError>;

    /// Temporarily withdraw a person's standing. Resume keeps the original
    /// seat deadlines and never takes back work already handed on.
    async fn set_org_member_paused(
        &self, org_id: &str, user_id: &str, paused: bool, context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError>;

    /// Atomically promote the target, step down the actor, and audit the transfer.
    async fn transfer_org_ownership(
        &self, org_id: &str, to_user_id: &str, previous_owner_role: OrgRole,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError>;

    /// Removes all organization and workspace standing and revokes outstanding
    /// invitations created by the offboarded person in one transaction.
    async fn offboard_org_member(
        &self,
        org_id: &str,
        user_id: &str,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError>;

    async fn set_workspace_member(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
        role: WorkspaceRole,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError>;

    async fn remove_workspace_member(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError>;

    /// Create a shared workspace. The org's owners and admins only;
    /// `Conflict` when the id is taken.
    async fn create_workspace(
        &self,
        org_id: &str,
        workspace_id: &str,
        name: &str,
        context: AuthorizationContext,
    ) -> Result<Workspace, StoreError>;

    /// Rename, archive, restore or retire ([`apply_workspace_change`]).
    /// The org's owners and admins only.
    async fn change_workspace(
        &self,
        org_id: &str,
        workspace_id: &str,
        change: WorkspaceChange,
        context: AuthorizationContext,
    ) -> Result<Workspace, StoreError>;

    /// The workspace's state, `None` when it does not exist.
    async fn workspace_state(&self, org_id: &str, workspace_id: &str) -> Result<Option<WorkspaceState>, StoreError>;

    /// Retired workspaces whose grace has passed, across orgs.
    async fn purgeable_workspaces(
        &self,
        now: i64,
        after: Option<&PurgeableWorkspace>,
        limit: usize,
    ) -> Result<Vec<PurgeableWorkspace>, StoreError>;

    /// Purge a retired workspace whose grace has passed: its shared
    /// conversations, canvases, team files (bytes queued for reclaim),
    /// issues, plans, runs, invitations and seats, with a standing change
    /// per seat and a `workspace.purged` audit row. Returns the users whose
    /// seat went; `None` when it was restored meanwhile or is not due.
    async fn purge_workspace(&self, org_id: &str, workspace_id: &str, now: i64) -> Result<Option<Vec<String>>, StoreError>;

    /// Give a seat an end, move it, or clear it (`None`). A context whose
    /// `source` carries `expectedExpiresAt` (a time, or null for a seat that
    /// lasted) names the end the caller saw: `Refused("seat_expiry_changed")`
    /// when it is no longer the seat's, judged under the seat's lock. Judged like
    /// any change to that seat: `workspace.members.manage`, and only org
    /// managers touch a maintainer's seat.
    async fn set_workspace_seat_expiry(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
        expires_at: Option<i64>,
        context: AuthorizationContext,
    ) -> Result<(), StoreError>;

    /// Seats whose end is at or before `now`, earliest end first, at most
    /// `limit` of those that follow `after`, across every org (the sweeper's
    /// finder).
    async fn lapsed_seats(&self, now: i64, after: Option<&LapsedSeat>, limit: usize) -> Result<Vec<LapsedSeat>, StoreError>;

    /// Remove one lapsed seat if it is still lapsed: a standing change, the
    /// holder's conversation standing recomputed, and a
    /// `workspace.member.expired` audit row. `None` when it was renewed or
    /// removed meanwhile; otherwise the sessions whose standing changed.
    async fn expire_workspace_seat(&self, seat: &LapsedSeat, now: i64) -> Result<Option<Vec<String>>, StoreError>;

    /// The caller gives up their own seat. Needs no management right.
    /// The last maintainer seat an org member holds is not given up empty
    /// handed: the leaver names a successor, a seated org member who takes the
    /// maintainer role in the same transaction ([`plan_workspace_leave`]).
    /// Returns the shared sessions whose standing changed.
    async fn leave_workspace(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
        successor_user_id: Option<&str>,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError>;

    async fn append_authorization_audit(
        &self,
        event: AuthorizationAuditEvent,
    ) -> Result<(), StoreError>;

    async fn list_authorization_audit(
        &self,
        org_id: &str,
        limit: usize,
    ) -> Result<Vec<AuthorizationAuditEvent>, StoreError>;

    /// One page of the org's audit matching every filter in `query`, newest
    /// first. Filters run before the page is cut.
    async fn query_authorization_audit(
        &self,
        org_id: &str,
        query: &AuditQuery,
    ) -> Result<Vec<AuthorizationAuditEvent>, StoreError>;

    async fn list_issues(&self, org_id: &str, query: IssueQuery) -> Result<Vec<Issue>, StoreError>;

    async fn get_issue(&self, org_id: &str, id: &str) -> Result<Option<Issue>, StoreError>;

    async fn create_issue(&self, input: NewIssue) -> Result<Issue, StoreError>;

    async fn patch_issue(
        &self,
        org_id: &str,
        id: &str,
        patch: IssuePatch,
        guard: MutationGuard,
        now: i64,
    ) -> Result<Issue, StoreError>;

    async fn append_event(&self, org_id: &str, event: IssueEvent)
        -> Result<IssueEvent, StoreError>;

    async fn list_events(
        &self,
        org_id: &str,
        issue_id: &str,
    ) -> Result<Vec<IssueEvent>, StoreError>;

    /// Plan headers, without their steps.
    ///
    /// A listing deliberately leaves `steps` as `None` rather than `Some(vec![])`
    /// — see [`Plan::steps`]. Fetching every plan's steps to render a list that
    /// shows only the counts would be the expensive half of a query nothing
    /// reads.
    async fn list_plans(&self, org_id: &str, query: PlanQuery) -> Result<Vec<Plan>, StoreError>;

    /// One plan WITH its steps, ordered.
    async fn get_plan(&self, org_id: &str, id: &str) -> Result<Option<Plan>, StoreError>;

    async fn create_plan(&self, input: NewPlan) -> Result<Plan, StoreError>;

    async fn patch_plan(
        &self,
        org_id: &str,
        id: &str,
        patch: PlanPatch,
        guard: MutationGuard,
        now: i64,
    ) -> Result<Plan, StoreError>;

    /// Runs in this org, newest first, with their artifacts.
    async fn list_runs(&self, org_id: &str, query: RunQuery) -> Result<Vec<Run>, StoreError>;

    async fn get_run(&self, org_id: &str, id: &str) -> Result<Option<Run>, StoreError>;

    async fn create_run(&self, input: NewRun) -> Result<Run, StoreError>;

    async fn patch_run(
        &self,
        org_id: &str,
        id: &str,
        patch: RunPatch,
        guard: MutationGuard,
        now: i64,
    ) -> Result<Run, StoreError>;
}

// The digest includes the complete request, while the bounded audit summary
// names changed fields only. Historical results survive subsequent applies.
#[derive(Clone)]
struct FeaturePolicyReplay {
    // Retained for parity with the append-only PostgreSQL audit, which is
    // intentionally not exposed through the application Store read API.
    #[allow(dead_code)]
    audit: serde_json::Value,
    request_sha256: String,
    document: FeaturePolicy,
}

fn policy_db_error(error: tokio_postgres::Error) -> StoreError {
    StoreError::Database(error.to_string())
}

fn policy_conflict() -> StoreError {
    StoreError::Conflict(serde_json::json!({"error": "feature_policy_conflict"}))
}

fn policy_request_digest(
    document: &FeaturePolicy, base_revision: i64, operation_id: &str, reason: &str, principal: &str,
) -> Result<String, StoreError> {
    use sha2::{Digest, Sha256};
    document.validate().map_err(|e| StoreError::Policy(e.to_string()))?;
    if base_revision < 0 || base_revision == i64::MAX {
        return Err(StoreError::Policy("base_revision must be non-negative and incrementable".into()));
    }
    if operation_id.trim().is_empty() || reason.trim().is_empty() || principal.trim().is_empty() {
        return Err(StoreError::Policy("operation_id, reason and principal must be non-empty".into()));
    }
    let request = serde_json::json!({
        "document": document, "base_revision": base_revision, "operation_id": operation_id,
        "reason": reason, "principal": principal,
    });
    Ok(hex::encode(Sha256::digest(request.to_string().as_bytes())))
}

fn policy_summary(old: Option<&FeaturePolicy>, new: &FeaturePolicy, digest: &str) -> serde_json::Value {
    let old = serde_json::json!(old);
    let new = serde_json::json!(new);
    let changed: Vec<_> = new.as_object().expect("policy is an object").iter()
        .filter(|(key, value)| old.get(*key) != Some(*value))
        .map(|(key, _)| key.clone()).collect();
    serde_json::json!({"changed_fields": changed, "request_sha256": digest})
}

fn stored_policy(value: serde_json::Value) -> Result<FeaturePolicy, StoreError> {
    crate::rollout::validate_document(&value.to_string())
        .map_err(|error| StoreError::Corrupt(error.to_string()))
}

// ── In-memory ────────────────────────────────────────────────────────────────

#[derive(Clone, Debug)]
struct BootstrapCredentialRow {
    reserved_by_operation: String,
    #[allow(dead_code)]
    reserved_at: i64,
    consumed_at: Option<i64>,
}

#[derive(Default)]
pub(crate) struct Tables {
    pub(crate) directories: HashMap<String,crate::scim::Directory>,
    pub(crate) feature_policies: HashMap<FeatureKey, FeaturePolicy>,
    pub(crate) canvas: HashMap<String, crate::canvas_store::MemoryDocument>,
    feature_policy_replays: HashMap<String, FeaturePolicyReplay>,
    pub(crate) chat: crate::chat_store::MemoryTables,
    pub(crate) session_files: crate::session_files::MemoryFileTables,
    pub(crate) objects: crate::object_layer::MemoryObjectTables,
    pub(crate) team_files: crate::team_files_store::MemoryTeamFiles,
    pub(crate) org_memberships: HashMap<(String, String), OrgRole>,
    pub(crate) paused_members: HashMap<(String, String), i64>,
    /// `org_id -> display name`, for the account membership listing.
    org_names: HashMap<String, String>,
    provisioning: HashMap<String, ProvisioningOperation>,
    bootstrap_credentials: HashMap<String, BootstrapCredentialRow>,
    /// `(org_id, workspace_id, user_id) -> role`. The tenant belongs in the
    /// key: workspace ids are only unique inside an organization.
    pub(crate) workspace_memberships: HashMap<(String, String, String), WorkspaceRole>,
    /// `org_id -> logto organization id`
    org_logto_ids: HashMap<String, String>,
    /// `(org_id, provider, tenant, subject) -> user_id`
    external_identities: HashMap<(String, String, String, String), String>,
    /// `(org_id, workspace_id) -> Workspace`
    pub(crate) workspaces: HashMap<(String, String), Workspace>,
    /// `user_id -> display name`, so a roster can be assembled without a
    /// second table the test double does not have.
    users: HashMap<String, String>,
    /// The end of each seat that has one, keyed like
    /// `workspace_memberships`. A seat created anew clears its entry, so an
    /// entry left by a removed seat never reaches a later one.
    pub(crate) reminder_days: HashMap<(String,String), i32>,
    pub(crate) reminder_acks: HashMap<(String,String,String), i64>,
    pub(crate) seat_expiry: HashMap<(String, String, String), i64>,
    /// `request id -> request` ([`access`]).
    access_requests: HashMap<String, access::AccessRequest>,
    /// `org id -> days` while the organization reviews ([`reviews`]).
    review_days: HashMap<String, i32>,
    invitations: HashMap<String, (String, Invitation)>,
    pub(crate) authorization_audit: Vec<AuthorizationAuditEvent>,
    /// ADR-0253 §2 and §4.
    pub(crate) standing: crate::standing::MemoryStandingLog,
    issues: HashMap<String, Issue>,
    events: Vec<(String, IssueEvent)>,
    /// Plans always hold `steps: Some(..)` in here; `list_plans` strips them,
    /// mirroring what the header-only Postgres query returns.
    plans: HashMap<String, Plan>,
    runs: HashMap<String, Run>,
    /// ADR-0208 `field_revisions`, kept beside the rows because the model
    /// types do not carry them over the wire.
    issue_field_revisions: HashMap<String, crate::field_merge::FieldRevisions>,
    plan_field_revisions: HashMap<String, crate::field_merge::FieldRevisions>,
    /// Optional pinned timestamp for F06 seat-expiry admission checks; defaults
    /// to wall clock when `None`. Stored as a plain `i64` so reading it under
    /// `tables` lock can never invoke external code or re-enter the lock.
    pinned_now: Option<i64>,
}

/// Test double. Scopes by `org_id` in Rust on purpose — see the module note.
#[derive(Default, Clone)]
pub struct InMemoryStore {
    pub(crate) tables: Arc<RwLock<Tables>>,
}

pub(crate) fn wall_clock_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .and_then(|duration| i64::try_from(duration.as_millis()).ok())
        .unwrap_or(i64::MAX)
}

impl Tables {
    fn directory_paused(&self, org_id: &str, user_id: &str) -> bool {
        self.directories.get(org_id)
            .and_then(|d| d.users.get(user_id))
            .is_some_and(|u| !u.active)
    }

    pub(crate) fn member_paused(&self, org_id: &str, user_id: &str) -> bool {
        self.paused_members.contains_key(&(org_id.into(), user_id.into()))
    }

    pub(crate) fn active_org_role(&self, org_id: &str, user_id: &str) -> Option<OrgRole> {
        let key = (org_id.to_owned(), user_id.to_owned());
        if self.paused_members.contains_key(&key) {
            return None;
        }
        self.org_memberships.get(&key).copied()
    }

    pub(crate) fn is_seat_expired(&self, key: &(String, String, String), now: i64) -> bool {
        self.seat_expiry.get(key).is_some_and(|at| *at <= now)
    }

    pub(crate) fn active_workspace_role(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
        now: i64,
    ) -> Option<WorkspaceRole> {
        let key = (org_id.to_owned(), workspace_id.to_owned(), user_id.to_owned());
        if self.is_seat_expired(&key, now) || self.member_paused(org_id, user_id) {
            return None;
        }
        self.workspace_memberships.get(&key).copied()
    }

    pub(crate) fn now_ms(&self) -> i64 {
        self.pinned_now.unwrap_or_else(wall_clock_ms)
    }
}

impl InMemoryStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Pin the clock used by seat-expiry admission reads (`membership` /
    /// `list_workspace_memberships`).
    pub fn set_now(&self, now: i64) {
        self.tables.write().pinned_now = Some(now);
    }

    /// Pin a default clock only when the caller has not already installed one.
    #[cfg(test)]
    pub(crate) fn set_default_now(&self, now: i64) {
        let mut tables = self.tables.write();
        if tables.pinned_now.is_none() {
            tables.pinned_now = Some(now);
        }
    }

    pub(crate) fn now_ms(&self) -> i64 {
        self.tables.read().now_ms()
    }

    /// Move the write stamp of one issue, plan or run.
    #[cfg(test)]
    pub(crate) fn stamp_row(&self, id: &str, updated_at: i64) {
        let mut tables = self.tables.write();
        if let Some(row) = tables.issues.get_mut(id) { row.updated_at = updated_at; }
        if let Some(row) = tables.plans.get_mut(id) { row.updated_at = updated_at; }
        if let Some(row) = tables.runs.get_mut(id) { row.updated_at = updated_at; }
    }

    pub fn add_org_member(&self, org_id: &str, user_id: &str, role: OrgRole) {
        self.tables
            .write()
            .org_memberships
            .insert((org_id.to_owned(), user_id.to_owned()), role);
    }

    pub fn add_org(&self, org_id: &str, name: &str) {
        self.tables
            .write()
            .org_names
            .insert(org_id.to_owned(), name.to_owned());
    }

    /// Pretend a later write was lost, so a retry path can be exercised.
    #[cfg(test)]
    pub(crate) fn rewind_provisioning_state_for_tests(
        &self,
        operation_id: &str,
        state: ProvisioningState,
    ) {
        if let Some(operation) = self.tables.write().provisioning.get_mut(operation_id) {
            operation.state = state;
            operation.result = None;
        }
    }

    pub fn link_org_to_logto(&self, org_id: &str, logto_organization_id: &str) {
        self.tables
            .write()
            .org_logto_ids
            .insert(org_id.to_owned(), logto_organization_id.to_owned());
    }

    pub fn link_external_identity(
        &self,
        org_id: &str,
        provider: &str,
        tenant: Option<&str>,
        subject: &str,
        user_id: &str,
    ) {
        self.tables.write().external_identities.insert(
            (
                org_id.to_owned(),
                provider.to_owned(),
                tenant.unwrap_or_default().to_owned(),
                subject.to_owned(),
            ),
            user_id.to_owned(),
        );
    }

    pub fn add_workspace_member(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
        role: WorkspaceRole,
    ) {
        let key = (org_id.to_owned(), workspace_id.to_owned(), user_id.to_owned());
        let mut tables = self.tables.write();
        tables.seat_expiry.remove(&key);
        tables.workspace_memberships.insert(key, role);
    }

    /// A seat that ends at `expires_at`.
    pub fn add_workspace_member_until(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
        role: WorkspaceRole,
        expires_at: i64,
    ) {
        let key = (org_id.to_owned(), workspace_id.to_owned(), user_id.to_owned());
        let mut tables = self.tables.write();
        tables.workspace_memberships.insert(key.clone(), role);
        tables.seat_expiry.insert(key, expires_at);
    }

    pub fn add_workspace(&self, org_id: &str, workspace_id: &str, name: &str) {
        self.tables.write().workspaces.insert(
            (org_id.to_owned(), workspace_id.to_owned()),
            Workspace {
                id: workspace_id.to_owned(),
                org_id: org_id.to_owned(),
                name: name.to_owned(),
                created_at: 0,
                updated_at: 0,
                state: WorkspaceState::Active,
                archived_at: None,
                retired_at: None,
                purge_after: None,
                retire_grace_ms: RETIRE_GRACE_MS,
            },
        );
    }

    pub fn add_user(&self, user_id: &str, display_name: &str) {
        self.tables
            .write()
            .users
            .insert(user_id.to_owned(), display_name.to_owned());
    }
}

/// Org mutations share offboarding's standing barrier and lock owners plus
/// their participants in one ascending user-id order. In particular, transfer
/// never locks its target behind a separately locked (possibly larger) owner.
async fn pg_lock_org_memberships(
    transaction: &tokio_postgres::Transaction<'_>, org_id: &str, participants: &[&str],
) -> Result<Vec<tokio_postgres::Row>, StoreError> {
    crate::chat_store::pg_lock_invite_standing(transaction, org_id, true).await?;
    transaction.query(
        "SELECT user_id, role, paused_at FROM org_memberships WHERE org_id=$1 AND (role='owner' OR user_id=ANY($2)) ORDER BY user_id FOR UPDATE",
        &[&org_id, &participants],
    ).await.map_err(|error| StoreError::Database(error.to_string()))
}

pub(crate) async fn pg_member_paused(
    transaction: &tokio_postgres::Transaction<'_>, org_id: &str, user_id: &str,
) -> Result<bool, StoreError> {
    transaction.query_opt(
        "SELECT 1 FROM org_memberships WHERE org_id=$1 AND user_id=$2 AND paused_at IS NOT NULL",
        &[&org_id, &user_id],
    ).await.map(|row| row.is_some()).map_err(|e| StoreError::Database(e.to_string()))
}

async fn pg_withdraw_org_standing(
    transaction: &deadpool_postgres::Transaction<'_>, org_id: &str, user_id: &str, context: &AuthorizationContext,
) -> Result<Vec<String>, StoreError> {
    transaction
        .execute(
            "UPDATE organization_invitations SET revoked_at = $3, revoked_by = $4 \
             WHERE org_id = $1 AND created_by = $2 AND redeemed_at IS NULL AND revoked_at IS NULL",
            &[&org_id, &user_id, &context.now, &context.actor_user_id],
        )
        .await
        .map_err(|error| StoreError::Database(error.to_string()))?;
    crate::standing::pg_record(transaction, org_id, Some(user_id), None, crate::standing::StandingChangeKind::Offboarded, context.now).await?;
    // Serialize with grant issue and execution admission on the standing fence.
    // An old device must not regain access when the member is reinstated.
    transaction.execute("UPDATE resource_grants SET revoked_at=now(),revision=revision+1
        WHERE org_id=$1 AND revoked_at IS NULL AND $2 IN (owner_id,recipient_id,issuer_id)",
        &[&org_id, &user_id]).await.map_err(|e| StoreError::Database(e.to_string()))?;
    transaction.execute("UPDATE member_partitions SET state='quarantined',quarantined_at=now(),
        retention_expires_at=now()+interval '30 days',updated_at=now(),revision=revision+1
        WHERE org_id=$1 AND subject_id=$2 AND state='active'",
        &[&org_id, &user_id]).await.map_err(|e| StoreError::Database(e.to_string()))?;
    transaction.execute("UPDATE team_service_principals SET state='paused_owner_departed',revision=revision+1
        WHERE org_id=$1 AND responsible_user_id=$2 AND state='active'",
        &[&org_id, &user_id]).await.map_err(|e| StoreError::Database(e.to_string()))?;
    let affected = crate::chat_store::pg_cleanup_standing(transaction, org_id, None, user_id, true, context).await?;
    transaction.execute("UPDATE chat_session_invites SET status='revoked' WHERE org_id=$1 AND status='pending' AND (target_user_id=$2 OR created_by_user_id=$2)", &[&org_id, &user_id]).await.map_err(|e| StoreError::Database(e.to_string()))?;
    Ok(affected)
}

fn locked_member_paused(rows: &[tokio_postgres::Row], user_id: &str) -> bool {
    rows.iter().any(|row| row.get::<_, &str>("user_id") == user_id && row.get::<_, Option<i64>>("paused_at").is_some())
}

fn locked_org_role(rows: &[tokio_postgres::Row], user_id: &str) -> Result<Option<OrgRole>, StoreError> {
    if locked_member_paused(rows, user_id) {
        return Err(StoreError::Refused("member_paused"));
    }
    retained_org_role(rows, user_id)
}

fn retained_org_role(rows: &[tokio_postgres::Row], user_id: &str) -> Result<Option<OrgRole>, StoreError> {
    rows.iter().find(|row| row.get::<_, String>("user_id") == user_id)
        .map(|row| OrgRole::parse(&row.get::<_, String>("role")).map_err(|e| StoreError::Corrupt(e.to_string()))).transpose()
}

struct LockedTargetSeat {
    role: WorkspaceRole,
    active: bool,
}

async fn pg_authorize_workspace_mutation(
    transaction: &tokio_postgres::Transaction<'_>, org_id: &str, workspace_id: &str,
    actor: &str, target: &str, requested: Option<WorkspaceRole>, now: i64,
) -> Result<Option<LockedTargetSeat>, StoreError> {
    // Take the standing barrier, sorted org locks, then sorted workspace locks
    // for BOTH participants. Every membership mutation follows this order.
    let org_rows = pg_lock_org_memberships(transaction, org_id, &[actor, target]).await?;
    if requested.is_some() && locked_member_paused(&org_rows, target) {
        return Err(StoreError::Refused("member_paused"));
    }
    let participants = [actor, target];
    let rows = transaction.query(
        "SELECT user_id, role, expires_at FROM workspace_memberships WHERE org_id=$1 AND workspace_id=$2 AND user_id=ANY($3) ORDER BY user_id FOR UPDATE",
        &[&org_id, &workspace_id, &&participants[..]],
    ).await.map_err(|e| StoreError::Database(e.to_string()))?;
    let target_seat = rows
        .iter()
        .find(|row| row.get::<_, String>("user_id") == target)
        .map(|row| -> Result<LockedTargetSeat, StoreError> {
            let role = WorkspaceRole::parse(&row.get::<_, String>("role"))
                .map_err(|e| StoreError::Corrupt(e.to_string()))?;
            let active = row.get::<_, Option<i64>>("expires_at").is_none_or(|at| at > now);
            Ok(LockedTargetSeat { role, active })
        })
        .transpose()?;
    let active_role = |user: &str| rows.iter().find(|row| {
        row.get::<_, String>("user_id") == user
            && row.get::<_, Option<i64>>("expires_at").is_none_or(|at| at > now)
    })
        .map(|row| WorkspaceRole::parse(&row.get::<_, String>("role")).map_err(|e| StoreError::Corrupt(e.to_string()))).transpose();
    let target_role = target_seat.as_ref().map(|seat| seat.role);
    authorize_workspace_role_mutation(locked_org_role(&org_rows, actor)?, active_role(actor)?, target_role, requested)?;
    Ok(target_seat)
}

/// A seat granted with an end says so in its audit row, beside the role.
fn seat_grant_context(mut context: AuthorizationContext, expires_at: Option<i64>) -> AuthorizationContext {
    if let Some(at) = expires_at {
        if !context.source.is_object() {
            context.source = serde_json::json!({});
        }
        context.source["expiresAt"] = serde_json::json!(at);
    }
    context
}

/// Write one seat in the in-memory tables: every rule
/// [`Store::set_workspace_member`] states, plus an end for a seat granted now.
fn memory_write_workspace_seat(
    tables: &mut Tables, org_id: &str, workspace_id: &str, user_id: &str, role: WorkspaceRole,
    expires_at: Option<i64>, context: AuthorizationContext,
) -> Result<Vec<String>, StoreError> {
    if !tables.users.contains_key(user_id)
        || !tables
            .workspaces
            .contains_key(&(org_id.to_owned(), workspace_id.to_owned()))
    {
        return Err(StoreError::NotFound);
    }
    let actor_org = tables.active_org_role(org_id, &context.actor_user_id);
    let actor_workspace = tables.active_workspace_role(org_id, workspace_id, &context.actor_user_id, context.now);
    if tables.member_paused(org_id, user_id) {
        return Err(StoreError::Refused("member_paused"));
    }
    let target_workspace = tables.workspace_memberships.get(&(org_id.to_owned(), workspace_id.to_owned(), user_id.to_owned())).copied();
    authorize_workspace_role_mutation(actor_org, actor_workspace, target_workspace, Some(role))?;
    let old = tables.active_workspace_role(org_id, workspace_id, user_id, context.now);
    if context.source["updateOnly"] == true && old.is_none() {
        return Err(StoreError::Refused("seat_changed"));
    }
    if context.source["createOnly"] == true {
        if context.source["admitGuest"] != true && !tables.org_memberships.contains_key(&(org_id.to_owned(), user_id.to_owned())) {
            return Err(StoreError::NotFound);
        }
        if old.is_some() {
            return Err(StoreError::Refused("seat_already_exists"));
        }
    }
    // Seats are granted and changed only in an active workspace;
    // removing one (or leaving) stays possible in any state.
    workspace_refusal(&tables.workspaces, org_id, workspace_id)?;
    let key = (
        org_id.to_owned(),
        workspace_id.to_owned(),
        user_id.to_owned(),
    );
    // If the target row has already lapsed (waiting for the sweeper),
    // re-granting it clears the stale expiry instead of leaving the seat
    // immediately rejected and slated for deletion.
    tables.workspace_memberships.insert(key.clone(), role);
    if old.is_none() {
        match expires_at {
            Some(at) => tables.seat_expiry.insert(key, at),
            None => tables.seat_expiry.remove(&key),
        };
    }
    let lowered = old.is_some_and(|old| old.capability().permits(role.capability()) && old != role);
    if lowered {
        tables.standing.record(org_id, Some(user_id), Some(workspace_id), crate::standing::StandingChangeKind::WorkspaceRemoved, context.now);
    }
    let affected = if lowered {
        crate::chat_store::memory_cleanup_standing(tables, org_id, Some(workspace_id), user_id, false, &context)
    } else { Vec::new() };
    tables.authorization_audit.push(membership_audit_event(
        org_id,
        Some(workspace_id.to_owned()),
        user_id,
        "workspace.member.changed",
        old.map(|value| value.as_str().to_owned()),
        Some(role.as_str().to_owned()),
        seat_grant_context(context, expires_at),
    ));
    Ok(affected)
}

/// Write one seat inside the caller's transaction: every rule
/// [`Store::set_workspace_member`] states, plus an end for a seat granted now.
/// The caller commits, so a review can resolve its request with the seat.
async fn pg_write_workspace_seat(
    transaction: &deadpool_postgres::Transaction<'_>, org_id: &str, workspace_id: &str, user_id: &str, role: WorkspaceRole,
    expires_at: Option<i64>, context: AuthorizationContext,
) -> Result<Vec<String>, StoreError> {
    let old = pg_authorize_workspace_mutation(transaction, org_id, workspace_id, &context.actor_user_id, user_id, Some(role), context.now).await?
        .filter(|seat| seat.active)
        .map(|seat| seat.role.as_str().to_owned());
    // Seats are granted and changed only in an active workspace.
    pg_workspace_writable(transaction, org_id, workspace_id).await?;
    // A role change names a seat that is held now. One removed or lapsed
    // since the caller read the roster is not granted again.
    if context.source["updateOnly"] == true && old.is_none() {
        return Err(StoreError::Refused("seat_changed"));
    }
    // The membership locks above keep the org seat stable until commit.
    let create_only = context.source["createOnly"] == true;
    if create_only && context.source["admitGuest"] != true && transaction.query_opt(
        "SELECT 1 FROM org_memberships WHERE org_id = $1 AND user_id = $2",
        &[&org_id, &user_id],
    ).await.map_err(|error| StoreError::Database(error.to_string()))?.is_none() {
        return Err(StoreError::NotFound);
    }
    // Re-granting an expired-but-unswept seat clears the stale expiry.
    let changed = transaction
        .execute(
            "INSERT INTO workspace_memberships \
               (org_id, workspace_id, user_id, role, created_at, updated_at, expires_at) \
             VALUES ($1, $2, $3, $4, $5, $5, $7) \
             ON CONFLICT (org_id, workspace_id, user_id) DO UPDATE \
               SET role = EXCLUDED.role, \
                   updated_at = EXCLUDED.updated_at, \
                   expires_at = CASE \
                     WHEN workspace_memberships.expires_at IS NOT NULL \
                          AND workspace_memberships.expires_at <= $5 THEN EXCLUDED.expires_at \
                     ELSE workspace_memberships.expires_at \
                   END \
             WHERE NOT $6::boolean OR workspace_memberships.expires_at <= $5",
            &[
                &org_id,
                &workspace_id,
                &user_id,
                &role.as_str(),
                &context.now,
                &create_only,
                &expires_at,
            ],
        )
        .await
        .map_err(|error| StoreError::Database(error.to_string()))?;
    if changed == 0 {
        return Err(StoreError::Refused("seat_already_exists"));
    }
    let lowered = old.as_deref().and_then(|old| WorkspaceRole::parse(old).ok()).is_some_and(|old| old.capability().permits(role.capability()) && old != role);
    if lowered {
        crate::standing::pg_record(transaction, org_id, Some(user_id), Some(workspace_id), crate::standing::StandingChangeKind::WorkspaceRemoved, context.now).await?;
    }
    let affected = if lowered {
        crate::chat_store::pg_cleanup_standing(transaction, org_id, Some(workspace_id), user_id, false, &context).await?
    } else { Vec::new() };
    let event = membership_audit_event(
        org_id,
        Some(workspace_id.to_owned()),
        user_id,
        "workspace.member.changed",
        old,
        Some(role.as_str().to_owned()),
        seat_grant_context(context, expires_at),
    );
    insert_authorization_audit(transaction, &event).await?;
    Ok(affected)
}

/// The context the seat-expiry sweeper writes its rows under: nobody acted,
/// the seat's end came.
pub(crate) fn seat_expiry_context(now: i64, seat: &LapsedSeat) -> AuthorizationContext {
    AuthorizationContext {
        actor_user_id: "system".into(),
        reason: "workspace seat expired".into(),
        request_id: format!("seat-expiry-{now}-{}-{}", seat.workspace_id, seat.user_id),
        grant_id: None,
        source: serde_json::json!({ "trigger": "seat-expiry" }),
        now,
    }
}

/// The audit row for a seat's end changing (`workspace.member.expiry`) or
/// coming (`workspace.member.expired`), with both ends in `source`.
fn seat_expiry_audit_event(
    org_id: &str,
    workspace_id: &str,
    user_id: &str,
    action: &str,
    role: WorkspaceRole,
    previous: Option<i64>,
    next: Option<i64>,
    context: AuthorizationContext,
) -> AuthorizationAuditEvent {
    let mut context = context;
    if !context.source.is_object() {
        context.source = serde_json::json!({});
    }
    context.source["previousExpiresAt"] = serde_json::json!(previous);
    context.source["expiresAt"] = serde_json::json!(next);
    let removed = action == "workspace.member.expired";
    membership_audit_event(
        org_id,
        Some(workspace_id.to_owned()),
        user_id,
        action,
        Some(role.as_str().to_owned()),
        (!removed).then(|| role.as_str().to_owned()),
        context,
    )
}

/// Whether the seat still ends when the caller last saw it end. A caller
/// that does not say is not checked.
fn check_expected_expiry(context: &AuthorizationContext, current: Option<i64>) -> Result<(), StoreError> {
    match context.source.get("expectedExpiresAt") {
        Some(expected) if expected.as_i64() != current => Err(StoreError::Refused("seat_expiry_changed")),
        _ => Ok(()),
    }
}

/// One seat as a leave sees it: the holder's org role (None = guest) and
/// workspace role (None = no seat).
pub(crate) type SeatStanding = (Option<OrgRole>, Option<WorkspaceRole>);

/// May a person holding `seat` leave, and is the named successor fit?
///
/// A successor is honoured only from a maintainer, and only one already
/// seated here who is an org member: a guest maintainer could not manage the
/// roster (`workspace.members.manage` is not guest-allowed), and leaving
/// must never mint a seat. The handover is one for one, so leaving never
/// grows the maintainer count. Without a successor, a maintainer leaves only
/// while another org member still holds a maintainer seat.
///
/// The same rule reads the leaver: a guest holding a maintainer seat never
/// managed the roster, so they owe nobody a handover and have none to give.
pub(crate) fn plan_workspace_leave(
    leaver_org_role: Option<OrgRole>,
    seat: WorkspaceRole,
    other_managing_maintainers: usize,
    successor: Option<SeatStanding>,
) -> Result<(), StoreError> {
    let managing = seat == WorkspaceRole::Maintainer
        && cognia_tenant_auth::actions::may_manage_workspace_members(leaver_org_role, Some(seat));
    match successor {
        Some((org_role, workspace_role)) => {
            if !managing || org_role.is_none() || workspace_role.is_none() {
                return Err(StoreError::Refused("successor_ineligible"));
            }
            Ok(())
        }
        None if managing && other_managing_maintainers == 0 => {
            Err(StoreError::Refused("last_maintainer"))
        }
        None => Ok(()),
    }
}

/// The successor's audit row for a leave's handover: same actor and request
/// as the leave, with where the role came from in `source`.
fn handover_audit_event(
    org_id: &str,
    workspace_id: &str,
    successor: &str,
    old: Option<WorkspaceRole>,
    context: &AuthorizationContext,
) -> AuthorizationAuditEvent {
    let mut context = context.clone();
    context.source["handoverFrom"] = serde_json::json!(context.actor_user_id);
    membership_audit_event(
        org_id,
        Some(workspace_id.to_owned()),
        successor,
        "workspace.member.changed",
        old.map(|role| role.as_str().to_owned()),
        Some(WorkspaceRole::Maintainer.as_str().to_owned()),
        context,
    )
}

fn ensure_another_owner(
    memberships: &HashMap<(String, String), OrgRole>,
    org_id: &str,
    excluded_user_id: &str,
) -> Result<(), StoreError> {
    if memberships.iter().any(|((org, user), role)| {
        org == org_id && user != excluded_user_id && *role == OrgRole::Owner
    }) {
        Ok(())
    } else {
        Err(StoreError::LastOwner)
    }
}

fn invitation_role(invitation: &Invitation) -> Option<String> {
    invitation
        .org_role
        .map(|role| role.as_str().to_owned())
        .or_else(|| {
            invitation
                .workspace_role
                .map(|role| role.as_str().to_owned())
        })
}

#[allow(clippy::too_many_arguments)]
fn invitation_audit_event(
    invitation: &Invitation,
    action: &str,
    actor_user_id: String,
    target_user_id: Option<String>,
    old_role: Option<String>,
    new_role: Option<String>,
    reason: String,
    request_id: String,
    grant_id: Option<String>,
    source: serde_json::Value,
    now: i64,
) -> AuthorizationAuditEvent {
    AuthorizationAuditEvent {
        id: format!("aud_{}", uuid::Uuid::new_v4().simple()),
        org_id: invitation.org_id.clone(),
        workspace_id: invitation.workspace_id.clone(),
        actor_user_id,
        target_user_id,
        invitation_id: Some(invitation.id.clone()),
        action: action.to_owned(),
        old_role,
        new_role,
        reason,
        request_id,
        grant_id,
        source,
        created_at: now,
    }
}

/// The redemption's request metadata plus whether the person already held
/// the seat, in which case the audit's roles are the kept ones.
fn redemption_source(mut source: serde_json::Value, seat_existed: bool) -> serde_json::Value {
    if let Some(object) = source.as_object_mut() {
        object.insert("seatExisted".into(), serde_json::json!(seat_existed));
        source
    } else {
        serde_json::json!({ "seatExisted": seat_existed })
    }
}

fn memory_authorize_invitation(
    tables: &Tables,
    invitation: &Invitation,
    actor: &str,
    now: i64,
) -> Result<(), StoreError> {
    let actor_org = tables.active_org_role(&invitation.org_id, actor);
    let actor_workspace = match &invitation.workspace_id {
        Some(workspace_id) => {
            if !tables.workspaces.contains_key(&(invitation.org_id.clone(), workspace_id.clone())) {
                return Err(StoreError::NotFound);
            }
            tables.active_workspace_role(&invitation.org_id, workspace_id, actor, now)
        }
        None => None,
    };
    authorize_invitation_issue(invitation, actor_org, actor_workspace)
}

/// Lock the issuer's standing in the order every membership mutation uses
/// (barrier, org rows, workspace row) and judge the invitation against it.
async fn pg_authorize_invitation(
    transaction: &tokio_postgres::Transaction<'_>,
    invitation: &Invitation,
    actor: &str,
    now: i64,
) -> Result<(), StoreError> {
    let org_rows = pg_lock_org_memberships(transaction, &invitation.org_id, &[actor]).await?;
    let actor_org = locked_org_role(&org_rows, actor)?;
    let actor_workspace = match &invitation.workspace_id {
        Some(workspace_id) => {
            let exists = transaction
                .query_opt(
                    "SELECT 1 FROM workspaces WHERE org_id = $1 AND id = $2 FOR SHARE",
                    &[&invitation.org_id, workspace_id],
                )
                .await
                .map_err(|error| StoreError::Database(error.to_string()))?
                .is_some();
            if !exists {
                return Err(StoreError::NotFound);
            }
            transaction
                .query_opt(
                    "SELECT role FROM workspace_memberships \
                     WHERE org_id = $1 AND workspace_id = $2 AND user_id = $3 \
                       AND (expires_at IS NULL OR expires_at > $4) FOR UPDATE",
                    &[&invitation.org_id, workspace_id, &actor, &now],
                )
                .await
                .map_err(|error| StoreError::Database(error.to_string()))?
                .map(|row| {
                    WorkspaceRole::parse(&row.get::<_, String>("role"))
                        .map_err(|error| StoreError::Corrupt(error.to_string()))
                })
                .transpose()?
        }
        None => None,
    };
    authorize_invitation_issue(invitation, actor_org, actor_workspace)
}

fn membership_audit_event(
    org_id: &str,
    workspace_id: Option<String>,
    target_user_id: &str,
    action: &str,
    old_role: Option<String>,
    new_role: Option<String>,
    context: AuthorizationContext,
) -> AuthorizationAuditEvent {
    AuthorizationAuditEvent {
        id: format!("aud_{}", uuid::Uuid::new_v4().simple()),
        org_id: org_id.to_owned(),
        workspace_id,
        actor_user_id: context.actor_user_id,
        target_user_id: Some(target_user_id.to_owned()),
        invitation_id: None,
        action: action.to_owned(),
        old_role,
        new_role,
        reason: context.reason,
        request_id: context.request_id,
        grant_id: context.grant_id,
        source: context.source,
        created_at: context.now,
    }
}

/// Pausing and offboarding both end current work. The Host stream describes
/// effective standing, while the audit distinguishes these two decisions.
fn withdraw_org_standing(
    tables: &mut Tables, org_id: &str, user_id: &str, context: &AuthorizationContext,
) -> Vec<String> {
    for (_, invitation) in tables.invitations.values_mut() {
        if invitation.org_id == org_id
            && invitation.created_by == user_id
            && invitation.redeemed_at.is_none()
            && invitation.revoked_at.is_none()
        {
            invitation.revoked_at = Some(context.now);
        }
    }
    crate::chat_store::memory_revoke_offboarded_invites(tables, org_id, user_id);
    tables.standing.record(org_id, Some(user_id), None, crate::standing::StandingChangeKind::Offboarded, context.now);
    crate::chat_store::memory_cleanup_standing(tables, org_id, None, user_id, true, context)
}

fn authorize_member_pause(
    actor: Option<OrgRole>, target: Option<OrgRole>, is_self: bool,
) -> Result<OrgRole, StoreError> {
    let role = target.ok_or(StoreError::NotFound)?;
    if is_self || role == OrgRole::Owner {
        return Err(StoreError::Forbidden);
    }
    authorize_org_role_mutation(actor, Some(role), None)?;
    Ok(role)
}

fn pause_event(
    org_id: &str, user_id: &str, role: OrgRole, paused: bool, context: AuthorizationContext,
) -> AuthorizationAuditEvent {
    membership_audit_event(
        org_id, None, user_id,
        if paused { "org.member.paused" } else { "org.member.resumed" },
        Some(role.as_str().into()), Some(role.as_str().into()), context,
    )
}

#[async_trait]
impl Store for InMemoryStore {
    async fn feature_policy(&self, key: FeatureKey) -> Result<Option<FeaturePolicy>, StoreError> {
        Ok(self.tables.read().feature_policies.get(&key).cloned())
    }

    async fn feature_policies(&self) -> Result<Vec<FeaturePolicy>, StoreError> {
        let tables = self.tables.read();
        Ok(FeatureKey::ALL.into_iter().filter_map(|key| tables.feature_policies.get(&key).cloned()).collect())
    }

    async fn apply_feature_policy(
        &self, mut document: FeaturePolicy, base_revision: i64, operation_id: &str,
        reason: &str, principal: &str,
    ) -> Result<FeaturePolicy, StoreError> {
        let digest = policy_request_digest(&document, base_revision, operation_id, reason, principal)?;
        let mut tables = self.tables.write();
        if let Some(replay) = tables.feature_policy_replays.get(operation_id) {
            return if replay.request_sha256 == digest { Ok(replay.document.clone()) } else { Err(policy_conflict()) };
        }
        let current = tables.feature_policies.get(&document.feature_key);
        if current.map_or(0, |policy| policy.revision) != base_revision { return Err(policy_conflict()); }
        document.revision = base_revision + 1;
        let audit = serde_json::json!({
            "old_revision": base_revision, "new_revision": document.revision,
            "principal": principal, "reason": reason,
            "summary": policy_summary(current, &document, &digest),
        });
        tables.feature_policy_replays.insert(operation_id.into(), FeaturePolicyReplay {
            audit, request_sha256: digest, document: document.clone(),
        });
        tables.feature_policies.insert(document.feature_key, document.clone());
        Ok(document)
    }

    fn in_memory_session_file_store(&self) -> Option<crate::session_files::InMemorySessionFileStore> {
        Some(crate::session_files::InMemorySessionFileStore::from_store(self))
    }
    fn in_memory_object_records(&self) -> Option<crate::object_layer::InMemoryObjectRecords> {
        Some(crate::object_layer::InMemoryObjectRecords::from_store(self))
    }
    fn in_memory_chat_store(&self) -> Option<crate::chat_store::InMemoryChatStore> {
        Some(crate::chat_store::InMemoryChatStore::from_store(self))
    }
    async fn membership(
        &self,
        org_id: &str,
        user_id: &str,
        workspace_id: Option<&str>,
    ) -> Result<Membership, StoreError> {
        let now = self.now_ms();
        let tables = self.tables.read();
        if tables.standing.suspended(org_id) { return Err(StoreError::OrgSuspended); }
        Ok(Membership {
            org_role: tables.active_org_role(org_id, user_id),
            // An expired seat loses standing immediately on read, without
            // waiting for the background sweeper's next pass.
            workspace_role: workspace_id
                .and_then(|workspace| tables.active_workspace_role(org_id, workspace, user_id, now)),
        })
    }

    async fn org_suspended(&self, org_id: &str) -> Result<bool, StoreError> {
        Ok(self.tables.read().standing.suspended(org_id))
    }

    async fn set_org_suspension(
        &self,
        change: crate::standing::OrgSuspensionChange,
    ) -> Result<crate::standing::OrgSuspensionOutcome, StoreError> {
        let mut tables = self.tables.write();
        let exists = tables.org_names.contains_key(&change.org_id)
            || tables.org_memberships.keys().any(|(org, _)| *org == change.org_id);
        tables.standing.set_suspension(&change, exists)
    }

    async fn standing_changes_after(
        &self,
        after: i64,
        limit: usize,
    ) -> Result<crate::standing::StandingChangePage, StoreError> {
        Ok(self.tables.read().standing.page(after, limit))
    }

    async fn prune_standing_changes(&self, created_before: i64) -> Result<u64, StoreError> {
        Ok(self.tables.write().standing.prune(created_before))
    }

    async fn org_logto_id(&self, org_id: &str) -> Result<Option<String>, StoreError> {
        Ok(self.tables.read().org_logto_ids.get(org_id).cloned())
    }

    async fn user_for_external_identity(
        &self,
        org_id: &str,
        provider: &str,
        tenant: Option<&str>,
        subject: &str,
    ) -> Result<Option<String>, StoreError> {
        Ok(self
            .tables
            .read()
            .external_identities
            .get(&(
                org_id.to_owned(),
                provider.to_owned(),
                tenant.unwrap_or_default().to_owned(),
                subject.to_owned(),
            ))
            .cloned())
    }

    async fn list_workspace_memberships(
        &self,
        org_id: &str,
        user_id: &str,
    ) -> Result<Vec<WorkspaceMembershipRow>, StoreError> {
        let now = self.now_ms();
        let tables = self.tables.read();
        if tables.member_paused(org_id, user_id) {
            return Ok(Vec::new());
        }
        let mut workspaces: Vec<WorkspaceMembershipRow> = tables
            .workspace_memberships
            .iter()
            .filter(|(key, _)| {
                key.2 == user_id
                    && key.0 == org_id
                    && !tables.seat_expiry.get(*key).is_some_and(|at| *at <= now)
            })
            .map(|(key, role)| WorkspaceMembershipRow {
                workspace_id: key.1.clone(),
                role: *role,
                expires_at: tables.seat_expiry.get(key).copied(),
            })
            .collect();
        workspaces.sort_by(|left, right| left.workspace_id.cmp(&right.workspace_id));
        Ok(workspaces)
    }

    async fn list_workspaces(
        &self,
        org_id: &str,
        visible: Option<&[String]>,
    ) -> Result<Vec<Workspace>, StoreError> {
        let tables = self.tables.read();
        let mut rows: Vec<Workspace> = tables
            .workspaces
            .iter()
            .filter(|((org, workspace), _)| {
                org == org_id
                    && visible.is_none_or(|allowed| allowed.iter().any(|w| w == workspace))
            })
            .map(|(_, workspace)| workspace.clone())
            .collect();
        rows.sort_by(|left, right| left.name.cmp(&right.name).then(left.id.cmp(&right.id)));
        Ok(rows)
    }

    async fn list_workspace_members(
        &self,
        org_id: &str,
        workspace_id: &str,
    ) -> Result<Vec<WorkspaceMember>, StoreError> {
        let tables = self.tables.read();
        let mut rows: Vec<WorkspaceMember> = tables
            .workspace_memberships
            .iter()
            .filter(|((org, workspace, user), _)| {
                workspace == workspace_id && org == org_id && !tables.member_paused(org, user)
            })
            .map(|(key, role)| {
                let org_role = tables.org_memberships.get(&(org_id.to_owned(), key.2.clone())).copied();
                WorkspaceMember {
                    user_id: key.2.clone(),
                    display_name: tables.users.get(&key.2).cloned().unwrap_or_default(),
                    role: *role,
                    org_member: org_role.is_some(),
                    org_role,
                    expires_at: tables.seat_expiry.get(key).copied(),
                }
            })
            .collect();
        rows.sort_by(|left, right| left.user_id.cmp(&right.user_id));
        Ok(rows)
    }

    async fn org_member_names(
        &self,
        org_id: &str,
        limit: usize,
    ) -> Result<Vec<OrgMemberName>, StoreError> {
        let tables = self.tables.read();
        let mut rows: Vec<OrgMemberName> = tables
            .org_memberships
            .keys()
            .filter(|(org, _)| org == org_id)
            .map(|(_, user)| OrgMemberName {
                user_id: user.clone(),
                display_name: tables.users.get(user).cloned().unwrap_or_default(),
            })
            .collect();
        rows.sort_by(|left, right| left.user_id.cmp(&right.user_id));
        rows.truncate(limit);
        Ok(rows)
    }

    async fn find_org_people(
        &self,
        org_id: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<OrgMemberName>, StoreError> {
        let needle = query.to_lowercase();
        let mut rows = self.org_member_names(org_id, usize::MAX).await?;
        rows.retain(|person| {
            person.display_name.to_lowercase().contains(&needle) || person.user_id.to_lowercase().contains(&needle)
        });
        rows.sort_by_cached_key(|person| (person.display_name.to_lowercase(), person.user_id.clone()));
        rows.truncate(limit);
        Ok(rows)
    }

    async fn org_roster(&self, org_id: &str, after: &str, query: &str, paused_only: bool, limit: usize) -> Result<Vec<OrgRosterPerson>, StoreError> {
        let tables = self.tables.read();
        let mut people: std::collections::BTreeMap<String, OrgRosterPerson> = std::collections::BTreeMap::new();
        let person = |user: &str| OrgRosterPerson {
            user_id: user.to_owned(),
            display_name: tables.users.get(user).cloned().unwrap_or_default(),
            org_role: tables.org_memberships.get(&(org_id.to_owned(), user.to_owned())).copied(),
            paused_at: tables.paused_members.get(&(org_id.into(), user.into())).copied(),
            paused_by_directory: tables.directory_paused(org_id, user),
            seats: Vec::new(),
        };
        for (org, user) in tables.org_memberships.keys() {
            if org == org_id {
                people.entry(user.clone()).or_insert_with(|| person(user));
            }
        }
        for ((org, workspace_id, user), role) in &tables.workspace_memberships {
            if org != org_id {
                continue;
            }
            let workspace_name = tables.workspaces.get(&(org_id.to_owned(), workspace_id.clone()))
                .map(|workspace| workspace.name.clone())
                .unwrap_or_default();
            let expires_at = tables.seat_expiry.get(&(org.clone(), workspace_id.clone(), user.clone())).copied();
            people.entry(user.clone()).or_insert_with(|| person(user)).seats.push(OrgRosterSeat {
                workspace_id: workspace_id.clone(),
                workspace_name,
                role: *role,
                expires_at,
            });
        }
        let needle = query.to_lowercase();
        Ok(people.into_values().filter(|person| {
            (!paused_only || person.paused_at.is_some()) && person.user_id.as_str() > after && (needle.is_empty()
                || person.user_id.to_lowercase().contains(&needle)
                || person.display_name.to_lowercase().contains(&needle)
                || person.seats.iter().any(|seat| seat.workspace_name.to_lowercase().contains(&needle)))
        }).take(limit).map(|mut person| {
            person.seats.sort_by(|left, right| left.workspace_id.cmp(&right.workspace_id));
            person
        }).collect())
    }

    async fn human_is_workspace_member(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
    ) -> Result<bool, StoreError> {
        let now = self.now_ms();
        let tables = self.tables.read();
        Ok(tables.users.contains_key(user_id)
            && tables
                .active_workspace_role(org_id, workspace_id, user_id, now)
                .is_some())
    }

    async fn create_invitation(&self, input: NewInvitation) -> Result<Invitation, StoreError> {
        let mut tables = self.tables.write();
        if tables
            .invitations
            .values()
            .any(|(hash, _)| hash == &input.token_hash)
        {
            return Err(StoreError::Conflict(serde_json::json!({
                "error": "duplicate invitation token"
            })));
        }
        let invitation = input.invitation;
        memory_authorize_invitation(&tables, &invitation, &input.context.actor_user_id, input.context.now)?;
        if let Some(workspace_id) = &invitation.workspace_id {
            workspace_refusal(&tables.workspaces, &invitation.org_id, workspace_id)?;
        }
        tables.invitations.insert(
            invitation.id.clone(),
            (input.token_hash, invitation.clone()),
        );
        let context = input.context;
        tables.authorization_audit.push(invitation_audit_event(
            &invitation,
            "invitation.created",
            context.actor_user_id,
            None,
            None,
            invitation_role(&invitation),
            context.reason,
            context.request_id,
            context.grant_id,
            context.source,
            context.now,
        ));
        Ok(invitation)
    }

    async fn get_invitation(
        &self,
        org_id: &str,
        invitation_id: &str,
    ) -> Result<Option<Invitation>, StoreError> {
        Ok(self
            .tables
            .read()
            .invitations
            .get(invitation_id)
            .map(|(_, invitation)| invitation)
            .filter(|invitation| invitation.org_id == org_id)
            .cloned())
    }

    async fn list_invitations(&self, org_id: &str, query: &InvitationQuery) -> Result<Vec<Invitation>, StoreError> {
        let mut rows: Vec<Invitation> = self
            .tables
            .read()
            .invitations
            .values()
            .map(|(_, invitation)| invitation)
            .filter(|invitation| invitation.org_id == org_id && query.matches(invitation))
            .cloned()
            .collect();
        rows.sort_by(|left, right| {
            right
                .created_at
                .cmp(&left.created_at)
                .then_with(|| right.id.cmp(&left.id))
        });
        rows.truncate(query.limit.clamp(1, INVITATION_LIST_CAP));
        Ok(rows)
    }

    async fn revoke_invitation(
        &self,
        org_id: &str,
        invitation_id: &str,
        context: AuthorizationContext,
    ) -> Result<Invitation, StoreError> {
        let mut tables = self.tables.write();
        let current = tables
            .invitations
            .get(invitation_id)
            .map(|(_, invitation)| invitation)
            .filter(|invitation| invitation.org_id == org_id)
            .cloned()
            .ok_or(StoreError::NotFound)?;
        // The withdrawer's standing is judged under the write's lock.
        memory_authorize_invitation(&tables, &current, &context.actor_user_id, context.now)?;
        let invitation = tables
            .invitations
            .get_mut(invitation_id)
            .map(|(_, invitation)| invitation)
            .expect("resolved above under the same lock");
        if invitation.redeemed_at.is_some() || invitation.revoked_at.is_some() {
            return Err(StoreError::InvitationUnavailable);
        }
        invitation.revoked_at = Some(context.now);
        let invitation = invitation.clone();
        tables.authorization_audit.push(invitation_audit_event(
            &invitation,
            "invitation.revoked",
            context.actor_user_id,
            None,
            invitation_role(&invitation),
            None,
            context.reason,
            context.request_id,
            context.grant_id,
            context.source,
            context.now,
        ));
        Ok(invitation)
    }

    async fn accept_invitation(
        &self,
        input: AcceptInvitation,
    ) -> Result<AcceptedInvitation, StoreError> {
        let mut tables = self.tables.write();
        // A suspended organization admits nobody, whichever door the
        // redemption came through.
        if tables.standing.suspended(&input.org_id) {
            return Err(StoreError::OrgSuspended);
        }
        let invitation_id = tables
            .invitations
            .iter()
            .find(|(_, (hash, invitation))| {
                hash == &input.token_hash && invitation.org_id == input.org_id
            })
            .map(|(id, _)| id.clone())
            .ok_or(StoreError::InvitationUnavailable)?;
        let invitation = tables
            .invitations
            .get(&invitation_id)
            .map(|(_, invitation)| invitation.clone())
            .ok_or(StoreError::InvitationUnavailable)?;
        if invitation.redeemed_at.is_some()
            || invitation.revoked_at.is_some()
            || invitation.expires_at < input.now
        {
            return Err(StoreError::InvitationUnavailable);
        }
        // An archived or retired workspace admits nobody new.
        if let Some(workspace_id) = &invitation.workspace_id {
            workspace_refusal(&tables.workspaces, &input.org_id, workspace_id)?;
        }

        let identity_key = (
            input.org_id.clone(),
            input.identity_provider.clone(),
            input.identity_tenant.clone(),
            input.identity_subject.clone(),
        );
        let user_id = tables
            .external_identities
            .get(&identity_key)
            .cloned()
            .unwrap_or_else(|| format!("usr_{}", uuid::Uuid::new_v4().simple()));
        if tables.member_paused(&input.org_id, &user_id) {
            return Err(StoreError::Refused("member_paused"));
        }
        tables
            .users
            .entry(user_id.clone())
            .or_insert(input.display_name);
        tables
            .external_identities
            .insert(identity_key, user_id.clone());
        // An invitation admits; it never changes a seat already held.
        // Raising or lowering one is a role change with its own rules and
        // audit, so a re-invited member keeps the role they have, as the
        // Postgres store does (`ON CONFLICT DO NOTHING`).
        let (previous_role, seat_role) = if let Some(role) = invitation.org_role {
            let key = (input.org_id.clone(), user_id.clone());
            let previous = tables.org_memberships.get(&key).copied();
            let held = *tables.org_memberships.entry(key).or_insert(role);
            (previous.map(|role| role.as_str().to_owned()), Some(held.as_str().to_owned()))
        } else if let (Some(workspace_id), Some(role)) =
            (&invitation.workspace_id, invitation.workspace_role)
        {
            if !tables
                .workspaces
                .contains_key(&(input.org_id.clone(), workspace_id.clone()))
            {
                return Err(StoreError::NotFound);
            }
            let key = (input.org_id.clone(), workspace_id.clone(), user_id.clone());
            // An expired-but-unswept seat is not an active seat. Only an
            // active seat is preserved; an expired row is overwritten with the new
            // invitation's role and expiry so the redeemed token actually takes effect.
            let previous = tables.active_workspace_role(&input.org_id, workspace_id, &user_id, input.now);
            let held = if let Some(existing) = previous {
                existing
            } else {
                tables.workspace_memberships.insert(key.clone(), role);
                match invitation.seat_expires_at {
                    Some(at) => tables.seat_expiry.insert(key, at),
                    None => tables.seat_expiry.remove(&key),
                };
                role
            };
            (previous.map(|role| role.as_str().to_owned()), Some(held.as_str().to_owned()))
        } else {
            (None, None)
        };

        let redeemed = tables
            .invitations
            .get_mut(&invitation_id)
            .map(|(_, invitation)| invitation)
            .expect("invitation was resolved above");
        redeemed.redeemed_at = Some(input.now);
        redeemed.redeemed_by = Some(user_id.clone());
        let redeemed = redeemed.clone();
        tables.authorization_audit.push(invitation_audit_event(
            &redeemed,
            "invitation.redeemed",
            user_id.clone(),
            Some(user_id.clone()),
            previous_role.clone(),
            seat_role,
            "invitation redeemed".into(),
            input.request_id,
            None,
            redemption_source(input.source, previous_role.is_some()),
            input.now,
        ));
        Ok(AcceptedInvitation {
            invitation: redeemed,
            user_id,
        })
    }

    // ── Account control plane ────────────────────────────────────────────────

    async fn list_account_memberships(
        &self,
        subject: &SubjectRef,
    ) -> Result<Vec<AccountMembership>, StoreError> {
        let now = self.now_ms();
        let tables = self.tables.read();
        let mut rows = Vec::new();
        for ((org_id, provider, tenant, subject_value), user_id) in &tables.external_identities {
            // A subject with no tenant claim is asked about across every
            // organization. A tenant narrows. Same rule as migration 0009.
            let tenant_matches = match subject.tenant.as_deref() {
                None => true,
                Some(wanted) => tenant == wanted,
            };
            if provider != &subject.provider || subject_value != &subject.subject || !tenant_matches
                || tables.member_paused(org_id, user_id)
            {
                continue;
            }
            let org_role = tables
                .org_memberships
                .get(&(org_id.clone(), user_id.clone()))
                .copied();
            let workspace_count = tables
                .workspace_memberships
                .keys()
                .filter(|key| {
                    key.0 == *org_id && key.2 == *user_id && !tables.is_seat_expired(key, now)
                })
                .count();
            if org_role.is_none() && workspace_count == 0 {
                // Linked but recruited into nothing: not a membership.
                continue;
            }
            rows.push(AccountMembership {
                org_id: org_id.clone(),
                org_name: tables
                    .org_names
                    .get(org_id)
                    .cloned()
                    .unwrap_or_else(|| org_id.clone()),
                logto_organization_id: tables.org_logto_ids.get(org_id).cloned(),
                user_id: user_id.clone(),
                org_role,
                workspace_count,
            });
        }
        rows.sort_by(|left, right| left.org_id.cmp(&right.org_id));
        Ok(rows)
    }

    async fn find_invitation_by_token_hash(
        &self,
        token_hash: &str,
    ) -> Result<Option<Invitation>, StoreError> {
        Ok(self
            .tables
            .read()
            .invitations
            .values()
            .find(|(hash, _)| hash == token_hash)
            .map(|(_, invitation)| invitation.clone()))
    }

    async fn get_provisioning_operation(
        &self,
        operation_id: &str,
        subject: &SubjectRef,
    ) -> Result<Option<ProvisioningOperation>, StoreError> {
        Ok(self
            .tables
            .read()
            .provisioning
            .get(operation_id)
            .filter(|operation| operation.subject.same_person(subject))
            .cloned())
    }

    async fn put_provisioning_operation(
        &self,
        operation: ProvisioningOperation,
    ) -> Result<(), StoreError> {
        let mut tables = self.tables.write();
        if let Some(existing) = tables.provisioning.get(&operation.id) {
            if !existing.subject.same_person(&operation.subject) {
                return Err(StoreError::Policy(
                    "a provisioning operation belongs to the subject that started it".into(),
                ));
            }
            if existing.state > operation.state {
                return Err(StoreError::Policy(
                    "a provisioning operation never moves backwards".into(),
                ));
            }
        }
        tables.provisioning.insert(operation.id.clone(), operation);
        Ok(())
    }

    async fn reserve_bootstrap_credential(
        &self,
        credential_hash: &str,
        operation_id: &str,
        now: i64,
    ) -> Result<(), StoreError> {
        let mut tables = self.tables.write();
        match tables.bootstrap_credentials.get(credential_hash) {
            None => {
                tables.bootstrap_credentials.insert(
                    credential_hash.to_owned(),
                    BootstrapCredentialRow {
                        reserved_by_operation: operation_id.to_owned(),
                        reserved_at: now,
                        consumed_at: None,
                    },
                );
                Ok(())
            }
            // The same operation may always resume, even after it consumed
            // the credential: its last write may not have landed.
            Some(row) if row.reserved_by_operation == operation_id => Ok(()),
            Some(_) => Err(StoreError::BootstrapCredentialConsumed),
        }
    }

    async fn consume_bootstrap_credential(
        &self,
        credential_hash: &str,
        operation_id: &str,
        _user_id: &str,
        _org_id: &str,
        now: i64,
    ) -> Result<(), StoreError> {
        let mut tables = self.tables.write();
        match tables.bootstrap_credentials.get_mut(credential_hash) {
            Some(row) if row.reserved_by_operation == operation_id => {
                row.consumed_at.get_or_insert(now);
                Ok(())
            }
            _ => Err(StoreError::BootstrapCredentialConsumed),
        }
    }

    async fn bootstrap_account(
        &self,
        input: BootstrapAccount,
    ) -> Result<BootstrappedAccount, StoreError> {
        let mut tables = self.tables.write();
        tables
            .org_names
            .insert(input.org_id.clone(), input.org_name.clone());
        tables
            .org_logto_ids
            .insert(input.org_id.clone(), input.logto_organization_id.clone());
        tables
            .users
            .insert(input.user_id.clone(), input.display_name.clone());
        tables.external_identities.insert(
            (
                input.org_id.clone(),
                input.subject.provider.clone(),
                input.subject.tenant.clone().unwrap_or_default(),
                input.subject.subject.clone(),
            ),
            input.user_id.clone(),
        );
        tables.org_memberships.insert(
            (input.org_id.clone(), input.user_id.clone()),
            OrgRole::Owner,
        );
        tables.authorization_audit.push(membership_audit_event(
            &input.org_id,
            None,
            &input.user_id,
            "account.bootstrapped",
            None,
            Some("owner".into()),
            AuthorizationContext {
                actor_user_id: input.user_id.clone(),
                reason: "deployment bootstrap claimed".into(),
                request_id: input.request_id,
                grant_id: None,
                source: input.source,
                now: input.now,
            },
        ));
        Ok(BootstrappedAccount {
            org_id: input.org_id,
            user_id: input.user_id,
            logto_organization_id: input.logto_organization_id,
        })
    }

    async fn set_org_member(
        &self,
        org_id: &str,
        user_id: &str,
        role: OrgRole,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError> {
        let mut tables = self.tables.write();
        if !tables.users.contains_key(user_id) {
            return Err(StoreError::NotFound);
        }
        let key = (org_id.to_owned(), user_id.to_owned());
        if tables.paused_members.contains_key(&key) {
            return Err(StoreError::Refused("member_paused"));
        }
        let old = tables.org_memberships.get(&key).copied();
        let actor = tables.active_org_role(org_id, &context.actor_user_id);
        authorize_org_role_mutation(actor, old, Some(role))?;
        if old == Some(OrgRole::Owner) && role != OrgRole::Owner {
            ensure_another_owner(&tables.org_memberships, org_id, user_id)?;
        }
        tables.org_memberships.insert(key, role);
        if old != Some(role) {
            tables.standing.record(org_id, Some(user_id), None, crate::standing::StandingChangeKind::RoleChanged, context.now);
        }
        let affected = if old.is_some_and(OrgRole::can_traverse_workspaces) && role == OrgRole::Member {
            crate::chat_store::memory_cleanup_standing(&mut tables, org_id, None, user_id, false, &context)
        } else { Vec::new() };
        tables.authorization_audit.push(membership_audit_event(
            org_id,
            None,
            user_id,
            "org.member.changed",
            old.map(|value| value.as_str().to_owned()),
            Some(role.as_str().to_owned()),
            context,
        ));
        Ok(affected)
    }

    async fn set_org_member_paused(
        &self, org_id: &str, user_id: &str, paused: bool, context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError> {
        let mut tables = self.tables.write();
        let key = (org_id.to_owned(), user_id.to_owned());
        let role = authorize_member_pause(
            tables.active_org_role(org_id, &context.actor_user_id),
            tables.org_memberships.get(&key).copied(),
            context.actor_user_id == user_id,
        )?;
        if paused == tables.paused_members.contains_key(&key) {
            return Ok(Vec::new());
        }
        if !paused && tables.directory_paused(org_id, user_id) {
            return Err(StoreError::Refused("directory_paused"));
        }
        let affected = if paused {
            tables.paused_members.insert(key, context.now);
            withdraw_org_standing(&mut tables, org_id, user_id, &context)
        } else {
            tables.paused_members.remove(&key);
            tables.standing.record(org_id, Some(user_id), None, crate::standing::StandingChangeKind::RoleChanged, context.now);
            Vec::new()
        };
        tables.authorization_audit.push(pause_event(org_id, user_id, role, paused, context));
        Ok(affected)
    }

    async fn transfer_org_ownership(
        &self, org_id: &str, to_user_id: &str, previous_owner_role: OrgRole,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError> {
        let mut tables = self.tables.write();
        let actor = context.actor_user_id.clone();
        if actor == to_user_id || previous_owner_role == OrgRole::Owner {
            return Err(StoreError::Policy("invalid ownership transfer".into()));
        }
        if tables.org_memberships.get(&(org_id.into(), actor.clone())) != Some(&OrgRole::Owner) {
            return Err(StoreError::OwnershipConflict);
        }
        let target_key = (org_id.to_owned(), to_user_id.to_owned());
        let old = tables.active_org_role(org_id, to_user_id).ok_or(StoreError::NotFound)?;
        if old == OrgRole::Owner { return Err(StoreError::OwnershipConflict); }
        tables.org_memberships.insert(target_key, OrgRole::Owner);
        tables.org_memberships.insert((org_id.into(), actor.clone()), previous_owner_role);
        for user in [to_user_id, actor.as_str()] {
            tables.standing.record(org_id, Some(user), None, crate::standing::StandingChangeKind::RoleChanged, context.now);
        }
        let affected = if previous_owner_role == OrgRole::Member {
            crate::chat_store::memory_cleanup_standing(&mut tables, org_id, None, &actor, false, &context)
        } else { Vec::new() };
        tables.authorization_audit.push(membership_audit_event(
            org_id, None, to_user_id, "org.ownership.transferred",
            Some(old.as_str().into()), Some("owner".into()), context,
        ));
        Ok(affected)
    }

    async fn offboard_org_member(
        &self,
        org_id: &str,
        user_id: &str,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError> {
        let mut tables = self.tables.write();
        let key = (org_id.to_owned(), user_id.to_owned());
        let old = tables
            .org_memberships
            .get(&key)
            .copied()
            .ok_or(StoreError::NotFound)?;
        let actor = tables.active_org_role(org_id, &context.actor_user_id);
        authorize_org_role_mutation(actor, Some(old), None)?;
        // HTTP authorization records its target snapshot. Direct store callers
        // may omit it, retaining the existing offboarding API behavior.
        if context.source.get("expectedTargetOrgRole").and_then(serde_json::Value::as_str)
            .is_some_and(|expected| expected != old.as_str()) {
            return Err(StoreError::OwnershipConflict);
        }
        if old == OrgRole::Owner {
            ensure_another_owner(&tables.org_memberships, org_id, user_id)?;
        }
        tables.paused_members.remove(&key);
        tables.org_memberships.remove(&key);
        tables
            .workspace_memberships
            .retain(|(org, _, user), _| !(org == org_id && user == user_id));
        let affected = withdraw_org_standing(&mut tables, org_id, user_id, &context);
        tables.authorization_audit.push(membership_audit_event(
            org_id,
            None,
            user_id,
            "org.member.offboarded",
            Some(old.as_str().to_owned()),
            None,
            context,
        ));
        Ok(affected)
    }

    async fn set_workspace_member(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
        role: WorkspaceRole,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError> {
        memory_write_workspace_seat(&mut self.tables.write(), org_id, workspace_id, user_id, role, None, context)
    }

    async fn remove_workspace_member(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError> {
        let mut tables = self.tables.write();
        let actor_org = tables.active_org_role(org_id, &context.actor_user_id);
        let actor_workspace = tables.active_workspace_role(org_id, workspace_id, &context.actor_user_id, context.now);
        let target_workspace = tables.workspace_memberships.get(&(org_id.to_owned(), workspace_id.to_owned(), user_id.to_owned())).copied();
        authorize_workspace_role_mutation(actor_org, actor_workspace, target_workspace, None)?;
        let old = tables
            .workspace_memberships
            .remove(&(
                org_id.to_owned(),
                workspace_id.to_owned(),
                user_id.to_owned(),
            ))
            .ok_or(StoreError::NotFound)?;
        tables.standing.record(org_id, Some(user_id), Some(workspace_id), crate::standing::StandingChangeKind::WorkspaceRemoved, context.now);
        // Recomputed, not forced: the seat is already gone, and an org owner or
        // admin keeps the standing their org role gives them.
        let affected = crate::chat_store::memory_cleanup_standing(&mut tables, org_id, Some(workspace_id), user_id, false, &context);
        tables.authorization_audit.push(membership_audit_event(
            org_id,
            Some(workspace_id.to_owned()),
            user_id,
            "workspace.member.removed",
            Some(old.as_str().to_owned()),
            None,
            context,
        ));
        Ok(affected)
    }

    async fn create_workspace(
        &self,
        org_id: &str,
        workspace_id: &str,
        name: &str,
        context: AuthorizationContext,
    ) -> Result<Workspace, StoreError> {
        let mut tables = self.tables.write();
        let actor = tables.active_org_role(org_id, &context.actor_user_id);
        authorize_workspace_lifecycle(actor)?;
        let key = (org_id.to_owned(), workspace_id.to_owned());
        if tables.workspaces.contains_key(&key) {
            return Err(StoreError::Refused("workspace_exists"));
        }
        let workspace = Workspace {
            id: workspace_id.to_owned(),
            org_id: org_id.to_owned(),
            name: name.to_owned(),
            created_at: context.now,
            updated_at: context.now,
            state: WorkspaceState::Active,
            archived_at: None,
            retired_at: None,
            purge_after: None,
            retire_grace_ms: RETIRE_GRACE_MS,
        };
        tables.workspaces.insert(key, workspace.clone());
        tables
            .authorization_audit
            .push(workspace_audit_event(None, &workspace, "workspace.created", &context));
        Ok(workspace)
    }

    async fn change_workspace(
        &self,
        org_id: &str,
        workspace_id: &str,
        change: WorkspaceChange,
        context: AuthorizationContext,
    ) -> Result<Workspace, StoreError> {
        let mut tables = self.tables.write();
        let actor = tables.active_org_role(org_id, &context.actor_user_id);
        authorize_workspace_lifecycle(actor)?;
        let key = (org_id.to_owned(), workspace_id.to_owned());
        let current = tables.workspaces.get(&key).cloned().ok_or(StoreError::NotFound)?;
        let (next, actions) = apply_workspace_change(&current, &change, context.now)?;
        if actions.is_empty() {
            return Ok(current);
        }
        tables.workspaces.insert(key, next.clone());
        for action in actions {
            tables
                .authorization_audit
                .push(workspace_audit_event(Some(&current), &next, action, &context));
        }
        Ok(next)
    }

    async fn workspace_state(&self, org_id: &str, workspace_id: &str) -> Result<Option<WorkspaceState>, StoreError> {
        Ok(self
            .tables
            .read()
            .workspaces
            .get(&(org_id.to_owned(), workspace_id.to_owned()))
            .map(|workspace| workspace.state))
    }

    async fn purgeable_workspaces(
        &self,
        now: i64,
        after: Option<&PurgeableWorkspace>,
        limit: usize,
    ) -> Result<Vec<PurgeableWorkspace>, StoreError> {
        let tables = self.tables.read();
        let mut due: Vec<PurgeableWorkspace> = tables
            .workspaces
            .values()
            .filter(|workspace| workspace.state == WorkspaceState::Retired)
            .filter_map(|workspace| {
                workspace.purge_after.filter(|at| *at <= now).map(|purge_after| PurgeableWorkspace {
                    purge_after,
                    org_id: workspace.org_id.clone(),
                    workspace_id: workspace.id.clone(),
                })
            })
            .filter(|workspace| after.is_none_or(|after| workspace > after))
            .collect();
        due.sort();
        due.truncate(limit);
        Ok(due)
    }

    async fn purge_workspace(&self, org_id: &str, workspace_id: &str, now: i64) -> Result<Option<Vec<String>>, StoreError> {
        let mut tables = self.tables.write();
        let tables = &mut *tables;
        let Some(workspace) = tables
            .workspaces
            .get(&(org_id.to_owned(), workspace_id.to_owned()))
            .cloned()
        else {
            return Ok(None);
        };
        if workspace.state != WorkspaceState::Retired || workspace.purge_after.is_none_or(|at| at > now) {
            return Ok(None);
        }
        let seats = memory_purge_workspace(tables, org_id, workspace_id, now);
        for user in &seats {
            tables.standing.record(org_id, Some(user), Some(workspace_id), crate::standing::StandingChangeKind::WorkspaceRemoved, now);
        }
        tables.authorization_audit.push(workspace_audit_event(
            Some(&workspace),
            &workspace,
            "workspace.purged",
            &workspace_purge_context(now, workspace_id),
        ));
        Ok(Some(seats))
    }

    async fn set_workspace_seat_expiry(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
        expires_at: Option<i64>,
        context: AuthorizationContext,
    ) -> Result<(), StoreError> {
        let mut tables = self.tables.write();
        let key = (org_id.to_owned(), workspace_id.to_owned(), user_id.to_owned());
        let actor_org = tables.active_org_role(org_id, &context.actor_user_id);
        let actor_workspace = tables.active_workspace_role(org_id, workspace_id, &context.actor_user_id, context.now);
        let seat = tables.workspace_memberships.get(&key).copied();
        authorize_workspace_role_mutation(actor_org, actor_workspace, seat, seat)?;
        let seat = seat.ok_or(StoreError::NotFound)?;
        workspace_refusal(&tables.workspaces, org_id, workspace_id)?;
        check_expected_expiry(&context, tables.seat_expiry.get(&key).copied())?;
        let previous = match expires_at {
            Some(at) => tables.seat_expiry.insert(key, at),
            None => tables.seat_expiry.remove(&key),
        };
        tables.authorization_audit.push(seat_expiry_audit_event(
            org_id, workspace_id, user_id, "workspace.member.expiry", seat, previous, expires_at, context,
        ));
        Ok(())
    }

    async fn lapsed_seats(&self, now: i64, after: Option<&LapsedSeat>, limit: usize) -> Result<Vec<LapsedSeat>, StoreError> {
        let tables = self.tables.read();
        let mut lapsed: Vec<LapsedSeat> = tables
            .seat_expiry
            .iter()
            .filter(|(key, at)| **at <= now && tables.workspace_memberships.contains_key(*key))
            .map(|((org_id, workspace_id, user_id), at)| LapsedSeat {
                expires_at: *at,
                org_id: org_id.clone(),
                workspace_id: workspace_id.clone(),
                user_id: user_id.clone(),
            })
            .filter(|seat| after.is_none_or(|after| seat > after))
            .collect();
        lapsed.sort();
        lapsed.truncate(limit);
        Ok(lapsed)
    }

    async fn expire_workspace_seat(&self, seat: &LapsedSeat, now: i64) -> Result<Option<Vec<String>>, StoreError> {
        let mut tables = self.tables.write();
        let key = (seat.org_id.clone(), seat.workspace_id.clone(), seat.user_id.clone());
        let Some(ends) = tables.seat_expiry.get(&key).copied().filter(|at| *at <= now) else { return Ok(None) };
        let Some(role) = tables.workspace_memberships.remove(&key) else { return Ok(None) };
        tables.seat_expiry.remove(&key);
        let context = seat_expiry_context(now, seat);
        tables.standing.record(&seat.org_id, Some(&seat.user_id), Some(&seat.workspace_id), crate::standing::StandingChangeKind::WorkspaceRemoved, now);
        let affected = crate::chat_store::memory_cleanup_standing(&mut tables, &seat.org_id, Some(&seat.workspace_id), &seat.user_id, false, &context);
        tables.authorization_audit.push(seat_expiry_audit_event(
            &seat.org_id, &seat.workspace_id, &seat.user_id, "workspace.member.expired", role, Some(ends), None, context,
        ));
        Ok(Some(affected))
    }

    async fn leave_workspace(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
        successor_user_id: Option<&str>,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError> {
        let mut tables = self.tables.write();
        let seat_key = |user: &str| (org_id.to_owned(), workspace_id.to_owned(), user.to_owned());
        let seat = tables
            .active_workspace_role(org_id, workspace_id, user_id, context.now)
            .ok_or(StoreError::NotFound)?;
        let successor = match successor_user_id {
            Some(successor) if successor == user_id => return Err(StoreError::Refused("successor_ineligible")),
            Some(successor) => Some((
                successor,
                tables.active_org_role(org_id, successor),
                tables.active_workspace_role(org_id, workspace_id, successor, context.now),
            )),
            None => None,
        };
        let other_managing_maintainers = tables.workspace_memberships.iter().filter(|(key, role)| {
            key.0 == org_id
                && key.1 == workspace_id
                && key.2 != user_id
                && **role == WorkspaceRole::Maintainer
                && !tables.is_seat_expired(key, context.now)
                && tables.active_org_role(org_id, &key.2).is_some()
        }).count();
        plan_workspace_leave(tables.active_org_role(org_id, user_id), seat, other_managing_maintainers, successor.map(|(_, org, ws)| (org, ws)))?;
        tables.workspace_memberships.remove(&seat_key(user_id));
        tables.seat_expiry.remove(&seat_key(user_id));
        tables.standing.record(org_id, Some(user_id), Some(workspace_id), crate::standing::StandingChangeKind::WorkspaceRemoved, context.now);
        if let Some((successor, _, old)) = successor {
            tables.seat_expiry.remove(&seat_key(successor));
            if old != Some(WorkspaceRole::Maintainer) {
                tables.workspace_memberships.insert(seat_key(successor), WorkspaceRole::Maintainer);
                tables.authorization_audit.push(handover_audit_event(org_id, workspace_id, successor, old, &context));
            }
        }
        let affected = crate::chat_store::memory_cleanup_standing(&mut tables, org_id, Some(workspace_id), user_id, false, &context);
        tables.authorization_audit.push(membership_audit_event(
            org_id,
            Some(workspace_id.to_owned()),
            user_id,
            "workspace.member.left",
            Some(seat.as_str().to_owned()),
            None,
            context,
        ));
        Ok(affected)
    }

    async fn append_authorization_audit(
        &self,
        event: AuthorizationAuditEvent,
    ) -> Result<(), StoreError> {
        self.tables.write().authorization_audit.push(event);
        Ok(())
    }

    async fn list_authorization_audit(
        &self,
        org_id: &str,
        limit: usize,
    ) -> Result<Vec<AuthorizationAuditEvent>, StoreError> {
        self.query_authorization_audit(org_id, &AuditQuery { limit, ..AuditQuery::default() })
            .await
    }

    async fn query_authorization_audit(
        &self,
        org_id: &str,
        query: &AuditQuery,
    ) -> Result<Vec<AuthorizationAuditEvent>, StoreError> {
        let mut rows: Vec<_> = self
            .tables
            .read()
            .authorization_audit
            .iter()
            .filter(|event| event.org_id == org_id && query.matches(event))
            .cloned()
            .collect();
        rows.sort_by(|left, right| {
            right
                .created_at
                .cmp(&left.created_at)
                .then_with(|| right.id.cmp(&left.id))
        });
        rows.truncate(query.limit.clamp(1, AuditQuery::MAX_LIMIT));
        Ok(rows)
    }

    async fn list_issues(&self, org_id: &str, query: IssueQuery) -> Result<Vec<Issue>, StoreError> {
        let tables = self.tables.read();
        let mut rows: Vec<Issue> = tables
            .issues
            .values()
            .filter(|issue| issue.org_id == org_id)
            .filter(|issue| {
                query
                    .workspace_scope
                    .as_ref()
                    .is_none_or(|allowed| allowed.contains(&issue.workspace_id))
            })
            .filter(|issue| {
                query
                    .workspace_id
                    .as_ref()
                    .is_none_or(|id| &issue.workspace_id == id)
            })
            .filter(|issue| {
                query
                    .issue_project_id
                    .as_ref()
                    .is_none_or(|id| &issue.issue_project_id == id)
            })
            .filter(|issue| {
                query
                    .assignee_id
                    .as_ref()
                    .is_none_or(|id| issue.assignee.as_ref().is_some_and(|actor| &actor.id == id))
            })
            .filter(|issue| query.updated_since.is_none_or(|since| issue.updated_at >= since))
            .cloned()
            .collect();
        rows.sort_by(|a, b| {
            a.board_order
                .partial_cmp(&b.board_order)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| b.updated_at.cmp(&a.updated_at))
                .then_with(|| a.id.cmp(&b.id))
        });
        if let Some((order, time, id)) = &query.after {
            rows.retain(|row| {
                row.board_order > *order
                    || (row.board_order == *order
                        && (row.updated_at < *time || (row.updated_at == *time && row.id > *id)))
            });
        }
        if let Some(limit) = query.limit {
            rows.truncate(limit as usize);
        }
        Ok(rows)
    }

    async fn get_issue(&self, org_id: &str, id: &str) -> Result<Option<Issue>, StoreError> {
        Ok(self
            .tables
            .read()
            .issues
            .get(id)
            .filter(|issue| issue.org_id == org_id)
            .cloned())
    }

    async fn create_issue(&self, input: NewIssue) -> Result<Issue, StoreError> {
        let mut tables = self.tables.write();
        workspace_refusal(&tables.workspaces, &input.org_id, &input.workspace_id)?;
        if let Some(existing) = tables
            .issues
            .values()
            .find(|issue| {
                issue.org_id == input.org_id && issue.created_operation_id == input.operation_id
            })
            .cloned()
        {
            return Ok(existing);
        }
        let issue = Issue {
            id: input.id,
            org_id: input.org_id,
            workspace_id: input.workspace_id,
            issue_project_id: input.issue_project_id,
            title: input.title,
            body: input.body,
            status: input.status,
            priority: input.priority,
            board_order: input.board_order,
            assignee: input.assignee,
            created_by: input.created_by,
            created_at: input.now,
            updated_at: input.now,
            revision: 1,
            created_operation_id: input.operation_id.clone(),
            last_operation_id: input.operation_id,
        };
        tables.issues.insert(issue.id.clone(), issue.clone());
        Ok(issue)
    }

    async fn patch_issue(
        &self,
        org_id: &str,
        id: &str,
        patch: IssuePatch,
        guard: MutationGuard,
        now: i64,
    ) -> Result<Issue, StoreError> {
        let mut tables = self.tables.write();
        let tables = &mut *tables;
        let issue = tables
            .issues
            .get_mut(id)
            .filter(|issue| issue.org_id == org_id)
            .ok_or(StoreError::NotFound)?;
        if issue.last_operation_id == guard.operation_id {
            return Ok(issue.clone());
        }
        workspace_refusal(&tables.workspaces, org_id, &issue.workspace_id)?;
        let touched = patch.touched_fields();
        let stamps = tables
            .issue_field_revisions
            .entry(id.to_owned())
            .or_default();
        let current = serde_json::to_value(issue.clone())
            .map_err(|error| StoreError::Corrupt(error.to_string()))?;
        merge_gate(
            issue.revision,
            &guard,
            stamps,
            &touched,
            ISSUE_LAST_WRITER_WINS,
            ConflictSides {
                current: current.clone(),
                report_view: &current,
                ours: patch.values(),
            },
        )?;
        if let Some(title) = patch.title {
            issue.title = title;
        }
        if let Some(body) = patch.body {
            issue.body = body;
        }
        if let Some(status) = patch.status {
            issue.status = status;
        }
        if let Some(priority) = patch.priority {
            issue.priority = priority;
        }
        if let Some(order) = patch.board_order {
            issue.board_order = order;
        }
        if let Some(assignee) = patch.assignee {
            issue.assignee = assignee;
        }
        issue.updated_at = now;
        issue.revision += 1;
        crate::field_merge::stamp(stamps, &touched, issue.revision, guard.author.as_deref());
        issue.last_operation_id = guard.operation_id;
        Ok(issue.clone())
    }

    async fn append_event(
        &self,
        org_id: &str,
        event: IssueEvent,
    ) -> Result<IssueEvent, StoreError> {
        let mut tables = self.tables.write();
        if let Some(workspace_id) = tables
            .issues
            .get(&event.issue_id)
            .filter(|issue| issue.org_id == org_id)
            .map(|issue| issue.workspace_id.clone())
        {
            workspace_refusal(&tables.workspaces, org_id, &workspace_id)?;
        }
        if let Some((_, existing)) = tables
            .events
            .iter()
            .find(|(org, existing)| org == org_id && existing.operation_id == event.operation_id)
        {
            return Ok(existing.clone());
        }
        tables.events.push((org_id.to_owned(), event.clone()));
        Ok(event)
    }

    async fn list_events(
        &self,
        org_id: &str,
        issue_id: &str,
    ) -> Result<Vec<IssueEvent>, StoreError> {
        let tables = self.tables.read();
        let mut rows: Vec<IssueEvent> = tables
            .events
            .iter()
            .filter(|(org, event)| org == org_id && event.issue_id == issue_id)
            .map(|(_, event)| event.clone())
            .collect();
        rows.sort_by_key(|event| event.ts);
        Ok(rows)
    }

    async fn list_plans(&self, org_id: &str, query: PlanQuery) -> Result<Vec<Plan>, StoreError> {
        let tables = self.tables.read();
        let mut rows: Vec<Plan> = tables
            .plans
            .values()
            .filter(|plan| plan.org_id == org_id)
            .filter(|plan| {
                query
                    .workspace_scope
                    .as_ref()
                    .is_none_or(|allowed| allowed.contains(&plan.workspace_id))
            })
            .filter(|plan| {
                query
                    .workspace_id
                    .as_ref()
                    .is_none_or(|id| &plan.workspace_id == id)
            })
            .filter(|plan| query.status.is_none_or(|status| plan.status == status))
            .filter(|plan| query.updated_since.is_none_or(|since| plan.updated_at >= since))
            // A listing carries no steps, matching what Postgres returns from
            // the header-only query.
            .map(|plan| Plan {
                steps: None,
                ..plan.clone()
            })
            .collect();
        rows.sort_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        if let Some((_, time, id)) = &query.after {
            rows.retain(|row| row.updated_at < *time || (row.updated_at == *time && row.id > *id));
        }
        if let Some(limit) = query.limit {
            rows.truncate(limit as usize);
        }
        Ok(rows)
    }

    async fn get_plan(&self, org_id: &str, id: &str) -> Result<Option<Plan>, StoreError> {
        Ok(self
            .tables
            .read()
            .plans
            .get(id)
            .filter(|plan| plan.org_id == org_id)
            .cloned())
    }

    async fn create_plan(&self, input: NewPlan) -> Result<Plan, StoreError> {
        let mut tables = self.tables.write();
        workspace_refusal(&tables.workspaces, &input.org_id, &input.workspace_id)?;
        if let Some(existing) = tables
            .plans
            .values()
            .find(|plan| {
                plan.org_id == input.org_id && plan.created_operation_id == input.operation_id
            })
            .cloned()
        {
            return Ok(existing);
        }
        let steps: Vec<PlanStep> = input
            .steps
            .into_iter()
            .map(|step| PlanStep {
                id: step.id,
                plan_id: input.id.clone(),
                order: step.order,
                title: step.title,
                description: step.description,
                kind: step.kind,
                status: step.status,
                result: None,
                error: None,
                started_at: None,
                completed_at: None,
            })
            .collect();
        let (total, completed) = plan_counts(&steps);
        let plan = Plan {
            id: input.id,
            org_id: input.org_id,
            workspace_id: input.workspace_id,
            title: input.title,
            description: input.description,
            status: input.status,
            total_steps: total,
            completed_steps: completed,
            created_by: input.created_by,
            created_at: input.now,
            updated_at: input.now,
            revision: 1,
            created_operation_id: input.operation_id.clone(),
            last_operation_id: input.operation_id,
            ended_at: ended_at_for(is_terminal_plan(input.status), None, input.now),
            steps: Some(steps),
        };
        tables.plans.insert(plan.id.clone(), plan.clone());
        Ok(plan)
    }

    async fn patch_plan(
        &self,
        org_id: &str,
        id: &str,
        patch: PlanPatch,
        guard: MutationGuard,
        now: i64,
    ) -> Result<Plan, StoreError> {
        let mut tables = self.tables.write();
        let tables = &mut *tables;
        let plan = tables
            .plans
            .get_mut(id)
            .filter(|plan| plan.org_id == org_id)
            .ok_or(StoreError::NotFound)?;
        if plan.last_operation_id == guard.operation_id {
            return Ok(plan.clone());
        }
        workspace_refusal(&tables.workspaces, org_id, &plan.workspace_id)?;
        let touched = patch.touched_fields();
        let stamps = tables
            .plan_field_revisions
            .entry(id.to_owned())
            .or_default();
        merge_gate(
            plan.revision,
            &guard,
            stamps,
            &touched,
            &[],
            ConflictSides {
                current: serde_json::to_value(plan.clone())
                    .map_err(|error| StoreError::Corrupt(error.to_string()))?,
                report_view: &plan_report_view(plan),
                ours: patch.values(),
            },
        )?;
        if let Some(title) = patch.title {
            plan.title = title;
        }
        if let Some(description) = patch.description {
            plan.description = description;
        }
        if let Some(status) = patch.status {
            plan.status = status;
        }
        let steps = plan.steps.get_or_insert_with(Vec::new);
        for report in &patch.steps {
            let Some(step) = steps.iter_mut().find(|step| step.id == report.id) else {
                // A report for a step this plan does not have. Refused rather
                // than inserted: a step that appeared from a patch would have no
                // order, no kind and no title, which is not a step.
                return Err(StoreError::NotFound);
            };
            apply_step_progress(step, report, now);
        }
        let (total, completed) = plan_counts(steps);
        plan.total_steps = total;
        plan.completed_steps = completed;
        plan.ended_at = ended_at_for(is_terminal_plan(plan.status), plan.ended_at, now);
        plan.updated_at = now;
        plan.revision += 1;
        crate::field_merge::stamp(stamps, &touched, plan.revision, guard.author.as_deref());
        plan.last_operation_id = guard.operation_id;
        Ok(plan.clone())
    }

    async fn list_runs(&self, org_id: &str, query: RunQuery) -> Result<Vec<Run>, StoreError> {
        let tables = self.tables.read();
        let mut rows: Vec<Run> = tables
            .runs
            .values()
            .filter(|run| run.org_id == org_id)
            .filter(|run| {
                query
                    .workspace_scope
                    .as_ref()
                    .is_none_or(|allowed| allowed.contains(&run.workspace_id))
            })
            .filter(|run| {
                query
                    .workspace_id
                    .as_ref()
                    .is_none_or(|id| &run.workspace_id == id)
            })
            .filter(|run| {
                query
                    .issue_id
                    .as_ref()
                    .is_none_or(|id| run.issue_id.as_ref() == Some(id))
            })
            .filter(|run| {
                query
                    .plan_id
                    .as_ref()
                    .is_none_or(|id| run.plan_id.as_ref() == Some(id))
            })
            .filter(|run| !query.active_only || run.status.is_active())
            .filter(|run| query.updated_since.is_none_or(|since| run.updated_at >= since))
            .cloned()
            .collect();
        rows.sort_by(|a, b| {
            b.started_at
                .cmp(&a.started_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        if let Some((_, time, id)) = &query.after {
            rows.retain(|row| row.started_at < *time || (row.started_at == *time && row.id > *id));
        }
        if let Some(limit) = query.limit {
            rows.truncate(limit as usize);
        }
        Ok(rows)
    }

    async fn get_run(&self, org_id: &str, id: &str) -> Result<Option<Run>, StoreError> {
        Ok(self
            .tables
            .read()
            .runs
            .get(id)
            .filter(|run| run.org_id == org_id)
            .cloned())
    }

    async fn create_run(&self, input: NewRun) -> Result<Run, StoreError> {
        let mut tables = self.tables.write();
        workspace_refusal(&tables.workspaces, &input.org_id, &input.workspace_id)?;
        if let Some(existing) = tables
            .runs
            .values()
            .find(|run| {
                run.org_id == input.org_id && run.created_operation_id == input.operation_id
            })
            .cloned()
        {
            return Ok(existing);
        }
        let run = Run {
            id: input.id,
            org_id: input.org_id,
            workspace_id: input.workspace_id,
            issue_id: input.issue_id,
            plan_id: input.plan_id,
            title: input.title,
            kind: input.kind,
            status: input.status,
            started_by: input.started_by,
            started_at: input.now,
            updated_at: input.now,
            revision: 1,
            created_operation_id: input.operation_id.clone(),
            last_operation_id: input.operation_id,
            ended_at: ended_at_for(!input.status.is_active(), None, input.now),
            summary: None,
            error: None,
            artifacts: input.artifacts,
        };
        tables.runs.insert(run.id.clone(), run.clone());
        Ok(run)
    }

    async fn patch_run(
        &self,
        org_id: &str,
        id: &str,
        patch: RunPatch,
        guard: MutationGuard,
        now: i64,
    ) -> Result<Run, StoreError> {
        let mut tables = self.tables.write();
        let tables = &mut *tables;
        let run = tables
            .runs
            .get_mut(id)
            .filter(|run| run.org_id == org_id)
            .ok_or(StoreError::NotFound)?;
        if run.last_operation_id == guard.operation_id {
            return Ok(run.clone());
        }
        workspace_refusal(&tables.workspaces, org_id, &run.workspace_id)?;
        if run.revision != guard.base_revision {
            return Err(StoreError::Conflict(
                serde_json::to_value(run.clone())
                    .map_err(|error| StoreError::Corrupt(error.to_string()))?,
            ));
        }
        if let Some(status) = patch.status {
            run.status = status;
        }
        if let Some(summary) = patch.summary {
            run.summary = summary;
        }
        if let Some(error) = patch.error {
            run.error = error;
        }
        if let Some(artifacts) = patch.artifacts {
            run.artifacts = artifacts;
        }
        run.ended_at = ended_at_for(!run.status.is_active(), run.ended_at, now);
        run.updated_at = now;
        run.revision += 1;
        run.last_operation_id = guard.operation_id;
        Ok(run.clone())
    }
}

// ── Postgres ─────────────────────────────────────────────────────────────────

const ISSUE_COLUMNS: &str = "id, org_id, workspace_id, issue_project_id, title, body, status, \
     priority, board_order, assignee_kind, assignee_id, created_by_kind, created_by_id, \
     created_at, updated_at, revision, created_operation_id, last_operation_id";

pub struct PgStore {
    pool: Pool,
    /// For the one connection that is not pooled: the one that listens.
    connector: crate::peers::PeerConnector,
    rls_status: RlsStatus,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RlsStatus {
    Enforced,
    Bypassed,
}

/// Boot configuration carries credentials, so deliberately does not implement Debug.
#[derive(Default)]
pub struct PgConnectOptions<'a> {
    pub migration_database_url: Option<&'a str>,
    pub app_db_role: Option<&'a str>,
    pub app_db_password: Option<&'a str>,
    pub allow_privileged_db_role: bool,
}

fn application_rls_status(
    role: &str,
    superuser: bool,
    bypass_rls: bool,
    allow_privileged: bool,
) -> anyhow::Result<RlsStatus> {
    if !superuser && !bypass_rls {
        return Ok(RlsStatus::Enforced);
    }
    if !allow_privileged {
        anyhow::bail!(
            "application database role {role:?} is SUPERUSER or BYPASSRLS and bypasses row-level security. \
             Use a NOSUPERUSER NOBYPASSRLS role for COLLAB_DATABASE_URL and an admin \
             COLLAB_MIGRATION_DATABASE_URL (with COLLAB_APP_DB_ROLE and COLLAB_APP_DB_PASSWORD to provision it). \
             Only for an intentional bypass, set COLLAB_ALLOW_PRIVILEGED_DB_ROLE=true."
        );
    }
    Ok(RlsStatus::Bypassed)
}

pub(crate) fn ensure_crypto_provider() {
    static INIT: std::sync::Once = std::sync::Once::new();
    INIT.call_once(|| {
        // The library is used directly by integration tests and embedders that
        // never execute either binary's main(). rustls 0.23 cannot select a
        // provider when multiple backends are present in the dependency graph.
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

/// Another subject's operation is invisible under its row policy, so a write
/// under that id surfaces as a unique violation or a policy refusal. Both are
/// the same answer: not yours.
fn provisioning_write_error(error: tokio_postgres::Error) -> StoreError {
    use tokio_postgres::error::SqlState;
    match error.code() {
        Some(code)
            if *code == SqlState::UNIQUE_VIOLATION || *code == SqlState::INSUFFICIENT_PRIVILEGE =>
        {
            StoreError::Policy(
                "a provisioning operation belongs to the subject that started it".into(),
            )
        }
        _ => StoreError::Database(error.to_string()),
    }
}

impl PgStore {
    pub async fn connect(database_url: &str, max_connections: usize) -> anyhow::Result<Self> {
        Self::connect_with_options(database_url, max_connections, PgConnectOptions::default()).await
    }

    pub async fn connect_with_options(
        database_url: &str,
        max_connections: usize,
        options: PgConnectOptions<'_>,
    ) -> anyhow::Result<Self> {
        let mut store = Self::query_pool(database_url, max_connections)?;
        // An explicit name lets the migrator provision a role before its first
        // login, including upgrades of volumes containing only POSTGRES_USER.
        let app_role = match options.app_db_role {
            Some(role) => role.to_owned(),
            None => store.database_role().await?.0,
        };
        let migrator = Self::query_pool(
            options.migration_database_url.unwrap_or(database_url), 1,
        )?;
        migrator.migrate(Some((&app_role, options.app_db_password))).await?;
        let (role, superuser, bypass_rls) = store.database_role().await?;
        if role != app_role {
            anyhow::bail!("COLLAB_APP_DB_ROLE {app_role:?} does not match COLLAB_DATABASE_URL current_user {role:?}");
        }
        store.rls_status = application_rls_status(
            &role, superuser, bypass_rls, options.allow_privileged_db_role,
        )?;
        if store.rls_status == RlsStatus::Bypassed {
            tracing::warn!(role = %role, "COLLAB_ALLOW_PRIVILEGED_DB_ROLE=true: application database role bypasses RLS on this boot");
        }
        Ok(store)
    }

    /// How to open the connection that hears the other servers.
    pub fn peer_connector(&self) -> crate::peers::PeerConnector {
        self.connector.clone()
    }

    /// Operator queries deliberately bypass RLS and never run migrations.
    pub async fn connect_operator(database_url: &str, max_connections: usize) -> anyhow::Result<Self> {
        let store = Self::query_pool(database_url, max_connections)?;
        let (role, superuser, bypass_rls) = store.database_role().await?;
        if !superuser && !bypass_rls {
            anyhow::bail!("operator database role {role:?} needs SUPERUSER or BYPASSRLS; set COLLAB_OPERATOR_DATABASE_URL (audit-standing) or COLLAB_BOOTSTRAP_DATABASE_URL (bootstrap) to an admin URL");
        }
        Ok(store)
    }

    /// Deployment policies have no RLS: any role with the documented table
    /// grants may operate them. This path never migrates or requires BYPASSRLS.
    pub async fn connect_rollout(database_url: &str, max_connections: usize) -> anyhow::Result<Self> {
        let store = Self::query_pool(database_url, max_connections)?;
        let row = store.pool.get().await?.query_one(
            "SELECT to_regclass('public.deployment_feature_policies') IS NOT NULL AND to_regclass('public.deployment_feature_policy_audit') IS NOT NULL", &[],
        ).await?;
        if !row.get::<_, bool>(0) {
            anyhow::bail!("rollout policy tables are missing; run the server once to migrate");
        }
        Ok(store)
    }

    /// ADR-0253 §4: the operator's connection for `org suspend|resume`. The
    /// role needs write grants on `org_suspensions`, which the application
    /// role never has; it binds the organization's tenant scope itself.
    pub async fn connect_org_operator(database_url: &str, max_connections: usize) -> anyhow::Result<Self> {
        let store = Self::query_pool(database_url, max_connections)?;
        let row = store.pool.get().await?.query_one(
            "SELECT to_regclass('public.org_suspensions') IS NOT NULL AND to_regclass('public.standing_changes') IS NOT NULL", &[],
        ).await?;
        if !row.get::<_, bool>(0) {
            anyhow::bail!("organization status tables are missing; run the server once to migrate");
        }
        Ok(store)
    }

    pub async fn rollout_principal(&self) -> Result<String, StoreError> {
        Ok(self.client().await?.query_one("SELECT current_user::text", &[])
            .await.map_err(policy_db_error)?.get(0))
    }

    /// Standalone bootstrap and integration fixtures retain admin migrations.
    pub async fn connect_admin(database_url: &str, max_connections: usize) -> anyhow::Result<Self> {
        let store = Self::connect_operator(database_url, max_connections).await?;
        store.migrate(None).await?;
        Ok(store)
    }

    async fn database_role(&self) -> anyhow::Result<(String, bool, bool)> {
        let row = self.pool.get().await?.query_one(
            "SELECT current_user::text, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user",
            &[],
        ).await?;
        Ok((row.get(0), row.get(1), row.get(2)))
    }

    fn query_pool(database_url: &str, max_connections: usize) -> anyhow::Result<Self> {
        ensure_crypto_provider();
        let config: Config = database_url.parse()?;
        let native_certificates = rustls_native_certs::load_native_certs();
        if !native_certificates.errors.is_empty() {
            tracing::warn!(
                errors = ?native_certificates.errors,
                "some native root certificates could not be loaded"
            );
        }
        let mut root_store = RootCertStore::empty();
        for certificate in native_certificates.certs {
            root_store.add(certificate)?;
        }
        let tls = MakeRustlsConnect::new(
            ClientConfig::builder()
                .with_root_certificates(root_store)
                .with_no_client_auth(),
        );
        let connector = crate::peers::PeerConnector { config: config.clone(), tls: tls.clone() };
        let manager = deadpool_postgres::Manager::from_config(
            config,
            tls,
            ManagerConfig {
                recycling_method: RecyclingMethod::Fast,
            },
        );
        let pool = Pool::builder(manager)
            .max_size(max_connections)
            .build()
            .map_err(|error| anyhow::anyhow!(error))?;
        Ok(Self { pool, connector, rls_status: RlsStatus::Bypassed })
    }

    async fn migrate(&self, app_role: Option<(&str, Option<&str>)>) -> anyhow::Result<()> {
        let mut client = self.pool.get().await?;
        let transaction = client.transaction().await?;
        // Concurrent service replicas may bootstrap the same empty database.
        // IF NOT EXISTS alone does not serialize PostgreSQL catalog writes.
        transaction
            .batch_execute(
                "SELECT pg_advisory_xact_lock(hashtextextended('cognia.collab.migrations', 0))",
            )
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0001_collab.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0002_workspaces.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0003_plans_runs.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0004_write_concurrency.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0005_shared_chat.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0006_tenant_integrity.sql"))
            .await?;
        transaction
            .batch_execute(include_str!(
                "../migrations/0007_membership_control_plane.sql"
            ))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0008_shared_chat_control.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0009_account_bootstrap.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0010_canvas.sql"))
            .await?;
        transaction
            .batch_execute(include_str!(
                "../migrations/0011_chat_run_queue_binding.sql"
            ))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0012_field_revisions.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0013_notifications.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0014_file_sharing.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0015_session_files.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0016_feature_rollout.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0017_collab_contract_pinning.sql"))
            .await?;
        transaction
            .batch_execute(include_str!(
                "../migrations/0018_shared_chat_tool_detail.sql"
            ))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0019_standing_changes.sql"))
            .await?;
        transaction
            .batch_execute(include_str!(
                "../migrations/0020_shared_chat_room_settings.sql"
            ))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0021_object_layer.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0022_team_files.sql"))
            .await?;
        transaction
            .batch_execute(include_str!(
                "../migrations/0023_team_file_pin_leases.sql"
            ))
            .await?;
        transaction
            .batch_execute(include_str!(
                "../migrations/0024_team_files_hardening.sql"
            ))
            .await?;
        transaction
            .batch_execute(include_str!(
                "../migrations/0025_team_file_folders_and_grants.sql"
            ))
            .await?;
        // The migrator replays files at boot. 0026 narrows the notification
        // kind check, which would reject rows written since 0031.
        if !transaction
            .query_one(
                "SELECT to_regclass('seat_reminder_preferences') IS NOT NULL",
                &[],
            )
            .await?
            .get::<_, bool>(0)
        {
            transaction
                .batch_execute(include_str!(
                    "../migrations/0026_permission_audit_fixes.sql"
                ))
                .await?;
        }
        transaction
            .batch_execute(include_str!(
                "../migrations/0027_targeted_invitations_and_seat_expiry.sql"
            ))
            .await?;
        transaction
            .batch_execute(include_str!(
                "../migrations/0028_shared_workspace_lifecycle.sql"
            ))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0029_collab_read_cursors.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0030_member_pause.sql"))
            .await?;
        // 0031 narrows the same check again, which would reject rows of the
        // kinds added since; 0039 states them all.
        if !transaction
            .query_one(
                "SELECT to_regclass('workspace_access_requests') IS NOT NULL",
                &[],
            )
            .await?
            .get::<_, bool>(0)
        {
            transaction
                .batch_execute(include_str!("../migrations/0031_seat_reminders.sql"))
                .await?;
        }
        transaction
            .batch_execute(include_str!("../migrations/0032_directory.sql"))
            .await?;
        transaction
            .batch_execute(include_str!(
                "../migrations/0033_multi_user_isolation_ledger.sql"
            ))
            .await?;
        transaction.batch_execute(include_str!("../migrations/0034_execution_workspace.sql")).await?;
        transaction
            .batch_execute(include_str!("../migrations/0036_change_listing_indexes.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0037_workspace_access_requests.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0038_access_reviews.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0039_run_grant_offers.sql"))
            .await?;
        transaction
            .batch_execute(include_str!(
                "../migrations/0040_member_desktop_settlement.sql"
            ))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0041_member_desktop_ledger.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0042_team_file_request_outcomes.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0043_team_file_trash_batches.sql"))
            .await?;
        transaction
            .batch_execute(include_str!("../migrations/0044_stream_tickets.sql"))
            .await?;
        if let Some((role, password)) = app_role {
            // PostgreSQL quotes both the identifier and password literal; no
            // operator-supplied text is interpolated as SQL syntax.
            let quoted = transaction.query_one(
                "SELECT quote_ident($1::text), quote_literal($2::text)", &[&role, &password],
            ).await?;
            let identifier: String = quoted.get(0);
            let exists: bool = transaction.query_one(
                "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)", &[&role],
            ).await?.get(0);
            if !exists {
                let password: Option<String> = quoted.get(1);
                let password = password.ok_or_else(|| anyhow::anyhow!(
                    "application database role {role:?} does not exist; set COLLAB_APP_DB_PASSWORD so the migrator can create it"
                ))?;
                transaction.batch_execute(&format!(
                    "CREATE ROLE {identifier} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD {password}"
                )).await?;
            }
            transaction.batch_execute(&format!(
                "GRANT USAGE ON SCHEMA public TO {identifier}; \
                 GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO {identifier}; \
                 GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO {identifier}; \
                 GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO {identifier}; \
                 ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO {identifier}; \
                 ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO {identifier}; \
                 ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO {identifier}; \
                 REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON deployment_feature_policies, deployment_feature_policy_audit FROM {identifier}; \
                 REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON org_suspensions, org_suspension_audit FROM {identifier};"
            )).await?;
        }
        transaction.commit().await?;
        Ok(())
    }

    /// Idempotently seed the first operator-owned tenant.
    ///
    /// This deliberately requires a database role allowed to bypass RLS, and
    /// that is NOT the same requirement the server has: every table carries
    /// `FORCE ROW LEVEL SECURITY`, so owning them is not enough. The seed is
    /// also chicken-and-egg — `users` is visible only to a tenant the person
    /// already belongs to, and the membership that would grant that visibility
    /// is one of the rows being inserted — so simply setting `app.tenant_id`
    /// cannot work either. Point the bootstrap at a superuser / `BYPASSRLS`
    /// connection (`COLLAB_BOOTSTRAP_DATABASE_URL`); the request pool keeps the
    /// least-privilege role. The public API cannot call this; the standalone
    /// bootstrap binary is the only caller.
    pub async fn bootstrap_operator(&self, input: &OperatorBootstrap) -> anyhow::Result<()> {
        let mut client = self.pool.get().await?;
        // Checked up front so a least-privilege role fails with the fix rather
        // than with Postgres' "query would be affected by row-level security
        // policy for table \"orgs\"" on the first INSERT.
        let can_bypass: bool = client
            .query_one(
                "SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user",
                &[],
            )
            .await?
            .get(0);
        if !can_bypass {
            anyhow::bail!(
                "collaboration bootstrap needs a database role that bypasses row-level security \
                 (SUPERUSER or BYPASSRLS); the current role cannot. Point \
                 COLLAB_BOOTSTRAP_DATABASE_URL at an admin connection, or run \
                 `ALTER ROLE <role> BYPASSRLS`."
            )
        }
        let transaction = client.transaction().await?;
        transaction
            .batch_execute("SET LOCAL row_security = off")
            .await?;
        transaction
            .execute(
                "INSERT INTO orgs (id, display_name, logto_organization_id, created_at, updated_at) \
                 VALUES ($1, $2, $3, $4, $4) \
                 ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name, \
                   logto_organization_id = EXCLUDED.logto_organization_id, updated_at = EXCLUDED.updated_at",
                &[&input.org_id, &input.org_name, &input.logto_organization_id, &input.now],
            )
            .await?;
        transaction
            .execute(
                "INSERT INTO users (id, display_name, email, created_at, updated_at) \
                 VALUES ($1, $2, $3, $4, $4) \
                 ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name, \
                   email = EXCLUDED.email, updated_at = EXCLUDED.updated_at",
                &[
                    &input.user_id,
                    &input.user_name,
                    &input.user_email,
                    &input.now,
                ],
            )
            .await?;
        transaction
            .execute(
                "INSERT INTO external_identities \
                   (id, user_id, provider, subject, tenant, label, linked_at) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7) \
                 ON CONFLICT (provider, tenant, subject) DO UPDATE SET \
                   user_id = EXCLUDED.user_id, label = EXCLUDED.label, linked_at = EXCLUDED.linked_at",
                &[
                    &input.identity_id,
                    &input.user_id,
                    &input.identity_provider,
                    &input.identity_subject,
                    &Some(input.logto_organization_id.clone()),
                    &Some(input.user_name.clone()),
                    &input.now,
                ],
            )
            .await?;
        transaction
            .execute(
                "INSERT INTO org_memberships (org_id, user_id, role, created_at, updated_at) \
                 VALUES ($1, $2, 'owner', $3, $3) \
                 ON CONFLICT (org_id, user_id) DO UPDATE SET role = 'owner', updated_at = EXCLUDED.updated_at",
                &[&input.org_id, &input.user_id, &input.now],
            )
            .await?;
        transaction
            .execute(
                "INSERT INTO workspaces (id, org_id, name, created_at, updated_at) \
                 VALUES ($1, $2, $3, $4, $4) \
                 ON CONFLICT (org_id, id) DO UPDATE SET name = EXCLUDED.name, updated_at = EXCLUDED.updated_at",
                &[&input.workspace_id, &input.org_id, &input.workspace_name, &input.now],
            )
            .await?;
        transaction
            .execute(
                "INSERT INTO workspace_memberships \
                   (workspace_id, user_id, org_id, role, created_at, updated_at) \
                 VALUES ($1, $2, $3, 'maintainer', $4, $4) \
                 ON CONFLICT (org_id, workspace_id, user_id) DO UPDATE SET \
                   role = 'maintainer', updated_at = EXCLUDED.updated_at",
                &[
                    &input.workspace_id,
                    &input.user_id,
                    &input.org_id,
                    &input.now,
                ],
            )
            .await?;
        transaction.commit().await?;
        Ok(())
    }

    /// Open a transaction with `app.tenant_id` bound to `org_id`.
    ///
    /// Every read and write goes through here. The bind is transaction-local
    /// (see `cognia_tenant_auth::rls`), so a pooled connection cannot carry one
    /// tenant's scope into the next request — and because the bind and the
    /// query share a transaction, there is no window in which a statement runs
    /// unscoped.
    pub(crate) async fn scoped<'a>(
        &self,
        client: &'a mut deadpool_postgres::Client,
        org_id: &str,
    ) -> Result<deadpool_postgres::Transaction<'a>, StoreError> {
        let transaction = client
            .transaction()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        transaction
            .execute(SET_TENANT_SQL, &[&org_id])
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(transaction)
    }

    /// Open a `REPEATABLE READ READ ONLY` transaction with `app.tenant_id` bound
    /// so multi-query reads (version history, paginated listings) see one
    /// consistent snapshot.
    pub(crate) async fn scoped_snapshot<'a>(
        &self,
        client: &'a mut deadpool_postgres::Client,
        org_id: &str,
    ) -> Result<deadpool_postgres::Transaction<'a>, StoreError> {
        let transaction = client
            .build_transaction()
            .isolation_level(tokio_postgres::IsolationLevel::RepeatableRead)
            .read_only(true)
            .start()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        transaction
            .execute(SET_TENANT_SQL, &[&org_id])
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(transaction)
    }

    /// Open a transaction with arbitrary `app.*` settings bound, for the
    /// subject-, token- and operation-scoped reads of migration 0009. Same
    /// transaction-local discipline as [`PgStore::scoped`].
    pub(crate) async fn settings_scoped<'a>(
        &self,
        client: &'a mut deadpool_postgres::Client,
        settings: &[(&str, &str)],
    ) -> Result<deadpool_postgres::Transaction<'a>, StoreError> {
        let transaction = client
            .transaction()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        for (name, value) in settings {
            transaction
                .execute("SELECT set_config($1, $2, true)", &[name, value])
                .await
                .map_err(|error| StoreError::Database(error.to_string()))?;
        }
        Ok(transaction)
    }

    pub(crate) async fn subject_scoped<'a>(
        &self,
        client: &'a mut deadpool_postgres::Client,
        subject: &SubjectRef,
    ) -> Result<deadpool_postgres::Transaction<'a>, StoreError> {
        let tenant = subject.tenant.clone().unwrap_or_default();
        self.settings_scoped(
            client,
            &[
                ("app.account_provider", subject.provider.as_str()),
                ("app.account_tenant", tenant.as_str()),
                ("app.account_subject", subject.subject.as_str()),
            ],
        )
        .await
    }

    /// The operation row is visible to its own id AND its own subject, so a
    /// guessed id reads as absent.
    pub(crate) async fn operation_scoped<'a>(
        &self,
        client: &'a mut deadpool_postgres::Client,
        operation_id: &str,
        subject: &SubjectRef,
    ) -> Result<deadpool_postgres::Transaction<'a>, StoreError> {
        self.settings_scoped(
            client,
            &[
                ("app.provisioning_operation", operation_id),
                ("app.account_provider", subject.provider.as_str()),
                ("app.account_subject", subject.subject.as_str()),
            ],
        )
        .await
    }

    /// Bind the user ids a subject lookup returned, for the policies of
    /// migration 0009 that compare against `app.account_user_ids`. Comma-
    /// separated: user ids are `usr_` plus hex, so the separator cannot occur
    /// inside one.
    pub(crate) async fn bind_account_user_ids(
        transaction: &deadpool_postgres::Transaction<'_>,
        user_ids: &[String],
    ) -> Result<(), StoreError> {
        let joined = user_ids.join(",");
        transaction
            .execute(
                "SELECT set_config('app.account_user_ids', $1, true)",
                &[&joined],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(())
    }

    /// One bounded deployment-policy snapshot, including every transitive
    /// prerequisite, for both capability projection and transactional admission.
    pub(crate) async fn feature_policies_in(client: &impl tokio_postgres::GenericClient) -> Result<Vec<FeaturePolicy>, StoreError> {
        let rows = client.query("SELECT document FROM deployment_feature_policies", &[]).await.map_err(policy_db_error)?;
        let mut policies = rows.into_iter().map(|row| stored_policy(row.get(0))).collect::<Result<Vec<_>, _>>()?;
        policies.sort_by_key(|policy| FeatureKey::ALL.iter().position(|key| *key == policy.feature_key));
        Ok(policies)
    }

    pub(crate) async fn feature_policy_in(client: &impl tokio_postgres::GenericClient, key: FeatureKey) -> Result<Option<FeaturePolicy>, StoreError> {
        let row = client.query_opt("SELECT document FROM deployment_feature_policies WHERE feature_key = $1", &[&key.as_str()]).await.map_err(|e| StoreError::Database(e.to_string()))?;
        row.map(|row| stored_policy(row.get(0))).transpose()
    }

    pub(crate) async fn client(&self) -> Result<deadpool_postgres::Client, StoreError> {
        self.pool
            .get()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))
    }
}

fn issue_from_row(row: &tokio_postgres::Row) -> Result<Issue, StoreError> {
    let status: String = row.get("status");
    let priority: String = row.get("priority");
    let assignee_kind: Option<String> = row.get("assignee_kind");
    let assignee_id: Option<String> = row.get("assignee_id");
    let assignee = match (assignee_kind, assignee_id) {
        (Some(kind), Some(id)) => Some(CollabActor::from_columns(&kind, &id, None)?),
        // The `issues_assignee_complete` constraint makes a half-present
        // assignee unrepresentable, so this arm is a corrupt row, not a state.
        (None, None) => None,
        _ => {
            return Err(StoreError::Corrupt(
                "assignee kind and id must be present together".into(),
            ))
        }
    };
    Ok(Issue {
        id: row.get("id"),
        org_id: row.get("org_id"),
        workspace_id: row.get("workspace_id"),
        issue_project_id: row.get("issue_project_id"),
        title: row.get("title"),
        body: row.get("body"),
        status: IssueStatus::parse(&status)
            .ok_or_else(|| StoreError::Corrupt(format!("unknown status `{status}`")))?,
        priority: IssuePriority::parse(&priority)
            .ok_or_else(|| StoreError::Corrupt(format!("unknown priority `{priority}`")))?,
        board_order: row.get("board_order"),
        assignee,
        created_by: CollabActor::from_columns(
            &row.get::<_, String>("created_by_kind"),
            &row.get::<_, String>("created_by_id"),
            None,
        )?,
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
        revision: row.get("revision"),
        created_operation_id: row.get("created_operation_id"),
        last_operation_id: row.get("last_operation_id"),
    })
}

const PLAN_COLUMNS: &str = "id, org_id, workspace_id, title, description, status, total_steps, \
     completed_steps, created_by_kind, created_by_id, created_at, updated_at, ended_at, revision, \
     created_operation_id, last_operation_id";

const PLAN_STEP_COLUMNS: &str = "id, org_id, plan_id, step_order, title, description, kind, \
     status, result, error, started_at, completed_at";

const RUN_COLUMNS: &str = "id, org_id, workspace_id, issue_id, plan_id, title, kind, status, \
     started_by_kind, started_by_id, started_at, updated_at, ended_at, summary, error, revision, \
     created_operation_id, last_operation_id";

fn plan_from_row(
    row: &tokio_postgres::Row,
    steps: Option<Vec<PlanStep>>,
) -> Result<Plan, StoreError> {
    let status: String = row.get("status");
    Ok(Plan {
        id: row.get("id"),
        org_id: row.get("org_id"),
        workspace_id: row.get("workspace_id"),
        title: row.get("title"),
        description: row.get("description"),
        status: PlanStatus::parse(&status)
            .ok_or_else(|| StoreError::Corrupt(format!("unknown plan status `{status}`")))?,
        total_steps: row.get("total_steps"),
        completed_steps: row.get("completed_steps"),
        created_by: CollabActor::from_columns(
            &row.get::<_, String>("created_by_kind"),
            &row.get::<_, String>("created_by_id"),
            None,
        )?,
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
        revision: row.get("revision"),
        created_operation_id: row.get("created_operation_id"),
        last_operation_id: row.get("last_operation_id"),
        ended_at: row.get("ended_at"),
        steps,
    })
}

fn plan_step_from_row(row: &tokio_postgres::Row) -> Result<PlanStep, StoreError> {
    let kind: String = row.get("kind");
    let status: String = row.get("status");
    Ok(PlanStep {
        id: row.get("id"),
        plan_id: row.get("plan_id"),
        order: row.get("step_order"),
        title: row.get("title"),
        description: row.get("description"),
        kind: PlanStepKind::parse(&kind)
            .ok_or_else(|| StoreError::Corrupt(format!("unknown step kind `{kind}`")))?,
        status: PlanStepStatus::parse(&status)
            .ok_or_else(|| StoreError::Corrupt(format!("unknown step status `{status}`")))?,
        result: row.get("result"),
        error: row.get("error"),
        started_at: row.get("started_at"),
        completed_at: row.get("completed_at"),
    })
}

fn run_from_row(row: &tokio_postgres::Row, artifacts: Vec<RunArtifact>) -> Result<Run, StoreError> {
    let kind: String = row.get("kind");
    let status: String = row.get("status");
    Ok(Run {
        id: row.get("id"),
        org_id: row.get("org_id"),
        workspace_id: row.get("workspace_id"),
        issue_id: row.get("issue_id"),
        plan_id: row.get("plan_id"),
        title: row.get("title"),
        kind: RunKind::parse(&kind)
            .ok_or_else(|| StoreError::Corrupt(format!("unknown run kind `{kind}`")))?,
        status: RunStatus::parse(&status)
            .ok_or_else(|| StoreError::Corrupt(format!("unknown run status `{status}`")))?,
        started_by: CollabActor::from_columns(
            &row.get::<_, String>("started_by_kind"),
            &row.get::<_, String>("started_by_id"),
            None,
        )?,
        started_at: row.get("started_at"),
        updated_at: row.get("updated_at"),
        revision: row.get("revision"),
        created_operation_id: row.get("created_operation_id"),
        last_operation_id: row.get("last_operation_id"),
        ended_at: row.get("ended_at"),
        summary: row.get("summary"),
        error: row.get("error"),
        artifacts,
    })
}

async fn read_plan_steps(
    transaction: &deadpool_postgres::Transaction<'_>,
    org_id: &str,
    plan_id: &str,
) -> Result<Vec<PlanStep>, StoreError> {
    let rows = transaction
        .query(
            &format!(
                "SELECT {PLAN_STEP_COLUMNS} FROM plan_steps \
                 WHERE org_id = $1 AND plan_id = $2 ORDER BY step_order ASC, id ASC"
            ),
            &[&org_id, &plan_id],
        )
        .await
        .map_err(|error| StoreError::Database(error.to_string()))?;
    rows.iter().map(plan_step_from_row).collect()
}

async fn insert_plan_step(
    transaction: &deadpool_postgres::Transaction<'_>,
    org_id: &str,
    step: &PlanStep,
) -> Result<(), StoreError> {
    transaction
        .execute(
            &format!(
                "INSERT INTO plan_steps ({PLAN_STEP_COLUMNS}) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)"
            ),
            &[
                &step.id,
                &org_id,
                &step.plan_id,
                &step.order,
                &step.title,
                &step.description,
                &step.kind.as_str(),
                &step.status.as_str(),
                &step.result,
                &step.error,
                &step.started_at,
                &step.completed_at,
            ],
        )
        .await
        .map_err(|error| StoreError::Database(error.to_string()))?;
    Ok(())
}

async fn read_run_artifacts(
    transaction: &deadpool_postgres::Transaction<'_>,
    org_id: &str,
    run_id: &str,
) -> Result<Vec<RunArtifact>, StoreError> {
    let rows = transaction
        .query(
            "SELECT label, href FROM run_artifacts \
             WHERE org_id = $1 AND run_id = $2 ORDER BY id ASC",
            &[&org_id, &run_id],
        )
        .await
        .map_err(|error| StoreError::Database(error.to_string()))?;
    Ok(rows
        .iter()
        .map(|row| RunArtifact {
            label: row.get("label"),
            href: row.get("href"),
        })
        .collect())
}

/// Replace a run's whole artifact set.
///
/// Delete-then-insert rather than an upsert: an engine that re-reports fewer
/// artifacts than last time means it withdrew one, and an upsert would leave
/// the withdrawn link on a colleague's screen forever.
async fn replace_run_artifacts(
    transaction: &deadpool_postgres::Transaction<'_>,
    org_id: &str,
    run_id: &str,
    artifacts: &[RunArtifact],
) -> Result<(), StoreError> {
    transaction
        .execute(
            "DELETE FROM run_artifacts WHERE org_id = $1 AND run_id = $2",
            &[&org_id, &run_id],
        )
        .await
        .map_err(|error| StoreError::Database(error.to_string()))?;
    for (index, artifact) in artifacts.iter().enumerate() {
        transaction
            .execute(
                "INSERT INTO run_artifacts (id, org_id, run_id, label, href) \
                 VALUES ($1, $2, $3, $4, $5)",
                &[
                    // Ordinal-suffixed rather than random: the ORDER BY id in
                    // `read_run_artifacts` is what preserves the order the
                    // engine reported, and a uuid would shuffle it on rewrite.
                    &format!("{run_id}#{index:04}"),
                    &org_id,
                    &run_id,
                    &artifact.label,
                    &artifact.href,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
    }
    Ok(())
}

const WORKSPACE_COLUMNS: &str =
    "id, org_id, name, created_at, updated_at, state, archived_at, retired_at, purge_after";

fn workspace_from_row(row: &tokio_postgres::Row) -> Result<Workspace, StoreError> {
    Ok(Workspace {
        id: row.get("id"),
        org_id: row.get("org_id"),
        name: row.get("name"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
        state: WorkspaceState::parse(row.get::<_, &str>("state"))?,
        archived_at: row.get("archived_at"),
        retired_at: row.get("retired_at"),
        purge_after: row.get("purge_after"),
        retire_grace_ms: RETIRE_GRACE_MS,
    })
}

const INVITATION_COLUMNS: &str = "id, org_id, workspace_id, org_role, workspace_role, \
    created_by, expires_at, redeemed_at, redeemed_by, revoked_at, created_at, \
    recipient_email, seat_expires_at";

/// An org's invitation list is a record, not a feed: the cap keeps a busy
/// org's history from turning one GET into a table scan.
pub const INVITATION_LIST_CAP: usize = 200;

fn invitation_from_row(row: &tokio_postgres::Row) -> Result<Invitation, StoreError> {
    let org_role = row
        .get::<_, Option<String>>("org_role")
        .map(|role| OrgRole::parse(&role).map_err(|error| StoreError::Corrupt(error.to_string())))
        .transpose()?;
    let workspace_role = row
        .get::<_, Option<String>>("workspace_role")
        .map(|role| {
            WorkspaceRole::parse(&role).map_err(|error| StoreError::Corrupt(error.to_string()))
        })
        .transpose()?;
    Ok(Invitation {
        id: row.get("id"),
        org_id: row.get("org_id"),
        workspace_id: row.get("workspace_id"),
        org_role,
        workspace_role,
        created_by: row.get("created_by"),
        expires_at: row.get("expires_at"),
        redeemed_at: row.get("redeemed_at"),
        redeemed_by: row.get("redeemed_by"),
        revoked_at: row.get("revoked_at"),
        created_at: row.get("created_at"),
        recipient_email: row.get("recipient_email"),
        seat_expires_at: row.get("seat_expires_at"),
    })
}

fn authorization_audit_from_row(
    row: &tokio_postgres::Row,
) -> Result<AuthorizationAuditEvent, StoreError> {
    Ok(AuthorizationAuditEvent {
        id: row.get("id"),
        org_id: row.get("org_id"),
        workspace_id: row.get("workspace_id"),
        actor_user_id: row.get("actor_user_id"),
        target_user_id: row.get("target_user_id"),
        invitation_id: row.get("invitation_id"),
        action: row.get("action"),
        old_role: row.get("old_role"),
        new_role: row.get("new_role"),
        reason: row.get("reason"),
        request_id: row.get("request_id"),
        grant_id: row.get("grant_id"),
        source: row.get("source"),
        created_at: row.get("created_at"),
    })
}

pub(crate) async fn insert_authorization_audit(
    transaction: &tokio_postgres::Transaction<'_>,
    event: &AuthorizationAuditEvent,
) -> Result<(), StoreError> {
    // A caller that knows what it acted on says so in `source` (a chat
    // session, a file-sharing policy); membership events are classified by
    // which of their fields are set.
    let declared_type = event
        .source
        .get("resourceType")
        .and_then(serde_json::Value::as_str);
    let resource_type = declared_type.unwrap_or(if event.invitation_id.is_some() {
        "invitation"
    } else if event.workspace_id.is_some() {
        "workspace_membership"
    } else if event.target_user_id.is_some() {
        "organization_membership"
    } else {
        "grant"
    });
    let resource_id = audit_resource_id(event);
    let session_id = (declared_type == Some("chat_session")).then(|| resource_id.clone());
    let policy_revision = event
        .source
        .get("policyRevision")
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(1);
    let allowed = event
        .source
        .get("allowed")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(true);
    transaction
        .execute(
            "INSERT INTO authorization_audit_events \
               (id, org_id, workspace_id, actor_user_id, action, resource_type, resource_id, \
                allowed, reason, policy_revision, created_at, target_user_id, invitation_id, \
                old_role, new_role, request_id, grant_id, source, details, session_id) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $18, $10, $11, $12, $13, $14, $15, $16, $17, '{}'::jsonb, $19)",
            &[
                &event.id,
                &event.org_id,
                &event.workspace_id,
                &event.actor_user_id,
                &event.action,
                &resource_type,
                &resource_id,
                &allowed,
                &event.reason,
                &event.created_at,
                &event.target_user_id,
                &event.invitation_id,
                &event.old_role,
                &event.new_role,
                &event.request_id,
                &event.grant_id,
                &event.source,
                &policy_revision,
                &session_id,
            ],
        )
        .await
        .map_err(|error| StoreError::Database(error.to_string()))?;
    Ok(())
}

#[async_trait]
impl Store for PgStore {
    async fn partition_current(&self, org: &str, host: &str, check: execution::PartitionCheck)
        -> Result<bool, StoreError> {
        execution::partition_current(self, org, host, check).await
    }

    async fn purge_partition(
        &self,
        org: &str,
        host: &str,
        request: execution::PartitionPurge,
    ) -> Result<&'static str, StoreError> {
        execution::purge_partition(self, org, host, request).await
    }

    async fn run_grant(&self, org: &str, actor: &str, host: Option<&str>, request: execution::RunGrant)
        -> Result<serde_json::Value, StoreError> {
        execution::run_grant(self, org, actor, host, request).await
    }

    async fn execution(&self, org: &str, host: &str, request: execution::Request,
        release: bool) -> Result<serde_json::Value, StoreError> {
        execution::apply(self, org, host, request, release).await
    }

    async fn member_desktops(&self, org: &str, host: &str, request: member_desktops::Request)
        -> Result<serde_json::Value, StoreError> {
        member_desktops::apply(self, org, host, request).await
    }

    async fn ready(&self) -> Result<(), StoreError> {
        self.client()
            .await?
            .query_one("SELECT 1", &[])
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(())
    }

    async fn feature_policy(&self, key: FeatureKey) -> Result<Option<FeaturePolicy>, StoreError> {
        Self::feature_policy_in(&**self.client().await?, key).await
    }

    async fn feature_policies(&self) -> Result<Vec<FeaturePolicy>, StoreError> {
        Self::feature_policies_in(&**self.client().await?).await
    }

    async fn apply_feature_policy(
        &self, mut document: FeaturePolicy, base_revision: i64, operation_id: &str,
        reason: &str, principal: &str,
    ) -> Result<FeaturePolicy, StoreError> {
        let digest = policy_request_digest(&document, base_revision, operation_id, reason, principal)?;
        let mut client = self.client().await?;
        let transaction = client.transaction().await.map_err(policy_db_error)?;
        // Operator writes are rare. One deployment lock serializes both absent
        // rows and operation ids shared across different feature keys.
        transaction.batch_execute(
            "SELECT pg_advisory_xact_lock(hashtextextended('cognia.collab.feature-policies', 0))",
        ).await.map_err(policy_db_error)?;
        if let Some(row) = transaction.query_opt(
            "SELECT summary->>'request_sha256', document FROM deployment_feature_policy_audit WHERE operation_id = $1",
            &[&operation_id],
        ).await.map_err(policy_db_error)? {
            return if row.get::<_, String>(0) == digest { stored_policy(row.get(1)) } else { Err(policy_conflict()) };
        }
        let current = transaction.query_opt(
            "SELECT revision, document FROM deployment_feature_policies WHERE feature_key = $1 FOR UPDATE",
            &[&document.feature_key.as_str()],
        ).await.map_err(policy_db_error)?;
        if current.as_ref().map_or(0, |row| row.get::<_, i64>(0)) != base_revision { return Err(policy_conflict()); }
        let old = current.map(|row| stored_policy(row.get(1))).transpose()?;
        document.revision = base_revision + 1;
        let summary = policy_summary(old.as_ref(), &document, &digest);
        let value = serde_json::json!(document);
        transaction.execute(
            "INSERT INTO deployment_feature_policies (feature_key, revision, document, updated_by, reason, operation_id) VALUES ($1,$2,$3,$4,$5,$6) \
             ON CONFLICT (feature_key) DO UPDATE SET revision=EXCLUDED.revision, document=EXCLUDED.document, updated_at=now(), updated_by=EXCLUDED.updated_by, reason=EXCLUDED.reason, operation_id=EXCLUDED.operation_id",
            &[&document.feature_key.as_str(), &document.revision, &value, &principal, &reason, &operation_id],
        ).await.map_err(policy_db_error)?;
        transaction.execute(
            "INSERT INTO deployment_feature_policy_audit (id, feature_key, old_revision, new_revision, operation_id, principal, reason, summary, document) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
            &[&uuid::Uuid::new_v4(), &document.feature_key.as_str(), &base_revision, &document.revision, &operation_id, &principal, &reason, &summary, &value],
        ).await.map_err(policy_db_error)?;
        transaction.commit().await.map_err(policy_db_error)?;
        Ok(document)
    }

    fn rls_status(&self) -> RlsStatus { self.rls_status }

    async fn membership(
        &self,
        org_id: &str,
        user_id: &str,
        workspace_id: Option<&str>,
    ) -> Result<Membership, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        // ADR-0253 §4: a suspended organization has no standing to resolve.
        let suspended: bool = transaction
            .query_one("SELECT EXISTS (SELECT 1 FROM org_suspensions WHERE org_id = $1)", &[&org_id])
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .get(0);
        if suspended { return Err(StoreError::OrgSuspended); }

        let org_row = transaction
            .query_opt(
                "SELECT role FROM org_memberships WHERE org_id = $1 AND user_id = $2 AND paused_at IS NULL",
                &[&org_id, &user_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let org_role = org_row
            .map(|row| {
                let role: String = row.get("role");
                OrgRole::parse(&role).map_err(|error| StoreError::Corrupt(error.to_string()))
            })
            .transpose()?;

        let now = wall_clock_ms();
        let workspace_role = match workspace_id {
            Some(workspace) => transaction
                .query_opt(
                    "SELECT role FROM unpaused_workspace_memberships \
                     WHERE org_id = $1 AND workspace_id = $2 AND user_id = $3 \
                       AND (expires_at IS NULL OR expires_at > $4)",
                    &[&org_id, &workspace, &user_id, &now],
                )
                .await
                .map_err(|error| StoreError::Database(error.to_string()))?
                .map(|row| {
                    let role: String = row.get("role");
                    WorkspaceRole::parse(&role)
                        .map_err(|error| StoreError::Corrupt(error.to_string()))
                })
                .transpose()?,
            None => None,
        };

        Ok(Membership {
            org_role,
            workspace_role,
        })
    }

    async fn org_suspended(&self, org_id: &str) -> Result<bool, StoreError> {
        Ok(self.client().await?
            .query_one("SELECT EXISTS (SELECT 1 FROM org_suspensions WHERE org_id = $1)", &[&org_id])
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .get(0))
    }

    async fn set_org_suspension(
        &self,
        change: crate::standing::OrgSuspensionChange,
    ) -> Result<crate::standing::OrgSuspensionOutcome, StoreError> {
        crate::standing::validate_suspension_change(&change)?;
        let mut client = self.client().await?;
        // The tenant scope lets the operator write the organization's
        // standing row under the same policy every mutation uses.
        let transaction = self.scoped(&mut client, &change.org_id).await?;
        let db = |error: tokio_postgres::Error| StoreError::Database(error.to_string());
        // One operator change at a time per organization.
        transaction
            .execute("SELECT pg_advisory_xact_lock(hashtextextended('cognia.collab.org_suspension:' || $1, 0))", &[&change.org_id])
            .await.map_err(db)?;
        let action = if change.suspend { "suspend" } else { "resume" };
        if let Some(row) = transaction
            .query_opt("SELECT org_id, action FROM org_suspension_audit WHERE operation_id = $1", &[&change.operation_id])
            .await.map_err(db)?
        {
            let (org, used): (String, String) = (row.get(0), row.get(1));
            return if org == change.org_id && used == action {
                Ok(crate::standing::OrgSuspensionOutcome { org_id: org, suspended: change.suspend, changed: false })
            } else {
                Err(StoreError::Policy("operation-id was already used for another change".into()))
            };
        }
        let exists: bool = transaction
            .query_one("SELECT EXISTS (SELECT 1 FROM orgs WHERE id = $1)", &[&change.org_id])
            .await.map_err(db)?.get(0);
        if !exists { return Err(StoreError::NotFound); }
        let reason = change.reason.trim();
        let changed = if change.suspend {
            transaction.execute(
                "INSERT INTO org_suspensions (org_id, suspended_at, suspended_by, reason) VALUES ($1, $2, $3, $4) \
                 ON CONFLICT (org_id) DO NOTHING",
                &[&change.org_id, &change.now, &change.principal, &reason],
            ).await.map_err(db)? == 1
        } else {
            transaction.execute("DELETE FROM org_suspensions WHERE org_id = $1", &[&change.org_id])
                .await.map_err(db)? == 1
        };
        transaction.execute(
            "INSERT INTO org_suspension_audit (id, org_id, action, principal, reason, operation_id, created_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7)",
            &[&uuid::Uuid::new_v4(), &change.org_id, &action, &change.principal, &reason, &change.operation_id, &change.now],
        ).await.map_err(db)?;
        if changed {
            let kind = if change.suspend {
                crate::standing::StandingChangeKind::OrgSuspended
            } else {
                crate::standing::StandingChangeKind::OrgResumed
            };
            crate::standing::pg_record(&transaction, &change.org_id, None, None, kind, change.now).await?;
        }
        transaction.commit().await.map_err(db)?;
        Ok(crate::standing::OrgSuspensionOutcome { org_id: change.org_id, suspended: change.suspend, changed })
    }

    async fn standing_changes_after(
        &self,
        after: i64,
        limit: usize,
    ) -> Result<crate::standing::StandingChangePage, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.settings_scoped(&mut client, &[("app.standing_stream", "read")]).await?;
        let db = |error: tokio_postgres::Error| StoreError::Database(error.to_string());
        // The head is read first: writers commit in sequence order, so every
        // row at or below it is visible to the row query that follows.
        let head: i64 = transaction
            .query_one("SELECT COALESCE(MAX(seq), 0) FROM standing_changes", &[])
            .await.map_err(db)?.get(0);
        let pruned_through: i64 = transaction
            .query_one("SELECT pruned_through FROM standing_change_retention WHERE id = 1", &[])
            .await.map_err(db)?.get(0);
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let rows = transaction
            .query(
                "SELECT seq, org_id, user_id, workspace_id, kind, created_at FROM standing_changes \
                 WHERE seq > $1 ORDER BY seq LIMIT $2",
                &[&after, &limit],
            )
            .await.map_err(db)?
            .into_iter()
            .map(|row| Ok(crate::standing::StandingChange {
                seq: row.get("seq"),
                org_id: row.get("org_id"),
                user_id: row.get("user_id"),
                workspace_id: row.get("workspace_id"),
                kind: crate::standing::StandingChangeKind::parse(&row.get::<_, String>("kind"))?,
                created_at: row.get("created_at"),
            }))
            .collect::<Result<Vec<_>, StoreError>>()?;
        transaction.commit().await.map_err(db)?;
        Ok(crate::standing::StandingChangePage { rows, head: head.max(pruned_through), pruned_through })
    }

    async fn prune_standing_changes(&self, created_before: i64) -> Result<u64, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.settings_scoped(&mut client, &[("app.standing_stream", "prune")]).await?;
        let db = |error: tokio_postgres::Error| StoreError::Database(error.to_string());
        let row = transaction
            .query_one(
                "WITH removed AS (DELETE FROM standing_changes WHERE created_at < $1 RETURNING seq) \
                 SELECT COUNT(*)::bigint, COALESCE(MAX(seq), 0) FROM removed",
                &[&created_before],
            )
            .await.map_err(db)?;
        let (removed, through): (i64, i64) = (row.get(0), row.get(1));
        if removed > 0 {
            transaction.execute(
                "UPDATE standing_change_retention SET pruned_through = GREATEST(pruned_through, $1) WHERE id = 1",
                &[&through],
            ).await.map_err(db)?;
        }
        transaction.commit().await.map_err(db)?;
        Ok(removed as u64)
    }

    async fn org_logto_id(&self, org_id: &str) -> Result<Option<String>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let row = transaction
            .query_opt(
                "SELECT logto_organization_id FROM orgs WHERE id = $1",
                &[&org_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(row.and_then(|row| row.get("logto_organization_id")))
    }

    async fn user_for_external_identity(
        &self,
        org_id: &str,
        provider: &str,
        tenant: Option<&str>,
        subject: &str,
    ) -> Result<Option<String>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        // `tenant IS NOT DISTINCT FROM $2` so a provider with no tenant concept
        // matches its NULL rows; plain `=` would never match them.
        let row = transaction
            .query_opt(
                "SELECT user_id FROM external_identities \
                 WHERE provider = $1 AND tenant IS NOT DISTINCT FROM $2 AND subject = $3",
                &[&provider, &tenant, &subject],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(row.map(|row| row.get("user_id")))
    }

    async fn list_workspace_memberships(
        &self,
        org_id: &str,
        user_id: &str,
    ) -> Result<Vec<WorkspaceMembershipRow>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let now = wall_clock_ms();
        let rows = transaction
            .query(
                "SELECT workspace_id, role, expires_at FROM unpaused_workspace_memberships \
                 WHERE org_id = $1 AND user_id = $2 \
                   AND (expires_at IS NULL OR expires_at > $3) \
                 ORDER BY workspace_id",
                &[&org_id, &user_id, &now],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        rows.iter()
            .map(|row| {
                let raw: String = row.get("role");
                Ok(WorkspaceMembershipRow {
                    workspace_id: row.get("workspace_id"),
                    role: WorkspaceRole::parse(&raw)
                        .map_err(|error| StoreError::Corrupt(error.to_string()))?,
                    expires_at: row.get("expires_at"),
                })
            })
            .collect()
    }

    async fn list_workspaces(
        &self,
        org_id: &str,
        visible: Option<&[String]>,
    ) -> Result<Vec<Workspace>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        // `$2::text[] IS NULL` keeps one prepared statement for both the
        // traversing caller and the one narrowed to their own workspaces.
        let rows = transaction
            .query(
                &format!(
                    "SELECT {WORKSPACE_COLUMNS} FROM workspaces \
                     WHERE org_id = $1 AND ($2::text[] IS NULL OR id = ANY($2)) \
                     ORDER BY name, id"
                ),
                &[&org_id, &visible],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        rows.iter().map(workspace_from_row).collect()
    }

    async fn list_workspace_members(
        &self,
        org_id: &str,
        workspace_id: &str,
    ) -> Result<Vec<WorkspaceMember>, StoreError> {
        Ok(self
            .workspace_rosters(org_id, &[workspace_id.to_owned()])
            .await?
            .remove(workspace_id)
            .unwrap_or_default())
    }

    async fn workspace_rosters(
        &self,
        org_id: &str,
        workspaces: &[String],
    ) -> Result<HashMap<String, Vec<WorkspaceMember>>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        // One statement rather than a roster read plus a membership probe per
        // person: `org_member` is the fact a guest is derived from, and asking
        // for it N times is how a ten-person workspace becomes eleven queries.
        let rows = transaction
            .query(
                "SELECT w.workspace_id,w.user_id, u.display_name, w.role, w.expires_at, \
                        (o.user_id IS NOT NULL) AS org_member, o.role AS org_role \
                 FROM unpaused_workspace_memberships w \
                 JOIN users u ON u.id = w.user_id \
                 LEFT JOIN org_memberships o \
                   ON o.user_id = w.user_id AND o.org_id = w.org_id \
                 WHERE w.org_id = $1 AND w.workspace_id = ANY($2) \
                 ORDER BY u.display_name, w.user_id",
                &[&org_id, &workspaces],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let mut result: HashMap<String, Vec<WorkspaceMember>> = workspaces
            .iter()
            .map(|id| (id.clone(), Vec::new()))
            .collect();
        for row in &rows {
            let raw: String = row.get("role");
            result
                .entry(row.get("workspace_id"))
                .or_default()
                .push(WorkspaceMember {
                    user_id: row.get("user_id"),
                    display_name: row.get("display_name"),
                    role: WorkspaceRole::parse(&raw)
                        .map_err(|error| StoreError::Corrupt(error.to_string()))?,
                    org_member: row.get("org_member"),
                    org_role: row
                        .get::<_, Option<String>>("org_role")
                        .as_deref()
                        .map(OrgRole::parse)
                        .transpose()
                        .map_err(|error| StoreError::Corrupt(error.to_string()))?,
                    expires_at: row.get("expires_at"),
                });
        }
        Ok(result)
    }

    async fn org_member_names(
        &self,
        org_id: &str,
        limit: usize,
    ) -> Result<Vec<OrgMemberName>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let rows = transaction
            .query(
                "SELECT o.user_id, u.display_name \
                 FROM org_memberships o \
                 JOIN users u ON u.id = o.user_id \
                 WHERE o.org_id = $1 \
                 ORDER BY o.user_id \
                 LIMIT $2",
                &[&org_id, &limit],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(rows
            .iter()
            .map(|row| OrgMemberName {
                user_id: row.get("user_id"),
                display_name: row.get("display_name"),
            })
            .collect())
    }

    async fn find_org_people(
        &self,
        org_id: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<OrgMemberName>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let rows = transaction
            .query(
                "SELECT o.user_id, u.display_name \
                 FROM org_memberships o \
                 JOIN users u ON u.id = o.user_id \
                 WHERE o.org_id = $1 \
                   AND ($2::text = '' OR strpos(lower(u.display_name), lower($2)) > 0 OR strpos(lower(o.user_id), lower($2)) > 0) \
                 ORDER BY lower(u.display_name), o.user_id \
                 LIMIT $3",
                &[&org_id, &query, &limit],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(rows
            .iter()
            .map(|row| OrgMemberName { user_id: row.get(0), display_name: row.get(1) })
            .collect())
    }

    async fn org_roster(&self, org_id: &str, after: &str, query: &str, paused_only: bool, limit: usize) -> Result<Vec<OrgRosterPerson>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        // People first, cut to the page, then every seat each of them holds.
        let rows = transaction
            .query(
                "WITH candidates AS ( \
                   SELECT user_id FROM org_memberships WHERE org_id = $1 AND user_id > $3 \
                     AND (NOT $5::boolean OR paused_at IS NOT NULL) \
                   UNION SELECT user_id FROM workspace_memberships WHERE org_id = $1 AND user_id > $3 AND NOT $5 \
                 ), people AS ( \
                   SELECT c.user_id FROM candidates c JOIN users u ON u.id = c.user_id \
                   WHERE $4::text = '' OR strpos(lower(c.user_id), lower($4)) > 0 \
                   OR strpos(lower(u.display_name), lower($4)) > 0 OR EXISTS ( \
                     SELECT 1 FROM workspace_memberships ms \
                     JOIN workspaces ws ON ws.org_id = ms.org_id AND ws.id = ms.workspace_id \
                     WHERE ms.org_id = $1 AND ms.user_id = c.user_id \
                       AND strpos(lower(ws.name), lower($4)) > 0) \
                   ORDER BY c.user_id LIMIT $2 \
                 ) \
                 SELECT p.user_id, u.display_name, o.role AS org_role, o.paused_at, \
                        o.paused_at IS NOT NULL AND EXISTS ( \
                            SELECT 1 FROM collab_directories d WHERE d.org_id=$1 \
                            AND d.resources->'users'->p.user_id->>'active'='false' \
                        ) AS paused_by_directory, \
                        m.workspace_id, w.name AS workspace_name, m.role AS workspace_role, \
                        m.expires_at AS seat_expires_at \
                 FROM people p \
                 JOIN users u ON u.id = p.user_id \
                 LEFT JOIN org_memberships o ON o.org_id = $1 AND o.user_id = p.user_id \
                 LEFT JOIN workspace_memberships m ON m.org_id = $1 AND m.user_id = p.user_id \
                 LEFT JOIN workspaces w ON w.org_id = $1 AND w.id = m.workspace_id \
                 ORDER BY p.user_id, m.workspace_id",
                &[&org_id, &limit, &after, &query, &paused_only],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let mut people: Vec<OrgRosterPerson> = Vec::new();
        for row in rows {
            let user_id: String = row.get("user_id");
            if people.last().is_none_or(|person| person.user_id != user_id) {
                let org_role = row.get::<_, Option<String>>("org_role").map(|role| OrgRole::parse(&role))
                    .transpose().map_err(|error| StoreError::Corrupt(error.to_string()))?;
                people.push(OrgRosterPerson {
                    user_id, display_name: row.get("display_name"), org_role,
                    paused_at: row.get("paused_at"),
                    paused_by_directory: row.get("paused_by_directory"), seats: Vec::new(),
                });
            }
            if let Some(workspace_id) = row.get::<_, Option<String>>("workspace_id") {
                let role = WorkspaceRole::parse(&row.get::<_, String>("workspace_role"))
                    .map_err(|error| StoreError::Corrupt(error.to_string()))?;
                let person = people.last_mut().expect("pushed above");
                person.seats.push(OrgRosterSeat {
                    workspace_id,
                    workspace_name: row.get::<_, Option<String>>("workspace_name").unwrap_or_default(),
                    role,
                    expires_at: row.get("seat_expires_at"),
                });
            }
        }
        Ok(people)
    }

    async fn human_is_workspace_member(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
    ) -> Result<bool, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let now = wall_clock_ms();
        transaction
            .query_opt(
                "SELECT 1 FROM unpaused_workspace_memberships w \
                 JOIN users u ON u.id = w.user_id \
                 WHERE w.org_id = $1 AND w.workspace_id = $2 AND w.user_id = $3 \
                   AND (w.expires_at IS NULL OR w.expires_at > $4)",
                &[&org_id, &workspace_id, &user_id, &now],
            )
            .await
            .map(|row| row.is_some())
            .map_err(|error| StoreError::Database(error.to_string()))
    }

    async fn create_invitation(&self, input: NewInvitation) -> Result<Invitation, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, &input.invitation.org_id).await?;
        let invitation = input.invitation;
        let context = input.context;
        // The issuer's standing, judged under the locks a role change
        // takes, so a concurrent demotion either lands first and refuses this
        // or lands after it and sees the invitation it may then revoke.
        pg_authorize_invitation(&transaction, &invitation, &context.actor_user_id, context.now).await?;
        if let Some(workspace_id) = &invitation.workspace_id {
            pg_workspace_writable(&transaction, &invitation.org_id, workspace_id).await?;
        }
        transaction
            .execute(
                "INSERT INTO organization_invitations \
                   (id, org_id, workspace_id, org_role, workspace_role, token_hash, created_by, \
                    expires_at, created_at, recipient_email, seat_expires_at) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
                &[
                    &invitation.id,
                    &invitation.org_id,
                    &invitation.workspace_id,
                    &invitation.org_role.map(OrgRole::as_str),
                    &invitation.workspace_role.map(WorkspaceRole::as_str),
                    &input.token_hash,
                    &invitation.created_by,
                    &invitation.expires_at,
                    &invitation.created_at,
                    &invitation.recipient_email,
                    &invitation.seat_expires_at,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let event = invitation_audit_event(
            &invitation,
            "invitation.created",
            context.actor_user_id,
            None,
            None,
            invitation_role(&invitation),
            context.reason,
            context.request_id,
            context.grant_id,
            context.source,
            context.now,
        );
        insert_authorization_audit(&transaction, &event).await?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(invitation)
    }

    async fn get_invitation(
        &self,
        org_id: &str,
        invitation_id: &str,
    ) -> Result<Option<Invitation>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        transaction
            .query_opt(
                &format!(
                    "SELECT {INVITATION_COLUMNS} FROM organization_invitations \
                     WHERE org_id = $1 AND id = $2"
                ),
                &[&org_id, &invitation_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .as_ref()
            .map(invitation_from_row)
            .transpose()
    }

    async fn list_invitations(&self, org_id: &str, query: &InvitationQuery) -> Result<Vec<Invitation>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let limit = i64::try_from(query.limit.clamp(1, INVITATION_LIST_CAP)).unwrap_or(1);
        let state = query.state.map(|state| match state {
            InvitationState::Pending => "pending",
            InvitationState::Redeemed => "redeemed",
            InvitationState::Revoked => "revoked",
            InvitationState::Expired => "expired",
        });
        let (before_at, before_id) = match &query.before {
            Some((at, id)) => (Some(*at), Some(id.as_str())),
            None => (None, None),
        };
        transaction
            .query(
                &format!(
                    "SELECT {INVITATION_COLUMNS} FROM organization_invitations \
                     WHERE org_id = $1 \
                       AND ($2::text IS NULL OR created_by = $2) \
                       AND ($3::text IS NULL OR workspace_id = $3) \
                       AND ($4::text IS NULL \
                            OR ($4 = 'redeemed' AND redeemed_at IS NOT NULL) \
                            OR ($4 = 'revoked' AND redeemed_at IS NULL AND revoked_at IS NOT NULL) \
                            OR ($4 = 'expired' AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at <= $5) \
                            OR ($4 = 'pending' AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > $5)) \
                       AND ($6::bigint IS NULL OR (created_at, id) < ($6, $7::text)) \
                       AND ($9::text[] IS NULL OR (workspace_id IS NOT NULL AND workspace_id = ANY($9))) \
                     ORDER BY created_at DESC, id DESC LIMIT $8"
                ),
                &[&org_id, &query.created_by, &query.workspace_id, &state, &query.now, &before_at, &before_id, &limit, &query.visible_workspaces],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .iter()
            .map(invitation_from_row)
            .collect()
    }

    async fn revoke_invitation(
        &self,
        org_id: &str,
        invitation_id: &str,
        context: AuthorizationContext,
    ) -> Result<Invitation, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let current = transaction
            .query_opt(
                &format!(
                    "SELECT {INVITATION_COLUMNS} FROM organization_invitations \
                     WHERE org_id = $1 AND id = $2"
                ),
                &[&org_id, &invitation_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .ok_or(StoreError::NotFound)?;
        // Judged under the same locks as issuing it.
        pg_authorize_invitation(&transaction, &invitation_from_row(&current)?, &context.actor_user_id, context.now).await?;
        let row = transaction
            .query_opt(
                &format!(
                    "UPDATE organization_invitations \
                        SET revoked_at = $3, revoked_by = $4 \
                      WHERE org_id = $1 AND id = $2 \
                        AND redeemed_at IS NULL AND revoked_at IS NULL \
                    RETURNING {INVITATION_COLUMNS}"
                ),
                &[
                    &org_id,
                    &invitation_id,
                    &context.now,
                    &context.actor_user_id,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .ok_or(StoreError::InvitationUnavailable)?;
        let invitation = invitation_from_row(&row)?;
        let event = invitation_audit_event(
            &invitation,
            "invitation.revoked",
            context.actor_user_id,
            None,
            invitation_role(&invitation),
            None,
            context.reason,
            context.request_id,
            context.grant_id,
            context.source,
            context.now,
        );
        insert_authorization_audit(&transaction, &event).await?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(invitation)
    }

    async fn accept_invitation(
        &self,
        input: AcceptInvitation,
    ) -> Result<AcceptedInvitation, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, &input.org_id).await?;
        crate::chat_store::pg_lock_invite_standing(&transaction, &input.org_id, false).await?;
        // One person at a time: two invitations accepted at once by the same
        // new subject would each find no identity below and create a user
        // apiece. Waiting here makes the second read the first one's row.
        transaction
            .query_one(
                "SELECT pg_advisory_xact_lock(hashtextextended('cognia.collab.identity:' || jsonb_build_array($1::text, $2::text, $3::text)::text, 0))",
                &[&input.identity_provider, &input.identity_tenant, &input.identity_subject],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        // The final word on suspension is in the redeeming transaction.
        let suspended: bool = transaction
            .query_one("SELECT EXISTS (SELECT 1 FROM org_suspensions WHERE org_id = $1)", &[&input.org_id])
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .get(0);
        if suspended {
            return Err(StoreError::OrgSuspended);
        }
        let row = transaction
            .query_opt(
                &format!(
                    "SELECT {INVITATION_COLUMNS} FROM organization_invitations \
                     WHERE org_id = $1 AND token_hash = $2 \
                       AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at >= $3 \
                     FOR UPDATE"
                ),
                &[&input.org_id, &input.token_hash, &input.now],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .ok_or(StoreError::InvitationUnavailable)?;
        let invitation = invitation_from_row(&row)?;
        // An archived or retired workspace admits nobody new.
        if let Some(workspace_id) = &invitation.workspace_id {
            pg_workspace_writable(&transaction, &input.org_id, workspace_id).await?;
        }

        let existing = transaction
            .query_opt(
                "SELECT user_id FROM external_identities \
                 WHERE provider = $1 AND tenant = $2 AND subject = $3",
                &[
                    &input.identity_provider,
                    &input.identity_tenant,
                    &input.identity_subject,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let user_id = existing
            .map(|row| row.get("user_id"))
            .unwrap_or_else(|| format!("usr_{}", uuid::Uuid::new_v4().simple()));
        if pg_member_paused(&transaction, &input.org_id, &user_id).await? {
            return Err(StoreError::Refused("member_paused"));
        }
        transaction
            .execute(
                "INSERT INTO users (id, display_name, created_at, updated_at) \
                 VALUES ($1, $2, $3, $3) ON CONFLICT DO NOTHING",
                &[&user_id, &input.display_name, &input.now],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        // An existing seat is kept. The prior role is read first so the
        // audit says what the person held before and after, not what the
        // invitation offered.
        let (previous_role, seat_role): (Option<String>, Option<String>) = if let Some(role) = invitation.org_role {
            let previous: Option<String> = transaction
                .query_opt(
                    "SELECT role FROM org_memberships WHERE org_id = $1 AND user_id = $2 FOR UPDATE",
                    &[&input.org_id, &user_id],
                )
                .await
                .map_err(|error| StoreError::Database(error.to_string()))?
                .map(|row| row.get("role"));
            transaction
                .execute(
                    "INSERT INTO org_memberships (org_id, user_id, role, created_at, updated_at) \
                     VALUES ($1, $2, $3, $4, $4) ON CONFLICT (org_id, user_id) DO NOTHING",
                    &[&input.org_id, &user_id, &role.as_str(), &input.now],
                )
                .await
                .map_err(|error| StoreError::Database(error.to_string()))?;
            let held = previous.clone().unwrap_or_else(|| role.as_str().to_owned());
            (previous, Some(held))
        } else if let (Some(workspace_id), Some(role)) =
            (&invitation.workspace_id, invitation.workspace_role)
        {
            let previous: Option<String> = transaction
                .query_opt(
                    "SELECT role, expires_at FROM workspace_memberships \
                     WHERE org_id = $1 AND workspace_id = $2 AND user_id = $3 FOR UPDATE",
                    &[&input.org_id, workspace_id, &user_id],
                )
                .await
                .map_err(|error| StoreError::Database(error.to_string()))?
                .filter(|row| row.get::<_, Option<i64>>("expires_at").is_none_or(|at| at > input.now))
                .map(|row| row.get("role"));
            // Keep an active seat untouched, but replace an expired-but-unswept
            // seat with the new invitation's role and expiry.
            transaction
                .execute(
                    "INSERT INTO workspace_memberships \
                       (org_id, workspace_id, user_id, role, created_at, updated_at, expires_at) \
                     VALUES ($1, $2, $3, $4, $5, $5, $6) \
                     ON CONFLICT (org_id, workspace_id, user_id) DO UPDATE \
                       SET role = EXCLUDED.role, \
                           updated_at = EXCLUDED.updated_at, \
                           expires_at = EXCLUDED.expires_at \
                     WHERE workspace_memberships.expires_at IS NOT NULL \
                       AND workspace_memberships.expires_at <= $5",
                    &[
                        &input.org_id,
                        workspace_id,
                        &user_id,
                        &role.as_str(),
                        &input.now,
                        &invitation.seat_expires_at,
                    ],
                )
                .await
                .map_err(|error| StoreError::Database(error.to_string()))?;
            let held = previous.clone().unwrap_or_else(|| role.as_str().to_owned());
            (previous, Some(held))
        } else {
            (None, None)
        };
        // After the seat, not before: row-level security shows a person to an
        // org only while they hold one, so somebody who gave up their last
        // seat could not be updated until this invitation seated them again.
        transaction
            .execute(
                "UPDATE users SET display_name = $2, updated_at = $3 WHERE id = $1",
                &[&user_id, &input.display_name, &input.now],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        transaction
            .execute(
                "INSERT INTO external_identities \
                   (id, user_id, provider, subject, tenant, label, linked_at) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7) \
                 ON CONFLICT (provider, tenant, subject) DO NOTHING",
                &[
                    &format!("ext_{}", uuid::Uuid::new_v4().simple()),
                    &user_id,
                    &input.identity_provider,
                    &input.identity_subject,
                    &Some(input.identity_tenant.clone()),
                    &Some(input.display_name.clone()),
                    &input.now,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let row = transaction
            .query_one(
                &format!(
                    "UPDATE organization_invitations \
                        SET redeemed_at = $3, redeemed_by = $4 \
                      WHERE org_id = $1 AND id = $2 AND redeemed_at IS NULL \
                    RETURNING {INVITATION_COLUMNS}"
                ),
                &[&input.org_id, &invitation.id, &input.now, &user_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let redeemed = invitation_from_row(&row)?;
        let seat_existed = previous_role.is_some();
        let event = invitation_audit_event(
            &redeemed,
            "invitation.redeemed",
            user_id.clone(),
            Some(user_id.clone()),
            previous_role,
            seat_role,
            "invitation redeemed".into(),
            input.request_id,
            None,
            redemption_source(input.source, seat_existed),
            input.now,
        );
        insert_authorization_audit(&transaction, &event).await?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(AcceptedInvitation {
            invitation: redeemed,
            user_id,
        })
    }

    // ── Account control plane ────────────────────────────────────────────────

    async fn list_account_memberships(
        &self,
        subject: &SubjectRef,
    ) -> Result<Vec<AccountMembership>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.subject_scoped(&mut client, subject).await?;
        // Step one: the only table a subject is looked up in. The subject
        // policy of migration 0009 exposes this person's identity rows and
        // nothing else.
        let user_ids: Vec<String> = transaction
            .query(
                "SELECT DISTINCT user_id FROM external_identities ORDER BY user_id",
                &[],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .iter()
            .map(|row| row.get("user_id"))
            .collect();
        if user_ids.is_empty() {
            return Ok(Vec::new());
        }
        // Step two: bind those ids. Every other subject policy compares
        // against the setting and reads no table, so no policy can re-enter
        // another.
        Self::bind_account_user_ids(&transaction, &user_ids).await?;
        let now = wall_clock_ms();
        let rows = transaction
            .query(
                "WITH me AS (SELECT unnest(account_subject_user_ids()) AS user_id), \
                      standing AS ( \
                        SELECT m.org_id, m.user_id, m.role AS org_role \
                          FROM org_memberships m JOIN me ON me.user_id = m.user_id WHERE m.paused_at IS NULL \
                        UNION \
                        SELECT w.org_id, w.user_id, NULL::text AS org_role \
                          FROM unpaused_workspace_memberships w JOIN me ON me.user_id = w.user_id \
                         WHERE w.expires_at IS NULL OR w.expires_at > $1 \
                      ) \
                 SELECT s.org_id, o.display_name, o.logto_organization_id, s.user_id, \
                        max(s.org_role) AS org_role, \
                        (SELECT count(*) FROM workspace_memberships wc \
                          WHERE wc.org_id = s.org_id AND wc.user_id = s.user_id \
                            AND (wc.expires_at IS NULL OR wc.expires_at > $1)) AS workspace_count \
                   FROM standing s JOIN orgs o ON o.id = s.org_id \
                  GROUP BY s.org_id, o.display_name, o.logto_organization_id, s.user_id \
                  ORDER BY s.org_id",
                &[&now],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        rows.iter()
            .map(|row| {
                let org_role: Option<String> = row.get("org_role");
                let workspace_count: i64 = row.get("workspace_count");
                Ok(AccountMembership {
                    org_id: row.get("org_id"),
                    org_name: row.get("display_name"),
                    logto_organization_id: row.get("logto_organization_id"),
                    user_id: row.get("user_id"),
                    org_role: org_role
                        .map(|raw| {
                            OrgRole::parse(&raw)
                                .map_err(|error| StoreError::Corrupt(error.to_string()))
                        })
                        .transpose()?,
                    workspace_count: usize::try_from(workspace_count).unwrap_or_default(),
                })
            })
            .collect()
    }

    async fn find_invitation_by_token_hash(
        &self,
        token_hash: &str,
    ) -> Result<Option<Invitation>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self
            .settings_scoped(&mut client, &[("app.invitation_token_hash", token_hash)])
            .await?;
        let row = transaction
            .query_opt(
                &format!(
                    "SELECT {INVITATION_COLUMNS} FROM organization_invitations WHERE token_hash = $1"
                ),
                &[&token_hash],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        row.as_ref().map(invitation_from_row).transpose()
    }

    async fn get_provisioning_operation(
        &self,
        operation_id: &str,
        subject: &SubjectRef,
    ) -> Result<Option<ProvisioningOperation>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self
            .operation_scoped(&mut client, operation_id, subject)
            .await?;
        let row = transaction
            .query_opt(
                "SELECT id, kind, state, identity_provider, identity_tenant, identity_subject,                         payload, logto_organization_id, result, created_at, updated_at                    FROM identity_provisioning_operations WHERE id = $1",
                &[&operation_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        row.map(|row| {
            let kind: String = row.get("kind");
            let state: String = row.get("state");
            Ok(ProvisioningOperation {
                id: row.get("id"),
                kind: ProvisioningKind::parse(&kind)
                    .ok_or_else(|| StoreError::Corrupt(format!("provisioning kind {kind}")))?,
                state: ProvisioningState::parse(&state)
                    .ok_or_else(|| StoreError::Corrupt(format!("provisioning state {state}")))?,
                subject: SubjectRef {
                    provider: row.get("identity_provider"),
                    tenant: row.get("identity_tenant"),
                    subject: row.get("identity_subject"),
                },
                payload: row.get("payload"),
                logto_organization_id: row.get("logto_organization_id"),
                result: row.get("result"),
                created_at: row.get("created_at"),
                updated_at: row.get("updated_at"),
            })
        })
        .transpose()
    }

    async fn put_provisioning_operation(
        &self,
        operation: ProvisioningOperation,
    ) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let transaction = self
            .operation_scoped(&mut client, &operation.id, &operation.subject)
            .await?;
        let existing: Option<String> = transaction
            .query_opt(
                "SELECT state FROM identity_provisioning_operations WHERE id = $1 FOR UPDATE",
                &[&operation.id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .map(|row| row.get("state"));
        if let Some(existing) = existing.as_deref().and_then(ProvisioningState::parse) {
            if existing > operation.state {
                return Err(StoreError::Policy(
                    "a provisioning operation never moves backwards".into(),
                ));
            }
        }
        transaction
            .execute(
                "INSERT INTO identity_provisioning_operations                    (id, kind, state, identity_provider, identity_tenant, identity_subject,                     payload, logto_organization_id, result, created_at, updated_at)                  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)                  ON CONFLICT (id) DO UPDATE SET state = EXCLUDED.state,                    payload = EXCLUDED.payload,                    logto_organization_id = EXCLUDED.logto_organization_id,                    result = EXCLUDED.result, updated_at = EXCLUDED.updated_at",
                &[
                    &operation.id,
                    &operation.kind.as_str(),
                    &operation.state.as_str(),
                    &operation.subject.provider,
                    &operation.subject.tenant,
                    &operation.subject.subject,
                    &operation.payload,
                    &operation.logto_organization_id,
                    &operation.result,
                    &operation.created_at,
                    &operation.updated_at,
                ],
            )
            .await
            .map_err(provisioning_write_error)?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))
    }

    async fn reserve_bootstrap_credential(
        &self,
        credential_hash: &str,
        operation_id: &str,
        now: i64,
    ) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let transaction = self
            .settings_scoped(
                &mut client,
                &[("app.bootstrap_credential_hash", credential_hash)],
            )
            .await?;
        let existing = transaction
            .query_opt(
                "SELECT reserved_by_operation, consumed_at                    FROM deployment_bootstrap_credentials WHERE credential_hash = $1 FOR UPDATE",
                &[&credential_hash],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        match existing {
            None => {
                transaction
                    .execute(
                        "INSERT INTO deployment_bootstrap_credentials                            (credential_hash, reserved_by_operation, reserved_at) VALUES ($1, $2, $3)",
                        &[&credential_hash, &operation_id, &now],
                    )
                    .await
                    .map_err(|error| StoreError::Database(error.to_string()))?;
            }
            Some(row) => {
                let holder: String = row.get("reserved_by_operation");
                // The same operation may always resume, consumed or not: its
                // last write may not have landed.
                if holder != operation_id {
                    return Err(StoreError::BootstrapCredentialConsumed);
                }
            }
        }
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))
    }

    async fn consume_bootstrap_credential(
        &self,
        credential_hash: &str,
        operation_id: &str,
        user_id: &str,
        org_id: &str,
        now: i64,
    ) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let transaction = self
            .settings_scoped(
                &mut client,
                &[("app.bootstrap_credential_hash", credential_hash)],
            )
            .await?;
        let updated = transaction
            .execute(
                "UPDATE deployment_bootstrap_credentials                     SET consumed_at = COALESCE(consumed_at, $3), consumed_by_user_id = $4, org_id = $5                   WHERE credential_hash = $1 AND reserved_by_operation = $2",
                &[&credential_hash, &operation_id, &now, &user_id, &org_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        if updated == 0 {
            return Err(StoreError::BootstrapCredentialConsumed);
        }
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))
    }

    async fn bootstrap_account(
        &self,
        input: BootstrapAccount,
    ) -> Result<BootstrappedAccount, StoreError> {
        let mut client = self.client().await?;
        // The new org's own scope. The org row passes its WITH CHECK because
        // its id IS the tenant, the user row passes because migration 0007
        // only asks that a tenant be bound, the membership passes because its
        // org is the tenant, and the identity row passes because by then the
        // membership exists. That is the order below, and it matters.
        let transaction = self.scoped(&mut client, &input.org_id).await?;
        transaction
            .execute(
                "INSERT INTO orgs (id, display_name, logto_organization_id, created_at, updated_at)                  VALUES ($1, $2, $3, $4, $4)                  ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name,                    logto_organization_id = EXCLUDED.logto_organization_id, updated_at = EXCLUDED.updated_at",
                &[&input.org_id, &input.org_name, &input.logto_organization_id, &input.now],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        transaction
            .execute(
                "INSERT INTO users (id, display_name, email, created_at, updated_at)                  VALUES ($1, $2, $3, $4, $4) ON CONFLICT DO NOTHING",
                &[&input.user_id, &input.display_name, &input.email, &input.now],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        transaction
            .execute(
                "INSERT INTO org_memberships (org_id, user_id, role, created_at, updated_at)                  VALUES ($1, $2, 'owner', $3, $3)                  ON CONFLICT (org_id, user_id) DO UPDATE SET role = 'owner', updated_at = EXCLUDED.updated_at",
                &[&input.org_id, &input.user_id, &input.now],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        // Only now is the person visible to this org, so only now can an
        // upsert's update half pass `users`' policy (a resumed claim).
        transaction
            .execute(
                "UPDATE users SET display_name = $2, email = COALESCE($3, email), updated_at = $4 WHERE id = $1",
                &[&input.user_id, &input.display_name, &input.email, &input.now],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        transaction
            .execute(
                "INSERT INTO external_identities                    (id, user_id, provider, subject, tenant, label, linked_at)                  VALUES ($1, $2, $3, $4, $5, $6, $7)                  ON CONFLICT (provider, tenant, subject) DO UPDATE SET                    user_id = EXCLUDED.user_id, label = EXCLUDED.label",
                &[
                    &format!("ext_{}", uuid::Uuid::new_v4().simple()),
                    &input.user_id,
                    &input.subject.provider,
                    &input.subject.subject,
                    &input.subject.tenant,
                    &Some(input.display_name.clone()),
                    &input.now,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let event = membership_audit_event(
            &input.org_id,
            None,
            &input.user_id,
            "account.bootstrapped",
            None,
            Some("owner".into()),
            AuthorizationContext {
                actor_user_id: input.user_id.clone(),
                reason: "deployment bootstrap claimed".into(),
                request_id: input.request_id,
                grant_id: None,
                source: input.source,
                now: input.now,
            },
        );
        insert_authorization_audit(&transaction, &event).await?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(BootstrappedAccount {
            org_id: input.org_id,
            user_id: input.user_id,
            logto_organization_id: input.logto_organization_id,
        })
    }

    async fn set_org_member(
        &self,
        org_id: &str,
        user_id: &str,
        role: OrgRole,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let owner_rows = pg_lock_org_memberships(&transaction, org_id, &[&context.actor_user_id, user_id]).await?;
        let actor = locked_org_role(&owner_rows, &context.actor_user_id)?;
        let target = locked_org_role(&owner_rows, user_id)?;
        authorize_org_role_mutation(actor, target, Some(role))?;
        let old = target.map(|role| role.as_str().to_owned());
        if old.as_deref() == Some("owner") && role != OrgRole::Owner && owner_rows.iter().filter(|row| row.get::<_, String>("role") == "owner").count() <= 1 {
            return Err(StoreError::LastOwner);
        }
        transaction
            .execute(
                "INSERT INTO org_memberships (org_id, user_id, role, created_at, updated_at) \
                 VALUES ($1, $2, $3, $4, $4) \
                 ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role, updated_at = EXCLUDED.updated_at",
                &[&org_id, &user_id, &role.as_str(), &context.now],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        if old.as_deref() != Some(role.as_str()) {
            crate::standing::pg_record(&transaction, org_id, Some(user_id), None, crate::standing::StandingChangeKind::RoleChanged, context.now).await?;
        }
        let affected = if old.as_deref().and_then(|r| OrgRole::parse(r).ok()).is_some_and(OrgRole::can_traverse_workspaces) && role == OrgRole::Member {
            crate::chat_store::pg_cleanup_standing(&transaction, org_id, None, user_id, false, &context).await?
        } else { Vec::new() };
        let event = membership_audit_event(
            org_id,
            None,
            user_id,
            "org.member.changed",
            old,
            Some(role.as_str().to_owned()),
            context,
        );
        insert_authorization_audit(&transaction, &event).await?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(affected)
    }

    async fn set_org_member_paused(
        &self, org_id: &str, user_id: &str, paused: bool, context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let rows = pg_lock_org_memberships(&transaction, org_id, &[&context.actor_user_id, user_id]).await?;
        let role = authorize_member_pause(
            locked_org_role(&rows, &context.actor_user_id)?,
            retained_org_role(&rows, user_id)?,
            context.actor_user_id == user_id,
        )?;
        if paused == locked_member_paused(&rows, user_id) {
            return Ok(Vec::new());
        }
        // The same standing barrier serializes directory and people edits.
        // Read its committed state without taking a second, reversed row lock.
        if !paused && transaction.query_opt(
            "SELECT 1 FROM collab_directories WHERE org_id=$1 AND resources->'users'->($2::text)->>'active'='false'",
            &[&org_id, &user_id],
        ).await.map_err(|e| StoreError::Database(e.to_string()))?.is_some() {
            return Err(StoreError::Refused("directory_paused"));
        }
        transaction.execute(
            "UPDATE org_memberships SET paused_at=$3, updated_at=$4 WHERE org_id=$1 AND user_id=$2",
            &[&org_id, &user_id, &paused.then_some(context.now), &context.now],
        ).await.map_err(|e| StoreError::Database(e.to_string()))?;
        let affected = if paused {
            pg_withdraw_org_standing(&transaction, org_id, user_id, &context).await?
        } else {
            crate::standing::pg_record(&transaction, org_id, Some(user_id), None, crate::standing::StandingChangeKind::RoleChanged, context.now).await?;
            Vec::new()
        };
        insert_authorization_audit(&transaction, &pause_event(org_id, user_id, role, paused, context)).await?;
        transaction.commit().await.map_err(|e| StoreError::Database(e.to_string()))?;
        Ok(affected)
    }

    async fn transfer_org_ownership(
        &self, org_id: &str, to_user_id: &str, previous_owner_role: OrgRole,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError> {
        let actor = context.actor_user_id.clone();
        if actor == to_user_id || previous_owner_role == OrgRole::Owner {
            return Err(StoreError::Policy("invalid ownership transfer".into()));
        }
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let rows = pg_lock_org_memberships(&transaction, org_id, &[&actor, to_user_id]).await?;
        if locked_member_paused(&rows, to_user_id) {
            return Err(StoreError::Refused("member_paused"));
        }
        let role = |user: &str| rows.iter().find(|r| r.get::<_, String>("user_id") == user).map(|r| r.get::<_, String>("role"));
        if role(&actor).as_deref() != Some("owner") { return Err(StoreError::OwnershipConflict); }
        let old = role(to_user_id).ok_or(StoreError::NotFound)?;
        if old == "owner" { return Err(StoreError::OwnershipConflict); }
        transaction.execute(
            "UPDATE org_memberships SET role=CASE WHEN user_id=$2 THEN 'owner' ELSE $4 END, updated_at=$5 WHERE org_id=$1 AND user_id IN ($2,$3)",
            &[&org_id, &to_user_id, &actor, &previous_owner_role.as_str(), &context.now],
        ).await.map_err(|e| StoreError::Database(e.to_string()))?;
        for user in [to_user_id, actor.as_str()] {
            crate::standing::pg_record(&transaction, org_id, Some(user), None, crate::standing::StandingChangeKind::RoleChanged, context.now).await?;
        }
        let affected = if previous_owner_role == OrgRole::Member {
            crate::chat_store::pg_cleanup_standing(&transaction, org_id, None, &actor, false, &context).await?
        } else { Vec::new() };
        let event = membership_audit_event(org_id, None, to_user_id, "org.ownership.transferred", Some(old), Some("owner".into()), context);
        insert_authorization_audit(&transaction, &event).await?;
        transaction.commit().await.map_err(|e| StoreError::Database(e.to_string()))?;
        Ok(affected)
    }

    async fn offboard_org_member(
        &self,
        org_id: &str,
        user_id: &str,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let owner_rows = pg_lock_org_memberships(&transaction, org_id, &[&context.actor_user_id, user_id]).await?;
        let actor = locked_org_role(&owner_rows, &context.actor_user_id)?;
        let target = retained_org_role(&owner_rows, user_id)?;
        authorize_org_role_mutation(actor, target, None)?;
        let old = target.ok_or(StoreError::NotFound)?.as_str().to_owned();
        if context.source.get("expectedTargetOrgRole").and_then(serde_json::Value::as_str)
            .is_some_and(|expected| expected != old) {
            return Err(StoreError::OwnershipConflict);
        }
        if old == "owner" && owner_rows.iter().filter(|row| row.get::<_, String>("role") == "owner").count() <= 1 {
            return Err(StoreError::LastOwner);
        }
        transaction
            .execute(
                "DELETE FROM workspace_memberships WHERE org_id = $1 AND user_id = $2",
                &[&org_id, &user_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        transaction
            .execute(
                "DELETE FROM org_memberships WHERE org_id = $1 AND user_id = $2",
                &[&org_id, &user_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let affected = pg_withdraw_org_standing(&transaction, org_id, user_id, &context).await?;
        let event = membership_audit_event(
            org_id,
            None,
            user_id,
            "org.member.offboarded",
            Some(old),
            None,
            context,
        );
        insert_authorization_audit(&transaction, &event).await?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(affected)
    }

    async fn set_workspace_member(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
        role: WorkspaceRole,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let affected = pg_write_workspace_seat(&transaction, org_id, workspace_id, user_id, role, None, context).await?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(affected)
    }

    async fn remove_workspace_member(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        pg_authorize_workspace_mutation(&transaction, org_id, workspace_id, &context.actor_user_id, user_id, None, context.now).await?;
        let row = transaction
            .query_opt(
                "DELETE FROM workspace_memberships \
                 WHERE org_id = $1 AND workspace_id = $2 AND user_id = $3 RETURNING role",
                &[&org_id, &workspace_id, &user_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .ok_or(StoreError::NotFound)?;
        crate::standing::pg_record(&transaction, org_id, Some(user_id), Some(workspace_id), crate::standing::StandingChangeKind::WorkspaceRemoved, context.now).await?;
        // Recomputed, not forced: the seat is already deleted in this
        // transaction, and an org owner or admin keeps the standing their org
        // role gives them.
        let affected = crate::chat_store::pg_cleanup_standing(&transaction, org_id, Some(workspace_id), user_id, false, &context).await?;
        let event = membership_audit_event(
            org_id,
            Some(workspace_id.to_owned()),
            user_id,
            "workspace.member.removed",
            Some(row.get("role")),
            None,
            context,
        );
        insert_authorization_audit(&transaction, &event).await?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(affected)
    }

    async fn create_workspace(
        &self,
        org_id: &str,
        workspace_id: &str,
        name: &str,
        context: AuthorizationContext,
    ) -> Result<Workspace, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let actor = context.actor_user_id.as_str();
        let org_rows = pg_lock_org_memberships(&transaction, org_id, &[actor]).await?;
        authorize_workspace_lifecycle(locked_org_role(&org_rows, actor)?)?;
        let Some(row) = transaction
            .query_opt(
                &format!(
                    "INSERT INTO workspaces (id, org_id, name, created_at, updated_at, state) \
                     VALUES ($1, $2, $3, $4, $4, 'active') \
                     ON CONFLICT (org_id, id) DO NOTHING \
                     RETURNING {WORKSPACE_COLUMNS}"
                ),
                &[&workspace_id, &org_id, &name, &context.now],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
        else {
            return Err(StoreError::Refused("workspace_exists"));
        };
        let workspace = workspace_from_row(&row)?;
        insert_authorization_audit(
            &transaction,
            &workspace_audit_event(None, &workspace, "workspace.created", &context),
        )
        .await?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(workspace)
    }

    async fn change_workspace(
        &self,
        org_id: &str,
        workspace_id: &str,
        change: WorkspaceChange,
        context: AuthorizationContext,
    ) -> Result<Workspace, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let actor = context.actor_user_id.as_str();
        let org_rows = pg_lock_org_memberships(&transaction, org_id, &[actor]).await?;
        authorize_workspace_lifecycle(locked_org_role(&org_rows, actor)?)?;
        // FOR UPDATE waits for every write holding the row FOR SHARE
        // (`pg_workspace_writable`): an archive commits after them, never
        // between a write's check and its commit.
        let current = transaction
            .query_opt(
                &format!(
                    "SELECT {WORKSPACE_COLUMNS} FROM workspaces WHERE org_id = $1 AND id = $2 FOR UPDATE"
                ),
                &[&org_id, &workspace_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .ok_or(StoreError::NotFound)?;
        let current = workspace_from_row(&current)?;
        let (next, actions) = apply_workspace_change(&current, &change, context.now)?;
        if actions.is_empty() {
            return Ok(current);
        }
        transaction
            .execute(
                "UPDATE workspaces SET name = $3, state = $4, archived_at = $5, retired_at = $6, \
                   purge_after = $7, updated_at = $8 \
                 WHERE org_id = $1 AND id = $2",
                &[
                    &org_id,
                    &workspace_id,
                    &next.name,
                    &next.state.as_str(),
                    &next.archived_at,
                    &next.retired_at,
                    &next.purge_after,
                    &next.updated_at,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        for action in actions {
            insert_authorization_audit(
                &transaction,
                &workspace_audit_event(Some(&current), &next, action, &context),
            )
            .await?;
        }
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(next)
    }

    async fn workspace_state(&self, org_id: &str, workspace_id: &str) -> Result<Option<WorkspaceState>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let row = transaction
            .query_opt(
                "SELECT state FROM workspaces WHERE org_id = $1 AND id = $2",
                &[&org_id, &workspace_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        row.map(|row| WorkspaceState::parse(row.get::<_, &str>("state"))).transpose()
    }

    async fn purgeable_workspaces(
        &self,
        now: i64,
        after: Option<&PurgeableWorkspace>,
        limit: usize,
    ) -> Result<Vec<PurgeableWorkspace>, StoreError> {
        let mut client = self.client().await?;
        // The read-only finder policy of migration 0028: retired workspaces
        // across orgs. Each purge is a tenant-scoped transaction.
        let transaction = self
            .settings_scoped(&mut client, &[("app.workspace_purge_sweep", "find")])
            .await?;
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let rows = transaction
            .query(
                "SELECT purge_after, org_id, id FROM workspaces \
                 WHERE state = 'retired' AND purge_after <= $1 \
                   AND ($3::bigint IS NULL OR (purge_after, org_id, id) > ($3, $4::text, $5::text)) \
                 ORDER BY purge_after, org_id, id LIMIT $2",
                &[
                    &now,
                    &limit,
                    &after.map(|after| after.purge_after),
                    &after.map(|after| after.org_id.as_str()),
                    &after.map(|after| after.workspace_id.as_str()),
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(rows
            .iter()
            .map(|row| PurgeableWorkspace {
                purge_after: row.get("purge_after"),
                org_id: row.get("org_id"),
                workspace_id: row.get("id"),
            })
            .collect())
    }

    async fn purge_workspace(&self, org_id: &str, workspace_id: &str, now: i64) -> Result<Option<Vec<String>>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        // The membership lock order first: the cascade deletes seats.
        pg_lock_org_memberships(&transaction, org_id, &[]).await?;
        let Some(row) = transaction
            .query_opt(
                &format!(
                    "SELECT {WORKSPACE_COLUMNS} FROM workspaces WHERE org_id = $1 AND id = $2 FOR UPDATE"
                ),
                &[&org_id, &workspace_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
        else {
            return Ok(None);
        };
        let workspace = workspace_from_row(&row)?;
        // Still retired and due under the lock: a restore that won keeps it.
        if workspace.state != WorkspaceState::Retired || workspace.purge_after.is_none_or(|at| at > now) {
            return Ok(None);
        }
        let seats: Vec<String> = transaction
            .query(
                "SELECT user_id FROM workspace_memberships \
                 WHERE org_id = $1 AND workspace_id = $2 ORDER BY user_id FOR UPDATE",
                &[&org_id, &workspace_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .iter()
            .map(|row| row.get("user_id"))
            .collect();
        // Canvases and notifications name the workspace without a foreign
        // key; everything else (seats, invitations, issues, plans, runs,
        // shared conversations, team files, objects) goes with the row, and
        // migration 0021's triggers queue the bytes for reclaim.
        for statement in [
            "DELETE FROM canvas_documents WHERE org_id = $1 AND workspace_id = $2",
            "DELETE FROM collab_notifications WHERE org_id = $1 AND workspace_id = $2",
            "DELETE FROM workspaces WHERE org_id = $1 AND id = $2",
        ] {
            transaction
                .execute(statement, &[&org_id, &workspace_id])
                .await
                .map_err(|error| StoreError::Database(error.to_string()))?;
        }
        for user in &seats {
            crate::standing::pg_record(&transaction, org_id, Some(user), Some(workspace_id), crate::standing::StandingChangeKind::WorkspaceRemoved, now).await?;
        }
        insert_authorization_audit(
            &transaction,
            &workspace_audit_event(Some(&workspace), &workspace, "workspace.purged", &workspace_purge_context(now, workspace_id)),
        )
        .await?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(Some(seats))
    }

    async fn set_workspace_seat_expiry(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
        expires_at: Option<i64>,
        context: AuthorizationContext,
    ) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        // The same rule and lock order as any change to this seat; `None`
        // judges it as the seat's own role, which is the rule a renewal needs.
        let seat = pg_authorize_workspace_mutation(&transaction, org_id, workspace_id, &context.actor_user_id, user_id, None, context.now)
            .await?
            .map(|seat| seat.role)
            .ok_or(StoreError::NotFound)?;
        pg_workspace_writable(&transaction, org_id, workspace_id).await?;
        let previous: Option<i64> = transaction
            .query_one(
                "SELECT expires_at FROM workspace_memberships WHERE org_id=$1 AND workspace_id=$2 AND user_id=$3",
                &[&org_id, &workspace_id, &user_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .get("expires_at");
        // The seat's row is locked above, so nobody moves its end after this.
        check_expected_expiry(&context, previous)?;
        transaction
            .execute(
                "UPDATE workspace_memberships SET expires_at=$4, updated_at=$5 \
                 WHERE org_id=$1 AND workspace_id=$2 AND user_id=$3",
                &[&org_id, &workspace_id, &user_id, &expires_at, &context.now],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let event = seat_expiry_audit_event(
            org_id, workspace_id, user_id, "workspace.member.expiry", seat, previous, expires_at, context,
        );
        insert_authorization_audit(&transaction, &event).await?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(())
    }

    async fn lapsed_seats(&self, now: i64, after: Option<&LapsedSeat>, limit: usize) -> Result<Vec<LapsedSeat>, StoreError> {
        let mut client = self.client().await?;
        // The read-only finder policy of migration 0027: keys of seats with
        // an end, across orgs. Each removal is a tenant-scoped transaction.
        let transaction = self.settings_scoped(&mut client, &[("app.seat_expiry_sweep", "find")]).await?;
        let limit = i64::try_from(limit).unwrap_or(i64::MAX);
        let rows = transaction
            .query(
                "SELECT expires_at, org_id, workspace_id, user_id FROM workspace_memberships \
                 WHERE expires_at IS NOT NULL AND expires_at <= $1 \
                   AND ($3::bigint IS NULL \
                     OR (expires_at, org_id, workspace_id, user_id) > ($3, $4::text, $5::text, $6::text)) \
                 ORDER BY expires_at, org_id, workspace_id, user_id LIMIT $2",
                &[
                    &now,
                    &limit,
                    &after.map(|after| after.expires_at),
                    &after.map(|after| after.org_id.as_str()),
                    &after.map(|after| after.workspace_id.as_str()),
                    &after.map(|after| after.user_id.as_str()),
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(rows
            .iter()
            .map(|row| LapsedSeat {
                expires_at: row.get("expires_at"),
                org_id: row.get("org_id"),
                workspace_id: row.get("workspace_id"),
                user_id: row.get("user_id"),
            })
            .collect())
    }

    async fn expire_workspace_seat(&self, seat: &LapsedSeat, now: i64) -> Result<Option<Vec<String>>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, &seat.org_id).await?;
        // The membership lock order: barrier and the holder's org row first.
        pg_lock_org_memberships(&transaction, &seat.org_id, &[seat.user_id.as_str()]).await?;
        // Still lapsed under the lock: a renewal that won the race keeps it.
        let Some(row) = transaction
            .query_opt(
                "DELETE FROM workspace_memberships \
                 WHERE org_id=$1 AND workspace_id=$2 AND user_id=$3 \
                   AND expires_at IS NOT NULL AND expires_at <= $4 \
                 RETURNING role, expires_at",
                &[&seat.org_id, &seat.workspace_id, &seat.user_id, &now],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
        else {
            return Ok(None);
        };
        let role = WorkspaceRole::parse(&row.get::<_, String>("role"))
            .map_err(|error| StoreError::Corrupt(error.to_string()))?;
        let context = seat_expiry_context(now, seat);
        crate::standing::pg_record(&transaction, &seat.org_id, Some(&seat.user_id), Some(&seat.workspace_id), crate::standing::StandingChangeKind::WorkspaceRemoved, now).await?;
        let affected = crate::chat_store::pg_cleanup_standing(&transaction, &seat.org_id, Some(&seat.workspace_id), &seat.user_id, false, &context).await?;
        let event = seat_expiry_audit_event(
            &seat.org_id, &seat.workspace_id, &seat.user_id, "workspace.member.expired", role, row.get("expires_at"), None, context,
        );
        insert_authorization_audit(&transaction, &event).await?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(Some(affected))
    }

    async fn leave_workspace(
        &self,
        org_id: &str,
        workspace_id: &str,
        user_id: &str,
        successor_user_id: Option<&str>,
        context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError> {
        if successor_user_id == Some(user_id) {
            return Err(StoreError::Refused("successor_ineligible"));
        }
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        // The membership lock order (barrier, sorted org rows, sorted seats),
        // with every maintainer seat taken too: two maintainers leaving at
        // once serialise here, so neither sees the other as the one who stays.
        let participants: Vec<&str> = std::iter::once(user_id).chain(successor_user_id).collect();
        let org_rows = pg_lock_org_memberships(&transaction, org_id, &participants).await?;
        if locked_member_paused(&org_rows, user_id) {
            return Err(StoreError::NotFound);
        }
        let seats = transaction.query(
            "SELECT user_id, role, expires_at FROM workspace_memberships \
             WHERE org_id=$1 AND workspace_id=$2 AND (role='maintainer' OR user_id=ANY($3)) \
             ORDER BY user_id FOR UPDATE",
            &[&org_id, &workspace_id, &participants],
        ).await.map_err(|error| StoreError::Database(error.to_string()))?;
        let active_row = |row: &&tokio_postgres::Row| {
            row.get::<_, Option<i64>>("expires_at")
                .is_none_or(|at| at > context.now)
        };
        let active_role_of = |user: &str| {
            seats
                .iter()
                .find(|row| row.get::<_, String>("user_id") == user && active_row(row))
                .map(|row| WorkspaceRole::parse(&row.get::<_, String>("role")).map_err(|e| StoreError::Corrupt(e.to_string())))
                .transpose()
        };
        let seat = active_role_of(user_id)?.ok_or(StoreError::NotFound)?;
        let other_maintainers: Vec<String> = seats.iter()
            .filter(active_row)
            .map(|row| (row.get::<_, String>("user_id"), row.get::<_, String>("role")))
            .filter(|(holder, role)| holder != user_id && role == WorkspaceRole::Maintainer.as_str())
            .map(|(holder, _)| holder)
            .collect();
        let other_managing_maintainers: i64 = if other_maintainers.is_empty() { 0 } else {
            transaction.query_one(
                "SELECT count(*) FROM org_memberships WHERE org_id=$1 AND user_id=ANY($2) AND paused_at IS NULL",
                &[&org_id, &other_maintainers],
            ).await.map_err(|error| StoreError::Database(error.to_string()))?.get(0)
        };
        let successor = match successor_user_id {
            Some(successor) => Some((successor, locked_org_role(&org_rows, successor)?, active_role_of(successor)?)),
            None => None,
        };
        plan_workspace_leave(locked_org_role(&org_rows, user_id)?, seat, other_managing_maintainers as usize, successor.map(|(_, org, ws)| (org, ws)))?;
        transaction.execute(
            "DELETE FROM workspace_memberships WHERE org_id=$1 AND workspace_id=$2 AND user_id=$3",
            &[&org_id, &workspace_id, &user_id],
        ).await.map_err(|error| StoreError::Database(error.to_string()))?;
        crate::standing::pg_record(&transaction, org_id, Some(user_id), Some(workspace_id), crate::standing::StandingChangeKind::WorkspaceRemoved, context.now).await?;
        if let Some((successor, _, old)) = successor {
            if old != Some(WorkspaceRole::Maintainer) {
                transaction.execute(
                    "UPDATE workspace_memberships SET role='maintainer', expires_at=NULL, updated_at=$4 \
                     WHERE org_id=$1 AND workspace_id=$2 AND user_id=$3",
                    &[&org_id, &workspace_id, &successor, &context.now],
                ).await.map_err(|error| StoreError::Database(error.to_string()))?;
                insert_authorization_audit(&transaction, &handover_audit_event(org_id, workspace_id, successor, old, &context)).await?;
            } else {
                transaction.execute(
                    "UPDATE workspace_memberships SET expires_at=NULL, updated_at=$4 \
                     WHERE org_id=$1 AND workspace_id=$2 AND user_id=$3 AND expires_at IS NOT NULL",
                    &[&org_id, &workspace_id, &successor, &context.now],
                ).await.map_err(|error| StoreError::Database(error.to_string()))?;
            }
        }
        let affected = crate::chat_store::pg_cleanup_standing(&transaction, org_id, Some(workspace_id), user_id, false, &context).await?;
        let event = membership_audit_event(
            org_id,
            Some(workspace_id.to_owned()),
            user_id,
            "workspace.member.left",
            Some(seat.as_str().to_owned()),
            None,
            context,
        );
        insert_authorization_audit(&transaction, &event).await?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(affected)
    }

    async fn append_authorization_audit(
        &self,
        event: AuthorizationAuditEvent,
    ) -> Result<(), StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, &event.org_id).await?;
        insert_authorization_audit(&transaction, &event).await?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(())
    }

    async fn list_authorization_audit(
        &self,
        org_id: &str,
        limit: usize,
    ) -> Result<Vec<AuthorizationAuditEvent>, StoreError> {
        self.query_authorization_audit(org_id, &AuditQuery { limit, ..AuditQuery::default() })
            .await
    }

    async fn query_authorization_audit(
        &self,
        org_id: &str,
        query: &AuditQuery,
    ) -> Result<Vec<AuthorizationAuditEvent>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let limit = i64::try_from(query.limit.clamp(1, AuditQuery::MAX_LIMIT)).unwrap_or(1);
        let prefix_like = query.action_prefix.as_deref().map(|prefix| {
            let escaped = prefix
                .replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_");
            format!("{escaped}%")
        });
        let actions: Option<Vec<String>> = (!query.actions.is_empty()).then(|| query.actions.clone());
        let (before_at, before_id) = match &query.before {
            Some((at, id)) => (Some(*at), Some(id.as_str())),
            None => (None, None),
        };
        let rows = transaction
            .query(
                "SELECT id, org_id, workspace_id, actor_user_id, target_user_id, invitation_id, \
                        action, old_role, new_role, reason, request_id, grant_id, source, created_at \
                 FROM authorization_audit_events \
                 WHERE org_id = $1 \
                   AND ($2::text IS NULL OR workspace_id = $2) \
                   AND ($3::text IS NULL OR action LIKE $3 ESCAPE '\\') \
                   AND ($4::text[] IS NULL OR action = ANY($4)) \
                   AND ($5::text IS NULL OR actor_user_id = $5) \
                   AND ($6::text IS NULL OR target_user_id = $6) \
                   AND ($7::text IS NULL OR actor_user_id = $7 OR target_user_id = $7) \
                   AND ($8::text IS NULL OR resource_id = $8) \
                   AND ($9::bigint IS NULL OR created_at >= $9) \
                   AND ($10::bigint IS NULL OR created_at < $10) \
                   AND ($11::bigint IS NULL OR (created_at, id) < ($11, $12::text)) \
                 ORDER BY created_at DESC, id DESC LIMIT $13",
                &[
                    &org_id,
                    &query.workspace_id,
                    &prefix_like,
                    &actions,
                    &query.actor_user_id,
                    &query.target_user_id,
                    &query.person_user_id,
                    &query.resource_id,
                    &query.since,
                    &query.until,
                    &before_at,
                    &before_id,
                    &limit,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        rows.iter().map(authorization_audit_from_row).collect()
    }

    async fn list_issues(&self, org_id: &str, query: IssueQuery) -> Result<Vec<Issue>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        // RLS already scopes to the tenant; `org_id = $1` is repeated in the
        // WHERE clause so a misconfigured database (policies dropped, table
        // owner exempt) degrades to correct-but-slow rather than to a leak.
        let rows = transaction
            .query(
                &format!(
                    "SELECT {ISSUE_COLUMNS} FROM issues \
                     WHERE org_id = $1 \
                       AND ($2::text IS NULL OR workspace_id = $2) \
                       AND ($3::text IS NULL OR issue_project_id = $3) \
                       AND ($4::text IS NULL OR assignee_id = $4) \
                       AND ($5::text[] IS NULL OR workspace_id = ANY($5)) \
                       AND ($6::float8 IS NULL OR board_order > $6 OR (board_order = $6 AND (updated_at < $7 OR (updated_at = $7 AND id COLLATE \"C\" > $8::text)))) \
                       AND ($10::bigint IS NULL OR updated_at >= $10) \
                     ORDER BY board_order ASC, updated_at DESC, id COLLATE \"C\" ASC LIMIT $9"
                ),
                &[
                    &org_id,
                    &query.workspace_id,
                    &query.issue_project_id,
                    &query.assignee_id,
                    &query.workspace_scope,
                    &query.after.as_ref().map(|key| key.0),
                    &query.after.as_ref().map(|key| key.1),
                    &query.after.as_ref().map(|key| key.2.as_str()),
                    &query.limit,
                    &query.updated_since,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        rows.iter().map(issue_from_row).collect()
    }

    async fn get_issue(&self, org_id: &str, id: &str) -> Result<Option<Issue>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let row = transaction
            .query_opt(
                &format!("SELECT {ISSUE_COLUMNS} FROM issues WHERE org_id = $1 AND id = $2"),
                &[&org_id, &id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        row.as_ref().map(issue_from_row).transpose()
    }

    async fn create_issue(&self, input: NewIssue) -> Result<Issue, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, &input.org_id).await?;
        pg_workspace_writable(&transaction, &input.org_id, &input.workspace_id).await?;
        let assignee_kind = input.assignee.as_ref().map(|actor| actor.kind.as_str());
        let assignee_id = input.assignee.as_ref().map(|actor| actor.id.as_str());
        let row = transaction
            .query_one(
                &format!(
                    "INSERT INTO issues ({ISSUE_COLUMNS}) \
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 1, $16, $16) \
                     ON CONFLICT (org_id, created_operation_id) DO UPDATE \
                       SET created_operation_id = EXCLUDED.created_operation_id \
                     RETURNING {ISSUE_COLUMNS}"
                ),
                &[
                    &input.id,
                    &input.org_id,
                    &input.workspace_id,
                    &input.issue_project_id,
                    &input.title,
                    &input.body,
                    &input.status.as_str(),
                    &input.priority.as_str(),
                    &input.board_order,
                    &assignee_kind,
                    &assignee_id,
                    &input.created_by.kind.as_str(),
                    &input.created_by.id,
                    &input.now,
                    &input.now,
                    &input.operation_id,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let issue = issue_from_row(&row)?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(issue)
    }

    async fn patch_issue(
        &self,
        org_id: &str,
        id: &str,
        patch: IssuePatch,
        guard: MutationGuard,
        now: i64,
    ) -> Result<Issue, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let existing = transaction
            .query_opt(
                &format!(
                    "SELECT {ISSUE_COLUMNS} FROM issues WHERE org_id = $1 AND id = $2 FOR UPDATE"
                ),
                &[&org_id, &id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .ok_or(StoreError::NotFound)?;
        let existing = issue_from_row(&existing)?;
        if existing.last_operation_id == guard.operation_id {
            return Ok(existing);
        }
        pg_workspace_writable(&transaction, org_id, &existing.workspace_id).await?;
        let touched = patch.touched_fields();
        let mut stamps = read_field_revisions(&transaction, "issues", org_id, id).await?;
        let current = serde_json::to_value(&existing)
            .map_err(|error| StoreError::Corrupt(error.to_string()))?;
        merge_gate(
            existing.revision,
            &guard,
            &stamps,
            &touched,
            ISSUE_LAST_WRITER_WINS,
            ConflictSides {
                current: current.clone(),
                report_view: &current,
                ours: patch.values(),
            },
        )?;
        crate::field_merge::stamp(
            &mut stamps,
            &touched,
            existing.revision + 1,
            guard.author.as_deref(),
        );
        let stamps = serde_json::to_value(&stamps)
            .map_err(|error| StoreError::Corrupt(error.to_string()))?;
        // COALESCE keeps this one statement instead of read-modify-write, which
        // would need the read and the write in the same transaction anyway and
        // would still lose a concurrent edit between them.
        let assignee_kind = patch
            .assignee
            .as_ref()
            .and_then(|actor| actor.as_ref().map(|actor| actor.kind.as_str()));
        let assignee_id = patch
            .assignee
            .as_ref()
            .and_then(|actor| actor.as_ref().map(|actor| actor.id.as_str()));
        let clears_assignee = matches!(patch.assignee, Some(None));
        let row = transaction
            .query_opt(
                &format!(
                    "UPDATE issues SET \
                       title           = COALESCE($3, title), \
                       body            = CASE WHEN $4::bool THEN $5 ELSE body END, \
                       status          = COALESCE($6, status), \
                       priority        = COALESCE($7, priority), \
                       board_order     = COALESCE($8, board_order), \
                       assignee_kind   = CASE WHEN $9::bool THEN NULL \
                                              ELSE COALESCE($10, assignee_kind) END, \
                       assignee_id     = CASE WHEN $9::bool THEN NULL \
                                              ELSE COALESCE($11, assignee_id) END, \
                       updated_at      = $12, \
                       revision        = revision + 1, \
                       last_operation_id = $13, \
                       field_revisions = $14 \
                     WHERE org_id = $1 AND id = $2 \
                     RETURNING {ISSUE_COLUMNS}"
                ),
                &[
                    &org_id,
                    &id,
                    &patch.title,
                    &patch.body.is_some(),
                    &patch.body.clone().flatten(),
                    &patch.status.map(IssueStatus::as_str),
                    &patch.priority.map(IssuePriority::as_str),
                    &patch.board_order,
                    &clears_assignee,
                    &assignee_kind,
                    &assignee_id,
                    &now,
                    &guard.operation_id,
                    &stamps,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .ok_or(StoreError::NotFound)?;
        let issue = issue_from_row(&row)?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(issue)
    }

    async fn append_event(
        &self,
        org_id: &str,
        event: IssueEvent,
    ) -> Result<IssueEvent, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let issue_workspace = transaction
            .query_opt(
                "SELECT workspace_id FROM issues WHERE org_id = $1 AND id = $2",
                &[&org_id, &event.issue_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        if let Some(row) = issue_workspace {
            pg_workspace_writable(&transaction, org_id, row.get::<_, &str>("workspace_id")).await?;
        }
        let row = transaction
            .query_one(
                "INSERT INTO issue_events \
                   (id, org_id, issue_id, kind, ts, actor_kind, actor_id, payload, operation_id) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) \
                 ON CONFLICT (org_id, operation_id) DO UPDATE \
                   SET operation_id = EXCLUDED.operation_id \
                 RETURNING id, issue_id, kind, ts, actor_kind, actor_id, payload, operation_id",
                &[
                    &event.id,
                    &org_id,
                    &event.issue_id,
                    &event.kind,
                    &event.ts,
                    &event.actor.kind.as_str(),
                    &event.actor.id,
                    &event.payload,
                    &event.operation_id,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let result = IssueEvent {
            id: row.get("id"),
            issue_id: row.get("issue_id"),
            kind: row.get("kind"),
            ts: row.get("ts"),
            actor: CollabActor::from_columns(
                &row.get::<_, String>("actor_kind"),
                &row.get::<_, String>("actor_id"),
                None,
            )?,
            payload: row.get("payload"),
            operation_id: row.get("operation_id"),
        };
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(result)
    }

    async fn list_events(
        &self,
        org_id: &str,
        issue_id: &str,
    ) -> Result<Vec<IssueEvent>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let rows = transaction
            .query(
                "SELECT id, issue_id, kind, ts, actor_kind, actor_id, payload, operation_id \
                 FROM issue_events WHERE org_id = $1 AND issue_id = $2 ORDER BY ts ASC",
                &[&org_id, &issue_id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        rows.iter()
            .map(|row| {
                Ok(IssueEvent {
                    id: row.get("id"),
                    issue_id: row.get("issue_id"),
                    kind: row.get("kind"),
                    ts: row.get("ts"),
                    actor: CollabActor::from_columns(
                        &row.get::<_, String>("actor_kind"),
                        &row.get::<_, String>("actor_id"),
                        None,
                    )?,
                    payload: row.get("payload"),
                    operation_id: row.get("operation_id"),
                })
            })
            .collect()
    }

    async fn list_plans(&self, org_id: &str, query: PlanQuery) -> Result<Vec<Plan>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let rows = transaction
            .query(
                &format!(
                    "SELECT {PLAN_COLUMNS} FROM plans \
                     WHERE org_id = $1 \
                       AND ($2::text IS NULL OR workspace_id = $2) \
                       AND ($3::text IS NULL OR status = $3) \
                       AND ($4::text[] IS NULL OR workspace_id = ANY($4)) \
                       AND ($5::bigint IS NULL OR updated_at < $5 OR (updated_at = $5 AND id COLLATE \"C\" > $6::text)) \
                       AND ($8::bigint IS NULL OR updated_at >= $8) \
                     ORDER BY updated_at DESC, id COLLATE \"C\" ASC LIMIT $7"
                ),
                &[
                    &org_id,
                    &query.workspace_id,
                    &query.status.map(PlanStatus::as_str),
                    &query.workspace_scope,
                    &query.after.as_ref().map(|key| key.1),
                    &query.after.as_ref().map(|key| key.2.as_str()),
                    &query.limit,
                    &query.updated_since,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        rows.iter().map(|row| plan_from_row(row, None)).collect()
    }

    async fn get_plan(&self, org_id: &str, id: &str) -> Result<Option<Plan>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let Some(row) = transaction
            .query_opt(
                &format!("SELECT {PLAN_COLUMNS} FROM plans WHERE org_id = $1 AND id = $2"),
                &[&org_id, &id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
        else {
            return Ok(None);
        };
        let steps = read_plan_steps(&transaction, org_id, id).await?;
        Ok(Some(plan_from_row(&row, Some(steps))?))
    }

    async fn create_plan(&self, input: NewPlan) -> Result<Plan, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, &input.org_id).await?;
        pg_workspace_writable(&transaction, &input.org_id, &input.workspace_id).await?;
        let steps: Vec<PlanStep> = input
            .steps
            .iter()
            .map(|step| PlanStep {
                id: step.id.clone(),
                plan_id: input.id.clone(),
                order: step.order,
                title: step.title.clone(),
                description: step.description.clone(),
                kind: step.kind,
                status: step.status,
                result: None,
                error: None,
                started_at: None,
                completed_at: None,
            })
            .collect();
        let (total, completed) = plan_counts(&steps);
        let ended_at = ended_at_for(is_terminal_plan(input.status), None, input.now);
        let row = transaction
            .query_one(
                &format!(
                    "INSERT INTO plans ({PLAN_COLUMNS}) \
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 1, $14, $14) \
                     ON CONFLICT (org_id, created_operation_id) DO UPDATE \
                       SET created_operation_id = EXCLUDED.created_operation_id \
                     RETURNING {PLAN_COLUMNS}"
                ),
                &[
                    &input.id,
                    &input.org_id,
                    &input.workspace_id,
                    &input.title,
                    &input.description,
                    &input.status.as_str(),
                    &total,
                    &completed,
                    &input.created_by.kind.as_str(),
                    &input.created_by.id,
                    &input.now,
                    &input.now,
                    &ended_at,
                    &input.operation_id,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let replay = row.get::<_, String>("id") != input.id;
        if replay {
            let replay_id: String = row.get("id");
            let replay_steps = read_plan_steps(&transaction, &input.org_id, &replay_id).await?;
            let plan = plan_from_row(&row, Some(replay_steps))?;
            transaction
                .commit()
                .await
                .map_err(|error| StoreError::Database(error.to_string()))?;
            return Ok(plan);
        }
        for step in &steps {
            insert_plan_step(&transaction, &input.org_id, step).await?;
        }
        let plan = plan_from_row(&row, Some(steps))?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(plan)
    }

    /// Read-modify-write, unlike `patch_issue`'s single COALESCE statement.
    ///
    /// The progress rules live in Rust ([`apply_step_progress`]) precisely so
    /// the test double and production cannot disagree about them, and that
    /// means the current step must be read before it can be updated. Both
    /// halves run inside the tenant-scoped transaction, so a concurrent writer
    /// is serialised rather than lost.
    async fn patch_plan(
        &self,
        org_id: &str,
        id: &str,
        patch: PlanPatch,
        guard: MutationGuard,
        now: i64,
    ) -> Result<Plan, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let existing = transaction
            .query_opt(
                &format!(
                    "SELECT {PLAN_COLUMNS} FROM plans WHERE org_id = $1 AND id = $2 FOR UPDATE"
                ),
                &[&org_id, &id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .ok_or(StoreError::NotFound)?;
        let mut steps = read_plan_steps(&transaction, org_id, id).await?;
        let mut plan = plan_from_row(&existing, None)?;
        if plan.last_operation_id == guard.operation_id {
            plan.steps = Some(steps);
            return Ok(plan);
        }
        pg_workspace_writable(&transaction, org_id, &plan.workspace_id).await?;
        let touched = patch.touched_fields();
        let mut stamps = read_field_revisions(&transaction, "plans", org_id, id).await?;
        {
            let mut current = plan.clone();
            current.steps = Some(steps.clone());
            merge_gate(
                plan.revision,
                &guard,
                &stamps,
                &touched,
                &[],
                ConflictSides {
                    current: serde_json::to_value(&current)
                        .map_err(|error| StoreError::Corrupt(error.to_string()))?,
                    report_view: &plan_report_view(&current),
                    ours: patch.values(),
                },
            )?;
        }
        crate::field_merge::stamp(
            &mut stamps,
            &touched,
            plan.revision + 1,
            guard.author.as_deref(),
        );
        let stamps = serde_json::to_value(&stamps)
            .map_err(|error| StoreError::Corrupt(error.to_string()))?;

        if let Some(title) = patch.title {
            plan.title = title;
        }
        if let Some(description) = patch.description {
            plan.description = description;
        }
        if let Some(status) = patch.status {
            plan.status = status;
        }
        for report in &patch.steps {
            let Some(step) = steps.iter_mut().find(|step| step.id == report.id) else {
                return Err(StoreError::NotFound);
            };
            apply_step_progress(step, report, now);
            transaction
                .execute(
                    "UPDATE plan_steps SET status = $3, result = $4, error = $5, \
                       started_at = $6, completed_at = $7 \
                     WHERE org_id = $1 AND id = $2",
                    &[
                        &org_id,
                        &step.id,
                        &step.status.as_str(),
                        &step.result,
                        &step.error,
                        &step.started_at,
                        &step.completed_at,
                    ],
                )
                .await
                .map_err(|error| StoreError::Database(error.to_string()))?;
        }

        let (total, completed) = plan_counts(&steps);
        plan.total_steps = total;
        plan.completed_steps = completed;
        plan.ended_at = ended_at_for(is_terminal_plan(plan.status), plan.ended_at, now);
        plan.updated_at = now;
        plan.revision += 1;
        plan.last_operation_id = guard.operation_id;

        transaction
            .execute(
                "UPDATE plans SET title = $3, description = $4, status = $5, \
                   total_steps = $6, completed_steps = $7, updated_at = $8, ended_at = $9, \
                   revision = $10, last_operation_id = $11, field_revisions = $12 \
                 WHERE org_id = $1 AND id = $2",
                &[
                    &org_id,
                    &id,
                    &plan.title,
                    &plan.description,
                    &plan.status.as_str(),
                    &plan.total_steps,
                    &plan.completed_steps,
                    &plan.updated_at,
                    &plan.ended_at,
                    &plan.revision,
                    &plan.last_operation_id,
                    &stamps,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        plan.steps = Some(steps);
        Ok(plan)
    }

    async fn list_runs(&self, org_id: &str, query: RunQuery) -> Result<Vec<Run>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let rows = transaction
            .query(
                &format!(
                    "SELECT {RUN_COLUMNS} FROM runs \
                     WHERE org_id = $1 \
                       AND ($2::text IS NULL OR workspace_id = $2) \
                       AND ($3::text IS NULL OR issue_id = $3) \
                       AND ($4::text IS NULL OR plan_id = $4) \
                       AND ($5::text[] IS NULL OR workspace_id = ANY($5)) \
                       AND (NOT $6::bool OR status IN ('queued', 'running')) \
                       AND ($7::bigint IS NULL OR started_at < $7 OR (started_at = $7 AND id COLLATE \"C\" > $8::text)) \
                       AND ($10::bigint IS NULL OR updated_at >= $10) \
                     ORDER BY started_at DESC, id COLLATE \"C\" ASC LIMIT $9"
                ),
                &[
                    &org_id,
                    &query.workspace_id,
                    &query.issue_id,
                    &query.plan_id,
                    &query.workspace_scope,
                    &query.active_only,
                    &query.after.as_ref().map(|key| key.1),
                    &query.after.as_ref().map(|key| key.2.as_str()),
                    &query.limit,
                    &query.updated_since,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;

        let ids: Vec<String> = rows.iter().map(|row| row.get("id")).collect();
        let mut artifacts: HashMap<String, Vec<RunArtifact>> = HashMap::new();
        if !ids.is_empty() {
            for row in transaction
                .query(
                    "SELECT run_id, label, href FROM run_artifacts \
                 WHERE org_id = $1 AND run_id = ANY($2) ORDER BY run_id, id",
                    &[&org_id, &ids],
                )
                .await
                .map_err(|error| StoreError::Database(error.to_string()))?
            {
                artifacts
                    .entry(row.get("run_id"))
                    .or_default()
                    .push(RunArtifact {
                        label: row.get("label"),
                        href: row.get("href"),
                    });
            }
        }
        let mut runs = Vec::with_capacity(rows.len());
        for (row, id) in rows.iter().zip(ids) {
            runs.push(run_from_row(
                row,
                artifacts.remove(&id).unwrap_or_default(),
            )?);
        }
        Ok(runs)
    }

    async fn get_run(&self, org_id: &str, id: &str) -> Result<Option<Run>, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        let Some(row) = transaction
            .query_opt(
                &format!("SELECT {RUN_COLUMNS} FROM runs WHERE org_id = $1 AND id = $2"),
                &[&org_id, &id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
        else {
            return Ok(None);
        };
        let artifacts = read_run_artifacts(&transaction, org_id, id).await?;
        Ok(Some(run_from_row(&row, artifacts)?))
    }

    async fn create_run(&self, input: NewRun) -> Result<Run, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, &input.org_id).await?;
        pg_workspace_writable(&transaction, &input.org_id, &input.workspace_id).await?;
        let ended_at = ended_at_for(!input.status.is_active(), None, input.now);
        let row = transaction
            .query_one(
                &format!(
                    "INSERT INTO runs ({RUN_COLUMNS}) \
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 1, $16, $16) \
                     ON CONFLICT (org_id, created_operation_id) DO UPDATE \
                       SET created_operation_id = EXCLUDED.created_operation_id \
                     RETURNING {RUN_COLUMNS}"
                ),
                &[
                    &input.id,
                    &input.org_id,
                    &input.workspace_id,
                    &input.issue_id,
                    &input.plan_id,
                    &input.title,
                    &input.kind.as_str(),
                    &input.status.as_str(),
                    &input.started_by.kind.as_str(),
                    &input.started_by.id,
                    &input.now,
                    &input.now,
                    &ended_at,
                    &None::<String>,
                    &None::<String>,
                    &input.operation_id,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        let replay = row.get::<_, String>("id") != input.id;
        if replay {
            let replay_id: String = row.get("id");
            let artifacts = read_run_artifacts(&transaction, &input.org_id, &replay_id).await?;
            let run = run_from_row(&row, artifacts)?;
            transaction
                .commit()
                .await
                .map_err(|error| StoreError::Database(error.to_string()))?;
            return Ok(run);
        }
        replace_run_artifacts(&transaction, &input.org_id, &input.id, &input.artifacts).await?;
        let run = run_from_row(&row, input.artifacts)?;
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(run)
    }

    async fn patch_run(
        &self,
        org_id: &str,
        id: &str,
        patch: RunPatch,
        guard: MutationGuard,
        now: i64,
    ) -> Result<Run, StoreError> {
        let mut client = self.client().await?;
        let transaction = self.scoped(&mut client, org_id).await?;
        // `ended_at` is derived from the status the row ends up with, so the
        // current status has to be read first — same reason as `patch_plan`.
        let existing = transaction
            .query_opt(
                &format!("SELECT {RUN_COLUMNS} FROM runs WHERE org_id = $1 AND id = $2 FOR UPDATE"),
                &[&org_id, &id],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?
            .ok_or(StoreError::NotFound)?;
        let mut run = run_from_row(&existing, Vec::new())?;
        if run.last_operation_id == guard.operation_id {
            run.artifacts = read_run_artifacts(&transaction, org_id, id).await?;
            return Ok(run);
        }
        pg_workspace_writable(&transaction, org_id, &run.workspace_id).await?;
        if run.revision != guard.base_revision {
            run.artifacts = read_run_artifacts(&transaction, org_id, id).await?;
            return Err(StoreError::Conflict(
                serde_json::to_value(run)
                    .map_err(|error| StoreError::Corrupt(error.to_string()))?,
            ));
        }

        if let Some(status) = patch.status {
            run.status = status;
        }
        if let Some(summary) = patch.summary {
            run.summary = summary;
        }
        if let Some(error) = patch.error {
            run.error = error;
        }
        run.ended_at = ended_at_for(!run.status.is_active(), run.ended_at, now);
        run.updated_at = now;
        run.revision += 1;
        run.last_operation_id = guard.operation_id;

        transaction
            .execute(
                "UPDATE runs SET status = $3, summary = $4, error = $5, \
                   updated_at = $6, ended_at = $7, revision = $8, last_operation_id = $9 \
                 WHERE org_id = $1 AND id = $2",
                &[
                    &org_id,
                    &id,
                    &run.status.as_str(),
                    &run.summary,
                    &run.error,
                    &run.updated_at,
                    &run.ended_at,
                    &run.revision,
                    &run.last_operation_id,
                ],
            )
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;

        run.artifacts = match patch.artifacts {
            Some(artifacts) => {
                replace_run_artifacts(&transaction, org_id, id, &artifacts).await?;
                artifacts
            }
            None => read_run_artifacts(&transaction, org_id, id).await?,
        };
        transaction
            .commit()
            .await
            .map_err(|error| StoreError::Database(error.to_string()))?;
        Ok(run)
    }
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn partition_purge_requires_a_durable_ledger() {
        let request = serde_json::from_value(serde_json::json!({
            "ownerId": "member", "version": [1, 1], "phase": "complete"
        }))
        .unwrap();
        assert!(matches!(
            InMemoryStore::new()
                .purge_partition("org", "host", request)
                .await,
            Err(StoreError::Forbidden)
        ));
    }

    #[tokio::test]
    async fn feature_policy_cas_replays_and_audit_are_atomic() {
        use crate::rollout::{tests::policy, FeatureKey, Phase};
        let store = InMemoryStore::new();
        assert!(store.feature_policies().await.unwrap().is_empty());
        assert!(store.feature_policy(FeatureKey::SharedChat).await.unwrap().is_none());
        let p = policy();
        let first = store.apply_feature_policy(p.clone(), 0, "op1", "launch", "operator").await.unwrap();
        assert_eq!(first.revision, 1);
        assert!(matches!(store.apply_feature_policy(p.clone(), 0, "stale", "launch", "operator").await, Err(StoreError::Conflict(_))));
        assert_eq!(store.apply_feature_policy(p.clone(), 0, "op1", "launch", "operator").await.unwrap(), first);
        let mut next = p.clone();
        next.phase = Phase::Paused;
        assert!(matches!(store.apply_feature_policy(next.clone(), 0, "op1", "launch", "operator").await, Err(StoreError::Conflict(_))));
        for (base, reason, principal) in [(1, "launch", "operator"), (0, "changed", "operator"), (0, "launch", "other")] {
            assert!(matches!(store.apply_feature_policy(p.clone(), base, "op1", reason, principal).await, Err(StoreError::Conflict(_))));
        }
        next.revision = 1;
        let second = store.apply_feature_policy(next, 1, "op2", "pause", "operator").await.unwrap();
        assert_eq!(second.revision, 2);
        // An operation replay returns its original result after a later apply.
        assert_eq!(store.apply_feature_policy(p.clone(), 0, "op1", "launch", "operator").await.unwrap(), first);
        assert_eq!(store.feature_policy(FeatureKey::SharedChat).await.unwrap(), Some(second.clone()));
        assert_eq!(store.feature_policies().await.unwrap(), vec![second]);
        let mut invalid = p.clone();
        invalid.schema_version = 2;
        assert!(matches!(store.apply_feature_policy(invalid, 2, "bad", "reason", "operator").await, Err(StoreError::Policy(_))));
        for base in [-1, i64::MAX] {
            assert!(matches!(store.apply_feature_policy(p.clone(), base, "bad", "reason", "operator").await, Err(StoreError::Policy(_))));
        }
        let tables = store.tables.read();
        assert_eq!(tables.feature_policy_replays.len(), 2);
        let audit = &tables.feature_policy_replays["op2"].audit;
        assert_eq!(audit["old_revision"], 1);
        assert_eq!(audit["new_revision"], 2);
        assert_eq!(audit["principal"], "operator");
        assert_eq!(audit["reason"], "pause");
        assert_eq!(audit["summary"]["changed_fields"], serde_json::json!(["phase", "revision"]));
        assert!(audit["summary"].to_string().len() < 4096);
    }

    #[tokio::test]
    async fn membership_mutations_reject_stale_actor_and_target_authorization() {
        for mutation in ["patch", "delete"] {
            for changed in ["target-promoted", "actor-demoted", "actor-offboarded"] {
                let store = InMemoryStore::new();
                for (user, role) in [("alice", OrgRole::Owner), ("carol", OrgRole::Owner), ("bob", OrgRole::Member), ("dave", OrgRole::Admin)] {
                    store.add_user(user, user);
                    store.add_org_member("org_1", user, role);
                }
                // These are the HTTP handler's snapshots before it calls the store.
                assert_eq!(store.membership("org_1", "dave", None).await.unwrap().org_role, Some(OrgRole::Admin));
                assert_eq!(store.membership("org_1", "bob", None).await.unwrap().org_role, Some(OrgRole::Member));
                match changed {
                    "target-promoted" => { store.transfer_org_ownership("org_1", "bob", OrgRole::Member, ownership_context("alice")).await.unwrap(); }
                    "actor-demoted" => { store.set_org_member("org_1", "dave", OrgRole::Member, ownership_context("alice")).await.unwrap(); }
                    _ => { store.offboard_org_member("org_1", "dave", ownership_context("alice")).await.unwrap(); }
                }
                let audit_count = store.tables.read().authorization_audit.len();
                let result = if mutation == "patch" {
                    store.set_org_member("org_1", "bob", OrgRole::Member, ownership_context("dave")).await
                } else {
                    store.offboard_org_member("org_1", "bob", ownership_context("dave")).await
                };
                assert!(matches!(result, Err(StoreError::Forbidden)), "{mutation} accepted stale {changed} authorization: {result:?}");
                let refusal = axum::response::IntoResponse::into_response(crate::api::Failure::Store(result.unwrap_err()));
                assert_eq!(refusal.status(), axum::http::StatusCode::FORBIDDEN);
                assert_eq!(store.tables.read().authorization_audit.len(), audit_count);
                assert_eq!(store.membership("org_1", "bob", None).await.unwrap().org_role,
                    Some(if changed == "target-promoted" { OrgRole::Owner } else { OrgRole::Member }));
            }
        }
    }

    #[tokio::test]
    async fn workspace_membership_mutations_recheck_current_actor_and_target_standing() {
        for remove in [false, true] {
            for changed in ["org-demoted", "offboarded", "workspace-demoted", "target-promoted"] {
                let store = InMemoryStore::new();
                store.add_workspace("org_1", "ws_1", "Workspace");
                for user in ["alice", "bob", "dave"] { store.add_user(user, user); }
                store.add_org_member("org_1", "alice", OrgRole::Owner);
                store.add_org_member("org_1", "bob", OrgRole::Member);
                store.add_org_member("org_1", "dave", if changed == "org-demoted" || changed == "offboarded" { OrgRole::Admin } else { OrgRole::Member });
                store.add_workspace_member("org_1", "ws_1", "dave", WorkspaceRole::Maintainer);
                store.add_workspace_member("org_1", "ws_1", "bob", if changed == "org-demoted" { WorkspaceRole::Maintainer } else { WorkspaceRole::Member });
                let actor = store.membership("org_1", "dave", Some("ws_1")).await.unwrap();
                let target = store.membership("org_1", "bob", Some("ws_1")).await.unwrap();
                authorize_workspace_role_mutation(actor.org_role, actor.workspace_role, target.workspace_role, None).unwrap();
                match changed {
                    "org-demoted" => { store.set_org_member("org_1", "dave", OrgRole::Member, ownership_context("alice")).await.unwrap(); }
                    "offboarded" => { store.offboard_org_member("org_1", "dave", ownership_context("alice")).await.unwrap(); }
                    "workspace-demoted" => { store.set_workspace_member("org_1", "ws_1", "dave", WorkspaceRole::Viewer, ownership_context("alice")).await.unwrap(); }
                    _ => { store.set_workspace_member("org_1", "ws_1", "bob", WorkspaceRole::Maintainer, ownership_context("alice")).await.unwrap(); }
                }
                let before = store.membership("org_1", "bob", Some("ws_1")).await.unwrap();
                let audit_count = store.tables.read().authorization_audit.len();
                let result = if remove {
                    store.remove_workspace_member("org_1", "ws_1", "bob", ownership_context("dave")).await
                } else {
                    store.set_workspace_member("org_1", "ws_1", "bob", WorkspaceRole::Viewer, ownership_context("dave")).await
                };
                assert!(matches!(result, Err(StoreError::Forbidden)), "remove={remove}, {changed}: {result:?}");
                assert_eq!(store.membership("org_1", "bob", Some("ws_1")).await.unwrap(), before);
                assert_eq!(store.tables.read().authorization_audit.len(), audit_count);
            }
        }
    }

    fn ownership_context(actor: &str) -> AuthorizationContext {
        AuthorizationContext { actor_user_id: actor.into(), reason: "handoff".into(), request_id: "transfer".into(), grant_id: None, source: serde_json::json!({}), now: 10 }
    }

    #[tokio::test]
    async fn ownership_transfer_is_atomic_and_rejects_stale_callers_and_invalid_targets() {
        let store = InMemoryStore::new();
        for user in ["alice", "bob", "carol"] { store.add_user(user, user); }
        store.add_org_member("org_1", "alice", OrgRole::Owner);
        store.add_org_member("org_1", "bob", OrgRole::Member);
        store.add_org_member("org_other", "carol", OrgRole::Member);
        assert!(matches!(store.transfer_org_ownership("org_1", "carol", OrgRole::Member, ownership_context("alice")).await, Err(StoreError::NotFound)));
        assert!(matches!(store.transfer_org_ownership("org_1", "alice", OrgRole::Member, ownership_context("alice")).await, Err(StoreError::Policy(_))));
        assert!(matches!(store.transfer_org_ownership("org_1", "bob", OrgRole::Owner, ownership_context("alice")).await, Err(StoreError::Policy(_))));
        assert!(store.tables.read().authorization_audit.is_empty());
        assert_eq!(store.membership("org_1", "alice", None).await.unwrap().org_role, Some(OrgRole::Owner));
        store.transfer_org_ownership("org_1", "bob", OrgRole::Admin, ownership_context("alice")).await.unwrap();
        assert_eq!(store.membership("org_1", "alice", None).await.unwrap().org_role, Some(OrgRole::Admin));
        assert_eq!(store.membership("org_1", "bob", None).await.unwrap().org_role, Some(OrgRole::Owner));
        assert!(matches!(store.transfer_org_ownership("org_1", "bob", OrgRole::Member, ownership_context("alice")).await, Err(StoreError::OwnershipConflict)));
        assert_eq!(store.tables.read().authorization_audit.len(), 1);
        store.add_org_member("org_1", "alice", OrgRole::Owner);
        assert!(matches!(store.transfer_org_ownership("org_1", "bob", OrgRole::Member, ownership_context("alice")).await, Err(StoreError::OwnershipConflict)));
        assert_eq!(store.tables.read().authorization_audit.len(), 1);
    }

    #[tokio::test]
    async fn ownership_transfer_and_org_demotion_reuse_effective_standing_cleanup() {
        use crate::{chat::{SessionStatus, SessionRole}, chat_store::{ChatStore, NewSharedSession, NewChatRunQueueItem, NewChatRunLease}};
        for transfer in [false, true] {
            let store = InMemoryStore::new();
            store.add_workspace("org_1", "ws_1", "Workspace");
            for user in ["alice", "bob"] {
                store.add_user(user, user);
                store.add_org_member("org_1", user, OrgRole::Owner);
            }
            store.add_workspace_member("org_1", "ws_1", "alice", WorkspaceRole::Viewer);
            let chat = crate::chat_store::InMemoryChatStore::from_store(&store);
            chat.create_session(NewSharedSession {
                id: "session".into(), org_id: "org_1".into(), workspace_id: "ws_1".into(), title: "Transfer".into(),
                status: SessionStatus::Active, isolation_scope: crate::chat::SessionIsolationScope::WorkspaceShared,
                created_by_user_id: "alice".into(), now: 1, operation_id: "create".into(),
            }).await.unwrap();
            chat.enqueue_run_input(NewChatRunQueueItem {
                id: "queue".into(), org_id: "org_1".into(), workspace_id: "ws_1".into(), session_id: "session".into(),
                requested_by_user_id: "alice".into(), payload: serde_json::json!({}), now: 2, operation_id: "queue".into(),
            }).await.unwrap();
            chat.acquire_run_lease(NewChatRunLease {
                id: "lease".into(), org_id: "org_1".into(), workspace_id: "ws_1".into(), session_id: "session".into(),
                run_id: "run".into(), holder_user_id: "alice".into(), holder_device_id: "device".into(), token_hash: "hash".into(),
                token_expires_at: 100, heartbeat_expires_at: 100, now: 3, operation_id: "lease".into(),
            }).await.unwrap();
            let affected = if transfer {
                store.add_org_member("org_1", "bob", OrgRole::Member);
                store.transfer_org_ownership("org_1", "bob", OrgRole::Member, ownership_context("alice")).await.unwrap()
            } else {
                store.set_org_member("org_1", "alice", OrgRole::Member, ownership_context("bob")).await.unwrap()
            };
            assert_eq!(affected, vec!["session"]);
            let member = chat.effective_member("org_1", "session", "alice").await.unwrap().unwrap();
            assert_eq!(member.role, SessionRole::Viewer);
            assert!(!member.approver);
            assert!(chat.list_run_queue("org_1", "session").await.unwrap().is_empty());
            assert!(chat.active_run_lease("org_1", "session", 10).await.unwrap().is_none());
            assert!(chat.validate_run_token("org_1", "session", "run", "hash", 10).await.is_err());
        }
    }

    #[tokio::test]
    async fn concurrent_transfer_and_offboard_have_one_winner_and_keep_an_owner() {
        for (previous_role, offboard_first) in [(OrgRole::Admin, false), (OrgRole::Admin, true), (OrgRole::Member, false), (OrgRole::Member, true)] {
            let store = InMemoryStore::new();
            for (user, role) in [("alice", OrgRole::Owner), ("bob", OrgRole::Member), ("carol", OrgRole::Owner)] {
                store.add_user(user, user);
                store.add_org_member("org_1", user, role);
            }
            let transfer = async {
                if offboard_first { tokio::task::yield_now().await; }
                store.transfer_org_ownership("org_1", "bob", previous_role, ownership_context("alice")).await
            };
            let offboard = async {
                if !offboard_first { tokio::task::yield_now().await; }
                let mut context = ownership_context("carol");
                context.source["expectedTargetOrgRole"] = serde_json::json!("owner");
                store.offboard_org_member("org_1", "alice", context).await
            };
            let (transfer, offboard) = tokio::join!(transfer, offboard);
            assert_eq!(usize::from(transfer.is_ok()) + usize::from(offboard.is_ok()), 1);
            assert!(store.tables.read().org_memberships.iter().any(|((org, _), role)| org == "org_1" && *role == OrgRole::Owner));
            if offboard_first { assert!(offboard.is_ok()); } else { assert!(transfer.is_ok()); }
        }
    }

    use super::*;
    use cognia_tenant_auth::UserId;

    #[test]
    fn application_role_refuses_each_rls_bypass_unless_explicitly_allowed() {
        for (superuser, bypass_rls) in [(false, false), (true, false), (false, true), (true, true)] {
            let decision = application_rls_status("app", superuser, bypass_rls, false);
            if superuser || bypass_rls {
                let error = decision.unwrap_err().to_string();
                assert!(error.contains("app") && error.contains("COLLAB_MIGRATION_DATABASE_URL"));
                assert!(error.contains("COLLAB_ALLOW_PRIVILEGED_DB_ROLE=true"));
                assert_eq!(application_rls_status("app", superuser, bypass_rls, true).unwrap(), RlsStatus::Bypassed);
            } else {
                assert_eq!(decision.unwrap(), RlsStatus::Enforced);
                assert_eq!(application_rls_status("app", false, false, true).unwrap(), RlsStatus::Enforced);
            }
        }
        assert_eq!(serde_json::to_value(RlsStatus::Enforced).unwrap(), "enforced");
        assert_eq!(serde_json::to_value(RlsStatus::Bypassed).unwrap(), "bypassed");
    }

    #[test]
    fn terminal_plan_statuses_mirror_the_client_set() {
        // `TERMINAL_PLAN_STATUSES` in packages/plugin-contract/src/types/agent/plan.ts: a rejected plan is
        // closed (it gets an `ended_at`), everything pre-execution or live is not.
        for status in PlanStatus::ALL {
            let expected = matches!(
                status,
                PlanStatus::Completed
                    | PlanStatus::Failed
                    | PlanStatus::Cancelled
                    | PlanStatus::Rejected
            );
            assert_eq!(is_terminal_plan(*status), expected, "{}", status.as_str());
        }
    }

    #[test]
    fn postgres_store_installs_a_rustls_crypto_provider() {
        ensure_crypto_provider();
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());
    }

    fn ada() -> UserId {
        UserId::parse("usr_aaaaaaaaaaaaaaaaaaaaaaaa").unwrap()
    }

    fn guard(operation_id: &str, base_revision: i64) -> MutationGuard {
        MutationGuard {
            operation_id: operation_id.into(),
            base_revision,
            author: None,
        }
    }

    fn new_issue(id: &str, org: &str) -> NewIssue {
        NewIssue {
            id: id.into(),
            org_id: org.into(),
            workspace_id: "proj-1".into(),
            issue_project_id: "cont-1".into(),
            title: "Ship it".into(),
            body: None,
            status: IssueStatus::Todo,
            priority: IssuePriority::Medium,
            board_order: 1.0,
            assignee: None,
            created_by: CollabActor::human(&ada(), None),
            now: 100,
            operation_id: format!("create-{org}-{id}"),
        }
    }

    #[tokio::test]
    async fn reads_never_cross_an_org_boundary() {
        // The in-Rust mirror of the RLS policies: a route that forgets to scope
        // must fail here rather than in production.
        let store = InMemoryStore::new();
        store
            .create_issue(new_issue("iss_a", "org_a"))
            .await
            .unwrap();
        store
            .create_issue(new_issue("iss_b", "org_b"))
            .await
            .unwrap();

        let mine = store
            .list_issues("org_a", IssueQuery::default())
            .await
            .unwrap();
        assert_eq!(mine.len(), 1);
        assert_eq!(mine[0].id, "iss_a");

        assert!(store.get_issue("org_a", "iss_b").await.unwrap().is_none());
        assert!(store.get_issue("org_b", "iss_b").await.unwrap().is_some());
    }

    #[tokio::test]
    async fn a_patch_from_the_wrong_org_finds_nothing_to_patch() {
        let store = InMemoryStore::new();
        store
            .create_issue(new_issue("iss_a", "org_a"))
            .await
            .unwrap();
        let patch = IssuePatch {
            title: Some("stolen".into()),
            ..Default::default()
        };
        assert!(matches!(
            store
                .patch_issue("org_b", "iss_a", patch, guard("wrong-org", 1), 200)
                .await,
            Err(StoreError::NotFound)
        ));
        assert_eq!(
            store
                .get_issue("org_a", "iss_a")
                .await
                .unwrap()
                .unwrap()
                .title,
            "Ship it"
        );
    }

    #[tokio::test]
    async fn a_patch_distinguishes_unassign_from_leave_alone() {
        let store = InMemoryStore::new();
        store
            .create_issue(new_issue("iss_a", "org_a"))
            .await
            .unwrap();

        let assigned = store
            .patch_issue(
                "org_a",
                "iss_a",
                IssuePatch {
                    assignee: Some(Some(CollabActor::human(&ada(), Some("Ada".into())))),
                    ..Default::default()
                },
                guard("assign", 1),
                200,
            )
            .await
            .unwrap();
        assert_eq!(assigned.assignee.as_ref().unwrap().id, ada().as_str());

        // `None` leaves it alone…
        let untouched = store
            .patch_issue(
                "org_a",
                "iss_a",
                IssuePatch {
                    title: Some("Renamed".into()),
                    ..Default::default()
                },
                guard("rename", 2),
                300,
            )
            .await
            .unwrap();
        assert!(untouched.assignee.is_some());

        // …`Some(None)` clears it.
        let cleared = store
            .patch_issue(
                "org_a",
                "iss_a",
                IssuePatch {
                    assignee: Some(None),
                    ..Default::default()
                },
                guard("clear", 3),
                400,
            )
            .await
            .unwrap();
        assert!(cleared.assignee.is_none());
    }

    #[tokio::test]
    async fn membership_reports_both_layers_without_collapsing_them() {
        let store = InMemoryStore::new();
        store.add_org_member("org_a", ada().as_str(), OrgRole::Admin);
        store.add_workspace_member("org_a", "proj-1", ada().as_str(), WorkspaceRole::Viewer);

        let found = store
            .membership("org_a", ada().as_str(), Some("proj-1"))
            .await
            .unwrap();
        assert_eq!(found.org_role, Some(OrgRole::Admin));
        assert_eq!(found.workspace_role, Some(WorkspaceRole::Viewer));

        // A different org sees nothing, even for the same person.
        let elsewhere = store
            .membership("org_b", ada().as_str(), Some("proj-1"))
            .await
            .unwrap();
        assert_eq!(elsewhere.org_role, None);
    }

    #[tokio::test]
    async fn events_are_scoped_and_ordered() {
        let store = InMemoryStore::new();
        for (id, ts, org) in [
            ("e2", 200, "org_a"),
            ("e1", 100, "org_a"),
            ("e3", 50, "org_b"),
        ] {
            store
                .append_event(
                    org,
                    IssueEvent {
                        id: id.into(),
                        issue_id: "iss_a".into(),
                        kind: "commented".into(),
                        ts,
                        actor: CollabActor::human(&ada(), None),
                        payload: serde_json::json!({}),
                        operation_id: format!("event-{org}-{id}"),
                    },
                )
                .await
                .unwrap();
        }
        let events = store.list_events("org_a", "iss_a").await.unwrap();
        assert_eq!(
            events
                .iter()
                .map(|event| event.id.as_str())
                .collect::<Vec<_>>(),
            ["e1", "e2"]
        );
    }

    #[tokio::test]
    async fn listing_filters_by_assignee_without_leaking_unassigned_rows() {
        let store = InMemoryStore::new();
        store
            .create_issue(new_issue("iss_none", "org_a"))
            .await
            .unwrap();
        let mut assigned = new_issue("iss_ada", "org_a");
        assigned.assignee = Some(CollabActor::human(&ada(), None));
        store.create_issue(assigned).await.unwrap();

        let mine = store
            .list_issues(
                "org_a",
                IssueQuery {
                    assignee_id: Some(ada().as_str().to_owned()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(mine.len(), 1);
        assert_eq!(mine[0].id, "iss_ada");
    }

    // ── Plans and Runs ────────────────────────────────────────────

    fn new_plan(id: &str, org: &str) -> NewPlan {
        NewPlan {
            id: id.into(),
            org_id: org.into(),
            workspace_id: "proj-1".into(),
            title: "Migrate the store".into(),
            description: None,
            status: PlanStatus::Executing,
            steps: (0..3)
                .map(|order| NewPlanStep {
                    id: format!("{id}-step-{order}"),
                    order,
                    title: format!("Step {order}"),
                    description: None,
                    kind: PlanStepKind::AgentTurn,
                    status: PlanStepStatus::Pending,
                })
                .collect(),
            created_by: CollabActor::human(&ada(), None),
            now: 100,
            operation_id: format!("create-{org}-{id}"),
        }
    }

    fn new_run(id: &str, org: &str) -> NewRun {
        NewRun {
            id: id.into(),
            org_id: org.into(),
            workspace_id: "proj-1".into(),
            issue_id: Some("iss_1".into()),
            plan_id: None,
            title: "Fix the flake".into(),
            kind: RunKind::AgentTask,
            status: RunStatus::Running,
            started_by: CollabActor::human(&ada(), None),
            artifacts: vec![],
            now: 100,
            operation_id: format!("create-{org}-{id}"),
        }
    }

    fn progress(id: &str, status: PlanStepStatus) -> PlanStepProgress {
        PlanStepProgress {
            id: id.into(),
            status,
            result: None,
            error: None,
        }
    }

    #[tokio::test]
    async fn plans_and_runs_never_cross_an_org_boundary() {
        let store = InMemoryStore::new();
        store
            .create_plan(new_plan("plan_1", "org_a"))
            .await
            .unwrap();
        store.create_run(new_run("run_1", "org_a")).await.unwrap();

        assert_eq!(
            store
                .list_plans("org_b", PlanQuery::default())
                .await
                .unwrap()
                .len(),
            0
        );
        assert!(store.get_plan("org_b", "plan_1").await.unwrap().is_none());
        assert_eq!(
            store
                .list_runs("org_b", RunQuery::default())
                .await
                .unwrap()
                .len(),
            0
        );
        assert!(store.get_run("org_b", "run_1").await.unwrap().is_none());
        // And the patches, which would otherwise be a write across the boundary.
        assert!(store
            .patch_plan(
                "org_b",
                "plan_1",
                PlanPatch::default(),
                guard("wrong-plan-org", 1),
                200,
            )
            .await
            .is_err());
        assert!(store
            .patch_run(
                "org_b",
                "run_1",
                RunPatch::default(),
                guard("wrong-run-org", 1),
                200,
            )
            .await
            .is_err());
    }

    #[tokio::test]
    async fn a_listing_carries_no_steps_and_a_single_read_does() {
        // `None` and `Some(vec![])` are different answers: "not asked for"
        // against "asked, and there are none". A listing that sent the latter
        // would make every plan look empty until the detail view loaded.
        let store = InMemoryStore::new();
        store
            .create_plan(new_plan("plan_1", "org_a"))
            .await
            .unwrap();

        let listed = store
            .list_plans("org_a", PlanQuery::default())
            .await
            .unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].steps.is_none());
        assert_eq!(listed[0].total_steps, 3);

        let one = store.get_plan("org_a", "plan_1").await.unwrap().unwrap();
        assert_eq!(one.steps.as_ref().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn progress_recomputes_the_counts_from_the_steps() {
        // The client never supplies counts. Two writers reporting different
        // progress for one plan is a disagreement with no tiebreak, and the
        // steps are the tiebreak.
        let store = InMemoryStore::new();
        store
            .create_plan(new_plan("plan_1", "org_a"))
            .await
            .unwrap();

        let patched = store
            .patch_plan(
                "org_a",
                "plan_1",
                PlanPatch {
                    steps: vec![
                        progress("plan_1-step-0", PlanStepStatus::Completed),
                        progress("plan_1-step-1", PlanStepStatus::InProgress),
                    ],
                    ..Default::default()
                },
                guard("progress", 1),
                200,
            )
            .await
            .unwrap();
        assert_eq!((patched.total_steps, patched.completed_steps), (3, 1));

        let steps = patched.steps.unwrap();
        // A step nobody reported keeps what it had — a driver reporting step 2
        // must not blank the others.
        assert_eq!(steps[2].status, PlanStepStatus::Pending);
        assert_eq!(steps[0].completed_at, Some(200));
        assert_eq!(steps[1].started_at, Some(200));
        assert_eq!(steps[1].completed_at, None);
    }

    #[tokio::test]
    async fn a_retried_step_drops_the_outcome_it_no_longer_has() {
        let store = InMemoryStore::new();
        store
            .create_plan(new_plan("plan_1", "org_a"))
            .await
            .unwrap();
        // The realistic sequence: it ran, then it failed. A step that goes
        // straight from `pending` to `failed` never started, and correctly ends
        // up with no start time at all.
        store
            .patch_plan(
                "org_a",
                "plan_1",
                PlanPatch {
                    steps: vec![progress("plan_1-step-0", PlanStepStatus::InProgress)],
                    ..Default::default()
                },
                guard("start", 1),
                150,
            )
            .await
            .unwrap();
        store
            .patch_plan(
                "org_a",
                "plan_1",
                PlanPatch {
                    steps: vec![PlanStepProgress {
                        id: "plan_1-step-0".into(),
                        status: PlanStepStatus::Failed,
                        result: None,
                        error: Some("timed out".into()),
                    }],
                    ..Default::default()
                },
                guard("fail", 2),
                200,
            )
            .await
            .unwrap();

        let retried = store
            .patch_plan(
                "org_a",
                "plan_1",
                PlanPatch {
                    steps: vec![progress("plan_1-step-0", PlanStepStatus::InProgress)],
                    ..Default::default()
                },
                guard("retry", 3),
                300,
            )
            .await
            .unwrap();
        let step = &retried.steps.unwrap()[0];
        // A stale error beside a step now marked in_progress is what makes a
        // reader distrust the whole panel.
        assert_eq!(step.error, None);
        assert_eq!(step.completed_at, None);
        // But the first start time survives: the step has been running since
        // then, and resetting it would hide how long the retry loop has run.
        assert_eq!(step.started_at, Some(150));
    }

    #[tokio::test]
    async fn a_progress_report_for_a_step_the_plan_does_not_have_is_refused() {
        // Inserting it would create a step with no order, no kind and no title,
        // which is not a step.
        let store = InMemoryStore::new();
        store
            .create_plan(new_plan("plan_1", "org_a"))
            .await
            .unwrap();
        assert!(matches!(
            store
                .patch_plan(
                    "org_a",
                    "plan_1",
                    PlanPatch {
                        steps: vec![progress("some-other-plans-step", PlanStepStatus::Completed)],
                        ..Default::default()
                    },
                    guard("unknown-step", 1),
                    200,
                )
                .await,
            Err(StoreError::NotFound)
        ));
    }

    #[tokio::test]
    async fn an_end_time_is_sticky_while_terminal_and_clears_on_the_way_out() {
        let store = InMemoryStore::new();
        store
            .create_plan(new_plan("plan_1", "org_a"))
            .await
            .unwrap();

        let done = store
            .patch_plan(
                "org_a",
                "plan_1",
                PlanPatch {
                    status: Some(PlanStatus::Completed),
                    ..Default::default()
                },
                guard("complete", 1),
                200,
            )
            .await
            .unwrap();
        assert_eq!(done.ended_at, Some(200));

        // A second terminal write keeps the first timestamp — a plan does not
        // finish twice.
        let again = store
            .patch_plan(
                "org_a",
                "plan_1",
                PlanPatch {
                    status: Some(PlanStatus::Failed),
                    ..Default::default()
                },
                guard("fail-terminal", 2),
                300,
            )
            .await
            .unwrap();
        assert_eq!(again.ended_at, Some(200));

        let reopened = store
            .patch_plan(
                "org_a",
                "plan_1",
                PlanPatch {
                    status: Some(PlanStatus::Executing),
                    ..Default::default()
                },
                guard("reopen", 3),
                400,
            )
            .await
            .unwrap();
        assert_eq!(reopened.ended_at, None);
    }

    #[tokio::test]
    async fn a_run_listing_answers_the_n_agents_working_question() {
        let store = InMemoryStore::new();
        store.create_run(new_run("run_1", "org_a")).await.unwrap();
        store
            .create_run(NewRun {
                status: RunStatus::Succeeded,
                now: 50,
                ..new_run("run_2", "org_a")
            })
            .await
            .unwrap();

        let all = store.list_runs("org_a", RunQuery::default()).await.unwrap();
        // Newest first.
        assert_eq!(
            all.iter().map(|run| run.id.as_str()).collect::<Vec<_>>(),
            ["run_1", "run_2"]
        );
        // A run created in a terminal state ends the moment it starts, rather
        // than sitting open forever because nobody patched it.
        assert_eq!(all[1].ended_at, Some(50));

        let active = store
            .list_runs(
                "org_a",
                RunQuery {
                    active_only: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].id, "run_1");
    }

    #[tokio::test]
    async fn a_run_listing_narrows_by_its_subject() {
        let store = InMemoryStore::new();
        store.create_run(new_run("run_1", "org_a")).await.unwrap();
        store
            .create_run(NewRun {
                issue_id: None,
                plan_id: Some("plan_1".into()),
                ..new_run("run_2", "org_a")
            })
            .await
            .unwrap();
        store
            .create_run(NewRun {
                issue_id: None,
                plan_id: None,
                title: "Ad-hoc sweep".into(),
                ..new_run("run_3", "org_a")
            })
            .await
            .unwrap();

        let by_issue = store
            .list_runs(
                "org_a",
                RunQuery {
                    issue_id: Some("iss_1".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(by_issue.len(), 1);
        assert_eq!(by_issue[0].id, "run_1");

        let by_plan = store
            .list_runs(
                "org_a",
                RunQuery {
                    plan_id: Some("plan_1".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(by_plan.len(), 1);
        assert_eq!(by_plan[0].id, "run_2");

        // The unattached one is reachable from the workspace and from nothing
        // else — which is the whole reason it carries a title.
        let all = store.list_runs("org_a", RunQuery::default()).await.unwrap();
        assert_eq!(all.len(), 3);
        assert!(all.iter().any(|run| run.title == "Ad-hoc sweep"));
    }

    #[tokio::test]
    async fn patching_a_run_replaces_its_artifacts_rather_than_appending() {
        let store = InMemoryStore::new();
        store
            .create_run(NewRun {
                artifacts: vec![
                    RunArtifact::new("PR #1", "https://example.com/pr/1").unwrap(),
                    RunArtifact::new("Build", "https://example.com/build/1").unwrap(),
                ],
                ..new_run("run_1", "org_a")
            })
            .await
            .unwrap();

        // An engine that re-reports fewer artifacts withdrew one; appending
        // would leave the withdrawn link on a colleague's screen forever.
        let patched = store
            .patch_run(
                "org_a",
                "run_1",
                RunPatch {
                    status: Some(RunStatus::Succeeded),
                    summary: Some(Some("merged".into())),
                    artifacts: Some(vec![
                        RunArtifact::new("PR #1", "https://example.com/pr/1").unwrap()
                    ]),
                    ..Default::default()
                },
                guard("settle", 1),
                200,
            )
            .await
            .unwrap();
        assert_eq!(patched.artifacts.len(), 1);
        assert_eq!(patched.ended_at, Some(200));
        assert_eq!(patched.summary.as_deref(), Some("merged"));

        // Absent means "leave them alone", not "clear them".
        let untouched = store
            .patch_run(
                "org_a",
                "run_1",
                RunPatch {
                    error: Some(Some("flaked".into())),
                    ..Default::default()
                },
                guard("annotate", 2),
                300,
            )
            .await
            .unwrap();
        assert_eq!(untouched.artifacts.len(), 1);
    }

    #[tokio::test]
    async fn create_operations_are_idempotent_for_every_shared_resource() {
        let store = InMemoryStore::new();

        let issue = store
            .create_issue(new_issue("iss_1", "org_a"))
            .await
            .unwrap();
        let issue_replay = store
            .create_issue(NewIssue {
                id: "iss_2".into(),
                ..new_issue("iss_1", "org_a")
            })
            .await
            .unwrap();
        assert_eq!(issue_replay.id, issue.id);

        let plan = store
            .create_plan(new_plan("plan_1", "org_a"))
            .await
            .unwrap();
        let plan_replay = store
            .create_plan(NewPlan {
                id: "plan_2".into(),
                ..new_plan("plan_1", "org_a")
            })
            .await
            .unwrap();
        assert_eq!(plan_replay.id, plan.id);

        let run = store.create_run(new_run("run_1", "org_a")).await.unwrap();
        let run_replay = store
            .create_run(NewRun {
                id: "run_2".into(),
                ..new_run("run_1", "org_a")
            })
            .await
            .unwrap();
        assert_eq!(run_replay.id, run.id);
    }

    #[tokio::test]
    async fn patch_replays_succeed_and_stale_new_operations_conflict() {
        let store = InMemoryStore::new();
        store
            .create_issue(new_issue("iss_1", "org_a"))
            .await
            .unwrap();
        store
            .create_plan(new_plan("plan_1", "org_a"))
            .await
            .unwrap();
        store.create_run(new_run("run_1", "org_a")).await.unwrap();

        let issue = store
            .patch_issue(
                "org_a",
                "iss_1",
                IssuePatch {
                    title: Some("Updated".into()),
                    ..Default::default()
                },
                guard("issue-patch", 1),
                200,
            )
            .await
            .unwrap();
        let issue_replay = store
            .patch_issue(
                "org_a",
                "iss_1",
                IssuePatch::default(),
                guard("issue-patch", 1),
                300,
            )
            .await
            .unwrap();
        assert_eq!(issue_replay, issue);
        // ADR-0208: a stale base clashes only on a field changed after it.
        assert!(matches!(
            store
                .patch_issue(
                    "org_a",
                    "iss_1",
                    IssuePatch {
                        title: Some("Mine".into()),
                        ..Default::default()
                    },
                    guard("stale-issue-patch", 1),
                    300,
                )
                .await,
            Err(StoreError::FieldConflict { .. })
        ));
        let merged = store
            .patch_issue(
                "org_a",
                "iss_1",
                IssuePatch {
                    priority: Some(IssuePriority::High),
                    ..Default::default()
                },
                guard("stale-disjoint-issue-patch", 1),
                300,
            )
            .await
            .unwrap();
        assert_eq!(merged.title, "Updated", "the other writer's title survives");
        assert_eq!(merged.revision, 3);

        let plan = store
            .patch_plan(
                "org_a",
                "plan_1",
                PlanPatch::default(),
                guard("plan-patch", 1),
                200,
            )
            .await
            .unwrap();
        let plan_replay = store
            .patch_plan(
                "org_a",
                "plan_1",
                PlanPatch::default(),
                guard("plan-patch", 1),
                300,
            )
            .await
            .unwrap();
        assert_eq!(plan_replay, plan);
        // An impossible base (ahead of the record) is still the whole-record 409.
        assert!(matches!(
            store
                .patch_plan(
                    "org_a",
                    "plan_1",
                    PlanPatch::default(),
                    guard("future-plan-patch", 9),
                    300,
                )
                .await,
            Err(StoreError::Conflict(_))
        ));

        let run = store
            .patch_run(
                "org_a",
                "run_1",
                RunPatch::default(),
                guard("run-patch", 1),
                200,
            )
            .await
            .unwrap();
        let run_replay = store
            .patch_run(
                "org_a",
                "run_1",
                RunPatch::default(),
                guard("run-patch", 1),
                300,
            )
            .await
            .unwrap();
        assert_eq!(run_replay, run);
        assert!(matches!(
            store
                .patch_run(
                    "org_a",
                    "run_1",
                    RunPatch::default(),
                    guard("stale-run-patch", 1),
                    300,
                )
                .await,
            Err(StoreError::Conflict(_))
        ));
    }

    // ── Permission audit fixes ───────────

    fn invite_context(actor: &str, reason: &str) -> AuthorizationContext {
        AuthorizationContext {
            actor_user_id: actor.into(),
            reason: reason.into(),
            request_id: format!("req-{reason}"),
            grant_id: Some(format!("grant-{actor}")),
            source: serde_json::json!({ "requestId": format!("req-{reason}") }),
            now: 10,
        }
    }

    fn invitation(id: &str, created_by: &str, org_role: Option<OrgRole>, workspace: Option<(&str, WorkspaceRole)>, created_at: i64) -> Invitation {
        Invitation {
            id: id.into(),
            org_id: "org_1".into(),
            workspace_id: workspace.map(|(ws, _)| ws.to_owned()),
            org_role,
            workspace_role: workspace.map(|(_, role)| role),
            created_by: created_by.into(),
            expires_at: 1_000,
            redeemed_at: None,
            redeemed_by: None,
            revoked_at: None,
            created_at,
            recipient_email: None,
            seat_expires_at: None,
        }
    }

    fn governance_store() -> InMemoryStore {
        let store = InMemoryStore::new();
        store.add_org("org_1", "Acme");
        for (user, role) in [("alice", OrgRole::Owner), ("dave", OrgRole::Admin), ("bob", OrgRole::Member)] {
            store.add_user(user, user);
            store.add_org_member("org_1", user, role);
        }
        store.add_user("guest", "guest");
        store.add_workspace("org_1", "ws_1", "Mercury");
        store.add_workspace_member("org_1", "ws_1", "bob", WorkspaceRole::Maintainer);
        store.add_workspace_member("org_1", "ws_1", "guest", WorkspaceRole::Maintainer);
        store
    }

    async fn create(store: &InMemoryStore, invitation: Invitation, actor: &str, reason: &str) -> Result<Invitation, StoreError> {
        let token_hash = format!("hash-{}", invitation.id);
        store
            .create_invitation(NewInvitation { invitation, token_hash, context: invite_context(actor, reason) })
            .await
    }

    #[tokio::test]
    async fn issuing_and_withdrawing_an_invitation_is_judged_on_the_issuers_standing_at_write_time() {
        let store = governance_store();
        // The store applies the governance rule itself, so a request
        // authorized a moment ago by a since-demoted issuer cannot land.
        assert!(create(&store, invitation("inv_a", "bob", None, Some(("ws_1", WorkspaceRole::Viewer)), 1), "bob", "review").await.is_ok());
        assert!(matches!(
            create(&store, invitation("inv_b", "bob", None, Some(("ws_1", WorkspaceRole::Maintainer)), 2), "bob", "promote").await,
            Err(StoreError::Forbidden)
        ), "only org managers hand out the maintainer seat");
        assert!(matches!(
            create(&store, invitation("inv_c", "guest", None, Some(("ws_1", WorkspaceRole::Viewer)), 3), "guest", "review").await,
            Err(StoreError::Forbidden)
        ), "a guest maintainer manages nobody");
        assert!(matches!(
            create(&store, invitation("inv_d", "dave", Some(OrgRole::Admin), None, 4), "dave", "hire").await,
            Err(StoreError::Forbidden)
        ), "an admin does not mint admins");
        assert!(matches!(
            create(&store, invitation("inv_e", "bob", None, Some(("ws_gone", WorkspaceRole::Viewer)), 5), "bob", "review").await,
            Err(StoreError::NotFound)
        ));
        assert!(create(&store, invitation("inv_f", "alice", Some(OrgRole::Admin), None, 6), "alice", "hire").await.is_ok());

        // Bob loses the maintainer seat; his outstanding invitation is no
        // longer his to withdraw, and he can issue no new one.
        store.add_workspace_member("org_1", "ws_1", "bob", WorkspaceRole::Member);
        assert!(matches!(
            store.revoke_invitation("org_1", "inv_a", invite_context("bob", "withdraw")).await,
            Err(StoreError::Forbidden)
        ));
        assert!(matches!(
            create(&store, invitation("inv_g", "bob", None, Some(("ws_1", WorkspaceRole::Viewer)), 7), "bob", "review").await,
            Err(StoreError::Forbidden)
        ));
        assert!(store.revoke_invitation("org_1", "inv_a", invite_context("alice", "withdraw")).await.is_ok());
    }

    #[tokio::test]
    async fn the_creation_audit_keeps_the_typed_reason_request_and_grant() {
        let store = governance_store();
        create(&store, invitation("inv_a", "alice", Some(OrgRole::Member), None, 1), "alice", "new hire for platform").await.unwrap();
        let events = store
            .query_authorization_audit("org_1", &AuditQuery { actions: vec!["invitation.created".into()], limit: 10, ..AuditQuery::default() })
            .await
            .unwrap();
        assert_eq!(events.len(), 1);
        let event = &events[0];
        // What the issuer wrote, not a fixed placeholder.
        assert_eq!(event.reason, "new hire for platform");
        assert_eq!(event.request_id, "req-new hire for platform");
        assert_eq!(event.grant_id.as_deref(), Some("grant-alice"));
        assert_eq!(event.actor_user_id, "alice");
        assert_eq!(event.invitation_id.as_deref(), Some("inv_a"));
    }

    fn accept(token_hash: &str, subject: &str) -> AcceptInvitation {
        AcceptInvitation {
            org_id: "org_1".into(),
            token_hash: token_hash.into(),
            identity_provider: "logto".into(),
            identity_tenant: "lorg".into(),
            identity_subject: subject.into(),
            display_name: subject.into(),
            now: 20,
            request_id: "req-accept".into(),
            source: serde_json::json!({ "ip": "127.0.0.1" }),
        }
    }

    #[tokio::test]
    async fn a_suspended_org_admits_nobody_through_an_invitation() {
        // Suspension validates a real org id, so this test has its own org.
        let store = InMemoryStore::new();
        store.add_org("org_acme", "Acme");
        store.add_user("alice", "alice");
        store.add_org_member("org_acme", "alice", OrgRole::Owner);
        let mut offered = invitation("inv_a", "alice", Some(OrgRole::Member), None, 1);
        offered.org_id = "org_acme".into();
        create(&store, offered, "alice", "hire").await.unwrap();
        let identities = store.tables.read().external_identities.len();
        store.tables.write().standing.set_suspension(&crate::standing::OrgSuspensionChange {
            org_id: "org_acme".into(), suspend: true, reason: "billing".into(), operation_id: "op-s".into(),
            principal: "operator".into(), now: 15,
        }, true).unwrap();
        // The redeeming transaction has the final word.
        let input = AcceptInvitation { org_id: "org_acme".into(), ..accept("hash-inv_a", "newbie") };
        assert!(matches!(store.accept_invitation(input).await, Err(StoreError::OrgSuspended)));
        let tables = store.tables.read();
        assert!(tables.invitations["inv_a"].1.redeemed_at.is_none(), "nothing was redeemed");
        assert_eq!(tables.external_identities.len(), identities, "no identity was linked");
    }

    #[tokio::test]
    async fn redeeming_an_invitation_keeps_a_seat_already_held_and_audits_what_was_kept() {
        let store = governance_store();
        // Bob already maintains ws_1; a viewer invitation must not demote him.
        create(&store, invitation("inv_ws", "alice", None, Some(("ws_1", WorkspaceRole::Viewer)), 1), "alice", "access").await.unwrap();
        store.link_external_identity("org_1", "logto", Some("lorg"), "logto-bob", "bob");
        let accepted = store.accept_invitation(accept("hash-inv_ws", "logto-bob")).await.unwrap();
        assert_eq!(accepted.user_id, "bob");
        // The in-memory store now keeps the seat, as Postgres does.
        assert_eq!(
            store.membership("org_1", "bob", Some("ws_1")).await.unwrap().workspace_role,
            Some(WorkspaceRole::Maintainer)
        );
        // An org invitation for an admin keeps the admin role too.
        create(&store, invitation("inv_org", "alice", Some(OrgRole::Member), None, 2), "alice", "rejoin").await.unwrap();
        store.link_external_identity("org_1", "logto", Some("lorg"), "logto-dave", "dave");
        store.accept_invitation(accept("hash-inv_org", "logto-dave")).await.unwrap();
        assert_eq!(store.membership("org_1", "dave", None).await.unwrap().org_role, Some(OrgRole::Admin));

        let events = store
            .query_authorization_audit("org_1", &AuditQuery { actions: vec!["invitation.redeemed".into()], limit: 10, ..AuditQuery::default() })
            .await
            .unwrap();
        let by_target = |who: &str| events.iter().find(|event| event.target_user_id.as_deref() == Some(who)).unwrap().clone();
        let bob = by_target("bob");
        assert_eq!((bob.old_role.as_deref(), bob.new_role.as_deref()), (Some("maintainer"), Some("maintainer")));
        assert_eq!(bob.source["seatExisted"], true);
        assert_eq!(bob.source["ip"], "127.0.0.1", "request metadata is kept beside it");
        let dave = by_target("dave");
        assert_eq!((dave.old_role.as_deref(), dave.new_role.as_deref()), (Some("admin"), Some("admin")));

        // A newcomer gets the offered seat, and the audit says nothing was held.
        create(&store, invitation("inv_new", "alice", None, Some(("ws_1", WorkspaceRole::Viewer)), 3), "alice", "access").await.unwrap();
        let newbie = store.accept_invitation(accept("hash-inv_new", "logto-newbie")).await.unwrap().user_id;
        assert_eq!(store.membership("org_1", &newbie, Some("ws_1")).await.unwrap().workspace_role, Some(WorkspaceRole::Viewer));
        let events = store
            .query_authorization_audit("org_1", &AuditQuery { target_user_id: Some(newbie.clone()), limit: 10, ..AuditQuery::default() })
            .await
            .unwrap();
        assert_eq!((events[0].old_role.as_deref(), events[0].new_role.as_deref()), (None, Some("viewer")));
        assert_eq!(events[0].source["seatExisted"], false);
    }

    #[tokio::test]
    async fn invitation_pages_are_filtered_before_they_are_cut() {
        let store = governance_store();
        // One old outstanding invitation by bob, then many newer ones by alice.
        create(&store, invitation("inv_old", "bob", None, Some(("ws_1", WorkspaceRole::Viewer)), 1), "bob", "old").await.unwrap();
        for n in 0..(INVITATION_LIST_CAP + 5) {
            create(&store, invitation(&format!("inv_{n:04}"), "alice", Some(OrgRole::Member), None, 100 + n as i64), "alice", "bulk").await.unwrap();
        }
        let query = |created_by: Option<&str>, state: Option<InvitationState>, before: Option<(i64, String)>, limit: usize| InvitationQuery {
            created_by: created_by.map(str::to_owned),
            workspace_id: None,
            visible_workspaces: None,
            state,
            now: 50,
            before,
            limit,
        };
        // Bob's old invitation is found, however many newer ones exist.
        let mine = store.list_invitations("org_1", &query(Some("bob"), None, None, 50)).await.unwrap();
        assert_eq!(mine.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), vec!["inv_old"]);
        let by_workspace = store
            .list_invitations("org_1", &InvitationQuery { workspace_id: Some("ws_1".into()), ..query(None, None, None, 50) })
            .await
            .unwrap();
        assert_eq!(by_workspace.len(), 1);

        // Keyset paging walks every row exactly once, newest first.
        let mut seen = Vec::new();
        let mut before = None;
        loop {
            let page = store.list_invitations("org_1", &query(None, None, before.clone(), 40)).await.unwrap();
            if page.is_empty() { break; }
            before = page.last().map(|last| (last.created_at, last.id.clone()));
            seen.extend(page.into_iter().map(|i| i.id));
        }
        assert_eq!(seen.len(), INVITATION_LIST_CAP + 6);
        assert_eq!(seen.last().map(String::as_str), Some("inv_old"));
        let unique: std::collections::BTreeSet<_> = seen.iter().collect();
        assert_eq!(unique.len(), seen.len());

        // State is decided against the query's clock.
        store.revoke_invitation("org_1", "inv_0000", invite_context("alice", "withdraw")).await.unwrap();
        let revoked = store.list_invitations("org_1", &query(None, Some(InvitationState::Revoked), None, 50)).await.unwrap();
        assert_eq!(revoked.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), vec!["inv_0000"]);
        let mut expired = Vec::new();
        let mut before = None;
        loop {
            let page = store
                .list_invitations("org_1", &InvitationQuery { now: 5_000, ..query(None, Some(InvitationState::Expired), before.clone(), 40) })
                .await
                .unwrap();
            if page.is_empty() { break; }
            before = page.last().map(|last| (last.created_at, last.id.clone()));
            expired.extend(page.into_iter().map(|i| i.id));
        }
        assert_eq!(expired.len(), INVITATION_LIST_CAP + 5, "every unredeemed, unrevoked one is expired by then");
        assert!(!expired.iter().any(|id| id == "inv_0000"), "a revoked invitation is revoked, not expired");
        let pending = store.list_invitations("org_1", &query(Some("bob"), Some(InvitationState::Pending), None, 50)).await.unwrap();
        assert_eq!(pending.len(), 1);
    }

    fn audit_event(id: &str, at: i64, action: &str, actor: &str, target: Option<&str>, resource: Option<&str>) -> AuthorizationAuditEvent {
        AuthorizationAuditEvent {
            id: id.into(),
            org_id: "org_1".into(),
            workspace_id: Some("ws_1".into()),
            actor_user_id: actor.into(),
            target_user_id: target.map(str::to_owned),
            invitation_id: None,
            action: action.into(),
            old_role: None,
            new_role: None,
            reason: "r".into(),
            request_id: format!("req-{id}"),
            grant_id: None,
            source: match resource {
                Some(resource) => serde_json::json!({ "resourceType": "chat_session", "resourceId": resource }),
                None => serde_json::json!({}),
            },
            created_at: at,
        }
    }

    #[tokio::test]
    async fn audit_reads_filter_before_they_page() {
        let store = governance_store();
        // The session's two events are old; a busy org buries them.
        store.append_authorization_audit(audit_event("e_target_1", 1, "chat.session.read", "bob", None, Some("ses_target"))).await.unwrap();
        store.append_authorization_audit(audit_event("e_target_2", 2, "chat.session.export", "alice", None, Some("ses_target"))).await.unwrap();
        for n in 0..(AuditQuery::MAX_LIMIT + 10) {
            store
                .append_authorization_audit(audit_event(&format!("e_noise_{n:04}"), 100 + n as i64, "chat.session.read", "dave", Some("bob"), Some("ses_other")))
                .await
                .unwrap();
        }
        let page = store
            .query_authorization_audit("org_1", &AuditQuery { resource_id: Some("ses_target".into()), limit: 200, ..AuditQuery::default() })
            .await
            .unwrap();
        assert_eq!(page.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), vec!["e_target_2", "e_target_1"]);

        // Every filter narrows the read itself.
        let by = |query: AuditQuery| {
            let store = store.clone();
            async move { store.query_authorization_audit("org_1", &query).await.unwrap() }
        };
        assert_eq!(by(AuditQuery { actor_user_id: Some("alice".into()), limit: 10, ..AuditQuery::default() }).await.len(), 1);
        assert_eq!(by(AuditQuery { person_user_id: Some("bob".into()), limit: 500, ..AuditQuery::default() }).await.len(), 500,
            "bob as actor or target: capped at the page size");
        assert_eq!(by(AuditQuery { target_user_id: Some("bob".into()), since: Some(100), until: Some(110), limit: 500, ..AuditQuery::default() }).await.len(), 10);
        assert_eq!(by(AuditQuery { actions: vec!["chat.session.export".into()], limit: 10, ..AuditQuery::default() }).await.len(), 1);
        assert_eq!(by(AuditQuery { action_prefix: Some("chat.session.ex".into()), limit: 10, ..AuditQuery::default() }).await.len(), 1);
        assert!(by(AuditQuery { workspace_id: Some("ws_other".into()), limit: 10, ..AuditQuery::default() }).await.is_empty());

        // The cursor resumes strictly after the last row, with no repeats.
        let first = by(AuditQuery { limit: 300, ..AuditQuery::default() }).await;
        let last = first.last().unwrap();
        let second = by(AuditQuery { before: Some((last.created_at, last.id.clone())), limit: 500, ..AuditQuery::default() }).await;
        assert_eq!(first.len() + second.len(), AuditQuery::MAX_LIMIT + 12);
        assert!(second.iter().all(|event| !first.iter().any(|seen| seen.id == event.id)));
    }
}
