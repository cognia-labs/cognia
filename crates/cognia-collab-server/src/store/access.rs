//! Who reaches a workspace, why, and how someone without a seat asks for one.
//! Seats themselves are written by the same writers `set_workspace_member`
//! uses, so no rule about granting one lives here.
use super::*;
use serde::{Deserialize, Serialize};

/// How many people of one workspace a search across workspaces names.
pub const HOLDER_SAMPLE: usize = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccessRequestStatus {
    Pending,
    Approved,
    Denied,
    Withdrawn,
}

impl AccessRequestStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Approved => "approved",
            Self::Denied => "denied",
            Self::Withdrawn => "withdrawn",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        [Self::Pending, Self::Approved, Self::Denied, Self::Withdrawn]
            .into_iter()
            .find(|status| status.as_str() == raw)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessRequest {
    pub id: String,
    pub org_id: String,
    pub workspace_id: String,
    pub requester_user_id: String,
    pub requester_name: String,
    pub requested_role: WorkspaceRole,
    pub note: Option<String>,
    pub status: AccessRequestStatus,
    pub decided_by_user_id: Option<String>,
    pub decision_reason: Option<String>,
    pub granted_role: Option<WorkspaceRole>,
    pub granted_expires_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default)]
pub struct AccessRequestQuery {
    pub requester_user_id: Option<String>,
    /// `None` is every workspace of the organization.
    pub workspace_ids: Option<Vec<String>>,
    pub status: Option<AccessRequestStatus>,
    /// The longest waiting first, rather than the newest.
    pub oldest_first: bool,
    /// Continue after the request with this creation time and id.
    pub after: Option<RequestKey>,
}

pub type RequestKey = (i64, String);

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AccessRequestPage {
    pub requests: Vec<AccessRequest>,
    /// Everything the query matches, on this page or not.
    pub total: i64,
    pub next: Option<RequestKey>,
}

fn request_key(request: &AccessRequest) -> RequestKey {
    (request.created_at, request.id.clone())
}

#[derive(Debug, Clone)]
pub enum AccessDecision {
    /// Grant a seat. `role` replaces the requested one.
    Approve { role: Option<WorkspaceRole>, expires_at: Option<i64> },
    Deny,
}

/// A decided request, and what its approval changed.
#[derive(Debug)]
pub struct AccessReview {
    pub request: AccessRequest,
    /// Whether this decision wrote a seat (false when one was already held).
    pub seated: bool,
}

