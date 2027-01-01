//! What both stores promise, run against each of them.
//!
//! The PostgreSQL half is ignored unless `COGNIA_OPS_TEST_DATABASE_URL` names a
//! disposable database. Use a role that is not a superuser: row-level security
//! does not apply to one. Every test works in a schema of its own.

use cognia_deployment::agent_protocol::{running_release_unknown_result, LogCursor};
use cognia_deployment::{DeploymentTarget, OperationKind, OperationState};
use cognia_ops_controller::{
    AgentWorker, ClaimedOperation, InMemoryStore, NewOperation, Operation, OpsErrorBody, PgStore,
    Store, StoreError,
};
use serde_json::{json, Value};
use uuid::Uuid;

const TENANT: &str = "tenant-a";
const TARGET: &str = "staging";

/// A PostgreSQL store in an empty schema, and the URL that reaches it.
async fn postgres() -> (PgStore, String) {
    let url = postgres_schema().await;
    (PgStore::connect(&url, 6).await.unwrap(), url)
}

async fn postgres_schema() -> String {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let url = std::env::var("COGNIA_OPS_TEST_DATABASE_URL").unwrap();
    let schema = format!("ops_{}", Uuid::new_v4().simple());
    raw(&url)
        .await
        .batch_execute(&format!("CREATE SCHEMA {schema}"))
        .await
        .unwrap();
    let separator = if url.contains('?') { '&' } else { '?' };
    format!("{url}{separator}options=-c%20search_path%3D{schema}")
}

/// A connection of its own, outside the store's pool.
async fn raw(url: &str) -> tokio_postgres::Client {
    let (client, connection) = tokio_postgres::connect(url, tokio_postgres::NoTls)
        .await
        .unwrap();
    tokio::spawn(connection);
    client
}

macro_rules! on_both_stores {
    ($($scenario:ident),* $(,)?) => {
        mod memory {
            $(#[tokio::test]
            async fn $scenario() {
                super::$scenario(&super::InMemoryStore::default()).await;
            })*
        }
        mod postgres {
            $(#[tokio::test]
            #[ignore = "set COGNIA_OPS_TEST_DATABASE_URL to a disposable PostgreSQL database"]
            async fn $scenario() {
                super::$scenario(&super::postgres().await.0).await;
            })*
        }
    };
}

on_both_stores!(
    an_operation_holds_its_target_until_it_ends,
    an_operation_without_a_result_waits_for_the_agent_that_has_it,
    an_operation_of_a_lost_connection_is_answered_by_the_next_one,
    an_operator_can_close_only_an_operation_with_an_unknown_result,
    the_release_shown_is_the_last_one_an_agent_verified,
    a_partly_finished_backup_keeps_its_recovery_points,
    a_log_line_is_stored_once,
    a_deleted_log_line_is_not_collected_again,
    a_repeated_registration_gets_its_own_answer,
    every_state_change_is_an_event,
);

fn worker(agent: &str) -> AgentWorker {
    AgentWorker {
        agent_id: agent.into(),
        connection_id: Uuid::new_v4(),
    }
}

async fn queue(store: &dyn Store, kind: OperationKind, key: &str) -> Operation {
    let admin_lease = if kind.requires_admin_lease() {
        let ttl = chrono::Duration::minutes(1);
        let lease = store
            .create_admin_lease(TENANT, "operator", TARGET, kind, ttl)
            .await
            .unwrap();
        Some(lease.token)
    } else {
        None
    };
    store
        .create_operation(NewOperation {
            tenant_id: TENANT.into(),
            target_id: TARGET.into(),
            kind,
            request: json!({}),
            created_by: "operator".into(),
            idempotency_key: key.into(),
            admin_lease,
        })
        .await
        .unwrap()
}

async fn claim(store: &dyn Store, worker: &AgentWorker) -> Option<ClaimedOperation> {
    store
        .claim_operation_for_target(TENANT, TARGET, worker, 60)
        .await
        .unwrap()
}

/// Claim the next operation and send it to the agent.
async fn dispatch(store: &dyn Store, worker: &AgentWorker) -> Uuid {
    let id = claim(store, worker).await.expect("an operation").operation.id;
    store
        .transition_operation(TENANT, id, worker, OperationState::Preparing, None, None)
        .await
        .unwrap();
    store
        .dispatch_operation(TENANT, id, worker, &json!({ "sent": id }))
        .await
        .unwrap();
    id
}

