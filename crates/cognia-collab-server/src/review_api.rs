//! Asking whoever answers for standing without an end whether it is still
//! wanted. See [`crate::store::reviews`].
use std::collections::BTreeMap;

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post, put},
    Json, Router,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    api::{authorization, authorization_context, authorize_org_management, trimmed, AppState, Failure},
    auth::{grant_covers, readable_scope, verify_grant, AuthError},
    feed::FeedFrame,
    notifications::{NewNotification, NotificationKind, NotificationSubject},
    paging,
    store::{
        reviews::{DueReviews, ReviewItem, ReviewKey, ReviewPlace, REVIEW_PERIODS},
        StoreError,
    },
};

const DAY_MS: i64 = 86_400_000;
/// How long after telling somebody that they have reviews waiting they are
/// not told again.
const NOTICE_INTERVAL_MS: i64 = 30 * DAY_MS;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/v1/orgs/{org_id}/access-reviews", get(list_reviews))
        .route("/v1/orgs/{org_id}/access-reviews/confirm", post(confirm_review))
        .route("/v1/orgs/{org_id}/access-review-policy", put(set_policy))
}

fn stated_reason(raw: &str) -> Result<String, Failure> {
    trimmed(&Some(raw.to_owned())).ok_or_else(|| Failure::BadRequest("reason must not be blank".into()))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewsQuery {
    workspace_id: Option<String>,
    cursor: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReviewsResponse {
    /// `None` while the organization does not review.
    period_days: Option<i32>,
    /// One page of them, the longest undecided first.
    items: Vec<ReviewItem>,
    /// Everything that waits here, on this page or not.
    total: usize,
    next_cursor: Option<String>,
    elsewhere: Vec<ReviewPlace>,
}

/// What waits for the caller's own decision; nothing for anybody else.
async fn list_reviews(
    State(state): State<AppState>, Path(org_id): Path<String>, Query(query): Query<ReviewsQuery>, headers: HeaderMap,
) -> Result<Json<ReviewsResponse>, Failure> {
    let claims = verify_grant(&state.signer, authorization(&headers), &org_id).await?;
    // A grant minted for one workspace answers about that workspace alone.
    let named = trimmed(&query.workspace_id).or_else(|| claims.workspace_id.clone().map(|id| id.to_string()));
    if !grant_covers(&claims, named.as_deref()) {
        return Err(AuthError::Forbidden.into());
    }
    readable_scope(state.store.as_ref(), &claims).await?;
    let after: Option<ReviewKey> = paging::decode(query.cursor.as_deref())?;
    let DueReviews { mut items, mut elsewhere } =
        state.store.due_reviews_of(&org_id, claims.user_id.as_str(), named.as_deref(), (state.now)()).await?;
    if claims.workspace_id.is_some() {
        elsewhere.clear();
    }
    let total = items.len();
    if let Some(after) = after {
        items.retain(|item| item.key() > after);
    }
    let next = paging::cut(&mut items, ReviewItem::key);
    Ok(Json(ReviewsResponse {
        period_days: state.store.review_period(&org_id).await?,
        items, total, next_cursor: next.as_ref().map(paging::encode), elsewhere,
    }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConfirmBody {
    user_id: String,
    /// Absent for an organization role.
    workspace_id: Option<String>,
    /// The role the caller was looking at.
    role: String,
    reason: String,
}

async fn confirm_review(
    State(state): State<AppState>, Path(org_id): Path<String>, headers: HeaderMap, Json(body): Json<ConfirmBody>,
) -> Result<StatusCode, Failure> {
    let reason = stated_reason(&body.reason)?;
    let claims = verify_grant(&state.signer, authorization(&headers), &org_id).await?;
    if !grant_covers(&claims, body.workspace_id.as_deref()) {
        return Err(AuthError::Forbidden.into());
    }
    let context = authorization_context(&claims, &headers, reason, (state.now)());
    state.store.keep_standing(&org_id, body.workspace_id.as_deref(), &body.user_id, &body.role, context).await?;
    crate::feed::publish(&state, &org_id, FeedFrame::access_review(&body.user_id, body.workspace_id.as_deref()));
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PolicyBody {
    /// `null` switches the review off.
    #[serde(deserialize_with = "Option::deserialize")]
    period_days: Option<i32>,
    reason: String,
}

async fn set_policy(
    State(state): State<AppState>, Path(org_id): Path<String>, headers: HeaderMap, Json(body): Json<PolicyBody>,
) -> Result<StatusCode, Failure> {
    let reason = stated_reason(&body.reason)?;
    if body.period_days.is_some_and(|days| !REVIEW_PERIODS.contains(&days)) {
        return Err(Failure::BadRequest(format!("periodDays must be null or one of {REVIEW_PERIODS:?}")));
    }
    let (claims, _) = authorize_org_management(&state, &org_id, &headers).await?;
    let context = authorization_context(&claims, &headers, reason, (state.now)());
    state.store.set_review_period(&org_id, body.period_days, context).await?;
    crate::feed::publish(&state, &org_id, FeedFrame::access_review(&org_id, None));
    Ok(StatusCode::NO_CONTENT)
}

/// Tell everyone with reviews waiting, once per [`NOTICE_INTERVAL_MS`] however
/// many wait. Runs on the seat reminders' clock.
pub(crate) async fn sweep(state: &AppState) -> Result<(), StoreError> {
    futures_util::stream::iter(state.store.reviewing_orgs().await?)
        .for_each_concurrent(crate::seat_reminders::SWEPT_ORGS, |org| async move {
            if let Err(error) = notify_org(state, &org).await {
                tracing::warn!(%error, "access review notices pending");
            }
        })
        .await;
    Ok(())
}

async fn notify_org(state: &AppState, org: &str) -> Result<(), StoreError> {
    if state.store.org_suspended(org).await? {
        return Ok(());
    }
    let now = (state.now)();
    // Where each person starts: the organization's people when a role or a
    // maintainer is theirs to answer for, else the workspace waiting longest.
    let mut places: BTreeMap<String, Option<String>> = BTreeMap::new();
    for item in state.store.due_reviews(org, now).await? {
        for reviewer in &item.reviewers {
            let manages = item.workspace_id.is_none() || item.role == "maintainer";
            let place = item.workspace_id.clone().filter(|_| !manages);
            places.entry(reviewer.clone())
                .and_modify(|held| if place.is_none() { *held = None })
                .or_insert(place);
        }
    }
    let people: Vec<String> = places.keys().cloned().collect();
    for user in state.store.unnoticed_reviewers(org, &people, now).await? {
        let workspace_id = places.remove(&user).flatten();
        let (row, created) = state.notification_store.record(NewNotification {
            id: format!("ntf_{}", Uuid::new_v4().simple()),
            org_id: org.to_owned(),
            recipient_user_id: user.clone(),
            workspace_id,
            kind: NotificationKind::AccessReviewDue,
            subject: NotificationSubject { entity: "access_review".into(), id: org.to_owned() },
            actor_user_id: None,
            // Two servers, or one that stopped before the acknowledgement,
            // meet on the same row.
            dedupe_key: format!("access-review:{}", now / DAY_MS),
            created_at: now,
        }).await?;
        if created {
            crate::feed::publish(state, org, FeedFrame::Notification { recipient_user_id: user.clone(), seq: row.seq });
        }
        state.store.acknowledge_review_notice(org, &user, now + NOTICE_INTERVAL_MS).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::{sync::Arc, time::Duration};

    use axum::{body::{to_bytes, Body}, http::Request};
    use cognia_tenant_auth::{grant::{GrantClaims, GrantSigner}, oidc::TestAuthenticator, OrgId, OrgRole, UserId, WorkspaceRole};
    use serde_json::{json, Value};
    use tower::ServiceExt;

    use super::*;
    use crate::store::{reviews::ReviewStore, InMemoryStore, OperatorBootstrap, PgConnectOptions, PgStore};

    const ORG: &str = "org_aaaaaaaaaaaaaaaaaaaaaaaa";
    /// The only owner.
    const OWNER: &str = "usr_aaaaaaaaaaaaaaaaaaaaaaaa";
    const ADMIN: &str = "usr_bbbbbbbbbbbbbbbbbbbbbbbb";
    /// Maintains `w`.
    const LEAD: &str = "usr_cccccccccccccccccccccccc";
    /// A member with a plain seat in `w`: never reviewed.
    const PLAIN: &str = "usr_dddddddddddddddddddddddd";
    /// Views `w` without belonging to the organization.
    const GUEST: &str = "usr_eeeeeeeeeeeeeeeeeeeeeeee";
    /// Views `x`, which nobody maintains.
    const STRAY: &str = "usr_ffffffffffffffffffffffff";
    /// A guest of `w` whose seat ends.
    const ENDING: &str = "usr_111111111111111111111111";
    const PEOPLE: [&str; 7] = [OWNER, ADMIN, LEAD, PLAIN, GUEST, STRAY, ENDING];
    const MEMBERS: [(&str, OrgRole); 4] = [(OWNER, OrgRole::Owner), (ADMIN, OrgRole::Admin), (LEAD, OrgRole::Member), (PLAIN, OrgRole::Member)];
    const SEATS: [(&str, &str, WorkspaceRole); 5] = [
        ("w", LEAD, WorkspaceRole::Maintainer), ("w", PLAIN, WorkspaceRole::Member), ("w", GUEST, WorkspaceRole::Viewer),
        ("x", STRAY, WorkspaceRole::Viewer), ("w", ENDING, WorkspaceRole::Viewer),
    ];

    struct Plane { state: AppState }

    impl Plane {
        fn at(&self, now: i64) -> Self {
            let mut state = self.state.clone();
            state.now = Arc::new(move || now);
            Self { state }
        }

        async fn call(&self, method: &str, path: &str, user: &str, body: Value) -> (StatusCode, Value) {
            self.scoped(method, path, user, None, body).await
        }

        async fn scoped(&self, method: &str, path: &str, user: &str, workspace: Option<&str>, body: Value) -> (StatusCode, Value) {
            let workspace = workspace.map(|id| id.parse().unwrap());
            let grant = GrantClaims::issue(UserId::parse(user).unwrap(), OrgId::parse(ORG).unwrap(), workspace, Duration::from_secs(300)).unwrap();
            let request = Request::builder().method(method).uri(format!("/v1/orgs/{ORG}/{path}"))
                .header("authorization", format!("Bearer {}", self.state.signer.sign(&grant).unwrap()))
                .header("content-type", "application/json").body(Body::from(body.to_string())).unwrap();
            let response = crate::router(self.state.clone()).oneshot(request).await.unwrap();
            let status = response.status();
            let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
            (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
        }

        /// Whose standing waits for `user`, as `workspace/holder` or `holder`.
        async fn waiting(&self, user: &str) -> Vec<String> {
            let (status, body) = self.call("GET", "access-reviews", user, Value::Null).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            let mut found: Vec<String> = body["items"].as_array().unwrap().iter().map(|item| match item["workspaceId"].as_str() {
                Some(workspace) => format!("{workspace}/{}", item["userId"].as_str().unwrap()),
                None => item["userId"].as_str().unwrap().to_owned(),
            }).collect();
            found.sort();
            found
        }

        async fn keep(&self, by: &str, workspace: Option<&str>, user: &str, role: &str) -> (StatusCode, Value) {
            self.call("POST", "access-reviews/confirm", by, json!({"workspaceId": workspace, "userId": user, "role": role, "reason": "still here"})).await
        }

        async fn period(&self, by: &str, days: Value) -> StatusCode {
            self.call("PUT", "access-review-policy", by, json!({"periodDays": days, "reason": "policy"})).await.0
        }

        async fn notices(&self, user: &str) -> Vec<Value> {
            let (_, body) = self.call("GET", "notifications", user, Value::Null).await;
            body["notifications"].as_array().unwrap().iter().filter(|row| row["kind"] == "workspace.access_review_due").cloned().collect()
        }

        async fn audited(&self, action: &str) -> Vec<crate::store::AuthorizationAuditEvent> {
            self.state.store.list_authorization_audit(ORG, 200).await.unwrap().into_iter().filter(|event| event.action == action).collect()
        }
    }

    fn seat(workspace: &str, user: &str) -> String { format!("{workspace}/{user}") }

    async fn exercise(plane: &Plane, now: i64) {
        let plane = &plane.at(now);
        // Off: nothing is due and nobody is told.
        assert!(plane.waiting(OWNER).await.is_empty());
        sweep(&plane.state).await.unwrap();
        assert!(plane.notices(OWNER).await.is_empty());
        assert_eq!(plane.period(LEAD, json!(180)).await, StatusCode::FORBIDDEN);
        assert_eq!(plane.period(OWNER, json!(30)).await, StatusCode::BAD_REQUEST);
        assert_eq!(plane.call("PUT", "access-review-policy", OWNER, json!({"reason": "r"})).await.0, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(plane.period(ADMIN, json!(180)).await, StatusCode::NO_CONTENT);
        let policy = plane.audited("org.access_review.policy_changed").await;
        assert_eq!((policy.len(), &policy[0].source["days"], &policy[0].target_user_id), (1, &json!(180), &None));

        // Each standing waits for whoever may act on it, never for its holder.
        assert_eq!(plane.waiting(LEAD).await, [seat("w", GUEST)]);
        assert_eq!(plane.waiting(ADMIN).await, [seat("w", LEAD), seat("x", STRAY)]);
        assert_eq!(plane.waiting(OWNER).await, [ADMIN.to_owned(), seat("w", LEAD), seat("x", STRAY)]);
        assert!(plane.waiting(PLAIN).await.is_empty() && plane.waiting(GUEST).await.is_empty());
        let (_, one) = plane.call("GET", "access-reviews?workspaceId=x", OWNER, Value::Null).await;
        assert_eq!((one["items"].as_array().unwrap().len(), &one["periodDays"], &one["items"][0]["guest"]), (1, &json!(180), &json!(true)));
        // A maintainer of two workspaces who opens one is told about the other;
        // whoever runs the organization has the whole list and is not.
        let (_, led) = plane.call("GET", "access-reviews?workspaceId=w", LEAD, Value::Null).await;
        assert_eq!((&led["total"], &led["elsewhere"]), (&json!(1), &json!([])));
        let (status, _) = plane.call("POST", &format!("workspaces/x/members/{LEAD}"), OWNER, json!({"role": "maintainer", "reason": "r"})).await;
        assert!(status.is_success());
        let (_, led) = plane.call("GET", "access-reviews?workspaceId=w", LEAD, Value::Null).await;
        assert_eq!((&led["total"], &led["elsewhere"]), (&json!(1), &json!([{"workspaceId": "x", "workspaceName": "Workspace", "count": 1}])));
        assert_eq!(plane.scoped("GET", "access-reviews", LEAD, Some("w"), Value::Null).await.1["elsewhere"], json!([]));
        assert_eq!(plane.call("GET", "access-reviews?workspaceId=w", OWNER, Value::Null).await.1["elsewhere"], json!([]));
        assert!(plane.call("DELETE", &format!("workspaces/x/members/{LEAD}"), OWNER, json!({"reason": "r"})).await.0.is_success());
        assert_eq!(one["elsewhere"], json!([]));
        // A grant for one workspace neither reads nor decides about another.
        assert_eq!(plane.scoped("GET", "access-reviews?workspaceId=x", LEAD, Some("w"), Value::Null).await.0, StatusCode::FORBIDDEN);
        assert_eq!(plane.scoped("GET", "access-reviews", LEAD, Some("w"), Value::Null).await.1["items"].as_array().unwrap().len(), 1);

        // One notice each, however many wait, and none again for 30 days.
        for _ in 0..2 { sweep(&plane.state).await.unwrap(); }
        assert_eq!(plane.notices(OWNER).await.len(), 1);
        assert!(plane.notices(OWNER).await[0].get("workspaceId").is_none());
        assert_eq!(plane.notices(LEAD).await[0]["workspaceId"], "w");
        assert!(plane.notices(PLAIN).await.is_empty());
        sweep(&plane.at(now + NOTICE_INTERVAL_MS - 1).state).await.unwrap();
        assert_eq!(plane.notices(OWNER).await.len(), 1);
        sweep(&plane.at(now + NOTICE_INTERVAL_MS).state).await.unwrap();
        assert_eq!(plane.notices(OWNER).await.len(), 2);

        // Only those answering for it keep it, as it stands, with a reason.
        assert_eq!(plane.keep(PLAIN, Some("w"), GUEST, "viewer").await.0, StatusCode::FORBIDDEN);
        assert_eq!(plane.keep(ADMIN, Some("w"), GUEST, "viewer").await.0, StatusCode::FORBIDDEN, "the maintainer answers for this one");
        assert_eq!(plane.keep(LEAD, Some("w"), LEAD, "maintainer").await.0, StatusCode::FORBIDDEN);
        assert_eq!(plane.keep(ADMIN, None, ADMIN, "admin").await.0, StatusCode::FORBIDDEN);
        assert_eq!(plane.keep(OWNER, None, OWNER, "owner").await.0, StatusCode::FORBIDDEN);
        for (user, role) in [(GUEST, "member"), (ENDING, "viewer")] {
            let answer = plane.keep(LEAD, Some("w"), user, role).await;
            assert_eq!((answer.0, &answer.1["reason"]), (StatusCode::CONFLICT, &json!("review_subject_changed")), "{user}");
        }
        assert_eq!(plane.call("POST", "access-reviews/confirm", LEAD, json!({"workspaceId": "w", "userId": GUEST, "role": "viewer", "reason": " "})).await.0, StatusCode::BAD_REQUEST);
        assert!(plane.audited("workspace.member.reviewed").await.is_empty());
        let mut feed = plane.state.feed_hub.subscribe_for_test(ORG);
        assert_eq!(plane.keep(LEAD, Some("w"), GUEST, "viewer").await.0, StatusCode::NO_CONTENT);
        assert_eq!(feed.try_recv().unwrap(), FeedFrame::access_review(GUEST, Some("w")));
        assert_eq!(plane.keep(OWNER, None, ADMIN, "admin").await.0, StatusCode::NO_CONTENT);
        assert!(plane.waiting(LEAD).await.is_empty());
        assert_eq!(plane.waiting(OWNER).await, [seat("w", LEAD), seat("x", STRAY)]);
        let kept = plane.audited("workspace.member.reviewed").await;
        assert_eq!((kept.len(), kept[0].actor_user_id.as_str(), kept[0].reason.as_str()), (1, LEAD, "still here"));

        // Due again a whole period later, saying who kept it last.
        let period = 180 * DAY_MS;
        assert!(plane.at(now + period - 1).waiting(LEAD).await.is_empty());
        let later = plane.at(now + period);
        assert_eq!(later.waiting(LEAD).await, [seat("w", GUEST)]);
        let (_, listed) = later.call("GET", "access-reviews", LEAD, Value::Null).await;
        assert_eq!((&listed["items"][0]["decidedAt"], &listed["items"][0]["reviewedByUserId"]), (&json!(now), &json!(LEAD)));

        // A role change and a cleared end are decisions of their own.
        let changed = now + 1;
        let (status, body) = plane.at(changed).call("PATCH", &format!("workspaces/x/members/{STRAY}"), OWNER, json!({"role": "member", "reason": "r"})).await;
        assert!(status.is_success(), "{status} {body}");
        assert_eq!(plane.waiting(ADMIN).await, [seat("w", LEAD)]);
        let ends = now + 7 * DAY_MS;
        for (from, to) in [(Value::Null, json!(ends)), (json!(ends), Value::Null)] {
            let (status, body) = plane.at(changed).call("PUT", &format!("workspaces/w/members/{LEAD}/expiry"), OWNER, json!({"expiresAt": to, "expectedExpiresAt": from, "reason": "r"})).await;
            assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
            assert!(plane.waiting(ADMIN).await.is_empty());
        }
        assert_eq!(plane.at(changed + period).waiting(ADMIN).await, [seat("w", LEAD), seat("x", STRAY)]);

        // Nobody answering costs nobody anything.
        let year = plane.at(now + 366 * DAY_MS);
        sweep(&year.state).await.unwrap();
        for (workspace, user) in [("w", GUEST), ("w", LEAD), ("x", STRAY)] {
            assert!(year.state.store.current_workspace_seat(ORG, workspace, user, now + 366 * DAY_MS).await.unwrap().is_some());
        }

        // Off again, and quiet.
        assert_eq!(plane.state.store.review_period(ORG).await.unwrap(), Some(180));
        assert_eq!(plane.period(OWNER, Value::Null).await, StatusCode::NO_CONTENT);
        assert!(year.waiting(OWNER).await.is_empty());
        assert!(plane.state.store.reviewing_orgs().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn long_lived_standing_is_put_to_whoever_answers_for_it() {
        let now = crate::store::wall_clock_ms();
        let store = InMemoryStore::new();
        for user in PEOPLE { store.add_user(user, user); }
        for (user, role) in MEMBERS { store.add_org_member(ORG, user, role); }
        for workspace in ["w", "x"] { store.add_workspace(ORG, workspace, "Workspace"); }
        for (workspace, user, role) in SEATS { store.add_workspace_member(ORG, workspace, user, role); }
        store.add_workspace_member_until(ORG, "w", ENDING, WorkspaceRole::Viewer, now + DAY_MS);
        store.set_now(now);
        let state = AppState::new(Arc::new(store), GrantSigner::new(&[7; 32]).unwrap(), Arc::new(TestAuthenticator));
        exercise(&Plane { state }, now).await;
    }

    #[tokio::test]
    async fn the_paused_the_retired_and_the_directorys_seats_wait_for_nobody() {
        let store = InMemoryStore::new();
        for user in PEOPLE { store.add_user(user, user); }
        for (user, role) in MEMBERS { store.add_org_member(ORG, user, role); }
        for workspace in ["w", "x"] { store.add_workspace(ORG, workspace, "Workspace"); }
        for (workspace, user, role) in SEATS { store.add_workspace_member(ORG, workspace, user, role); }
        let state = AppState::new(Arc::new(store.clone()), GrantSigner::new(&[7; 32]).unwrap(), Arc::new(TestAuthenticator));
        let plane = Plane { state }.at(400 * DAY_MS);
        assert_eq!(plane.period(OWNER, json!(365)).await, StatusCode::NO_CONTENT);
        assert_eq!(plane.waiting(ADMIN).await.len(), 2);
        {
            let mut tables = store.tables.write();
            tables.workspaces.get_mut(&(ORG.into(), "x".into())).unwrap().state = crate::store::WorkspaceState::Retired;
            tables.directories.insert(ORG.into(), serde_json::from_value(json!({"users": {LEAD: {
                "external": "e", "name": "n", "display": "d", "active": true, "seats": {"w": "maintainer"},
            }}})).unwrap());
        }
        assert!(plane.waiting(ADMIN).await.is_empty());
        assert_eq!(plane.waiting(OWNER).await, [ADMIN]);
        store.tables.write().paused_members.insert((ORG.into(), ADMIN.into()), 1);
        assert!(plane.waiting(OWNER).await.is_empty());
        // Their maintainer on leave, the guests turn to the managers.
        store.tables.write().paused_members.insert((ORG.into(), LEAD.into()), 1);
        assert_eq!(plane.waiting(OWNER).await, [seat("w", ENDING), seat("w", GUEST)]);
        // An owner is reviewed as soon as another can do it.
        store.add_org_member(ORG, PLAIN, OrgRole::Owner);
        assert!(plane.waiting(OWNER).await.contains(&PLAIN.to_owned()) && plane.waiting(PLAIN).await.contains(&OWNER.to_owned()));
    }

    #[tokio::test]
    #[ignore = "requires isolated COLLAB_RLS_ADMIN_DATABASE_URL and COLLAB_RLS_APP_DATABASE_URL"]
    async fn database_long_lived_standing_is_put_to_whoever_answers_for_it() {
        let admin = std::env::var("COLLAB_RLS_ADMIN_DATABASE_URL").unwrap();
        let app = std::env::var("COLLAB_RLS_APP_DATABASE_URL").unwrap();
        let connect = |url: String| async move {
            let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls).await.unwrap();
            tokio::spawn(connection);
            client
        };
        let cluster = connect(admin.clone()).await;
        let database = format!("review_test_{}", Uuid::new_v4().simple());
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
        sql.batch_execute("DELETE FROM workspace_memberships").await.unwrap();
        sql.execute("INSERT INTO workspaces (org_id, id, name, created_at, updated_at) VALUES ($1, 'x', 'Workspace', 1, 1)", &[&ORG]).await.unwrap();
        for user in PEOPLE.into_iter().filter(|user| *user != OWNER) {
            sql.execute("INSERT INTO users (id, display_name, created_at, updated_at) VALUES ($1, $1, 1, 1)", &[&user]).await.unwrap();
        }
        for (user, role) in MEMBERS.into_iter().filter(|(user, _)| *user != OWNER) {
            sql.execute("INSERT INTO org_memberships (org_id, user_id, role, created_at, updated_at) VALUES ($1, $2, $3, 1, 1)", &[&ORG, &user, &role.as_str()]).await.unwrap();
        }
        for (workspace, user, role) in SEATS {
            sql.execute(
                "INSERT INTO workspace_memberships (org_id, workspace_id, user_id, role, created_at, updated_at, expires_at) VALUES ($1, $2, $3, $4, 1, 1, $5)",
                &[&ORG, &workspace, &user, &role.as_str(), &(user == ENDING).then_some(now + DAY_MS)],
            ).await.unwrap();
        }
        let options = || PgConnectOptions { migration_database_url: Some(&admin), ..Default::default() };
        let store = Arc::new(PgStore::connect_with_options(&app, 4, options()).await.unwrap());
        let state = AppState::new(store.clone(), GrantSigner::new(&[7; 32]).unwrap(), Arc::new(TestAuthenticator))
            .with_notification_store(store.clone());
        let plane = Plane { state };
        exercise(&plane, now).await;

        // A seat the directory grants is the identity provider's question.
        assert_eq!(plane.at(now).period(OWNER, json!(90)).await, StatusCode::NO_CONTENT);
        let later = plane.at(now + 200 * DAY_MS);
        assert!(later.waiting(ADMIN).await.contains(&seat("w", LEAD)));
        let resources = json!({"users": {LEAD: {"external": "e", "name": "n", "display": "d", "active": true, "seats": {"w": "maintainer"}}}});
        sql.execute("INSERT INTO collab_directories (org_id, revision, resources) VALUES ($1, 1, $2)", &[&ORG, &resources]).await.unwrap();
        assert!(!later.waiting(ADMIN).await.contains(&seat("w", LEAD)));

        // An audit that cannot be written keeps nothing.
        sql.batch_execute(
            "ALTER TABLE authorization_audit_events ADD CONSTRAINT refuse_reviews CHECK (action NOT LIKE '%.reviewed') NOT VALID",
        ).await.unwrap();
        assert!(later.keep(LEAD, Some("w"), GUEST, "viewer").await.0.is_server_error());
        assert_eq!(later.waiting(LEAD).await, [seat("w", GUEST)]);
        sql.batch_execute("ALTER TABLE authorization_audit_events DROP CONSTRAINT refuse_reviews").await.unwrap();

        // Another tenant sees none of it, and every boot replays the migrations over it.
        assert_eq!(store.review_period("org_other").await.unwrap(), None);
        drop(PgStore::connect_with_options(&app, 1, options()).await.unwrap());
        assert_eq!(later.waiting(LEAD).await, [seat("w", GUEST)]);
        drop((plane, later, store, sql));
        cluster.batch_execute(&format!("DROP DATABASE {database} WITH (FORCE)")).await.unwrap();
    }
}
