//! The agent gateway over a real WebSocket, with an agent the test drives.

use cognia_deployment::agent_protocol::{
    AgentHeartbeat, AgentHello, AgentOperation, AgentToControllerMessage, AgentTransition,
    ControllerToAgentMessage, SignedOperation, AGENT_PROTOCOL_VERSION,
};
use cognia_deployment::{DeploymentTopology, OperationKind, OperationState};
use cognia_ops_controller::{
    router, AgentTiming, AppState, EnrollmentGrant, InMemoryStore, NewOperation, Operation,
    OperationSigner, Store, TestAuthenticator,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::time::{sleep, timeout};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use uuid::Uuid;

const TENANT: &str = "tenant-a";
const TARGET: &str = "staging";
/// Longer than the one-second lease of these tests, sweep included.
const PAST_THE_LEASE: Duration = Duration::from_millis(1500);

struct Controller {
    store: Arc<InMemoryStore>,
    address: std::net::SocketAddr,
}

impl Controller {
    async fn start(report_limit: fn(OperationKind) -> Duration) -> Self {
        let store = Arc::new(InMemoryStore::default());
        store
            .register_target(
                TENANT,
                serde_json::from_value(target_json()).unwrap(),
                "register",
            )
            .await
            .unwrap();
        let grant = EnrollmentGrant {
            tenant_id: TENANT.into(),
            target_id: TARGET.into(),
        };
        let expires_at = chrono::Utc::now() + chrono::Duration::hours(24);
        store
            .register_agent(&grant, "agent-1", "fingerprint-1", expires_at)
            .await
            .unwrap();
        let key = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, [5_u8; 32]);
        let mut state = AppState::new(store.clone(), Arc::new(TestAuthenticator))
            .with_operation_signer(OperationSigner::from_base64("key-1".into(), &key).unwrap())
            .with_agent_proxy_token(b"proxy".to_vec());
        state.agent_timing = AgentTiming {
            poll: Duration::from_millis(10),
            lease_seconds: 1,
            silence: Duration::from_millis(800),
            report_limit,
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router(state)).await });
        let sweep = store.clone();
        tokio::spawn(async move {
            loop {
                sweep.expire_leases().await.unwrap();
                sleep(Duration::from_millis(20)).await;
            }
        });
        Self { store, address }
    }

    async fn queue(&self, kind: OperationKind, request: Value) -> Uuid {
        let mut admin_lease = None;
        if kind.requires_admin_lease() {
            let ttl = chrono::Duration::minutes(1);
            let lease = self
                .store
                .create_admin_lease(TENANT, "operator", TARGET, kind, ttl)
                .await
                .unwrap();
            admin_lease = Some(lease.token);
        }
        self.store
            .create_operation(NewOperation {
                tenant_id: TENANT.into(),
                target_id: TARGET.into(),
                kind,
                request,
                created_by: "operator".into(),
                idempotency_key: Uuid::new_v4().to_string(),
                admin_lease,
            })
            .await
            .unwrap()
            .id
    }

    async fn operation(&self, id: Uuid) -> Operation {
        self.store.get_operation(TENANT, id).await.unwrap().unwrap()
    }

    async fn wait_for(&self, id: Uuid, state: OperationState) -> Operation {
        timeout(Duration::from_secs(5), async {
            loop {
                let operation = self.operation(id).await;
                if operation.state == state {
                    return operation;
                }
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("the operation never became {state:?}"))
    }

    async fn connect(&self) -> Agent {
        self.connect_until(chrono::Utc::now().timestamp() + 24 * 60 * 60)
            .await
    }

    async fn connect_until(&self, certificate_expires_at: i64) -> Agent {
        let mut request = format!("ws://{}/v1/agent/connect", self.address)
            .into_client_request()
            .unwrap();
        for (name, value) in [
            ("x-cognia-proxy-authorization", "proxy"),
            ("x-cognia-mtls-verified", "SUCCESS"),
            ("x-cognia-client-cert-sha256", "fingerprint-1"),
        ] {
            request.headers_mut().insert(name, value.parse().unwrap());
        }
        let (socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        let mut agent = Agent { socket };
        agent
            .send(AgentToControllerMessage::Hello(AgentHello {
                api_version: AGENT_PROTOCOL_VERSION.into(),
                agent_id: "agent-1".into(),
                target_id: TARGET.into(),
                topology: DeploymentTopology::Compose,
                agent_version: "test".into(),
                certificate_expires_at,
            }))
            .await;
        agent
    }
}

struct Agent {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
}

impl Agent {
    async fn send(&mut self, message: AgentToControllerMessage) {
        let text = serde_json::to_string(&message).unwrap();
        self.socket.send(Message::Text(text.into())).await.unwrap();
    }

    async fn heartbeat(&mut self, running: Option<Uuid>) {
        self.send(AgentToControllerMessage::Heartbeat(AgentHeartbeat {
            operation_id: running.map(|id| id.to_string()),
            observed_at: 0,
        }))
        .await;
    }

    /// Keep the connection alive for `duration`, naming `running` or not.
    async fn beat(&mut self, duration: Duration, running: Option<Uuid>) {
        for _ in 0..duration.as_millis() / 100 {
            self.heartbeat(running).await;
            sleep(Duration::from_millis(100)).await;
        }
    }

    async fn text(&mut self) -> String {
        timeout(Duration::from_secs(5), self.socket.next())
            .await
            .expect("nothing came")
            .expect("closed")
            .unwrap()
            .into_text()
            .unwrap()
            .to_string()
    }

    async fn message(&mut self) -> ControllerToAgentMessage {
        serde_json::from_str(&self.text().await).unwrap()
    }

    async fn operation(&mut self) -> SignedOperation {
        match self.message().await {
            ControllerToAgentMessage::Operation(operation) => *operation,
            other => panic!("not an operation: {other:?}"),
        }
    }

    async fn gets_nothing(&mut self) {
        let waited = timeout(Duration::from_millis(200), self.socket.next()).await;
        assert!(waited.is_err(), "{waited:?}");
    }

    async fn answer(&mut self, id: Uuid, state: OperationState, code: Option<&str>, result: Value) {
        self.send(AgentToControllerMessage::Transition(AgentTransition {
            operation_id: id.to_string(),
            state,
            result: Some(result),
            error_code: code.map(str::to_owned),
            error_message: code.map(str::to_owned),
        }))
        .await;
    }
}

fn no_limit(_: OperationKind) -> Duration {
    Duration::from_secs(60 * 60)
}

/// The agent only reports that it is there, and the operation is not renewed by
/// that. Named in the heartbeats, it is.
#[tokio::test]
async fn only_an_agent_that_says_it_runs_the_operation_keeps_its_lease() {
    let controller = Controller::start(no_limit).await;
    let id = controller.queue(OperationKind::Backup, json!({})).await;
    let mut agent = controller.connect().await;
    assert_eq!(agent.operation().await.operation_id, id.to_string());
    agent.beat(PAST_THE_LEASE, Some(id)).await;
    assert_eq!(controller.operation(id).await.state, OperationState::Executing);

    agent.beat(PAST_THE_LEASE, None).await;
    let unknown = controller.operation(id).await;
    assert_eq!(unknown.state, OperationState::Reconciling);
    assert_eq!(unknown.error.unwrap().code, "agent_result_unknown");
}

/// An operation that hangs on the host, reported as running for ever, becomes
/// visible as one without a result. Nothing else is sent to the busy agent, and
/// its late answer still counts.
#[tokio::test]
async fn an_operation_that_runs_past_its_limit_is_shown_as_unknown_until_it_answers() {
    let controller = Controller::start(|_| Duration::from_millis(300)).await;
    let hung = controller.queue(OperationKind::Upgrade, upgrade()).await;
    let next = controller.queue(OperationKind::Backup, json!({})).await;
    let mut agent = controller.connect().await;
    agent.operation().await;
    agent
        .beat(PAST_THE_LEASE + Duration::from_millis(300), Some(hung))
        .await;
    assert_eq!(
        controller.operation(hung).await.state,
        OperationState::Reconciling
    );
    assert_eq!(controller.operation(next).await.state, OperationState::Queued);
    agent.gets_nothing().await;

    agent
        .answer(hung, OperationState::Succeeded, None, json!({ "release": {} }))
        .await;
    assert_eq!(agent.operation().await.operation_id, next.to_string());
    assert_eq!(
        controller.operation(hung).await.state,
        OperationState::Succeeded
    );
}

/// The connection drops while the agent works. The operation is not run again
/// by anyone else and not shown as queued: the agent is asked under the same id
/// with what it was given, and what it saved settles it.
#[tokio::test]
async fn a_lost_result_is_asked_for_again_under_the_same_id() {
    let controller = Controller::start(no_limit).await;
    let id = controller.queue(OperationKind::Upgrade, upgrade()).await;
    let mut agent = controller.connect().await;
    let sent = agent.operation().await;
    drop(agent);
    let unknown = controller.wait_for(id, OperationState::Reconciling).await;
    assert_eq!(unknown.error.unwrap().code, "agent_connection_lost");

    // Registered again meanwhile: a new deploy would be refused as stale.
    controller
        .store
        .register_target(
            TENANT,
            serde_json::from_value(target_json()).unwrap(),
            "register-again",
        )
        .await
        .unwrap();
    let mut agent = controller.connect().await;
    let again = agent.operation().await;
    assert_eq!(again.operation_id, sent.operation_id);
    assert_eq!(
        serde_json::to_value(&again.payload).unwrap(),
        serde_json::to_value(&sent.payload).unwrap()
    );
    assert_eq!(
        controller.operation(id).await.state,
        OperationState::Reconciling
    );

    // An agent that could not even look it up has not answered.
    agent
        .answer(
            id,
            OperationState::Failed,
            Some("operation_verification_failed"),
            json!({}),
        )
        .await;
    agent.gets_nothing().await;
    assert_eq!(
        controller.operation(id).await.state,
        OperationState::Reconciling
    );
    agent.beat(PAST_THE_LEASE, None).await;
    assert_eq!(agent.operation().await.operation_id, id.to_string());
    agent
        .answer(
            id,
            OperationState::RolledBack,
            Some("release_verification_failed"),
            json!({ "restoredRelease": {} }),
        )
        .await;
    let settled = controller.wait_for(id, OperationState::RolledBack).await;
    assert_eq!(settled.error.unwrap().code, "release_verification_failed");
}

#[tokio::test]
async fn a_connection_that_went_silent_is_closed() {
    let controller = Controller::start(no_limit).await;
    let id = controller.queue(OperationKind::Backup, json!({})).await;
    let mut agent = controller.connect().await;
    agent.operation().await;
    let closed = timeout(Duration::from_secs(5), agent.socket.next()).await;
    assert!(
        !matches!(closed, Err(_) | Ok(Some(Ok(Message::Text(_))))),
        "{closed:?}"
    );
    controller.wait_for(id, OperationState::Reconciling).await;
}

/// The agent drops this connection to come back with its new certificate.
#[tokio::test]
async fn a_connection_asked_to_renew_its_certificate_gets_no_operation() {
    let controller = Controller::start(no_limit).await;
    let id = controller.queue(OperationKind::Backup, json!({})).await;
    let mut agent = controller
        .connect_until(chrono::Utc::now().timestamp() + 60)
        .await;
    assert!(matches!(
        agent.message().await,
        ControllerToAgentMessage::RotateCertificate(_)
    ));
    agent.gets_nothing().await;
    assert_eq!(controller.operation(id).await.state, OperationState::Queued);
}

#[tokio::test]
async fn a_log_collection_starts_where_the_last_one_stopped() {
    let controller = Controller::start(no_limit).await;
    let mut agent = controller.connect().await;
    let cursor = json!({ "timestamp": "2026-08-01T10:00:00.000000001Z", "lines": 1 });
    let mut starts = Vec::new();
    for lines in [
        json!([{ "timestamp": "2026-08-01T10:00:00.000000001Z", "message": "ready" }]),
        json!([]),
    ] {
        let id = controller
            .queue(OperationKind::CollectLogs, json!({ "limit": 50 }))
            .await;
        let AgentOperation::CollectLogs(parameters) = agent.operation().await.payload else {
            panic!("not a log collection");
        };
        assert_eq!(parameters.limit, 50);
        starts.push(serde_json::to_value(parameters.after).unwrap());
        let result = json!({ "lines": lines, "cursor": cursor, "truncated": false });
        agent
            .answer(id, OperationState::Succeeded, None, result)
            .await;
        controller.wait_for(id, OperationState::Succeeded).await;
    }
    assert_eq!(starts, [Value::Null, cursor]);
    let logs = controller.store.list_logs(TENANT, TARGET, 10).await;
    assert_eq!(logs.unwrap().len(), 1);
}

/// The agent checks the registered configuration, and a preflight of one that
/// was replaced meanwhile says so instead of passing.
#[tokio::test]
async fn a_preflight_is_sent_with_the_registered_target() {
    let controller = Controller::start(no_limit).await;
    let mut agent = controller.connect().await;
    let stale = controller
        .queue(
            OperationKind::Preflight,
            json!({ "targetRevision": 7, "topology": "compose" }),
        )
        .await;
    let refused = controller.wait_for(stale, OperationState::Failed).await;
    assert_eq!(refused.error.unwrap().code, "invalid_agent_operation");

    controller
        .queue(
            OperationKind::Preflight,
            json!({ "targetRevision": 1, "topology": "compose" }),
        )
        .await;
    let AgentOperation::Preflight(parameters) = agent.operation().await.payload else {
        panic!("not a preflight");
    };
    assert_eq!(parameters.target_revision, 1);
    assert_eq!(
        serde_json::to_value(parameters.target).unwrap()["spec"]["objectStore"]["bucket"],
        "backups"
    );
}

/// The chosen copy reaches the agent inside what is signed. The default is sent
/// as it was before there was a choice, which an earlier agent can read.
#[tokio::test]
async fn a_restore_is_signed_for_the_copy_that_was_asked_for() {
    let controller = Controller::start(no_limit).await;
    let mut agent = controller.connect().await;
    let key = ed25519_dalek::SigningKey::from_bytes(&[5_u8; 32]).verifying_key();
    for (request, source) in [
        (json!({ "recoveryPointId": "backup-1" }), None),
        (
            json!({ "recoveryPointId": "backup-1", "source": "object-store" }),
            Some("object-store"),
        ),
    ] {
        let id = controller.queue(OperationKind::Restore, request).await;
        let sent: Value = serde_json::from_str(&agent.text().await).unwrap();
        let mut parameters = json!({
            "recoveryPointId": "backup-1",
            "destinationVolumeId": format!("restore-{id}"),
        });
        if let Some(source) = source {
            parameters["source"] = json!(source);
        }
        assert_eq!(sent["payload"]["payload"]["parameters"], parameters);
        let operation: SignedOperation = serde_json::from_value(sent["payload"].clone()).unwrap();
        operation
            .verify(TARGET, chrono::Utc::now().timestamp(), &key)
            .unwrap();
        agent
            .answer(id, OperationState::Succeeded, None, json!({}))
            .await;
        controller.wait_for(id, OperationState::Succeeded).await;
    }
}

fn upgrade() -> Value {
    json!({
        "targetRevision": 1,
        "release": {
            "serverImage": format!("server@sha256:{}", "a".repeat(64)),
            "runnerImage": format!("runner@sha256:{}", "b".repeat(64)),
            "workspaceRuntimeImage": format!("runtime@sha256:{}", "c".repeat(64)),
            "configRevision": "1"
        }
    })
}

fn target_json() -> Value {
    json!({
        "apiVersion": "deploy.cognia.dev/v1alpha1",
        "kind": "DeploymentTarget",
        "metadata": { "id": TARGET, "label": "Staging" },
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
                "server": format!("server@sha256:{}", "a".repeat(64)),
                "runner": format!("runner@sha256:{}", "b".repeat(64)),
                "workspaceRuntime": format!("runtime@sha256:{}", "c".repeat(64))
            }
        }
    })
}