async fn settle(
    store: &dyn Store,
    id: Uuid,
    worker: &AgentWorker,
    state: OperationState,
    result: Option<Value>,
) -> Result<Operation, StoreError> {
    if state == OperationState::Succeeded {
        // Refused from `reconciling`, which goes straight to its end.
        let _ = store
            .transition_operation(TENANT, id, worker, OperationState::Verifying, None, None)
            .await;
    }
    store
        .transition_operation(TENANT, id, worker, state, result, None)
        .await
}

/// Run a whole operation of `kind` to `state`.
async fn run(
    store: &dyn Store,
    kind: OperationKind,
    state: OperationState,
    result: Value,
) -> Operation {
    queue(store, kind, &Uuid::new_v4().to_string()).await;
    let agent = worker("agent-1");
    let id = dispatch(store, &agent).await;
    settle(store, id, &agent, state, Some(result)).await.unwrap()
}

/// Let the lease on `id` run out and sweep.
async fn expire(store: &dyn Store, id: Uuid, worker: &AgentWorker) {
    assert!(store
        .heartbeat_operation(TENANT, id, worker, 0)
        .await
        .unwrap());
    assert!(!store
        .heartbeat_operation(TENANT, id, worker, 60)
        .await
        .unwrap());
    assert_eq!(store.expire_leases().await.unwrap(), 1);
}

async fn get(store: &dyn Store, id: Uuid) -> Operation {
    store.get_operation(TENANT, id).await.unwrap().unwrap()
}

fn lost() -> OpsErrorBody {
    OpsErrorBody {
        code: "agent_connection_lost".into(),
        message: String::new(),
        details: None,
    }
}

async fn an_operation_holds_its_target_until_it_ends(store: &dyn Store) {
    let first = queue(store, OperationKind::Backup, "first").await;
    let second = queue(store, OperationKind::Backup, "second").await;
    let (one, other) = (worker("agent-1"), worker("agent-2"));
    let claimed = claim(store, &one).await.unwrap();
    assert_eq!(claimed.operation.id, first.id, "the oldest goes first");
    assert!(claimed.dispatched_payload.is_none());
    assert!(claim(store, &other).await.is_none());

    // An expired lease alone gives nobody the target; the sweep decides.
    store
        .heartbeat_operation(TENANT, first.id, &one, 0)
        .await
        .unwrap();
    assert!(claim(store, &other).await.is_none());
    assert_eq!(store.expire_leases().await.unwrap(), 1);

    // No agent was given it, so it is simply next again.
    assert_eq!(get(store, first.id).await.state, OperationState::Queued);
    let again = dispatch(store, &other).await;
    assert_eq!(again, first.id);
    assert!(matches!(
        store
            .transition_operation(TENANT, again, &one, OperationState::Failed, None, None)
            .await,
        Err(StoreError::NotFound)
    ));
    settle(store, again, &other, OperationState::Failed, None)
        .await
        .unwrap();
    assert_eq!(
        claim(store, &one).await.unwrap().operation.id,
        second.id,
        "the target is free"
    );
}

async fn an_operation_without_a_result_waits_for_the_agent_that_has_it(store: &dyn Store) {
    let operation = queue(store, OperationKind::Backup, "backup").await;
    let next = queue(store, OperationKind::Backup, "next").await;
    let (first, second) = (worker("agent-1"), worker("agent-1"));
    dispatch(store, &first).await;
    expire(store, operation.id, &first).await;

    let unknown = get(store, operation.id).await;
    assert_eq!(unknown.state, OperationState::Reconciling);
    assert_eq!(unknown.error.unwrap().code, "agent_result_unknown");
    assert!(matches!(
        store.cancel_operation(TENANT, operation.id).await,
        Err(StoreError::InvalidTransition)
    ));
    // Neither this operation nor the next one goes to another agent.
    assert!(claim(store, &worker("agent-2")).await.is_none());

    let asked_again = claim(store, &second).await.unwrap();
    assert_eq!(asked_again.operation.id, operation.id);
    assert_eq!(asked_again.operation.state, OperationState::Reconciling);
    assert_eq!(
        asked_again.dispatched_payload,
        Some(json!({ "sent": operation.id })),
        "the agent gets what it was given"
    );
    assert!(claim(store, &worker("agent-1")).await.is_none());

    // The first connection was only slow. Its result is the result.
    let settled = settle(store, operation.id, &first, OperationState::RolledBack, None)
        .await
        .unwrap();
    assert_eq!(settled.state, OperationState::RolledBack);
    assert!(settled.error.is_none());
    assert!(matches!(
        settle(store, operation.id, &second, OperationState::Failed, None).await,
        Err(StoreError::NotFound)
    ));
    assert_eq!(claim(store, &second).await.unwrap().operation.id, next.id);
}

