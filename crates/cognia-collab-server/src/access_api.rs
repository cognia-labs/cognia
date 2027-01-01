//! Reaching a shared workspace: seating several people at once, finding whose
//! seat is where, saying why someone may or may not act, and asking for a seat.
use std::collections::BTreeSet;

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use cognia_tenant_auth::{
    actions::{actions_for, may_manage_workspace_members, org_actions_for, Action},
    grant::GrantClaims,
    membership::{resolve_workspace_access, WorkspaceAccessVia},
    OrgRole, WorkspaceRole,
};
use serde::{Deserialize, Serialize};

use crate::{
    api::{authorization, authorization_context, authorize_org_management, check_seat_end, trimmed, AppState, Failure},
    auth::{caller_membership, grant_covers, readable_scope, verify_grant, AuthError},
    feed::FeedFrame,
    notifications::{self, Draft, NotificationKind, NotificationSubject},
    paging,
    store::{
        access::{AccessDecision, AccessFacts, AccessRequest, AccessRequestQuery, AccessRequestStatus, WorkspaceHolders},
        StoreError, WorkspaceState,
    },
};

/// The most people one batch seats.
pub const MAX_BATCH_MEMBERS: usize = 100;
/// The longest note a request carries, in characters.
pub const MAX_NOTE_CHARS: usize = 500;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/v1/orgs/{org_id}/workspaces/{workspace_id}/members/batch", post(assign_members))
        .route("/v1/orgs/{org_id}/workspace-seats", get(workspace_seats))
        .route("/v1/orgs/{org_id}/access-explanations", get(explain_access))
        .route("/v1/orgs/{org_id}/workspaces/{workspace_id}/access-requests", post(request_access))
        .route("/v1/orgs/{org_id}/access-requests", get(list_requests))
        .route("/v1/orgs/{org_id}/access-requests/{id}/review", post(review_request))
        .route("/v1/orgs/{org_id}/access-requests/{id}/withdraw", post(withdraw_request))
}

fn stated_reason(raw: &str) -> Result<String, Failure> {
    match raw.trim() {
        "" => Err(Failure::BadRequest("reason must not be blank".into())),
        reason => Ok(reason.to_owned()),
    }
}

/// Refuse a caller who may not manage this workspace's members.
async fn require_member_management(state: &AppState, claims: &GrantClaims, workspace_id: &str) -> Result<(), Failure> {
    let caller = caller_membership(state.store.as_ref(), claims, Some(workspace_id)).await?;
    if may_manage_workspace_members(caller.org_role, caller.workspace_role) { Ok(()) } else { Err(AuthError::Forbidden.into()) }
}

/// A committed seat takes effect everywhere: live tickets minted under the
/// person's earlier standing end, and every reader of the roster hears of it.
async fn announce_seat(state: &AppState, org_id: &str, workspace_id: &str, user_id: &str) {
    state.canvas_hub.revoke_user_tickets(org_id, Some(workspace_id), user_id).await;
    crate::feed::publish(state, org_id, FeedFrame::membership(user_id, Some(workspace_id)));
}