/// One person's stored standing towards one workspace, pauses and ends
/// included rather than applied.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessFacts {
    pub state: WorkspaceState,
    pub org_role: Option<OrgRole>,
    pub paused_at: Option<i64>,
    pub seat: Option<(WorkspaceRole, Option<i64>)>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatHolder {
    pub user_id: String,
    pub display_name: String,
    pub role: WorkspaceRole,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceHolders {
    pub workspace_id: String,
    /// The first [`HOLDER_SAMPLE`] of them, by id.
    pub holders: Vec<SeatHolder>,
    /// How many people of this workspace match.
    pub total: i64,
}

#[async_trait]
pub trait AccessStore: Send + Sync {
    /// Grant a new seat, with an end or without (see
    /// [`Store::set_workspace_member`] for the rules). `createOnly` in the
    /// context refuses a seat held already, whose end is never touched.
    async fn grant_workspace_seat(
        &self, org_id: &str, workspace_id: &str, user_id: &str, role: WorkspaceRole,
        expires_at: Option<i64>, context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError>;

    /// The seat `user_id` can use at `now`, with its end.
    async fn current_workspace_seat(
        &self, org_id: &str, workspace_id: &str, user_id: &str, now: i64,
    ) -> Result<Option<(WorkspaceRole, Option<i64>)>, StoreError>;

    /// The seats usable at `now` whose holder's name or id contains `query`
    /// (literally, in any case) and whose role is `role`, by workspace: how
    /// many there are, and the first few of them.
    async fn workspace_seat_holders(
        &self, org_id: &str, query: &str, role: Option<WorkspaceRole>, now: i64,
    ) -> Result<Vec<WorkspaceHolders>, StoreError>;

    /// `None` when the workspace does not exist.
    async fn access_facts(&self, org_id: &str, workspace_id: &str, user_id: &str) -> Result<Option<AccessFacts>, StoreError>;

    /// Everyone who may manage this workspace's members at `now`.
    async fn workspace_managers(&self, org_id: &str, workspace_id: &str, now: i64) -> Result<Vec<String>, StoreError>;

    /// Ask for a seat. `NotFound` for a workspace that does not exist and for
    /// a caller with no standing in the organization, indistinguishably.
    async fn create_access_request(
        &self, org_id: &str, workspace_id: &str, role: WorkspaceRole, note: Option<String>, context: AuthorizationContext,
    ) -> Result<AccessRequest, StoreError>;

    async fn access_request(&self, org_id: &str, id: &str) -> Result<Option<AccessRequest>, StoreError>;

    async fn list_access_requests(&self, org_id: &str, query: &AccessRequestQuery) -> Result<AccessRequestPage, StoreError>;

    /// Decide a pending request. An approval commits with its seat; a seat
    /// already held is kept as it is and reported as what was granted.
    async fn review_access_request(
        &self, org_id: &str, id: &str, decision: AccessDecision, context: AuthorizationContext,
    ) -> Result<AccessReview, StoreError>;

    /// The requester takes their pending request back.
    async fn withdraw_access_request(&self, org_id: &str, id: &str, context: AuthorizationContext) -> Result<AccessRequest, StoreError>;
}

const RESOLVED: StoreError = StoreError::Refused("request_already_resolved");

fn request_audit_event(request: &AccessRequest, action: &str, role: Option<WorkspaceRole>, context: &AuthorizationContext) -> AuthorizationAuditEvent {
    let mut context = context.clone();
    if !context.source.is_object() {
        context.source = serde_json::json!({});
    }
    context.source["resourceType"] = serde_json::json!("workspace_access_request");
    context.source["resourceId"] = serde_json::json!(request.id);
    membership_audit_event(
        &request.org_id, Some(request.workspace_id.clone()), &request.requester_user_id, action,
        None, role.map(|role| role.as_str().to_owned()), context,
    )
}

/// The seat an approval writes is a grant like any other: only created, for
/// org members and for guests seated elsewhere in the organization.
fn approval_context(request: &AccessRequest, context: &AuthorizationContext) -> AuthorizationContext {
    let mut context = context.clone();
    if !context.source.is_object() {
        context.source = serde_json::json!({});
    }
    context.source["createOnly"] = serde_json::Value::Bool(true);
    context.source["admitGuest"] = serde_json::Value::Bool(true);
    context.source["accessRequestId"] = serde_json::json!(request.id);
    context
}

fn new_request(org_id: &str, workspace_id: &str, role: WorkspaceRole, note: Option<String>, context: &AuthorizationContext) -> AccessRequest {
    AccessRequest {
        id: format!("war_{}", uuid::Uuid::new_v4().simple()),
        org_id: org_id.to_owned(),
        workspace_id: workspace_id.to_owned(),
        requester_user_id: context.actor_user_id.clone(),
        requester_name: String::new(),
        requested_role: role,
        note,
        status: AccessRequestStatus::Pending,
        decided_by_user_id: None,
        decision_reason: None,
        granted_role: None,
        granted_expires_at: None,
        created_at: context.now,
        updated_at: context.now,
    }
}

// ── In memory ────────────────────────────────────────────────────────────────

impl Tables {
    /// In the organization: an unpaused membership, or a usable seat somewhere.
    fn has_org_standing(&self, org_id: &str, user_id: &str, now: i64) -> bool {
        self.active_org_role(org_id, user_id).is_some()
            || self.workspace_memberships.keys().any(|(org, workspace, user)| {
                org == org_id && user == user_id && self.active_workspace_role(org, workspace, user, now).is_some()
            })
    }

    fn named_request(&self, request: &AccessRequest) -> AccessRequest {
        AccessRequest {
            requester_name: self.users.get(&request.requester_user_id).cloned().unwrap_or_default(),
            ..request.clone()
        }
    }
}

#[async_trait]
impl AccessStore for InMemoryStore {
    async fn grant_workspace_seat(
        &self, org_id: &str, workspace_id: &str, user_id: &str, role: WorkspaceRole,
        expires_at: Option<i64>, context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError> {
        memory_write_workspace_seat(&mut self.tables.write(), org_id, workspace_id, user_id, role, expires_at, context)
    }

    async fn current_workspace_seat(
        &self, org_id: &str, workspace_id: &str, user_id: &str, now: i64,
    ) -> Result<Option<(WorkspaceRole, Option<i64>)>, StoreError> {
        let tables = self.tables.read();
        let key = (org_id.to_owned(), workspace_id.to_owned(), user_id.to_owned());
        Ok(tables.active_workspace_role(org_id, workspace_id, user_id, now)
            .map(|role| (role, tables.seat_expiry.get(&key).copied())))
    }

    async fn workspace_seat_holders(
        &self, org_id: &str, query: &str, role: Option<WorkspaceRole>, now: i64,
    ) -> Result<Vec<WorkspaceHolders>, StoreError> {
        let tables = self.tables.read();
        let needle = query.to_lowercase();
        let mut found: std::collections::BTreeMap<String, Vec<SeatHolder>> = Default::default();
        for (key, held) in &tables.workspace_memberships {
            let (org, workspace, user) = key;
            if org != org_id || role.is_some_and(|role| role != *held)
                || tables.active_workspace_role(org, workspace, user, now).is_none()
            {
                continue;
            }
            let display_name = tables.users.get(user).cloned().unwrap_or_default();
            if user.to_lowercase().contains(&needle) || display_name.to_lowercase().contains(&needle) {
                found.entry(workspace.clone()).or_default().push(SeatHolder {
                    user_id: user.clone(), display_name, role: *held, expires_at: tables.seat_expiry.get(key).copied(),
                });
            }
        }
        Ok(found.into_iter().map(|(workspace_id, mut holders)| {
            holders.sort_by(|a, b| a.user_id.cmp(&b.user_id));
            let total = holders.len() as i64;
            holders.truncate(HOLDER_SAMPLE);
            WorkspaceHolders { workspace_id, holders, total }
        }).collect())
    }

    async fn access_facts(&self, org_id: &str, workspace_id: &str, user_id: &str) -> Result<Option<AccessFacts>, StoreError> {
        let tables = self.tables.read();
        let member = (org_id.to_owned(), user_id.to_owned());
        let seat = (org_id.to_owned(), workspace_id.to_owned(), user_id.to_owned());
        Ok(tables.workspaces.get(&(org_id.to_owned(), workspace_id.to_owned())).map(|workspace| AccessFacts {
            state: workspace.state,
            org_role: tables.org_memberships.get(&member).copied(),
            paused_at: tables.paused_members.get(&member).copied(),
            seat: tables.workspace_memberships.get(&seat).map(|role| (*role, tables.seat_expiry.get(&seat).copied())),
        }))
    }

    async fn workspace_managers(&self, org_id: &str, workspace_id: &str, now: i64) -> Result<Vec<String>, StoreError> {
        let tables = self.tables.read();
        let mut managers: Vec<String> = tables.org_memberships.keys()
            .filter(|(org, user)| org == org_id && cognia_tenant_auth::actions::may_manage_workspace_members(
                tables.active_org_role(org, user), tables.active_workspace_role(org, workspace_id, user, now),
            ))
            .map(|(_, user)| user.clone())
            .collect();
        managers.sort();
        Ok(managers)
    }

    async fn create_access_request(
        &self, org_id: &str, workspace_id: &str, role: WorkspaceRole, note: Option<String>, context: AuthorizationContext,
    ) -> Result<AccessRequest, StoreError> {
        let mut tables = self.tables.write();
        let requester = context.actor_user_id.clone();
        let workspace = tables.workspaces.get(&(org_id.to_owned(), workspace_id.to_owned())).map(|workspace| workspace.state);
        let Some(state) = workspace.filter(|_| tables.has_org_standing(org_id, &requester, context.now)) else {
            return Err(StoreError::NotFound);
        };
        if state == WorkspaceState::Retired {
            return Err(StoreError::Refused("workspace_retired"));
        }
        let seat = tables.active_workspace_role(org_id, workspace_id, &requester, context.now);
        if cognia_tenant_auth::resolve_workspace_access(tables.active_org_role(org_id, &requester), seat).is_some() {
            return Err(StoreError::Refused("access_already_held"));
        }
        if tables.access_requests.values().any(|held| held.status == AccessRequestStatus::Pending
            && held.org_id == org_id && held.workspace_id == workspace_id && held.requester_user_id == requester)
        {
            return Err(StoreError::Refused("access_request_exists"));
        }
        let request = new_request(org_id, workspace_id, role, note, &context);
        tables.authorization_audit.push(request_audit_event(&request, "workspace.access.requested", Some(role), &context));
        tables.access_requests.insert(request.id.clone(), request.clone());
        Ok(tables.named_request(&request))
    }

    async fn access_request(&self, org_id: &str, id: &str) -> Result<Option<AccessRequest>, StoreError> {
        let tables = self.tables.read();
        Ok(tables.access_requests.get(id).filter(|request| request.org_id == org_id).map(|request| tables.named_request(request)))
    }

    async fn list_access_requests(&self, org_id: &str, query: &AccessRequestQuery) -> Result<AccessRequestPage, StoreError> {
        let tables = self.tables.read();
        let mut requests: Vec<AccessRequest> = tables.access_requests.values()
            .filter(|request| request.org_id == org_id
                && query.requester_user_id.as_ref().is_none_or(|user| *user == request.requester_user_id)
                && query.workspace_ids.as_ref().is_none_or(|ids| ids.contains(&request.workspace_id))
                && query.status.is_none_or(|status| status == request.status))
            .map(|request| tables.named_request(request))
            .collect();
        let total = requests.len() as i64;
        requests.sort_by_key(request_key);
        if !query.oldest_first {
            requests.reverse();
        }
        if let Some(after) = &query.after {
            requests.retain(|request| if query.oldest_first { request_key(request) > *after } else { request_key(request) < *after });
        }
        let next = crate::paging::cut(&mut requests, request_key);
        Ok(AccessRequestPage { requests, total, next })
    }

    async fn review_access_request(
        &self, org_id: &str, id: &str, decision: AccessDecision, context: AuthorizationContext,
    ) -> Result<AccessReview, StoreError> {
        let mut tables = self.tables.write();
        let mut request = tables.access_requests.get(id).filter(|request| request.org_id == org_id).cloned().ok_or(StoreError::NotFound)?;
        if request.status != AccessRequestStatus::Pending {
            return Err(RESOLVED);
        }
        let (workspace, requester) = (request.workspace_id.clone(), request.requester_user_id.clone());
        let key = (org_id.to_owned(), workspace.clone(), requester.clone());
        let requested = match &decision {
            AccessDecision::Approve { role, .. } => Some(role.unwrap_or(request.requested_role)),
            AccessDecision::Deny => None,
        };
        if requested.is_some() && tables.member_paused(org_id, &requester) {
            return Err(StoreError::Refused("member_paused"));
        }
        authorize_workspace_role_mutation(
            tables.active_org_role(org_id, &context.actor_user_id),
            tables.active_workspace_role(org_id, &workspace, &context.actor_user_id, context.now),
            tables.workspace_memberships.get(&key).copied(), requested,
        )?;
        let mut seated = false;
        if let AccessDecision::Approve { expires_at, .. } = decision {
            request.status = AccessRequestStatus::Approved;
            if let Some(role) = tables.active_workspace_role(org_id, &workspace, &requester, context.now) {
                (request.granted_role, request.granted_expires_at) = (Some(role), tables.seat_expiry.get(&key).copied());
            } else {
                if !tables.has_org_standing(org_id, &requester, context.now) {
                    return Err(StoreError::Refused("requester_ineligible"));
                }
                let role = requested.expect("an approval names a role");
                memory_write_workspace_seat(&mut tables, org_id, &workspace, &requester, role, expires_at, approval_context(&request, &context))?;
                (request.granted_role, request.granted_expires_at, seated) = (Some(role), expires_at, true);
            }
        } else {
            request.status = AccessRequestStatus::Denied;
        }
        request.decided_by_user_id = Some(context.actor_user_id.clone());
        request.decision_reason = Some(context.reason.clone());
        request.updated_at = context.now;
        let action = if requested.is_some() { "workspace.access.approved" } else { "workspace.access.denied" };
        tables.authorization_audit.push(request_audit_event(&request, action, request.granted_role, &context));
        tables.access_requests.insert(request.id.clone(), request.clone());
        Ok(AccessReview { request: tables.named_request(&request), seated })
    }

    async fn withdraw_access_request(&self, org_id: &str, id: &str, context: AuthorizationContext) -> Result<AccessRequest, StoreError> {
        let mut tables = self.tables.write();
        let request = tables.access_requests.get_mut(id)
            .filter(|request| request.org_id == org_id && request.requester_user_id == context.actor_user_id)
            .ok_or(StoreError::NotFound)?;
        if request.status != AccessRequestStatus::Pending {
            return Err(RESOLVED);
        }
        request.status = AccessRequestStatus::Withdrawn;
        request.updated_at = context.now;
        let request = request.clone();
        tables.authorization_audit.push(request_audit_event(&request, "workspace.access.withdrawn", None, &context));
        Ok(tables.named_request(&request))
    }
}

// ── Postgres ─────────────────────────────────────────────────────────────────

/// `r` is the request, `u` its requester, whom row security hides once they
/// have left the organization: their request stays, without a name.
const REQUEST_COLUMNS: &str = "r.id, r.org_id, r.workspace_id, r.requester_user_id, COALESCE(u.display_name, '') AS display_name, r.requested_role, r.note, \
     r.status, r.decided_by_user_id, r.decision_reason, r.granted_role, r.granted_expires_at, r.created_at, r.updated_at";

fn db(error: impl std::fmt::Display) -> StoreError {
    StoreError::Database(error.to_string())
}

fn seat_role(raw: &str) -> Result<WorkspaceRole, StoreError> {
    WorkspaceRole::parse(raw).map_err(|error| StoreError::Corrupt(error.to_string()))
}

fn request_from_row(row: &tokio_postgres::Row) -> Result<AccessRequest, StoreError> {
    let status: &str = row.get("status");
    Ok(AccessRequest {
        id: row.get("id"),
        org_id: row.get("org_id"),
        workspace_id: row.get("workspace_id"),
        requester_user_id: row.get("requester_user_id"),
        requester_name: row.get("display_name"),
        requested_role: seat_role(row.get("requested_role"))?,
        note: row.get("note"),
        status: AccessRequestStatus::parse(status).ok_or_else(|| StoreError::Corrupt(format!("access request status {status:?}")))?,
        decided_by_user_id: row.get("decided_by_user_id"),
        decision_reason: row.get("decision_reason"),
        granted_role: row.get::<_, Option<&str>>("granted_role").map(seat_role).transpose()?,
        granted_expires_at: row.get("granted_expires_at"),
        created_at: row.get("created_at"),
        updated_at: row.get("updated_at"),
    })
}

async fn pg_request(tx: &tokio_postgres::Transaction<'_>, org_id: &str, id: &str) -> Result<Option<AccessRequest>, StoreError> {
    tx.query_opt(
        &format!("SELECT {REQUEST_COLUMNS} FROM workspace_access_requests r LEFT JOIN users u ON u.id = r.requester_user_id WHERE r.org_id = $1 AND r.id = $2"),
        &[&org_id, &id],
    ).await.map_err(db)?.as_ref().map(request_from_row).transpose()
}

/// Leave `pending` exactly once. The row decides, whoever read it before.
async fn pg_resolve(tx: &tokio_postgres::Transaction<'_>, request: &AccessRequest) -> Result<(), StoreError> {
    let changed = tx.execute(
        "UPDATE workspace_access_requests SET status = $3, decided_by_user_id = $4, decision_reason = $5, \
           granted_role = $6, granted_expires_at = $7, updated_at = $8 \
         WHERE org_id = $1 AND id = $2 AND status = 'pending'",
        &[
            &request.org_id, &request.id, &request.status.as_str(), &request.decided_by_user_id, &request.decision_reason,
            &request.granted_role.map(WorkspaceRole::as_str), &request.granted_expires_at, &request.updated_at,
        ],
    ).await.map_err(db)?;
    if changed == 0 { Err(RESOLVED) } else { Ok(()) }
}

async fn pg_active_seat(
    tx: &tokio_postgres::Transaction<'_>, org_id: &str, workspace_id: &str, user_id: &str, now: i64,
) -> Result<Option<(WorkspaceRole, Option<i64>)>, StoreError> {
    tx.query_opt(
        "SELECT role, expires_at FROM unpaused_workspace_memberships \
         WHERE org_id = $1 AND workspace_id = $2 AND user_id = $3 AND (expires_at IS NULL OR expires_at > $4)",
        &[&org_id, &workspace_id, &user_id, &now],
    ).await.map_err(db)?.map(|row| Ok((seat_role(row.get(0))?, row.get(1)))).transpose()
}

/// The unpaused org role, and whether the person holds any standing at all.
async fn pg_org_standing(
    tx: &tokio_postgres::Transaction<'_>, org_id: &str, user_id: &str, now: i64,
) -> Result<(Option<OrgRole>, bool), StoreError> {
    let row = tx.query_one(
        "SELECT (SELECT role FROM org_memberships WHERE org_id = $1 AND user_id = $2 AND paused_at IS NULL), \
                EXISTS (SELECT 1 FROM unpaused_workspace_memberships WHERE org_id = $1 AND user_id = $2 \
                        AND (expires_at IS NULL OR expires_at > $3))",
        &[&org_id, &user_id, &now],
    ).await.map_err(db)?;
    let role = row.get::<_, Option<&str>>(0).map(OrgRole::parse).transpose().map_err(|error| StoreError::Corrupt(error.to_string()))?;
    Ok((role, role.is_some() || row.get::<_, bool>(1)))
}

#[async_trait]
impl AccessStore for PgStore {
    async fn grant_workspace_seat(
        &self, org_id: &str, workspace_id: &str, user_id: &str, role: WorkspaceRole,
        expires_at: Option<i64>, context: AuthorizationContext,
    ) -> Result<Vec<String>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let affected = pg_write_workspace_seat(&tx, org_id, workspace_id, user_id, role, expires_at, context).await?;
        tx.commit().await.map_err(db)?;
        Ok(affected)
    }

    async fn current_workspace_seat(
        &self, org_id: &str, workspace_id: &str, user_id: &str, now: i64,
    ) -> Result<Option<(WorkspaceRole, Option<i64>)>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        pg_active_seat(&tx, org_id, workspace_id, user_id, now).await
    }

    async fn workspace_seat_holders(
        &self, org_id: &str, query: &str, role: Option<WorkspaceRole>, now: i64,
    ) -> Result<Vec<WorkspaceHolders>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let rows = tx.query(
            "SELECT workspace_id, user_id, display_name, role, expires_at, total FROM ( \
               SELECT m.workspace_id, m.user_id, u.display_name, m.role, m.expires_at, \
                      count(*) OVER (PARTITION BY m.workspace_id) AS total, \
                      row_number() OVER (PARTITION BY m.workspace_id ORDER BY m.user_id) AS place \
               FROM unpaused_workspace_memberships m JOIN users u ON u.id = m.user_id \
               WHERE m.org_id = $1 AND (m.expires_at IS NULL OR m.expires_at > $2) \
                 AND ($3::text IS NULL OR m.role = $3) \
                 AND ($4::text = '' OR strpos(lower(m.user_id), lower($4)) > 0 OR strpos(lower(u.display_name), lower($4)) > 0) \
             ) held WHERE place <= $5 ORDER BY workspace_id, user_id",
            &[&org_id, &now, &role.map(WorkspaceRole::as_str), &query, &(HOLDER_SAMPLE as i64)],
        ).await.map_err(db)?;
        let mut found: Vec<WorkspaceHolders> = Vec::new();
        for row in rows {
            let workspace_id: String = row.get(0);
            if found.last().is_none_or(|last| last.workspace_id != workspace_id) {
                found.push(WorkspaceHolders { workspace_id, holders: Vec::new(), total: row.get(5) });
            }
            found.last_mut().expect("pushed above").holders.push(SeatHolder {
                user_id: row.get(1), display_name: row.get(2), role: seat_role(row.get(3))?, expires_at: row.get(4),
            });
        }
        Ok(found)
    }

    async fn access_facts(&self, org_id: &str, workspace_id: &str, user_id: &str) -> Result<Option<AccessFacts>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let Some(row) = tx.query_opt(
            "SELECT w.state, o.role, o.paused_at, m.role, m.expires_at FROM workspaces w \
             LEFT JOIN org_memberships o ON o.org_id = w.org_id AND o.user_id = $3 \
             LEFT JOIN workspace_memberships m ON m.org_id = w.org_id AND m.workspace_id = w.id AND m.user_id = $3 \
             WHERE w.org_id = $1 AND w.id = $2",
            &[&org_id, &workspace_id, &user_id],
        ).await.map_err(db)? else { return Ok(None) };
        Ok(Some(AccessFacts {
            state: WorkspaceState::parse(row.get(0))?,
            org_role: row.get::<_, Option<&str>>(1).map(OrgRole::parse).transpose().map_err(|error| StoreError::Corrupt(error.to_string()))?,
            paused_at: row.get(2),
            seat: row.get::<_, Option<&str>>(3).map(seat_role).transpose()?.map(|role| (role, row.get(4))),
        }))
    }

    async fn workspace_managers(&self, org_id: &str, workspace_id: &str, now: i64) -> Result<Vec<String>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let rows = tx.query(
            "SELECT o.user_id, o.role, m.role FROM org_memberships o \
             LEFT JOIN workspace_memberships m ON m.org_id = o.org_id AND m.workspace_id = $2 AND m.user_id = o.user_id \
               AND (m.expires_at IS NULL OR m.expires_at > $3) \
             WHERE o.org_id = $1 AND o.paused_at IS NULL AND (o.role IN ('owner', 'admin') OR m.role = 'maintainer') \
             ORDER BY o.user_id",
            &[&org_id, &workspace_id, &now],
        ).await.map_err(db)?;
        let mut managers = Vec::new();
        for row in rows {
            let org_role = OrgRole::parse(row.get(1)).map_err(|error| StoreError::Corrupt(error.to_string()))?;
            let seat = row.get::<_, Option<&str>>(2).map(seat_role).transpose()?;
            if cognia_tenant_auth::actions::may_manage_workspace_members(Some(org_role), seat) {
                managers.push(row.get(0));
            }
        }
        Ok(managers)
    }

    async fn create_access_request(
        &self, org_id: &str, workspace_id: &str, role: WorkspaceRole, note: Option<String>, context: AuthorizationContext,
    ) -> Result<AccessRequest, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let requester = context.actor_user_id.as_str();
        // Shared with every membership writer, so the standing read here
        // still holds when the request commits.
        crate::chat_store::pg_lock_invite_standing(&tx, org_id, false).await?;
        let state = tx.query_opt("SELECT state FROM workspaces WHERE org_id = $1 AND id = $2 FOR SHARE", &[&org_id, &workspace_id])
            .await.map_err(db)?.map(|row| WorkspaceState::parse(row.get(0))).transpose()?;
        let (org_role, standing) = pg_org_standing(&tx, org_id, requester, context.now).await?;
        let Some(state) = state.filter(|_| standing) else {
            return Err(StoreError::NotFound);
        };
        if state == WorkspaceState::Retired {
            return Err(StoreError::Refused("workspace_retired"));
        }
        let seat = pg_active_seat(&tx, org_id, workspace_id, requester, context.now).await?;
        if cognia_tenant_auth::resolve_workspace_access(org_role, seat.map(|(role, _)| role)).is_some() {
            return Err(StoreError::Refused("access_already_held"));
        }
        let request = new_request(org_id, workspace_id, role, note, &context);
        let created = tx.execute(
            "INSERT INTO workspace_access_requests \
               (id, org_id, workspace_id, requester_user_id, requested_role, note, created_at, updated_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $7) \
             ON CONFLICT (org_id, workspace_id, requester_user_id) WHERE status = 'pending' DO NOTHING",
            &[&request.id, &org_id, &workspace_id, &requester, &role.as_str(), &request.note, &context.now],
        ).await.map_err(db)?;
        if created == 0 {
            return Err(StoreError::Refused("access_request_exists"));
        }
        insert_authorization_audit(&tx, &request_audit_event(&request, "workspace.access.requested", Some(role), &context)).await?;
        let request = pg_request(&tx, org_id, &request.id).await?.ok_or(StoreError::NotFound)?;
        tx.commit().await.map_err(db)?;
        Ok(request)
    }

    async fn access_request(&self, org_id: &str, id: &str) -> Result<Option<AccessRequest>, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        pg_request(&tx, org_id, id).await
    }

    async fn list_access_requests(&self, org_id: &str, query: &AccessRequestQuery) -> Result<AccessRequestPage, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        const MATCHES: &str = "r.org_id = $1 AND ($2::text IS NULL OR r.requester_user_id = $2) \
            AND ($3::text[] IS NULL OR r.workspace_id = ANY($3)) AND ($4::text IS NULL OR r.status = $4)";
        let status = query.status.map(AccessRequestStatus::as_str);
        let total = tx.query_one(
            &format!("SELECT count(*) FROM workspace_access_requests r WHERE {MATCHES}"),
            &[&org_id, &query.requester_user_id, &query.workspace_ids, &status],
        ).await.map_err(db)?.get(0);
        let (past, order) = if query.oldest_first { (">", "ASC") } else { ("<", "DESC") };
        let (at, id) = query.after.as_ref().map(|(at, id)| (*at, id.as_str())).unzip();
        let mut requests = tx.query(
            &format!(
                "SELECT {REQUEST_COLUMNS} FROM workspace_access_requests r LEFT JOIN users u ON u.id = r.requester_user_id \
                 WHERE {MATCHES} AND ($5::bigint IS NULL OR (r.created_at, r.id) {past} ($5, $6::text)) \
                 ORDER BY r.created_at {order}, r.id {order} LIMIT $7"
            ),
            &[&org_id, &query.requester_user_id, &query.workspace_ids, &status, &at, &id, &(crate::paging::PAGE_ROWS as i64 + 1)],
        ).await.map_err(db)?.iter().map(request_from_row).collect::<Result<Vec<_>, _>>()?;
        let next = crate::paging::cut(&mut requests, request_key);
        Ok(AccessRequestPage { requests, total, next })
    }

    async fn review_access_request(
        &self, org_id: &str, id: &str, decision: AccessDecision, context: AuthorizationContext,
    ) -> Result<AccessReview, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        // Membership locks come first, as everywhere; the request row is
        // taken last, by the update that resolves it.
        let mut request = pg_request(&tx, org_id, id).await?.ok_or(StoreError::NotFound)?;
        if request.status != AccessRequestStatus::Pending {
            return Err(RESOLVED);
        }
        let (workspace, requester) = (request.workspace_id.clone(), request.requester_user_id.clone());
        let requested = match &decision {
            AccessDecision::Approve { role, .. } => Some(role.unwrap_or(request.requested_role)),
            AccessDecision::Deny => None,
        };
        pg_authorize_workspace_mutation(&tx, org_id, &workspace, &context.actor_user_id, &requester, requested, context.now).await?;
        let mut seated = false;
        if let AccessDecision::Approve { expires_at, .. } = decision {
            request.status = AccessRequestStatus::Approved;
            if let Some((role, end)) = pg_active_seat(&tx, org_id, &workspace, &requester, context.now).await? {
                (request.granted_role, request.granted_expires_at) = (Some(role), end);
            } else {
                if !pg_org_standing(&tx, org_id, &requester, context.now).await?.1 {
                    return Err(StoreError::Refused("requester_ineligible"));
                }
                let role = requested.expect("an approval names a role");
                pg_write_workspace_seat(&tx, org_id, &workspace, &requester, role, expires_at, approval_context(&request, &context)).await?;
                (request.granted_role, request.granted_expires_at, seated) = (Some(role), expires_at, true);
            }
        } else {
            request.status = AccessRequestStatus::Denied;
        }
        request.decided_by_user_id = Some(context.actor_user_id.clone());
        request.decision_reason = Some(context.reason.clone());
        request.updated_at = context.now;
        pg_resolve(&tx, &request).await?;
        let action = if requested.is_some() { "workspace.access.approved" } else { "workspace.access.denied" };
        insert_authorization_audit(&tx, &request_audit_event(&request, action, request.granted_role, &context)).await?;
        tx.commit().await.map_err(db)?;
        Ok(AccessReview { request, seated })
    }

    async fn withdraw_access_request(&self, org_id: &str, id: &str, context: AuthorizationContext) -> Result<AccessRequest, StoreError> {
        let mut client = self.client().await?;
        let tx = self.scoped(&mut client, org_id).await?;
        let mut request = pg_request(&tx, org_id, id).await?
            .filter(|request| request.requester_user_id == context.actor_user_id)
            .ok_or(StoreError::NotFound)?;
        if request.status != AccessRequestStatus::Pending {
            return Err(RESOLVED);
        }
        request.status = AccessRequestStatus::Withdrawn;
        request.updated_at = context.now;
        pg_resolve(&tx, &request).await?;
        insert_authorization_audit(&tx, &request_audit_event(&request, "workspace.access.withdrawn", None, &context)).await?;
        tx.commit().await.map_err(db)?;
        Ok(request)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn context(actor: &str) -> AuthorizationContext {
        AuthorizationContext {
            actor_user_id: actor.into(),
            reason: "test".into(),
            request_id: "req".into(),
            grant_id: None,
            source: serde_json::Value::Null,
            now: 10,
        }
    }

    #[test]
    fn a_status_reads_back_as_written_and_nothing_else_does() {
        for status in [
            AccessRequestStatus::Pending, AccessRequestStatus::Approved,
            AccessRequestStatus::Denied, AccessRequestStatus::Withdrawn,
        ] {
            assert_eq!(AccessRequestStatus::parse(status.as_str()), Some(status));
            assert_eq!(serde_json::to_value(status).unwrap(), status.as_str());
        }
        assert_eq!(AccessRequestStatus::parse("Pending"), None);
    }

    #[test]
    fn an_approval_only_ever_creates_the_seat_and_names_its_request() {
        let request = new_request("org", "ws", WorkspaceRole::Viewer, None, &context("u1"));
        let source = approval_context(&request, &context("admin")).source;
        assert_eq!(source["createOnly"], true);
        assert_eq!(source["admitGuest"], true);
        assert_eq!(source["accessRequestId"], request.id);
    }

    #[test]
    fn a_new_request_is_pending_and_belongs_to_whoever_asked() {
        let request = new_request("org", "ws", WorkspaceRole::Member, Some("why".into()), &context("u1"));
        assert_eq!(request.requester_user_id, "u1");
        assert_eq!(request.status, AccessRequestStatus::Pending);
        assert_eq!((request.created_at, request.granted_role), (10, None));
    }
}