async fn an_operation_of_a_lost_connection_is_answered_by_the_next_one(store: &dyn Store) {
    let operation = queue(store, OperationKind::Restore, "restore").await;
    let lost_connection = worker("agent-1");
    dispatch(store, &lost_connection).await;
    for (worker, held) in [
        (&worker("agent-1"), false),
        (&lost_connection, true),
        (&lost_connection, false),
    ] {
        let marked = store
            .mark_result_unknown(TENANT, operation.id, worker, lost())
            .await
            .unwrap();
        assert_eq!(marked, held);
    }
    assert_eq!(
        get(store, operation.id).await.error.unwrap().code,
        "agent_connection_lost"
    );

    let next_connection = worker("agent-1");
    assert!(claim(store, &next_connection).await.is_some());
    // This one is lost too, and lets go at once.
    assert!(store
        .mark_result_unknown(TENANT, operation.id, &next_connection, lost())
        .await
        .unwrap());
    let last = worker("agent-1");
    assert!(claim(store, &last).await.is_some());
    let settled = settle(store, operation.id, &last, OperationState::Succeeded, None)
        .await
        .unwrap();
    assert_eq!(settled.state, OperationState::Succeeded);
}

async fn an_operator_can_close_only_an_operation_with_an_unknown_result(store: &dyn Store) {
    register(store, "Staging", "register").await;
    let operation = queue(store, OperationKind::Upgrade, "upgrade").await;
    let close = || store.close_operation(TENANT, operation.id, "user-1");
    assert!(matches!(close().await, Err(StoreError::InvalidTransition)));
    let agent = worker("agent-1");
    dispatch(store, &agent).await;
    assert!(matches!(close().await, Err(StoreError::InvalidTransition)));
    expire(store, operation.id, &agent).await;
    assert!(matches!(
        store.close_operation("tenant-b", operation.id, "user-1").await,
        Err(StoreError::NotFound)
    ));

    let closed = close().await.unwrap();
    assert_eq!(closed.state, OperationState::Failed);
    let error = closed.error.unwrap();
    assert_eq!(error.code, "operation_result_unknown");
    assert_eq!(error.details, Some(json!({ "closedBy": "user-1" })));
    assert!(server(store).await.release_unknown);
    // The record stays what the operator decided.
    assert!(matches!(
        settle(store, operation.id, &agent, OperationState::Succeeded, None).await,
        Err(StoreError::NotFound)
    ));
    queue(store, OperationKind::Backup, "after").await;
    assert!(claim(store, &worker("agent-2")).await.is_some());
}

async fn server(store: &dyn Store) -> cognia_ops_controller::ServerSummary {
    let detail = store.get_server(TENANT, TARGET).await.unwrap().unwrap();
    let listed = store.list_servers(TENANT).await.unwrap().remove(0);
    assert_eq!(listed.release_digest, detail.summary.release_digest);
    assert_eq!(listed.release_unknown, detail.summary.release_unknown);
    detail.summary
}

async fn the_release_shown_is_the_last_one_an_agent_verified(store: &dyn Store) {
    use OperationState as S;
    register(store, "Staging", "register").await;
    assert_eq!(
        server(store).await.release_digest,
        None,
        "a registered image was not deployed"
    );
    let image = |byte: &str| format!("server@sha256:{}", byte.repeat(64));
    let release = |byte: &str| json!({ "serverImage": image(byte) });
    let unknown = running_release_unknown_result(None);
    for (kind, state, result, digest, is_unknown) in [
        (OperationKind::Deploy, S::Failed, unknown.clone(), None, true),
        (
            OperationKind::Deploy,
            S::Succeeded,
            json!({ "release": release("a") }),
            Some(image("a")),
            false,
        ),
        (
            OperationKind::Upgrade,
            S::RollbackFailed,
            unknown,
            Some(image("a")),
            true,
        ),
        // Refused before it touched anything: what runs is as unknown as before.
        (
            OperationKind::Upgrade,
            S::Failed,
            json!({}),
            Some(image("a")),
            true,
        ),
        (
            OperationKind::Upgrade,
            S::RolledBack,
            json!({ "restoredRelease": release("a") }),
            Some(image("a")),
            false,
        ),
        (
            OperationKind::Restore,
            S::Failed,
            json!({}),
            Some(image("a")),
            false,
        ),
    ] {
        run(store, kind, state, result).await;
        let server = server(store).await;
        assert_eq!(server.release_digest, digest, "{kind:?} {state:?}");
        assert_eq!(server.release_unknown, is_unknown, "{kind:?} {state:?}");
    }
    register(store, "Renamed", "again").await;
    assert_eq!(server(store).await.release_digest, Some(image("a")));
}