// ── Several seats at once ────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BatchBody {
    user_ids: Vec<String>,
    role: WorkspaceRole,
    expires_at: Option<i64>,
    reason: String,
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "lowercase", rename_all_fields = "camelCase")]
enum BatchOutcome {
    Assigned { role: WorkspaceRole, #[serde(skip_serializing_if = "Option::is_none")] expires_at: Option<i64> },
    /// Already seated: what they hold, which this request left alone.
    Existing { role: WorkspaceRole, #[serde(skip_serializing_if = "Option::is_none")] expires_at: Option<i64> },
    Failed { reason: &'static str },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BatchResult {
    user_id: String,
    #[serde(flatten)]
    outcome: BatchOutcome,
}

#[derive(Debug, Serialize)]
struct BatchResponse {
    results: Vec<BatchResult>,
}

/// Seat several people. Each person is one grant with its own transaction,
/// judged exactly as `PUT …/members/{user_id}` judges it, so one refusal
/// costs nobody else their seat.
async fn assign_members(
    State(state): State<AppState>, Path((org_id, workspace_id)): Path<(String, String)>, headers: HeaderMap,
    Json(body): Json<BatchBody>,
) -> Result<Json<BatchResponse>, Failure> {
    let reason = stated_reason(&body.reason)?;
    let mut seen = BTreeSet::new();
    let people: Vec<String> = body.user_ids.into_iter().filter(|user| seen.insert(user.clone())).collect();
    if people.is_empty() || people.len() > MAX_BATCH_MEMBERS {
        return Err(Failure::BadRequest(format!("userIds must name 1 to {MAX_BATCH_MEMBERS} people")));
    }
    let now = (state.now)();
    check_seat_end(body.expires_at, now)?;
    let claims = verify_grant(&state.signer, authorization(&headers), &org_id).await?;
    require_member_management(&state, &claims, &workspace_id).await?;
    let workspace = state.store.workspace_state(&org_id, &workspace_id).await?.ok_or(StoreError::NotFound)?;
    if let Some(refusal) = workspace.write_refusal() {
        return Err(refusal.into());
    }
    let mut context = authorization_context(&claims, &headers, reason, now);
    context.source["createOnly"] = serde_json::Value::Bool(true);
    let mut results = Vec::with_capacity(people.len());
    for user_id in people {
        let granted = state.store
            .grant_workspace_seat(&org_id, &workspace_id, &user_id, body.role, body.expires_at, context.clone())
            .await;
        let outcome = match granted {
            Ok(affected) => {
                state.chat_hub.revoke_user_tickets(&org_id, &affected, &user_id).await;
                announce_seat(&state, &org_id, &workspace_id, &user_id).await;
                BatchOutcome::Assigned { role: body.role, expires_at: body.expires_at }
            }
            Err(error) => refused_seat(&state, &org_id, &workspace_id, &user_id, now, error).await,
        };
        results.push(BatchResult { user_id, outcome });
    }
    Ok(Json(BatchResponse { results }))
}

/// Why one person was not seated. Whoever holds a seat already (a guest or a
/// maintainer included, whom the grant refuses for other reasons) is reported
/// with the seat they hold.
async fn refused_seat(state: &AppState, org_id: &str, workspace_id: &str, user_id: &str, now: i64, error: StoreError) -> BatchOutcome {
    if matches!(error, StoreError::Refused("seat_already_exists") | StoreError::Forbidden | StoreError::NotFound) {
        if let Ok(Some((role, expires_at))) = state.store.current_workspace_seat(org_id, workspace_id, user_id, now).await {
            return BatchOutcome::Existing { role, expires_at };
        }
    }
    BatchOutcome::Failed { reason: match error {
        StoreError::Refused(reason) => reason,
        StoreError::Forbidden => "forbidden",
        StoreError::NotFound => "not_found",
        error => {
            tracing::warn!(%error, "a batch seat could not be written");
            "storage_unavailable"
        }
    } }
}

// ── Whose seat is where ──────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
struct SeatsQuery {
    q: Option<String>,
    role: Option<WorkspaceRole>,
}

#[derive(Debug, Serialize)]
struct SeatsResponse {
    workspaces: Vec<WorkspaceHolders>,
}

/// The workspaces a person, or anyone in a role, is seated in. For the
/// organization's owners and admins, who read every roster anyway.
async fn workspace_seats(
    State(state): State<AppState>, Path(org_id): Path<String>, Query(query): Query<SeatsQuery>, headers: HeaderMap,
) -> Result<Json<SeatsResponse>, Failure> {
    authorize_org_management(&state, &org_id, &headers).await?;
    let q = trimmed(&query.q).unwrap_or_default();
    if q.is_empty() && query.role.is_none() {
        return Err(Failure::BadRequest("name a person (q) or a role".into()));
    }
    let workspaces = state.store.workspace_seat_holders(&org_id, &q, query.role, (state.now)()).await?;
    Ok(Json(SeatsResponse { workspaces }))
}

// ── Why someone may act ──────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExplanationQuery {
    user_id: String,
    workspace_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExplainedSeat {
    role: WorkspaceRole,
    expires_at: Option<i64>,
    /// False once the seat has run out, before the sweeper removes it.
    active: bool,
}

#[derive(Debug, Serialize)]
struct AccessSource {
    via: WorkspaceAccessVia,
    role: WorkspaceRole,
}

#[derive(Debug, Serialize)]
struct ExplainedAction {
    action: Action,
    allowed: bool,
    reason: Option<&'static str>,
}

#[derive(Debug, Serialize)]
struct WithoutSeat {
    actions: Vec<Action>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Explanation {
    user_id: String,
    workspace_id: String,
    workspace_state: WorkspaceState,
    org_role: Option<OrgRole>,
    paused_at: Option<i64>,
    seat: Option<ExplainedSeat>,
    /// Every standing that opens the workspace today, the deciding one first.
    sources: Vec<AccessSource>,
    actions: Vec<ExplainedAction>,
    /// What would remain if the seat were removed.
    without_seat: WithoutSeat,
}

/// The refusal a workspace that is not active gives `action`; reading it is
/// the one thing its state never refuses.
fn state_refusal(state: WorkspaceState, action: Action) -> Option<&'static str> {
    match state.write_refusal() {
        Some(StoreError::Refused(reason)) if action != Action::WorkspaceRead => Some(reason),
        _ => None,
    }
}

/// Ask the published action matrix the same question with the pause lifted,
/// the seat's end lifted, then both: the first answer that turns to yes names
/// what stands in the way.
fn explain(user_id: String, workspace_id: String, facts: AccessFacts, now: i64) -> Explanation {
    let paused = facts.paused_at.is_some();
    let seat_active = facts.seat.is_some_and(|(_, end)| end.is_none_or(|at| at > now));
    let held = facts.seat.map(|(role, _)| role);
    let org = facts.org_role.filter(|_| !paused);
    let seat = held.filter(|_| seat_active && !paused);
    let org_scoped = org_actions_for(Some(OrgRole::Owner));
    let scoped = |org: Option<OrgRole>, seat: Option<WorkspaceRole>| -> Vec<Action> {
        actions_for(org, seat).into_iter().filter(|action| !org_scoped.contains(action)).collect()
    };
    let effective = scoped(org, seat);
    let unpaused = scoped(facts.org_role, held.filter(|_| seat_active));
    let unexpired = scoped(org, held.filter(|_| !paused));
    let unhindered = scoped(facts.org_role, held);
    let standing = resolve_workspace_access(facts.org_role, held).is_some();
    let actions = Action::ALL.into_iter().filter(|action| !org_scoped.contains(action)).map(|action| {
        let reason = if effective.contains(&action) {
            state_refusal(facts.state, action)
        } else if unpaused.contains(&action) {
            Some("member_paused")
        } else if unexpired.contains(&action) {
            Some("seat_expired")
        } else if unhindered.contains(&action) {
            Some("member_paused")
        } else if standing {
            Some("role_insufficient")
        } else {
            Some("no_standing")
        };
        ExplainedAction { action, allowed: reason.is_none(), reason }
    }).collect();
    let sources = [resolve_workspace_access(org, None), seat.and_then(|seat| resolve_workspace_access(None, Some(seat)))]
        .into_iter().flatten().map(|access| AccessSource { via: access.via, role: access.role }).collect();
    Explanation {
        user_id, workspace_id, workspace_state: facts.state, org_role: facts.org_role, paused_at: facts.paused_at,
        seat: facts.seat.map(|(role, expires_at)| ExplainedSeat { role, expires_at, active: seat_active }),
        sources, actions,
        without_seat: WithoutSeat {
            actions: scoped(org, None).into_iter().filter(|action| state_refusal(facts.state, *action).is_none()).collect(),
        },
    }
}

async fn explain_access(
    State(state): State<AppState>, Path(org_id): Path<String>, Query(query): Query<ExplanationQuery>, headers: HeaderMap,
) -> Result<Json<Explanation>, Failure> {
    authorize_org_management(&state, &org_id, &headers).await?;
    let facts = state.store.access_facts(&org_id, &query.workspace_id, &query.user_id).await?.ok_or(StoreError::NotFound)?;
    Ok(Json(explain(query.user_id, query.workspace_id, facts, (state.now)())))
}

// ── Asking for a seat ────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum RequestableRole { Viewer, Member }

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RequestBody {
    role: RequestableRole,
    note: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct RequestsQuery {
    mine: bool,
    workspace_id: Option<String>,
    status: Option<AccessRequestStatus>,
    cursor: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RequestsResponse {
    requests: Vec<AccessRequest>,
    total: i64,
    next_cursor: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Decision { Approve, Deny }

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReviewBody {
    decision: Decision,
    role: Option<WorkspaceRole>,
    expires_at: Option<i64>,
    reason: String,
}

fn publish_request(state: &AppState, org_id: &str, request: &AccessRequest) {
    for frame in FeedFrame::access_request(&request.id, &request.workspace_id, &request.requester_user_id) {
        crate::feed::publish(state, org_id, frame);
    }
}

fn request_draft(recipient: &str, kind: NotificationKind, request: &AccessRequest) -> Draft {
    Draft {
        recipient_user_id: recipient.to_owned(),
        kind,
        subject: NotificationSubject { entity: "access_request".into(), id: request.id.clone() },
        dedupe_key: format!("{}:{}", kind.as_str(), request.id),
    }
}

async fn request_access(
    State(state): State<AppState>, Path((org_id, workspace_id)): Path<(String, String)>, headers: HeaderMap,
    Json(body): Json<RequestBody>,
) -> Result<(StatusCode, Json<AccessRequest>), Failure> {
    let note = trimmed(&body.note);
    if note.as_ref().is_some_and(|note| note.chars().count() > MAX_NOTE_CHARS) {
        return Err(Failure::BadRequest(format!("note must be at most {MAX_NOTE_CHARS} characters")));
    }
    let role = match body.role { RequestableRole::Viewer => WorkspaceRole::Viewer, RequestableRole::Member => WorkspaceRole::Member };
    let claims = verify_grant(&state.signer, authorization(&headers), &org_id).await?;
    if !grant_covers(&claims, Some(&workspace_id)) {
        return Err(StoreError::NotFound.into());
    }
    let context = authorization_context(&claims, &headers, note.clone().unwrap_or_else(|| "workspace access requested".into()), (state.now)());
    let request = state.store.create_access_request(&org_id, &workspace_id, role, note, context).await?;
    publish_request(&state, &org_id, &request);
    // The request stands even if its reviewers cannot be told.
    match state.store.workspace_managers(&org_id, &workspace_id, (state.now)()).await {
        Ok(managers) => {
            let drafts = managers.iter().map(|user| request_draft(user, NotificationKind::AccessRequested, &request)).collect();
            notifications::deliver(&state, &org_id, &workspace_id, &request.requester_user_id, drafts).await;
        }
        Err(error) => tracing::warn!(%error, "the reviewers of an access request were not notified"),
    }
    Ok((StatusCode::CREATED, Json(request)))
}

/// The caller's own requests, the newest first, or those they may decide, the
/// longest waiting first: an org manager's are the whole organization's, a
/// maintainer's their own workspaces'.
async fn list_requests(
    State(state): State<AppState>, Path(org_id): Path<String>, Query(query): Query<RequestsQuery>, headers: HeaderMap,
) -> Result<Json<RequestsResponse>, Failure> {
    let claims = verify_grant(&state.signer, authorization(&headers), &org_id).await?;
    let named = trimmed(&query.workspace_id);
    // A grant minted for one workspace answers about that workspace alone.
    let named = match (&claims.workspace_id, named) {
        (Some(scoped), None) => Some(scoped.clone()),
        (_, named) => named,
    };
    if !grant_covers(&claims, named.as_deref()) {
        return Err(AuthError::Forbidden.into());
    }
    let mut filter = AccessRequestQuery {
        status: query.status,
        oldest_first: !query.mine,
        after: paging::decode(query.cursor.as_deref())?,
        ..Default::default()
    };
    if query.mine {
        if claims.workspace_id.is_none() {
            // Someone removed from the organization reads nothing.
            readable_scope(state.store.as_ref(), &claims).await?;
        }
        filter.requester_user_id = Some(claims.user_id.to_string());
        filter.workspace_ids = named.map(|id| vec![id]);
    } else if let Some(workspace_id) = named {
        require_member_management(&state, &claims, &workspace_id).await?;
        filter.workspace_ids = Some(vec![workspace_id]);
    } else {
        let user = claims.user_id.as_str();
        let org_role = state.store.membership(&org_id, user, None).await?.org_role;
        if !org_role.is_some_and(OrgRole::can_traverse_workspaces) {
            let managed: Vec<String> = state.store.list_workspace_memberships(&org_id, user).await?.into_iter()
                .filter(|seat| may_manage_workspace_members(org_role, Some(seat.role)))
                .map(|seat| seat.workspace_id)
                .collect();
            if managed.is_empty() {
                return Err(AuthError::Forbidden.into());
            }
            filter.workspace_ids = Some(managed);
        }
    }
    let page = state.store.list_access_requests(&org_id, &filter).await?;
    Ok(Json(RequestsResponse { requests: page.requests, total: page.total, next_cursor: page.next.as_ref().map(paging::encode) }))
}

async fn review_request(
    State(state): State<AppState>, Path((org_id, id)): Path<(String, String)>, headers: HeaderMap, Json(body): Json<ReviewBody>,
) -> Result<Json<AccessRequest>, Failure> {
    let reason = stated_reason(&body.reason)?;
    let now = (state.now)();
    let decision = match body.decision {
        Decision::Approve => {
            check_seat_end(body.expires_at, now)?;
            AccessDecision::Approve { role: body.role, expires_at: body.expires_at }
        }
        Decision::Deny if body.role.is_some() || body.expires_at.is_some() => {
            return Err(Failure::BadRequest("role and expiresAt belong to an approval".into()));
        }
        Decision::Deny => AccessDecision::Deny,
    };
    let claims = verify_grant(&state.signer, authorization(&headers), &org_id).await?;
    let request = state.store.access_request(&org_id, &id).await?.ok_or(StoreError::NotFound)?;
    if let Err(refusal) = require_member_management(&state, &claims, &request.workspace_id).await {
        // Its author knows the request exists. Nobody else learns it.
        return Err(match refusal {
            Failure::Auth(AuthError::Forbidden) if request.requester_user_id != claims.user_id.as_str() => StoreError::NotFound.into(),
            refusal => refusal,
        });
    }
    let context = authorization_context(&claims, &headers, reason, now);
    let review = state.store.review_access_request(&org_id, &id, decision, context).await?;
    let request = review.request;
    if review.seated {
        announce_seat(&state, &org_id, &request.workspace_id, &request.requester_user_id).await;
    }
    publish_request(&state, &org_id, &request);
    // Someone denied still cannot open the workspace, so the answer names it
    // only once they can.
    let opened = (request.status == AccessRequestStatus::Approved).then_some(request.workspace_id.as_str());
    let draft = request_draft(&request.requester_user_id, NotificationKind::AccessDecided, &request);
    notifications::deliver_to_one(&state, &org_id, opened, claims.user_id.as_str(), draft).await;
    Ok(Json(request))
}

async fn withdraw_request(
    State(state): State<AppState>, Path((org_id, id)): Path<(String, String)>, headers: HeaderMap,
) -> Result<Json<AccessRequest>, Failure> {
    let claims = verify_grant(&state.signer, authorization(&headers), &org_id).await?;
    let context = authorization_context(&claims, &headers, "workspace access request withdrawn".into(), (state.now)());
    let request = state.store.withdraw_access_request(&org_id, &id, context).await?;
    publish_request(&state, &org_id, &request);
    Ok(Json(request))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::Arc, time::Duration};

    use axum::{body::{to_bytes, Body}, http::Request};
    use cognia_tenant_auth::{grant::{GrantClaims, GrantSigner}, oidc::TestAuthenticator, OrgId, UserId};
    use serde_json::{json, Value};
    use tower::ServiceExt;

    use crate::store::{access::AccessStore, InMemoryStore, OperatorBootstrap, PgConnectOptions, PgStore};

    const ORG: &str = "org_acme00000000000000000";
    const DAY: i64 = 86_400_000;
    const OWNER: &str = "usr_aaaaaaaaaaaaaaaaaaaaaaaa";
    /// Maintains `w`.
    const MAINT: &str = "usr_bbbbbbbbbbbbbbbbbbbbbbbb";
    /// Organization members without a seat.
    const PLAIN: &str = "usr_cccccccccccccccccccccccc";
    const EXTRA: &str = "usr_dddddddddddddddddddddddd";
    const LEAVER: &str = "usr_eeeeeeeeeeeeeeeeeeeeeeee";
    const LATER: &str = "usr_ffffffffffffffffffffffff";
    /// Holds a seat in `x` and nothing else.
    const GUEST: &str = "usr_111111111111111111111111";
    /// Views `w`, and is on leave.
    const PAUSED: &str = "usr_222222222222222222222222";
    /// Was a member of `w` until a moment ago.
    const LAPSED: &str = "usr_333333333333333333333333";
    const OUTSIDER: &str = "usr_444444444444444444444444";

    const PEOPLE: [(&str, &str); 10] = [
        (OWNER, "Olive"), (MAINT, "Mia"), (PLAIN, "Pat 100%"), (EXTRA, "Eve"), (LEAVER, "Lou"),
        (LATER, "Lea"), (GUEST, "Gus"), (PAUSED, "Pip"), (LAPSED, "Lars"), (OUTSIDER, "Otto"),
    ];

    struct Plane { state: AppState, now: i64 }

    impl Plane {
        fn new(mut state: AppState, now: i64) -> Self {
            state.now = Arc::new(move || now);
            Self { state, now }
        }

        async fn call(&self, method: &str, path: &str, user: &str, body: Value) -> (StatusCode, Value) {
            let grant = GrantClaims::issue(UserId::parse(user).unwrap(), OrgId::parse(ORG).unwrap(), None, Duration::from_secs(300)).unwrap();
            let request = Request::builder().method(method).uri(format!("/v1/orgs/{ORG}/{path}"))
                .header("authorization", format!("Bearer {}", self.state.signer.sign(&grant).unwrap()))
                .header("content-type", "application/json").body(Body::from(body.to_string())).unwrap();
            let response = crate::router(self.state.clone()).oneshot(request).await.unwrap();
            let status = response.status();
            let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
            (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
        }

        async fn get(&self, path: &str, user: &str) -> (StatusCode, Value) { self.call("GET", path, user, Value::Null).await }

        async fn ask(&self, user: &str, workspace: &str) -> String {
            let (status, body) = self.call("POST", &format!("workspaces/{workspace}/access-requests"), user, json!({"role": "member"})).await;
            assert_eq!(status, StatusCode::CREATED, "{body}");
            body["id"].as_str().unwrap().to_owned()
        }

        async fn review(&self, id: &str, user: &str, body: Value) -> (StatusCode, Value) {
            self.call("POST", &format!("access-requests/{id}/review"), user, body).await
        }

        async fn seat(&self, workspace: &str, user: &str) -> Option<(WorkspaceRole, Option<i64>)> {
            self.state.store.current_workspace_seat(ORG, workspace, user, self.now).await.unwrap()
        }

        async fn notices(&self, user: &str) -> Vec<Value> {
            let (status, body) = self.get("notifications", user).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            body["notifications"].as_array().unwrap().clone()
        }
    }

    fn refused(answer: &(StatusCode, Value), reason: &str) -> bool {
        answer.0 == StatusCode::CONFLICT && answer.1 == json!({"error": reason, "reason": reason})
    }

    fn reason_of(explanation: &Value, action: &str) -> Value {
        explanation["actions"].as_array().unwrap().iter().find(|row| row["action"] == action).unwrap()["reason"].clone()
    }

    async fn explanations(plane: &Plane) {
        let path = |user: &str, workspace: &str| format!("access-explanations?userId={user}&workspaceId={workspace}");
        assert_eq!(plane.get(&path(PLAIN, "w"), MAINT).await.0, StatusCode::FORBIDDEN);
        assert_eq!(plane.get(&path(PLAIN, "missing"), OWNER).await.0, StatusCode::NOT_FOUND);

        let (_, owner) = plane.get(&path(OWNER, "w"), OWNER).await;
        assert_eq!(owner["sources"], json!([{"via": "org-admin", "role": "maintainer"}]));
        assert!(owner["actions"].as_array().unwrap().iter().all(|row| row["allowed"] == true && row["reason"].is_null()));
        assert_eq!(owner["actions"].as_array().unwrap().len(), 11, "every workspace action, no organization one");
        assert_eq!((&owner["seat"], &owner["pausedAt"]), (&Value::Null, &Value::Null));
        assert_eq!(owner["withoutSeat"]["actions"].as_array().unwrap().len(), 11);
        let (_, archived) = plane.get(&path(OWNER, "arch"), OWNER).await;
        assert_eq!(archived["workspaceState"], "archived");
        assert_eq!(reason_of(&archived, "workspace.read"), Value::Null);
        assert_eq!(reason_of(&archived, "workspace.write"), "workspace_archived");
        assert_eq!(archived["withoutSeat"]["actions"], json!(["workspace.read"]));

        let (_, maintainer) = plane.get(&path(MAINT, "w"), OWNER).await;
        assert_eq!(maintainer["seat"], json!({"role": "maintainer", "expiresAt": null, "active": true}));
        assert_eq!(maintainer["sources"], json!([{"via": "membership", "role": "maintainer"}]));
        assert_eq!(maintainer["withoutSeat"]["actions"], json!([]));
        // The explanation and the capabilities a person is served agree.
        let (_, served) = plane.get("capabilities?workspaceId=w", MAINT).await;
        let allowed: Vec<_> = maintainer["actions"].as_array().unwrap().iter().filter(|row| row["allowed"] == true).map(|row| row["action"].clone()).collect();
        assert_eq!(served["actions"], json!(allowed));

        let (_, paused) = plane.get(&path(PAUSED, "w"), OWNER).await;
        assert_eq!(paused["pausedAt"], 1);
        assert_eq!(reason_of(&paused, "workspace.read"), "member_paused");
        assert_eq!(reason_of(&paused, "workspace.write"), "role_insufficient");
        assert_eq!(paused["sources"], json!([]));
        let (_, lapsed) = plane.get(&path(LAPSED, "w"), OWNER).await;
        assert_eq!(lapsed["seat"], json!({"role": "member", "expiresAt": plane.now - 1, "active": false}));
        assert_eq!(reason_of(&lapsed, "workspace.write"), "seat_expired");
        assert_eq!(reason_of(&lapsed, "workspace.members.manage"), "role_insufficient");
        let (_, plain) = plane.get(&path(PLAIN, "w"), OWNER).await;
        assert_eq!(plain["orgRole"], "member");
        assert_eq!(reason_of(&plain, "workspace.read"), "no_standing");
    }

    async fn batch(plane: &Plane) {
        let ends = plane.now + DAY;
        let body = |people: &[&str], role: &str| json!({"userIds": people, "role": role, "expiresAt": ends, "reason": "project"});
        let nobody = "usr_999999999999999999999999";
        assert_eq!(plane.call("POST", "workspaces/w/members/batch", PLAIN, body(&[EXTRA], "member")).await.0, StatusCode::FORBIDDEN);
        assert_eq!(plane.call("POST", "workspaces/missing/members/batch", OWNER, body(&[EXTRA], "member")).await.0, StatusCode::NOT_FOUND);
        assert!(refused(&plane.call("POST", "workspaces/arch/members/batch", OWNER, body(&[EXTRA], "member")).await, "workspace_archived"));
        for bad in [
            body(&[], "member"),
            json!({"userIds": (0..101).map(|i| format!("usr_{i}")).collect::<Vec<_>>(), "role": "member", "reason": "r"}),
            json!({"userIds": [EXTRA], "role": "member", "expiresAt": plane.now, "reason": "r"}),
            json!({"userIds": [EXTRA], "role": "member", "reason": " "}),
        ] {
            assert_eq!(plane.call("POST", "workspaces/w/members/batch", OWNER, bad).await.0, StatusCode::BAD_REQUEST);
        }

        let mut feed = plane.state.feed_hub.subscribe_for_test(ORG);
        let (status, answer) = plane.call("POST", "workspaces/w/members/batch", MAINT, body(&[PLAIN, MAINT, GUEST, PAUSED, nobody, LAPSED, PLAIN], "member")).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer, json!({"results": [
            {"userId": PLAIN, "status": "assigned", "role": "member", "expiresAt": ends},
            {"userId": MAINT, "status": "existing", "role": "maintainer"},
            {"userId": GUEST, "status": "failed", "reason": "not_found"},
            {"userId": PAUSED, "status": "failed", "reason": "member_paused"},
            {"userId": nobody, "status": "failed", "reason": "not_found"},
            {"userId": LAPSED, "status": "assigned", "role": "member", "expiresAt": ends},
        ]}));
        for user in [PLAIN, LAPSED] {
            assert_eq!(feed.try_recv().unwrap(), FeedFrame::membership(user, Some("w")));
            assert_eq!(plane.seat("w", user).await, Some((WorkspaceRole::Member, Some(ends))));
        }
        assert!(feed.try_recv().is_err(), "only the people seated are announced");
        let audit = plane.state.store.list_authorization_audit(ORG, 200).await.unwrap();
        let granted: Vec<_> = audit.iter().filter(|row| row.action == "workspace.member.changed" && row.target_user_id.as_deref() == Some(PLAIN)).collect();
        assert_eq!(granted.len(), 1);
        assert_eq!(granted[0].source["expiresAt"], ends);

        // A seat held already keeps its role and its end.
        let (_, answer) = plane.call("POST", "workspaces/w/members/batch", OWNER, json!({"userIds": [PLAIN], "role": "viewer", "reason": "r"})).await;
        assert_eq!(answer["results"][0], json!({"userId": PLAIN, "status": "existing", "role": "member", "expiresAt": ends}));
        // M01: an end changed since the caller read it is not overwritten.
        let expiry = format!("workspaces/w/members/{PLAIN}/expiry");
        for (seen, moved) in [(Value::Null, false), (json!(ends + 1), false), (json!(ends), true)] {
            let answer = plane.call("PUT", &expiry, OWNER, json!({"expiresAt": ends + 1, "expectedExpiresAt": seen, "reason": "r"})).await;
            assert!(if moved { answer.0 == StatusCode::NO_CONTENT } else { refused(&answer, "seat_expiry_changed") }, "{answer:?}");
        }
        assert_eq!(plane.call("PUT", &expiry, OWNER, json!({"expiresAt": ends, "expectedExpiresAt": ends + 1, "reason": "r"})).await.0, StatusCode::NO_CONTENT);
        // Only the organization's managers hand out a maintainer seat.
        let (_, answer) = plane.call("POST", "workspaces/w/members/batch", MAINT, body(&[EXTRA], "maintainer")).await;
        assert_eq!(answer["results"][0], json!({"userId": EXTRA, "status": "failed", "reason": "forbidden"}));
    }

    async fn seats(plane: &Plane) {
        assert_eq!(plane.get("workspace-seats?role=member", MAINT).await.0, StatusCode::FORBIDDEN);
        for blank in ["workspace-seats", "workspace-seats?q=%20", "workspace-seats?role=chief"] {
            assert_eq!(plane.get(blank, OWNER).await.0, StatusCode::BAD_REQUEST);
        }
        let plain = json!({"workspaces": [{"workspaceId": "w", "holders": [
            {"userId": PLAIN, "displayName": "Pat 100%", "role": "member", "expiresAt": plane.now + DAY},
        ], "total": 1}]});
        for query in ["q=pAt", "q=0%25", "q=CCCCCCCC", "q=pat&role=member"] {
            assert_eq!(plane.get(&format!("workspace-seats?{query}"), OWNER).await.1, plain, "{query}");
        }
        // `%` and `_` are themselves; a paused holder and a workspace's name match nothing.
        for query in ["q=%25%25", "q=_at", "q=pip", "q=Workspace", "q=pat&role=viewer"] {
            assert_eq!(plane.get(&format!("workspace-seats?{query}"), OWNER).await.1, json!({"workspaces": []}), "{query}");
        }
        let (_, viewers) = plane.get("workspace-seats?role=viewer", OWNER).await;
        assert_eq!(viewers, json!({"workspaces": [{"workspaceId": "x", "holders": [{"userId": GUEST, "displayName": "Gus", "role": "viewer"}], "total": 1}]}));
    }

    async fn requests(plane: &Plane) {
        let ends = plane.now + DAY;
        let ask = |workspace: &str| format!("workspaces/{workspace}/access-requests");
        let viewer = json!({"role": "viewer"});
        // Someone outside and someone on leave learn nothing, not even whether it exists.
        let hidden = plane.call("POST", &ask("missing"), EXTRA, viewer.clone()).await;
        assert_eq!(hidden.0, StatusCode::NOT_FOUND);
        for user in [OUTSIDER, PAUSED] {
            assert_eq!(plane.call("POST", &ask("w"), user, viewer.clone()).await, hidden);
        }
        assert!(refused(&plane.call("POST", &ask("gone"), EXTRA, viewer.clone()).await, "workspace_retired"));
        for user in [MAINT, OWNER] {
            assert!(refused(&plane.call("POST", &ask("w"), user, viewer.clone()).await, "access_already_held"));
        }
        assert_eq!(plane.call("POST", &ask("w"), EXTRA, json!({"role": "maintainer"})).await.0, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(plane.call("POST", &ask("w"), EXTRA, json!({"role": "member", "note": "x".repeat(501)})).await.0, StatusCode::BAD_REQUEST);

        let mut feed = plane.state.feed_hub.subscribe_for_test(ORG);
        let (status, asked) = plane.call("POST", &ask("w"), EXTRA, json!({"role": "member", "note": " for the launch "})).await;
        assert_eq!(status, StatusCode::CREATED, "{asked}");
        let first = asked["id"].as_str().unwrap().to_owned();
        assert_eq!(asked, json!({
            "id": first, "orgId": ORG, "workspaceId": "w", "requesterUserId": EXTRA, "requesterName": "Eve",
            "requestedRole": "member", "note": "for the launch", "status": "pending", "decidedByUserId": null,
            "decisionReason": null, "grantedRole": null, "grantedExpiresAt": null, "createdAt": plane.now, "updatedAt": plane.now,
        }));
        for frame in FeedFrame::access_request(&first, "w", EXTRA) {
            assert_eq!(feed.try_recv().unwrap(), frame);
        }
        assert!(refused(&plane.call("POST", &ask("w"), EXTRA, viewer.clone()).await, "access_request_exists"));

        // Its author and those who may decide it read it.
        for (path, user) in [
            ("access-requests?mine=true", EXTRA), ("access-requests?workspaceId=w&status=pending", MAINT),
            ("access-requests?status=pending", MAINT), ("access-requests", OWNER),
        ] {
            assert_eq!(plane.get(path, user).await, (StatusCode::OK, json!({"requests": [asked], "total": 1, "nextCursor": null})), "{path}");
        }
        assert_eq!(plane.get("access-requests?status=denied", OWNER).await.1, json!({"requests": [], "total": 0, "nextCursor": null}));
        for (path, user) in [("access-requests?workspaceId=w", PLAIN), ("access-requests", PLAIN), ("access-requests?workspaceId=x", MAINT), ("access-requests?mine=true", OUTSIDER)] {
            assert_eq!(plane.get(path, user).await.0, StatusCode::FORBIDDEN, "{path}");
        }
        for user in [OWNER, MAINT] {
            let notice = plane.notices(user).await.pop().unwrap();
            assert_eq!((&notice["kind"], &notice["subject"], &notice["workspaceId"], &notice["actorUserId"]),
                (&json!("workspace.access_requested"), &json!({"entity": "access_request", "id": first}), &json!("w"), &json!(EXTRA)));
        }
        assert!(plane.notices(EXTRA).await.is_empty());

        // Taken back once, by its author.
        let withdraw = format!("access-requests/{first}/withdraw");
        assert_eq!(plane.call("POST", &withdraw, MAINT, Value::Null).await.0, StatusCode::NOT_FOUND);
        let (status, withdrawn) = plane.call("POST", &withdraw, EXTRA, Value::Null).await;
        assert_eq!((status, &withdrawn["status"]), (StatusCode::OK, &json!("withdrawn")));
        assert!(refused(&plane.call("POST", &withdraw, EXTRA, Value::Null).await, "request_already_resolved"));
        let approve = json!({"decision": "approve", "expiresAt": ends, "reason": "welcome"});
        assert!(refused(&plane.review(&first, OWNER, approve.clone()).await, "request_already_resolved"));

        // Approved with an end, by someone who may give that role.
        let id = plane.ask(EXTRA, "w").await;
        assert_eq!(plane.review(&id, PLAIN, approve.clone()).await.0, StatusCode::NOT_FOUND);
        assert_eq!(plane.review(&id, EXTRA, approve.clone()).await.0, StatusCode::FORBIDDEN);
        assert_eq!(plane.review(&id, MAINT, json!({"decision": "approve", "role": "maintainer", "reason": "r"})).await.0, StatusCode::FORBIDDEN);
        assert_eq!(plane.review(&id, MAINT, json!({"decision": "deny", "role": "viewer", "reason": "r"})).await.0, StatusCode::BAD_REQUEST);
        assert_eq!(plane.review(&id, MAINT, json!({"decision": "approve", "expiresAt": plane.now, "reason": "r"})).await.0, StatusCode::BAD_REQUEST);
        assert_eq!(plane.seat("w", EXTRA).await, None);
        let mut feed = plane.state.feed_hub.subscribe_for_test(ORG);
        // Two reviewers at once: one decision, one seat.
        let (one, two) = tokio::join!(plane.review(&id, MAINT, approve.clone()), plane.review(&id, OWNER, approve.clone()));
        let (won, lost) = if one.0 == StatusCode::OK { (one, two) } else { (two, one) };
        assert_eq!(won.0, StatusCode::OK, "{}", won.1);
        assert!(refused(&lost, "request_already_resolved"), "{lost:?}");
        assert_eq!((&won.1["status"], &won.1["grantedRole"], &won.1["grantedExpiresAt"], &won.1["decisionReason"]),
            (&json!("approved"), &json!("member"), &json!(ends), &json!("welcome")));
        assert_eq!(plane.seat("w", EXTRA).await, Some((WorkspaceRole::Member, Some(ends))));
        assert_eq!(feed.try_recv().unwrap(), FeedFrame::membership(EXTRA, Some("w")));
        let audit = plane.state.store.list_authorization_audit(ORG, 200).await.unwrap();
        for action in ["workspace.access.approved", "workspace.member.changed"] {
            assert_eq!(audit.iter().filter(|row| row.action == action && row.target_user_id.as_deref() == Some(EXTRA)).count(), 1, "{action}");
        }
        let notice = plane.notices(EXTRA).await.pop().unwrap();
        assert_eq!((&notice["kind"], &notice["subject"]["id"], &notice["workspaceId"]), (&json!("workspace.access_decided"), &json!(id), &json!("w")));

        // A guest seated elsewhere may ask. Denied, they are told without the
        // workspace they cannot open; asked again, they may be let in.
        let id = plane.ask(GUEST, "w").await;
        let (status, denied) = plane.review(&id, OWNER, json!({"decision": "deny", "reason": "not yet"})).await;
        assert_eq!((status, &denied["status"], &denied["grantedRole"]), (StatusCode::OK, &json!("denied"), &Value::Null));
        assert_eq!(plane.seat("w", GUEST).await, None);
        let notice = plane.notices(GUEST).await.pop().unwrap();
        assert_eq!(notice["kind"], "workspace.access_decided");
        assert!(notice.get("workspaceId").is_none(), "{notice}");
        let id = plane.ask(GUEST, "w").await;
        assert_eq!(plane.review(&id, MAINT, json!({"decision": "approve", "role": "viewer", "reason": "r"})).await.0, StatusCode::OK);
        assert_eq!(plane.seat("w", GUEST).await, Some((WorkspaceRole::Viewer, None)));

        // A seat given meanwhile answers the request and stays as it is.
        let id = plane.ask(LATER, "w").await;
        assert_eq!(plane.call("PUT", &format!("workspaces/w/members/{LATER}"), MAINT, json!({"role": "viewer", "reason": "r"})).await.0, StatusCode::NO_CONTENT);
        let (_, kept) = plane.review(&id, MAINT, approve.clone()).await;
        assert_eq!((&kept["status"], &kept["grantedRole"], &kept["grantedExpiresAt"]), (&json!("approved"), &json!("viewer"), &Value::Null));
        assert_eq!(plane.seat("w", LATER).await, Some((WorkspaceRole::Viewer, None)));

        // Someone who left the organization is not let back in by an old request.
        let id = plane.ask(LEAVER, "w").await;
        assert_eq!(plane.call("DELETE", &format!("members/{LEAVER}"), OWNER, Value::Null).await.0, StatusCode::NO_CONTENT);
        let late = plane.review(&id, MAINT, approve).await;
        assert!(refused(&late, "requester_ineligible"), "{late:?}");
        assert_eq!(plane.seat("w", LEAVER).await, None);
        assert_eq!(plane.review(&id, MAINT, json!({"decision": "deny", "reason": "left"})).await.0, StatusCode::OK);
    }

    /// M08: a reminder says where the seat's workspace stands when it is read.
    async fn reminders(plane: &Plane) {
        crate::seat_reminders::sweep(&plane.state).await.unwrap();
        let (_, workspaces) = plane.call("GET", "workspaces", OWNER, Value::Null).await;
        let mut seen = workspaces.as_array().unwrap().iter().find(|row| row["id"] == "w").unwrap()["updatedAt"].clone();
        for (state, expected) in [(None, "active"), (Some("archived"), "archived"), (Some("retired"), "retired")] {
            if let Some(state) = state {
                let change = json!({"state": state, "reason": "done", "expectedUpdatedAt": seen});
                let (status, body) = plane.call("PATCH", "workspaces/w", OWNER, change).await;
                assert_eq!(status, StatusCode::OK, "{body}");
                seen = body["updatedAt"].clone();
            }
            let notices = plane.notices(PLAIN).await;
            let seat = notices.iter().find(|row| row["kind"] == "workspace.seat_expiring").unwrap();
            assert_eq!(seat["workspaceState"], expected);
        }
        for other in plane.notices(EXTRA).await.iter().filter(|row| row["kind"] != "workspace.seat_expiring") {
            assert!(other.get("workspaceState").is_none());
        }
    }

    async fn exercise(plane: &Plane) {
        explanations(plane).await;
        batch(plane).await;
        seats(plane).await;
        requests(plane).await;
        reminders(plane).await;
        long_histories(plane).await;
    }

    /// Nothing has to be decided to reach what lies past the first page (A05).
    async fn long_histories(plane: &Plane) {
        let count = |body: &Value| body["requests"].as_array().unwrap().len();
        let before = plane.get("access-requests?mine=true", PLAIN).await.1["total"].as_i64().unwrap();
        for turn in 0..=crate::paging::PAGE_ROWS as i64 {
            let at = Plane::new(plane.state.clone(), plane.now + 1 + turn / 2);
            let (status, asked) = at.call("POST", "workspaces/x/access-requests", PLAIN, json!({"role": "viewer"})).await;
            assert_eq!(status, StatusCode::CREATED, "{asked}");
            let id = asked["id"].as_str().unwrap();
            assert_eq!(at.call("POST", &format!("access-requests/{id}/withdraw"), PLAIN, json!({})).await.0, StatusCode::OK);
        }
        for (path, user, newest_first) in [("access-requests?mine=true", PLAIN, true), ("access-requests?workspaceId=x", OWNER, false)] {
            let (_, first) = plane.get(path, user).await;
            assert_eq!(count(&first), crate::paging::PAGE_ROWS, "{path}");
            let (_, last) = plane.get(&format!("{path}&cursor={}", first["nextCursor"].as_str().unwrap()), user).await;
            assert_eq!((count(&first) + count(&last)) as i64, first["total"].as_i64().unwrap(), "{path}");
            assert_eq!((&last["nextCursor"], &last["total"]), (&Value::Null, &first["total"]));
            let rows: Vec<(i64, &str)> = first["requests"].as_array().unwrap().iter().chain(last["requests"].as_array().unwrap())
                .map(|row| (row["createdAt"].as_i64().unwrap(), row["id"].as_str().unwrap())).collect();
            assert!(rows.windows(2).all(|pair| if newest_first { pair[0] > pair[1] } else { pair[0] < pair[1] }), "{path}");
        }
        assert_eq!(plane.get("access-requests?mine=true", PLAIN).await.1["total"], before + 1 + crate::paging::PAGE_ROWS as i64);
        assert_eq!(plane.get("access-requests?mine=true&cursor=7", PLAIN).await.0, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn seats_explanations_and_requests() {
        let now = crate::store::wall_clock_ms();
        let store = InMemoryStore::new();
        for (user, name) in PEOPLE {
            store.add_user(user, name);
            if ![GUEST, OUTSIDER].contains(&user) {
                store.add_org_member(ORG, user, if user == OWNER { OrgRole::Owner } else { OrgRole::Member });
            }
        }
        for workspace in ["w", "x", "arch", "gone"] {
            store.add_workspace(ORG, workspace, "Workspace");
        }
        store.add_workspace_member(ORG, "w", MAINT, WorkspaceRole::Maintainer);
        store.add_workspace_member(ORG, "w", PAUSED, WorkspaceRole::Viewer);
        store.add_workspace_member(ORG, "x", GUEST, WorkspaceRole::Viewer);
        store.add_workspace_member_until(ORG, "w", LAPSED, WorkspaceRole::Member, now - 1);
        {
            let mut tables = store.tables.write();
            tables.paused_members.insert((ORG.into(), PAUSED.into()), 1);
            for (workspace, state) in [("arch", WorkspaceState::Archived), ("gone", WorkspaceState::Retired)] {
                tables.workspaces.get_mut(&(ORG.into(), workspace.into())).unwrap().state = state;
            }
        }
        store.set_now(now);
        let state = AppState::new(Arc::new(store), GrantSigner::new(&[7; 32]).unwrap(), Arc::new(TestAuthenticator));
        exercise(&Plane::new(state, now)).await;
    }

    #[tokio::test]
    #[ignore = "requires isolated COLLAB_RLS_ADMIN_DATABASE_URL and COLLAB_RLS_APP_DATABASE_URL"]
    async fn database_seats_explanations_and_requests() {
        let admin = std::env::var("COLLAB_RLS_ADMIN_DATABASE_URL").unwrap();
        let app = std::env::var("COLLAB_RLS_APP_DATABASE_URL").unwrap();
        let connect = |url: String| async move {
            let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls).await.unwrap();
            tokio::spawn(connection);
            client
        };
        let cluster = connect(admin.clone()).await;
        let database = format!("access_test_{}", uuid::Uuid::new_v4().simple());
        cluster.batch_execute(&format!("CREATE DATABASE {database}")).await.unwrap();
        let url = |base: &str| format!("{base}{}dbname={database}", if base.contains('?') { "&" } else { "?" });
        let (admin, app) = (url(&admin), url(&app));
        let now = crate::store::wall_clock_ms();
        PgStore::connect_admin(&admin, 1).await.unwrap().bootstrap_operator(&OperatorBootstrap {
            org_id: ORG.into(), org_name: "Acme".into(), logto_organization_id: "acme".into(), user_id: OWNER.into(),
            user_name: "Olive".into(), user_email: None, identity_id: "ext_1".into(), identity_provider: "logto".into(),
            identity_subject: "subject-1".into(), workspace_id: "w".into(), workspace_name: "Workspace".into(), now: 1,
        }).await.unwrap();
        let sql = connect(admin.clone()).await;
        for (user, name) in PEOPLE.into_iter().filter(|(user, _)| *user != OWNER) {
            sql.execute("INSERT INTO users (id, display_name, created_at, updated_at) VALUES ($1, $2, 1, 1)", &[&user, &name]).await.unwrap();
            if ![GUEST, OUTSIDER].contains(&user) {
                sql.execute(
                    "INSERT INTO org_memberships (org_id, user_id, role, created_at, updated_at, paused_at) VALUES ($1, $2, 'member', 1, 1, $3)",
                    &[&ORG, &user, &(user == PAUSED).then_some(1_i64)],
                ).await.unwrap();
            }
        }
        for (workspace, state, archived, retired) in [("x", "active", None, None), ("arch", "archived", Some(1_i64), None), ("gone", "retired", Some(1), Some(1_i64))] {
            sql.execute(
                "INSERT INTO workspaces (org_id, id, name, created_at, updated_at, state, archived_at, retired_at, purge_after) \
                 VALUES ($1, $2, 'Workspace', 1, 1, $3, $4, $5, $6)",
                &[&ORG, &workspace, &state, &archived, &retired, &retired.map(|_| now + DAY)],
            ).await.unwrap();
        }
        sql.execute("DELETE FROM workspace_memberships", &[]).await.unwrap();
        for (workspace, user, role, end) in [("w", MAINT, "maintainer", None), ("w", PAUSED, "viewer", None), ("x", GUEST, "viewer", None), ("w", LAPSED, "member", Some(now - 1))] {
            sql.execute(
                "INSERT INTO workspace_memberships (org_id, workspace_id, user_id, role, created_at, updated_at, expires_at) VALUES ($1, $2, $3, $4, 1, 1, $5)",
                &[&ORG, &workspace, &user, &role, &end],
            ).await.unwrap();
        }
        let options = || PgConnectOptions { migration_database_url: Some(&admin), ..Default::default() };
        let store = Arc::new(PgStore::connect_with_options(&app, 4, options()).await.unwrap());
        let state = AppState::new(store.clone(), GrantSigner::new(&[7; 32]).unwrap(), Arc::new(TestAuthenticator))
            .with_notification_store(store.clone());
        let plane = Plane::new(state, now);
        explanations(&plane).await;
        batch(&plane).await;
        seats(&plane).await;

        // A withdrawal that commits while an approval waits for the request
        // leaves neither a seat nor its audit behind.
        let id = plane.ask(LATER, "x").await;
        let mut other = connect(admin.clone()).await;
        let withdrawal = other.transaction().await.unwrap();
        withdrawal.execute("UPDATE workspace_access_requests SET status = 'withdrawn' WHERE id = $1", &[&id]).await.unwrap();
        let review = plane.review(&id, OWNER, json!({"decision": "approve", "reason": "r"}));
        let release = async {
            while !sql.query_one("SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock')", &[])
                .await.unwrap().get::<_, bool>(0)
            {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            withdrawal.commit().await.unwrap();
        };
        let (answer, ()) = tokio::time::timeout(Duration::from_secs(30), async { tokio::join!(review, release) }).await.unwrap();
        assert!(refused(&answer, "request_already_resolved"), "{answer:?}");
        assert_eq!(plane.seat("x", LATER).await, None);
        assert!(plane.state.store.list_authorization_audit(ORG, 200).await.unwrap().iter()
            .all(|row| !(row.workspace_id.as_deref() == Some("x") && row.action != "workspace.access.requested")));
        sql.execute("DELETE FROM workspace_access_requests", &[]).await.unwrap();
        sql.execute("DELETE FROM collab_notifications", &[]).await.unwrap();

        requests(&plane).await;
        reminders(&plane).await;

        // Another tenant sees none of it.
        assert_eq!(store.list_access_requests("org_other", &AccessRequestQuery::default()).await.unwrap(), Default::default());
        // Rows of the kinds 0037 added survive the migrations every boot replays.
        let kinds: i64 = sql.query_one("SELECT count(*) FROM collab_notifications WHERE kind LIKE 'workspace.access_%'", &[]).await.unwrap().get(0);
        assert!(kinds > 0);
        drop(plane);
        drop(store);
        drop(PgStore::connect_with_options(&app, 1, options()).await.unwrap());
        drop((sql, other));
        cluster.batch_execute(&format!("DROP DATABASE {database} WITH (FORCE)")).await.unwrap();
    }
}
