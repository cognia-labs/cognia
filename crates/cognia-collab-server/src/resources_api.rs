//! What members hold beyond their seats, for the organization's owners and
//! admins, and telling both sides of a run grant what became of it. See
//! [`crate::store::resources`].
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    api::{authorization_context, authorize_org_management, trimmed, AppState, Failure},
    feed::FeedFrame,
    notifications::{NewNotification, NotificationKind, NotificationSubject},
    paging,
    store::resources::{Departures, ExecutionCapacity, MemberResources, ServiceCandidate},
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/v1/orgs/{org_id}/members/{user_id}/resources", get(member_resources))
        .route("/v1/orgs/{org_id}/departures", get(departures))
        .route("/v1/orgs/{org_id}/team-services/{service_id}/candidates", get(candidates))
        .route("/v1/orgs/{org_id}/team-services/{service_id}/handover", post(hand_over))
        .route("/v1/orgs/{org_id}/execution-capacity", get(capacity))
}

#[derive(Debug, Deserialize)]
struct PageQuery {
    cursor: Option<String>,
}

/// One page of a listing, saying where the next one starts.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Paged<T> {
    #[serde(flatten)]
    page: T,
    next_cursor: Option<String>,
}

#[derive(Debug, Serialize)]
struct Candidates {
    people: Vec<ServiceCandidate>,
}

async fn member_resources(
    State(state): State<AppState>, Path((org, user)): Path<(String, String)>, headers: HeaderMap,
) -> Result<Json<MemberResources>, Failure> {
    authorize_org_management(&state, &org, &headers).await?;
    Ok(Json(state.store.member_resources(&org, &user).await?))
}

async fn departures(
    State(state): State<AppState>, Path(org): Path<String>, Query(query): Query<PageQuery>, headers: HeaderMap,
) -> Result<Json<Paged<Departures>>, Failure> {
    authorize_org_management(&state, &org, &headers).await?;
    let page = state.store.departures(&org, paging::decode(query.cursor.as_deref())?).await?;
    Ok(Json(Paged { next_cursor: page.next.as_ref().map(paging::encode), page }))
}

async fn candidates(
    State(state): State<AppState>, Path((org, service)): Path<(String, String)>, Query(query): Query<PageQuery>, headers: HeaderMap,
) -> Result<Json<Paged<Candidates>>, Failure> {
    authorize_org_management(&state, &org, &headers).await?;
    let after = paging::decode(query.cursor.as_deref())?;
    let (people, next) = state.store.service_candidates(&org, &service, after, (state.now)()).await?;
    Ok(Json(Paged { page: Candidates { people }, next_cursor: next.as_ref().map(paging::encode) }))
}