async fn a_partly_finished_backup_keeps_its_recovery_points(store: &dyn Store) {
    let report = |id: &str| {
        json!({ "recoveryPoints": [{
            "id": id,
            "kind": "object-store",
            "manifestSha256": "a".repeat(64),
            "sizeBytes": 4096,
            "verified": true,
            "createdAt": "2026-08-01T10:00:00Z"
        }] })
    };
    for (id, state) in [
        ("whole", OperationState::Succeeded),
        ("partial", OperationState::Failed),
    ] {
        run(store, OperationKind::Backup, state, report(id)).await;
    }
    run(
        store,
        OperationKind::Backup,
        OperationState::Failed,
        json!({}),
    )
    .await;
    let mut ids = store
        .list_backups(TENANT, TARGET)
        .await
        .unwrap()
        .into_iter()
        .map(|point| point.id)
        .collect::<Vec<_>>();
    ids.sort();
    assert_eq!(ids, ["partial", "whole"]);
    assert!(store.list_backups("tenant-b", TARGET).await.unwrap().is_empty());
}

async fn a_log_line_is_stored_once(store: &dyn Store) {
    assert_eq!(store.log_cursor(TENANT, TARGET).await.unwrap(), None);
    let cursor = json!({ "timestamp": "2026-08-01T10:00:00.000000002Z", "lines": 2 });
    let collected = run(
        store,
        OperationKind::CollectLogs,
        OperationState::Succeeded,
        json!({
            "lines": [
                { "timestamp": "2026-08-01T10:00:00.000000002Z", "message": "one" },
                { "timestamp": "2026-08-01T10:00:00.000000002Z", "message": "two" }
            ],
            "cursor": cursor,
            "truncated": false
        }),
    )
    .await;
    let summary = json!({ "collected": 2, "truncated": false, "cursor": cursor });
    assert_eq!(collected.result, Some(summary));
    let stored = LogCursor {
        timestamp: "2026-08-01T10:00:00.000000002Z".into(),
        lines: 2,
    };
    assert_eq!(
        store.log_cursor(TENANT, TARGET).await.unwrap(),
        Some(stored.clone())
    );

    // Nothing new since: nothing is stored.
    run(
        store,
        OperationKind::CollectLogs,
        OperationState::Succeeded,
        json!({ "lines": [], "cursor": cursor, "truncated": false }),
    )
    .await;
    let logs = store.list_logs(TENANT, TARGET, 10).await.unwrap();
    let messages = logs.iter().map(|entry| entry.message.as_str());
    assert_eq!(messages.collect::<Vec<_>>(), ["two", "one"], "newest first");
    let written_at = chrono::DateTime::parse_from_rfc3339("2026-08-01T10:00:00Z").unwrap();
    assert_eq!(logs[0].timestamp.timestamp(), written_at.timestamp());
    assert_eq!(store.log_cursor(TENANT, TARGET).await.unwrap(), Some(stored));
    assert_eq!(store.log_cursor("tenant-b", TARGET).await.unwrap(), None);
}

