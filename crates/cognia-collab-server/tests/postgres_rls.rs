use cognia_collab_server::{OperatorBootstrap, PgStore};
use cognia_collab_server::store::{PgConnectOptions, Store};
use tokio_postgres::{Client, NoTls};

mod shared_chat_scenarios;
mod team_files_scenarios;

struct TestDatabase {
    name: String,
    url: String,
    cluster_admin: Client,
    connection_task: tokio::task::JoinHandle<()>,
}

impl TestDatabase {
    async fn create() -> Self {
        let url = std::env::var("COLLAB_RLS_ADMIN_DATABASE_URL").unwrap();
        let (cluster_admin, connection) = tokio_postgres::connect(&url, NoTls).await.unwrap();
        let connection_task = tokio::spawn(async move { connection.await.unwrap() });
        let name = format!("rls_test_{}", uuid::Uuid::new_v4().simple());
        cluster_admin
            .batch_execute(&format!("CREATE DATABASE {name}"))
            .await
            .unwrap();
        Self {
            url: Self::url_for(&url, &name),
            name,
            cluster_admin,
            connection_task,
        }
    }

    fn url_for(url: &str, database: &str) -> String {
        let separator = if url.contains('?') { '&' } else { '?' };
        format!("{url}{separator}dbname={database}&application_name={database}")
    }

    async fn cleanup(self) {
        self.cleanup_with_role(None).await;
    }