async fn capacity(
    State(state): State<AppState>, Path(org): Path<String>, Query(query): Query<PageQuery>, headers: HeaderMap,
) -> Result<Json<Paged<ExecutionCapacity>>, Failure> {
    authorize_org_management(&state, &org, &headers).await?;
    let page = state.store.execution_capacity(&org, paging::decode(query.cursor.as_deref())?).await?;
    Ok(Json(Paged { next_cursor: page.next.as_ref().map(paging::encode), page }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HandoverBody {
    responsible_user_id: String,
    /// The revision the caller was looking at.
    revision: i64,
    reason: String,
}

async fn hand_over(
    State(state): State<AppState>, Path((org, service)): Path<(String, String)>, headers: HeaderMap,
    Json(body): Json<HandoverBody>,
) -> Result<StatusCode, Failure> {
    let reason = trimmed(&Some(body.reason)).ok_or_else(|| Failure::BadRequest("reason must not be blank".into()))?;
    let (claims, _) = authorize_org_management(&state, &org, &headers).await?;
    let context = authorization_context(&claims, &headers, reason, (state.now)());
    state.store.hand_over_service(&org, &service, body.revision, &body.responsible_user_id, context).await?;
    // Whoever reads the departures reads them again on an org-level change.
    crate::feed::publish(&state, &org, FeedFrame::membership(&body.responsible_user_id, None));
    Ok(StatusCode::NO_CONTENT)
}

/// Tell both sides that a grant was offered, confirmed or ended, and the
/// recipient of an offer that it waits for them.
pub(crate) async fn announce(state: &AppState, org: &str, change: &serde_json::Value) {
    let field = |name: &str| change[name].as_str();
    let (Some(grant), Some(owner), Some(recipient)) = (field("grantId"), field("ownerId"), field("recipientId")) else {
        return;
    };
    for party in [owner, recipient] {
        crate::feed::publish(state, org, FeedFrame::run_grant(grant, party));
    }
    // Only an offer names the run's workspace.
    let Some(workspace) = field("workspaceId") else { return };
    let written = state.notification_store.record(NewNotification {
        id: format!("ntf_{}", Uuid::new_v4().simple()),
        org_id: org.to_owned(),
        recipient_user_id: recipient.to_owned(),
        workspace_id: Some(workspace.to_owned()),
        kind: NotificationKind::RunGrantOffered,
        subject: NotificationSubject { entity: "run_grant".into(), id: grant.to_owned() },
        actor_user_id: Some(owner.to_owned()),
        dedupe_key: format!("run-grant:{grant}"),
        created_at: (state.now)(),
    }).await;
    match written {
        Ok((row, _)) => crate::feed::publish(state, org, FeedFrame::Notification { recipient_user_id: recipient.to_owned(), seq: row.seq }),
        // The offer stands; its recipient still finds it in the list.
        Err(error) => tracing::warn!(%error, "run grant notice not written"),
    }
}

#[cfg(test)]
mod tests {
    use std::{sync::Arc, time::Duration};

    use axum::{body::{to_bytes, Body}, http::Request};
    use cognia_tenant_auth::{grant::{GrantClaims, GrantSigner}, oidc::TestAuthenticator, OrgId, UserId};
    use serde_json::{json, Value};
    use tower::ServiceExt;

    use super::*;
    use crate::store::{InMemoryStore, OperatorBootstrap, PgConnectOptions, PgStore, Store};

    const ORG: &str = "org_aaaaaaaaaaaaaaaaaaaaaaaa";
    const OWNER: &str = "usr_aaaaaaaaaaaaaaaaaaaaaaaa";
    /// Runs work in `w` and answers for a service there.
    const ANN: &str = "usr_bbbbbbbbbbbbbbbbbbbbbbbb";
    /// Views `w`, so runs nothing in it.
    const VIEWER: &str = "usr_cccccccccccccccccccccccc";
    /// Belongs to the organization, sits nowhere.
    const SEATLESS: &str = "usr_dddddddddddddddddddddddd";
    const RUN: &str = "5f0c9f0e-0000-4000-8000-000000000001";

    async fn call(state: &AppState, method: &str, path: &str, user: &str, body: Value) -> (StatusCode, Value) {
        let grant = GrantClaims::issue(UserId::parse(user).unwrap(), OrgId::parse(ORG).unwrap(), None, Duration::from_secs(300)).unwrap();
        let request = Request::builder().method(method).uri(format!("/v1/orgs/{ORG}/{path}"))
            .header("authorization", format!("Bearer {}", state.signer.sign(&grant).unwrap()))
            .header("content-type", "application/json").body(Body::from(body.to_string())).unwrap();
        let response = crate::router(state.clone()).oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    fn state_of(store: Arc<dyn Store>) -> AppState {
        AppState::new(store, GrantSigner::new(&[7; 32]).unwrap(), Arc::new(TestAuthenticator))
    }

    fn operator() -> OperatorBootstrap {
        OperatorBootstrap {
            org_id: ORG.into(), org_name: "Acme".into(), logto_organization_id: "acme".into(), user_id: OWNER.into(),
            user_name: "Olive".into(), user_email: None, identity_id: "ext_1".into(), identity_provider: "logto".into(),
            identity_subject: "subject-1".into(), workspace_id: "w".into(), workspace_name: "Workspace".into(), now: 1,
        }
    }

    #[tokio::test]
    async fn only_who_runs_the_organization_reads_what_its_members_hold() {
        use cognia_tenant_auth::OrgRole;
        let store = InMemoryStore::new();
        for (user, role) in [(OWNER, OrgRole::Owner), (ANN, OrgRole::Member)] {
            store.add_user(user, user);
            store.add_org_member(ORG, user, role);
        }
        let state = state_of(Arc::new(store));
        for path in [format!("members/{ANN}/resources"), "departures".into(), "execution-capacity".into()] {
            assert_eq!(call(&state, "GET", &path, ANN, Value::Null).await.0, StatusCode::FORBIDDEN, "{path}");
            assert_eq!(call(&state, "GET", &path, OWNER, Value::Null).await.0, StatusCode::OK, "{path}");
        }
        let body = |reason: &str| json!({"responsibleUserId": OWNER, "revision": 1, "reason": reason});
        assert_eq!(call(&state, "POST", "team-services/s/handover", ANN, body("mine")).await.0, StatusCode::FORBIDDEN);
        assert_eq!(call(&state, "POST", "team-services/s/handover", OWNER, body(" ")).await.0, StatusCode::BAD_REQUEST);
        assert_eq!(call(&state, "POST", "team-services/s/handover", OWNER, body("new")).await.0, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    #[ignore = "requires an isolated PostgreSQL instance and COLLAB_RLS_ADMIN_DATABASE_URL / COLLAB_RLS_APP_DATABASE_URL"]
    async fn database_what_a_member_holds_is_shown_parked_and_handed_over() {
        let admin = std::env::var("COLLAB_RLS_ADMIN_DATABASE_URL").unwrap();
        let app = std::env::var("COLLAB_RLS_APP_DATABASE_URL").unwrap();
        let connect = |url: String| async move {
            let (client, connection) = tokio_postgres::connect(&url, tokio_postgres::NoTls).await.unwrap();
            tokio::spawn(connection);
            client
        };
        let cluster = connect(admin.clone()).await;
        let database = format!("resources_test_{}", Uuid::new_v4().simple());
        cluster.batch_execute(&format!("CREATE DATABASE {database}")).await.unwrap();
        let url = |base: &str| format!("{base}{}dbname={database}", if base.contains('?') { "&" } else { "?" });
        let (admin, app) = (url(&admin), url(&app));
        PgStore::connect_admin(&admin, 1).await.unwrap().bootstrap_operator(&operator()).await.unwrap();
        let sql = connect(admin.clone()).await;
        sql.batch_execute(&format!("
            INSERT INTO users (id,display_name,created_at,updated_at) VALUES ('{ANN}','Ann',1,1),('{VIEWER}','Vic',1,1),('{SEATLESS}','Sam',1,1);
            INSERT INTO org_memberships (org_id,user_id,role,created_at,updated_at) VALUES ('{ORG}','{ANN}','member',1,1),('{ORG}','{VIEWER}','member',1,1),('{ORG}','{SEATLESS}','member',1,1);
            INSERT INTO workspace_memberships (org_id,workspace_id,user_id,role,created_at,updated_at) VALUES ('{ORG}','w','{ANN}','member',1,1),('{ORG}','w','{VIEWER}','viewer',1,1);
            INSERT INTO member_partitions (org_id,subject_id,partition_id,membership_epoch,data_generation,home_host_id,state) VALUES ('{ORG}','{ANN}','pb_a',1,1,'h','active');
            INSERT INTO org_capacity_reservations (reservation_id,org_id,owner_id,host_id,pool_id,provider_account_ref,operation_id,request_digest,traffic_class,cpu_millis,memory_mib,pids,storage_mib,inodes,billing_period,state,deadline_at,workspace_id)
              VALUES ('r1','{ORG}','{ANN}','h','h','self-hosted','{RUN}','d','interactive',500,1024,64,2048,1000,'2026-12','active',now(),'w'),
                     ('r2','{ORG}','{ANN}','h','h','self-hosted','done','d','interactive',500,1024,64,2048,1000,'2026-12','released',now(),'w');
            INSERT INTO team_service_principals (service_id,org_id,workspace_id,entry_kind,responsible_user_id,budget_cents_monthly,state) VALUES ('svc','{ORG}','w','im_bot','{ANN}',5000,'active');
        ")).await.unwrap();
        let options = || PgConnectOptions { migration_database_url: Some(&admin), ..Default::default() };
        let store = Arc::new(PgStore::connect_with_options(&app, 6, options()).await.unwrap());
        let state = state_of(store.clone()).with_notification_store(store.clone());
        let grants = |user: &'static str, body: Value| { let state = state.clone(); async move { call(&state, "POST", "run-grants", user, body).await } };
        let list = |user: &'static str| { let state = state.clone(); async move { call(&state, "POST", "run-grants", user, json!({"operation": "list"})).await.1 } };
        let offer = |to: &str| json!({"operation": "issue", "runId": RUN, "recipientId": to, "purpose": "review", "ttlSeconds": 600, "actions": ["private.content.read"]});
        let check = |device: &str| serde_json::from_value(json!({"operation": "check", "runId": RUN, "ownerId": ANN, "recipientId": VIEWER, "deviceId": device, "action": "private.content.read"})).unwrap();
        let opens = |device: &'static str| { let (store, request) = (store.clone(), check(device)); async move { store.run_grant(ORG, VIEWER, Some("h"), request).await.is_ok() } };

        // Somebody who cannot open the run's workspace is not offered it.
        assert_eq!(grants(ANN, offer(SEATLESS)).await.1["reason"], "recipient_ineligible");
        let mut other = offer(VIEWER);
        other["runId"] = json!("done");
        assert_eq!(grants(ANN, other).await.1["reason"], "run_ended");
        let (status, issued) = grants(ANN, offer(VIEWER)).await;
        assert_eq!(status, StatusCode::OK);
        let grant = issued["grantId"].clone();
        assert_eq!(list(ANN).await["runs"][0]["runId"], RUN);
        let given = &list(ANN).await["grants"][0];
        assert_eq!((&given["direction"], &given["counterpartyName"], &given["confirmedAt"]), (&json!("outgoing"), &json!("Vic"), &Value::Null));
        assert!(!opens("phone").await, "an offer nobody confirmed opens nothing");
        let notices: i64 = sql.query_one("SELECT count(*) FROM collab_notifications WHERE recipient_user_id=$1 AND kind='run.grant_offered' AND workspace_id='w'", &[&VIEWER]).await.unwrap().get(0);
        assert_eq!(notices, 1);

        // The recipient names the device, and a later one replaces it.
        let confirm = |device: &str| json!({"operation": "confirm", "grantId": grant, "deviceId": device});
        assert!(!grants(OWNER, confirm("laptop")).await.0.is_success());
        assert!(grants(VIEWER, confirm("phone")).await.0.is_success() && opens("phone").await);
        assert!(grants(VIEWER, confirm("laptop")).await.0.is_success() && opens("laptop").await && !opens("phone").await);
        assert_eq!(list(VIEWER).await["grants"][0]["deviceId"], "laptop");
        assert_eq!(list(ANN).await["grants"][0]["deviceId"], Value::Null, "the owner is not told which device");
        assert_eq!(list(OWNER).await, json!({"runs": [], "grants": []}));

        // Neither side of a grant waits for another organization's change.
        let blocker = connect(admin.clone()).await;
        blocker.batch_execute("BEGIN").await.unwrap();
        blocker.query_one(crate::standing::STANDING_CHANGE_LOCK_SQL, &[]).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            assert!(opens("laptop").await);
            assert_eq!(list(ANN).await["grants"].as_array().unwrap().len(), 1);
            let second = grants(ANN, offer(VIEWER)).await.1["grantId"].clone();
            let end = json!({"operation": "revoke", "grantId": second});
            assert!(!grants(OWNER, end.clone()).await.0.is_success());
            assert!(grants(VIEWER, end).await.0.is_success(), "a recipient may turn it down");
        }).await.expect("run grants wait for the shared fence");
        // An offer does wait for a change to either person, and then sees it.
        blocker.execute("UPDATE org_memberships SET paused_at=1 WHERE user_id=$1", &[&VIEWER]).await.unwrap();
        let waiting = tokio::spawn({ let (state, body) = (state.clone(), offer(VIEWER)); async move { call(&state, "POST", "run-grants", ANN, body).await } });
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!waiting.is_finished());
        blocker.batch_execute("COMMIT").await.unwrap();
        assert_eq!(waiting.await.unwrap().1["reason"], "recipient_ineligible");
        assert!(!opens("laptop").await, "a paused recipient opens nothing");
        sql.execute("UPDATE org_memberships SET paused_at=NULL WHERE user_id=$1", &[&VIEWER]).await.unwrap();

        // What pausing would touch, and what it left behind.
        let resources = || { let state = state.clone(); async move { call(&state, "GET", &format!("members/{ANN}/resources"), OWNER, Value::Null).await.1 } };
        let before = resources().await;
        assert_eq!((&before["storageActive"], &before["activeRuns"], &before["runGrants"], &before["services"][0]["state"]), (&json!(true), &json!(1), &json!(1), &json!("active")));
        let capacity = call(&state, "GET", "execution-capacity", OWNER, Value::Null).await.1;
        assert_eq!(capacity["held"], json!({"cpuMillis": 500, "memoryMib": 1024, "pids": 64, "storageMib": 2048, "inodes": 1000, "runs": 1}));
        assert_eq!((&capacity["limits"], &capacity["members"][0]["displayName"]), (&Value::Null, &json!("Ann")));
        for paused in [true, false] {
            let (status, _) = call(&state, "PUT", &format!("members/{ANN}/pause"), OWNER, json!({"paused": paused, "reason": "leave"})).await;
            assert_eq!(status, StatusCode::NO_CONTENT);
            let after = resources().await;
            assert_eq!((&after["storageActive"], &after["runGrants"], &after["services"][0]["state"]), (&json!(false), &json!(0), &json!("paused_owner_departed")));
            assert_eq!(after["sealedStorage"].as_array().unwrap().len(), 1);
        }
        let departures = || { let state = state.clone(); async move { call(&state, "GET", "departures", OWNER, Value::Null).await.1 } };
        let left = departures().await;
        let sealed = &left["sealedStorage"][0];
        assert_eq!(sealed["displayName"], "Ann");
        assert_eq!(sealed["keptUntil"].as_i64().unwrap() - sealed["sealedAt"].as_i64().unwrap(), 30 * 86_400_000);
        assert_eq!((&left["pausedServices"][0]["workspaceName"], &left["nextCursor"]), (&json!("Workspace"), &Value::Null));
        assert_eq!((&left["pausedServicesTotal"], &left["sealedStorageTotal"]), (&json!(1), &json!(1)));

        // Whoever takes the service over has to be able to run work there.
        let revision = left["pausedServices"][0]["revision"].as_i64().unwrap();
        let hand_over = |to: &str, revision: i64| { let (state, body) = (state.clone(), json!({"responsibleUserId": to, "revision": revision, "reason": "left"})); async move { call(&state, "POST", "team-services/svc/handover", OWNER, body).await } };
        // The owner sits nowhere in it, and may: a viewer's seat would not stop them either.
        let candidates = call(&state, "GET", "team-services/svc/candidates", OWNER, Value::Null).await.1;
        assert_eq!(candidates, json!({"people": [{"userId": OWNER, "displayName": "Olive"}, {"userId": ANN, "displayName": "Ann"}], "nextCursor": null}));
        assert_eq!(call(&state, "GET", "team-services/none/candidates", OWNER, Value::Null).await.0, StatusCode::NOT_FOUND);
        for unable in [VIEWER, SEATLESS, "usr_nobody"] {
            assert_eq!(hand_over(unable, revision).await.1["reason"], "recipient_ineligible", "{unable}");
        }
        assert_eq!(hand_over(ANN, revision - 1).await.1["reason"], "service_changed");
        sql.batch_execute("ALTER TABLE authorization_audit_events ADD CONSTRAINT refuse_handover CHECK (action NOT LIKE '%.handed_over') NOT VALID").await.unwrap();
        assert!(hand_over(ANN, revision).await.0.is_server_error());
        sql.batch_execute("ALTER TABLE authorization_audit_events DROP CONSTRAINT refuse_handover").await.unwrap();
        assert_eq!(departures().await["pausedServices"].as_array().unwrap().len(), 1, "no audit, no handover");
        assert_eq!(hand_over(ANN, revision).await.0, StatusCode::NO_CONTENT);
        assert_eq!(hand_over(ANN, revision).await.1["reason"], "service_changed");
        assert_eq!(departures().await["pausedServices"], json!([]));

        // Every row is reachable without deciding any, and the counts are of all of them.
        sql.batch_execute(&format!("
            INSERT INTO team_service_principals (service_id,org_id,workspace_id,entry_kind,responsible_user_id,budget_cents_monthly,state)
              SELECT 'old_'||lpad(n::text,3,'0'),'{ORG}','w','im_bot','{ANN}',1,'paused_owner_departed' FROM generate_series(1,201) n;
            INSERT INTO users (id,display_name,created_at,updated_at) SELECT 'usr_bulk_'||lpad(n::text,3,'0'),'Bulk',1,1 FROM generate_series(1,201) n;
            INSERT INTO org_memberships (org_id,user_id,role,created_at,updated_at) SELECT '{ORG}',id,'admin',1,1 FROM users WHERE id LIKE 'usr_bulk_%';
            INSERT INTO member_partitions (org_id,subject_id,partition_id,membership_epoch,data_generation,home_host_id,state) SELECT '{ORG}',id,id,1,1,'h','active' FROM users WHERE id LIKE 'usr_bulk_%';
            INSERT INTO org_capacity_reservations (reservation_id,org_id,owner_id,host_id,pool_id,provider_account_ref,operation_id,request_digest,traffic_class,cpu_millis,memory_mib,pids,storage_mib,inodes,billing_period,state,deadline_at,workspace_id)
              SELECT 'b'||id,'{ORG}',id,'h','h','self-hosted','b'||id,'d','interactive',1,1,1,1,1,'2026-12','active',now(),'w' FROM users WHERE id LIKE 'usr_bulk_%';
        ")).await.unwrap();
        // `svc` runs again and sorts after everything that stopped.
        let busy = resources().await;
        assert_eq!((&busy["activeServicesTotal"], &busy["pausedServicesTotal"], &busy["services"][0]["serviceId"]), (&json!(1), &json!(201), &json!("svc")));
        for (path, list) in [("departures", "pausedServices"), ("execution-capacity", "members"), ("team-services/svc/candidates", "people")] {
            let first = call(&state, "GET", path, OWNER, Value::Null).await.1;
            assert_eq!(first[list].as_array().unwrap().len(), 200, "{path}");
            let cursor = first["nextCursor"].as_str().unwrap();
            let last = call(&state, "GET", &format!("{path}?cursor={cursor}"), OWNER, Value::Null).await.1;
            assert_eq!(last["nextCursor"], Value::Null, "{path}");
            let rows = last[list].as_array().unwrap();
            assert!(!rows.is_empty() && rows.iter().all(|row| !first[list].as_array().unwrap().contains(row)), "{path}: {rows:?}");
        }
        // Storage past its retention is no longer offered as kept.
        sql.batch_execute("UPDATE member_partitions SET retention_expires_at=now()").await.unwrap();
        assert_eq!(departures().await["sealedStorage"], json!([]));

        // Every boot replays the migrations over a confirmed-less offer.
        sql.batch_execute("UPDATE resource_grants SET device_id=NULL").await.unwrap();
        drop(PgStore::connect_with_options(&app, 1, options()).await.unwrap());
        drop((state, store, sql, blocker));
        cluster.batch_execute(&format!("DROP DATABASE {database} WITH (FORCE)")).await.unwrap();
    }
}