async fn a_deleted_log_line_is_not_collected_again(store: &dyn Store) {
    let cursor = LogCursor {
        timestamp: "2100-01-01T00:00:00Z".into(),
        lines: 2,
    };
    // The target's clock was behind and is now ahead.
    run(
        store,
        OperationKind::CollectLogs,
        OperationState::Succeeded,
        json!({
            "lines": [
                { "timestamp": "2001-01-01T00:00:00Z", "message": "one" },
                { "timestamp": "2100-01-01T00:00:00Z", "message": "two" },
                { "timestamp": "2100-01-01T00:00:00Z", "message": "three" }
            ],
            "cursor": cursor,
            "truncated": false
        }),
    )
    .await;
    let stored = async || store.list_logs(TENANT, TARGET, 10).await.unwrap().len();
    let day = chrono::Duration::days(1);
    assert_eq!(store.delete_expired_logs(day, 10).await.unwrap(), 0);
    assert_eq!(stored().await, 3);

    let at_once = chrono::Duration::zero();
    for (deleted, left) in [(2, 1), (1, 0), (0, 0)] {
        assert_eq!(
            store.delete_expired_logs(at_once, 2).await.unwrap(),
            deleted
        );
        assert_eq!(stored().await, left);
    }
    assert_eq!(
        store.log_cursor(TENANT, TARGET).await.unwrap(),
        Some(cursor)
    );
}

fn target(label: &str) -> DeploymentTarget {
    serde_json::from_value(json!({
        "apiVersion": "deploy.cognia.dev/v1alpha1",
        "kind": "DeploymentTarget",
        "metadata": { "id": TARGET, "label": label },
        "spec": {
            "topology": "compose",
            "publicUrl": "https://server.example.com",
            "compose": { "projectName": "cognia", "deploymentRoot": "/opt/cognia" },
            "controller": { "url": "https://ops.example.com", "credentialRef": "ops/staging" },
            "identity": {
                "provider": "oidc", "issuer": "https://auth.example.com/oidc",
                "audience": "https://server.example.com/api", "tenantClaim": "organization_id",
                "scopes": { "read": "servers:read", "operate": "servers:operate", "admin": "servers:admin" }
            },
            "objectStore": {
                "provider": "s3-compatible", "endpoint": "https://s3.example.com",
                "region": "auto", "bucket": "backups", "pathStyle": false,
                "credentialRef": "backups/staging"
            },
            "snapshots": { "provider": "none" },
            "tls": { "provider": "acme-http01" },
            "secrets": { "provider": "file", "rootRef": "cognia/staging" },
            "images": {
                "server": format!("server@sha256:{}", "f".repeat(64)),
                "runner": format!("runner@sha256:{}", "f".repeat(64)),
                "workspaceRuntime": format!("runtime@sha256:{}", "f".repeat(64))
            }
        }
    }))
    .unwrap()
}

async fn register(store: &dyn Store, label: &str, key: &str) -> (i64, String) {
    let detail = store
        .register_target(TENANT, target(label), key)
        .await
        .unwrap();
    (detail.target_revision, detail.summary.label)
}

async fn a_repeated_registration_gets_its_own_answer(store: &dyn Store) {
    let first = register(store, "A", "key-a").await;
    assert_eq!(first, (1, "A".into()));
    // Retries of A race with the registrations that replace it.
    let replaced = async {
        for (revision, label) in [(2, "B"), (3, "C"), (4, "D")] {
            let replaced = register(store, label, label).await;
            assert_eq!(replaced, (revision, label.into()));
        }
    };
    let retried = async {
        for _ in 0..10 {
            assert_eq!(register(store, "A", "key-a").await, (1, "A".into()));
        }
    };
    tokio::join!(replaced, retried);
    assert_eq!(register(store, "A", "key-a").await, first);
    let (current, revision) = store
        .get_deployment_target(TENANT, TARGET)
        .await
        .unwrap()
        .unwrap();
    assert_eq!((revision, current.metadata.label.as_str()), (4, "D"));
    assert!(matches!(
        store.register_target(TENANT, target("B"), "key-a").await,
        Err(StoreError::IdempotencyConflict)
    ));
}

async fn every_state_change_is_an_event(store: &dyn Store) {
    let operation = queue(store, OperationKind::Backup, "backup").await;
    let agent = worker("agent-1");
    dispatch(store, &agent).await;
    expire(store, operation.id, &agent).await;
    settle(store, operation.id, &agent, OperationState::Succeeded, Some(json!({
        "recoveryPoints": [{
            "id": "backup-1", "kind": "object-store", "manifestSha256": "a".repeat(64),
            "sizeBytes": 1, "verified": true, "createdAt": "2026-08-01T10:00:00Z"
        }]
    })))
    .await
    .unwrap();
    let events = store
        .list_operation_events(TENANT, operation.id)
        .await
        .unwrap();
    use OperationState as S;
    assert_eq!(
        events.iter().map(|event| event.state).collect::<Vec<_>>(),
        [
            S::Queued,
            S::Validating,
            S::Preparing,
            S::Executing,
            S::Reconciling,
            S::Succeeded
        ]
    );
    assert!(events.is_sorted_by(|left, right| left.id < right.id));
    assert_eq!(events[4].message, "operation reconciling");
    let (_, cursor) = store.list_operations(TENANT, None, 10).await.unwrap();
    assert_eq!(cursor, events[5].id);
    assert!(store.events_after(TENANT, cursor).await.unwrap().is_empty());
}