    async fn cleanup_with_role(self, role: Option<&str>) {
        self.cluster_admin
            .batch_execute(&format!("DROP DATABASE {} WITH (FORCE)", self.name))
            .await
            .unwrap();
        if let Some(role) = role {
            self.cluster_admin
                .batch_execute(&format!("DROP ROLE \"{}\"", role.replace('"', "\"\"")))
                .await.unwrap();
        }
        drop(self.cluster_admin);
        self.connection_task.await.unwrap();
    }
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn single_connection_search_and_directory_listing_reach_the_last_page() {
    use cognia_collab_server::{
        store::{IssueQuery, PlanQuery, RunQuery},
        team_files::{ListCursor, TeamFileActorContext, TeamFileView},
        team_files_acl::SearchOrgQuery,
        team_files_store::{ListQuery, TeamFileStore},
    };
    use cognia_tenant_auth::WorkspaceCapability;
    use std::{collections::HashMap, time::Duration};

    let database = TestDatabase::create().await;
    let store = PgStore::connect_admin(&database.url, 1).await.unwrap();
    let scope = bootstrap("search");
    store.bootstrap_operator(&scope).await.unwrap();
    let (client, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let task = tokio::spawn(connection);
    client
        .execute(
            "INSERT INTO team_file_folders
         (id, org_id, workspace_id, name, path, path_key, created_at, updated_at)
         SELECT label, $1, $2, label, label, label, 1, 1 FROM
           (SELECT 'folder' || lpad(i::text, 3, '0') AS label FROM generate_series(1,101) i) rows",
            &[&scope.org_id, &scope.workspace_id],
        )
        .await
        .unwrap();
    drop(client);
    task.await.unwrap().unwrap();
    let mut search = SearchOrgQuery {
        org_id: scope.org_id.clone(),
        query: "folder".into(),
        actor_user_id: scope.user_id.clone(),
        workspace_caps: HashMap::from([(
            scope.workspace_id.clone(),
            (scope.workspace_name.clone(), WorkspaceCapability::Read),
        )]),
        workspace_names: HashMap::new(),
        now: 2,
        cursor: None,
        limit: 50,
    };
    let mut list = ListQuery {
        org_id: scope.org_id.clone(),
        workspace_id: scope.workspace_id.clone(),
        prefix: None,
        recursive: false,
        folders_only: false,
        view: TeamFileView::All,
        user_id: scope.user_id.clone(),
        actor: Some(TeamFileActorContext {
            user_id: scope.user_id.clone(),
            workspace_capability: Some(WorkspaceCapability::Read),
            token_scope: None,
            now: 2,
        }),
        cursor: None,
        since: None,
        limit: 50,
    };
    let mut paths = Vec::new();
    for expected in [50, 50, 1] {
        let page = tokio::time::timeout(Duration::from_secs(5), store.search_org(search.clone()))
            .await
            .expect("org search must release the only connection")
            .unwrap();
        assert_eq!(page.items.len(), expected);
        paths.extend(
            page.items
                .into_iter()
                .map(|hit| hit.folder.unwrap().path_key),
        );
        search.cursor = page.next_cursor;
        let directory = TeamFileStore::list(&store, list.clone()).await.unwrap();
        assert_eq!(directory.items.len(), expected);
        list.cursor = directory
            .next_cursor
            .as_deref()
            .map(|raw| ListCursor::parse(raw).unwrap());
    }
    assert!(search.cursor.is_none() && list.cursor.is_none());
    assert_eq!(
        paths,
        (1..=101)
            .map(|i| format!("folder{i:03}"))
            .collect::<Vec<_>>()
    );
    // Exercise the database parameter types of all three keyset queries.
    let after = Some((1.0, 1, "last".to_owned()));
    let limit = Some(2);
    store
        .list_issues(
            &scope.org_id,
            IssueQuery {
                after: after.clone(),
                limit,
                updated_since: Some(1),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    store
        .list_plans(
            &scope.org_id,
            PlanQuery {
                after: after.clone(),
                limit,
                updated_since: Some(1),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    store
        .list_runs(
            &scope.org_id,
            RunQuery {
                after,
                limit,
                updated_since: Some(1),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    drop(store);
    database.cleanup().await;
}

#[test]
fn isolated_database_url_preserves_each_roles_connection_options() {
    for url in [
        "postgresql://admin:synthetic@localhost:5433/postgres",
        "postgresql://cognia_rls_app:synthetic@localhost:5433/postgres?sslmode=disable",
    ] {
        let original: tokio_postgres::Config = url.parse().unwrap();
        let isolated: tokio_postgres::Config =
            TestDatabase::url_for(url, "scenario_db").parse().unwrap();
        assert_eq!(isolated.get_dbname(), Some("scenario_db"));
        assert_eq!(isolated.get_application_name(), Some("scenario_db"));
        assert_eq!(isolated.get_user(), original.get_user());
        assert_eq!(isolated.get_password(), original.get_password());
        assert_eq!(isolated.get_hosts(), original.get_hosts());
        assert_eq!(isolated.get_ports(), original.get_ports());
        assert_eq!(isolated.get_ssl_mode(), original.get_ssl_mode());
    }
}

async fn health_rls(store: PgStore) -> serde_json::Value {
    use std::{sync::Arc, time::Duration};
    use axum::{body::{to_bytes, Body}, http::Request};
    use cognia_collab_server::{router, AppState};
    use cognia_tenant_auth::{grant::GrantSigner, oidc::{OidcAuthenticator, OidcConfig}};
    use tower::ServiceExt;

    let oidc = OidcAuthenticator::new(OidcConfig {
        issuer: "https://issuer.invalid/oidc".into(),
        audience: "collab".into(),
        tenant_claim: "organization_id".into(),
        jwks_ttl: Duration::from_secs(300),
    }).unwrap();
    let state = AppState::new(Arc::new(store), GrantSigner::new(&[7; 32]).unwrap(), Arc::new(oidc));
    let response = router(state).oneshot(Request::builder().uri("/health").body(Body::empty()).unwrap()).await.unwrap();
    assert_eq!(response.status(), axum::http::StatusCode::OK);
    serde_json::from_slice(&to_bytes(response.into_body(), 16_384).await.unwrap()).unwrap()
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance with a superuser admin URL"]
async fn privileged_app_url_is_refused_and_explicit_override_reports_bypassed() {
    let database = TestDatabase::create().await;
    let result = PgStore::connect(&database.url, 2).await;
    let error = result.err().expect("superuser app URL must be refused").to_string();
    assert!(error.contains("COLLAB_MIGRATION_DATABASE_URL"), "{error}");
    assert!(error.contains("COLLAB_ALLOW_PRIVILEGED_DB_ROLE=true"), "{error}");
    let store = PgStore::connect_with_options(&database.url, 2, PgConnectOptions {
        allow_privileged_db_role: true,
        ..PgConnectOptions::default()
    }).await.unwrap();
    assert_eq!(health_rls(store).await["rls"], "bypassed");
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance with role creation privileges"]
async fn migrator_provisions_missing_app_role_and_preserves_it_on_reboot() {
    let database = TestDatabase::create().await;
    // Exercise server-side SQL quoting of an identifier and a password literal.
    let role = format!("app_{}\"quoted", uuid::Uuid::new_v4().simple());
    let password = "synthetic'password";
    let app_url = format!("{}&user={}&password=synthetic%27password", database.url, role.replace('"', "%22"));
    let missing_password = PgStore::connect_with_options(&app_url, 2, PgConnectOptions {
        migration_database_url: Some(&database.url),
        app_db_role: Some(&role),
        ..PgConnectOptions::default()
    }).await.err().expect("creating a missing role requires its password");
    assert!(missing_password.to_string().contains("COLLAB_APP_DB_PASSWORD"));
    let store = PgStore::connect_with_options(&app_url, 2, PgConnectOptions {
        migration_database_url: Some(&database.url),
        app_db_role: Some(&role),
        app_db_password: Some(password),
        ..PgConnectOptions::default()
    }).await.unwrap();
    assert_eq!(health_rls(store).await["rls"], "enforced");

    let (admin, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let task = tokio::spawn(async move { connection.await.unwrap() });
    let attributes = admin.query_one(
        "SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = $1", &[&role],
    ).await.unwrap();
    assert!(attributes.get::<_, bool>(0));
    for index in 1..5 { assert!(!attributes.get::<_, bool>(index)); }
    // Objects created after boot inherit the same least-privilege grants.
    admin.batch_execute(
        "CREATE TABLE public.future_grants (id bigint); \
         CREATE SEQUENCE public.future_sequence; \
         CREATE FUNCTION public.future_function() RETURNS integer LANGUAGE sql AS 'SELECT 1'; \
         REVOKE EXECUTE ON FUNCTION public.future_function() FROM PUBLIC;"
    ).await.unwrap();
    let (app, connection) = tokio_postgres::connect(&app_url, NoTls).await.unwrap();
    let app_task = tokio::spawn(async move { connection.await.unwrap() });
    let privileges = app.query_one(
        "SELECT has_schema_privilege('public', 'USAGE'), \
         (SELECT bool_and(has_table_privilege('users', privilege)) \
          FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS privilege), \
         (SELECT bool_and(has_table_privilege('future_grants', privilege)) \
          FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS privilege), \
         (SELECT bool_and(has_sequence_privilege('future_sequence', privilege)) \
          FROM unnest(ARRAY['USAGE','SELECT']) AS privilege), \
         has_function_privilege('future_function()', 'EXECUTE'), \
         has_table_privilege('future_grants', 'TRUNCATE')", &[],
    ).await.unwrap();
    for index in 0..5 { assert!(privileges.get::<_, bool>(index)); }
    assert!(!privileges.get::<_, bool>(5));
    app.batch_execute("INSERT INTO future_grants VALUES (1); UPDATE future_grants SET id = 2; SELECT * FROM future_grants; DELETE FROM future_grants; SELECT nextval('future_sequence'); SELECT future_function();").await.unwrap();
    drop(app);
    app_task.await.unwrap();
    // No explicit role name: current_user is resolved from the app connection.
    // A supplied replacement password must not rotate an existing login.
    let store = PgStore::connect_with_options(&app_url, 2, PgConnectOptions {
        migration_database_url: Some(&database.url),
        app_db_password: Some("must-not-rotate"),
        ..PgConnectOptions::default()
    }).await.unwrap();
    assert_eq!(health_rls(store).await["rls"], "enforced");
    assert!(PgStore::connect_operator(&app_url, 2).await.is_err());
    drop(admin);
    task.await.unwrap();
    database.cleanup_with_role(Some(&role)).await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn concurrent_bootstrap_waits_for_migration_lock_and_completes() {
    use std::time::Duration;

    let database = TestDatabase::create().await;
    let isolated_url = database.url.clone();
    let (admin, connection) = tokio_postgres::connect(&isolated_url, NoTls).await.unwrap();
    let connection_task = tokio::spawn(async move { connection.await.unwrap() });
    admin
        .batch_execute("SELECT pg_advisory_lock(hashtextextended('cognia.collab.migrations', 0))")
        .await
        .unwrap();
    let first_url = isolated_url.clone();
    let first = tokio::spawn(async move { PgStore::connect_admin(&first_url, 2).await });
    let second = tokio::spawn(async move { PgStore::connect_admin(&isolated_url, 2).await });

    // Observe both connections waiting at the migration barrier, rather than
    // relying on scheduler timing to reproduce a catalog-write collision.
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let waiting: i64 = admin
                .query_one(
                    "SELECT count(*) FROM pg_stat_activity \
                     WHERE application_name = $1 AND wait_event = 'advisory'",
                    &[&database.name],
                )
                .await
                .unwrap()
                .get(0);
            if waiting == 2 {
                break;
            }
            assert!(!first.is_finished() && !second.is_finished());
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("both bootstrap connections must wait for the migration lock");

    admin
        .batch_execute("SELECT pg_advisory_unlock(hashtextextended('cognia.collab.migrations', 0))")
        .await
        .unwrap();
    let (first, second) = tokio::time::timeout(Duration::from_secs(20), async {
        tokio::join!(first, second)
    })
    .await
    .expect("both serialized migrations must finish");
    let first = first.unwrap().expect("first bootstrap succeeds");
    let second = second.unwrap().expect("second bootstrap succeeds");
    let exists: bool = admin
        .query_one("SELECT to_regclass('public.users') IS NOT NULL", &[])
        .await
        .unwrap()
        .get(0);
    assert!(exists, "the schema is committed after bootstrap");
    drop((first, second));
    drop(admin);
    connection_task.await.unwrap();
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn shared_chat_claim_is_atomic_and_survives_pool_reconnect() {
    use cognia_collab_server::chat::{SessionRole, SessionStatus};
    use cognia_collab_server::chat_store::{
        ChatStore, NewChatRunLease, NewChatRunQueueItem, NewSessionEvent, NewSharedSession,
    };
    // A different integration test is free to migrate/bootstrap concurrently;
    // its DDL must not contend with this scenario's lease transactions.
    let database = TestDatabase::create().await;
    let url = database.url.clone();
    let store = PgStore::connect_admin(&url, 4).await.unwrap();
    let scope = bootstrap("shared_queue");
    store.bootstrap_operator(&scope).await.unwrap();
    let mut participant = bootstrap("shared_participant");
    participant.org_id = scope.org_id.clone();
    participant.logto_organization_id = scope.logto_organization_id.clone();
    participant.workspace_id = scope.workspace_id.clone();
    store.bootstrap_operator(&participant).await.unwrap();
    let session_id = format!("session_{}", uuid::Uuid::new_v4());
    store
        .create_session(NewSharedSession {
            isolation_scope: cognia_collab_server::chat::SessionIsolationScope::WorkspaceShared,
            id: session_id.clone(),
            org_id: scope.org_id.clone(),
            workspace_id: scope.workspace_id.clone(),
            title: "Queue integration".into(),
            status: SessionStatus::Active,
            created_by_user_id: scope.user_id.clone(),
            now: 1,
            operation_id: session_id.clone(),
        })
        .await
        .unwrap();
    store
        .put_member(
            &scope.org_id,
            &session_id,
            &scope.workspace_id,
            &participant.user_id,
            SessionRole::Member,
            false,
            false,
            &scope.user_id,
            2,
        )
        .await
        .unwrap();
    // This executes the qualified-column discovery SQL, not an in-memory stand-in.
    assert!(store
        .list_sessions(&scope.org_id, &scope.user_id, Some(&scope.workspace_id))
        .await
        .unwrap()
        .iter()
        .any(|session| session.id == session_id));
    let event = NewSessionEvent {
        tool_detail_revision: None,
        id: format!("event_{session_id}"),
        org_id: scope.org_id.clone(),
        workspace_id: scope.workspace_id.clone(),
        session_id: session_id.clone(),
        kind: "message.created".into(),
        actor_kind: "human".into(),
        actor_id: scope.user_id.clone(),
        actor_label: None,
        payload: serde_json::json!({"messageId":"question","role":"user","parts":[{"type":"text","text":"hello"}]}),
        now: 2,
        operation_id: format!("message_{session_id}"),
    };
    let durable = store.append_session_event(event.clone()).await.unwrap();
    assert_eq!(store.append_session_event(event).await.unwrap(), durable);
    let q1 = format!("q1_{session_id}");
    let q2 = format!("q2_{session_id}");
    for (id, now) in [(&q1, 3), (&q2, 4)] {
        store
            .enqueue_run_input(NewChatRunQueueItem {
                id: id.clone(),
                org_id: scope.org_id.clone(),
                workspace_id: scope.workspace_id.clone(),
                session_id: session_id.clone(),
                requested_by_user_id: if id == &q1 {
                    scope.user_id.clone()
                } else {
                    participant.user_id.clone()
                },
                payload: serde_json::json!({"messageId":"question"}),
                now,
                operation_id: id.clone(),
            })
            .await
            .unwrap();
    }
    let lease = |device: &str| NewChatRunLease {
        id: format!("lease_{device}_{session_id}"),
        org_id: scope.org_id.clone(),
        workspace_id: scope.workspace_id.clone(),
        session_id: session_id.clone(),
        run_id: format!("run_{device}_{session_id}"),
        holder_user_id: scope.user_id.clone(),
        holder_device_id: device.into(),
        token_hash: format!("hash_{device}"),
        token_expires_at: 100,
        heartbeat_expires_at: 100,
        now: 5,
        operation_id: format!("claim_{device}_{session_id}"),
    };
    assert!(store
        .claim_run_queue(lease("later"), &q2, false)
        .await
        .is_err());
    let (first, second) = tokio::join!(
        store.claim_run_queue(lease("desktop"), &q1, false),
        store.claim_run_queue(lease("browser"), &q1, false),
    );
    assert_ne!(
        first.is_ok(),
        second.is_ok(),
        "exactly one device must acquire the writer lease"
    );
    let (winner, item) = first.or(second).unwrap();
    assert_eq!(item.payload["contextSequence"], durable.sequence);
    drop(store);
    let store = PgStore::connect_admin(&url, 2).await.unwrap();
    let replay = store
        .claim_run_queue(lease(&winner.holder_device_id), &q1, false)
        .await
        .unwrap();
    assert_eq!(replay.0, winner);
    let mut takeover = lease("replacement");
    takeover.holder_user_id = participant.user_id.clone();
    takeover.now = 101;
    takeover.token_expires_at = 200;
    takeover.heartbeat_expires_at = 200;
    assert!(store
        .claim_run_queue(takeover.clone(), &q2, false)
        .await
        .is_err());
    let (replacement, requested) = store.claim_run_queue(takeover, &q2, true).await.unwrap();
    assert_eq!(requested.requested_by_user_id, participant.user_id);
    store
        .remove_member(&scope.org_id, &session_id, &participant.user_id, &scope.user_id, 102)
        .await
        .unwrap();
    assert!(store
        .validate_run_token(
            &scope.org_id,
            &session_id,
            &replacement.run_id,
            "hash_replacement",
            103
        )
        .await
        .is_err());
    let stale = NewSessionEvent {
        tool_detail_revision: None,
        id: format!("late_{session_id}"),
        org_id: scope.org_id.clone(),
        workspace_id: scope.workspace_id.clone(),
        session_id: session_id.clone(),
        kind: "message.created".into(),
        actor_kind: "agent".into(),
        actor_id: format!("run:{}", winner.run_id),
        actor_label: None,
        payload: serde_json::json!({"messageId":"late","role":"assistant","parts":[]}),
        now: 102,
        operation_id: format!("late_{session_id}"),
    };
    assert!(store
        .append_session_run_event(
            stale,
            &winner.run_id,
            &format!("hash_{}", winner.holder_device_id)
        )
        .await
        .is_err());
    assert_eq!(
        store
            .list_session_events(&scope.org_id, &session_id, 0, 100)
            .await
            .unwrap()
            .len(),
        1
    );
    drop(store);
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL instance and two database roles"]
async fn force_rls_isolates_reads_and_every_write_across_pool_reuse() {
    let database = TestDatabase::create().await;
    let admin_url = database.url.clone();
    let app_url = std::env::var("COLLAB_RLS_APP_DATABASE_URL")
        .expect("COLLAB_RLS_APP_DATABASE_URL must name a non-BYPASSRLS application role");
    let app_url = TestDatabase::url_for(&app_url, &database.name);

    let admin_store = PgStore::connect_admin(&admin_url, 2)
        .await
        .expect("admin migrations must succeed");
    admin_store
        .bootstrap_operator(&bootstrap("a"))
        .await
        .expect("tenant A bootstrap must succeed");
    admin_store
        .bootstrap_operator(&bootstrap("b"))
        .await
        .expect("tenant B bootstrap must succeed");

    let (admin, admin_connection) = tokio_postgres::connect(&admin_url, NoTls)
        .await
        .expect("admin SQL connection must open");
    let admin_task = tokio::spawn(async move {
        admin_connection
            .await
            .expect("admin SQL connection must stay healthy");
    });
    // Exercise the production migrator's grants, including default privileges.
    let app_store = PgStore::connect_with_options(&app_url, 2, PgConnectOptions {
        migration_database_url: Some(&admin_url),
        ..PgConnectOptions::default()
    }).await.expect("least-privilege application boot must succeed");
    assert_eq!(app_store.rls_status(), cognia_collab_server::store::RlsStatus::Enforced);
    drop(app_store);

    let (mut app, app_connection) = tokio_postgres::connect(&app_url, NoTls)
        .await
        .expect("application SQL connection must open");
    let app_task = tokio::spawn(async move {
        app_connection
            .await
            .expect("application SQL connection must stay healthy");
    });

    let role = app
        .query_one(
            "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user",
            &[],
        )
        .await
        .expect("application role attributes must be readable");
    assert!(!role.get::<_, bool>(0), "test role must not be superuser");
    assert!(!role.get::<_, bool>(1), "test role must not bypass RLS");

    assert_force_rls(&app).await;
    assert_tenant_read(&mut app, "org_a", "org_a").await;
    assert_tenant_read(&mut app, "org_b", "org_b").await;
    assert_unscoped_connection_is_empty(&mut app).await;
    assert_crud_and_cross_tenant_writes(&mut app).await;
    assert_pool_reuse_clears_tenant(&mut app).await;
    assert_subject_scope_sees_only_its_own_person(&mut app).await;
    assert_invitation_lookup_needs_the_token_hash(&mut app).await;
    assert_bootstrap_writes_pass_every_check_in_order(&mut app).await;
    assert_operation_and_credential_rows_are_owner_only(&mut app).await;
    drop((app, admin, admin_store));
    app_task.await.unwrap();
    admin_task.await.unwrap();
    database.cleanup().await;
}

// ── Migration 0009: the account control plane ────────────────────────────────
//
// These run as the least-privilege application role, so what they prove is
// that the subject-, token-, operation- and credential-scoped policies expose
// exactly one person's rows and nothing else, with no `app.tenant_id` bound.

/// The two-step bind `PgStore::list_account_memberships` performs: the
/// subject opens its own `external_identities` rows, and the user ids that
/// lookup returns are bound as `app.account_user_ids` for every other policy.
async fn bind_subject(transaction: &tokio_postgres::Transaction<'_>, subject: &str, tenant: &str) {
    for (name, value) in [
        ("app.account_provider", "logto"),
        ("app.account_subject", subject),
        ("app.account_tenant", tenant),
    ] {
        transaction
            .execute("SELECT set_config($1, $2, true)", &[&name, &value])
            .await
            .expect("subject bind must succeed");
    }
    let user_ids: Vec<String> = transaction
        .query(
            "SELECT DISTINCT user_id FROM external_identities ORDER BY user_id",
            &[],
        )
        .await
        .expect("subject lookup must succeed")
        .iter()
        .map(|row| row.get(0))
        .collect();
    transaction
        .execute(
            "SELECT set_config('app.account_user_ids', $1, true)",
            &[&user_ids.join(",")],
        )
        .await
        .expect("user id bind must succeed");
}

async fn assert_subject_scope_sees_only_its_own_person(client: &mut Client) {
    // Subject A across every tenant: exactly A's rows, and only org_a.
    let transaction = client.transaction().await.expect("transaction must start");
    bind_subject(&transaction, "subject_a", "").await;
    let users: Vec<String> = transaction
        .query("SELECT id FROM users ORDER BY id", &[])
        .await
        .expect("subject-scoped users read must succeed")
        .iter()
        .map(|row| row.get(0))
        .collect();
    assert_eq!(users, vec!["usr_a".to_string()]);
    let orgs: Vec<String> = transaction
        .query("SELECT id FROM orgs ORDER BY id", &[])
        .await
        .expect("subject-scoped orgs read must succeed")
        .iter()
        .map(|row| row.get(0))
        .collect();
    assert_eq!(orgs, vec!["org_a".to_string()]);
    let memberships: i64 = transaction
        .query_one("SELECT count(*) FROM org_memberships", &[])
        .await
        .expect("subject-scoped memberships read must succeed")
        .get(0);
    assert_eq!(memberships, 1);
    // Read-only: the subject scope grants no write anywhere.
    let write = transaction
        .execute(
            "UPDATE org_memberships SET role = 'owner' WHERE user_id = 'usr_a'",
            &[],
        )
        .await
        .expect("a subject-scoped update must be invisible, not an error");
    assert_eq!(write, 0);
    transaction.commit().await.expect("transaction must commit");

    // A tenant narrows: subject A asked about tenant B sees nothing.
    let transaction = client.transaction().await.expect("transaction must start");
    bind_subject(&transaction, "subject_a", "logto_org_b").await;
    let count: i64 = transaction
        .query_one("SELECT count(*) FROM users", &[])
        .await
        .expect("narrowed read must succeed")
        .get(0);
    assert_eq!(count, 0);
    transaction.commit().await.expect("transaction must commit");

    // A subject nobody linked sees nothing at all.
    let transaction = client.transaction().await.expect("transaction must start");
    bind_subject(&transaction, "subject_nobody", "").await;
    let count: i64 = transaction
        .query_one("SELECT count(*) FROM orgs", &[])
        .await
        .expect("stranger read must succeed")
        .get(0);
    assert_eq!(count, 0);
    transaction.commit().await.expect("transaction must commit");
}

async fn assert_invitation_lookup_needs_the_token_hash(client: &mut Client) {
    // Mint one invitation inside tenant A, the way the org route does.
    let transaction = client.transaction().await.expect("transaction must start");
    bind_tenant(&transaction, "org_a").await;
    transaction
        .execute(
            "INSERT INTO organization_invitations                (id, org_id, org_role, token_hash, created_by, expires_at, created_at)              VALUES ('inv_rls', 'org_a', 'member', 'hash_rls', 'usr_a', 9999999999999, 1)",
            &[],
        )
        .await
        .expect("same-tenant invitation insert must succeed");
    transaction.commit().await.expect("transaction must commit");

    // With the hash bound and NO tenant, exactly that row is visible.
    let transaction = client.transaction().await.expect("transaction must start");
    transaction
        .execute(
            "SELECT set_config('app.invitation_token_hash', 'hash_rls', true)",
            &[],
        )
        .await
        .expect("hash bind must succeed");
    let rows = transaction
        .query("SELECT id, org_id FROM organization_invitations", &[])
        .await
        .expect("token-scoped read must succeed");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].get::<_, String>(1), "org_a");
    // And it is read-only: redeeming needs the tenant scope.
    let redeemed = transaction
        .execute(
            "UPDATE organization_invitations SET redeemed_at = 5 WHERE id = 'inv_rls'",
            &[],
        )
        .await
        .expect("token-scoped update must be invisible");
    assert_eq!(redeemed, 0);
    transaction.commit().await.expect("transaction must commit");

    // A wrong hash sees nothing.
    let transaction = client.transaction().await.expect("transaction must start");
    transaction
        .execute(
            "SELECT set_config('app.invitation_token_hash', 'hash_other', true)",
            &[],
        )
        .await
        .expect("hash bind must succeed");
    let count: i64 = transaction
        .query_one("SELECT count(*) FROM organization_invitations", &[])
        .await
        .expect("wrong-hash read must succeed")
        .get(0);
    assert_eq!(count, 0);
    transaction.commit().await.expect("transaction must commit");
}

/// The exact statement order `PgStore::bootstrap_account` uses, replayed by
/// the application role under the NEW org's tenant scope: each WITH CHECK
/// must pass because of the row inserted just before it.
async fn assert_bootstrap_writes_pass_every_check_in_order(client: &mut Client) {
    let transaction = client.transaction().await.expect("transaction must start");
    bind_tenant(&transaction, "org_new").await;
    transaction
        .execute(
            "INSERT INTO orgs (id, display_name, logto_organization_id, created_at, updated_at)              VALUES ('org_new', 'New', 'logto_org_new', 1, 1)",
            &[],
        )
        .await
        .expect("the org row passes because its id is the tenant");
    transaction
        .execute(
            "INSERT INTO users (id, display_name, created_at, updated_at)              VALUES ('usr_new', 'Newcomer', 1, 1)",
            &[],
        )
        .await
        .expect("the user row passes because a tenant is bound");
    transaction
        .execute(
            "INSERT INTO org_memberships (org_id, user_id, role, created_at, updated_at)              VALUES ('org_new', 'usr_new', 'owner', 1, 1)",
            &[],
        )
        .await
        .expect("the membership passes because its org is the tenant");
    transaction
        .execute(
            "INSERT INTO external_identities (id, user_id, provider, subject, tenant, linked_at)              VALUES ('ext_new', 'usr_new', 'logto', 'subject_new', 'logto_org_new', 1)",
            &[],
        )
        .await
        .expect("the identity passes because the membership now exists");
    transaction
        .commit()
        .await
        .expect("bootstrap transaction must commit");

    // And the new person is discoverable by subject afterwards.
    let transaction = client.transaction().await.expect("transaction must start");
    bind_subject(&transaction, "subject_new", "").await;
    let orgs: Vec<String> = transaction
        .query("SELECT id FROM orgs", &[])
        .await
        .expect("subject read must succeed")
        .iter()
        .map(|row| row.get(0))
        .collect();
    assert_eq!(orgs, vec!["org_new".to_string()]);
    transaction.commit().await.expect("transaction must commit");
}

async fn assert_operation_and_credential_rows_are_owner_only(client: &mut Client) {
    let transaction = client.transaction().await.expect("transaction must start");
    for (name, value) in [
        ("app.provisioning_operation", "op_rls"),
        ("app.account_provider", "logto"),
        ("app.account_subject", "subject_new"),
    ] {
        transaction
            .execute("SELECT set_config($1, $2, true)", &[&name, &value])
            .await
            .expect("operation bind must succeed");
    }
    transaction
        .execute(
            "INSERT INTO identity_provisioning_operations                (id, kind, state, identity_provider, identity_subject, created_at, updated_at)              VALUES ('op_rls', 'bootstrap', 'pending', 'logto', 'subject_new', 1, 1)",
            &[],
        )
        .await
        .expect("an operation may be written under its own id");
    let other = transaction
        .execute(
            "INSERT INTO identity_provisioning_operations                (id, kind, state, identity_provider, identity_subject, created_at, updated_at)              VALUES ('op_other', 'bootstrap', 'pending', 'logto', 'subject_new', 1, 1)",
            &[],
        )
        .await;
    assert!(other.is_err(), "another operation id must be refused");
    transaction
        .rollback()
        .await
        .expect("failed write transaction must roll back");

    // The right id under the wrong subject is refused too: the policy is
    // keyed on both, so a guessed handle cannot be claimed.
    let transaction = client.transaction().await.expect("transaction must start");
    for (name, value) in [
        ("app.provisioning_operation", "op_rls"),
        ("app.account_provider", "logto"),
        ("app.account_subject", "subject_stranger"),
    ] {
        transaction
            .execute("SELECT set_config($1, $2, true)", &[&name, &value])
            .await
            .expect("operation bind must succeed");
    }
    let stranger = transaction
        .execute(
            "INSERT INTO identity_provisioning_operations \
               (id, kind, state, identity_provider, identity_subject, created_at, updated_at) \
             VALUES ('op_rls', 'bootstrap', 'pending', 'logto', 'subject_new', 1, 1)",
            &[],
        )
        .await;
    assert!(
        stranger.is_err(),
        "another subject must not write under this operation id"
    );
    transaction
        .rollback()
        .await
        .expect("failed write transaction must roll back");

    let transaction = client.transaction().await.expect("transaction must start");
    let count: i64 = transaction
        .query_one("SELECT count(*) FROM deployment_bootstrap_credentials", &[])
        .await
        .expect("unscoped credential read must fail closed")
        .get(0);
    assert_eq!(count, 0);
    transaction.commit().await.expect("transaction must commit");
}

async fn assert_force_rls(client: &Client) {
    let rows = client
        .query(
            "SELECT relname, relrowsecurity, relforcerowsecurity \
             FROM pg_class WHERE relname = ANY($1) ORDER BY relname",
            &[&vec![
                "collab_notification_cursors",
                "collab_notifications",
                "deployment_bootstrap_credentials",
                "identity_provisioning_operations",
                "issues",
                "issue_events",
                "org_memberships",
                "organization_invitations",
                "org_file_sharing_policies",
                "host_file_requests",
                "session_file_grants",
                "session_file_hosts",
                "workspaces",
                "workspace_access_requests",
                "workspace_memberships",
            ]],
        )
        .await
        .expect("RLS metadata must be readable");
    assert_eq!(rows.len(), 15);
    for row in rows {
        assert!(
            row.get::<_, bool>(1),
            "{} must enable RLS",
            row.get::<_, String>(0)
        );
        assert!(
            row.get::<_, bool>(2),
            "{} must force RLS",
            row.get::<_, String>(0)
        );
    }
}

async fn assert_tenant_read(client: &mut Client, tenant: &str, expected: &str) {
    let transaction = client.transaction().await.expect("transaction must start");
    bind_tenant(&transaction, tenant).await;
    let rows = transaction
        .query("SELECT id FROM orgs ORDER BY id", &[])
        .await
        .expect("tenant org query must succeed");
    assert_eq!(
        rows.iter()
            .map(|row| row.get::<_, String>(0))
            .collect::<Vec<_>>(),
        vec![expected]
    );
    transaction.commit().await.expect("transaction must commit");
}

async fn assert_unscoped_connection_is_empty(client: &mut Client) {
    let transaction = client.transaction().await.expect("transaction must start");
    let count: i64 = transaction
        .query_one("SELECT count(*) FROM orgs", &[])
        .await
        .expect("unscoped read must fail closed")
        .get(0);
    assert_eq!(count, 0);
    transaction.commit().await.expect("transaction must commit");
}

async fn assert_crud_and_cross_tenant_writes(client: &mut Client) {
    let transaction = client.transaction().await.expect("transaction must start");
    bind_tenant(&transaction, "org_a").await;
    transaction
        .execute(
            "INSERT INTO issues (id, org_id, workspace_id, issue_project_id, title, status, \
             priority, created_by_kind, created_by_id, created_at, updated_at, created_operation_id, last_operation_id) \
             VALUES ('issue_rls', 'org_a', 'workspace_a', 'project_a', 'safe', 'open', \
             'medium', 'human', 'usr_a', 10, 10, 'rls_operation', 'rls_operation')",
            &[],
        )
        .await
        .expect("same-tenant insert must succeed");
    assert_eq!(
        transaction
            .execute(
                "UPDATE issues SET title = 'updated' WHERE id = 'issue_rls'",
                &[]
            )
            .await
            .expect("same-tenant update must succeed"),
        1
    );
    assert_eq!(
        transaction
            .execute(
                "UPDATE issues SET title = 'leak' WHERE org_id = 'org_b'",
                &[]
            )
            .await
            .expect("cross-tenant update must be invisible"),
        0
    );
    assert_eq!(
        transaction
            .execute("DELETE FROM issues WHERE org_id = 'org_b'", &[])
            .await
            .expect("cross-tenant delete must be invisible"),
        0
    );
    assert_eq!(
        transaction
            .execute("DELETE FROM issues WHERE id = 'issue_rls'", &[])
            .await
            .expect("same-tenant delete must succeed"),
        1
    );
    transaction.commit().await.expect("transaction must commit");

    let transaction = client.transaction().await.expect("transaction must start");
    bind_tenant(&transaction, "org_a").await;
    let cross_tenant = transaction
        .execute(
            "INSERT INTO issues (id, org_id, workspace_id, issue_project_id, title, status, \
             priority, created_by_kind, created_by_id, created_at, updated_at, created_operation_id, last_operation_id) \
             VALUES ('issue_cross', 'org_b', 'workspace_b', 'project_b', 'blocked', 'open', \
             'medium', 'human', 'usr_b', 10, 10, 'rls_cross_operation', 'rls_cross_operation')",
            &[],
        )
        .await;
    assert!(
        cross_tenant.is_err(),
        "cross-tenant insert must be rejected"
    );
    transaction
        .rollback()
        .await
        .expect("failed write transaction must roll back");

    let transaction = client.transaction().await.expect("transaction must start");
    bind_tenant(&transaction, "org_a").await;
    let mismatched_workspace = transaction
        .execute(
            "INSERT INTO issues (id, org_id, workspace_id, issue_project_id, title, status, \
             priority, created_by_kind, created_by_id, created_at, updated_at, created_operation_id, last_operation_id) \
             VALUES ('issue_fk', 'org_a', 'workspace_b', 'project_a', 'blocked', 'open', \
             'medium', 'human', 'usr_a', 10, 10, 'rls_operation', 'rls_operation')",
            &[],
        )
        .await;
    assert!(
        mismatched_workspace.is_err(),
        "composite tenant FK must reject a foreign workspace"
    );
    transaction
        .rollback()
        .await
        .expect("failed FK transaction must roll back");
}

async fn assert_pool_reuse_clears_tenant(client: &mut Client) {
    let transaction = client.transaction().await.expect("transaction must start");
    bind_tenant(&transaction, "org_a").await;
    let visible: i64 = transaction
        .query_one("SELECT count(*) FROM orgs", &[])
        .await
        .expect("scoped count must succeed")
        .get(0);
    assert_eq!(visible, 1);
    transaction.commit().await.expect("transaction must commit");

    let recycled = client
        .transaction()
        .await
        .expect("recycled transaction must start");
    let visible: i64 = recycled
        .query_one("SELECT count(*) FROM orgs", &[])
        .await
        .expect("recycled connection must be unscoped")
        .get(0);
    assert_eq!(
        visible, 0,
        "SET LOCAL tenant must not leak across pool reuse"
    );
    recycled
        .commit()
        .await
        .expect("recycled transaction must commit");
}

async fn bind_tenant(transaction: &tokio_postgres::Transaction<'_>, tenant: &str) {
    transaction
        .execute("SELECT set_config('app.tenant_id', $1, true)", &[&tenant])
        .await
        .expect("tenant bind must succeed");
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn stale_patches_merge_by_field_in_postgres() {
    use cognia_collab_server::model::{ActorKind, CollabActor, IssuePriority, IssueStatus};
    use cognia_collab_server::store::{IssuePatch, MutationGuard, NewIssue, StoreError};
    use cognia_collab_server::Store;

    let database = TestDatabase::create().await;
    let store = PgStore::connect_admin(&database.url, 2).await.unwrap();
    let scope = bootstrap("field_merge");
    store.bootstrap_operator(&scope).await.unwrap();
    let id = format!("iss_{}", uuid::Uuid::new_v4().simple());
    store
        .create_issue(NewIssue {
            id: id.clone(),
            org_id: scope.org_id.clone(),
            workspace_id: scope.workspace_id.clone(),
            issue_project_id: "cont-1".into(),
            title: "Ship it".into(),
            body: None,
            status: IssueStatus::Todo,
            priority: IssuePriority::Medium,
            board_order: 1.0,
            assignee: None,
            created_by: CollabActor::new(ActorKind::Human, scope.user_id.clone(), None).unwrap(),
            now: 1,
            operation_id: format!("create-{id}"),
        })
        .await
        .unwrap();
    let guard = |op: &str, base: i64| MutationGuard {
        operation_id: op.into(),
        base_revision: base,
        author: Some(scope.user_id.clone()),
    };

    store
        .patch_issue(
            &scope.org_id,
            &id,
            IssuePatch {
                status: Some(IssueStatus::InProgress),
                ..Default::default()
            },
            guard("first", 1),
            2,
        )
        .await
        .unwrap();
    // Same stale base, a different field: merges through the jsonb stamps.
    let merged = store
        .patch_issue(
            &scope.org_id,
            &id,
            IssuePatch {
                priority: Some(IssuePriority::High),
                ..Default::default()
            },
            guard("second", 1),
            3,
        )
        .await
        .unwrap();
    assert_eq!(merged.status, IssueStatus::InProgress);
    assert_eq!(merged.priority, IssuePriority::High);
    assert_eq!(merged.revision, 3);
    // Same stale base, the same field: a named clash with its author.
    match store
        .patch_issue(
            &scope.org_id,
            &id,
            IssuePatch {
                status: Some(IssueStatus::Done),
                ..Default::default()
            },
            guard("third", 1),
            4,
        )
        .await
    {
        Err(StoreError::FieldConflict { fields, .. }) => {
            assert_eq!(fields["status"]["changedAt"], 2);
            assert_eq!(fields["status"]["changedBy"], scope.user_id.as_str());
        }
        other => panic!("expected a field conflict, got {other:?}"),
    }
    drop(store);
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn notifications_are_per_recipient_ordered_and_deduplicated_in_postgres() {
    use cognia_collab_server::notifications::{
        NewNotification, NotificationKind, NotificationStore, NotificationSubject, ReadCursor,
        ReadSelector, READ_RETENTION_MS,
    };

    let database = TestDatabase::create().await;
    let store = PgStore::connect_admin(&database.url, 2).await.unwrap();
    let a = bootstrap("notify_a");
    let b = bootstrap("notify_b");
    store.bootstrap_operator(&a).await.unwrap();
    store.bootstrap_operator(&b).await.unwrap();
    let new = |org: &str, recipient: &str, key: &str, at: i64| NewNotification {
        id: format!("ntf_{}", uuid::Uuid::new_v4().simple()),
        org_id: org.into(),
        recipient_user_id: recipient.into(),
        workspace_id: Some(a.workspace_id.clone()),
        kind: NotificationKind::IssueAssigned,
        subject: NotificationSubject {
            entity: "issue".into(),
            id: "iss_1".into(),
        },
        actor_user_id: Some(a.user_id.clone()),
        dedupe_key: key.into(),
        created_at: at,
    };

    let (first, created) = store
        .record(new(&a.org_id, &a.user_id, "k1", 1))
        .await
        .unwrap();
    assert!(created);
    let (second, _) = store
        .record(new(&a.org_id, &a.user_id, "k2", 2))
        .await
        .unwrap();
    let (other, _) = store
        .record(new(&a.org_id, &b.user_id, "k1", 3))
        .await
        .unwrap();
    assert_eq!((first.seq, second.seq, other.seq), (1, 2, 1));
    let (replayed, created) = store
        .record(new(&a.org_id, &a.user_id, "k1", 4))
        .await
        .unwrap();
    assert!(!created);
    assert_eq!(replayed.id, first.id);

    // Concurrent writers for one recipient still get distinct, gapless seqs.
    let writes = (0..8).map(|i| {
        let store = &store;
        let input = new(&a.org_id, &a.user_id, &format!("burst{i}"), 5);
        async move { store.record(input).await.unwrap().0.seq }
    });
    let mut seqs = futures_util::future::join_all(writes).await;
    seqs.sort_unstable();
    assert_eq!(seqs, (3..=10).collect::<Vec<_>>());

    let listed = store.list(&a.org_id, &a.user_id, 1, 100).await.unwrap();
    assert_eq!(listed.first().map(|row| row.seq), Some(2));
    assert_eq!(listed.len(), 9);
    // Another tenant's scope sees none of it.
    assert!(store
        .list(&b.org_id, &a.user_id, 0, 100)
        .await
        .unwrap()
        .is_empty());

    // Marking is per recipient and idempotent; reads page by (read_at, seq).
    let marked = store
        .mark_read(
            &a.org_id,
            &b.user_id,
            &ReadSelector::Ids(vec![first.id.clone()]),
            50,
        )
        .await
        .unwrap();
    assert_eq!(marked, 0, "someone else's id marks nothing");
    let marked = store
        .mark_read(&a.org_id, &a.user_id, &ReadSelector::UpToSeq(3), 50)
        .await
        .unwrap();
    assert_eq!(marked, 3);
    let reads = store
        .list_reads(&a.org_id, &a.user_id, ReadCursor::default(), 2)
        .await
        .unwrap();
    assert_eq!(reads.iter().map(|r| r.seq).collect::<Vec<_>>(), vec![1, 2]);
    let rest = store
        .list_reads(&a.org_id, &a.user_id, ReadCursor { at: 50, seq: 2 }, 10)
        .await
        .unwrap();
    assert_eq!(rest.iter().map(|r| r.seq).collect::<Vec<_>>(), vec![3]);

    // A write past the read retention prunes this recipient's old read rows
    // and leaves their unread ones and everyone else's alone.
    store
        .record(new(&a.org_id, &a.user_id, "late", READ_RETENTION_MS + 10))
        .await
        .unwrap();
    let remaining = store.list(&a.org_id, &a.user_id, 0, 100).await.unwrap();
    assert!(remaining.iter().all(|row| row.seq > 3));
    assert_eq!(store.latest_seq(&a.org_id, &a.user_id).await.unwrap(), 11);
    assert_eq!(
        store
            .list(&a.org_id, &b.user_id, 0, 100)
            .await
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn a_targeted_invite_is_accepted_by_its_target_alone_in_postgres() {
    use cognia_collab_server::chat::{SessionRole, SessionStatus};
    use cognia_collab_server::chat_store::{ChatStore, NewChatSessionInvite, NewSharedSession};
    use cognia_collab_server::store::StoreError;

    let database = TestDatabase::create().await;
    let store = PgStore::connect_admin(&database.url, 2).await.unwrap();
    let scope = bootstrap("invite_owner");
    store.bootstrap_operator(&scope).await.unwrap();
    let mut people = Vec::new();
    for suffix in ["invite_target", "invite_other"] {
        let mut person = bootstrap(suffix);
        person.org_id = scope.org_id.clone();
        person.logto_organization_id = scope.logto_organization_id.clone();
        person.workspace_id = scope.workspace_id.clone();
        store.bootstrap_operator(&person).await.unwrap();
        people.push(person.user_id);
    }
    let (target, other) = (&people[0], &people[1]);
    let session_id = format!("session_{}", uuid::Uuid::new_v4().simple());
    store
        .create_session(NewSharedSession {
            isolation_scope: cognia_collab_server::chat::SessionIsolationScope::WorkspaceShared,
            id: session_id.clone(),
            org_id: scope.org_id.clone(),
            workspace_id: scope.workspace_id.clone(),
            title: "Invites".into(),
            status: SessionStatus::Active,
            created_by_user_id: scope.user_id.clone(),
            now: 1,
            operation_id: session_id.clone(),
        })
        .await
        .unwrap();
    let invite =
        |id: &str, token_hash: &str, target_user_id: Option<String>| NewChatSessionInvite {
            id: id.into(),
            org_id: scope.org_id.clone(),
            workspace_id: scope.workspace_id.clone(),
            session_id: session_id.clone(),
            token_hash: token_hash.into(),
            // `chat_invite_target`: an invite that names nobody is a guest invite.
            guest: target_user_id.is_none(),
            target_user_id,
            role: SessionRole::Member,
            approver: false,
            created_by_user_id: scope.user_id.clone(),
            expires_at: 1_000,
            now: 2,
        };
    store
        .create_invite(invite("inv_named", "hash_named", Some(target.clone())))
        .await
        .unwrap();
    store
        .create_invite(invite("inv_open", "hash_open", None))
        .await
        .unwrap();

    let unavailable =
        |result: Result<_, StoreError>| matches!(result, Err(StoreError::InvitationUnavailable));
    // Someone else cannot use a named invite's id, and nobody can use the id
    // of an invite that names no one: that one needs its token.
    assert!(unavailable(
        store
            .accept_targeted_invite(&scope.org_id, "inv_named", other, 3)
            .await
    ));
    assert!(unavailable(
        store
            .accept_targeted_invite(&scope.org_id, "inv_open", other, 3)
            .await
    ));
    let (accepted, membership) = store
        .accept_targeted_invite(&scope.org_id, "inv_named", target, 3)
        .await
        .unwrap();
    assert_eq!(accepted.status, "accepted");
    assert_eq!(membership.user_id, *target);
    assert!(unavailable(
        store
            .accept_targeted_invite(&scope.org_id, "inv_named", target, 4)
            .await
    ));
    // The token path still works on the same refactored statement.
    let (by_token, _) = store
        .accept_invite(&scope.org_id, "hash_open", other, 4)
        .await
        .unwrap();
    assert_eq!(by_token.id, "inv_open");
}

/// Run on an isolated cluster with org_runquota limited to one concurrent run.
#[tokio::test]
#[ignore = "requires COLLAB_RLS_ADMIN_DATABASE_URL and the org_runquota execution policy"]
async fn execution_capacity_and_run_grants_survive_host_reconnect() {
    use serde_json::{json, from_value};
    let database = TestDatabase::create().await;
    let store = PgStore::connect_admin(&database.url, 4).await.unwrap();
    let scope = bootstrap("runquota");
    let org = &scope.org_id;
    let owner = &scope.user_id;
    store.bootstrap_operator(&scope).await.unwrap();
    let mut peer = bootstrap("recipient");
    peer.org_id = org.clone();
    peer.logto_organization_id = scope.logto_organization_id.clone();
    peer.workspace_id = scope.workspace_id.clone();
    store.bootstrap_operator(&peer).await.unwrap();
    store.set_org_member(org, &peer.user_id, cognia_tenant_auth::OrgRole::Member, standing_context(owner)).await.unwrap();
    use sha2::Digest;
    let partition = format!("pb_{}", &hex::encode(sha2::Sha256::digest(format!("{org}\0{owner}")))[..24]);
    let one = uuid::Uuid::new_v4().to_string();
    let two = uuid::Uuid::new_v4().to_string();
    let request = |op: &str| from_value(json!({
        "ownerId":owner, "partitionId":partition, "workspaceId":scope.workspace_id,
        "operationId":op,"requestDigest":"digest",
        "charge":{"cpuMillis":10,"memoryMib":10,"storageMib":10,"pids":1,"inodes":1}
    })).unwrap();
    let (first, second) = tokio::join!(
        store.execution(org, "a", request(&one), false),
        store.execution(org, "b", request(&two), false),
    );
    assert_ne!(first.is_ok(), second.is_ok(), "{first:?} {second:?}");
    let (host, run, other, next) = if first.is_ok() {
        ("a", &one, "b", &two)
    } else { ("b", &two, "a", &one) };
    let issue = || from_value(json!({
        "operation":"issue", "runId":run, "recipientId":peer.user_id,
        "purpose":"review", "ttlSeconds":120, "actions":["private.content.read"]
    })).unwrap();
    assert!(store.run_grant(org, &peer.user_id, None, issue()).await.is_err());
    let grant = store.run_grant(org, owner, None, issue()).await.unwrap();
    let check = |device: &str| from_value(json!({
        "operation":"check","ownerId":owner,"recipientId":peer.user_id, "runId":run,
        "deviceId":device,"action":"private.content.read"
    })).unwrap();
    assert!(store.run_grant(org, &peer.user_id, Some(host), check("member-device")).await.is_err());
    store.run_grant(org, &peer.user_id, None, from_value(json!({
        "operation":"confirm","grantId":grant["grantId"],"deviceId":"member-device"
    })).unwrap()).await.unwrap();
    assert!(store.run_grant(org, &peer.user_id, Some(host), check("member-device")).await.is_ok());
    assert!(store.run_grant(org, &peer.user_id, Some(host), check("wrong-device")).await.is_err());
    store.run_grant(org, owner, None, from_value(json!({
        "operation":"revoke","grantId":grant["grantId"]
    })).unwrap()).await.unwrap();
    assert!(store.run_grant(org, &peer.user_id, Some(host), check("member-device")).await.is_err());
    let grant = store.run_grant(org, owner, None, issue()).await.unwrap();
    store.run_grant(org, &peer.user_id, None, from_value(json!({
        "operation":"confirm","grantId":grant["grantId"],"deviceId":"member-device"
    })).unwrap()).await.unwrap();
    assert!(store.run_grant(org, &peer.user_id, Some(host), check("member-device")).await.is_ok());
    for paused in [true, false] {
        store.set_org_member_paused(org, &peer.user_id, paused, standing_context(owner)).await.unwrap();
        assert!(store.run_grant(org, &peer.user_id, Some(host), check("member-device")).await.is_err());
    }
    drop(store);
    let store = std::sync::Arc::new(PgStore::connect_admin(&database.url, 2).await.unwrap());
    assert!(store.execution(org, other, request(run), true).await.is_err());
    assert!(store.execution(org, other, request(next), false).await.is_err());
    for _ in 0..2 {
        store.execution(org, host, request(run), true).await.unwrap();
    }
    assert!(store.execution(org, host, request(run), false).await.is_err(), "permit replay");
    store.execution(org, other, request(next), false).await.unwrap();
    store.execution(org, other, request(next), true).await.unwrap();
    let peer_key = format!("pb_{}", &hex::encode(sha2::Sha256::digest(format!("{org}\0{}",peer.user_id)))[..24]);
    // Exercise the production HTTP parser, scoped Host credential and SQL
    // together, including a real loopback listener after the store restart.
    use cognia_collab_server::{router, AppState, service_credentials::MultiTenantHostCredential};
    use cognia_tenant_auth::{grant::GrantSigner, oidc::TestAuthenticator};
    let purge_credential = |key: &str, home: &str| MultiTenantHostCredential {
        credential_sha256: hex::encode(sha2::Sha256::digest(key.as_bytes())),
        host_id: home.into(),
        org_id: org.clone(),
        expires_at_ms: i64::MAX,
        revoked: false,
        allowed_verbs: vec!["partition.purge".into()],
    };
    let state = AppState::new(
        store.clone(),
        GrantSigner::new(&[9; 32]).unwrap(),
        std::sync::Arc::new(TestAuthenticator),
    )
    .with_internal_service_credential(Some(hex::encode(sha2::Sha256::digest(b"legacy"))))
    .with_multi_tenant_host_credentials(Some(vec![
        purge_credential("test-purge", host),
        purge_credential("other-home", other),
        MultiTenantHostCredential {
            credential_sha256: hex::encode(sha2::Sha256::digest(b"test-placement")),
            host_id: host.into(),
            org_id: org.clone(),
            expires_at_ms: i64::MAX,
            revoked: false,
            allowed_verbs: vec![
                "execution.commit".into(),
                "execution.release".into(),
                "partition.bind".into(),
            ],
        },
    ]));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router(state)).await.unwrap() });
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder().no_proxy().timeout(std::time::Duration::from_secs(5)).build().unwrap();
    let post = |route: &str, claimed_host: &str, body: &serde_json::Value| {
        client.post(format!("http://{address}/internal/v1/orgs/{org}/execution/{route}"))
            .bearer_auth("test-placement").header("x-cognia-host-id", claimed_host).json(body).send()
    };
    let personal = |epoch: u64| json!({
        "ownerId":peer.user_id, "partitionId":peer_key, "version":[epoch,epoch],
        "operationId":uuid::Uuid::new_v4().to_string(),"requestDigest":"digest",
        "charge":{"cpuMillis":10,"memoryMib":10,"storageMib":10,"pids":1,"inodes":1}
    });
    let first = personal(1);
    let generation = |n| json!({"ownerId":peer.user_id,"version":[n,n]});
    let purge = |key: &str, home: &str, organization: &str, body: &serde_json::Value| {
        client
            .post(format!(
                "http://{address}/internal/v1/orgs/{organization}/execution/partition/purge"
            ))
            .bearer_auth(key)
            .header("x-cognia-host-id", home)
            .json(body)
            .send()
    };
    let begin = |user: &str| json!({"ownerId":user, "version":[1,1], "phase":"begin"});
    let check = |user: &str| json!({"ownerId":user, "version":[1,1], "phase":"check"});
    let retire = |body: &serde_json::Value| purge("test-purge", host, org, body);
    let status = post("partition", host, &generation(1)).await.unwrap();
    assert_eq!(status.json::<serde_json::Value>().await.unwrap()["current"], true);
    assert_eq!(post("commit", other, &first).await.unwrap().status().as_u16(), 403);
    let receipt = post("commit", host, &first).await.unwrap().error_for_status().unwrap()
        .json::<serde_json::Value>().await.unwrap();
    assert!(receipt["permitId"].is_string());
    assert_eq!(retire(&check(&peer.user_id)).await.unwrap().status(), 409);
    assert_eq!(retire(&begin(&peer.user_id)).await.unwrap().status(), 409);
    let list = store.run_grant(org, &peer.user_id, None, from_value(json!({"operation":"list"})).unwrap()).await.unwrap();
    assert_eq!(list["runs"], json!([]), "a brain run cannot be offered to another device");
    for paused in [true, false] {
        store.set_org_member_paused(org, &peer.user_id, paused, standing_context(owner)).await.unwrap();
    }
    // A delayed stream event may arrive after reactivation. Current
    // membership alone cannot renew a lease from the previous generation.
    for version in [generation(1), json!({"ownerId":peer.user_id,"version":null})] {
        let status = post("partition", host, &version).await.unwrap();
        assert_eq!(status.json::<serde_json::Value>().await.unwrap()["current"], false);
    }
    assert_eq!(post("release", host, &first).await.unwrap().status().as_u16(), 200);
    assert_eq!(retire(&begin(&peer.user_id)).await.unwrap().status(), 403);
    assert_eq!(retire(&check(&peer.user_id)).await.unwrap().status(), 403);
    let resume = |epoch| json!({"ownerId":peer.user_id, "version":[epoch,epoch], "phase":"resume"});
    let retired = resume(1);
    assert_eq!(purge("other-home", other, org, &retired).await.unwrap().status(), 403);
    assert_eq!(retire(&resume(2)).await.unwrap().status(), 403);
    let confirmed = retire(&retired).await.unwrap().error_for_status().unwrap();
    assert_eq!(confirmed.json::<serde_json::Value>().await.unwrap(), json!({"state":"quarantined"}));
    let retained = json!({"ownerId":peer.user_id, "version":[1,1], "phase":"complete"});
    assert_eq!(retire(&retained).await.unwrap().status(), 403);
    assert_eq!(post("commit", host, &personal(1)).await.unwrap().status().as_u16(), 403);
    let status = post("partition", host, &generation(2)).await.unwrap();
    assert_eq!(status.json::<serde_json::Value>().await.unwrap()["current"], true);
    let delayed = personal(2);
    for _ in 0..2 {
        assert_eq!(post("release", host, &delayed).await.unwrap().status().as_u16(), 200);
    }
    assert_eq!(post("commit", host, &delayed).await.unwrap().status().as_u16(), 409);
    let replacement = personal(2);
    assert_eq!(post("commit", host, &replacement).await.unwrap().status().as_u16(), 200);
    assert_eq!(post("release", host, &replacement).await.unwrap().status().as_u16(), 200);
    let start = begin(owner);
    let preflight = check(owner);
    let finish = json!({"ownerId":owner, "version":[1,1], "phase":"complete"});
    for (key, home, organization) in [
        ("test-placement", host, org.as_str()),
        ("legacy", host, org),
        ("test-purge", other, org),
        ("other-home", other, org),
        ("test-purge", host, "org_outside"),
    ] {
        assert_eq!(
            purge(key, home, organization, &start)
                .await
                .unwrap()
                .status(),
            403
        );
        assert_eq!(purge(key, home, organization, &preflight).await.unwrap().status(), 403);
    }
    for version in [[0, 1], [1, 2], [2, 1]] {
        let wrong = json!({"ownerId":owner, "phase":"begin", "version":version});
        assert_eq!(retire(&wrong).await.unwrap().status(), 403);
    }
    assert_eq!(retire(&finish).await.unwrap().status(), 403);
    let (audit, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let connection = tokio::spawn(async move { connection.await.unwrap() });
    audit
        .execute(
            "INSERT INTO member_desktop_allocations (allocation_id, org_id, owner_id, host_id,
             provider_account_ref, template_digest, state, quote_max_cents, hard_deadline_at)
         VALUES ('desktop', $1, $2, $3, 'vendor', 'sha256:x', 'active', 1, now())",
            &[org, owner, &host],
        )
        .await
        .unwrap();
    assert_eq!(retire(&preflight).await.unwrap().status(), 409);
    assert_eq!(retire(&start).await.unwrap().status(), 409);
    audit.execute(
        "UPDATE member_desktop_allocations SET state='settled', provider_destroy_receipt='receipt'
         WHERE allocation_id='desktop'",
        &[],
    ).await.unwrap();
    let old = json!({"ownerId":owner, "version":[1,1]});
    let new = json!({"ownerId":owner, "version":[2,2]});
    let active = retire(&preflight).await.unwrap().error_for_status().unwrap();
    assert_eq!(active.json::<serde_json::Value>().await.unwrap(), json!({"state":"active"}));
    for _ in 0..2 {
        let result = retire(&start).await.unwrap().error_for_status().unwrap();
        assert_eq!(
            result.json::<serde_json::Value>().await.unwrap(),
            json!({"state":"purging"})
        );
        assert_eq!(post("partition", host, &new).await.unwrap().status(), 403);
        assert_eq!(retire(&preflight).await.unwrap().status(), 403);
    }
    for version in [&old, &json!({"ownerId":owner, "version":null})] {
        let result = post("partition", host, version)
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        assert_eq!(
            result.json::<serde_json::Value>().await.unwrap(),
            json!({"current":false})
        );
    }
    for request in [&finish, &finish, &start] {
        let result = retire(request).await.unwrap().error_for_status().unwrap();
        assert_eq!(
            result.json::<serde_json::Value>().await.unwrap(),
            json!({"state":"purged"})
        );
    }
    for (query, current) in [(&old, false), (&new, true), (&old, false)] {
        let status = post("partition", host, query)
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        assert_eq!(
            status.json::<serde_json::Value>().await.unwrap()["current"],
            current
        );
    }
    assert_eq!(retire(&finish).await.unwrap().status(), 200);
    let rows = audit.query(
        "SELECT membership_epoch, data_generation, state, deletion_confirmed_at IS NOT NULL, revision
         FROM member_partitions WHERE org_id=$1 AND subject_id=$2 ORDER BY membership_epoch",
        &[org, owner],
    ).await.unwrap();
    let versions: Vec<(i64, i64, String, bool, i64)> = rows
        .iter()
        .map(|row| (row.get(0), row.get(1), row.get(2), row.get(3), row.get(4)))
        .collect();
    assert_eq!(
        versions,
        [
            (1, 1, "purged".into(), true, 3),
            (2, 2, "active".into(), false, 1)
        ]
    );
    let mut interrupted = generation(2);
    interrupted["phase"] = "begin".into();
    assert_eq!(retire(&interrupted).await.unwrap().status(), 200);
    store
        .set_org_member_paused(org, &peer.user_id, true, standing_context(owner))
        .await
        .unwrap();
    assert_eq!(retire(&interrupted).await.unwrap().status(), 200);
    let admitted = retire(&resume(2)).await.unwrap().error_for_status().unwrap();
    assert_eq!(admitted.json::<serde_json::Value>().await.unwrap(), json!({"state":"purging"}));
    interrupted["phase"] = "complete".into();
    assert_eq!(retire(&interrupted).await.unwrap().status(), 200);
    let completed = retire(&resume(2)).await.unwrap().error_for_status().unwrap();
    assert_eq!(completed.json::<serde_json::Value>().await.unwrap(), json!({"state":"purged"}));
    let preserved = retire(&retired).await.unwrap().error_for_status().unwrap();
    assert_eq!(preserved.json::<serde_json::Value>().await.unwrap(), json!({"state":"quarantined"}));
    assert_eq!(retire(&begin(&peer.user_id)).await.unwrap().status(), 403);
    drop(audit);
    connection.await.unwrap();
    server.abort();
    let _ = server.await;
    drop(client);
    drop(store);
    database.cleanup().await;
}

/// Migration 0040 (ADR-0276): the database itself refuses to settle a member
/// desktop with the other kind's evidence, or with none.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn a_member_desktop_settles_only_with_its_own_kind_of_evidence() {
    let database = TestDatabase::create().await;
    let scope = bootstrap("desktop");
    // Twice: every boot replays the migration over the constraints it made.
    for _ in 0..2 {
        let store = PgStore::connect_admin(&database.url, 2).await.unwrap();
        store.bootstrap_operator(&scope).await.unwrap();
    }
    let (client, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let task = tokio::spawn(async move { connection.await.unwrap() });
    client
        .execute(
            "INSERT INTO member_partitions (org_id, subject_id, partition_id, membership_epoch, \
             data_generation, home_host_id, state) VALUES ($1, $2, 'p', 1, 1, 'h1', 'active')",
            &[&scope.org_id, &scope.user_id],
        )
        .await
        .unwrap();
    let insert = async |kind: &str, account: &str, cents: i64, receipt: Option<&str>, usage: Option<&str>| {
        client
            .execute(
                "INSERT INTO member_desktop_allocations (allocation_id, org_id, owner_id, host_id, \
                 provider_account_ref, template_digest, state, quote_max_cents, hard_deadline_at, \
                 settlement_kind, provider_destroy_receipt, usage_receipt) \
                 VALUES (gen_random_uuid()::text, $1, $2, 'h1', $3, 'sha256:x', 'settled', $4, now(), \
                 $5, $6, $7::text::jsonb)",
                &[&scope.org_id, &scope.user_id, &account, &cents, &kind, &receipt, &usage],
            )
            .await
            .map_err(|error| error.as_db_error().unwrap().constraint().unwrap().to_string())
    };
    let (kind, evidence) = (
        "member_desktop_settlement_kind_check",
        "member_desktop_settled_evidence_check",
    );
    assert_eq!(insert("usage", "host:h1", 0, Some("r"), Some("{}")).await, Ok(1));
    assert_eq!(insert("vendor_bill", "e2b:t", 52, Some("r"), None).await, Ok(1));
    for (settlement, account, cents, receipt, usage, violated) in [
        ("usage", "e2b:t", 0, Some("r"), Some("{}"), kind),
        ("usage", "host:h2", 0, Some("r"), Some("{}"), kind),
        ("usage", "host:h1", 1, Some("r"), Some("{}"), kind),
        ("vendor_bill", "host:h1", 0, Some("r"), None, kind),
        ("vendor_bill", "e2b:t", 52, Some("r"), Some("{}"), kind),
        ("free", "host:h1", 0, Some("r"), None, kind),
        ("usage", "host:h1", 0, Some("r"), None, evidence),
        ("usage", "host:h1", 0, None, Some("{}"), evidence),
        ("vendor_bill", "e2b:t", 52, None, None, evidence),
    ] {
        assert_eq!(
            insert(settlement, account, cents, receipt, usage).await,
            Err(violated.to_string()),
            "{settlement} {account} {cents} {receipt:?} {usage:?}"
        );
    }
    drop(client);
    task.await.unwrap();
    database.cleanup().await;
}

/// Migration 0041 (ADR-0276): the ledger spends a consent once, keeps one
/// desktop per member and two per Host, and moves an allocation only from the
/// state its writer knows.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn the_member_desktop_ledger_holds_its_host_to_the_rules() {
    use cognia_collab_server::{router, service_credentials::MultiTenantHostCredential, AppState};
    use cognia_tenant_auth::{grant::GrantSigner, oidc::TestAuthenticator};
    use serde_json::{json, Value};
    use sha2::Digest as _;
    let database = TestDatabase::create().await;
    let store = std::sync::Arc::new(PgStore::connect_admin(&database.url, 4).await.unwrap());
    let scope = bootstrap("ledger");
    store.bootstrap_operator(&scope).await.unwrap();
    let mut members = vec![scope.user_id.clone()];
    for name in ["ledger_b", "ledger_c"] {
        let mut peer = bootstrap(name);
        peer.org_id = scope.org_id.clone();
        peer.logto_organization_id = scope.logto_organization_id.clone();
        peer.workspace_id = scope.workspace_id.clone();
        store.bootstrap_operator(&peer).await.unwrap();
        members.push(peer.user_id);
    }
    store
        .set_org_member(
            &scope.org_id,
            &members[1],
            cognia_tenant_auth::OrgRole::Member,
            standing_context(&scope.user_id),
        )
        .await
        .unwrap();
    let credential = |secret: &str, verb: &str| MultiTenantHostCredential {
        credential_sha256: hex::encode(sha2::Sha256::digest(secret.as_bytes())),
        host_id: "h1".into(),
        org_id: scope.org_id.clone(),
        expires_at_ms: i64::MAX,
        revoked: false,
        allowed_verbs: vec![verb.into()],
    };
    let state = AppState::new(
        store.clone(),
        GrantSigner::new(&[9; 32]).unwrap(),
        std::sync::Arc::new(TestAuthenticator),
    )
    .with_multi_tenant_host_credentials(Some(vec![
        credential("ledger", "member_desktops.write"),
        credential("other-verb", "partition.bind"),
    ]));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router(state)).await.unwrap() });
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let url = format!("http://{address}/internal/v1/orgs/{}/member-desktops", scope.org_id);
    let post = async |secret: &str, host: &str, body: &Value| {
        let response = client
            .post(&url)
            .bearer_auth(secret)
            .header("x-cognia-host-id", host)
            .json(body)
            .send()
            .await
            .unwrap();
        (response.status().as_u16(), response.json::<Value>().await.unwrap_or(Value::Null))
    };
    let ask = async |body: Value| post("ledger", "h1", &body).await;
    let refused = |answer: (u16, Value), code: &str| {
        assert_eq!(answer.0, 409, "{answer:?}");
        assert!(answer.1.to_string().contains(code), "{answer:?}");
    };

    let list = json!({ "operation": "list" });
    assert_eq!(post("ledger", "h1", &list).await, (200, json!({ "allocations": [] })));
    for (secret, host) in [("other-verb", "h1"), ("ledger", "h2"), ("unknown", "h1")] {
        assert_ne!(post(secret, host, &list).await.0, 200, "{secret} {host}");
    }

    let now = || {
        let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
        since.unwrap().as_millis() as i64
    };
    let quote = |id: &str, owner: &str, lasts_ms: i64| {
        json!({
            "quoteId": id, "orgId": scope.org_id, "ownerId": owner, "hostId": "h1",
            "providerAccountRef": "host:h1", "templateDigest": "sha256:x",
            "settlement": "usage", "expiresAtMs": now() + lasts_ms,
        })
    };
    let offer = |id: &str, owner: &str, lasts_ms: i64| {
        json!({
            "operation": "offer", "deviceId": "d", "providerConfigId": "host",
            "quote": quote(id, owner, lasts_ms),
        })
    };
    let named = |id: &str, owner: &str, device: &str| {
        json!({ "ownerId": owner, "deviceId": device, "providerConfigId": "host", "quoteId": id })
    };
    let allocation = |id: &str, quote: &str, owner: &str| {
        json!({
            "allocationId": id, "orgId": scope.org_id, "ownerId": owner, "hostId": "h1",
            "providerAccountRef": "host:h1", "providerInstanceId": null,
            "templateDigest": "sha256:x", "dataGeneration": 1, "state": "reserved",
            "quoteId": quote, "deadlineMs": now() + 60_000, "reservedCents": 0,
            "currency": "USD", "settlement": "usage", "usage": null, "destroyReceipt": null,
        })
    };
    let reserve = |quote: &str, owner: &str, authorization: &Value, row: &Value| {
        json!({
            "operation": "reserve", "offer": named(quote, owner, "d"),
            "authorizationId": authorization, "allocation": row,
        })
    };
    let confirmed = async |id: &str, owner: &str| {
        let kept = ask(offer(id, owner, 60_000)).await;
        assert_eq!(kept.0, 200, "{kept:?}");
        let answer =
            ask(json!({ "operation": "confirm", "offer": named(id, owner, "d") })).await;
        assert_eq!(answer.0, 200, "{answer:?}");
        answer.1["authorizationId"].clone()
    };

    // An offer lasts minutes, and a member who is not in the organization, or
    // whose data lives on another Host, gets none.
    refused(ask(offer("long", &members[0], 3_600_000)).await, "offer_invalid");
    refused(ask(offer("late", &members[0], -1)).await, "offer_invalid");
    assert_eq!(ask(offer("x", "usr_nobody", 60_000)).await.0, 403);

    let a = &members[0];
    let consent = confirmed("q1", a).await;
    // Saying yes twice is one consent. Another device, or another member,
    // does not say it.
    assert_eq!(confirmed_again(&ask(json!({ "operation": "confirm", "offer": named("q1", a, "d") })).await), consent);
    for other in [named("q1", a, "d2"), named("q1", &members[1], "d")] {
        assert_eq!(ask(json!({ "operation": "confirm", "offer": other })).await.0, 404);
    }
    let approved = |authorization: &Value| {
        json!({ "operation": "approved", "offer": named("q1", a, "d"), "authorizationId": authorization })
    };
    let read = ask(approved(&consent)).await;
    assert_eq!(read.1["dataGeneration"], 1);
    assert_eq!(read.1["quote"]["quoteId"], "q1");
    refused(ask(approved(&json!("made-up"))).await, "consent_invalid");

    // The allocation is for what was offered.
    let mut other_image = allocation("a1", "q1", a);
    other_image["templateDigest"] = json!("sha256:y");
    refused(ask(reserve("q1", a, &consent, &other_image)).await, "offer_changed");
    let mut other_generation = allocation("a1", "q1", a);
    other_generation["dataGeneration"] = json!(2);
    refused(ask(reserve("q1", a, &consent, &other_generation)).await, "offer_changed");
    let row = allocation("a1", "q1", a);
    // Twice at once, as after a lost answer: one reservation.
    let request = reserve("q1", a, &consent, &row);
    let (first, second) = tokio::join!(ask(request.clone()), ask(request.clone()));
    assert_eq!((first.0, second.0), (200, 200), "{first:?} {second:?}");
    assert_eq!(ask(list.clone()).await.1, json!({ "allocations": [row] }));
    refused(
        ask(reserve("q1", a, &consent, &allocation("a2", "q1", a))).await,
        "consent_spent",
    );
    refused(ask(approved(&consent)).await, "consent_spent");
    // One per member, two per Host.
    let consent = confirmed("q2", a).await;
    refused(
        ask(reserve("q2", a, &consent, &allocation("a2", "q2", a))).await,
        "member_desktop_cap_reached",
    );
    let consent = confirmed("q3", &members[1]).await;
    let peer_row = allocation("b1", "q3", &members[1]);
    assert_eq!(ask(reserve("q3", &members[1], &consent, &peer_row)).await.0, 200);
    let consent = confirmed("q4", &members[2]).await;
    refused(
        ask(reserve("q4", &members[2], &consent, &allocation("c1", "q4", &members[2]))).await,
        "host_undestroyed_desktop_cap_reached",
    );
    // A Host that is set up for more says so; one that wants none has none.
    for (limit, status) in [(0, 409), (3, 200)] {
        let mut request = reserve("q4", &members[2], &consent, &allocation("c0", "q4", &members[2]));
        request["hostLimit"] = json!(limit);
        assert_eq!(ask(request).await.0, status, "{limit}");
    }
    let mut extra = allocation("c0", "q4", &members[2]);
    extra["state"] = json!("settled");
    extra["destroyReceipt"] = json!("r0");
    extra["usage"] = json!({ "receiptId": "r0" });
    let gone = json!({ "operation": "persist", "prior": "reserved", "allocation": extra });
    assert_eq!(ask(gone).await.0, 200);

    let persist = |prior: &str, row: &Value| {
        json!({ "operation": "persist", "prior": prior, "allocation": row })
    };
    let moved = |state: &str| {
        let mut row = row.clone();
        row["state"] = json!(state);
        row["providerInstanceId"] = json!("desktop-a1");
        row
    };
    let active = moved("active");
    // The second is the same write, whose answer was lost.
    for _ in 0..2 {
        assert_eq!(ask(persist("reserved", &active)).await.0, 200);
    }
    refused(ask(persist("reserved", &moved("paused"))).await, "state_changed");
    let mut swapped = moved("paused");
    swapped["providerInstanceId"] = json!("another");
    refused(ask(persist("active", &swapped)).await, "state_changed");
    let mut taken = moved("paused");
    taken["ownerId"] = json!(members[1]);
    refused(ask(persist("active", &taken)).await, "state_changed");

    // A member who was suspended still has a desktop to remove.
    store
        .set_org_member_paused(&scope.org_id, &members[1], true, standing_context(a))
        .await
        .unwrap();
    assert_eq!(ask(offer("q5", &members[1], 60_000)).await.0, 403);
    let mut settled = peer_row.clone();
    settled["state"] = json!("settled");
    settled["providerInstanceId"] = json!("desktop-b1");
    refused(ask(persist("reserved", &settled)).await, "evidence_refused");
    settled["destroyReceipt"] = json!("r");
    settled["usage"] = json!({ "receiptId": "r" });
    assert_eq!(ask(persist("reserved", &settled)).await.0, 200);
    refused(ask(persist("settled", &peer_row)).await, "state_changed");
    assert_eq!(ask(list).await.1, json!({ "allocations": [active] }));
    // Its place on the Host is free again.
    let consent = confirmed("q6", &members[2]).await;
    let last = allocation("c1", "q6", &members[2]);
    assert_eq!(ask(reserve("q6", &members[2], &consent, &last)).await.0, 200);

    server.abort();
    let _ = server.await;
    drop(client);
    drop(store);
    database.cleanup().await;
}

/// A disk is its member's to delete. Once they left it is sealed for 30 days,
/// and then an owner or admin has to confirm (ADR-0272 Q2, ADR-0276).
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn a_desktop_disk_is_destroyed_only_by_its_member_or_after_its_retention() {
    use cognia_collab_server::store::member_desktops::Request;
    use cognia_collab_server::store::StoreError;
    use cognia_tenant_auth::OrgRole;
    use serde_json::{json, Value};
    let database = TestDatabase::create().await;
    let store = PgStore::connect_admin(&database.url, 4).await.unwrap();
    let scope = bootstrap("disks");
    store.bootstrap_operator(&scope).await.unwrap();
    let org = &scope.org_id;
    let owner = &scope.user_id;
    let mut people = Vec::new();
    for (name, role) in [("disks_ann", OrgRole::Member), ("disks_ben", OrgRole::Member), ("disks_eve", OrgRole::Admin)] {
        let mut peer = bootstrap(name);
        peer.org_id = org.clone();
        peer.logto_organization_id = scope.logto_organization_id.clone();
        peer.workspace_id = scope.workspace_id.clone();
        store.bootstrap_operator(&peer).await.unwrap();
        store.set_org_member(org, &peer.user_id, role, standing_context(owner)).await.unwrap();
        people.push(peer.user_id);
    }
    let [ann, ben, eve] = &people[..] else { unreachable!() };
    let sql = |text: String| { let client = &database; async move {
        let (admin, connection) = tokio_postgres::connect(&client.url, NoTls).await.unwrap();
        let task = tokio::spawn(connection);
        admin.batch_execute(&text).await.unwrap();
        drop(admin);
        let _ = task.await;
    }};
    for (id, person, state, receipt) in [("a1", ann, "active", "NULL"), ("b1", ben, "settled", "'r'")] {
        let usage = if state == "settled" { "'{}'" } else { "NULL" };
        sql(format!("SET app.tenant_id='{org}';
            INSERT INTO member_partitions (org_id,subject_id,partition_id,membership_epoch,data_generation,home_host_id,state)
                VALUES ('{org}','{person}','pb_{id}',1,1,'h1','active');
            INSERT INTO member_desktop_allocations (allocation_id,org_id,owner_id,host_id,provider_account_ref,
                provider_instance_id,template_digest,data_generation,state,quote_max_cents,hard_deadline_at,
                settlement_kind,provider_destroy_receipt,usage_receipt)
                VALUES ('{id}','{org}','{person}','h1','host:h1','desktop-{id}','sha256:x',1,'{state}',0,now(),
                'usage',{receipt},{usage})")).await;
    }
    let ask = async |host: &str, body: Value| {
        store.member_desktops(org, host, serde_json::from_value::<Request>(body).unwrap()).await
    };
    let disk = |person: &str, generation: i64| json!({ "ownerId": person, "dataGeneration": generation });
    let discard = async |actor: &str, person: &str| {
        match ask("h1", json!({ "operation": "discard", "actorId": actor, "disk": disk(person, 1) })).await {
            Ok(_) => "yes".to_string(),
            Err(StoreError::Forbidden) => "forbidden".into(),
            Err(StoreError::Conflict(why)) => why["code"].as_str().unwrap().to_string(),
            Err(other) => panic!("{other:?}"),
        }
    };
    let disks = async |host: &str| {
        let all = json!([disk(ann, 1), disk(ben, 1), disk(ben, 2), disk("usr_nobody", 1)]);
        ask(host, json!({ "operation": "disks", "disks": all })).await.unwrap()["disks"].clone()
    };

    let seen = disks("h1").await;
    assert_eq!(seen.as_array().unwrap().len(), 2, "{seen}");
    assert!(seen.as_array().unwrap().iter().all(|disk| disk["keptUntilMs"].is_null()), "{seen}");
    // A Host asks about its own disks only.
    assert_eq!(disks("h2").await, json!([]));

    assert_eq!(discard(ann, ann).await, "member_desktop_disk_in_use");
    assert_eq!(discard(ann, ben).await, "forbidden");
    assert_eq!(discard(eve, ben).await, "member_desktop_disk_in_membership");
    assert_eq!(discard(eve, "usr_nobody").await, "member_desktop_disk_not_found");
    assert_eq!(discard(ann, "usr_nobody").await, "forbidden");
    assert_eq!(discard(ben, ben).await, "yes");

    store.offboard_org_member(org, ben, standing_context(owner)).await.unwrap();
    let kept = disks("h1").await[1].clone();
    assert_eq!(kept["ownerId"], json!(ben));
    let days = |ms: i64| ms / 86_400_000;
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
    assert!((29..=30).contains(&days(kept["keptUntilMs"].as_i64().unwrap() - now)), "{kept}");
    assert!(!kept["displayName"].as_str().unwrap().is_empty());
    // Nobody shortens the 30 days, and the member who left decides nothing.
    for (actor, answer) in [(owner, "member_desktop_disk_retained"), (eve, "member_desktop_disk_retained"), (ann, "forbidden"), (ben, "forbidden")] {
        assert_eq!(discard(actor, ben).await, answer, "{actor}");
    }
    let over = format!("SET app.tenant_id='{org}';
        UPDATE member_partitions SET retention_expires_at=now() WHERE subject_id='{ben}'");
    sql(over).await;
    assert_eq!(discard(ann, ben).await, "forbidden");
    assert_eq!(discard(eve, ben).await, "yes");

    let (admin, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let task = tokio::spawn(connection);
    let recorded: Vec<(String, String, String)> = admin.query("SELECT actor_user_id, reason, source->>'hostId'
        FROM authorization_audit_events WHERE action='org.desktop_disk.deletion_confirmed' AND target_user_id=$1
        ORDER BY reason", &[ben]).await.unwrap().iter().map(|row| (row.get(0), row.get(1), row.get(2))).collect();
    let entry = |actor: &str, reason: &str| (actor.to_string(), reason.to_string(), "h1".to_string());
    assert_eq!(recorded, [entry(ben, "own_disk"), entry(eve, "retention_over")]);
    drop(admin);
    let _ = task.await;
    drop(store);
    database.cleanup().await;
}

fn confirmed_again(answer: &(u16, serde_json::Value)) -> serde_json::Value {
    assert_eq!(answer.0, 200, "{answer:?}");
    answer.1["authorizationId"].clone()
}

fn bootstrap(suffix: &str) -> OperatorBootstrap {
    OperatorBootstrap {
        org_id: format!("org_{suffix}"),
        org_name: format!("Org {suffix}"),
        logto_organization_id: format!("logto_org_{suffix}"),
        user_id: format!("usr_{suffix}"),
        user_name: format!("User {suffix}"),
        user_email: Some(format!("{suffix}@example.test")),
        identity_id: format!("ext_{suffix}"),
        identity_provider: "logto".into(),
        identity_subject: format!("subject_{suffix}"),
        workspace_id: format!("workspace_{suffix}"),
        workspace_name: format!("Workspace {suffix}"),
        now: 1,
    }
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance with role creation privileges"]
async fn device_person_resolution_preserves_rls_exact_links_and_host_org_scope() {
    use axum::{
        body::{to_bytes, Body},
        http::{Request, StatusCode},
    };
    use cognia_collab_server::{router, AppState};
    use cognia_tenant_auth::{grant::GrantSigner, oidc::TestAuthenticator};
    use sha2::Digest;
    use std::sync::Arc;
    use tower::ServiceExt;

    let database = TestDatabase::create().await;
    let admin = PgStore::connect_admin(&database.url, 2).await.unwrap();
    let owner = bootstrap("device_person_a");
    let mut other = bootstrap("device_person_b");
    other.user_id = owner.user_id.clone();
    admin.bootstrap_operator(&owner).await.unwrap();
    admin.bootstrap_operator(&other).await.unwrap();
    let role = format!("identity_app_{}", uuid::Uuid::new_v4().simple());
    let app_url = format!(
        "{}&user={role}&password=identity-test-password",
        database.url
    );
    let store = PgStore::connect_with_options(
        &app_url,
        2,
        PgConnectOptions {
            migration_database_url: Some(&database.url),
            app_db_role: Some(&role),
            app_db_password: Some("identity-test-password"),
            ..PgConnectOptions::default()
        },
    )
    .await
    .unwrap();
    let hash = hex::encode(sha2::Sha256::digest(b"host-identity-test"));
    let mut state = AppState::new(
        Arc::new(store),
        GrantSigner::new(&[9; 32]).unwrap(),
        Arc::new(TestAuthenticator),
    );
    assert!(!state.account_control.enabled);
    state.internal_service_credential_sha256 = Some(hash.clone());
    state.internal_service_credential_scopes = Some(std::collections::HashMap::from([(
        hash,
        vec![owner.org_id.clone()],
    )]));
    let app = router(state);
    for (organization, subject, credential, expected, code) in [
        (
            &owner.logto_organization_id,
            &owner.identity_subject,
            "host-identity-test",
            StatusCode::OK,
            None,
        ),
        (
            &other.logto_organization_id,
            &owner.identity_subject,
            "host-identity-test",
            StatusCode::FORBIDDEN,
            Some("oidc_identity_unlinked"),
        ),
        (
            &other.logto_organization_id,
            &other.identity_subject,
            "host-identity-test",
            StatusCode::FORBIDDEN,
            Some("host_service_credential_scope"),
        ),
        (
            &owner.logto_organization_id,
            &owner.identity_subject,
            "wrong-host",
            StatusCode::UNAUTHORIZED,
            Some("host_service_credential_invalid"),
        ),
    ] {
        let token = format!("{organization}:collab:read@{subject}");
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/internal/v1/device-person")
                    .header("authorization", format!("Bearer {credential}"))
                    .header("content-type", "application/json")
                    .body(Body::from(
                        serde_json::json!({"accessToken":token}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = response.status();
        let body: serde_json::Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 8192).await.unwrap()).unwrap();
        assert_eq!(status, expected, "{body}");
        if let Some(code) = code {
            assert_eq!(body["code"], code);
        } else {
            assert_eq!(body["userId"], owner.user_id);
            assert_eq!(body["orgId"], owner.org_id);
            assert!(body.get("grant").is_none());
        }
    }
    drop((app, admin));
    database.cleanup_with_role(Some(&role)).await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn session_files_flow_through_postgres_under_rls() {
    use cognia_collab_server::chat::{SessionRole, SessionStatus};
    use cognia_collab_server::chat_store::{ChatStore, NewSharedSession};
    use cognia_collab_server::session_files::{
        FileGrant, FileHost, FileOp, FileRequest, GrantPath, RequestOutcome, RequestStatus,
        ResultObject, SessionFileStore, UploadSpec, REQUEST_WAIT_MS, RESULT_TTL_MS,
    };

    let database = TestDatabase::create().await;
    let store = PgStore::connect_admin(&database.url, 4).await.unwrap();
    let scope = bootstrap("files_owner");
    store.bootstrap_operator(&scope).await.unwrap();
    let mut member = bootstrap("files_member");
    member.org_id = scope.org_id.clone();
    member.logto_organization_id = scope.logto_organization_id.clone();
    member.workspace_id = scope.workspace_id.clone();
    store.bootstrap_operator(&member).await.unwrap();
    let other = bootstrap("files_other_org");
    store.bootstrap_operator(&other).await.unwrap();
    let session_id = format!("session_{}", uuid::Uuid::new_v4());
    store
        .create_session(NewSharedSession {
            isolation_scope: cognia_collab_server::chat::SessionIsolationScope::WorkspaceShared,
            id: session_id.clone(),
            org_id: scope.org_id.clone(),
            workspace_id: scope.workspace_id.clone(),
            title: "Files".into(),
            status: SessionStatus::Active,
            created_by_user_id: scope.user_id.clone(),
            now: 1,
            operation_id: session_id.clone(),
        })
        .await
        .unwrap();
    store
        .put_member(
            &scope.org_id,
            &session_id,
            &scope.workspace_id,
            &member.user_id,
            SessionRole::Member,
            false,
            false,
            &scope.user_id,
            2,
        )
        .await
        .unwrap();

    let host = store
        .put_host(FileHost {
            org_id: scope.org_id.clone(),
            workspace_id: scope.workspace_id.clone(),
            session_id: session_id.clone(),
            registered_by: scope.user_id.clone(),
            host_token_hash: "a".repeat(64),
            host_label: "Mac".into(),
            registered_at: 10,
            last_seen_at: None,
        })
        .await
        .unwrap();
    assert_eq!(host.last_seen_at, None);
    store.touch_host(&scope.org_id, &session_id, 11).await.unwrap();
    assert_eq!(
        store.host(&scope.org_id, &session_id).await.unwrap().unwrap().last_seen_at,
        Some(11)
    );
    // Another tenant sees nothing.
    assert!(store.host(&other.org_id, &session_id).await.unwrap().is_none());

    let grant = store
        .put_grant(FileGrant {
            id: "fg_pg".into(),
            org_id: scope.org_id.clone(),
            workspace_id: scope.workspace_id.clone(),
            session_id: session_id.clone(),
            label: Some("Design".into()),
            user_ids: Some(vec![member.user_id.clone()]),
            min_role: SessionRole::Viewer,
            permissions: vec!["read".into(), "download".into()],
            paths: vec![GrantPath { path: "/workspace/src".into(), is_dir: true }],
            status: "active".into(),
            expires_at: 1_000_000,
            revoked_at: None,
            policy_revision: 0,
            created_by: scope.user_id.clone(),
            created_at: 12,
            updated_at: 12,
        })
        .await
        .unwrap();
    assert_eq!(grant.user_ids.as_deref(), Some(&[member.user_id.clone()][..]));
    assert_eq!(store.grants(&scope.org_id, &session_id).await.unwrap().len(), 1);

    // A grant id is the host's choice and unique within its org only: another
    // org holding the same id neither collides nor sees this one.
    let other_session = format!("session_{}", uuid::Uuid::new_v4());
    store
        .create_session(NewSharedSession {
            isolation_scope: cognia_collab_server::chat::SessionIsolationScope::WorkspaceShared,
            id: other_session.clone(),
            org_id: other.org_id.clone(),
            workspace_id: other.workspace_id.clone(),
            title: "Elsewhere".into(),
            status: SessionStatus::Active,
            created_by_user_id: other.user_id.clone(),
            now: 1,
            operation_id: other_session.clone(),
        })
        .await
        .unwrap();
    let elsewhere = store
        .put_grant(FileGrant {
            id: "fg_pg".into(),
            org_id: other.org_id.clone(),
            workspace_id: other.workspace_id.clone(),
            session_id: other_session.clone(),
            label: None,
            user_ids: None,
            min_role: SessionRole::Viewer,
            permissions: vec!["read".into()],
            paths: vec![GrantPath { path: "/workspace".into(), is_dir: true }],
            status: "active".into(),
            expires_at: 1_000_000,
            revoked_at: None,
            policy_revision: 0,
            created_by: other.user_id.clone(),
            created_at: 13,
            updated_at: 13,
        })
        .await
        .unwrap();
    assert_eq!(elsewhere.org_id, other.org_id);
    let ours = store.grant(&scope.org_id, &session_id, "fg_pg").await.unwrap().unwrap();
    assert_eq!(ours.label.as_deref(), Some("Design"), "untouched by the other org's grant");

    let request = |id: &str, op: FileOp, upload: Option<UploadSpec>| FileRequest {
        id: id.into(),
        org_id: scope.org_id.clone(),
        workspace_id: scope.workspace_id.clone(),
        session_id: session_id.clone(),
        grant_id: "fg_pg".into(),
        requester_user_id: member.user_id.clone(),
        requester_role: SessionRole::Member,
        op,
        path: "/workspace/src/a.ts".into(),
        dest_path: None,
        status: if upload.is_some() { RequestStatus::AwaitingUpload } else { RequestStatus::Pending },
        upload,
        result: None,
        result_object: None, staged_result_key: None,
        error: None,
        created_at: 20,
        claimed_at: None,
        completed_at: None,
        expires_at: 20 + REQUEST_WAIT_MS,
    };
    store.create_request(request("frq_read", FileOp::Read, None)).await.unwrap();
    store
        .create_request(request(
            "frq_write",
            FileOp::Write,
            Some(UploadSpec { byte_length: 2, sha256: "b".repeat(64), object_key: "obj/upload".into() }),
        ))
        .await
        .unwrap();
    assert_eq!(store.open_requests(&scope.org_id, &session_id, 21).await.unwrap().len(), 2);

    // Two claims never take the same request.
    // A host token that is not the registered one claims nothing.
    let stranger = "b".repeat(64);
    assert!(store.claim_next(&scope.org_id, &session_id, &stranger, 30).await.unwrap().is_none());
    let token_hash = "a".repeat(64);
    let (a, b) = tokio::join!(
        store.claim_next(&scope.org_id, &session_id, &token_hash, 30),
        store.claim_next(&scope.org_id, &session_id, &token_hash, 30)
    );
    let claimed: Vec<_> = [a.unwrap(), b.unwrap()].into_iter().flatten().collect();
    assert_eq!(claimed.len(), 1, "the write still waits for its bytes");
    assert_eq!(claimed[0].id, "frq_read");
    assert_eq!(claimed[0].status, RequestStatus::Claimed);

    // The Host's bytes are staged before its answer names them; storing
    // twice hands back the first key, whose bytes go.
    assert_eq!(
        store.stage_result(&scope.org_id, &session_id, "frq_read", "obj/staged", 35).await.unwrap(),
        None
    );
    assert_eq!(
        store.stage_result(&scope.org_id, &session_id, "frq_read", "obj/result", 36).await.unwrap(),
        Some("obj/staged".to_string())
    );
    assert!(store.stage_result(&other.org_id, &session_id, "frq_read", "obj/x", 36).await.is_err());
    let staged = store.request(&scope.org_id, &session_id, "frq_read").await.unwrap().unwrap();
    assert_eq!(staged.staged_result_key.as_deref(), Some("obj/result"));
    assert!(store
        .session_object_keys(&scope.org_id, &session_id)
        .await
        .unwrap()
        .contains(&"obj/result".to_string()));

    let done = store
        .complete_request(
            &scope.org_id,
            &session_id,
            "frq_read",
            RequestOutcome::Done {
                result: None,
                object: Some(ResultObject {
                    object_key: "obj/result".into(),
                    byte_length: 5,
                    media_type: "text/plain".into(),
                }),
            },
            40,
        )
        .await
        .unwrap();
    assert_eq!(done.status, RequestStatus::Done);
    assert_eq!(done.expires_at, 40 + RESULT_TTL_MS);
    assert_eq!(done.staged_result_key, None, "the answer took over the staged key");
    // A second answer conflicts.
    assert!(store
        .complete_request(
            &scope.org_id,
            &session_id,
            "frq_read",
            RequestOutcome::Failed { error: "again".into() },
            41,
        )
        .await
        .is_err());

    let uploaded = store
        .mark_uploaded(&scope.org_id, &session_id, "frq_write", "obj/upload", 50)
        .await
        .unwrap();
    assert_eq!(uploaded.status, RequestStatus::Pending);
    let mut keys = store.session_object_keys(&scope.org_id, &session_id).await.unwrap();
    keys.sort();
    assert_eq!(keys, vec!["obj/result".to_string(), "obj/upload".to_string()]);

    // Past every deadline, the reaper hands back both keys once.
    let mut reaped = store
        .reap_requests(&scope.org_id, &session_id, 40 + RESULT_TTL_MS + REQUEST_WAIT_MS)
        .await
        .unwrap();
    reaped.sort();
    assert_eq!(reaped, keys);
    assert!(store
        .reap_requests(&scope.org_id, &session_id, 40 + RESULT_TTL_MS + REQUEST_WAIT_MS)
        .await
        .unwrap()
        .is_empty());
    let write = store.request(&scope.org_id, &session_id, "frq_write").await.unwrap().unwrap();
    assert_eq!(write.status, RequestStatus::Expired);

    // Removing the host revokes its grants.
    store.delete_host(&scope.org_id, &session_id, 99).await.unwrap();
    assert!(store.host(&scope.org_id, &session_id).await.unwrap().is_none());
    let revoked = store.grant(&scope.org_id, &session_id, "fg_pg").await.unwrap().unwrap();
    assert_eq!(revoked.status, "revoked");
    assert_eq!(revoked.revoked_at, Some(99));
    assert!(!store.revoke_grant(&scope.org_id, &session_id, "fg_pg", 100).await.unwrap());

    drop(store);
    database.cleanup().await;
}

// P0a standing fences: the same isolated-database lifecycle as the queue and
// invitation scenarios above. Store operations use the migration/admin role;
// a separate non-BYPASSRLS connection checks the persisted result under RLS.
fn standing_context(actor: &str) -> cognia_collab_server::store::AuthorizationContext {
    cognia_collab_server::store::AuthorizationContext {
        actor_user_id: actor.into(), reason: "standing integration".into(), request_id: "standing-request".into(),
        grant_id: None, source: serde_json::json!({}), now: 10,
    }
}

fn reclaim_audit(scope: &OperatorBootstrap, session_id: &str, user_id: &str) -> cognia_collab_server::store::AuthorizationAuditEvent {
    cognia_collab_server::store::AuthorizationAuditEvent {
        id: format!("aud_{}", uuid::Uuid::new_v4().simple()), org_id: scope.org_id.clone(), workspace_id: Some(scope.workspace_id.clone()),
        actor_user_id: user_id.into(), target_user_id: Some(user_id.into()), invitation_id: None,
        action: "session.ownership.reclaimed".into(), old_role: None, new_role: Some("owner".into()),
        reason: "the team needs an owner".into(), request_id: "reclaim".into(), grant_id: None,
        source: serde_json::json!({"resourceType": "chat_session", "resourceId": session_id}), created_at: 11,
    }
}

async fn standing_fixture() -> (TestDatabase, PgStore, OperatorBootstrap, OperatorBootstrap, OperatorBootstrap) {
    use cognia_collab_server::{chat::{SessionRole, SessionStatus}, chat_store::{ChatStore, NewSharedSession}, Store};
    use cognia_tenant_auth::{OrgRole, WorkspaceRole};
    let database = TestDatabase::create().await;
    let store = PgStore::connect_admin(&database.url, 4).await.unwrap();
    let owner = bootstrap("standing_owner");
    store.bootstrap_operator(&owner).await.unwrap();
    let mut member = bootstrap("standing_member");
    let mut guest = bootstrap("standing_guest");
    for participant in [&mut member, &mut guest] {
        participant.org_id = owner.org_id.clone();
        participant.logto_organization_id = owner.logto_organization_id.clone();
        participant.workspace_id = owner.workspace_id.clone();
        store.bootstrap_operator(participant).await.unwrap();
        store.set_org_member(&owner.org_id, &participant.user_id, OrgRole::Member, standing_context(&owner.user_id)).await.unwrap();
        store.set_workspace_member(&owner.org_id, &owner.workspace_id, &participant.user_id, WorkspaceRole::Maintainer, standing_context(&owner.user_id)).await.unwrap();
    }
    store.create_session(NewSharedSession {
        isolation_scope: cognia_collab_server::chat::SessionIsolationScope::WorkspaceShared,
        id: "standing_session".into(), org_id: owner.org_id.clone(), workspace_id: owner.workspace_id.clone(), title: "Standing".into(),
        status: SessionStatus::Active, created_by_user_id: owner.user_id.clone(), now: 1, operation_id: "standing-create".into(),
    }).await.unwrap();
    store.put_member(&owner.org_id, "standing_session", &owner.workspace_id, &member.user_id, SessionRole::Maintainer, true, false, &owner.user_id, 2).await.unwrap();
    store.put_member(&owner.org_id, "standing_session", &owner.workspace_id, &guest.user_id, SessionRole::Member, false, true, &owner.user_id, 2).await.unwrap();
    (database, store, owner, member, guest)
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance and COLLAB_RLS_ADMIN_DATABASE_URL / COLLAB_RLS_APP_DATABASE_URL"]
async fn f4_offboarding_the_last_owner_hands_the_session_on_or_leaves_it_to_reclaim_in_postgres() {
    use cognia_collab_server::{chat::{SessionRole, SessionStatus}, chat_store::{ChatStore, NewSharedSession}, store::StoreError, Store};
    use cognia_tenant_auth::{OrgRole, WorkspaceRole};
    let (database, store, owner, member, _) = standing_fixture().await;
    let org = &owner.org_id;
    let mut joined = Vec::new();
    for name in ["f4_creator", "f4_writer"] {
        let mut participant = bootstrap(name);
        participant.org_id = owner.org_id.clone();
        participant.logto_organization_id = owner.logto_organization_id.clone();
        participant.workspace_id = owner.workspace_id.clone();
        store.bootstrap_operator(&participant).await.unwrap();
        store.set_org_member(org, &participant.user_id, OrgRole::Member, standing_context(&owner.user_id)).await.unwrap();
        store.set_workspace_member(org, &owner.workspace_id, &participant.user_id, WorkspaceRole::Member, standing_context(&owner.user_id)).await.unwrap();
        joined.push(participant);
    }
    let (creator, writer) = (&joined[0], &joined[1]);
    for id in ["f4_heir", "f4_vacant"] {
        store.create_session(NewSharedSession {
            isolation_scope: cognia_collab_server::chat::SessionIsolationScope::WorkspaceShared,
            id: id.into(), org_id: org.clone(), workspace_id: owner.workspace_id.clone(), title: "Private".into(),
            status: SessionStatus::Active, created_by_user_id: creator.user_id.clone(), now: 1, operation_id: format!("{id}-create"),
        }).await.unwrap();
        store.put_member(org, id, &owner.workspace_id, &writer.user_id, SessionRole::Member, false, false, &creator.user_id, 2).await.unwrap();
    }
    // The fixture's member is a workspace maintainer: Owner may be granted to them.
    store.put_member(org, "f4_heir", &owner.workspace_id, &member.user_id, SessionRole::Member, false, false, &creator.user_id, 3).await.unwrap();

    let affected = store.offboard_org_member(org, &creator.user_id, standing_context(&owner.user_id)).await.unwrap();
    assert_eq!(affected, ["f4_heir", "f4_vacant"]);
    let heir = store.list_members(org, "f4_heir").await.unwrap().into_iter().find(|m| m.user_id == member.user_id).unwrap();
    assert_eq!((heir.role, heir.approver), (SessionRole::Owner, true));
    assert!(store.list_members(org, "f4_vacant").await.unwrap().iter().all(|m| m.role != SessionRole::Owner));
    let ownerless = store.ownerless_sessions_in(org, None).await.unwrap();
    assert_eq!(ownerless.iter().map(|s| (s.session_id.as_str(), s.member_count)).collect::<Vec<_>>(), [("f4_vacant", 1)]);

    assert!(matches!(store.reclaim_session_ownership(org, "f4_vacant", &writer.user_id, 11, reclaim_audit(&owner, "f4_vacant", &writer.user_id)).await, Err(StoreError::Policy(_))));
    assert!(matches!(store.reclaim_session_ownership(org, "f4_heir", &owner.user_id, 11, reclaim_audit(&owner, "f4_heir", &owner.user_id)).await, Err(StoreError::Refused("session_has_owner"))));
    // H01: when the audit cannot be written the takeover does not happen.
    let (saboteur, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let saboteur_task = tokio::spawn(async move { connection.await.unwrap() });
    saboteur.batch_execute(
        "CREATE FUNCTION refuse_reclaim() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
           IF NEW.action = 'session.ownership.reclaimed' THEN RAISE EXCEPTION 'audit unavailable'; END IF; RETURN NEW; END $$; \
         CREATE TRIGGER refuse_reclaim BEFORE INSERT ON authorization_audit_events FOR EACH ROW EXECUTE FUNCTION refuse_reclaim()",
    ).await.unwrap();
    assert!(matches!(store.reclaim_session_ownership(org, "f4_vacant", &owner.user_id, 11, reclaim_audit(&owner, "f4_vacant", &owner.user_id)).await, Err(StoreError::Database(_))));
    assert!(store.list_members(org, "f4_vacant").await.unwrap().iter().all(|m| m.role != SessionRole::Owner));
    assert_eq!(store.ownerless_sessions_in(org, None).await.unwrap().len(), 1);
    saboteur.batch_execute("DROP TRIGGER refuse_reclaim ON authorization_audit_events; DROP FUNCTION refuse_reclaim()").await.unwrap();
    drop(saboteur);
    saboteur_task.await.unwrap();
    let reclaimed = store.reclaim_session_ownership(org, "f4_vacant", &owner.user_id, 11, reclaim_audit(&owner, "f4_vacant", &owner.user_id)).await.unwrap();
    assert_eq!((reclaimed.role, reclaimed.approver, reclaimed.guest), (SessionRole::Owner, true, false));
    assert!(store.visible_session(org, "f4_vacant", &owner.user_id).await.unwrap().is_some());
    assert!(store.ownerless_sessions_in(org, None).await.unwrap().is_empty());
    assert!(matches!(store.reclaim_session_ownership(org, "f4_vacant", &owner.user_id, 12, reclaim_audit(&owner, "f4_vacant", &owner.user_id)).await, Err(StoreError::Refused("session_has_owner"))));

    let (admin, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let admin_task = tokio::spawn(async move { connection.await.unwrap() });
    let rows = admin.query("SELECT session_id, action, target_user_id, old_role, new_role, actor_user_id FROM authorization_audit_events WHERE action LIKE 'session.ownership.%' ORDER BY session_id, action", &[]).await.unwrap();
    let audit: Vec<(String, String, String, Option<String>, Option<String>, String)> = rows.iter()
        .map(|row| (row.get(0), row.get(1), row.get(2), row.get(3), row.get(4), row.get(5))).collect();
    assert_eq!(audit, [
        ("f4_heir".into(), "session.ownership.succeeded".into(), member.user_id.clone(), Some("member".into()), Some("owner".into()), owner.user_id.clone()),
        ("f4_vacant".into(), "session.ownership.reclaimed".into(), owner.user_id.clone(), None, Some("owner".into()), owner.user_id.clone()),
        ("f4_vacant".into(), "session.ownership.vacated".into(), creator.user_id.clone(), Some("owner".into()), None, owner.user_id.clone()),
    ]);
    drop((admin, store));
    admin_task.await.unwrap();
    database.cleanup().await;
}

fn standing_lease(scope: &OperatorBootstrap, user_id: &str) -> cognia_collab_server::chat_store::NewChatRunLease {
    cognia_collab_server::chat_store::NewChatRunLease {
        id: "standing_lease".into(), org_id: scope.org_id.clone(), workspace_id: scope.workspace_id.clone(), session_id: "standing_session".into(),
        run_id: "standing_run".into(), holder_user_id: user_id.into(), holder_device_id: "device".into(), token_hash: "standing-token".into(),
        token_expires_at: 100, heartbeat_expires_at: 100, now: 3, operation_id: "standing-lease-op".into(),
    }
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn redacted_corrections_are_rejected_inside_both_postgres_append_paths() {
    use cognia_collab_server::{
        chat_store::{ChatStore, NewSessionEvent},
        store::StoreError,
    };
    let (database, store, owner, _, _) = standing_fixture().await;
    store
        .acquire_run_lease(standing_lease(&owner, &owner.user_id))
        .await
        .unwrap();
    for run in [false, true] {
        let original = NewSessionEvent {
            tool_detail_revision: None,
            id: format!("created-{run}"),
            org_id: owner.org_id.clone(),
            workspace_id: owner.workspace_id.clone(),
            session_id: "standing_session".into(),
            kind: "message.created".into(),
            actor_kind: "human".into(),
            actor_id: owner.user_id.clone(),
            actor_label: None,
            payload: serde_json::json!({"messageId":format!("message-{run}"),"parts":[]}),
            now: 4,
            operation_id: format!("created-{run}"),
        };
        store.append_session_event(original.clone()).await.unwrap();
        let mut correction = original.clone();
        correction.id = format!("correct-{run}");
        correction.operation_id = correction.id.clone();
        correction.kind = "message.corrected".into();
        correction.payload = serde_json::json!({"targetMessageId":format!("message-{run}"),"parts":[{"type":"text","text":"raw"}]});
        if run {
            correction.actor_kind = "agent".into();
            correction.actor_id = "run:standing_run".into();
        }
        let append = |input| async {
            if run {
                store
                    .append_session_run_event(input, "standing_run", "standing-token")
                    .await
            } else {
                store.append_session_event(input).await
            }
        };
        append(correction.clone()).await.unwrap();
        let mut redaction = original;
        redaction.id = format!("redact-{run}");
        redaction.operation_id = redaction.id.clone();
        redaction.kind = "message.redacted".into();
        redaction.payload = serde_json::json!({"targetMessageId":format!("message-{run}")});
        store.append_session_event(redaction).await.unwrap();
        for replay in [false, true] {
            let mut input = correction.clone();
            if !replay {
                input.id = format!("late-{run}");
                input.operation_id = input.id.clone();
            }
            let result = append(input).await;
            assert!(
                matches!(result, Err(StoreError::Conflict(ref value)) if value["reason"] == "message_redacted"),
                "run={run} replay={replay}: {result:?}"
            );
        }
    }
    assert_eq!(
        store
            .list_session_events(&owner.org_id, "standing_session", 0, 100)
            .await
            .unwrap()
            .len(),
        6
    );
    drop(store);
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance and COLLAB_RLS_ADMIN_DATABASE_URL / COLLAB_RLS_APP_DATABASE_URL"]
async fn losing_a_workspace_seat_keeps_an_org_admins_session_standing_in_postgres() {
    use cognia_collab_server::{chat::SessionRole, chat_store::ChatStore, Store};
    use cognia_tenant_auth::OrgRole;
    let (_database, store, owner, member, _guest) = standing_fixture().await;
    let org = &owner.org_id;
    store.set_org_member(org, &member.user_id, OrgRole::Admin, standing_context(&owner.user_id)).await.unwrap();
    let revision = store.admin_session(org, "standing_session").await.unwrap().policy_revision;
    let affected = store.remove_workspace_member(org, &owner.workspace_id, &member.user_id, standing_context(&owner.user_id)).await.unwrap();
    assert!(affected.is_empty(), "an org admin still traverses the workspace");
    assert_eq!(store.admin_session(org, "standing_session").await.unwrap().policy_revision, revision);
    let effective = store.effective_member(org, "standing_session", &member.user_id).await.unwrap().unwrap();
    assert_eq!(effective.role, SessionRole::Maintainer);
    assert!(effective.approver);
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance and COLLAB_RLS_ADMIN_DATABASE_URL / COLLAB_RLS_APP_DATABASE_URL"]
async fn standing_removal_revokes_work_invites_and_membership_but_preserves_session_guests() {
    use cognia_collab_server::{chat_store::{ChatStore, NewChatRunQueueItem, NewChatSessionInvite}, Store};
    for offboard in [true, false] {
        let (database, store, owner, member, guest) = standing_fixture().await;
        let org = &owner.org_id;
        store.enqueue_run_input(NewChatRunQueueItem {
            id: "standing_queue".into(), org_id: org.clone(), workspace_id: owner.workspace_id.clone(), session_id: "standing_session".into(),
            requested_by_user_id: member.user_id.clone(), payload: serde_json::json!({"parts":[]}), now: 3, operation_id: "standing-queue-op".into(),
        }).await.unwrap();
        store.acquire_run_lease(standing_lease(&owner, &member.user_id)).await.unwrap();
        store.create_invite(NewChatSessionInvite {
            id: "standing_invite".into(), org_id: org.clone(), workspace_id: owner.workspace_id.clone(), session_id: "standing_session".into(),
            token_hash: "standing-invite-token".into(), target_user_id: None, role: cognia_collab_server::chat::SessionRole::Member,
            approver: false, guest: true, created_by_user_id: member.user_id.clone(), expires_at: 100, now: 3,
        }).await.unwrap();
        let revision = store.admin_session(org, "standing_session").await.unwrap().policy_revision;
        let affected = if offboard {
            store.offboard_org_member(org, &member.user_id, standing_context(&owner.user_id)).await.unwrap()
        } else {
            store.remove_workspace_member(org, &owner.workspace_id, &member.user_id, standing_context(&owner.user_id)).await.unwrap()
        };
        assert_eq!(affected, ["standing_session"]);
        assert_eq!(store.admin_session(org, "standing_session").await.unwrap().policy_revision, revision + 1);
        assert!(store.visible_session(org, "standing_session", &member.user_id).await.unwrap().is_none());
        assert!(store.list_sessions(org, &member.user_id, None).await.unwrap().is_empty());
        assert!(store.claim_run_queue(standing_lease(&owner, &member.user_id), "standing_queue", false).await.is_err());
        assert!(store.validate_run_token(org, "standing_session", "standing_run", "standing-token", 10).await.is_err());
        assert!(store.active_run_lease(org, "standing_session", 10).await.unwrap().is_none());
        assert!(store.list_run_queue(org, "standing_session").await.unwrap().is_empty());
        assert_eq!(store.list_invites(org, "standing_session", 10).await.unwrap()[0].status, "revoked");
        assert!(matches!(store.accept_invite(org, "standing-invite-token", &guest.user_id, 10).await, Err(cognia_collab_server::store::StoreError::InvitationUnavailable)));
        store.remove_workspace_member(org, &owner.workspace_id, &guest.user_id, standing_context(&owner.user_id)).await.unwrap();
        store.offboard_org_member(org, &guest.user_id, standing_context(&owner.user_id)).await.unwrap();
        assert!(store.visible_session(org, "standing_session", &guest.user_id).await.unwrap().is_none());
        let external = bootstrap("external_session_guest");
        store.bootstrap_operator(&external).await.unwrap();
        store.put_member(org, "standing_session", &owner.workspace_id, &external.user_id, cognia_collab_server::chat::SessionRole::Member, false, true, &owner.user_id, 10).await.unwrap();
        assert!(matches!(store.offboard_org_member(org, &external.user_id, standing_context(&owner.user_id)).await, Err(cognia_collab_server::store::StoreError::NotFound)));
        assert!(store.visible_session(org, "standing_session", &external.user_id).await.unwrap().is_some());
        assert!(matches!(store.offboard_org_member(org, &owner.user_id, standing_context(&owner.user_id)).await, Err(cognia_collab_server::store::StoreError::LastOwner)));

        let (admin, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
        let admin_task = tokio::spawn(async move { connection.await.unwrap() });
        assert_eq!(admin.query_one("SELECT status FROM chat_run_leases WHERE id='standing_lease'", &[]).await.unwrap().get::<_, String>(0), "failed");
        assert_eq!(admin.query_one("SELECT status FROM chat_run_queue WHERE id='standing_queue'", &[]).await.unwrap().get::<_, String>(0), "cancelled");
        let app_url = TestDatabase::url_for(&std::env::var("COLLAB_RLS_APP_DATABASE_URL").unwrap(), &database.name);
        drop(PgStore::connect_with_options(&app_url, 2, PgConnectOptions {
            migration_database_url: Some(&database.url),
            ..PgConnectOptions::default()
        }).await.unwrap());
        let (mut app, connection) = tokio_postgres::connect(&app_url, NoTls).await.unwrap();
        let app_task = tokio::spawn(async move { connection.await.unwrap() });
        let role = app.query_one("SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user", &[]).await.unwrap();
        assert!(!role.get::<_, bool>(0) && !role.get::<_, bool>(1));
        let tx = app.transaction().await.unwrap();
        tx.execute("SELECT set_config('app.tenant_id',$1,true)", &[org]).await.unwrap();
        assert_eq!(tx.query_one("SELECT count(*) FROM chat_session_memberships WHERE session_id='standing_session' AND user_id=$1", &[&member.user_id]).await.unwrap().get::<_, i64>(0), 0);
        assert_eq!(tx.query_one("SELECT count(*) FROM chat_session_memberships WHERE session_id='standing_session' AND user_id=$1 AND guest", &[&guest.user_id]).await.unwrap().get::<_, i64>(0), 0);
        tx.commit().await.unwrap();
        drop((app, admin, store));
        app_task.await.unwrap();
        admin_task.await.unwrap();
        database.cleanup().await;
    }
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn standing_demotion_clamps_roles_approver_and_invalidates_a_lease_in_postgres() {
    use cognia_collab_server::{chat::SessionRole, chat_store::ChatStore, Store};
    use cognia_tenant_auth::WorkspaceRole;
    let (database, store, owner, member, guest) = standing_fixture().await;
    let org = &owner.org_id;
    store.acquire_run_lease(standing_lease(&owner, &member.user_id)).await.unwrap();
    let before = store.admin_session(org, "standing_session").await.unwrap().policy_revision;
    for (workspace_role, session_role) in [(WorkspaceRole::Member, SessionRole::Maintainer), (WorkspaceRole::Viewer, SessionRole::Viewer)] {
        let affected = store.set_workspace_member(org, &owner.workspace_id, &member.user_id, workspace_role, standing_context(&owner.user_id)).await.unwrap();
        if workspace_role == WorkspaceRole::Member { assert!(affected.is_empty()); } else { assert_eq!(affected, ["standing_session"]); }
        let effective = store.effective_member(org, "standing_session", &member.user_id).await.unwrap().unwrap();
        assert_eq!(effective.role, session_role);
        assert_eq!(effective.approver, session_role != SessionRole::Viewer);
        assert!(store.visible_session(org, "standing_session", &guest.user_id).await.unwrap().is_some());
    }
    assert_eq!(store.admin_session(org, "standing_session").await.unwrap().policy_revision, before + 1);
    assert!(store.heartbeat_run_lease(org, "standing_session", "standing_lease", &member.user_id, "device", "standing-token", 90, 10).await.is_err());
    assert!(store.release_run_lease(org, "standing_session", "standing_lease", &member.user_id, "device", "standing-token", 10, "completed").await.is_err());
    assert!(store.active_run_lease(org, "standing_session", 10).await.unwrap().is_none());
    drop(store);
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn legacy_standing_is_fenced_and_repaired_in_bounded_postgres_batches() {
    use cognia_collab_server::{chat::SessionRole, chat_store::{ChatStore, NewChatApprovalRequest, NewChatSessionInvite}, standing_audit::audit_standing};
    let (database, store, owner, member, _) = standing_fixture().await;
    let org = &owner.org_id;
    store.acquire_run_lease(standing_lease(&owner, &member.user_id)).await.unwrap();
    let approval = store.create_approval(NewChatApprovalRequest {
        id: "standing_approval".into(), org_id: org.clone(), workspace_id: owner.workspace_id.clone(), session_id: "standing_session".into(),
        run_id: "standing_run".into(), action: "delete".into(), risk: "high".into(), requested_by_user_id: member.user_id.clone(),
        expires_at: 90, now: 4, operation_id: "standing-approval-op".into(),
    }).await.unwrap();
    store.create_invite(NewChatSessionInvite {
        id: "legacy_invite".into(), org_id: org.clone(), workspace_id: owner.workspace_id.clone(), session_id: "standing_session".into(),
        token_hash: "legacy-invite-token".into(), target_user_id: None, role: SessionRole::Member, approver: false, guest: true,
        created_by_user_id: member.user_id.clone(), expires_at: 100, now: 4,
    }).await.unwrap();
    let (admin, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let admin_task = tokio::spawn(async move { connection.await.unwrap() });
    // A legacy role above its ceiling is capped before the audit writes.
    admin.execute("UPDATE workspace_memberships SET role='viewer' WHERE org_id=$1 AND workspace_id=$2 AND user_id=$3", &[org,&owner.workspace_id,&member.user_id]).await.unwrap();
    let effective = store.effective_member(org, "standing_session", &member.user_id).await.unwrap().unwrap();
    assert_eq!(effective.role, SessionRole::Viewer);
    assert!(!effective.approver);
    assert!(store.resolve_approval(org, "standing_session", "standing_approval", &member.user_id, "approved", approval.revision, 5).await.is_err());
    assert!(matches!(store.accept_invite(org, "legacy-invite-token", &owner.user_id, 5).await, Err(cognia_collab_server::store::StoreError::InvitationUnavailable)));
    assert_eq!(audit_standing(&store, false, 1, 5).await.unwrap().exceeds_ceiling, 1);
    assert_eq!(audit_standing(&store, true, 1, 5).await.unwrap().applied, 1);
    assert!(store.active_run_lease(org, "standing_session", 5).await.unwrap().is_none());
    // A legacy offboard left the capped session row behind.
    admin.execute("DELETE FROM workspace_memberships WHERE org_id=$1 AND user_id=$2", &[org,&member.user_id]).await.unwrap();
    admin.execute("DELETE FROM org_memberships WHERE org_id=$1 AND user_id=$2", &[org,&member.user_id]).await.unwrap();
    assert!(store.visible_session(org, "standing_session", &member.user_id).await.unwrap().is_none());
    assert!(store.list_sessions(org, &member.user_id, None).await.unwrap().is_empty());
    assert!(!store.list_members(org, "standing_session").await.unwrap().iter().any(|m| m.user_id == member.user_id));
    let dry = audit_standing(&store, false, 1, 6).await.unwrap();
    assert_eq!(dry.missing_standing, 1);
    assert_eq!(dry.issues[0].user_id, member.user_id);
    assert_eq!(audit_standing(&store, true, 1, 6).await.unwrap().applied, 1);
    assert!(audit_standing(&store, false, 1, 6).await.unwrap().issues.is_empty());
    drop((admin, store));
    admin_task.await.unwrap();
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn legacy_demotion_fails_lease_on_heartbeat_or_completion_without_audit_cleanup() {
    use cognia_collab_server::chat_store::ChatStore;
    for heartbeat in [true, false] {
        let (database, store, owner, member, _) = standing_fixture().await;
        store.acquire_run_lease(standing_lease(&owner, &member.user_id)).await.unwrap();
        let (admin, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
        let admin_task = tokio::spawn(async move { connection.await.unwrap() });
        admin.execute("UPDATE workspace_memberships SET role='viewer' WHERE org_id=$1 AND workspace_id=$2 AND user_id=$3", &[&owner.org_id,&owner.workspace_id,&member.user_id]).await.unwrap();
        let result = if heartbeat {
            store.heartbeat_run_lease(&owner.org_id, "standing_session", "standing_lease", &member.user_id, "device", "standing-token", 90, 10).await
        } else {
            store.release_run_lease(&owner.org_id, "standing_session", "standing_lease", &member.user_id, "device", "standing-token", 10, "completed").await
        };
        assert!(result.is_err());
        assert_eq!(admin.query_one("SELECT status FROM chat_run_leases WHERE id='standing_lease'", &[]).await.unwrap().get::<_, String>(0), "failed");
        drop((admin, store));
        admin_task.await.unwrap();
        database.cleanup().await;
    }
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn revoked_manager_cannot_mutate_members_or_create_invites_after_authorization_in_postgres() {
    use cognia_collab_server::{chat::{authorize_session_action, SessionAction, SessionRole}, chat_store::{ChatStore, NewChatSessionInvite}, store::StoreError, Store};
    let (database, store, owner, member, guest) = standing_fixture().await;
    let org = &owner.org_id;
    let actor = store.effective_member(org, "standing_session", &member.user_id).await.unwrap().unwrap();
    assert!(authorize_session_action(Some(&actor), SessionAction::ManageMembers, 1).allowed);
    store.offboard_org_member(org, &member.user_id, standing_context(&owner.user_id)).await.unwrap();
    assert!(matches!(store.put_member(org, "standing_session", &owner.workspace_id, &member.user_id, SessionRole::Member, false, true, &member.user_id, 11).await, Err(StoreError::Policy(reason)) if reason == "session member management revoked"));
    assert!(matches!(store.put_member(org, "standing_session", &owner.workspace_id, &guest.user_id, SessionRole::Viewer, false, true, &member.user_id, 11).await, Err(StoreError::Policy(reason)) if reason == "session member management revoked"));
    assert!(matches!(store.put_member(org, "standing_session", &owner.workspace_id, &owner.user_id, SessionRole::Owner, false, false, &member.user_id, 11).await, Err(StoreError::Policy(reason)) if reason == "session member management revoked"));
    assert!(matches!(store.remove_member(org, "standing_session", &guest.user_id, &member.user_id, 11).await, Err(StoreError::Policy(reason)) if reason == "session member management revoked"));
    assert!(matches!(store.create_invite(NewChatSessionInvite {
        id: "revoked-manager-invite".into(), org_id: org.clone(), workspace_id: owner.workspace_id.clone(), session_id: "standing_session".into(),
        token_hash: "revoked-manager-token".into(), target_user_id: None, role: SessionRole::Member, approver: false, guest: true,
        created_by_user_id: member.user_id.clone(), expires_at: 100, now: 11,
    }).await, Err(StoreError::Policy(reason)) if reason == "session member management revoked"));
    assert!(store.effective_member(org, "standing_session", &member.user_id).await.unwrap().is_none());
    assert_eq!(store.effective_member(org, "standing_session", &guest.user_id).await.unwrap().unwrap().role, SessionRole::Member);
    drop(store);
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn actor_role_changes_protect_the_current_owner_inside_the_session_lock_in_postgres() {
    use cognia_collab_server::{chat::SessionRole, chat_store::ChatStore, store::StoreError};
    let (database, store, owner, member, _) = standing_fixture().await;
    let org = &owner.org_id;
    store.put_member(org, "standing_session", &owner.workspace_id, &member.user_id, SessionRole::Owner, true, false, &owner.user_id, 2).await.unwrap();
    assert_eq!(store.effective_member(org, "standing_session", &member.user_id).await.unwrap().unwrap().role, SessionRole::Owner);
    store.put_member(org, "standing_session", &owner.workspace_id, &member.user_id, SessionRole::Maintainer, true, false, &owner.user_id, 3).await.unwrap();
    assert!(matches!(store.put_member(org, "standing_session", &owner.workspace_id, &owner.user_id, SessionRole::Owner, false, false, &member.user_id, 4).await, Err(StoreError::Policy(_))));
    assert!(matches!(store.remove_member(org, "standing_session", &owner.user_id, &member.user_id, 4).await, Err(StoreError::Policy(_))));
    drop(store);
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn writer_creator_keeps_ownership_but_another_manager_cannot_grant_it_in_postgres() {
    use cognia_collab_server::{chat::{SessionRole, SessionStatus}, chat_store::{ChatStore, NewSharedSession}, standing_audit::audit_standing, store::StoreError, Store};
    use cognia_tenant_auth::WorkspaceRole;
    let (database, store, owner, member, _) = standing_fixture().await;
    let org = &owner.org_id;
    assert!(store.set_workspace_member(org, &owner.workspace_id, &member.user_id, WorkspaceRole::Member, standing_context(&owner.user_id)).await.unwrap().is_empty());
    assert!(matches!(store.put_member(org, "standing_session", &owner.workspace_id, &member.user_id, SessionRole::Owner, true, false, &owner.user_id, 3).await, Err(StoreError::Policy(reason)) if reason == "session role exceeds grant ceiling"));
    store.create_session(NewSharedSession {
        isolation_scope: cognia_collab_server::chat::SessionIsolationScope::WorkspaceShared,
        id: "writer-created".into(), org_id: org.clone(), workspace_id: owner.workspace_id.clone(), title: "Writer import".into(),
        status: SessionStatus::Importing, created_by_user_id: member.user_id.clone(), now: 3, operation_id: "writer-created-op".into(),
    }).await.unwrap();
    assert_eq!(store.effective_member(org, "writer-created", &member.user_id).await.unwrap().unwrap().role, SessionRole::Owner);
    assert!(audit_standing(&store, false, 1, 4).await.unwrap().issues.is_empty());
    drop(store);
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn offboarding_fences_incoming_invites_but_preserves_external_guests_and_new_tokens_in_postgres() {
    use cognia_collab_server::{chat::SessionRole, chat_store::{ChatStore, NewChatSessionInvite}, store::StoreError, Store};
    let (database, store, owner, member, _) = standing_fixture().await;
    let external = bootstrap("incoming_external");
    store.bootstrap_operator(&external).await.unwrap();
    let org = &owner.org_id;
    let invite = |id: &str, target: Option<&str>, now| NewChatSessionInvite {
        id: id.into(), org_id: org.clone(), workspace_id: owner.workspace_id.clone(), session_id: "standing_session".into(),
        token_hash: id.into(), target_user_id: target.map(str::to_owned), role: SessionRole::Member, approver: false, guest: true,
        created_by_user_id: owner.user_id.clone(), expires_at: 100, now,
    };
    for input in [invite("targeted", Some(&member.user_id), 3), invite("token", None, 3), invite("same-time", None, 10)] {
        store.create_invite(input).await.unwrap();
    }
    store.offboard_org_member(org, &member.user_id, standing_context(&owner.user_id)).await.unwrap();
    assert_eq!(store.list_invites(org, "standing_session", 11).await.unwrap().iter().find(|i| i.id == "targeted").unwrap().status, "revoked");
    assert!(matches!(store.accept_targeted_invite(org, "targeted", &member.user_id, 11).await, Err(StoreError::InvitationUnavailable)));
    for token in ["targeted", "token", "same-time"] {
        assert!(matches!(store.accept_invite(org, token, &member.user_id, 11).await, Err(StoreError::InvitationUnavailable)));
    }
    assert!(store.effective_member(org, "standing_session", &member.user_id).await.unwrap().is_none());
    assert!(store.accept_invite(org, "token", &external.user_id, 11).await.unwrap().1.guest);
    store.create_invite(invite("new-token", None, 11)).await.unwrap();
    assert!(store.accept_invite(org, "new-token", &member.user_id, 12).await.unwrap().1.guest);
    drop(store);
    database.cleanup().await;
}

async fn standing_file_host(store: &PgStore, scope: &OperatorBootstrap, registrant: &str) {
    use cognia_collab_server::{chat::SessionRole, session_files::{FileGrant, FileHost, GrantPath, SessionFileStore}};
    store.put_host(FileHost {
        org_id: scope.org_id.clone(), workspace_id: scope.workspace_id.clone(), session_id: "standing_session".into(),
        registered_by: registrant.into(), host_token_hash: "f".repeat(64), host_label: "Standing host".into(), registered_at: 3, last_seen_at: None,
    }).await.unwrap();
    store.put_grant(FileGrant {
        id: "standing_files".into(), org_id: scope.org_id.clone(), workspace_id: scope.workspace_id.clone(), session_id: "standing_session".into(),
        label: None, user_ids: None, min_role: SessionRole::Viewer, permissions: vec!["read".into(), "write".into()],
        paths: vec![GrantPath { path: "/workspace".into(), is_dir: true }], status: "active".into(), expires_at: 100_000,
        revoked_at: None, policy_revision: 1, created_by: registrant.into(), created_at: 3, updated_at: 3,
    }).await.unwrap();
}

fn standing_file_request(scope: &OperatorBootstrap, id: &str, requester: &str, op: cognia_collab_server::session_files::FileOp,
    status: cognia_collab_server::session_files::RequestStatus) -> cognia_collab_server::session_files::FileRequest {
    use cognia_collab_server::{chat::SessionRole, session_files::{FileRequest, REQUEST_WAIT_MS}};
    FileRequest {
        id: id.into(), org_id: scope.org_id.clone(), workspace_id: scope.workspace_id.clone(), session_id: "standing_session".into(),
        grant_id: "standing_files".into(), requester_user_id: requester.into(), requester_role: SessionRole::Maintainer,
        op, path: "/workspace/a.txt".into(), dest_path: None, upload: None, status, result: None, result_object: None, staged_result_key: None, error: None,
        created_at: 4, claimed_at: None, completed_at: None, expires_at: 4 + REQUEST_WAIT_MS,
    }
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn requester_file_work_is_revoked_on_offboard_removal_and_demotion_in_postgres() {
    use cognia_collab_server::{chat::SessionRole, session_files::{FileOp, RequestStatus, SessionFileStore}, Store};
    use cognia_tenant_auth::WorkspaceRole;
    for change in ["offboard", "remove", "viewer"] {
        let (database, store, owner, member, guest) = standing_fixture().await;
        let org = &owner.org_id;
        standing_file_host(&store, &owner, &owner.user_id).await;
        for (id, op, status) in [("read", FileOp::Read, RequestStatus::Pending), ("write", FileOp::Write, RequestStatus::Pending),
            ("upload", FileOp::Write, RequestStatus::AwaitingUpload), ("claimed", FileOp::Write, RequestStatus::Claimed)] {
            store.create_request(standing_file_request(&owner, id, &member.user_id, op, status)).await.unwrap();
        }
        store.create_request(standing_file_request(&owner, "guest", &guest.user_id, FileOp::Read, RequestStatus::Pending)).await.unwrap();
        match change {
            "offboard" => { store.offboard_org_member(org, &member.user_id, standing_context(&owner.user_id)).await.unwrap(); }
            "remove" => { store.remove_workspace_member(org, &owner.workspace_id, &member.user_id, standing_context(&owner.user_id)).await.unwrap(); }
            _ => { store.set_workspace_member(org, &owner.workspace_id, &member.user_id, WorkspaceRole::Viewer, standing_context(&owner.user_id)).await.unwrap(); }
        }
        for id in ["read", "write", "upload"] {
            let request = store.request(org, "standing_session", id).await.unwrap().unwrap();
            if change == "viewer" && id == "read" { assert_eq!(request.status, RequestStatus::Pending); }
            else {
                assert_eq!(request.status, RequestStatus::Failed);
                assert_eq!(request.error.as_deref(), Some("revoked"));
            }
        }
        assert_eq!(store.request(org, "standing_session", "claimed").await.unwrap().unwrap().status, RequestStatus::Claimed);
        let guest_request = store.claim_next(org, "standing_session", &"f".repeat(64), 11).await.unwrap().unwrap();
        assert_eq!(guest_request.id, "guest", "other people's changes never revoke a Guest");
        if change == "viewer" {
            let read = store.claim_next(org, "standing_session", &"f".repeat(64), 11).await.unwrap().unwrap();
            assert_eq!(read.id, "read");
            assert_eq!(read.requester_role, SessionRole::Viewer);
        } else { assert!(store.claim_next(org, "standing_session", &"f".repeat(64), 11).await.unwrap().is_none()); }
        drop(store);
        database.cleanup().await;
    }
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn claim_rechecks_legacy_requesters_and_skips_revoked_file_work_in_postgres() {
    use cognia_collab_server::session_files::{FileOp, RequestStatus, SessionFileStore};
    let (database, store, owner, member, guest) = standing_fixture().await;
    let org = &owner.org_id;
    standing_file_host(&store, &owner, &owner.user_id).await;
    for (id, user, op) in [("a-read", &member.user_id, FileOp::Read), ("b-write", &member.user_id, FileOp::Write), ("c-guest", &guest.user_id, FileOp::Read)] {
        store.create_request(standing_file_request(&owner, id, user, op, RequestStatus::Pending)).await.unwrap();
    }
    let (admin, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let admin_task = tokio::spawn(async move { connection.await.unwrap() });
    admin.execute("DELETE FROM workspace_memberships WHERE org_id=$1 AND user_id=$2", &[org, &member.user_id]).await.unwrap();
    assert_eq!(store.claim_next(org, "standing_session", &"f".repeat(64), 11).await.unwrap().unwrap().id, "c-guest");
    for id in ["a-read", "b-write"] {
        let request = store.request(org, "standing_session", id).await.unwrap().unwrap();
        assert_eq!(request.status, RequestStatus::Failed);
        assert_eq!(request.error.as_deref(), Some("revoked"));
    }
    drop((admin, store));
    admin_task.await.unwrap();
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn cached_host_claims_are_fenced_and_unclaimed_work_fails_in_postgres() {
    use cognia_collab_server::session_files::{FileOp, RequestStatus, SessionFileStore};
    use cognia_collab_server::Store;
    use cognia_tenant_auth::WorkspaceRole;
    for change in ["offboard", "viewer", "legacy"] {
        let (database, store, owner, member, _) = standing_fixture().await;
        let org = &owner.org_id;
        standing_file_host(&store, &owner, &member.user_id).await;
        let cached_host = store.host(org, "standing_session").await.unwrap().unwrap();
        assert!(store.claim_next(org, "standing_session", &cached_host.host_token_hash, 5).await.unwrap().is_none());
        for (id, status) in [("pending", RequestStatus::Pending), ("upload", RequestStatus::AwaitingUpload), ("claimed", RequestStatus::Claimed)] {
            store.create_request(standing_file_request(&owner, id, &owner.user_id, FileOp::Read, status)).await.unwrap();
        }
        if change == "offboard" { store.offboard_org_member(org, &member.user_id, standing_context(&owner.user_id)).await.unwrap(); }
        else if change == "viewer" { store.set_workspace_member(org, &owner.workspace_id, &member.user_id, WorkspaceRole::Viewer, standing_context(&owner.user_id)).await.unwrap(); }
        else {
            let (admin, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
            let task = tokio::spawn(async move { connection.await.unwrap() });
            admin.execute("DELETE FROM workspace_memberships WHERE org_id=$1 AND user_id=$2", &[org, &member.user_id]).await.unwrap();
            drop(admin);
            task.await.unwrap();
        }
        assert!(store.claim_next(org, "standing_session", &cached_host.host_token_hash, 11).await.unwrap().is_none());
        assert!(store.host(org, "standing_session").await.unwrap().is_none());
        assert_eq!(store.grant(org, "standing_session", "standing_files").await.unwrap().unwrap().status, "revoked");
        for id in ["pending", "upload"] {
            let request = store.request(org, "standing_session", id).await.unwrap().unwrap();
            assert_eq!(request.status, RequestStatus::Failed);
            assert_eq!(request.error.as_deref(), Some("revoked"));
        }
        assert_eq!(store.request(org, "standing_session", "claimed").await.unwrap().unwrap().status, RequestStatus::Claimed);
        // Equivalent to a long poll waking with work after offboarding committed.
        store.create_request(standing_file_request(&owner, "late", &owner.user_id, FileOp::Read, RequestStatus::Pending)).await.unwrap();
        assert!(store.claim_next(org, "standing_session", &cached_host.host_token_hash, 12).await.unwrap().is_none());
        drop(store);
        database.cleanup().await;
    }
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn invite_acceptance_waiting_behind_offboarding_cannot_recreate_a_guest_in_postgres() {
    use std::{sync::Arc, time::Duration};
    use cognia_collab_server::{chat::SessionRole, chat_store::{ChatStore, NewChatSessionInvite}, store::StoreError, Store};
    let (database, store, owner, member, _) = standing_fixture().await;
    let store = Arc::new(store);
    // No session row for this acceptor: session-only locking cannot serialize
    // an untargeted acceptance with offboarding's membership inventory.
    store.remove_member(&owner.org_id, "standing_session", &member.user_id, &owner.user_id, 3).await.unwrap();
    store.create_invite(NewChatSessionInvite {
        id: "racing-incoming".into(), org_id: owner.org_id.clone(), workspace_id: owner.workspace_id.clone(), session_id: "standing_session".into(),
        token_hash: "racing-incoming".into(), target_user_id: None, role: SessionRole::Member, approver: false, guest: true,
        created_by_user_id: owner.user_id.clone(), expires_at: 100, now: 4,
    }).await.unwrap();
    let (admin, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let admin_task = tokio::spawn(async move { connection.await.unwrap() });
    admin.query_one("SELECT pg_advisory_lock_shared(hashtextextended('cognia.collab.invite-standing:' || $1::text, 0))", &[&owner.org_id]).await.unwrap();
    let offboard = {
        let store = store.clone();
        let org = owner.org_id.clone();
        let user = member.user_id.clone();
        let context = standing_context(&owner.user_id);
        tokio::spawn(async move { store.offboard_org_member(&org, &user, context).await })
    };
    let wait_for_blocked = |expected| {
        let admin = &admin;
        let name = &database.name;
        async move {
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    let waiting: i64 = admin.query_one("SELECT count(*) FROM pg_stat_activity WHERE application_name=$1 AND wait_event='advisory'", &[name]).await.unwrap().get(0);
                    if waiting == expected { break; }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }).await.expect("operations must reach the standing barrier");
        }
    };
    wait_for_blocked(1).await;
    let accept = {
        let store = store.clone();
        let org = owner.org_id.clone();
        let user = member.user_id.clone();
        tokio::spawn(async move { store.accept_invite(&org, "racing-incoming", &user, 11).await })
    };
    wait_for_blocked(2).await;
    admin.query_one("SELECT pg_advisory_unlock_shared(hashtextextended('cognia.collab.invite-standing:' || $1::text, 0))", &[&owner.org_id]).await.unwrap();
    tokio::time::timeout(Duration::from_secs(10), offboard).await.unwrap().unwrap().unwrap();
    assert!(matches!(tokio::time::timeout(Duration::from_secs(10), accept).await.unwrap().unwrap(), Err(StoreError::InvitationUnavailable)));
    assert!(store.effective_member(&owner.org_id, "standing_session", &member.user_id).await.unwrap().is_none());
    drop((admin, store));
    admin_task.await.unwrap();
    database.cleanup().await;
}

fn rollout_policy() -> cognia_collab_server::rollout::FeaturePolicy {
    cognia_collab_server::rollout::validate_document(r#"{
        "feature_key":"shared-chat", "schema_version":1, "revision":0,
        "phase":"general", "kill":false, "allow_org_ids":[], "deny_org_ids":[],
        "deny_workspace_ids":[], "percentage_basis_points":0, "cohort_salt":"s1",
        "hash_version":1, "minimum_contract_version":1, "requires":[]
    }"#).unwrap()
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance with role creation privileges"]
async fn rollout_minimal_operator_cas_replay_and_atomic_audit() {
    use cognia_collab_server::{rollout::{FeatureKey, Phase}, store::StoreError};
    let database = TestDatabase::create().await;
    let missing = PgStore::connect_rollout(&database.url, 2).await.err().unwrap();
    assert!(missing.to_string().contains("run the server once to migrate"));
    let migrator = PgStore::connect_admin(&database.url, 2).await.unwrap();
    let (admin, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let admin_task = tokio::spawn(async move { connection.await.unwrap() });
    let role = format!("rollout_{}", uuid::Uuid::new_v4().simple());
    admin.batch_execute(&format!(
        "CREATE ROLE {role} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD 'synthetic'; \
         GRANT USAGE ON SCHEMA public TO {role}; \
         GRANT SELECT, INSERT, UPDATE ON deployment_feature_policies TO {role}; \
         GRANT SELECT, INSERT ON deployment_feature_policy_audit TO {role};"
    )).await.unwrap();
    let url = format!("{}&user={role}&password=synthetic", database.url);
    assert!(PgStore::connect_operator(&url, 2).await.is_err());
    let store = PgStore::connect_rollout(&url, 2).await.unwrap();
    let principal = store.rollout_principal().await.unwrap();
    assert_eq!(principal, role);
    assert!(store.feature_policies().await.unwrap().is_empty());
    let p = rollout_policy();
    let first = store.apply_feature_policy(p.clone(), 0, "first", "launch", &principal).await.unwrap();
    assert_eq!(first.revision, 1);
    assert!(matches!(store.apply_feature_policy(p.clone(), 0, "stale", "launch", &principal).await, Err(StoreError::Conflict(_))));
    assert_eq!(store.apply_feature_policy(p.clone(), 0, "first", "launch", &principal).await.unwrap(), first);
    let mut next = p.clone();
    next.phase = Phase::Paused;
    assert!(matches!(store.apply_feature_policy(next.clone(), 0, "first", "launch", &principal).await, Err(StoreError::Conflict(_))));
    assert!(matches!(store.apply_feature_policy(p.clone(), 0, "first", "other reason", &principal).await, Err(StoreError::Conflict(_))));
    next.revision = 1;
    let second = store.apply_feature_policy(next.clone(), 1, "second", "pause", &principal).await.unwrap();
    assert_eq!(second.revision, 2);
    assert_eq!(store.apply_feature_policy(p.clone(), 0, "first", "launch", &principal).await.unwrap(), first);
    let audit = admin.query_one(
        "SELECT old_revision, new_revision, principal, reason, summary, document FROM deployment_feature_policy_audit WHERE operation_id='second'", &[],
    ).await.unwrap();
    assert_eq!(audit.get::<_, i64>(0), 1);
    assert_eq!(audit.get::<_, i64>(1), 2);
    assert_eq!(audit.get::<_, String>(2), principal);
    assert_eq!(audit.get::<_, String>(3), "pause");
    let summary: serde_json::Value = audit.get(4);
    assert_eq!(summary["changed_fields"], serde_json::json!(["phase", "revision"]));
    assert!(summary.to_string().len() <= 4096);
    assert_eq!(audit.get::<_, serde_json::Value>(5), serde_json::json!(second));
    // Make only the second write (the audit insert) fail. The policy upsert
    // must roll back, and the operation id must remain available for a retry.
    admin.batch_execute("ALTER TABLE deployment_feature_policy_audit ADD CONSTRAINT injected_audit_failure CHECK (reason <> 'fail audit')").await.unwrap();
    assert!(matches!(store.apply_feature_policy(p.clone(), 2, "atomic", "fail audit", &principal).await, Err(StoreError::Database(_))));
    assert_eq!(store.feature_policy(FeatureKey::SharedChat).await.unwrap(), Some(second.clone()));
    assert_eq!(admin.query_one("SELECT count(*) FROM deployment_feature_policy_audit", &[]).await.unwrap().get::<_, i64>(0), 2);
    let third = store.apply_feature_policy(p.clone(), 2, "atomic", "retry audit", &principal).await.unwrap();
    assert_eq!(third.revision, 3);
    assert_eq!(store.feature_policies().await.unwrap(), vec![third]);
    let mut changed_feature = p.clone();
    changed_feature.feature_key = FeatureKey::EnvironmentBinding;
    assert!(matches!(store.apply_feature_policy(changed_feature, 0, "first", "launch", &principal).await, Err(StoreError::Conflict(_))));
    // Concurrent retries of one operation produce only one audit record.
    let (replay_a, replay_b) = tokio::join!(
        store.apply_feature_policy(p.clone(), 0, "first", "launch", &principal),
        store.apply_feature_policy(p.clone(), 0, "first", "launch", &principal),
    );
    assert_eq!(replay_a.unwrap(), first);
    assert_eq!(replay_b.unwrap(), first);
    // Simultaneous first applies serialize absent rows as well as existing rows.
    let mut another = p.clone();
    another.feature_key = FeatureKey::OrgGovernance;
    let (a, b) = tokio::join!(
        store.apply_feature_policy(another.clone(), 0, "race-a", "race", &principal),
        store.apply_feature_policy(another, 0, "race-b", "race", &principal),
    );
    assert!(matches!((&a, &b), (Ok(_), Err(StoreError::Conflict(_))) | (Err(StoreError::Conflict(_)), Ok(_))));
    assert_eq!(admin.query_one("SELECT count(*) FROM deployment_feature_policy_audit", &[]).await.unwrap().get::<_, i64>(0), 4);
    // Even the table owner cannot accidentally mutate historical audit rows.
    let error = admin.batch_execute("UPDATE deployment_feature_policy_audit SET reason='rewrite'").await.unwrap_err();
    assert_eq!(error.as_db_error().unwrap().message(), "deployment_feature_policy_audit is append-only");
    assert!(admin.batch_execute("TRUNCATE deployment_feature_policy_audit").await.is_err());
    drop((store, migrator, admin));
    admin_task.await.unwrap();
    database.cleanup_with_role(Some(&role)).await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance with role creation privileges"]
async fn rollout_app_tables_remain_select_only_after_every_boot() {
    let database = TestDatabase::create().await;
    let role = format!("rollout_app_{}", uuid::Uuid::new_v4().simple());
    let app_url = format!("{}&user={role}&password=synthetic", database.url);
    let (admin, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let admin_task = tokio::spawn(async move { connection.await.unwrap() });
    for boot in 0..2 {
        let store = PgStore::connect_with_options(&app_url, 2, PgConnectOptions {
            migration_database_url: Some(&database.url), app_db_role: Some(&role),
            app_db_password: Some("synthetic"), ..PgConnectOptions::default()
        }).await.unwrap();
        assert!(store.feature_policies().await.unwrap().is_empty());
        let (app, connection) = tokio_postgres::connect(&app_url, NoTls).await.unwrap();
        let task = tokio::spawn(async move { connection.await.unwrap() });
        for table in ["deployment_feature_policies", "deployment_feature_policy_audit"] {
            app.query(&format!("SELECT * FROM {table}"), &[]).await.unwrap();
            let rls: bool = admin.query_one("SELECT relrowsecurity FROM pg_class WHERE oid=$1::text::regclass", &[&table]).await.unwrap().get(0);
            assert!(!rls);
            for query in [
                format!("INSERT INTO {table} (feature_key) VALUES ('shared-chat')"),
                format!("UPDATE {table} SET reason='forbidden'"),
                format!("DELETE FROM {table}"), format!("TRUNCATE {table}"),
            ] {
                let error = app.batch_execute(&query).await.unwrap_err();
                assert_eq!(error.code(), Some(&tokio_postgres::error::SqlState::INSUFFICIENT_PRIVILEGE));
                assert!(error.as_db_error().unwrap().message().contains("permission denied"));
            }
        }
        drop((app, store));
        task.await.unwrap();
        if boot == 0 {
            // Simulate a stray grant between boots; migrations must remove it.
            admin.batch_execute(&format!("GRANT ALL ON deployment_feature_policies, deployment_feature_policy_audit TO {role}")).await.unwrap();
        }
    }
    drop(admin);
    admin_task.await.unwrap();
    database.cleanup_with_role(Some(&role)).await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance with a superuser admin URL"]
async fn ownership_transfer_racing_offboard_has_one_winner_and_never_zero_owners() {
    use cognia_tenant_auth::OrgRole;
    use cognia_collab_server::store::StoreError;
    use std::time::Duration;
    let (database, store, owner, member, other_owner) = standing_fixture().await;
    let org = &owner.org_id;
    store.set_org_member(org, &other_owner.user_id, OrgRole::Owner, standing_context(&owner.user_id)).await.unwrap();
    let transfer = store.transfer_org_ownership(org, &member.user_id, OrgRole::Member, standing_context(&owner.user_id));
    let mut offboard_context = standing_context(&other_owner.user_id);
    offboard_context.source["expectedTargetOrgRole"] = serde_json::json!("owner");
    let offboard = store.offboard_org_member(org, &owner.user_id, offboard_context);
    let (transfer, offboard) = tokio::time::timeout(Duration::from_secs(10), async { tokio::join!(transfer, offboard) }).await.expect("no membership-lock deadlock");
    assert_eq!(usize::from(transfer.is_ok()) + usize::from(offboard.is_ok()), 1, "transfer={transfer:?}, offboard={offboard:?}");
    let caller_role = store.membership(org, &owner.user_id, None).await.unwrap().org_role;
    let target_role = store.membership(org, &member.user_id, None).await.unwrap().org_role;
    let remaining_owner = store.membership(org, &other_owner.user_id, None).await.unwrap().org_role;
    assert_eq!(remaining_owner, Some(OrgRole::Owner));
    if transfer.is_ok() {
        assert_eq!(caller_role, Some(OrgRole::Member));
        assert_eq!(target_role, Some(OrgRole::Owner));
        assert!(matches!(offboard, Err(StoreError::OwnershipConflict)));
    } else {
        assert!(matches!(transfer, Err(StoreError::OwnershipConflict)));
        assert!(caller_role.is_none());
        assert_eq!(target_role, Some(OrgRole::Member));
    }
    drop(store);
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance with a superuser admin URL"]
async fn membership_mutations_recheck_actor_and_target_after_the_standing_barrier() {
    use std::{sync::Arc, time::Duration};
    use cognia_collab_server::store::StoreError;
    use cognia_tenant_auth::{OrgRole, WorkspaceRole};
    for (mutation, changed) in [
        ("patch", "target-promoted"), ("delete", "target-promoted"),
        ("patch", "actor-demoted"), ("delete", "actor-offboarded"),
        ("workspace-set", "actor-demoted"), ("workspace-remove", "actor-offboarded"),
        ("workspace-set", "workspace-target-promoted"), ("workspace-remove", "workspace-target-promoted"),
    ] {
        let (database, store, owner, target, carol) = standing_fixture().await;
        store.set_org_member(&owner.org_id, &carol.user_id, OrgRole::Owner, standing_context(&owner.user_id)).await.unwrap();
        let mut dave = bootstrap("standing_dave");
        dave.org_id = owner.org_id.clone();
        dave.logto_organization_id = owner.logto_organization_id.clone();
        dave.workspace_id = owner.workspace_id.clone();
        store.bootstrap_operator(&dave).await.unwrap();
        let workspace_target = changed == "workspace-target-promoted";
        store.set_org_member(&owner.org_id, &dave.user_id, if workspace_target { OrgRole::Member } else { OrgRole::Admin }, standing_context(&owner.user_id)).await.unwrap();
        store.set_workspace_member(&owner.org_id, &owner.workspace_id, &dave.user_id, if workspace_target { WorkspaceRole::Maintainer } else { WorkspaceRole::Viewer }, standing_context(&owner.user_id)).await.unwrap();
        if workspace_target {
            store.set_workspace_member(&owner.org_id, &owner.workspace_id, &target.user_id, WorkspaceRole::Member, standing_context(&owner.user_id)).await.unwrap();
        }
        // Snapshot authorization happens before either mutation is allowed to
        // take the standing barrier. The next operation invalidates it first.
        let before = store.membership(&owner.org_id, &dave.user_id, Some(&owner.workspace_id)).await.unwrap();
        assert_eq!(before.org_role, Some(if workspace_target { OrgRole::Member } else { OrgRole::Admin }));
        assert_eq!(store.membership(&owner.org_id, &target.user_id, None).await.unwrap().org_role, Some(OrgRole::Member));
        let store = Arc::new(store);
        let (gate, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
        let gate_task = tokio::spawn(async move { connection.await.unwrap() });
        gate.query_one("SELECT pg_advisory_lock_shared(hashtextextended('cognia.collab.invite-standing:' || $1::text, 0))", &[&owner.org_id]).await.unwrap();
        let wait_for_blocked = |expected| {
            let gate = &gate;
            let name = &database.name;
            async move {
                tokio::time::timeout(Duration::from_secs(10), async {
                    loop {
                        let waiting: i64 = gate.query_one("SELECT count(*) FROM pg_stat_activity WHERE application_name=$1 AND wait_event='advisory'", &[name]).await.unwrap().get(0);
                        if waiting == expected { break; }
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                }).await.expect("mutation must wait on the membership standing barrier");
            }
        };
        let invalidate = {
            let store = store.clone(); let owner = owner.clone(); let target = target.clone(); let dave = dave.clone();
            tokio::spawn(async move {
                let context = standing_context(&owner.user_id);
                match changed {
                    "target-promoted" => store.transfer_org_ownership(&owner.org_id, &target.user_id, OrgRole::Member, context).await,
                    "actor-demoted" => store.set_org_member(&owner.org_id, &dave.user_id, OrgRole::Member, context).await,
                    "actor-offboarded" => store.offboard_org_member(&owner.org_id, &dave.user_id, context).await,
                    _ => store.set_workspace_member(&owner.org_id, &owner.workspace_id, &target.user_id, WorkspaceRole::Maintainer, context).await,
                }
            })
        };
        wait_for_blocked(1).await;
        let stale = {
            let store = store.clone(); let owner = owner.clone(); let target = target.clone(); let dave = dave.clone();
            tokio::spawn(async move {
                let context = standing_context(&dave.user_id);
                match mutation {
                    "patch" => store.set_org_member(&owner.org_id, &target.user_id, OrgRole::Member, context).await,
                    "delete" => store.offboard_org_member(&owner.org_id, &target.user_id, context).await,
                    "workspace-set" => store.set_workspace_member(&owner.org_id, &owner.workspace_id, &target.user_id, WorkspaceRole::Viewer, context).await,
                    _ => store.remove_workspace_member(&owner.org_id, &owner.workspace_id, &target.user_id, context).await,
                }
            })
        };
        wait_for_blocked(2).await;
        gate.query_one("SELECT pg_advisory_unlock_shared(hashtextextended('cognia.collab.invite-standing:' || $1::text, 0))", &[&owner.org_id]).await.unwrap();
        tokio::time::timeout(Duration::from_secs(10), invalidate).await.unwrap().unwrap().unwrap();
        let result = tokio::time::timeout(Duration::from_secs(10), stale).await.unwrap().unwrap();
        assert!(matches!(result, Err(StoreError::Forbidden)), "{mutation}/{changed}: {result:?}");
        assert_eq!(store.membership(&owner.org_id, &target.user_id, None).await.unwrap().org_role,
            Some(if changed == "target-promoted" { OrgRole::Owner } else { OrgRole::Member }));
        assert_eq!(store.membership(&owner.org_id, &target.user_id, Some(&owner.workspace_id)).await.unwrap().workspace_role, Some(WorkspaceRole::Maintainer));
        drop((gate, store));
        gate_task.await.unwrap();
        database.cleanup().await;
    }
}

fn admission_policy(key: cognia_collab_server::rollout::FeatureKey) -> cognia_collab_server::rollout::FeaturePolicy {
    use cognia_collab_server::rollout::{FeaturePolicy, Phase};
    FeaturePolicy {
        feature_key: key, schema_version: 1, revision: 0, phase: Phase::General, kill: false,
        allow_org_ids: vec![], deny_org_ids: vec![], deny_workspace_ids: vec![], percentage_basis_points: 10000,
        cohort_key: None, cohort_salt: "test".into(), hash_version: 1, minimum_contract_version: 2, requires: vec![],
    }
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn queue_claim_reads_committed_policy_after_waiting_on_session_lock_and_kill_refuses_claim() {
    use cognia_collab_server::{chat_store::{ChatStore, NewChatRunQueueItem}, rollout::{FeatureKey, FeatureReason, Phase}, store::StoreError};
    let (database, store, owner, _, _) = standing_fixture().await;
    let store = std::sync::Arc::new(store);
    store.enqueue_run_input(NewChatRunQueueItem {
        id: "admission_queue".into(), org_id: owner.org_id.clone(), workspace_id: owner.workspace_id.clone(),
        session_id: "standing_session".into(), requested_by_user_id: owner.user_id.clone(),
        payload: serde_json::json!({"messageId":"m"}), now: 2, operation_id: "admission_queue".into(),
    }).await.unwrap();
    let (mut locker, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let task = tokio::spawn(async move { connection.await.unwrap() });
    let tx = locker.transaction().await.unwrap();
    tx.query_one("SELECT id FROM chat_sessions WHERE org_id=$1 AND id='standing_session' FOR UPDATE", &[&owner.org_id]).await.unwrap();
    let claimant = store.clone();
    let lease = standing_lease(&owner, &owner.user_id);
    let claim = tokio::spawn(async move { claimant.claim_run_queue(lease, "admission_queue", false).await });
    // Observe a real lock wait, rather than relying on a scheduler delay.
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            tx.batch_execute("SELECT pg_stat_clear_snapshot()").await.unwrap();
            let waiting: bool = tx.query_one(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock' AND query LIKE '%chat_sessions%')", &[],
            ).await.unwrap().get(0);
            if waiting { break; }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }).await.expect("claim must be blocked on the held session lock");
    let mut policy = admission_policy(FeatureKey::SharedChatExecution);
    policy.phase = Phase::Paused;
    store.apply_feature_policy(policy.clone(), 0, "pause-during-claim", "test", "operator").await.unwrap();
    tx.commit().await.unwrap();
    let error = tokio::time::timeout(std::time::Duration::from_secs(5), claim).await.unwrap().unwrap().unwrap_err();
    assert!(matches!(error, StoreError::FeatureUnavailable(d) if d.reason == Some(FeatureReason::FeaturePaused)));
    assert_eq!(store.list_run_queue(&owner.org_id, "standing_session").await.unwrap()[0].status, "queued");
    policy.kill = true;
    store.apply_feature_policy(policy, 1, "kill-queue", "test", "operator").await.unwrap();
    let error = store.claim_run_queue(standing_lease(&owner, &owner.user_id), "admission_queue", false).await.unwrap_err();
    assert!(matches!(error, StoreError::FeatureUnavailable(d) if d.reason == Some(FeatureReason::FeatureKilled)));
    drop(locker);
    task.await.unwrap();
    drop(store);
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn chat_and_canvas_contracts_are_pinned_and_old_clients_can_read_but_cannot_mutate() {
    use std::{sync::Arc, time::Duration};
    use axum::{body::{Body, to_bytes}, http::{Request, StatusCode}};
    use tower::ServiceExt;
    use cognia_collab_server::{AppState, router, chat_store::ChatStore, canvas_store::{CanvasStore, NewCanvasDocument}};
    use cognia_tenant_auth::{grant::{GrantSigner, GrantClaims}, oidc::TestAuthenticator, UserId, OrgId};
    let (database, store, owner, _, _) = standing_fixture().await;
    let store = std::sync::Arc::new(store);
    let session = store.admin_session(&owner.org_id, "standing_session").await.unwrap();
    assert_eq!(session.contract_version, 2);
    let document = store.create_document(NewCanvasDocument {
        id: "pinned_canvas".into(), org_id: owner.org_id.clone(), workspace_id: owner.workspace_id.clone(),
        title: "Pinned".into(), language: "text".into(), created_by_user_id: owner.user_id.clone(), created_at: 1, operation_id: "pinned_canvas".into(),
    }).await.unwrap();
    assert_eq!(document.contract_version, 2);
    let (admin, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let task = tokio::spawn(async move { connection.await.unwrap() });
    admin.batch_execute("UPDATE chat_sessions SET contract_version=3 WHERE id='standing_session'; UPDATE canvas_documents SET contract_version=3 WHERE id='pinned_canvas'").await.unwrap();
    let signer = GrantSigner::new(&[9;32]).unwrap();
    let claims = GrantClaims::issue(UserId::parse(&owner.user_id).unwrap(), OrgId::parse(&owner.org_id).unwrap(), None, Duration::from_secs(300)).unwrap();
    let bearer = format!("Bearer {}", signer.sign(&claims).unwrap());
    let state = AppState::new(store.clone(), signer, Arc::new(TestAuthenticator))
        .with_chat_store(store.clone()).with_canvas_store(store.clone());
    for (path, feature) in [("chat-sessions/standing_session", "shared-chat"), ("canvas-documents/pinned_canvas", "canvas-collaboration")] {
        for (method, protocol, expected) in [("GET", 2, StatusCode::OK), ("PATCH", 2, StatusCode::FORBIDDEN), ("PATCH", 3, StatusCode::OK)] {
            let body = serde_json::json!({"title":"Edited", "operationId":"edit", "baseRevision":1});
            let response = router(state.clone()).oneshot(Request::builder().method(method).uri(format!("/v1/orgs/{}/{path}",owner.org_id))
                .header("authorization", &bearer).header("x-cognia-collab-protocol", protocol).header("content-type", "application/json")
                .body(Body::from(body.to_string())).unwrap()).await.unwrap();
            let status = response.status();
            let body: serde_json::Value = serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
            assert_eq!(status, expected, "{method} {path}: {body}");
            if status == StatusCode::FORBIDDEN {
                assert_eq!(body, serde_json::json!({"error":"feature_unavailable", "feature":feature, "state":"existing-only", "reason":"client_contract_unsupported"}));
            } else { assert_eq!(body["contractVersion"], 3); }
        }
    }
    drop((admin, state, store));
    task.await.unwrap();
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn admission_reads_root_and_transitive_prerequisites_in_one_statement_snapshot() {
    use cognia_collab_server::{chat_store::{ChatStore, NewChatRunQueueItem}, rollout::{FeatureKey, FeatureReason, Phase}, store::StoreError};
    let (database, store, owner, _, _) = standing_fixture().await;
    let store = std::sync::Arc::new(store);
    store.enqueue_run_input(NewChatRunQueueItem {
        id:"snapshot_queue".into(),org_id:owner.org_id.clone(),workspace_id:owner.workspace_id.clone(),session_id:"standing_session".into(),
        requested_by_user_id:owner.user_id.clone(),payload:serde_json::json!({}),now:2,operation_id:"snapshot_queue".into(),
    }).await.unwrap();
    let mut root = admission_policy(FeatureKey::SharedChatExecution);
    root.requires = vec![FeatureKey::SharedChat];
    let mut middle = admission_policy(FeatureKey::SharedChat);
    middle.requires = vec![FeatureKey::CanvasCollaboration];
    let mut leaf = admission_policy(FeatureKey::CanvasCollaboration);
    leaf.phase = Phase::Paused;
    for policy in [root, middle, leaf] {
        let operation = policy.feature_key.as_str();
        store.apply_feature_policy(policy,0,operation,"test","operator").await.unwrap();
    }
    let (admin, connection) = tokio_postgres::connect(&database.url,NoTls).await.unwrap();
    let connection_task = tokio::spawn(async move { connection.await.unwrap() });
    // Pause the root row while it is being returned. The old per-row reader
    // then sees the new leaf on its next statement; a single statement keeps
    // the pre-flip leaf even though the writer commits before this row returns.
    admin.batch_execute(
        "ALTER TABLE deployment_feature_policies RENAME TO policy_snapshot_backing;
         CREATE FUNCTION policy_snapshot_gate(value jsonb, feature text) RETURNS jsonb LANGUAGE plpgsql VOLATILE AS $$
         BEGIN
           IF feature='shared-chat-execution' THEN
             PERFORM pg_advisory_lock_shared(74127123);
             PERFORM pg_advisory_unlock_shared(74127123);
           END IF;
           RETURN value;
         END $$;
         CREATE VIEW deployment_feature_policies AS
           SELECT feature_key, policy_snapshot_gate(document,feature_key) AS document FROM policy_snapshot_backing;
         SELECT pg_advisory_lock(74127123);"
    ).await.unwrap();
    let claimant = store.clone();
    let lease = standing_lease(&owner,&owner.user_id);
    let claim = tokio::spawn(async move { claimant.claim_run_queue(lease,"snapshot_queue",false).await });
    tokio::time::timeout(std::time::Duration::from_secs(5),async {
        loop {
            let blocked: bool = admin.query_one(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event='advisory')",&[],
            ).await.unwrap().get(0);
            if blocked { break; }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }).await.expect("root policy SELECT must reach the controlled interleaving");
    // Atomic flip: both before and after deny admission. Only the hybrid
    // root=general / leaf=general permits a claim.
    admin.batch_execute(
        "BEGIN;
         UPDATE policy_snapshot_backing SET document=jsonb_set(document,'{phase}','\"paused\"') WHERE feature_key='shared-chat-execution';
         UPDATE policy_snapshot_backing SET document=jsonb_set(document,'{phase}','\"general\"') WHERE feature_key='canvas-collaboration';
         COMMIT;
         SELECT pg_advisory_unlock(74127123);"
    ).await.unwrap();
    let result = tokio::time::timeout(std::time::Duration::from_secs(5),claim).await.unwrap().unwrap();
    assert!(matches!(result,Err(StoreError::FeatureUnavailable(d)) if d.reason == Some(FeatureReason::PrerequisiteUnavailable)),"claim must consume the pre-flip snapshot");
    assert_eq!(store.list_run_queue(&owner.org_id,"standing_session").await.unwrap()[0].status,"queued");
    drop((admin,store));
    connection_task.await.unwrap();
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn killed_file_queue_skips_mkdir_and_delivers_list_stat_and_read_results_with_contract_checks() {
    use std::{sync::Arc,time::Duration};
    use axum::{body::{Body,to_bytes},http::{Request,StatusCode}};
    use tower::ServiceExt;
    use cognia_collab_server::{AppState,router,session_files::{SessionFileStore,FileHost,FileRequest,FileOp,RequestStatus,HOST_TOKEN_HEADER}};
    use cognia_tenant_auth::{grant::GrantSigner,oidc::TestAuthenticator};
    let (database, store, owner, _, _) = standing_fixture().await;
    let store = Arc::new(store);
    let host_token = "file-read-drain-token";
    use sha2::Digest;
    let hash = hex::encode(sha2::Sha256::digest(host_token.as_bytes()));
    store.put_host(FileHost { org_id:owner.org_id.clone(),workspace_id:owner.workspace_id.clone(),session_id:"standing_session".into(),registered_by:owner.user_id.clone(),
        host_token_hash:hash.clone(),host_label:"Host".into(),registered_at:1,last_seen_at:None }).await.unwrap();
    store.put_grant(cognia_collab_server::session_files::FileGrant {
        id:"g".into(),org_id:owner.org_id.clone(),workspace_id:owner.workspace_id.clone(),session_id:"standing_session".into(),label:None,user_ids:None,
        min_role:cognia_collab_server::chat::SessionRole::Viewer,permissions:vec!["read".into(),"download".into(),"write".into()],
        paths:vec![cognia_collab_server::session_files::GrantPath {path:"/workspace".into(),is_dir:true}],status:"active".into(),expires_at:1000,revoked_at:None,
        policy_revision:1,created_by:owner.user_id.clone(),created_at:1,updated_at:1,
    }).await.unwrap();
    let mut pending = FileRequest { id:"blocked_mkdir".into(),org_id:owner.org_id.clone(),workspace_id:owner.workspace_id.clone(),session_id:"standing_session".into(),grant_id:"g".into(),
        requester_user_id:owner.user_id.clone(),requester_role:cognia_collab_server::chat::SessionRole::Owner,op:FileOp::Mkdir,path:"/workspace/src/new".into(),dest_path:None,upload:None,
        status:RequestStatus::Pending,result:None,result_object:None, staged_result_key: None,error:None,created_at:2,claimed_at:None,completed_at:None,expires_at:1000 };
    store.create_request(pending.clone()).await.unwrap();
    let mut policy = admission_policy(cognia_collab_server::rollout::FeatureKey::SharedChat);
    policy.kill = true;
    store.apply_feature_policy(policy,0,"kill-file-queue","test","operator").await.unwrap();
    let mut state = AppState::new(store.clone(),GrantSigner::new(&[9;32]).unwrap(),Arc::new(TestAuthenticator))
        .with_chat_store(store.clone()).with_session_files_store(store.clone());
    state.now = Arc::new(|| 10);
    let send = |state: AppState, path: String, body: Body, json: bool| {
        let host_token = host_token.to_owned();
        async move {
            let response = router(state).oneshot(Request::builder().method(if json {"POST"} else {"PUT"}).uri(path)
                .header("x-cognia-collab-protocol","2").header(HOST_TOKEN_HEADER,host_token)
                .header("content-type",if json {"application/json"} else {"application/octet-stream"}).body(body).unwrap()).await.unwrap();
            let status = response.status();
            (status,to_bytes(response.into_body(),usize::MAX).await.unwrap())
        }
    };
    for (index,op) in [FileOp::List,FileOp::Stat,FileOp::Read].into_iter().enumerate() {
        pending.id = format!("drain_{index}"); pending.op=op; pending.created_at=3+index as i64;
        store.create_request(pending.clone()).await.unwrap();
        let claimed = store.claim_next(&owner.org_id,"standing_session",&hash,10).await.unwrap().unwrap();
        assert_eq!(claimed.id,pending.id);
        let base = format!("/v1/orgs/{}/chat-sessions/standing_session/file-host/requests/{}",owner.org_id,claimed.id);
        let outcome = if op == FileOp::Read {
            let (status,bytes) = send(state.clone(),format!("{base}/result"),Body::from("a"),false).await;
            assert_eq!(status,StatusCode::NO_CONTENT,"{}",String::from_utf8_lossy(&bytes));
            serde_json::json!({"ok":true,"object":{"byteLength":1,"mediaType":"text/plain"}})
        } else { serde_json::json!({"ok":true,"result":{"entries":[]}}) };
        let (status,bytes) = send(state.clone(),format!("{base}/complete"),Body::from(outcome.to_string()),true).await;
        assert_eq!(status,StatusCode::NO_CONTENT,"{}",String::from_utf8_lossy(&bytes));
        let done = store.request(&owner.org_id,"standing_session",&claimed.id).await.unwrap().unwrap();
        assert_eq!(done.status,RequestStatus::Done);
    }
    assert!(store.claim_next(&owner.org_id,"standing_session",&hash,10).await.unwrap().is_none());
    assert_eq!(store.request(&owner.org_id,"standing_session","blocked_mkdir").await.unwrap().unwrap().status,RequestStatus::Pending);
    // Delivering a read is rollout-exempt, but still mutates stored state and
    // must respect the pinned contract on both bytes and completion routes.
    pending.id="old_reader".into(); pending.op=FileOp::Read; pending.created_at=8;
    store.create_request(pending.clone()).await.unwrap();
    store.claim_next(&owner.org_id,"standing_session",&hash,10).await.unwrap().unwrap();
    let (admin,connection)=tokio_postgres::connect(&database.url,NoTls).await.unwrap();
    let connection_task=tokio::spawn(async move {connection.await.unwrap()});
    admin.batch_execute("UPDATE chat_sessions SET contract_version=3 WHERE id='standing_session'").await.unwrap();
    let base=format!("/v1/orgs/{}/chat-sessions/standing_session/file-host/requests/old_reader",owner.org_id);
    let (status,bytes)=send(state.clone(),format!("{base}/result"),Body::from("a"),false).await;
    assert_eq!(status,StatusCode::FORBIDDEN);
    let body:serde_json::Value=serde_json::from_slice(&bytes).unwrap();
    assert_eq!(body["reason"],"client_contract_unsupported");
    drop((admin,state,store));
    tokio::time::timeout(Duration::from_secs(5),connection_task).await.unwrap().unwrap();
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance and COLLAB_RLS_ADMIN_DATABASE_URL / COLLAB_RLS_APP_DATABASE_URL"]
async fn org_member_names_list_only_this_orgs_members_in_postgres() {
    use cognia_collab_server::{store::OrgMemberName, Store};
    let (_database, store, owner, member, guest) = standing_fixture().await;
    let outsider = bootstrap("names_outsider");
    store.bootstrap_operator(&outsider).await.unwrap();
    let names = store.org_member_names(&owner.org_id, 10).await.unwrap();
    // Ordered by id; the owner of another org is not listed.
    let mut expected = vec![
        OrgMemberName { user_id: guest.user_id.clone(), display_name: guest.user_name.clone() },
        OrgMemberName { user_id: member.user_id.clone(), display_name: member.user_name.clone() },
        OrgMemberName { user_id: owner.user_id.clone(), display_name: owner.user_name.clone() },
    ];
    expected.sort_by(|left, right| left.user_id.cmp(&right.user_id));
    assert_eq!(names, expected);
    assert_eq!(store.org_member_names(&owner.org_id, 1).await.unwrap(), expected[..1]);
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn shared_room_settings_are_managed_and_revisioned_in_postgres() {
    use cognia_collab_server::{
        chat::RoomReplyMode,
        chat_store::ChatStore,
        store::StoreError,
    };
    let (database, store, owner, maintainer, guest) = standing_fixture().await;
    let initial = store
        .admin_session(&owner.org_id, "standing_session")
        .await
        .unwrap();
    // The column default is what a room did before it had a setting.
    assert_eq!(
        (initial.reply_mode, initial.room_instructions.as_str(), initial.room_settings_revision),
        (RoomReplyMode::MentionOnly, "", 0)
    );
    assert!(matches!(
        store
            .patch_room_settings(
                &owner.org_id,
                "standing_session",
                Some(RoomReplyMode::Auto),
                None,
                &guest.user_id,
                "denied",
                initial.revision,
                3,
            )
            .await,
        Err(StoreError::Policy(_))
    ));
    let auto = store
        .patch_room_settings(
            &owner.org_id,
            "standing_session",
            Some(RoomReplyMode::Auto),
            Some("Answer briefly."),
            &owner.user_id,
            "auto",
            initial.revision,
            3,
        )
        .await
        .unwrap();
    assert_eq!(auto.reply_mode, RoomReplyMode::Auto);
    assert_eq!(auto.room_instructions, "Answer briefly.");
    assert_eq!(auto.room_settings_revision, 1);
    assert_eq!(auto.revision, initial.revision + 1);
    assert_eq!(auto.policy_revision, initial.policy_revision);
    // The same operation replays; no change is no bump; a stale base conflicts.
    let replay = store
        .patch_room_settings(
            &owner.org_id,
            "standing_session",
            Some(RoomReplyMode::Auto),
            Some("Answer briefly."),
            &owner.user_id,
            "auto",
            initial.revision,
            4,
        )
        .await
        .unwrap();
    assert_eq!(replay, auto);
    let same = store
        .patch_room_settings(
            &owner.org_id,
            "standing_session",
            Some(RoomReplyMode::Auto),
            None,
            &owner.user_id,
            "same",
            auto.revision,
            4,
        )
        .await
        .unwrap();
    assert_eq!(same, auto);
    assert!(matches!(
        store
            .patch_room_settings(
                &owner.org_id,
                "standing_session",
                Some(RoomReplyMode::Asleep),
                None,
                &owner.user_id,
                "stale",
                initial.revision,
                4,
            )
            .await,
        Err(StoreError::Conflict(_))
    ));
    let asleep = store
        .patch_room_settings(
            &owner.org_id,
            "standing_session",
            Some(RoomReplyMode::Asleep),
            None,
            &maintainer.user_id,
            "asleep",
            auto.revision,
            5,
        )
        .await
        .unwrap();
    assert_eq!(asleep.reply_mode, RoomReplyMode::Asleep);
    assert_eq!(asleep.room_instructions, "Answer briefly.");
    assert_eq!(asleep.room_settings_revision, 2);
    // Every read path carries the columns.
    let listed = store
        .list_sessions(&owner.org_id, &owner.user_id, None)
        .await
        .unwrap()
        .into_iter()
        .find(|session| session.id == "standing_session")
        .unwrap();
    assert_eq!(listed, asleep);
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn shared_live_admission_and_tool_detail_revisions_are_atomic_in_postgres() {
    use cognia_collab_server::{
        chat::{SessionRole, ToolDetail},
        chat_store::{ChatStore, NewSessionEvent, RunWrite},
        store::StoreError,
    };
    let (database, store, owner, maintainer, guest) = standing_fixture().await;
    let initial = store
        .admin_session(&owner.org_id, "standing_session")
        .await
        .unwrap();
    assert_eq!(
        (initial.tool_detail, initial.tool_detail_revision),
        (ToolDetail::Summary, 0)
    );
    assert!(matches!(
        store
            .patch_session(
                &owner.org_id,
                "standing_session",
                None,
                None,
                Some((ToolDetail::Full, &guest.user_id)),
                "denied",
                initial.revision,
                3
            )
            .await,
        Err(StoreError::Policy(_))
    ));
    let full = store
        .patch_session(
            &owner.org_id,
            "standing_session",
            None,
            None,
            Some((ToolDetail::Full, &owner.user_id)),
            "full",
            initial.revision,
            3,
        )
        .await
        .unwrap();
    assert_eq!(full.tool_detail_revision, 1);
    assert_eq!(full.policy_revision, initial.policy_revision + 1);
    let same = store
        .patch_session(
            &owner.org_id,
            "standing_session",
            None,
            None,
            Some((ToolDetail::Full, &owner.user_id)),
            "same",
            full.revision,
            3,
        )
        .await
        .unwrap();
    assert_eq!(same, full);
    store
        .acquire_run_lease(standing_lease(&owner, &owner.user_id))
        .await
        .unwrap();
    let mut event = NewSessionEvent {
        tool_detail_revision: Some(0),
        id: "live_created".into(),
        org_id: owner.org_id.clone(),
        workspace_id: owner.workspace_id.clone(),
        session_id: "standing_session".into(),
        kind: "message.created".into(),
        actor_kind: "agent".into(),
        actor_id: "run:standing_run".into(),
        actor_label: None,
        payload: serde_json::json!({"messageId":"live_reply","parts":[]}),
        now: 4,
        operation_id: "live_created".into(),
    };
    assert!(
        matches!(store.append_session_run_event(event.clone(),"standing_run","standing-token").await,Err(StoreError::Conflict(v)) if v==serde_json::json!({"reason":"tool_detail_stale","toolDetail":"full","toolDetailRevision":1}))
    );
    event.tool_detail_revision = None;
    store
        .append_session_run_event(event.clone(), "standing_run", "standing-token")
        .await
        .unwrap();
    let write = |token| RunWrite {
        org_id: &owner.org_id,
        session_id: "standing_session",
        run_id: "standing_run",
        token_hash: token,
        now: 5,
    };
    assert!(store
        .admit_live_frame(write("wrong"), "live_reply", 1)
        .await
        .is_err());
    let mut missing = write("standing-token");
    missing.run_id = "missing";
    assert!(store
        .admit_live_frame(missing, "live_reply", 1)
        .await
        .is_err());
    let mut expired = write("standing-token");
    expired.now = 100;
    assert!(store
        .admit_live_frame(expired, "live_reply", 1)
        .await
        .is_err());
    assert!(
        matches!(store.admit_live_frame(write("standing-token"),"live_reply",0).await,Err(StoreError::Conflict(v)) if v["reason"]=="tool_detail_stale")
    );
    let before = store
        .admin_session(&owner.org_id, "standing_session")
        .await
        .unwrap();
    let count = store
        .list_session_events(&owner.org_id, "standing_session", 0, 100)
        .await
        .unwrap()
        .len();
    store
        .admit_live_frame(write("standing-token"), "live_reply", 1)
        .await
        .unwrap();
    assert_eq!(
        store
            .admin_session(&owner.org_id, "standing_session")
            .await
            .unwrap(),
        before
    );
    assert_eq!(
        store
            .list_session_events(&owner.org_id, "standing_session", 0, 100)
            .await
            .unwrap()
            .len(),
        count
    );
    event.id = "live_correction".into();
    event.operation_id = "live_correction".into();
    event.kind = "message.corrected".into();
    event.payload = serde_json::json!({"targetMessageId":"live_reply","parts":[]});
    event.tool_detail_revision = Some(0);
    assert!(
        matches!(store.append_session_run_event(event.clone(),"standing_run","standing-token").await,Err(StoreError::Conflict(v)) if v["reason"]=="tool_detail_stale")
    );
    event.tool_detail_revision = Some(1);
    store
        .append_session_run_event(event.clone(), "standing_run", "standing-token")
        .await
        .unwrap();
    let summary = store
        .patch_session(
            &owner.org_id,
            "standing_session",
            None,
            None,
            Some((ToolDetail::Summary, &maintainer.user_id)),
            "summary",
            full.revision,
            6,
        )
        .await
        .unwrap();
    assert_eq!(summary.tool_detail_revision, 2);
    assert_eq!(summary.policy_revision, full.policy_revision + 1);
    assert!(
        matches!(store.admit_live_frame(write("standing-token"),"live_reply",1).await,Err(StoreError::Conflict(v)) if v["reason"]=="tool_detail_stale" && v["toolDetail"]=="summary")
    );
    event.id = "live_redact".into();
    event.operation_id = "live_redact".into();
    event.kind = "message.redacted".into();
    event.payload = serde_json::json!({"targetMessageId":"live_reply"});
    store.append_session_event(event).await.unwrap();
    assert!(
        matches!(store.admit_live_frame(write("standing-token"),"live_reply",2).await,Err(StoreError::Conflict(v)) if v["reason"]=="message_redacted")
    );
    // Store-level role refusal while the lease is otherwise still live.
    store
        .put_member(
            &owner.org_id,
            "standing_session",
            &owner.workspace_id,
            &maintainer.user_id,
            SessionRole::Viewer,
            false,
            false,
            &owner.user_id,
            7,
        )
        .await
        .unwrap();
    assert!(matches!(
        store
            .patch_session(
                &owner.org_id,
                "standing_session",
                None,
                None,
                Some((ToolDetail::Full, &maintainer.user_id)),
                "revoked",
                summary.revision,
                8
            )
            .await,
        Err(StoreError::Policy(_))
    ));
    let (admin, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let connection_task = tokio::spawn(async move { connection.await.unwrap() });
    admin.execute("UPDATE chat_session_memberships SET role='viewer' WHERE org_id=$1 AND session_id='standing_session' AND user_id=$2",&[&owner.org_id,&owner.user_id]).await.unwrap();
    assert!(store
        .admit_live_frame(write("standing-token"), "live_reply", 2)
        .await
        .is_err());
    drop(admin);
    connection_task.await.unwrap();
    drop(store);
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn shared_live_rechecks_postgres_kill_switch_and_terminal_events_can_drain() {
    use cognia_collab_server::{
        chat_store::{ChatStore, NewSessionEvent, RunWrite},
        rollout::FeatureKey,
        store::StoreError,
    };
    for key in [FeatureKey::SharedChat, FeatureKey::SharedChatExecution] {
        let (database, store, owner, _, _) = standing_fixture().await;
        store
            .acquire_run_lease(standing_lease(&owner, &owner.user_id))
            .await
            .unwrap();
        let write = || RunWrite {
            org_id: &owner.org_id,
            session_id: "standing_session",
            run_id: "standing_run",
            token_hash: "standing-token",
            now: 5,
        };
        store.admit_live_frame(write(), "m", 0).await.unwrap();
        let mut policy = admission_policy(key);
        policy.kill = true;
        store
            .apply_feature_policy(policy, 0, key.as_str(), "emergency stop", "operator")
            .await
            .unwrap();
        assert!(matches!(
            store.admit_live_frame(write(), "m", 0).await,
            Err(StoreError::FeatureUnavailable(_))
        ));
        store
            .append_session_run_event(
                NewSessionEvent {
                    tool_detail_revision: None,
                    id: "terminal".into(),
                    org_id: owner.org_id.clone(),
                    workspace_id: owner.workspace_id.clone(),
                    session_id: "standing_session".into(),
                    kind: "run.completed".into(),
                    actor_kind: "agent".into(),
                    actor_id: "run:standing_run".into(),
                    actor_label: None,
                    payload: serde_json::json!({}),
                    now: 5,
                    operation_id: "terminal".into(),
                },
                "standing_run",
                "standing-token",
            )
            .await
            .unwrap();
        drop(store);
        database.cleanup().await;
    }
}


#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn shared_live_http_checks_postgres_ownership_admission_and_never_inserts() {
    use axum::{
        body::Body,
        http::{Request, StatusCode},
    };
    use cognia_collab_server::{
        chat_store::{ChatStore, NewSessionEvent},
        rollout::FeatureKey,
        router, AppState,
    };
    use cognia_tenant_auth::{grant::GrantSigner, oidc::TestAuthenticator};
    use sha2::{Digest, Sha256};
    use std::sync::Arc;
    use tower::ServiceExt;
    let (database, store, owner, _, _) = standing_fixture().await;
    let mut lease = standing_lease(&owner, &owner.user_id);
    lease.token_hash = hex::encode(Sha256::digest(b"token"));
    store.acquire_run_lease(lease).await.unwrap();
    let mut event = NewSessionEvent {
        tool_detail_revision: None,
        id: "live_reply".into(),
        org_id: owner.org_id.clone(),
        workspace_id: owner.workspace_id.clone(),
        session_id: "standing_session".into(),
        kind: "message.created".into(),
        actor_kind: "agent".into(),
        actor_id: "run:standing_run".into(),
        actor_label: None,
        payload: serde_json::json!({"messageId":"reply","parts":[]}),
        now: 4,
        operation_id: "live_reply".into(),
    };
    store
        .append_session_run_event(
            event.clone(),
            "standing_run",
            &hex::encode(Sha256::digest(b"token")),
        )
        .await
        .unwrap();
    event.id = "foreign".into();
    event.operation_id = "foreign".into();
    event.actor_id = "run:other".into();
    event.payload["messageId"] = serde_json::json!("foreign");
    store.append_session_event(event.clone()).await.unwrap();
    let store = Arc::new(store);
    let mut state = AppState::new(
        store.clone(),
        GrantSigner::new(&[7; 32]).unwrap(),
        Arc::new(TestAuthenticator),
    )
    .with_chat_store(store.clone());
    state.now = Arc::new(|| 10);
    let app = router(state.clone());
    let frame = serde_json::json!({"sessionId":"standing_session","messageId":"reply","replyTo":"question","seq":1,"base":0,"keyframe":true,"state":"streaming","parts":[]});
    let request = |frame: serde_json::Value, token: Option<&str>| {
        let mut request = Request::builder()
            .method("POST")
            .uri(format!(
                "/v1/orgs/{}/chat-sessions/standing_session/runs/standing_run/live",
                owner.org_id
            ))
            .header("x-cognia-collab-protocol", "2")
            .header("content-type", "application/json");
        if let Some(token) = token {
            request = request.header("x-cognia-run-token", token);
        }
        request
            .body(Body::from(
                serde_json::json!({"frame":frame,"toolDetailRevision":0}).to_string(),
            ))
            .unwrap()
    };
    let before = store
        .list_session_events(&owner.org_id, "standing_session", 0, 100)
        .await
        .unwrap();
    assert_eq!(
        app.clone()
            .oneshot(request(frame.clone(), Some("token")))
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        store
            .list_session_events(&owner.org_id, "standing_session", 0, 100)
            .await
            .unwrap(),
        before
    );
    assert_eq!(
        app.clone()
            .oneshot(request(frame.clone(), None))
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        app.clone()
            .oneshot(request(frame.clone(), Some("wrong")))
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    for (key, value, status) in [
        (
            "messageId",
            serde_json::json!("foreign"),
            StatusCode::FORBIDDEN,
        ),
        (
            "messageId",
            serde_json::json!("missing"),
            StatusCode::NOT_FOUND,
        ),
        (
            "sessionId",
            serde_json::json!("foreign"),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            "seq",
            serde_json::json!(0),
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
        (
            "parts",
            serde_json::json!([{"text":"x".repeat(256*1024)}]),
            StatusCode::PAYLOAD_TOO_LARGE,
        ),
    ] {
        let mut invalid = frame.clone();
        invalid[key] = value;
        assert_eq!(
            app.clone()
                .oneshot(request(invalid, Some("token")))
                .await
                .unwrap()
                .status(),
            status
        );
    }
    // Deployment-off removes these routes for both stores; policy kill is an atomic write admission.
    assert_eq!(
        router(state.with_shared_chat_enabled(false))
            .oneshot(request(frame.clone(), Some("token")))
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    let mut policy = admission_policy(FeatureKey::SharedChatExecution);
    policy.kill = true;
    store
        .apply_feature_policy(policy, 0, "live_http_kill", "emergency stop", "operator")
        .await
        .unwrap();
    assert_eq!(
        app.clone()
            .oneshot(request(frame.clone(), Some("token")))
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    event.id = "redact".into();
    event.operation_id = "redact".into();
    event.kind = "message.redacted".into();
    event.payload = serde_json::json!({"targetMessageId":"reply"});
    store.append_session_event(event).await.unwrap();
    let mut policy = admission_policy(FeatureKey::SharedChatExecution);
    policy.kill = false;
    store
        .apply_feature_policy(policy, 1, "live_http_resume", "resume", "operator")
        .await
        .unwrap();
    assert_eq!(
        app.oneshot(request(frame, Some("token")))
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    drop(store);
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance and COLLAB_RLS_ADMIN_DATABASE_URL / COLLAB_RLS_APP_DATABASE_URL"]
async fn member_pause_preserves_history_and_the_role_until_resume_or_offboarding() {
    use cognia_collab_server::{chat_store::ChatStore, store::SubjectRef, standing::StandingChangeKind};
    use cognia_tenant_auth::{OrgRole, WorkspaceRole};

    let (database, admin, owner, member, _) = standing_fixture().await;
    let app_url = TestDatabase::url_for(&std::env::var("COLLAB_RLS_APP_DATABASE_URL").unwrap(), &database.name);
    let app = PgStore::connect_with_options(&app_url, 2, PgConnectOptions {
        migration_database_url: Some(&database.url),
        ..PgConnectOptions::default()
    }).await.unwrap();
    let org = &owner.org_id;
    let workspace = &owner.workspace_id;
    let target = &member.user_id;
    let subject = SubjectRef {
        provider: member.identity_provider.clone(), tenant: None, subject: member.identity_subject.clone(),
    };
    let context = || standing_context(&owner.user_id);
    let change = |paused| app.set_org_member_paused(org, target, paused, context());
    let before = app.standing_changes_after(0, 500).await.unwrap().head;
    assert_eq!(app.list_account_memberships(&subject).await.unwrap().len(), 1);
    assert_eq!(change(true).await.unwrap(), ["standing_session"]);
    assert!(change(true).await.unwrap().is_empty());
    assert!(app.list_account_memberships(&subject).await.unwrap().is_empty());
    assert!(app.list_workspace_memberships(org, target).await.unwrap().is_empty());
    assert!(!app.human_is_workspace_member(org, workspace, target).await.unwrap());
    let standing = app.membership(org, target, Some(workspace)).await.unwrap();
    assert_eq!((standing.org_role, standing.workspace_role), (None, None));
    assert!(!app.list_workspace_members(org, workspace).await.unwrap().iter().any(|p| &p.user_id == target));
    let paused = app.org_roster(org, "", "", true, 1).await.unwrap();
    assert_eq!(paused.len(), 1);
    assert_eq!(paused[0].user_id, *target);
    assert_eq!(paused[0].paused_at, Some(10));
    assert_eq!(paused[0].seats[0].role, WorkspaceRole::Maintainer);
    assert_eq!(paused[0].org_role, Some(OrgRole::Member));
    assert!(app.transfer_org_ownership(org, target, OrgRole::Member, context()).await.is_err());
    assert!(app.set_org_member(org, target, OrgRole::Admin, context()).await.is_err());
    change(false).await.unwrap();
    let standing = app.membership(org, target, Some(workspace)).await.unwrap();
    assert_eq!((standing.org_role, standing.workspace_role), (Some(OrgRole::Member), Some(WorkspaceRole::Maintainer)));
    assert_eq!(app.list_account_memberships(&subject).await.unwrap()[0].workspace_count, 1);
    assert!(app.visible_session(org, "standing_session", target).await.unwrap().is_none());
    let changes = app.standing_changes_after(before, 500).await.unwrap();
    assert_eq!(changes.rows.into_iter().map(|row| row.kind).collect::<Vec<_>>(),
        [StandingChangeKind::Offboarded, StandingChangeKind::RoleChanged]);
    // A create-only batch can re-enroll a seat precisely at its deadline.
    app.set_workspace_seat_expiry(org, workspace, target, Some(20), context()).await.unwrap();
    let enroll = |now| {
        let mut ctx = context();
        ctx.now = now;
        ctx.source["createOnly"] = serde_json::json!(true);
        app.set_workspace_member(org, workspace, target, WorkspaceRole::Member, ctx)
    };
    assert!(matches!(enroll(19).await, Err(StoreError::Refused("seat_already_exists"))));
    // C02: at that deadline a role change is refused by name, not a re-grant.
    let mut reroll = context();
    reroll.now = 20;
    reroll.source["updateOnly"] = serde_json::json!(true);
    assert!(matches!(
        app.set_workspace_member(org, workspace, target, WorkspaceRole::Viewer, reroll).await,
        Err(StoreError::Refused("seat_changed"))
    ));
    enroll(20).await.unwrap();
    assert_eq!(app.membership(org, target, Some(workspace)).await.unwrap().workspace_role, Some(WorkspaceRole::Member));
    assert!(matches!(enroll(21).await, Err(StoreError::Refused("seat_already_exists"))));
    change(true).await.unwrap();
    app.offboard_org_member(org, target, context()).await.unwrap();
    assert!(change(false).await.is_err());
    assert!(app.org_roster(org, "", "", true, 1).await.unwrap().is_empty());

    // Re-enrollment by the directory preserves the user id. A local resume
    // cannot contradict an employee marked inactive by the directory.
    use cognia_collab_server::store::{directory::DirectoryStore, StoreError};
    let doc = serde_json::from_value(serde_json::json!({
        "users": { (target): { "external": member.identity_subject, "display": member.user_name,
            "name": member.user_name, "active": false, "seats": {} } }
    })).unwrap();
    app.apply_directory(org, &owner.logto_organization_id, &Default::default(), &doc, &context(), false, false).await.unwrap();
    assert!(app.org_roster(org, "", "", true, 1).await.unwrap()[0].paused_by_directory);
    assert!(matches!(change(false).await, Err(StoreError::Refused("directory_paused"))));
    drop((app, admin));
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance and COLLAB_RLS_ADMIN_DATABASE_URL / COLLAB_RLS_APP_DATABASE_URL"]
async fn adr0253_standing_changes_and_suspension_hold_under_rls() {
    use cognia_collab_server::standing::{OrgSuspensionChange, StandingChangeKind};
    use cognia_collab_server::store::StoreError;
    use cognia_tenant_auth::WorkspaceRole;

    let (database, admin, owner, member, guest) = standing_fixture().await;
    let org = owner.org_id.clone();
    // The application role, under forced RLS, as the server runs.
    let app_url = TestDatabase::url_for(&std::env::var("COLLAB_RLS_APP_DATABASE_URL").unwrap(), &database.name);
    let app = PgStore::connect_with_options(&app_url, 2, PgConnectOptions {
        migration_database_url: Some(&database.url),
        ..PgConnectOptions::default()
    }).await.unwrap();
    let before = app.standing_changes_after(0, 500).await.unwrap().head;

    // Every reducing mutation writes its row inside its own tenant scope.
    app.set_workspace_member(&org, &owner.workspace_id, &member.user_id, WorkspaceRole::Viewer, standing_context(&owner.user_id)).await.unwrap();
    app.remove_workspace_member(&org, &owner.workspace_id, &guest.user_id, standing_context(&owner.user_id)).await.unwrap();
    app.offboard_org_member(&org, &member.user_id, standing_context(&owner.user_id)).await.unwrap();
    let page = app.standing_changes_after(before, 500).await.unwrap();
    let rows: Vec<_> = page.rows.iter().map(|row| (row.user_id.clone().unwrap(), row.workspace_id.clone(), row.kind)).collect();
    assert_eq!(rows, vec![
        (member.user_id.clone(), Some(owner.workspace_id.clone()), StandingChangeKind::WorkspaceRemoved),
        (guest.user_id.clone(), Some(owner.workspace_id.clone()), StandingChangeKind::WorkspaceRemoved),
        (member.user_id.clone(), None, StandingChangeKind::Offboarded),
    ]);
    assert!(page.rows.windows(2).all(|pair| pair[0].seq < pair[1].seq));
    assert_eq!(page.head, page.rows.last().unwrap().seq);

    // The application role can neither suspend an organization nor write a
    // standing row outside its tenant scope or read one without the stream
    // setting.
    let (mut raw, connection) = tokio_postgres::connect(&app_url, NoTls).await.unwrap();
    let raw_task = tokio::spawn(async move { connection.await.unwrap() });
    let denied = raw.execute("INSERT INTO org_suspensions (org_id, suspended_at, suspended_by, reason) VALUES ($1, 1, 'owner', 'self')", &[&org]).await;
    assert_eq!(denied.unwrap_err().code(), Some(&tokio_postgres::error::SqlState::INSUFFICIENT_PRIVILEGE));
    let tx = raw.transaction().await.unwrap();
    tx.execute("SELECT set_config('app.tenant_id', 'org_elsewhere', true)", &[]).await.unwrap();
    assert!(tx.execute("INSERT INTO standing_changes (org_id, user_id, kind, created_at) VALUES ($1, 'usr_x', 'offboarded', 1)", &[&org]).await.is_err());
    tx.rollback().await.unwrap();
    assert_eq!(raw.query_one("SELECT count(*) FROM standing_changes", &[]).await.unwrap().get::<_, i64>(0), 0);
    drop(raw);
    raw_task.await.unwrap();

    // The operator suspends: one row, every standing lookup refused, replays
    // write nothing, resuming restores standing.
    let operator = PgStore::connect_org_operator(&database.url, 2).await.unwrap();
    let change = |suspend: bool, operation: &str| OrgSuspensionChange {
        org_id: org.clone(), suspend, reason: "billing".into(), operation_id: operation.into(), principal: "operator".into(), now: 20,
    };
    let suspended = operator.set_org_suspension(change(true, "suspend-1")).await.unwrap();
    assert!(suspended.suspended && suspended.changed);
    assert!(app.org_suspended(&org).await.unwrap());
    assert!(matches!(app.membership(&org, &owner.user_id, None).await, Err(StoreError::OrgSuspended)));
    assert!(!operator.set_org_suspension(change(true, "suspend-1")).await.unwrap().changed);
    assert!(matches!(operator.set_org_suspension(change(false, "suspend-1")).await, Err(StoreError::Policy(_))));
    let mut missing = change(true, "suspend-missing");
    missing.org_id = "org_missing".into();
    assert!(matches!(operator.set_org_suspension(missing).await, Err(StoreError::NotFound)));
    let resumed = operator.set_org_suspension(change(false, "resume-1")).await.unwrap();
    assert!(!resumed.suspended && resumed.changed);
    assert_eq!(app.membership(&org, &owner.user_id, None).await.unwrap().org_role, Some(cognia_tenant_auth::OrgRole::Owner));
    let kinds: Vec<_> = app.standing_changes_after(page.head, 500).await.unwrap().rows.into_iter()
        .map(|row| (row.user_id, row.kind)).collect();
    assert_eq!(kinds, vec![(None, StandingChangeKind::OrgSuspended), (None, StandingChangeKind::OrgResumed)]);

    // Retention removes rows and remembers how far it went.
    assert!(app.prune_standing_changes(i64::MAX).await.unwrap() >= 5);
    let pruned = app.standing_changes_after(0, 500).await.unwrap();
    assert!(pruned.rows.is_empty());
    assert!(pruned.pruned_through > page.head && pruned.head == pruned.pruned_through);
    drop((app, admin, operator));
    database.cleanup().await;
}

// ── Migration 0021: the object layer ─────────────────────────────────────────
//
// Run as the least-privilege application role, so the tenant policies, the
// reaper's maintenance policy and the accounting triggers are all exercised
// under FORCE RLS.

fn object_sha(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(bytes))
}

fn object_body(bytes: &'static [u8]) -> cognia_collab_server::object_storage::BodyStream {
    use futures_util::StreamExt;
    futures_util::stream::iter([Ok(bytes::Bytes::from_static(bytes))]).boxed()
}

fn object_write(
    scope: &OperatorBootstrap,
    purpose: cognia_collab_server::object_layer::ObjectPurpose,
    status: cognia_collab_server::object_layer::ObjectStatus,
) -> cognia_collab_server::object_layer::StreamWrite {
    cognia_collab_server::object_layer::StreamWrite {
        org_id: scope.org_id.clone(),
        workspace_id: scope.workspace_id.clone(),
        purpose,
        created_by_user_id: Some(scope.user_id.clone()),
        media_type: "text/plain".into(),
        expected: None,
        max_bytes: 1024,
        status,
        expires_at: None,
    }
}

fn shared_attachment(scope: &OperatorBootstrap, session_id: &str, id: &str, body: &[u8]) -> cognia_collab_server::chat_store::NewChatAttachment {
    cognia_collab_server::chat_store::NewChatAttachment {
        id: id.into(),
        org_id: scope.org_id.clone(),
        workspace_id: scope.workspace_id.clone(),
        session_id: session_id.into(),
        object_key: format!("{}/{}/{session_id}/{id}", scope.org_id, scope.workspace_id),
        file_name: format!("{id}.txt"),
        media_type: "text/plain".into(),
        byte_length: body.len() as i64,
        sha256: object_sha(body),
        created_by_user_id: scope.user_id.clone(),
        now: 3,
    }
}

fn message_naming_attachments(scope: &OperatorBootstrap, session_id: &str, operation: &str, attachments: &[&str]) -> cognia_collab_server::chat_store::NewSessionEvent {
    cognia_collab_server::chat_store::NewSessionEvent {
        tool_detail_revision: None,
        id: format!("evt_{operation}"),
        org_id: scope.org_id.clone(),
        workspace_id: scope.workspace_id.clone(),
        session_id: session_id.into(),
        kind: "message.created".into(),
        actor_kind: "human".into(),
        actor_id: scope.user_id.clone(),
        actor_label: None,
        payload: serde_json::json!({
            "messageId": format!("msg_{operation}"),
            "role": "user",
            "parts": attachments.iter().map(|id| serde_json::json!({
                "type": "file",
                "mediaType": "text/plain",
                "url": format!("{}{id}", cognia_collab_server::chat_store::SHARED_ATTACHMENT_URL_PREFIX),
            })).collect::<Vec<_>>(),
        }),
        now: 5,
        operation_id: operation.into(),
    }
}

async fn count_rows(client: &mut Client, sql: &str, settings: &[(&str, &str)]) -> i64 {
    let transaction = client.transaction().await.unwrap();
    for (name, value) in settings {
        transaction
            .execute("SELECT set_config($1, $2, true)", &[name, value])
            .await
            .unwrap();
    }
    let count = transaction.query_one(sql, &[]).await.unwrap().get::<_, i64>(0);
    transaction.rollback().await.unwrap();
    count
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL instance and two database roles"]
async fn object_layer_binds_accounts_and_reaps_under_rls_in_postgres() {
    use cognia_collab_server::chat::SessionStatus;
    use cognia_collab_server::chat_store::{ChatStore, NewSharedSession};
    use cognia_collab_server::object_layer::{
        ObjectLayer, ObjectLimits, ObjectPurpose, ObjectRecordStore, ObjectStatus, Reservation,
        UploadStatus, ORPHAN_GRACE_MS,
    };
    use cognia_collab_server::object_storage::ObjectStorage;
    use cognia_collab_server::store::StoreError;
    use std::sync::Arc;

    let database = TestDatabase::create().await;
    let admin_url = database.url.clone();
    let app_url = TestDatabase::url_for(
        &std::env::var("COLLAB_RLS_APP_DATABASE_URL").expect("COLLAB_RLS_APP_DATABASE_URL"),
        &database.name,
    );
    let admin_store = PgStore::connect_admin(&admin_url, 2).await.unwrap();
    let scope = bootstrap("objects_a");
    let other = bootstrap("objects_b");
    admin_store.bootstrap_operator(&scope).await.unwrap();
    admin_store.bootstrap_operator(&other).await.unwrap();
    let (mut admin, admin_connection) = tokio_postgres::connect(&admin_url, NoTls).await.unwrap();
    let admin_task = tokio::spawn(async move { admin_connection.await.unwrap() });
    // The migration is safe to run again over its own result.
    admin
        .batch_execute(include_str!("../migrations/0021_object_layer.sql"))
        .await
        .expect("migration 0021 must apply twice");

    let store = Arc::new(
        PgStore::connect_with_options(&app_url, 4, PgConnectOptions {
            migration_database_url: Some(&admin_url),
            ..PgConnectOptions::default()
        })
        .await
        .unwrap(),
    );
    assert_eq!(store.rls_status(), cognia_collab_server::store::RlsStatus::Enforced);
    let objects = ObjectLayer::new(
        Arc::new(ObjectStorage::in_memory()),
        store.clone(),
        ObjectLimits { max_open_uploads_per_person: 2, ..ObjectLimits::default() },
    );
    let session_id = "objects_session";
    for (tenant, id) in [(&scope, session_id), (&other, "objects_session_b")] {
        store
            .create_session(NewSharedSession {
                isolation_scope: cognia_collab_server::chat::SessionIsolationScope::WorkspaceShared,
                id: id.into(),
                org_id: tenant.org_id.clone(),
                workspace_id: tenant.workspace_id.clone(),
                title: "Objects".into(),
                status: SessionStatus::Active,
                created_by_user_id: tenant.user_id.clone(),
                now: 1,
                operation_id: format!("create-{id}"),
            })
            .await
            .unwrap();
    }

    // Two uploaded attachments and one whose bytes never arrived.
    let mut uploaded = Vec::new();
    for (id, body) in [("att_a", b"alpha" as &'static [u8]), ("att_b", b"bravo!"), ("att_c", b"charlie")] {
        store.create_attachment(shared_attachment(&scope, session_id, id, body)).await.unwrap();
        if id == "att_c" {
            continue;
        }
        let mut write = object_write(&scope, ObjectPurpose::ChatAttachment, ObjectStatus::Stored);
        write.expected = Some((body.len() as i64, object_sha(body)));
        let object = objects.put_stream(write, object_body(body), 4).await.unwrap();
        let attached = store
            .attach_object(&scope.org_id, session_id, id, &object.id, &object.storage_key, 4)
            .await
            .unwrap();
        // The key the attachment was created with goes, in case an old
        // server stored bytes there.
        assert_eq!(attached.replaced_key, Some(format!("{}/{}/{session_id}/{id}", scope.org_id, scope.workspace_id)));
        uploaded.push(object);
    }
    let usage = store.usage(&scope.org_id, &scope.workspace_id).await.unwrap();
    assert_eq!((usage.byte_count, usage.object_count), (11, 2));

    // One attachment that cannot be bound refuses the whole message.
    let refused = store
        .append_session_event_with_attachments(
            message_naming_attachments(&scope, session_id, "op_partial", &["att_a", "att_c"]),
            &["att_a".to_string(), "att_c".to_string()],
        )
        .await;
    assert!(
        matches!(&refused, Err(StoreError::Conflict(value)) if value["reason"] == "attachment_upload_incomplete" && value["attachmentId"] == "att_c"),
        "{refused:?}"
    );
    assert!(store.list_session_events(&scope.org_id, session_id, 0, 100).await.unwrap().is_empty());
    let still = store.get_attachment(&scope.org_id, session_id, "att_a").await.unwrap();
    assert_eq!((still.status.as_str(), still.event_id.as_deref()), ("pending", None));
    assert_eq!(store.object(&scope.org_id, &uploaded[0].id).await.unwrap().unwrap().status, ObjectStatus::Stored);

    // Binding happens in the append's own transaction.
    let ids = vec!["att_a".to_string(), "att_b".to_string()];
    let event = store
        .append_session_event_with_attachments(
            message_naming_attachments(&scope, session_id, "op_bind", &["att_a", "att_b"]),
            &ids,
        )
        .await
        .unwrap();
    for (id, object) in [("att_a", &uploaded[0]), ("att_b", &uploaded[1])] {
        let bound = store.get_attachment(&scope.org_id, session_id, id).await.unwrap();
        assert_eq!((bound.status.as_str(), bound.event_id.as_deref()), ("available", Some(event.id.as_str())));
        assert_eq!(store.object(&scope.org_id, &object.id).await.unwrap().unwrap().status, ObjectStatus::Referenced);
    }
    // A lost response: the retry returns the same event.
    let mut retry = message_naming_attachments(&scope, session_id, "op_bind", &["att_a", "att_b"]);
    retry.id = "evt_retry".into();
    assert_eq!(store.append_session_event_with_attachments(retry, &ids).await.unwrap().id, event.id);
    // An old client still commits after appending.
    let committed = store
        .commit_attachment(&scope.org_id, session_id, "att_a", Some(&event.id), 6)
        .await
        .unwrap();
    assert_eq!(committed.event_id.as_deref(), Some(event.id.as_str()));
    // Two members naming the same attachment at once both publish.
    let only_a = vec!["att_a".to_string()];
    let (first, second) = tokio::join!(
        store.append_session_event_with_attachments(
            message_naming_attachments(&scope, session_id, "op_one", &["att_a"]),
            &only_a,
        ),
        store.append_session_event_with_attachments(
            message_naming_attachments(&scope, session_id, "op_two", &["att_a"]),
            &only_a,
        )
    );
    first.unwrap();
    second.unwrap();
    assert_eq!(
        store.attachment_reference_event(&scope.org_id, session_id, "att_a").await.unwrap().map(|event| event.id),
        Some(event.id.clone())
    );
    // A message that names an attachment whose bytes are gone reads as a placeholder.
    let unavailable = store
        .mark_attachment_unavailable(&scope.org_id, session_id, "att_c", 7)
        .await
        .unwrap();
    assert_eq!(unavailable.status, "unavailable");

    // Tenants see only their own objects; the maintenance flag opens these
    // four tables and nothing else.
    assert!(store.object(&other.org_id, &uploaded[0].id).await.unwrap().is_none());
    let (mut app, app_connection) = tokio_postgres::connect(&app_url, NoTls).await.unwrap();
    let app_task = tokio::spawn(async move { app_connection.await.unwrap() });
    let mut write_b = object_write(&other, ObjectPurpose::TeamFile, ObjectStatus::Stored);
    write_b.created_by_user_id = Some(other.user_id.clone());
    let orphan_b = objects.put_stream(write_b, object_body(b"tenant b"), 0).await.unwrap();
    assert_eq!(count_rows(&mut app, "SELECT count(*) FROM objects", &[]).await, 0);
    assert_eq!(count_rows(&mut app, "SELECT count(*) FROM objects", &[("app.tenant_id", &scope.org_id)]).await, 2);
    assert_eq!(count_rows(&mut app, "SELECT count(*) FROM objects", &[("app.object_maintenance", "reap")]).await, 3);
    assert_eq!(count_rows(&mut app, "SELECT count(*) FROM chat_attachments", &[("app.object_maintenance", "reap")]).await, 0);
    assert_eq!(count_rows(&mut app, "SELECT count(*) FROM workspace_object_usage", &[("app.object_maintenance", "reap")]).await, 2);
    let tenant_insert = {
        let transaction = app.transaction().await.unwrap();
        transaction.execute("SELECT set_config('app.tenant_id', $1, true)", &[&scope.org_id]).await.unwrap();
        let result = transaction
            .execute(
                "INSERT INTO objects (id, org_id, workspace_id, purpose, storage_key, byte_length, sha256, media_type, status, created_at, updated_at) \
                 VALUES ('obj_forged', $1, $2, 'team_file', 'forged', 0, $3, 'text/plain', 'stored', 0, 0)",
                &[&other.org_id, &other.workspace_id, &object_sha(b"")],
            )
            .await;
        transaction.rollback().await.unwrap();
        result
    };
    assert!(tenant_insert.is_err(), "a tenant cannot write another tenant's object");

    // Part-by-part uploads: one open upload holds its declared bytes.
    let reservation = |key: &str, body: &[u8]| Reservation {
        org_id: scope.org_id.clone(),
        workspace_id: scope.workspace_id.clone(),
        purpose: ObjectPurpose::TeamFile,
        created_by_user_id: scope.user_id.clone(),
        idempotency_key: key.into(),
        byte_length: body.len() as i64,
        sha256: object_sha(body),
        media_type: "text/plain".into(),
        quota_bytes: None,
    };
    let upload = objects.reserve(reservation("team-1", b"team file"), 8).await.unwrap();
    assert_eq!(objects.reserve(reservation("team-1", b"team file"), 9).await.unwrap().id, upload.id);
    assert!(matches!(
        objects.reserve(reservation("team-1", b"other bytes"), 9).await,
        Err(cognia_collab_server::object_layer::ObjectError::Store(StoreError::Conflict(_)))
    ));
    assert_eq!(store.usage(&scope.org_id, &scope.workspace_id).await.unwrap().reserved_bytes, 9);
    // The per-person cap holds under concurrent reservations.
    let (left, right) = tokio::join!(
        objects.reserve(reservation("team-2", b"two"), 10),
        objects.reserve(reservation("team-3", b"three"), 10)
    );
    assert_eq!([left.is_ok(), right.is_ok()].iter().filter(|ok| **ok).count(), 1);
    let extra = if left.is_ok() { left.unwrap() } else { right.unwrap() };
    objects.abort(&scope.org_id, &extra.id, 11).await.unwrap();
    objects
        .put_part(&scope.org_id, &upload.id, 1, &object_sha(b"team file"), bytes::Bytes::from_static(b"team file"), 12)
        .await
        .unwrap();
    let team_object = objects.complete(&scope.org_id, &upload.id, 13).await.unwrap();
    assert_eq!(objects.complete(&scope.org_id, &upload.id, 14).await.unwrap(), team_object);
    assert_eq!(store.upload(&scope.org_id, &upload.id).await.unwrap().unwrap().status, UploadStatus::Completed);
    let usage = store.usage(&scope.org_id, &scope.workspace_id).await.unwrap();
    assert_eq!((usage.byte_count, usage.object_count, usage.reserved_bytes), (20, 3, 0));

    // Deleting an attachment releases its object and queues its bytes.
    let deleted = store.delete_attachment(&scope.org_id, session_id, "att_b", 15).await.unwrap();
    assert_eq!(deleted.status, "deleted");
    assert!(store.object(&scope.org_id, &uploaded[1].id).await.unwrap().is_none());
    assert_eq!(
        count_rows(&mut admin, &format!("SELECT count(*) FROM object_reclaims WHERE storage_key = '{}'", uploaded[1].storage_key), &[]).await,
        1
    );
    // Deleting the conversation cascades to its attachments and their objects.
    let current = store
        .list_sessions(&scope.org_id, &scope.user_id, None)
        .await
        .unwrap()
        .into_iter()
        .find(|session| session.id == session_id)
        .unwrap();
    store
        .patch_session(&scope.org_id, session_id, None, Some(SessionStatus::Deleting), None, "op-delete", current.revision, 16)
        .await
        .unwrap();
    store.delete_session_data(&scope.org_id, session_id).await.unwrap();
    assert!(store.object(&scope.org_id, &uploaded[0].id).await.unwrap().is_none());
    let usage = store.usage(&scope.org_id, &scope.workspace_id).await.unwrap();
    assert_eq!((usage.byte_count, usage.object_count), (9, 1), "only the team file is left");

    // One reaper pass covers every tenant: tenant B's orphan goes, the
    // committed team file stays, and the queue drains its bytes.
    let (counts, reclaimed) = objects.reap(ORPHAN_GRACE_MS + 1).await.unwrap();
    assert_eq!(counts.collected_objects, 1);
    assert!(store.object(&other.org_id, &orphan_b.id).await.unwrap().is_none());
    assert!(store.object(&scope.org_id, &team_object.id).await.unwrap().is_some());
    assert_eq!(reclaimed, 2, "the two keys the uploads replaced; trigger-queued keys wait for the wall clock");
    // Much later, the team file nobody committed is an orphan too, and its
    // bytes go in the same pass that collects it.
    let (counts, reclaimed) = objects.reap(i64::MAX / 4).await.unwrap();
    assert_eq!(counts.collected_objects, 1);
    assert_eq!(reclaimed, 4, "two attachments, tenant B's orphan and the team file");
    assert_eq!(count_rows(&mut admin, "SELECT count(*) FROM object_reclaims", &[]).await, 0);
    for key in [&uploaded[0].storage_key, &uploaded[1].storage_key, &orphan_b.storage_key, &team_object.storage_key] {
        assert!(objects.read_key(key, None).await.is_err(), "{key} must be deleted");
    }
    for tenant in [&scope, &other] {
        let usage = store.usage(&tenant.org_id, &tenant.workspace_id).await.unwrap();
        assert_eq!((usage.byte_count, usage.object_count, usage.reserved_bytes), (0, 0, 0), "{}", tenant.org_id);
    }

    drop((app, admin, admin_store, objects, store));
    app_task.await.unwrap();
    admin_task.await.unwrap();
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance"]
async fn object_layer_migration_registers_committed_attachments_in_postgres() {
    use cognia_collab_server::chat::SessionStatus;
    use cognia_collab_server::chat_store::{ChatStore, NewSharedSession};

    let database = TestDatabase::create().await;
    let store = PgStore::connect_admin(&database.url, 2).await.unwrap();
    let scope = bootstrap("objects_backfill");
    store.bootstrap_operator(&scope).await.unwrap();
    store
        .create_session(NewSharedSession {
            isolation_scope: cognia_collab_server::chat::SessionIsolationScope::WorkspaceShared,
            id: "backfill_session".into(),
            org_id: scope.org_id.clone(),
            workspace_id: scope.workspace_id.clone(),
            title: "Backfill".into(),
            status: SessionStatus::Active,
            created_by_user_id: scope.user_id.clone(),
            now: 1,
            operation_id: "backfill-create".into(),
        })
        .await
        .unwrap();
    store
        .create_attachment(shared_attachment(&scope, "backfill_session", "att_old", b"old bytes"))
        .await
        .unwrap();
    store
        .create_attachment(shared_attachment(&scope, "backfill_session", "att_pending", b"never sent"))
        .await
        .unwrap();
    let (client, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let task = tokio::spawn(async move { connection.await.unwrap() });
    // What a server from before the object layer left behind.
    client
        .execute("UPDATE chat_attachments SET status = 'available' WHERE id = 'att_old'", &[])
        .await
        .unwrap();
    client
        .batch_execute(include_str!("../migrations/0021_object_layer.sql"))
        .await
        .unwrap();
    let row = client
        .query_one(
            "SELECT a.object_id, o.id, o.storage_key, o.status, o.byte_length \
             FROM chat_attachments a JOIN objects o ON o.id = a.object_id WHERE a.id = 'att_old'",
            &[],
        )
        .await
        .unwrap();
    let expected_id: String = client
        .query_one("SELECT 'obj_' || md5($1)", &[&format!("{}/att_old", scope.org_id)])
        .await
        .unwrap()
        .get(0);
    assert_eq!(row.get::<_, String>(1), expected_id);
    assert_eq!(row.get::<_, String>(2), format!("{}/{}/backfill_session/att_old", scope.org_id, scope.workspace_id));
    assert_eq!((row.get::<_, String>(3).as_str(), row.get::<_, i64>(4)), ("referenced", 9));
    let pending: Option<String> = client
        .query_one("SELECT object_id FROM chat_attachments WHERE id = 'att_pending'", &[])
        .await
        .unwrap()
        .get(0);
    assert_eq!(pending, None, "only committed attachments are registered");
    let usage = client
        .query_one("SELECT byte_count, object_count FROM workspace_object_usage WHERE org_id = $1", &[&scope.org_id])
        .await
        .unwrap();
    assert_eq!((usage.get::<_, i64>(0), usage.get::<_, i64>(1)), (9, 1));
    // The relaxed size check and the new status are in place.
    client
        .execute("UPDATE chat_attachments SET status = 'unavailable', byte_length = 60000000 WHERE id = 'att_pending'", &[])
        .await
        .unwrap();
    drop((client, store));
    task.await.unwrap();
    database.cleanup().await;
}

// ── Team files (ADR-0262 S3) ─────────────────────────────────────────────────
//
// Every rule only PostgreSQL can break: path decisions under concurrent
// commits, the live-path index during a folder move, the quota lock, token
// standing, the sweeper's cross-tenant door, the pin foreign key and RLS.

struct TeamFilesHttp {
    state: cognia_collab_server::AppState,
    org: String,
    workspace: String,
}

impl TeamFilesHttp {
    fn grant(&self, user: &str) -> String {
        use cognia_tenant_auth::{grant::GrantClaims, OrgId, UserId};
        let claims = GrantClaims::issue(
            UserId::parse(user).unwrap(),
            OrgId::parse(&self.org).unwrap(),
            None,
            std::time::Duration::from_secs(300),
        )
        .unwrap();
        format!("Bearer {}", self.state.signer.sign(&claims).unwrap())
    }

    async fn raw(
        &self,
        method: &str,
        suffix: &str,
        auth: &str,
        body: axum::body::Body,
        headers: &[(&str, String)],
    ) -> (axum::http::StatusCode, bytes::Bytes) {
        use tower::ServiceExt;
        let mut request = axum::http::Request::builder()
            .method(method)
            .uri(format!(
                "/v1/orgs/{}/workspaces/{}/team-files{suffix}",
                self.org, self.workspace
            ))
            .header("authorization", auth);
        for (name, value) in headers {
            request = request.header(*name, value.as_str());
        }
        let response = cognia_collab_server::router(self.state.clone())
            .oneshot(request.body(body).unwrap())
            .await
            .unwrap();
        let status = response.status();
        (
            status,
            axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap(),
        )
    }

    async fn call(
        &self,
        method: &str,
        suffix: &str,
        auth: &str,
        body: serde_json::Value,
    ) -> (axum::http::StatusCode, serde_json::Value) {
        let (status, bytes) = if body.is_null() {
            self.raw(method, suffix, auth, axum::body::Body::empty(), &[])
                .await
        } else {
            let headers = [("content-type", "application/json".to_owned())];
            self.raw(
                method,
                suffix,
                auth,
                axum::body::Body::from(body.to_string()),
                &headers,
            )
            .await
        };
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null),
        )
    }

    async fn reserve(
        &self,
        auth: &str,
        path: &str,
        body: &[u8],
        base: serde_json::Value,
        key: &str,
    ) -> (axum::http::StatusCode, serde_json::Value) {
        let mut request = serde_json::json!({
            "path": path,
            "byteLength": body.len(),
            "sha256": object_sha(body),
            "mediaType": "application/octet-stream",
            "idempotencyKey": key,
        });
        request
            .as_object_mut()
            .unwrap()
            .extend(base.as_object().unwrap().clone());
        self.call("POST", "/uploads", auth, request).await
    }

    /// Sends the whole body as part 1 (every body here is under one part).
    async fn send(
        &self,
        auth: &str,
        reserved: &serde_json::Value,
        body: &[u8],
    ) -> axum::http::StatusCode {
        if body.is_empty() {
            return axum::http::StatusCode::OK;
        }
        let id = reserved["upload"]["id"].as_str().unwrap();
        let headers = [("x-cognia-sha256", object_sha(body))];
        let suffix = format!("/uploads/{id}/parts/1");
        self.raw(
            "PUT",
            &suffix,
            auth,
            axum::body::Body::from(body.to_vec()),
            &headers,
        )
        .await
        .0
    }

    async fn complete(
        &self,
        auth: &str,
        reserved: &serde_json::Value,
        body: serde_json::Value,
    ) -> (axum::http::StatusCode, serde_json::Value) {
        let id = reserved["upload"]["id"].as_str().unwrap();
        self.call("POST", &format!("/uploads/{id}/complete"), auth, body)
            .await
    }

    async fn upload(
        &self,
        auth: &str,
        path: &str,
        body: &[u8],
        base: serde_json::Value,
        key: &str,
    ) -> (axum::http::StatusCode, serde_json::Value) {
        let (status, reserved) = self.reserve(auth, path, body, base, key).await;
        if status != axum::http::StatusCode::CREATED {
            return (status, reserved);
        }
        assert_eq!(
            self.send(auth, &reserved, body).await,
            axum::http::StatusCode::OK
        );
        self.complete(auth, &reserved, serde_json::json!({})).await
    }

    async fn paths(&self, auth: &str, query: &str) -> Vec<String> {
        let (status, list) = self.call("GET", query, auth, serde_json::Value::Null).await;
        assert_eq!(status, axum::http::StatusCode::OK, "{list}");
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
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL instance and two database roles"]
async fn team_files_hold_their_rules_under_concurrency_and_rls_in_postgres() {
    use axum::http::StatusCode;
    use cognia_collab_server::object_layer::{ObjectLayer, ObjectLimits, ObjectRecordStore};
    use cognia_collab_server::object_storage::ObjectStorage;
    use cognia_collab_server::team_files::TRASH_RETENTION_MS;
    use cognia_collab_server::team_files_store::TeamFileStore;
    use cognia_tenant_auth::{grant::GrantSigner, oidc::TestAuthenticator, OrgRole, WorkspaceRole};
    use serde_json::{json, Value};
    use std::sync::atomic::{AtomicI64, Ordering};
    use std::sync::Arc;

    let database = TestDatabase::create().await;
    let admin_url = database.url.clone();
    let app_url = TestDatabase::url_for(
        &std::env::var("COLLAB_RLS_APP_DATABASE_URL").expect("COLLAB_RLS_APP_DATABASE_URL"),
        &database.name,
    );
    let admin_store = PgStore::connect_admin(&admin_url, 2).await.unwrap();
    let owner = bootstrap("tf_owner");
    let other = bootstrap("tf_other");
    admin_store.bootstrap_operator(&owner).await.unwrap();
    admin_store.bootstrap_operator(&other).await.unwrap();
    let mut people = Vec::new();
    for (name, role) in [
        ("tf_member", WorkspaceRole::Member),
        ("tf_second", WorkspaceRole::Member),
        ("tf_viewer", WorkspaceRole::Viewer),
    ] {
        let mut person = bootstrap(name);
        person.org_id = owner.org_id.clone();
        person.logto_organization_id = owner.logto_organization_id.clone();
        person.workspace_id = owner.workspace_id.clone();
        admin_store.bootstrap_operator(&person).await.unwrap();
        admin_store
            .set_org_member(
                &owner.org_id,
                &person.user_id,
                OrgRole::Member,
                standing_context(&owner.user_id),
            )
            .await
            .unwrap();
        admin_store
            .set_workspace_member(
                &owner.org_id,
                &owner.workspace_id,
                &person.user_id,
                role,
                standing_context(&owner.user_id),
            )
            .await
            .unwrap();
        people.push(person.user_id);
    }
    let (member, second, viewer) = (people[0].clone(), people[1].clone(), people[2].clone());
    let (mut admin, admin_connection) = tokio_postgres::connect(&admin_url, NoTls).await.unwrap();
    let admin_task = tokio::spawn(async move { admin_connection.await.unwrap() });
    admin
        .batch_execute(include_str!("../migrations/0022_team_files.sql"))
        .await
        .expect("migration 0022 must apply twice");
    admin
        .batch_execute(include_str!("../migrations/0023_team_file_pin_leases.sql"))
        .await
        .expect("migration 0023 must apply twice");
    admin
        .batch_execute(include_str!("../migrations/0024_team_files_hardening.sql"))
        .await
        .expect("migration 0024 must apply twice");
    admin
        .batch_execute(include_str!(
            "../migrations/0025_team_file_folders_and_grants.sql"
        ))
        .await
        .expect("migration 0025 must apply twice");
    admin
        .batch_execute(include_str!(
            "../migrations/0042_team_file_request_outcomes.sql"
        ))
        .await
        .expect("migration 0042 must apply twice");
    admin
        .batch_execute(include_str!("../migrations/0043_team_file_trash_batches.sql"))
        .await
        .expect("migration 0043 must apply twice");

    let store = Arc::new(
        PgStore::connect_with_options(
            &app_url,
            8,
            PgConnectOptions {
                migration_database_url: Some(&admin_url),
                ..PgConnectOptions::default()
            },
        )
        .await
        .unwrap(),
    );
    assert_eq!(
        store.rls_status(),
        cognia_collab_server::store::RlsStatus::Enforced
    );
    let objects = Arc::new(ObjectLayer::new(
        Arc::new(ObjectStorage::in_memory()),
        store.clone(),
        ObjectLimits::default(),
    ));
    let clock = Arc::new(AtomicI64::new(1_000_000));
    let tick = clock.clone();
    let mut state = cognia_collab_server::AppState::new(
        store.clone(),
        GrantSigner::new(&[3; 32]).unwrap(),
        Arc::new(TestAuthenticator),
    )
    .with_team_file_store(store.clone())
    .with_file_sharing_store(store.clone())
    .with_objects(objects.clone());
    state.now = Arc::new(move || tick.load(Ordering::SeqCst));
    let http = TeamFilesHttp {
        state,
        org: owner.org_id.clone(),
        workspace: owner.workspace_id.clone(),
    };
    let owner_auth = http.grant(&owner.user_id);
    let member_auth = http.grant(&member);
    let second_auth = http.grant(&second);
    let viewer_auth = http.grant(&viewer);
    let usage = || async {
        ObjectRecordStore::usage(&*store, &owner.org_id, &owner.workspace_id)
            .await
            .unwrap()
    };

    // An upload lands; a later version keeps the entry's spelling; a stale
    // base conflicts; a retried completion is the same version.
    let (status, first) = http
        .upload(
            &member_auth,
            "Docs/Plan.md",
            b"one",
            json!({"mustNotExist": true}),
            "plan-1",
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{first}");
    let entry_id = first["entry"]["id"].as_str().unwrap().to_owned();
    let v1 = first["version"]["id"].as_str().unwrap().to_owned();
    let (status, plan_v2) = http
        .upload(
            &member_auth,
            "docs/plan.md",
            b"two",
            json!({"baseVersionId": v1}),
            "plan-2",
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{plan_v2}");
    assert_eq!(
        (
            plan_v2["entry"]["id"].as_str(),
            plan_v2["entry"]["path"].as_str()
        ),
        (Some(entry_id.as_str()), Some("Docs/Plan.md"))
    );
    assert_eq!(plan_v2["version"]["entryRevision"], 2);
    let v2 = plan_v2["version"]["id"].as_str().unwrap().to_owned();
    let (status, stale) = http
        .upload(
            &member_auth,
            "Docs/Plan.md",
            b"three",
            json!({"baseVersionId": v1}),
            "plan-3",
        )
        .await;
    assert_eq!(
        (status, stale["reason"].as_str()),
        (StatusCode::CONFLICT, Some("version_mismatch")),
        "{stale}"
    );
    let (_, reserved) = http
        .reserve(
            &member_auth,
            "retry.bin",
            b"retry",
            json!({"mustNotExist": true}),
            "retry",
        )
        .await;
    assert_eq!(
        http.send(&member_auth, &reserved, b"retry").await,
        StatusCode::OK
    );
    let (status, done) = http.complete(&member_auth, &reserved, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{done}");
    let (status, again) = http.complete(&member_auth, &reserved, Value::Null).await;
    assert_eq!(
        (status, &again["version"]["id"]),
        (StatusCode::OK, &done["version"]["id"])
    );
    let retry_entry = done["entry"]["id"].as_str().unwrap().to_owned();

    // Two completions racing for one new path (in two spellings): one entry,
    // one conflict.
    let (_, left) = http
        .reserve(
            &member_auth,
            "race.txt",
            b"left",
            json!({"mustNotExist": true}),
            "race-l",
        )
        .await;
    let (_, right) = http
        .reserve(
            &second_auth,
            "RACE.txt",
            b"right",
            json!({"mustNotExist": true}),
            "race-r",
        )
        .await;
    assert_eq!(
        http.send(&member_auth, &left, b"left").await,
        StatusCode::OK
    );
    assert_eq!(
        http.send(&second_auth, &right, b"right").await,
        StatusCode::OK
    );
    let ((l_status, l_body), (r_status, r_body)) = tokio::join!(
        http.complete(&member_auth, &left, json!({})),
        http.complete(&second_auth, &right, json!({}))
    );
    let mut outcomes = [l_status, r_status];
    outcomes.sort();
    assert_eq!(
        outcomes,
        [StatusCode::OK, StatusCode::CONFLICT],
        "{l_body} {r_body}"
    );
    let loser = if l_status == StatusCode::CONFLICT {
        &l_body
    } else {
        &r_body
    };
    assert_eq!(loser["reason"], "exists");
    let race_path = if l_status == StatusCode::OK {
        "race.txt"
    } else {
        "RACE.txt"
    };
    // Case clashes, with a file and with a folder, are refused too.
    let (status, clash) = http
        .upload(
            &member_auth,
            "DOCS/PLAN.MD",
            b"x",
            json!({"mustNotExist": true}),
            "clash",
        )
        .await;
    assert_eq!(
        (status, clash["reason"].as_str()),
        (StatusCode::CONFLICT, Some("exists")),
        "{clash}"
    );
    let (status, clash) = http
        .upload(
            &member_auth,
            "docs",
            b"x",
            json!({"mustNotExist": true}),
            "clash-folder",
        )
        .await;
    assert_eq!(
        (status, clash["reason"].as_str()),
        (StatusCode::CONFLICT, Some("folder_clash")),
        "{clash}"
    );

    // A folder move whose new paths overlap its old ones (a/b/b/c becomes
    // a/b/c while a/b/c becomes a/c) passes the live-path index.
    for path in ["a/b/c", "a/b/b/c"] {
        let (status, body) = http
            .upload(
                &member_auth,
                path,
                path.as_bytes(),
                json!({"mustNotExist": true}),
                path,
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    let (status, moved) = http
        .call(
            "POST",
            "/folders/move",
            &member_auth,
            json!({"from": "a/b", "to": "a"}),
        )
        .await;
    assert_eq!(
        (status, moved["moved"].as_u64()),
        (StatusCode::OK, Some(2)),
        "{moved}"
    );
    assert_eq!(
        http.paths(&member_auth, "?recursive=true&prefix=a").await,
        ["file:a/b/c", "file:a/c"]
    );
    let (status, bytes) = http
        .raw(
            "GET",
            "/content?path=a/b/c",
            &member_auth,
            axum::body::Body::empty(),
            &[],
        )
        .await;
    assert_eq!(
        (status, bytes.as_ref()),
        (StatusCode::OK, b"a/b/b/c".as_slice())
    );

    // Listing derives folders and orders by key in byte order; pages by cursor.
    let root = vec![
        "folder:a".to_owned(),
        "folder:Docs".to_owned(),
        format!("file:{race_path}"),
        "file:retry.bin".to_owned(),
    ];
    assert_eq!(http.paths(&viewer_auth, "").await, root);
    let (_, page) = http
        .call("GET", "?limit=2", &member_auth, Value::Null)
        .await;
    let cursor = page["nextCursor"].as_str().unwrap().to_owned();
    assert_eq!(
        http.paths(&member_auth, &format!("?limit=2&cursor={cursor}"))
            .await,
        root[2..]
    );
    // Views filter in SQL.
    let (status, body) = http
        .upload(
            &owner_auth,
            "agent/out.txt",
            b"agent",
            json!({"mustNotExist": true, "source": {"method": "agent", "runId": "run_pg"}}),
            "agent",
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        http.paths(&member_auth, "?recursive=true&view=agent").await,
        ["file:agent/out.txt"]
    );
    assert_eq!(
        http.paths(&member_auth, "?view=agent").await,
        ["folder:agent"]
    );
    assert!(http
        .paths(&owner_auth, "?recursive=true&view=mine")
        .await
        .is_empty());
    assert!(http
        .paths(&owner_auth, "?recursive=true&view=others")
        .await
        .contains(&"file:Docs/Plan.md".to_owned()));

    // Two reservations racing for the last room under a quota: one fits.
    let used = usage().await;
    let quota = used.byte_count + used.reserved_bytes + 10;
    let (status, saved) = http
        .call("PUT", "/settings", &owner_auth, json!({"quotaBytes": quota, "retentionMode": "versions", "retentionValue": 1, "baseRevision": 0}))
        .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    let ((a, a_body), (b, b_body)) = tokio::join!(
        http.reserve(
            &member_auth,
            "q1.bin",
            b"123456",
            json!({"mustNotExist": true}),
            "q1"
        ),
        http.reserve(
            &second_auth,
            "q2.bin",
            b"abcdef",
            json!({"mustNotExist": true}),
            "q2"
        )
    );
    let mut outcomes = [a, b];
    outcomes.sort();
    assert_eq!(
        outcomes,
        [StatusCode::CREATED, StatusCode::FORBIDDEN],
        "{a_body} {b_body}"
    );
    let refused = if a == StatusCode::FORBIDDEN {
        &a_body
    } else {
        &b_body
    };
    assert_eq!(refused["reason"], "quota_exceeded");
    assert_eq!(usage().await.reserved_bytes, used.reserved_bytes + 6);
    let (status, saved) = http
        .call("PUT", "/settings", &owner_auth, json!({"quotaBytes": null, "retentionMode": "versions", "retentionValue": 1, "baseRevision": 1}))
        .await;
    assert_eq!(status, StatusCode::OK, "{saved}");

    // A member removed mid-upload cannot finish.
    let (status, half) = http
        .reserve(
            &second_auth,
            "half.bin",
            b"ab",
            json!({"force": true}),
            "half",
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{half}");
    admin_store
        .remove_workspace_member(
            &owner.org_id,
            &owner.workspace_id,
            &second,
            standing_context(&owner.user_id),
        )
        .await
        .unwrap();
    assert_eq!(
        http.send(&second_auth, &half, b"ab").await,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        http.complete(&second_auth, &half, json!({})).await.0,
        StatusCode::NOT_FOUND
    );

    // Tokens: the scope and the issuer's current role decide; revocation ends one.
    let (status, issued) = http
        .call(
            "POST",
            "/tokens",
            &member_auth,
            json!({"name": "ci", "scope": "read_write"}),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{issued}");
    let token = format!("Bearer {}", issued["secret"].as_str().unwrap());
    let (status, uploaded) = http
        .upload(
            &token,
            "ci/build.bin",
            b"",
            json!({"mustNotExist": true}),
            "ci",
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{uploaded}");
    assert_eq!(uploaded["version"]["uploadMethod"], "token");
    assert_eq!(uploaded["version"]["uploadedByUserId"], member.as_str());
    assert_eq!(
        http.call(
            "POST",
            "/tokens",
            &viewer_auth,
            json!({"name": "ci", "scope": "read_write"})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    admin_store
        .set_workspace_member(
            &owner.org_id,
            &owner.workspace_id,
            &member,
            WorkspaceRole::Viewer,
            standing_context(&owner.user_id),
        )
        .await
        .unwrap();
    assert_eq!(
        http.reserve(&token, "ci/x", b"x", json!({"force": true}), "ci-x")
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        http.call("GET", "", &token, Value::Null).await.0,
        StatusCode::OK
    );
    admin_store
        .set_workspace_member(
            &owner.org_id,
            &owner.workspace_id,
            &member,
            WorkspaceRole::Member,
            standing_context(&owner.user_id),
        )
        .await
        .unwrap();
    let token_id = issued["token"]["id"].as_str().unwrap();
    let tokens = store.tokens(&owner.org_id, &owner.workspace_id, Some(&member)).await.unwrap();
    assert!(tokens.iter().any(|row| row.id == token_id && row.last_used_at.is_some()));
    assert_eq!(
        http.call(
            "DELETE",
            &format!("/tokens/{token_id}"),
            &member_auth,
            Value::Null
        )
        .await
        .0,
        StatusCode::OK
    );
    assert_eq!(
        http.call("GET", "", &token, Value::Null).await.0,
        StatusCode::UNAUTHORIZED
    );

    // Retention keeps the current and the pinned versions; the rest go, and
    // their objects leave the usage.
    let (status, plan_v3) = http
        .upload(
            &member_auth,
            "Docs/Plan.md",
            b"three",
            json!({"baseVersionId": v2}),
            "plan-3b",
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{plan_v3}");
    let v3 = plan_v3["version"]["id"].as_str().unwrap().to_owned();
    let pin = json!({"holderKind": "run", "holderId": "run_pg"});
    let (status, pinned) = http
        .call("POST", &format!("/versions/{v1}/pins"), &member_auth, pin)
        .await;
    assert_eq!(status, StatusCode::CREATED, "{pinned}");
    let refused = admin
        .execute("DELETE FROM team_file_versions WHERE id = $1", &[&v1])
        .await;
    assert!(
        refused.is_err(),
        "the foreign key refuses to delete a pinned version"
    );
    let objects_before = usage().await.object_count;
    let swept = TeamFileStore::sweep(&*store, clock.load(Ordering::SeqCst), 100)
        .await
        .unwrap();
    assert_eq!(
        (swept.pruned_versions, swept.purged_entries),
        (1, 0),
        "v2 alone: v3 is current and v1 pinned"
    );
    let (_, versions) = http
        .call(
            "GET",
            &format!("/entries/{entry_id}/versions"),
            &member_auth,
            Value::Null,
        )
        .await;
    let kept: Vec<&str> = versions["versions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["id"].as_str().unwrap())
        .collect();
    assert_eq!(kept, [v3.as_str(), v1.as_str()]);
    assert_eq!(usage().await.object_count, objects_before - 1);

    // A pin is a lease (ADR-0262 S6): one nobody renews lapses, and the next
    // sweep removes it; the run's own pin, still within its lease, stays.
    let short = json!({"holderKind": "run", "holderId": "run_short", "ttlMs": 60_000});
    let (status, body) = http
        .call("POST", &format!("/versions/{v3}/pins"), &member_auth, short)
        .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    clock.fetch_add(60_001, Ordering::SeqCst);
    let swept = TeamFileStore::sweep(&*store, clock.load(Ordering::SeqCst), 100)
        .await
        .unwrap();
    assert_eq!(swept.expired_pins, 1, "only the lapsed lease");
    assert_eq!(
        count_rows(
            &mut admin,
            "SELECT count(*) FROM team_file_pins WHERE holder_id = 'run_pg'",
            &[]
        )
        .await,
        1
    );

    // A live entry must first be trashed, even when it also has a pin.
    let (status, body) = http
        .call(
            "DELETE",
            &format!("/entries/{entry_id}"),
            &owner_auth,
            Value::Null,
        )
        .await;
    assert_eq!(
        (status, body["reason"].as_str()),
        (StatusCode::CONFLICT, Some("not_trashed")),
        "{body}"
    );
    for id in [&entry_id, &retry_entry] {
        let (status, body) = http
            .call(
                "POST",
                &format!("/entries/{id}/trash"),
                &member_auth,
                json!({"force": true}),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    // Once trashed, the pin still blocks permanent deletion.
    let (status, body) = http
        .call(
            "DELETE",
            &format!("/entries/{entry_id}"),
            &owner_auth,
            Value::Null,
        )
        .await;
    assert_eq!(
        (status, body["reason"].as_str()),
        (StatusCode::CONFLICT, Some("pinned")),
        "{body}"
    );
    let (_, trash) = http
        .call("GET", "/trash?limit=1", &member_auth, Value::Null)
        .await;
    let cursor = trash["nextCursor"].as_str().unwrap().to_owned();
    let (_, rest) = http
        .call(
            "GET",
            &format!("/trash?limit=1&cursor={cursor}"),
            &member_auth,
            Value::Null,
        )
        .await;
    let mut trashed = vec![
        trash["items"][0]["id"].as_str().unwrap(),
        rest["items"][0]["id"].as_str().unwrap(),
    ];
    trashed.sort();
    let mut expected = vec![entry_id.as_str(), retry_entry.as_str()];
    expected.sort();
    assert_eq!(trashed, expected);
    clock.fetch_add(TRASH_RETENTION_MS + 1, Ordering::SeqCst);
    // A run still going renews its lease, so the pin outlives the month.
    let renew = json!({"holderKind": "run", "holderId": "run_pg"});
    let (status, renewed) = http
        .call("POST", &format!("/versions/{v1}/pins"), &member_auth, renew)
        .await;
    assert_eq!(status, StatusCode::CREATED, "{renewed}");
    assert!(renewed["expiresAt"].as_i64().unwrap() > clock.load(Ordering::SeqCst));
    let swept = TeamFileStore::sweep(&*store, clock.load(Ordering::SeqCst), 100)
        .await
        .unwrap();
    assert_eq!(
        swept.purged_entries, 1,
        "the pinned entry stays in the trash"
    );
    let (status, kept) = http
        .call(
            "GET",
            &format!("/entries/{entry_id}"),
            &member_auth,
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{kept}");
    assert!(kept["trashedAt"].is_i64(), "{kept}");
    assert_eq!(
        http.call(
            "GET",
            &format!("/entries/{retry_entry}"),
            &member_auth,
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    let queued = count_rows(&mut admin, "SELECT count(*) FROM object_reclaims", &[]).await;
    assert!(
        queued >= 2,
        "the pruned version's and the purged entry's objects queue their bytes, got {queued}"
    );

    // RLS: another tenant sees and writes none of it; only the sweeper's
    // door crosses tenants.
    let (mut app, app_connection) = tokio_postgres::connect(&app_url, NoTls).await.unwrap();
    let app_task = tokio::spawn(async move { app_connection.await.unwrap() });
    for table in [
        "team_file_entries",
        "team_file_versions",
        "team_file_pins",
        "team_file_uploads",
        "workspace_team_file_settings",
        "team_file_tokens",
    ] {
        let sql = format!("SELECT count(*) FROM {table}");
        assert_eq!(
            count_rows(&mut app, &sql, &[("app.tenant_id", other.org_id.as_str())]).await,
            0,
            "{table}"
        );
        assert_eq!(count_rows(&mut app, &sql, &[]).await, 0, "{table} unscoped");
        assert!(
            count_rows(&mut app, &sql, &[("app.tenant_id", owner.org_id.as_str())]).await > 0,
            "{table}"
        );
        assert!(
            count_rows(&mut app, &sql, &[("app.team_files_maintenance", "sweep")]).await > 0,
            "{table}"
        );
    }
    let forged = {
        let transaction = app.transaction().await.unwrap();
        transaction
            .execute(
                "SELECT set_config('app.tenant_id', $1, true)",
                &[&other.org_id],
            )
            .await
            .unwrap();
        let touched = transaction
            .execute(
                "UPDATE team_file_entries SET path = 'stolen' WHERE org_id = $1",
                &[&owner.org_id],
            )
            .await
            .unwrap();
        transaction.rollback().await.unwrap();
        touched
    };
    assert_eq!(forged, 0, "a tenant cannot touch another tenant's entries");
    let other_http = TeamFilesHttp {
        state: http.state.clone(),
        org: other.org_id.clone(),
        workspace: other.workspace_id.clone(),
    };
    let other_auth = other_http.grant(&other.user_id);
    assert!(other_http
        .paths(&other_auth, "?recursive=true")
        .await
        .is_empty());
    assert_eq!(
        other_http
            .call(
                "GET",
                &format!("/entries/{entry_id}"),
                &other_auth,
                Value::Null
            )
            .await
            .0,
        StatusCode::NOT_FOUND
    );

    drop((app, admin, http, other_http, store, objects, admin_store));
    app_task.await.unwrap();
    admin_task.await.unwrap();
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires a real PostgreSQL instance and two database roles"]
async fn shared_workspace_lifecycle_seat_expiry_and_purge_in_postgres() {
    use cognia_collab_server::model::{ActorKind, CollabActor, IssuePriority, IssueStatus};
    use cognia_collab_server::store::{
        AuthorizationContext, NewIssue, PurgeableWorkspace, StoreError, WorkspaceChange, WorkspaceState, RETIRE_GRACE_MS,
    };
    use cognia_tenant_auth::WorkspaceRole;

    let database = TestDatabase::create().await;
    let admin_url = database.url.clone();
    let app_url = TestDatabase::url_for(
        &std::env::var("COLLAB_RLS_APP_DATABASE_URL")
            .expect("COLLAB_RLS_APP_DATABASE_URL must name a non-BYPASSRLS application role"),
        &database.name,
    );
    let admin_store = PgStore::connect_admin(&admin_url, 2).await.unwrap();
    let scope = bootstrap("lifecycle");
    admin_store.bootstrap_operator(&scope).await.unwrap();
    // The application role, so migrations 0027 and 0028's finder policies
    // and the tenant policies are what the sweepers run under.
    let store = PgStore::connect_with_options(&app_url, 2, PgConnectOptions {
        migration_database_url: Some(&admin_url),
        ..PgConnectOptions::default()
    })
    .await
    .unwrap();
    let org = scope.org_id.as_str();
    let workspace = scope.workspace_id.as_str();
    let context = |now: i64| AuthorizationContext {
        actor_user_id: scope.user_id.clone(),
        reason: "lifecycle test".into(),
        request_id: format!("req-{now}"),
        grant_id: None,
        source: serde_json::json!({}),
        now,
    };
    let issue = |id: &str| NewIssue {
        id: id.into(),
        org_id: scope.org_id.clone(),
        workspace_id: scope.workspace_id.clone(),
        issue_project_id: "cont-1".into(),
        title: "Ship it".into(),
        body: None,
        status: IssueStatus::Todo,
        priority: IssuePriority::Medium,
        board_order: 1.0,
        assignee: None,
        created_by: CollabActor::new(ActorKind::Human, scope.user_id.clone(), None).unwrap(),
        now: 1,
        operation_id: format!("create-{id}"),
    };

    // F01 create: the org owner may; a taken id is refused by name.
    let created = store.create_workspace(org, "proj-new", "New", context(5)).await.unwrap();
    assert_eq!(created.state, WorkspaceState::Active);
    assert!(matches!(
        store.create_workspace(org, "proj-new", "Again", context(6)).await,
        Err(StoreError::Refused("workspace_exists"))
    ));

    // F06 seat expiry, found across orgs by the 0027 finder policy.
    store.set_workspace_member(org, "proj-new", &scope.user_id, WorkspaceRole::Member, context(7)).await.unwrap();
    store.set_workspace_seat_expiry(org, "proj-new", &scope.user_id, Some(50), context(8)).await.unwrap();
    assert!(store.lapsed_seats(49, None, 10).await.unwrap().is_empty());
    let lapsed = store.lapsed_seats(50, None, 10).await.unwrap();
    assert_eq!(lapsed.len(), 1);
    assert!(store.expire_workspace_seat(&lapsed[0], 50).await.unwrap().is_some());
    assert_eq!(store.membership(org, &scope.user_id, Some("proj-new")).await.unwrap().workspace_role, None);

    // F01 archive: writes refused by name, under the row's share lock.
    store
        .change_workspace(org, workspace, WorkspaceChange { expected_updated_at: scope.now, name: None, state: Some(WorkspaceState::Archived) }, context(10))
        .await
        .unwrap();
    // Decided on the version before: refused with the one there is.
    let stale = store
        .change_workspace(org, workspace, WorkspaceChange { expected_updated_at: scope.now, name: None, state: Some(WorkspaceState::Retired) }, context(10))
        .await;
    assert!(matches!(stale, Err(StoreError::Conflict(current)) if current["state"] == "archived" && current["updatedAt"] == 10));
    assert!(matches!(store.create_issue(issue("iss-1")).await, Err(StoreError::Refused("workspace_archived"))));
    assert!(matches!(
        store
            .change_workspace(org, workspace, WorkspaceChange { expected_updated_at: 10, name: Some("Renamed".into()), state: None }, context(11))
            .await,
        Err(StoreError::Refused("workspace_archived"))
    ));
    let restored = store
        .change_workspace(
            org,
            workspace,
            WorkspaceChange { expected_updated_at: 10, name: Some("Renamed".into()), state: Some(WorkspaceState::Active) },
            context(12),
        )
        .await
        .unwrap();
    assert_eq!((restored.state, restored.name.as_str(), restored.archived_at), (WorkspaceState::Active, "Renamed", None));
    store.create_issue(issue("iss-1")).await.unwrap();

    // Retired out of the archive, it can go back there.
    for (expected_updated_at, state) in
        [(12, WorkspaceState::Archived), (13, WorkspaceState::Retired), (14, WorkspaceState::Archived), (15, WorkspaceState::Active)]
    {
        // One clock reading for all: each is a later version than the last.
        let change = WorkspaceChange { expected_updated_at, name: None, state: Some(state) };
        let changed = store.change_workspace(org, workspace, change, context(12)).await.unwrap();
        assert_eq!((changed.state, changed.updated_at), (state, expected_updated_at + 1));
        assert_eq!(changed.archived_at.is_some(), state != WorkspaceState::Active);
        assert_eq!(changed.purge_after.is_some(), state == WorkspaceState::Retired);
    }

    // F01 retire, then purge once the grace passes (0028 finder policy).
    let retired = store
        .change_workspace(org, workspace, WorkspaceChange { expected_updated_at: 16, name: None, state: Some(WorkspaceState::Retired) }, context(20))
        .await
        .unwrap();
    let due = 20 + RETIRE_GRACE_MS;
    assert_eq!(retired.purge_after, Some(due));
    assert!(store.purgeable_workspaces(due - 1, None, 10).await.unwrap().is_empty());
    assert_eq!(
        store.purgeable_workspaces(due, None, 10).await.unwrap(),
        vec![PurgeableWorkspace {
            purge_after: due,
            org_id: scope.org_id.clone(),
            workspace_id: scope.workspace_id.clone(),
        }]
    );
    let seats = store.purge_workspace(org, workspace, due).await.unwrap().expect("purged");
    assert_eq!(seats, vec![scope.user_id.clone()]);
    assert_eq!(store.workspace_state(org, workspace).await.unwrap(), None);
    assert!(store.get_issue(org, "iss-1").await.unwrap().is_none());
    assert_eq!(store.workspace_state(org, "proj-new").await.unwrap(), Some(WorkspaceState::Active));
    assert_eq!(store.purge_workspace(org, workspace, due).await.unwrap(), None);
    let audit = store.list_authorization_audit(org, 100).await.unwrap();
    for action in ["workspace.created", "workspace.archived", "workspace.restored", "workspace.renamed", "workspace.retired"] {
        assert!(audit.iter().any(|event| event.action == action), "{action}");
    }
    assert!(audit.iter().any(|event| event.action == "workspace.purged" && event.actor_user_id == "system"));
    assert!(audit.iter().any(|event| event.action == "workspace.member.expired" && event.actor_user_id == "system"));

    drop(store);
    drop(admin_store);
    database.cleanup().await;
}

/// More failing items than one batch holds, all due before the one that can
/// be finished.
#[tokio::test]
#[ignore = "requires COLLAB_RLS_ADMIN_DATABASE_URL and COLLAB_RLS_APP_DATABASE_URL"]
async fn a_sweep_gets_past_the_items_it_cannot_finish() {
    use std::sync::Arc;

    use cognia_collab_server::seat_expiry::sweep_lapsed_seats;
    use cognia_collab_server::store::WorkspaceState;
    use cognia_collab_server::sweep_retries::SweepRetries;
    use cognia_collab_server::workspace_purge::sweep_retired_workspaces;
    use cognia_tenant_auth::{grant::GrantSigner, oidc::TestAuthenticator};

    let database = TestDatabase::create().await;
    let admin_url = database.url.clone();
    let app_url = TestDatabase::url_for(
        &std::env::var("COLLAB_RLS_APP_DATABASE_URL")
            .expect("COLLAB_RLS_APP_DATABASE_URL must name a non-BYPASSRLS application role"),
        &database.name,
    );
    let admin_store = PgStore::connect_admin(&admin_url, 2).await.unwrap();
    let scope = bootstrap("sweeps");
    admin_store.bootstrap_operator(&scope).await.unwrap();
    let store = Arc::new(
        PgStore::connect_with_options(&app_url, 2, PgConnectOptions {
            migration_database_url: Some(&admin_url),
            ..PgConnectOptions::default()
        })
        .await
        .unwrap(),
    );
    let org = scope.org_id.as_str();
    let (admin, connection) = tokio_postgres::connect(&admin_url, NoTls).await.unwrap();
    let connection = tokio::spawn(connection);
    admin
        .batch_execute(
            "CREATE FUNCTION refuse_stuck() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN
                 RAISE EXCEPTION 'stuck';
             END $$;
             CREATE TRIGGER refuse_stuck_workspace BEFORE DELETE ON workspaces
                 FOR EACH ROW WHEN (OLD.id LIKE 'stuck-%') EXECUTE FUNCTION refuse_stuck();
             CREATE TRIGGER refuse_stuck_seat BEFORE DELETE ON workspace_memberships
                 FOR EACH ROW WHEN (OLD.user_id LIKE 'usr_stuck%') EXECUTE FUNCTION refuse_stuck();",
        )
        .await
        .unwrap();
    // 1,000 is when they fell due, 1,001 the one behind them.
    admin
        .execute(
            "INSERT INTO workspaces (id, org_id, name, created_at, updated_at, state, retired_at, purge_after)
             SELECT 'stuck-' || n, $1, 'Stuck', 1, 1, 'retired', 1, 1000 FROM generate_series(1, 20) n
             UNION ALL SELECT 'behind', $1, 'Behind', 1, 1, 'retired', 1, 1001",
            &[&org],
        )
        .await
        .unwrap();
    admin
        .execute(
            "INSERT INTO users (id, display_name, created_at, updated_at)
             SELECT 'usr_stuck' || n, 'Stuck', 1, 1 FROM generate_series(1, 200) n
             UNION ALL SELECT 'usr_behind', 'Behind', 1, 1",
            &[],
        )
        .await
        .unwrap();
    admin
        .execute(
            "INSERT INTO workspace_memberships (org_id, workspace_id, user_id, role, created_at, updated_at, expires_at)
             SELECT $1, $2, 'usr_stuck' || n, 'member', 1, 1, 1000 FROM generate_series(1, 200) n
             UNION ALL SELECT $1, $2, 'usr_behind', 'member', 1, 1, 1001",
            &[&org, &scope.workspace_id],
        )
        .await
        .unwrap();

    let mut state = cognia_collab_server::AppState::new(
        store.clone(),
        GrantSigner::new(&[3; 32]).unwrap(),
        Arc::new(TestAuthenticator),
    );
    state.now = Arc::new(|| 2_000);
    let interval = std::time::Duration::from_secs(300);
    let (mut purges, mut removals) = (SweepRetries::new(interval), SweepRetries::new(interval));
    assert_eq!(sweep_retired_workspaces(&state, &mut purges).await.unwrap(), 1, "the workspace behind them");
    assert_eq!(store.workspace_state(org, "behind").await.unwrap(), None);
    assert_eq!(store.workspace_state(org, "stuck-1").await.unwrap(), Some(WorkspaceState::Retired));
    assert_eq!(sweep_lapsed_seats(&state, &mut removals).await.unwrap(), 1, "the seat behind them");

    // A second failure makes them wait one pass more, and what is no longer
    // stuck goes on its next turn.
    assert_eq!(sweep_retired_workspaces(&state, &mut purges).await.unwrap(), 0);
    assert_eq!(sweep_lapsed_seats(&state, &mut removals).await.unwrap(), 0);
    admin
        .batch_execute("DROP TRIGGER refuse_stuck_workspace ON workspaces; DROP TRIGGER refuse_stuck_seat ON workspace_memberships;")
        .await
        .unwrap();
    assert_eq!(sweep_retired_workspaces(&state, &mut purges).await.unwrap(), 0, "waiting");
    assert_eq!(sweep_lapsed_seats(&state, &mut removals).await.unwrap(), 0, "waiting");
    assert_eq!(sweep_retired_workspaces(&state, &mut purges).await.unwrap(), 20);
    assert_eq!(sweep_lapsed_seats(&state, &mut removals).await.unwrap(), 200);

    drop(state);
    drop(store);
    drop(admin_store);
    drop(admin);
    connection.await.unwrap().unwrap();
    database.cleanup().await;
}

async fn issue_workspace_invitation(store: &PgStore, owner: &OperatorBootstrap, id: &str, now: i64) {
    use cognia_collab_server::store::{Invitation, NewInvitation};
    use cognia_tenant_auth::WorkspaceRole;
    store.create_invitation(NewInvitation {
        invitation: Invitation {
            id: id.into(),
            org_id: owner.org_id.clone(),
            workspace_id: Some(owner.workspace_id.clone()),
            org_role: None,
            workspace_role: Some(WorkspaceRole::Member),
            created_by: owner.user_id.clone(),
            expires_at: 1_000,
            redeemed_at: None,
            redeemed_by: None,
            revoked_at: None,
            created_at: now,
            recipient_email: None,
            seat_expires_at: None,
        },
        token_hash: format!("hash-{id}"),
        context: standing_context(&owner.user_id),
    }).await.unwrap();
}

fn accept_as(owner: &OperatorBootstrap, invitation: &str, subject: &str, now: i64) -> cognia_collab_server::store::AcceptInvitation {
    cognia_collab_server::store::AcceptInvitation {
        org_id: owner.org_id.clone(),
        token_hash: format!("hash-{invitation}"),
        identity_provider: "logto".into(),
        identity_tenant: owner.logto_organization_id.clone(),
        identity_subject: subject.into(),
        display_name: format!("Name {now}"),
        now,
        request_id: format!("accept-{invitation}"),
        source: serde_json::json!({}),
    }
}

/// C03: two different invitations, one new person, both transactions past the
/// identity read before either writes. One person must come out of it.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance and COLLAB_RLS_ADMIN_DATABASE_URL / COLLAB_RLS_APP_DATABASE_URL"]
async fn concurrent_acceptances_by_one_new_person_create_one_user_in_postgres() {
    let database = TestDatabase::create().await;
    let admin_store = PgStore::connect_admin(&database.url, 1).await.unwrap();
    let owner = bootstrap("accept_race");
    admin_store.bootstrap_operator(&owner).await.unwrap();
    let app_url = TestDatabase::url_for(&std::env::var("COLLAB_RLS_APP_DATABASE_URL").unwrap(), &database.name);
    let app = PgStore::connect_with_options(&app_url, 3, PgConnectOptions {
        migration_database_url: Some(&database.url),
        ..PgConnectOptions::default()
    }).await.unwrap();
    issue_workspace_invitation(&app, &owner, "inv-a", 2).await;
    issue_workspace_invitation(&app, &owner, "inv-b", 2).await;

    // Holds back every write to `users`, not the reads before it, so both
    // acceptances are in flight together before either can create the person.
    let (mut blocker, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let blocker_task = tokio::spawn(async move { connection.await.unwrap() });
    let hold = blocker.transaction().await.unwrap();
    hold.batch_execute("LOCK TABLE users IN SHARE MODE").await.unwrap();
    let race = async {
        tokio::join!(
            app.accept_invitation(accept_as(&owner, "inv-a", "racer", 5)),
            app.accept_invitation(accept_as(&owner, "inv-b", "racer", 5)),
        )
    };
    let release = async {
        let mut waiting = 0;
        for _ in 0..200 {
            waiting = database.cluster_admin.query_one(
                "SELECT count(*) FROM pg_stat_activity WHERE datname=$1 AND wait_event_type='Lock'",
                &[&database.name],
            ).await.unwrap().get::<_, i64>(0);
            if waiting == 2 { break }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        assert_eq!(waiting, 2, "both acceptances are in flight");
        hold.commit().await.unwrap();
    };
    let ((a, b), ()) = tokio::join!(race, release);
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_eq!(a.user_id, b.user_id, "both invitations name the same person");
    assert_eq!(app.user_for_external_identity(&owner.org_id, "logto", Some(&owner.logto_organization_id), "racer").await.unwrap(), Some(a.user_id.clone()));
    let people: i64 = blocker.query_one("SELECT count(*) FROM workspace_memberships WHERE user_id <> $1", &[&owner.user_id]).await.unwrap().get(0);
    assert_eq!(people, 1, "one seat, one person");
    let strays: i64 = blocker.query_one(
        "SELECT count(*) FROM users u WHERE NOT EXISTS (SELECT 1 FROM external_identities e WHERE e.user_id=u.id)", &[],
    ).await.unwrap().get(0);
    assert_eq!(strays, 0, "no user is left without an identity");

    drop(blocker);
    blocker_task.await.unwrap();
    drop(app);
    drop(admin_store);
    database.cleanup().await;
}

/// C04: a person who gave up their only seat is a stranger to RLS again, yet
/// a fresh invitation brings the same person back.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance and COLLAB_RLS_ADMIN_DATABASE_URL / COLLAB_RLS_APP_DATABASE_URL"]
async fn leaving_the_last_seat_and_accepting_again_restores_the_same_person_in_postgres() {
    let database = TestDatabase::create().await;
    let admin_store = PgStore::connect_admin(&database.url, 1).await.unwrap();
    let owner = bootstrap("rejoin");
    admin_store.bootstrap_operator(&owner).await.unwrap();
    let app_url = TestDatabase::url_for(&std::env::var("COLLAB_RLS_APP_DATABASE_URL").unwrap(), &database.name);
    let app = PgStore::connect_with_options(&app_url, 2, PgConnectOptions {
        migration_database_url: Some(&database.url),
        ..PgConnectOptions::default()
    }).await.unwrap();
    issue_workspace_invitation(&app, &owner, "inv-first", 2).await;
    let first = app.accept_invitation(accept_as(&owner, "inv-first", "returner", 5)).await.unwrap();
    app.leave_workspace(&owner.org_id, &owner.workspace_id, &first.user_id, None, standing_context(&first.user_id)).await.unwrap();
    assert_eq!(app.membership(&owner.org_id, &first.user_id, Some(&owner.workspace_id)).await.unwrap().workspace_role, None);

    issue_workspace_invitation(&app, &owner, "inv-again", 12).await;
    let again = app.accept_invitation(accept_as(&owner, "inv-again", "returner", 13)).await.unwrap();
    assert_eq!(again.user_id, first.user_id);
    let roster = app.list_workspace_members(&owner.org_id, &owner.workspace_id).await.unwrap();
    let back = roster.iter().find(|person| person.user_id == first.user_id).expect("seated again");
    assert_eq!(back.display_name, "Name 13", "the name they came back with");

    drop(app);
    drop(admin_store);
    database.cleanup().await;
}

/// The same policy guards the first owner: claiming a deployment writes their
/// `users` row before any seat exists, and a resumed claim writes it again.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance and COLLAB_RLS_ADMIN_DATABASE_URL / COLLAB_RLS_APP_DATABASE_URL"]
async fn the_first_owner_claims_and_resumes_under_rls_in_postgres() {
    use cognia_collab_server::store::{BootstrapAccount, SubjectRef};
    let database = TestDatabase::create().await;
    let app_url = TestDatabase::url_for(&std::env::var("COLLAB_RLS_APP_DATABASE_URL").unwrap(), &database.name);
    let app = PgStore::connect_with_options(&app_url, 2, PgConnectOptions {
        migration_database_url: Some(&database.url),
        ..PgConnectOptions::default()
    }).await.unwrap();
    for (email, now) in [(Some("first@example.test".to_owned()), 5), (None, 6)] {
        app.bootstrap_account(BootstrapAccount {
            operation_id: "op-claim".into(),
            org_id: "org_claim".into(),
            org_name: "Claimed".into(),
            logto_organization_id: "logto_org_claim".into(),
            user_id: "usr_claim".into(),
            display_name: format!("First {now}"),
            email,
            subject: SubjectRef { provider: "logto".into(), tenant: Some("logto_org_claim".into()), subject: "first".into() },
            now,
            request_id: "claim".into(),
            source: serde_json::json!({}),
        }).await.unwrap();
    }
    let (client, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let task = tokio::spawn(async move { connection.await.unwrap() });
    let row = client.query_one("SELECT display_name, email FROM users WHERE id='usr_claim'", &[]).await.unwrap();
    assert_eq!((row.get::<_, String>(0).as_str(), row.get::<_, Option<String>>(1).as_deref()), ("First 6", Some("first@example.test")));
    drop(client);
    task.await.unwrap();
    drop(app);
    database.cleanup().await;
}

/// Folders, entries and grants written straight into the tables: the object
/// layer behind the versions is not what these tests are about, so its foreign
/// keys are off for the writes.
struct TeamFileRows {
    client: Client,
    task: tokio::task::JoinHandle<()>,
    org_id: String,
}

impl TeamFileRows {
    async fn open(database: &TestDatabase, org_id: &str) -> Self {
        let (client, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
        let task = tokio::spawn(async move { connection.await.unwrap() });
        client.batch_execute("SET session_replication_role = replica").await.unwrap();
        Self { client, task, org_id: org_id.to_owned() }
    }

    async fn workspace(&self, id: &str) {
        self.client
            .execute(
                "INSERT INTO workspaces (id, org_id, name, created_at, updated_at) VALUES ($1, $2, 'Name ' || $1, 1, 1)",
                &[&id, &self.org_id],
            )
            .await
            .unwrap();
    }

    async fn folder(&self, id: &str, workspace: &str, path: &str, restricted: bool, trashed_at: Option<i64>) {
        self.client
            .execute(
                "INSERT INTO team_file_folders \
                 (id, org_id, workspace_id, name, path, path_key, restricted, trashed_at, created_at, updated_at) \
                 VALUES ($1, $2, $3, $4, $4, lower($4), $5, $6, 1, 1)",
                &[&id, &self.org_id, &workspace, &path, &restricted, &trashed_at],
            )
            .await
            .unwrap();
    }

    async fn entry(&self, id: &str, workspace: &str, path: &str, trashed_at: Option<i64>) {
        let version = format!("version_{id}");
        self.client
            .execute(
                "INSERT INTO team_file_entries \
                 (id, org_id, workspace_id, path, path_key, current_version_id, revision, trashed_at, created_at, updated_at) \
                 VALUES ($1, $2, $3, $4, lower($4), $5, 1, $6, 1, 1)",
                &[&id, &self.org_id, &workspace, &path, &version, &trashed_at],
            )
            .await
            .unwrap();
        self.client
            .execute(
                "INSERT INTO team_file_versions \
                 (id, org_id, workspace_id, entry_id, entry_revision, object_id, byte_length, sha256, media_type, \
                  upload_method, created_at) \
                 VALUES ($1, $2, $3, $4, 1, 'object', 1, repeat('0', 64), 'text/plain', 'person', 1)",
                &[&version, &self.org_id, &workspace, &id],
            )
            .await
            .unwrap();
    }

    #[allow(clippy::too_many_arguments)]
    async fn grant(
        &self,
        id: &str,
        workspace: &str,
        (kind, resource): (&str, &str),
        grantee: &str,
        granted_at: i64,
        expires_at: Option<i64>,
        revoked_at: Option<i64>,
    ) {
        self.client
            .execute(
                "INSERT INTO team_file_grants \
                 (id, org_id, workspace_id, resource_kind, resource_id, grantee_user_id, permission, granted_at, \
                  expires_at, revoked_at) \
                 VALUES ($1, $2, $3, $4, $5, $6, 'read', $7, $8, $9)",
                &[&id, &self.org_id, &workspace, &kind, &resource, &grantee, &granted_at, &expires_at, &revoked_at],
            )
            .await
            .unwrap();
    }

    async fn close(self) {
        drop(self.client);
        self.task.await.unwrap();
    }
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance and COLLAB_RLS_ADMIN_DATABASE_URL / COLLAB_RLS_APP_DATABASE_URL"]
async fn org_search_pages_across_many_workspaces_in_one_order_in_postgres() {
    use cognia_collab_server::{team_files_acl::SearchOrgQuery, team_files_store::TeamFileStore};
    use cognia_tenant_auth::WorkspaceCapability;
    use std::collections::HashMap;

    let database = TestDatabase::create().await;
    let store = PgStore::connect_admin(&database.url, 1).await.unwrap();
    let scope = bootstrap("org_search");
    store.bootstrap_operator(&scope).await.unwrap();
    let rows = TeamFileRows::open(&database, &scope.org_id).await;
    let reader = scope.user_id.clone();

    // Ids that only a bytewise order keeps apart, and two that read the same
    // once a path is put behind them.
    let mut workspaces: Vec<String> = ["a", "a-b", "a:b", "B", "ab"].map(str::to_owned).to_vec();
    workspaces.extend((0..35).map(|i| format!("ws{i:02}")));
    let found_at = |kind: &str, ws: &str, path: &str| (kind.to_owned(), ws.to_owned(), path.to_owned());
    let mut expected: Vec<(String, String, String)> = Vec::new();
    for (index, ws) in workspaces.iter().enumerate() {
        rows.workspace(ws).await;
        rows.folder(&format!("notes{index}"), ws, "Notes", false, None).await;
        rows.folder(&format!("board{index}"), ws, "Board", true, None).await;
        rows.folder(&format!("reports{index}"), ws, "Reports", index % 5 == 0, None).await;
        rows.entry(&format!("open{index}"), ws, "Notes/Report.md", None).await;
        rows.entry(&format!("bin{index}"), ws, "Notes/Report-old.md", Some(1)).await;
        // Enough matches nobody may read to outrun a page of candidates.
        for hidden in 0..6 {
            rows.entry(&format!("hidden{index}_{hidden}"), ws, &format!("Board/report-{hidden}.md"), None).await;
        }
        expected.push(found_at("e", ws, "notes/report.md"));
        if index % 7 == 0 {
            rows.grant(&format!("one{index}"), ws, ("entry", &format!("hidden{index}_3")), &reader, 1, None, None).await;
            expected.push(found_at("e", ws, "board/report-3.md"));
        }
        if index % 5 != 0 {
            expected.push(found_at("f", ws, "reports"));
        }
    }
    for (id, ws, path) in [("twin_a", "a", "b:report.md"), ("twin_b", "a:b", "report.md")] {
        rows.entry(id, ws, path, None).await;
        expected.push(found_at("e", ws, path));
    }
    // Reached through a grant alone, and not reached at all.
    for ws in ["guest", "lapsed", "unrelated"] {
        rows.workspace(ws).await;
        rows.folder(&format!("folder_{ws}"), ws, "Reports", false, None).await;
        rows.entry(&format!("shared_{ws}"), ws, "Reports/a.md", None).await;
        rows.entry(&format!("private_{ws}"), ws, "report.md", None).await;
    }
    rows.grant("guest_grant", "guest", ("folder", "folder_guest"), &reader, 1, None, None).await;
    rows.grant("lapsed_grant", "lapsed", ("folder", "folder_lapsed"), &reader, 1, Some(5), None).await;
    expected.extend([found_at("e", "guest", "reports/a.md"), found_at("f", "guest", "reports")]);
    rows.close().await;
    expected.sort();

    for limit in [1, 7, 50, 200] {
        let mut query = SearchOrgQuery {
            org_id: scope.org_id.clone(),
            query: "REPORT".into(),
            actor_user_id: reader.clone(),
            workspace_caps: workspaces
                .iter()
                .map(|ws| (ws.clone(), (format!("Name {ws}"), WorkspaceCapability::Read)))
                .collect(),
            workspace_names: HashMap::from([("guest".to_owned(), "Guest room".to_owned())]),
            now: 10,
            cursor: None,
            limit,
        };
        let mut found = Vec::new();
        loop {
            let page = store.search_org(query.clone()).await.unwrap();
            assert!(page.items.len() <= limit);
            assert!(page.next_cursor.is_none() || page.items.len() == limit, "only the last page is short");
            for hit in &page.items {
                let name = hit.workspace_name.as_deref();
                assert_eq!(name, Some(if hit.workspace_id == "guest" { "Guest room".into() } else { format!("Name {}", hit.workspace_id) }.as_str()));
                found.push(match (&hit.entry, &hit.folder) {
                    (Some(entry), None) => found_at("e", &hit.workspace_id, &entry.path_key),
                    (None, Some(folder)) => found_at("f", &hit.workspace_id, &folder.path_key),
                    other => panic!("{other:?}"),
                });
            }
            match page.next_cursor {
                Some(cursor) => query.cursor = Some(cursor),
                None => break,
            }
        }
        assert_eq!(found, expected, "limit {limit}");
        query.cursor = None;
        query.query = "nothing is called this".into();
        let none = store.search_org(query).await.unwrap();
        assert!(none.items.is_empty() && none.next_cursor.is_none());
    }
    drop(store);
    database.cleanup().await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance and COLLAB_RLS_ADMIN_DATABASE_URL / COLLAB_RLS_APP_DATABASE_URL"]
async fn shared_with_me_pages_newest_first_without_gaps_in_postgres() {
    use cognia_collab_server::{store::StoreError, team_files_store::TeamFileStore};

    let database = TestDatabase::create().await;
    let store = PgStore::connect_admin(&database.url, 1).await.unwrap();
    let scope = bootstrap("shared_inbox");
    store.bootstrap_operator(&scope).await.unwrap();
    let rows = TeamFileRows::open(&database, &scope.org_id).await;
    let reader = scope.user_id.clone();
    let mut expected: Vec<(i64, String)> = Vec::new();
    for ws in ["one", "two"] {
        rows.workspace(ws).await;
        for index in 0..24_i64 {
            let (id, resource) = (format!("Grant{}_{ws}", 99 - index), format!("{ws}_{index}"));
            // Four grants share every millisecond.
            let granted_at = 100 + index / 2;
            let (kind, trashed) = (if index % 3 == 0 { "folder" } else { "entry" }, (index % 6 == 5).then_some(1));
            if kind == "folder" {
                rows.folder(&resource, ws, &format!("Folder {index}"), false, trashed).await;
            } else {
                rows.entry(&resource, ws, &format!("file-{index}.md"), trashed).await;
            }
            let expires_at = (index % 8 == 1).then_some(5);
            let revoked_at = (index % 8 == 2).then_some(5);
            rows.grant(&id, ws, (kind, &resource), &reader, granted_at, expires_at, revoked_at).await;
            if trashed.is_none() && expires_at.is_none() && revoked_at.is_none() {
                expected.push((-granted_at, id));
            }
        }
    }
    rows.grant("gone", "one", ("entry", "purged_entry"), &reader, 500, None, None).await;
    rows.grant("theirs", "one", ("entry", "one_1"), "usr_somebody_else", 501, None, None).await;
    rows.close().await;
    expected.sort();
    let expected: Vec<String> = expected.into_iter().map(|(_, id)| id).collect();

    for limit in [1, 3, 10, 100] {
        let (mut cursor, mut found) = (None::<String>, Vec::new());
        loop {
            let page = store
                .shared_with_me(&scope.org_id, &reader, 10, cursor.as_deref(), limit)
                .await
                .unwrap();
            assert!(page.items.len() <= limit);
            assert!(page.next_cursor.is_none() || page.items.len() == limit, "only the last page is short");
            for item in page.items {
                assert_eq!(item.workspace_name, Some(format!("Name {}", item.workspace_id)));
                let resource = item.entry.map(|entry| entry.id).or(item.folder.map(|folder| folder.id));
                assert_eq!(resource.as_ref(), Some(&item.grant.resource_id));
                found.push(item.grant.id);
            }
            match page.next_cursor {
                Some(next) => cursor = Some(next),
                None => break,
            }
        }
        assert_eq!(found, expected, "limit {limit}");
    }
    assert!(matches!(
        store.shared_with_me(&scope.org_id, &reader, 10, Some("nonsense"), 10).await,
        Err(StoreError::Refused("invalid_cursor"))
    ));
    drop(store);
    database.cleanup().await;
}

/// One workspace to run scenarios in, under the app role so that row-level
/// security holds.
async fn scenario_stores(
    database: &TestDatabase,
) -> (std::sync::Arc<PgStore>, std::sync::Arc<cognia_collab_server::object_layer::ObjectLayer>, OperatorBootstrap) {
    use cognia_collab_server::{object_layer::{ObjectLayer, ObjectLimits}, object_storage::ObjectStorage};
    use std::sync::Arc;

    let scope = bootstrap("scenario");
    PgStore::connect_admin(&database.url, 1).await.unwrap().bootstrap_operator(&scope).await.unwrap();
    let app_url = TestDatabase::url_for(&std::env::var("COLLAB_RLS_APP_DATABASE_URL").unwrap(), &database.name);
    let options = PgConnectOptions { migration_database_url: Some(&database.url), ..PgConnectOptions::default() };
    let store = Arc::new(PgStore::connect_with_options(&app_url, 4, options).await.unwrap());
    let objects = ObjectLayer::new(Arc::new(ObjectStorage::in_memory()), store.clone(), ObjectLimits::default());
    (store, Arc::new(objects), scope)
}

async fn team_files_site(database: &TestDatabase) -> team_files_scenarios::Site {
    let (store, objects, scope) = scenario_stores(database).await;
    let place = (scope.org_id.as_str(), scope.workspace_id.as_str(), scope.user_id.as_str());
    team_files_scenarios::Site::new(store.clone(), store, objects, place)
}

/// The workspace with two more maintainers.
async fn shared_chat_site(database: &TestDatabase) -> shared_chat_scenarios::Site {
    use cognia_tenant_auth::{OrgRole, WorkspaceRole};

    let (store, objects, scope) = scenario_stores(database).await;
    let admin = PgStore::connect_admin(&database.url, 1).await.unwrap();
    let [ann, ben] = ["scenario_ann", "scenario_ben"].map(|name| OperatorBootstrap {
        org_id: scope.org_id.clone(),
        logto_organization_id: scope.logto_organization_id.clone(),
        workspace_id: scope.workspace_id.clone(),
        ..bootstrap(name)
    });
    for person in [&ann, &ben] {
        let by = || standing_context(&scope.user_id);
        admin.bootstrap_operator(person).await.unwrap();
        admin.set_org_member(&scope.org_id, &person.user_id, OrgRole::Member, by()).await.unwrap();
        admin.set_workspace_member(&scope.org_id, &scope.workspace_id, &person.user_id, WorkspaceRole::Maintainer, by()).await.unwrap();
    }
    shared_chat_scenarios::Site {
        chat: store.clone(),
        store,
        objects,
        org: scope.org_id,
        ws: scope.workspace_id,
        owner: scope.user_id,
        ann: ann.user_id,
        ben: ben.user_id,
    }
}

/// The scenarios the in-memory store runs as unit tests, one database each.
macro_rules! scenarios_in_postgres {
    ($scenarios:ident on $site:ident { $($name:ident => $scenario:ident),+ $(,)? }) => {$(
        #[tokio::test]
        #[ignore = "requires an isolated PostgreSQL instance and COLLAB_RLS_ADMIN_DATABASE_URL / COLLAB_RLS_APP_DATABASE_URL"]
        async fn $name() {
            let database = TestDatabase::create().await;
            $scenarios::$scenario(&$site(&database).await).await;
            database.cleanup().await;
        }
    )+};
}

scenarios_in_postgres! { shared_chat_scenarios on shared_chat_site {
    a_creation_is_replayed_to_its_own_workspace_and_person_in_postgres => a_creation_is_replayed_to_its_own_workspace_and_person,
    an_abandoned_import_goes_with_all_that_landed_in_postgres => an_abandoned_import_goes_with_all_that_landed,
    an_import_lands_whole_in_order_and_once_in_postgres => an_import_lands_whole_in_order_and_once,
    an_import_of_a_hundred_lines_is_numbered_without_a_gap_in_postgres => an_import_of_a_hundred_lines_is_numbered_without_a_gap,
    an_import_binds_each_attachment_to_its_first_line_in_postgres => an_import_binds_each_attachment_to_its_first_line,
    a_member_change_leaves_the_rest_alone_in_postgres => a_member_change_leaves_the_rest_alone,
    a_member_change_keeps_to_the_seat_they_have_in_postgres => a_member_change_keeps_to_the_seat_they_have,
} }

scenarios_in_postgres! { team_files_scenarios on team_files_site {
    a_folder_deleted_for_good_leaves_the_others_from_its_path_in_postgres => a_folder_deleted_for_good_leaves_the_others_from_its_path,
    what_was_trashed_on_its_own_outlives_its_folder_in_postgres => what_was_trashed_on_its_own_outlives_its_folder,
    a_restriction_outlives_the_folder_deleted_for_good_in_postgres => a_restriction_outlives_the_folder_deleted_for_good,
    emptying_the_trash_keeps_only_what_is_pinned_and_its_folders_in_postgres => emptying_the_trash_keeps_only_what_is_pinned_and_its_folders,
    emptying_the_trash_spares_what_went_there_later_in_postgres => emptying_the_trash_spares_what_went_there_later,
    an_entry_comes_back_only_from_the_deletion_that_was_seen_in_postgres => an_entry_comes_back_only_from_the_deletion_that_was_seen,
    a_trashed_folder_counts_what_goes_with_it_in_postgres => a_trashed_folder_counts_what_goes_with_it,
    a_folder_deleted_for_good_stays_gone_when_the_one_above_returns_in_postgres => a_folder_deleted_for_good_stays_gone_when_the_one_above_returns,
    an_empty_folder_goes_to_the_trash_by_its_path_in_postgres => an_empty_folder_goes_to_the_trash_by_its_path,
    a_listing_names_the_folder_it_lists_in_postgres => a_listing_names_the_folder_it_lists,
    the_sweep_ends_each_deletion_by_its_own_age_in_postgres => the_sweep_ends_each_deletion_by_its_own_age,
    a_purged_workspace_takes_its_trash_and_no_one_elses_in_postgres => a_purged_workspace_takes_its_trash_and_no_one_elses,
    a_frozen_workspace_refuses_every_change_in_postgres => a_frozen_workspace_refuses_every_change,
    a_moved_folder_meets_what_is_already_there_in_postgres => a_moved_folder_meets_what_is_already_there,
    a_folder_change_that_cannot_finish_changes_nothing_in_postgres => a_folder_change_that_cannot_finish_changes_nothing,
    a_listing_held_past_the_end_of_a_grant_is_read_again_in_postgres => a_listing_held_past_the_end_of_a_grant_is_read_again,
} }

/// The workspace's path lock is held for as long as a folder change takes, so
/// the number of statements must not grow with the folder.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL instance and COLLAB_RLS_ADMIN_DATABASE_URL / COLLAB_RLS_APP_DATABASE_URL"]
async fn a_folder_change_writes_every_path_in_one_statement_in_postgres() {
    let database = TestDatabase::create().await;
    let site = team_files_site(&database).await;
    for n in 0..12 {
        site.put(&format!("Big/Sub{}/file{n}.txt", n % 4), "body").await;
        site.folder(&format!("Big/Hollow{n}"), false).await;
    }
    site.folder("Other/Hollow1", false).await;
    let big = site.folder_id("Big").await;
    let (admin, connection) = tokio_postgres::connect(&database.url, NoTls).await.unwrap();
    let task = tokio::spawn(connection);
    admin
        .batch_execute(
            "CREATE SEQUENCE written_team_file_entries; CREATE SEQUENCE written_team_file_folders;
             GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO PUBLIC;
             CREATE FUNCTION note_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
               PERFORM nextval('written_' || TG_TABLE_NAME); RETURN NULL; END $$;
             CREATE TRIGGER note_write AFTER UPDATE ON team_file_entries FOR EACH STATEMENT EXECUTE FUNCTION note_write();
             CREATE TRIGGER note_write AFTER UPDATE ON team_file_folders FOR EACH STATEMENT EXECUTE FUNCTION note_write();",
        )
        .await
        .unwrap();
    let written = || async {
        let row = admin
            .query_one(
                "SELECT nextval('written_team_file_entries'), nextval('written_team_file_folders')",
                &[],
            )
            .await
            .unwrap();
        (row.get::<_, i64>(0), row.get::<_, i64>(1))
    };
    let mut before = written().await;
    let mut since = |now: (i64, i64)| {
        let count = (now.0 - before.0 - 1, now.1 - before.1 - 1);
        before = now;
        count
    };
    site.rename_folder(&big, "Renamed").await.unwrap();
    assert_eq!(since(written().await), (1, 1), "rename");
    site.trash_folder(&big).await.unwrap();
    assert_eq!(since(written().await), (1, 1), "trash");
    assert_eq!(site.restore_folder(&big).await.unwrap(), 12);
    assert_eq!(since(written().await), (1, 1), "restore");
    assert_eq!(site.move_folder("Renamed", "Moved").await.unwrap().moved, 12);
    assert_eq!(since(written().await), (1, 1), "move");
    // Two of the folders become ones already there: what they held follows, in
    // one statement more, and the deleted rows' own references are looked at.
    assert_eq!(site.move_folder("Moved", "Other").await.unwrap().moved, 12);
    let (entries, folders) = since(written().await);
    assert!(entries <= 4 && folders <= 4, "merge: {entries} and {folders} statements");
    drop(admin);
    task.await.unwrap().unwrap();
    drop(site);
    database.cleanup().await;
}