/// A transaction that commits late must not put its event behind a cursor that
/// a reader already moved past.
#[tokio::test]
#[ignore = "set COGNIA_OPS_TEST_DATABASE_URL to a disposable PostgreSQL database"]
async fn postgres_shows_an_event_that_committed_late() {
    let (store, url) = postgres().await;
    let (slow, fast) = (
        queue(&store, OperationKind::Backup, "slow").await.id,
        queue(&store, OperationKind::Backup, "fast").await.id,
    );
    let (_, mut cursor) = store.list_operations(TENANT, None, 10).await.unwrap();
    let open = raw(&url).await;
    open.batch_execute(&format!(
        "BEGIN; SELECT set_config('app.tenant_id', '{TENANT}', true);
         UPDATE operations SET state='cancelled' WHERE id='{slow}'"
    ))
    .await
    .unwrap();
    let store = std::sync::Arc::new(store);
    let second = tokio::spawn({
        let store = store.clone();
        async move { store.cancel_operation(TENANT, fast).await }
    });
    // Long enough for the second to commit, if nothing holds it back.
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    let mut seen = store.events_after(TENANT, cursor).await.unwrap();
    cursor = seen.last().map_or(cursor, |event| event.id);
    open.batch_execute("COMMIT").await.unwrap();
    second.await.unwrap().unwrap();
    seen.extend(store.events_after(TENANT, cursor).await.unwrap());
    let seen = seen
        .iter()
        .map(|event| event.operation_id)
        .collect::<Vec<_>>();
    assert_eq!(seen, [slow, fast]);
}

/// A tenant's writers wait for each other, another tenant's do not.
#[tokio::test]
#[ignore = "set COGNIA_OPS_TEST_DATABASE_URL to a disposable PostgreSQL database"]
async fn postgres_orders_events_per_tenant_only() {
    let (store, url) = postgres().await;
    let held = queue(&store, OperationKind::Backup, "held").await.id;
    let open = raw(&url).await;
    open.batch_execute(&format!(
        "BEGIN; SELECT set_config('app.tenant_id', '{TENANT}', true);
         UPDATE operations SET state='cancelled' WHERE id='{held}'"
    ))
    .await
    .unwrap();
    let other = store.create_operation(NewOperation {
        tenant_id: "tenant-b".into(),
        target_id: TARGET.into(),
        kind: OperationKind::Backup,
        request: json!({}),
        created_by: "operator".into(),
        idempotency_key: "other".into(),
        admin_lease: None,
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), other)
        .await
        .expect("another tenant waited")
        .unwrap();
}

/// Logs of every tenant expire, by when the controller stored them. Those from
/// before it recorded that are kept for a full period after the upgrade.
#[tokio::test]
#[ignore = "set COGNIA_OPS_TEST_DATABASE_URL to a disposable PostgreSQL database"]
async fn postgres_deletes_expired_logs_of_every_tenant() {
    let url = postgres_schema().await;
    let other = raw(&url).await;
    for migration in [
        include_str!("../migrations/0001_init.sql"),
        include_str!("../migrations/0002_tenant_isolation.sql"),
        include_str!("../migrations/0003_release_bundles.sql"),
        include_str!("../migrations/0004_operation_results.sql"),
    ] {
        other.batch_execute(migration).await.unwrap();
    }
    other
        .batch_execute(
            "SELECT set_config('app.cross_tenant', 'on', false);
             INSERT INTO log_entries (tenant_id, target_id, timestamp, level, component, message)
             SELECT tenant, 'staging', day::timestamptz, 'info', 'cognia-server', day
             FROM unnest(ARRAY['tenant-a', 'tenant-b']) AS tenants(tenant),
                  unnest(ARRAY['2001-01-01', '2100-01-01']) AS days(day)",
        )
        .await
        .unwrap();

    let store = PgStore::connect(&url, 2).await.unwrap();
    // Every start runs the migrations again and must not date the lines anew.
    let collected_at = "SELECT max(collected_at) FROM log_entries";
    let first = other.query_one(collected_at, &[]).await.unwrap();
    drop(PgStore::connect(&url, 1).await.unwrap());
    let second = other.query_one(collected_at, &[]).await.unwrap();
    assert_eq!(
        first.get::<_, chrono::DateTime<chrono::Utc>>(0),
        second.get::<_, chrono::DateTime<chrono::Utc>>(0)
    );
    let month = chrono::Duration::days(30);
    assert_eq!(store.delete_expired_logs(month, 10).await.unwrap(), 0);

    other
        .batch_execute(
            "UPDATE log_entries SET collected_at=now() - interval '31 days'
             WHERE message='2100-01-01' OR tenant_id='tenant-b'",
        )
        .await
        .unwrap();
    for deleted in [2, 1, 0] {
        assert_eq!(store.delete_expired_logs(month, 2).await.unwrap(), deleted);
    }
    let left = store.list_logs("tenant-a", TARGET, 10).await.unwrap();
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].message, "2001-01-01");
    assert!(store
        .list_logs("tenant-b", TARGET, 10)
        .await
        .unwrap()
        .is_empty());
}

/// A database from before operations kept what was sent: what it holds stays
/// usable.
#[tokio::test]
#[ignore = "set COGNIA_OPS_TEST_DATABASE_URL to a disposable PostgreSQL database"]
async fn postgres_upgrades_a_database_with_work_in_it() {
    let url = postgres_schema().await;
    let old = raw(&url).await;
    for migration in [
        include_str!("../migrations/0001_init.sql"),
        include_str!("../migrations/0002_tenant_isolation.sql"),
        include_str!("../migrations/0003_release_bundles.sql"),
    ] {
        old.batch_execute(migration).await.unwrap();
    }
    let id = Uuid::new_v4();
    let config = serde_json::to_string(&target("A")).unwrap();
    let hash = {
        use sha2::{Digest as _, Sha256};
        let value: Value = serde_json::to_value(target("A")).unwrap();
        hex::encode(Sha256::digest(value.to_string().as_bytes()))
    };
    old.batch_execute(&format!(
        "SELECT set_config('app.tenant_id', '{TENANT}', false);
         INSERT INTO deployment_targets (tenant_id, id, label, config)
           VALUES ('{TENANT}', '{TARGET}', 'A', '{config}');
         INSERT INTO server_reports (tenant_id, id, label, topology, public_url)
           VALUES ('{TENANT}', '{TARGET}', 'A', 'compose', 'https://server.example.com/');
         INSERT INTO target_registrations (tenant_id, idempotency_key, request_hash, target_id)
           VALUES ('{TENANT}', 'key-a', '{hash}', '{TARGET}');
         INSERT INTO operations (id, tenant_id, target_id, kind, state, created_by,
             idempotency_key, lease_owner, lease_expires_at)
           VALUES ('{id}', '{TENANT}', '{TARGET}', 'upgrade', 'executing', 'operator',
             'upgrade', 'agent-1:old', now());
         INSERT INTO target_operation_locks
           VALUES ('{TENANT}', '{TARGET}', '{id}', 'agent-1:old', now());"
    ))
    .await
    .unwrap();

    let store = PgStore::connect(&url, 2).await.unwrap();
    // Every start runs the migrations again.
    drop(PgStore::connect(&url, 1).await.unwrap());
    assert_eq!(store.expire_leases().await.unwrap(), 1);
    assert_eq!(get(&store, id).await.state, OperationState::Reconciling);
    queue(&store, OperationKind::Backup, "next").await;
    let agent = worker("agent-1");
    assert!(
        claim(&store, &agent).await.is_none(),
        "nobody knows what was sent, and the target stays held"
    );
    store.close_operation(TENANT, id, "user-1").await.unwrap();
    assert!(claim(&store, &agent).await.is_some());

    // Its answer was not kept: it is the target as it is, while it still is.
    assert_eq!(register(&store, "A", "key-a").await, (1, "A".into()));
    register(&store, "B", "key-b").await;
    assert!(matches!(
        store.register_target(TENANT, target("A"), "key-a").await,
        Err(StoreError::IdempotencyConflict)
    ));
}
