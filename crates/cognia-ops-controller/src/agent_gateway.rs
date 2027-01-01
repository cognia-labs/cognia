//! WebSocket gateway and Ed25519 operation signer for connected deploy agents.
//!
//! Authenticates agent connections, signs queued controller-to-agent
//! operations, renews their leases while the agent reports that it runs them,
//! and records what it says came of them.

use crate::store::StoreError;
use crate::{AgentIdentity, AgentWorker, AppState, ClaimedOperation, Operation, OpsErrorBody, ReleaseBundle};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use cognia_deployment::agent_protocol::{
    is_running_release_unknown, running_release_unknown_result, AgentOperation, AgentRelease,
    AgentToControllerMessage, AgentTransition, BackupParameters, CertificateRotationRequest,
    CollectLogsParameters, CollectStatusParameters, ControllerToAgentMessage, LogCursor,
    PreflightParameters, ReleaseParameters, RestoreParameters, RollbackParameters,
    RotateKeyParameters, SignedOperation, AGENT_PROTOCOL_VERSION, AGENT_UNREAD_CODES,
    RETAINED_AGENT_BUNDLE_LIMIT,
};
use cognia_deployment::{DeploymentTarget, OperationKind, OperationState};
use ed25519_dalek::{Signer, SigningKey};
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::time::{timeout, Instant};
use uuid::Uuid;

/// How long a signed operation stays valid for the agent.
const SIGNATURE_SECONDS: i64 = 60;

/// Log lines collected when the request names no number.
const DEFAULT_LOG_LINES: u16 = 200;

/// The clocks of an agent connection.
#[derive(Clone, Copy, Debug)]
pub struct AgentTiming {
    /// How often a connection looks for work and retries an unrecorded result.
    pub poll: Duration,
    /// How long an operation stays leased after the agent last said it runs it.
    pub lease_seconds: i64,
    /// A connection that said nothing for this long is dead: the agent sends a
    /// heartbeat every 20 seconds, whatever it is doing.
    pub silence: Duration,
    /// How long heartbeats keep renewing the lease of one operation. An agent
    /// that reports it as running after that has one that hangs, and the
    /// operation is shown as having an unknown result.
    pub report_limit: fn(OperationKind) -> Duration,
}

impl Default for AgentTiming {
    fn default() -> Self {
        Self {
            poll: Duration::from_secs(1),
            lease_seconds: 60,
            silence: Duration::from_secs(90),
            report_limit,
        }
    }
}

/// Longer than such an operation takes in practice: a deploy may pull images and
/// roll back, and a backup or restore takes as long as the data is big.
fn report_limit(kind: OperationKind) -> Duration {
    let minutes = match kind {
        OperationKind::Preflight
        | OperationKind::CollectStatus
        | OperationKind::CollectLogs
        | OperationKind::RotateKey => 30,
        OperationKind::Deploy | OperationKind::Upgrade | OperationKind::Rollback => 2 * 60,
        OperationKind::Backup | OperationKind::Restore => 6 * 60,
    };
    Duration::from_secs(minutes * 60)
}

/// How long the gateway keeps asking the store to record the result an agent
/// sent before it records the operation as failed instead. The agent sends a
/// result once; a store that cannot take it (a malformed result, a database
/// that stays down) must not hold the target's queue forever.
const TERMINAL_RECORD_WINDOW: Duration = Duration::from_secs(300);

/// A terminal result the agent sent, kept until the store has recorded it.
#[derive(Debug, Clone)]
struct PendingTerminal {
    kind: OperationKind,
    state: OperationState,
    result: Option<serde_json::Value>,
    error: Option<OpsErrorBody>,
    /// `Succeeded` passes through `Verifying` first; set once that is recorded.
    verified: bool,
    since: Instant,
    last_error: Option<String>,
}

/// What one attempt to record a [`PendingTerminal`] came to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TerminalWrite {
    /// The operation now holds the result (or the fallback failure).
    Recorded,
    /// The operation is no longer this agent's to finish: it already reached a
    /// terminal state (a write that committed before its answer was lost reads
    /// back this way).
    Gone,
    /// Not recorded yet; ask again on the next tick.
    Pending,
}

/// Ask the store, through `write`, to record `pending`. Transient failures
/// keep it pending; after [`TERMINAL_RECORD_WINDOW`] the operation is recorded
/// as failed with the reason, so the queue moves on.
async fn record_terminal<W, F>(
    pending: &mut PendingTerminal,
    now: Instant,
    write: W,
) -> TerminalWrite
where
    W: Fn(OperationState, Option<serde_json::Value>, Option<OpsErrorBody>) -> F,
    F: std::future::Future<Output = Result<Operation, StoreError>>,
{
    let mut failure = None;
    if pending.state == OperationState::Succeeded && !pending.verified {
        match write(OperationState::Verifying, None, None).await {
            // Already verifying: an earlier write landed and its answer was lost.
            Ok(_) | Err(StoreError::InvalidTransition) => pending.verified = true,
            Err(StoreError::NotFound) => return TerminalWrite::Gone,
            Err(error) => failure = Some(error),
        }
    }
    if failure.is_none() {
        match write(pending.state, pending.result.clone(), pending.error.clone()).await {
            Ok(_) => return TerminalWrite::Recorded,
            Err(StoreError::InvalidTransition | StoreError::NotFound) => {
                return TerminalWrite::Gone
            }
            Err(error) => failure = Some(error),
        }
    }
    if let Some(error) = failure {
        pending.last_error = Some(error.to_string());
    }
    if now.duration_since(pending.since) < TERMINAL_RECORD_WINDOW {
        return TerminalWrite::Pending;
    }
    let unrecorded = OpsErrorBody {
        code: "agent_result_unrecorded".into(),
        message: format!(
            "the agent reported {}, but the controller could not record it: {}",
            serde_json::to_value(pending.state)
                .ok()
                .and_then(|state| state.as_str().map(str::to_owned))
                .unwrap_or_else(|| format!("{:?}", pending.state)),
            pending.last_error.as_deref().unwrap_or("unknown error"),
        ),
        details: None,
    };
    // The release this operation left running is not recorded, so the one on
    // record may no longer be the one that runs.
    let changed_release = pending.kind.activates_release()
        && (pending.state == OperationState::Succeeded
            || is_running_release_unknown(pending.result.as_ref()));
    let result = changed_release.then(|| running_release_unknown_result(None));
    match write(OperationState::Failed, result, Some(unrecorded)).await {
        Ok(_) => TerminalWrite::Recorded,
        Err(StoreError::InvalidTransition | StoreError::NotFound) => TerminalWrite::Gone,
        Err(error) => {
            pending.last_error = Some(error.to_string());
            TerminalWrite::Pending
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RestoreApiRequest {
    recovery_point_id: String,
}

/// Ed25519 signer producing short-lived [`SignedOperation`] envelopes for deploy agents.
pub struct OperationSigner {
    key_id: String,
    key: SigningKey,
}

impl OperationSigner {
    /// Decodes a 32-byte base64 Ed25519 private key and tags signatures with `key_id`.
    pub fn from_base64(key_id: String, encoded_key: &str) -> anyhow::Result<Arc<Self>> {
        let bytes = BASE64.decode(encoded_key)?;
        let bytes: [u8; 32] = bytes
            .try_into()
            .map_err(|_| anyhow::anyhow!("controller signing key must contain 32 bytes"))?;
        Ok(Arc::new(Self {
            key_id,
            key: SigningKey::from_bytes(&bytes),
        }))
    }

    /// Wraps and signs an [`AgentOperation`] payload that the agent accepts for [`SIGNATURE_SECONDS`].
    pub fn sign(
        &self,
        operation_id: String,
        target_id: String,
        payload: AgentOperation,
        now: i64,
    ) -> anyhow::Result<SignedOperation> {
        let mut operation = SignedOperation {
            api_version: AGENT_PROTOCOL_VERSION.into(),
            operation_id,
            target_id,
            issued_at: now,
            expires_at: now + SIGNATURE_SECONDS,
            key_id: self.key_id.clone(),
            payload,
            signature: String::new(),
        };
        operation.signature = BASE64.encode(self.key.sign(&operation.signing_bytes()?).to_bytes());
        Ok(operation)
    }

    /// Returns the identifier of the active controller signing key.
    pub fn key_id(&self) -> &str {
        &self.key_id
    }

    /// Returns the base64-encoded Ed25519 public verifying key shared with enrolling agents.
    pub fn verifying_key_base64(&self) -> String {
        BASE64.encode(self.key.verifying_key().to_bytes())
    }
}

/// Axum WebSocket upgrade handler authenticating trusted mTLS proxy headers for deploy agents.
pub async fn connect(
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let Some(signer) = state.operation_signer.clone() else {
        return (StatusCode::SERVICE_UNAVAILABLE, "agent gateway unavailable").into_response();
    };
    let Some(expected_proxy_token) = state.agent_proxy_token.as_deref() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "agent proxy trust is not configured",
        )
            .into_response();
    };
    let supplied_proxy_token = headers
        .get("x-cognia-proxy-authorization")
        .map(|value| value.as_bytes());
    if !supplied_proxy_token.is_some_and(|token| constant_time_eq(token, expected_proxy_token)) {
        return (StatusCode::UNAUTHORIZED, "trusted agent proxy is required").into_response();
    }
    if headers
        .get("x-cognia-mtls-verified")
        .and_then(|value| value.to_str().ok())
        != Some("SUCCESS")
    {
        return (StatusCode::UNAUTHORIZED, "verified mTLS is required").into_response();
    }
    let Some(fingerprint) = headers
        .get("x-cognia-client-cert-sha256")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
    else {
        return (
            StatusCode::UNAUTHORIZED,
            "client certificate fingerprint missing",
        )
            .into_response();
    };
    upgrade.on_upgrade(move |socket| run_socket(socket, state, signer, fingerprint))
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right)
        .fold(0_u8, |difference, (left, right)| {
            difference | (left ^ right)
        })
        == 0
}

async fn run_socket(
    socket: WebSocket,
    state: AppState,
    signer: Arc<OperationSigner>,
    fingerprint: String,
) {
    let (mut writer, mut reader) = socket.split();
    let hello = timeout(Duration::from_secs(10), reader.next()).await;
    let Ok(Some(Ok(Message::Text(text)))) = hello else {
        return;
    };
    let Ok(AgentToControllerMessage::Hello(hello)) = serde_json::from_str(&text) else {
        return;
    };
    if hello.api_version != AGENT_PROTOCOL_VERSION {
        return;
    }
    let identity = match state
        .store
        .authenticate_agent(&hello.agent_id, &hello.target_id, &fingerprint)
        .await
    {
        Ok(Some(identity)) => identity,
        _ => return,
    };
    if state
        .store
        .record_agent_heartbeat(&identity.tenant_id, &identity.target_id, None)
        .await
        .is_err()
    {
        return;
    }
    let certificate_expires = hello.certificate_expires_at <= now_unix_seconds() + 6 * 60 * 60;
    if certificate_expires {
        let rotation = state
            .store
            .create_enrollment_token(
                &identity.tenant_id,
                &identity.target_id,
                &format!("certificate-rotation:{}", identity.agent_id),
                chrono::Duration::minutes(5),
            )
            .await;
        let Ok(rotation) = rotation else { return };
        let message = ControllerToAgentMessage::RotateCertificate(CertificateRotationRequest {
            enrollment_nonce: rotation.token,
        });
        let Ok(message) = serde_json::to_string(&message) else {
            return;
        };
        if writer.send(Message::Text(message.into())).await.is_err() {
            return;
        }
    }
    let mut connection = AgentConnection {
        worker: AgentWorker {
            agent_id: identity.agent_id.clone(),
            connection_id: Uuid::new_v4(),
        },
        state,
        signer,
        identity,
        in_flight: None,
    };
    // The agent drops a connection that asked it to renew its certificate, so
    // an operation sent over it would only be lost.
    connection
        .serve(&mut writer, &mut reader, !certificate_expires)
        .await;
    connection.end().await;
}

/// The operation a connection sent out and has no recorded result for. Nothing
/// else is sent while there is one: the agent runs one operation at a time.
struct InFlight {
    operation_id: Uuid,
    kind: OperationKind,
    /// Heartbeats renew its lease until then.
    renew_until: Instant,
    /// It was sent before, so the agent may have run it already.
    redelivered: bool,
    /// The result, when the agent sent it and the store did not take it yet.
    result: Option<PendingTerminal>,
}

struct AgentConnection {
    state: AppState,
    signer: Arc<OperationSigner>,
    identity: AgentIdentity,
    worker: AgentWorker,
    in_flight: Option<InFlight>,
}

/// Why a claimed operation was not sent.
#[derive(Debug, thiserror::Error)]
enum DispatchError {
    /// The request itself cannot become an agent operation, now or later.
    #[error(transparent)]
    Request(#[from] anyhow::Error),
    #[error(transparent)]
    Store(#[from] StoreError),
}

impl AgentConnection {
    async fn serve(
        &mut self,
        writer: &mut SplitSink<WebSocket, Message>,
        reader: &mut SplitStream<WebSocket>,
        accepts_operations: bool,
    ) {
        let timing = self.state.agent_timing;
        let mut readiness = None;
        let mut heard_at = Instant::now();
        let mut poll = tokio::time::interval(timing.poll);
        loop {
            tokio::select! {
                _ = poll.tick() => {
                    if heard_at.elapsed() > timing.silence {
                        tracing::warn!(target_id = %self.identity.target_id, "deploy agent went silent");
                        return;
                    }
                    if self.in_flight.is_some() {
                        self.record_result().await;
                        continue;
                    }
                    if !accepts_operations {
                        continue;
                    }
                    let Some(message) = self.next_operation().await else { continue };
                    if writer.send(message).await.is_err() {
                        return;
                    }
                }
                message = reader.next() => {
                    let Some(Ok(message)) = message else { return };
                    heard_at = Instant::now();
                    let Message::Text(text) = message else { continue };
                    let Ok(message) = serde_json::from_str::<AgentToControllerMessage>(&text) else { continue };
                    match message {
                        AgentToControllerMessage::Readiness(ready) => {
                            if readiness != Some(ready) {
                                readiness = Some(ready);
                                self.record_health(readiness).await;
                            }
                        }
                        AgentToControllerMessage::Heartbeat(heartbeat) => {
                            self.record_health(readiness).await;
                            self.renew_lease(heartbeat.operation_id.as_deref()).await;
                        }
                        AgentToControllerMessage::Transition(transition) => {
                            self.settle(transition).await;
                        }
                        AgentToControllerMessage::Hello(_) => return,
                    }
                }
            }
        }
    }

    async fn record_health(&self, readiness: Option<bool>) {
        if let Err(error) = self
            .state
            .store
            .record_agent_heartbeat(
                &self.identity.tenant_id,
                &self.identity.target_id,
                readiness,
            )
            .await
        {
            tracing::warn!(%error, "recording agent heartbeat failed");
        }
    }

    /// Only the agent can say that the operation still runs, so its heartbeat
    /// renews the lease and the connection being open does not.
    async fn renew_lease(&self, running: Option<&str>) {
        let Some(in_flight) = &self.in_flight else {
            return;
        };
        let reported = running.and_then(|id| Uuid::parse_str(id).ok());
        if reported != Some(in_flight.operation_id) || Instant::now() >= in_flight.renew_until {
            return;
        }
        if let Err(error) = self
            .state
            .store
            .heartbeat_operation(
                &self.identity.tenant_id,
                in_flight.operation_id,
                &self.worker,
                self.state.agent_timing.lease_seconds,
            )
            .await
        {
            tracing::warn!(%error, operation_id = %in_flight.operation_id, "operation lease renewal failed");
        }
    }

    /// Claim the operation this agent should work on and record it as sent.
    async fn next_operation(&mut self) -> Option<Message> {
        let claimed = self
            .state
            .store
            .claim_operation_for_target(
                &self.identity.tenant_id,
                &self.identity.target_id,
                &self.worker,
                self.state.agent_timing.lease_seconds,
            )
            .await;
        let claimed = match claimed {
            Ok(claimed) => claimed?,
            Err(error) => {
                tracing::warn!(%error, target_id = %self.identity.target_id, "claiming operation failed");
                return None;
            }
        };
        let operation_id = claimed.operation.id;
        let kind = claimed.operation.kind;
        let redelivered = claimed.dispatched_payload.is_some();
        match self.dispatch(claimed).await {
            Ok(message) => {
                self.in_flight = Some(InFlight {
                    operation_id,
                    kind,
                    renew_until: Instant::now() + (self.state.agent_timing.report_limit)(kind),
                    redelivered,
                    result: None,
                });
                Some(message)
            }
            Err(DispatchError::Request(error)) if !redelivered => {
                let refused = OpsErrorBody {
                    code: "invalid_agent_operation".into(),
                    message: error.to_string(),
                    details: None,
                };
                if let Err(error) = self
                    .transition(operation_id, OperationState::Failed, None, Some(refused))
                    .await
                {
                    tracing::warn!(%error, %operation_id, "recording a refused operation failed");
                }
                None
            }
            // The lease runs out and settles the operation by what was recorded:
            // queued again when nothing was sent, of unknown result otherwise.
            Err(error) => {
                tracing::warn!(%error, %operation_id, "sending operation failed");
                None
            }
        }
    }

    async fn dispatch(&self, claimed: ClaimedOperation) -> Result<Message, DispatchError> {
        let ClaimedOperation {
            operation,
            dispatched_payload,
        } = claimed;
        let redelivered = dispatched_payload.is_some();
        let payload = match dispatched_payload {
            Some(payload) => serde_json::from_value(payload).map_err(anyhow::Error::from)?,
            None => operation_payload(&operation, self.payload_context(&operation).await?)?,
        };
        let stored_payload = serde_json::to_value(&payload).map_err(anyhow::Error::from)?;
        let signed = self.signer.sign(
            operation.id.to_string(),
            operation.target_id,
            payload,
            now_unix_seconds(),
        )?;
        let message = ControllerToAgentMessage::Operation(Box::new(signed));
        let message = serde_json::to_string(&message).map_err(anyhow::Error::from)?;
        if !redelivered {
            self.transition(operation.id, OperationState::Preparing, None, None)
                .await?;
            self.state
                .store
                .dispatch_operation(
                    &self.identity.tenant_id,
                    operation.id,
                    &self.worker,
                    &stored_payload,
                )
                .await?;
        }
        Ok(Message::Text(message.into()))
    }

    async fn payload_context(&self, operation: &Operation) -> Result<PayloadContext, StoreError> {
        let store = &self.state.store;
        let (tenant_id, target_id) = (&operation.tenant_id, &operation.target_id);
        let mut context = PayloadContext::default();
        match operation.kind {
            OperationKind::Deploy | OperationKind::Upgrade => {
                context.target = store.get_deployment_target(tenant_id, target_id).await?;
                context.bundles = store.list_release_bundles(tenant_id, target_id).await?;
            }
            OperationKind::Preflight => {
                context.target = store.get_deployment_target(tenant_id, target_id).await?;
            }
            OperationKind::CollectLogs => {
                context.log_cursor = store.log_cursor(tenant_id, target_id).await?;
            }
            _ => {}
        }
        Ok(context)
    }

    async fn transition(
        &self,
        operation_id: Uuid,
        next: OperationState,
        result: Option<serde_json::Value>,
        error: Option<OpsErrorBody>,
    ) -> Result<Operation, StoreError> {
        self.state
            .store
            .transition_operation(
                &self.identity.tenant_id,
                operation_id,
                &self.worker,
                next,
                result,
                error,
            )
            .await
    }

    async fn settle(&mut self, transition: AgentTransition) {
        let Some(in_flight) = self.in_flight.as_mut() else {
            return;
        };
        if Uuid::parse_str(&transition.operation_id).ok() != Some(in_flight.operation_id)
            || !transition.state.is_terminal()
            || in_flight.result.is_some()
        {
            return;
        }
        if in_flight.redelivered
            && transition
                .error_code
                .as_deref()
                .is_some_and(|code| AGENT_UNREAD_CODES.contains(&code))
        {
            // It did not look up what it saved. The lease paces the next try.
            tracing::warn!(
                operation_id = %in_flight.operation_id,
                code = transition.error_code.as_deref().unwrap_or_default(),
                "the agent could not say how an earlier operation ended"
            );
            self.in_flight = None;
            return;
        }
        in_flight.result = Some(PendingTerminal {
            kind: in_flight.kind,
            state: transition.state,
            result: transition.result,
            error: transition.error_code.map(|code| OpsErrorBody {
                code,
                message: transition.error_message.unwrap_or_default(),
                details: None,
            }),
            verified: false,
            since: Instant::now(),
            last_error: None,
        });
        self.record_result().await;
    }

    /// The agent sends its result once; ask the store to record it until it
    /// does, rather than hold the target for ever.
    async fn record_result(&mut self) {
        let Some(mut in_flight) = self.in_flight.take() else {
            return;
        };
        if let Some(pending) = in_flight.result.as_mut() {
            let operation_id = in_flight.operation_id;
            let recorded = record_terminal(pending, Instant::now(), |next, result, error| {
                self.transition(operation_id, next, result, error)
            })
            .await;
            if recorded != TerminalWrite::Pending {
                return;
            }
        }
        self.in_flight = Some(in_flight);
    }

    /// The connection is gone. An operation it sent out without getting a
    /// result may have run, so it waits for this agent to come back and say so.
    async fn end(mut self) {
        self.record_result().await;
        let Some(in_flight) = self.in_flight else {
            return;
        };
        let lost = OpsErrorBody {
            code: "agent_connection_lost".into(),
            message: "the agent disconnected before the result of this operation was recorded"
                .into(),
            details: None,
        };
        if let Err(error) = self
            .state
            .store
            .mark_result_unknown(
                &self.identity.tenant_id,
                in_flight.operation_id,
                &self.worker,
                lost,
            )
            .await
        {
            tracing::warn!(%error, operation_id = %in_flight.operation_id, "recording an unknown result failed");
        }
    }
}

/// What the controller adds to a request before it signs it, read from the store.
#[derive(Default)]
struct PayloadContext {
    /// The registered target and its revision.
    target: Option<(DeploymentTarget, i64)>,
    /// The target's bundle history, newest first.
    bundles: Vec<ReleaseBundle>,
    log_cursor: Option<LogCursor>,
}

impl PayloadContext {
    /// The registered target, if it is still the one the request was made for.
    fn target_at(&mut self, requested_revision: i64) -> anyhow::Result<DeploymentTarget> {
        let (target, revision) = self
            .target
            .take()
            .ok_or_else(|| anyhow::anyhow!("deployment target is missing"))?;
        anyhow::ensure!(
            requested_revision == revision,
            "deployment target revision changed: requested {requested_revision}, current {revision}",
        );
        Ok(target)
    }
}

/// The release a client asks for. Unlike [`AgentRelease`] it has no retained
/// bundles: the controller chooses those, and `deny_unknown_fields` refuses a
/// client that tries to supply them.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RequestedRelease {
    server_image: String,
    runner_image: String,
    workspace_runtime_image: String,
    #[serde(default)]
    agent_bundle_image: Option<String>,
    config_revision: String,
}

/// The bundles a release keeps pinnable: the most recently active ones other
/// than its own, by digest, up to the limit. A release without a bundle
/// retains none; the pool cannot run without a current bundle.
fn retained_agent_bundles(current: Option<&str>, history: &[ReleaseBundle]) -> Vec<String> {
    let Some(current) = current.and_then(cognia_deployment::image_digest) else {
        return Vec::new();
    };
    let mut seen = std::collections::BTreeSet::from([current]);
    history
        .iter()
        .filter(|bundle| {
            cognia_deployment::image_digest(&bundle.image).is_some_and(|digest| seen.insert(digest))
        })
        .take(RETAINED_AGENT_BUNDLE_LIMIT)
        .map(|bundle| bundle.image.clone())
        .collect()
}

fn operation_payload(
    operation: &Operation,
    mut context: PayloadContext,
) -> anyhow::Result<AgentOperation> {
    Ok(match operation.kind {
        OperationKind::Preflight => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct PreflightRequest {
                target_revision: i64,
            }
            let PreflightRequest { target_revision } =
                serde_json::from_value(operation.request.clone())?;
            AgentOperation::Preflight(PreflightParameters {
                target_revision,
                target: context.target_at(target_revision)?,
            })
        }
        OperationKind::Deploy | OperationKind::Upgrade => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct ReleaseRequest {
                target_revision: i64,
                release: RequestedRelease,
            }
            let request: ReleaseRequest = serde_json::from_value(operation.request.clone())?;
            let target = context.target_at(request.target_revision)?;
            let requested = request.release;
            let retained_agent_bundle_images =
                retained_agent_bundles(requested.agent_bundle_image.as_deref(), &context.bundles);
            let parameters = ReleaseParameters {
                target_revision: request.target_revision,
                target,
                release: AgentRelease {
                    server_image: requested.server_image,
                    runner_image: requested.runner_image,
                    workspace_runtime_image: requested.workspace_runtime_image,
                    agent_bundle_image: requested.agent_bundle_image,
                    retained_agent_bundle_images,
                    config_revision: requested.config_revision,
                },
            };
            if operation.kind == OperationKind::Deploy {
                AgentOperation::Deploy(parameters)
            } else {
                AgentOperation::Upgrade(parameters)
            }
        }
        OperationKind::Rollback => AgentOperation::Rollback(serde_json::from_value::<
            RollbackParameters,
        >(operation.request.clone())?),
        OperationKind::Backup => {
            let parameters = if operation
                .request
                .as_object()
                .is_some_and(|map| map.is_empty())
            {
                BackupParameters {
                    backup_id: operation.id.to_string(),
                }
            } else {
                serde_json::from_value(operation.request.clone())?
            };
            AgentOperation::Backup(parameters)
        }
        OperationKind::Restore => {
            let request: RestoreApiRequest = serde_json::from_value(operation.request.clone())?;
            AgentOperation::Restore(RestoreParameters {
                recovery_point_id: request.recovery_point_id,
                destination_volume_id: format!("restore-{}", operation.id),
            })
        }
        OperationKind::RotateKey => AgentOperation::RotateKey(serde_json::from_value::<
            RotateKeyParameters,
        >(operation.request.clone())?),
        OperationKind::CollectStatus => {
            let parameters = if operation
                .request
                .as_object()
                .is_some_and(|map| map.is_empty())
            {
                CollectStatusParameters {
                    include_runtime_usage: false,
                }
            } else {
                serde_json::from_value(operation.request.clone())?
            };
            AgentOperation::CollectStatus(parameters)
        }
        OperationKind::CollectLogs => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct CollectLogsRequest {
                limit: Option<u16>,
            }
            let CollectLogsRequest { limit } = serde_json::from_value(operation.request.clone())?;
            AgentOperation::CollectLogs(CollectLogsParameters {
                after: context.log_cursor,
                limit: limit.unwrap_or(DEFAULT_LOG_LINES),
            })
        }
    })
}

fn now_unix_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use cognia_deployment::agent_protocol::AgentRelease;
    use ed25519_dalek::VerifyingKey;
    use serde_json::json;

    #[test]
    fn proxy_authentication_is_exact_and_constant_time() {
        assert!(constant_time_eq(b"proxy-token", b"proxy-token"));
        assert!(!constant_time_eq(b"proxy-token", b"proxy-other"));
        assert!(!constant_time_eq(b"short", b"longer"));
    }

    #[test]
    fn signer_produces_an_agent_verifiable_envelope() {
        let signer = OperationSigner::from_base64("key-1".into(), &BASE64.encode([3_u8; 32]))
            .expect("signer");
        let signed = signer
            .sign(
                "operation-1".into(),
                "staging".into(),
                AgentOperation::Backup(BackupParameters {
                    backup_id: "backup-1".into(),
                }),
                1_700_000_000,
            )
            .expect("signed");
        let key = VerifyingKey::from_bytes(
            &SigningKey::from_bytes(&[3_u8; 32])
                .verifying_key()
                .to_bytes(),
        )
        .expect("key");
        signed
            .verify("staging", 1_700_000_001, &key)
            .expect("verify");
    }

    #[test]
    fn rejects_untyped_upgrade_payloads() {
        let operation = Operation {
            id: Uuid::new_v4(),
            tenant_id: "tenant".into(),
            target_id: "staging".into(),
            kind: OperationKind::Upgrade,
            state: OperationState::Queued,
            request: json!({ "argv": ["sh", "-c", "unsafe"] }),
            result: None,
            error: None,
            created_by: "user".into(),
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        };
        assert!(operation_payload(&operation, PayloadContext::default()).is_err());

        let _ = AgentRelease {
            server_image: String::new(),
            runner_image: String::new(),
            workspace_runtime_image: String::new(),
            agent_bundle_image: None,
            retained_agent_bundle_images: Vec::new(),
            config_revision: String::new(),
        };
    }

    #[test]
    fn release_payload_rejects_a_stale_target_revision() {
        let operation = Operation {
            id: Uuid::new_v4(),
            tenant_id: "tenant".into(),
            target_id: "staging".into(),
            kind: OperationKind::Upgrade,
            state: OperationState::Queued,
            request: json!({
                "targetRevision": 3,
                "release": {
                    "serverImage": "ghcr.io/cognia/server@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    "runnerImage": "ghcr.io/cognia/runner@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                    "workspaceRuntimeImage": "ghcr.io/cognia/runtime@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
                    "configRevision": "release-3"
                }
            }),
            result: None,
            error: None,
            created_by: "user".into(),
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        };
        let target: cognia_deployment::DeploymentTarget =
            serde_json::from_value(target_json()).expect("target");

        let error = operation_payload(&operation, context(target.clone(), 4, Vec::new()))
            .unwrap_err();
        assert!(error.to_string().contains("revision changed"));
        let AgentOperation::Upgrade(parameters) =
            operation_payload(&operation, context(target, 3, Vec::new())).unwrap()
        else {
            panic!("upgrade payload")
        };
        assert_eq!(parameters.release.agent_bundle_image, None);
        assert!(parameters.release.retained_agent_bundle_images.is_empty());
        let wire = serde_json::to_string(&parameters.release).unwrap();
        assert!(
            !wire.contains("agentBundle"),
            "a bundle-less release signs as before: {wire}"
        );
    }

    fn context(
        target: cognia_deployment::DeploymentTarget,
        revision: i64,
        bundles: Vec<ReleaseBundle>,
    ) -> PayloadContext {
        PayloadContext {
            target: Some((target, revision)),
            bundles,
            log_cursor: None,
        }
    }

    fn bundle(byte: char, tag: &str) -> String {
        format!(
            "ghcr.io/cognia/cognia-agent-bundle{tag}@sha256:{}",
            byte.to_string().repeat(64)
        )
    }

    fn history(images: &[String]) -> Vec<ReleaseBundle> {
        images
            .iter()
            .map(|image| ReleaseBundle {
                image: image.clone(),
                first_active_at: chrono::Utc::now(),
                last_active_at: chrono::Utc::now(),
            })
            .collect()
    }

    #[test]
    fn retained_bundles_are_the_most_recent_others_by_digest() {
        let recent = history(&[
            bundle('3', ":v3"),
            "ghcr.io/cognia/cognia-agent-bundle:v2".into(),
            bundle('2', ":v2"),
            bundle('2', ""),
            bundle('1', ":v1"),
        ]);
        assert_eq!(
            retained_agent_bundles(Some(&bundle('4', ":v4")), &recent),
            vec![bundle('3', ":v3"), bundle('2', ":v2")],
            "unpinned and same-digest rows are skipped, the limit applies"
        );
        assert_eq!(
            retained_agent_bundles(Some(&bundle('3', "")), &recent),
            vec![bundle('2', ":v2"), bundle('1', ":v1")],
            "re-releasing a bundle does not retain it beside itself"
        );
        assert!(retained_agent_bundles(None, &recent).is_empty());
        assert!(retained_agent_bundles(Some("bundle:latest"), &recent).is_empty());
        assert!(retained_agent_bundles(Some(&bundle('4', "")), &[]).is_empty());
    }

    #[test]
    fn release_payload_signs_controller_chosen_retained_bundles_only() {
        let target: cognia_deployment::DeploymentTarget =
            serde_json::from_value(target_json()).expect("target");
        let mut operation = Operation {
            id: Uuid::new_v4(),
            tenant_id: "tenant".into(),
            target_id: "staging".into(),
            kind: OperationKind::Upgrade,
            state: OperationState::Queued,
            request: json!({
                "targetRevision": 3,
                "release": {
                    "serverImage": format!("server@sha256:{}", "a".repeat(64)),
                    "runnerImage": format!("runner@sha256:{}", "b".repeat(64)),
                    "workspaceRuntimeImage": format!("runtime@sha256:{}", "c".repeat(64)),
                    "agentBundleImage": bundle('4', ":v4"),
                    "configRevision": "release-3"
                }
            }),
            result: None,
            error: None,
            created_by: "user".into(),
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        };
        let recent = history(&[bundle('3', ":v3"), bundle('2', ":v2"), bundle('1', ":v1")]);
        let AgentOperation::Upgrade(parameters) =
            operation_payload(&operation, context(target.clone(), 3, recent.clone()))
                .unwrap()
        else {
            panic!("upgrade payload")
        };
        assert_eq!(
            parameters.release.agent_bundle_image.as_deref(),
            Some(bundle('4', ":v4").as_str())
        );
        assert_eq!(
            parameters.release.retained_agent_bundle_images,
            vec![bundle('3', ":v3"), bundle('2', ":v2")]
        );
        assert_eq!(parameters.release.agent_bundle_problem(), None);

        operation.request["release"]["retainedAgentBundleImages"] = json!([bundle('9', "")]);
        let error = operation_payload(&operation, context(target, 3, recent)).unwrap_err();
        assert!(
            error.to_string().contains("retainedAgentBundleImages"),
            "{error}"
        );
    }

    fn target_json() -> serde_json::Value {
        json!({
            "apiVersion": "deploy.cognia.dev/v1alpha1",
            "kind": "DeploymentTarget",
            "metadata": { "id": "staging", "label": "Staging" },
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
                "snapshots": { "provider": "external-command", "adapterRef": "zfs-cognia" },
                "tls": { "provider": "existing", "secretRef": "cognia-tls" },
                "secrets": { "provider": "file", "rootRef": "cognia/staging" },
                "images": {
                    "server": format!("server@sha256:{}", "a".repeat(64)),
                    "runner": format!("runner@sha256:{}", "b".repeat(64)),
                    "workspaceRuntime": format!("runtime@sha256:{}", "c".repeat(64))
                }
            }
        })
    }

    #[test]
    fn restore_destination_is_controller_generated_and_never_client_supplied() {
        let operation = Operation {
            id: Uuid::parse_str("12345678-1234-1234-1234-123456789abc").unwrap(),
            tenant_id: "tenant".into(),
            target_id: "staging".into(),
            kind: OperationKind::Restore,
            state: OperationState::Queued,
            request: json!({ "recoveryPointId": "backup-1" }),
            result: None,
            error: None,
            created_by: "user".into(),
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        };
        let AgentOperation::Restore(parameters) = operation_payload(&operation, PayloadContext::default()).unwrap()
        else {
            panic!("restore payload")
        };
        assert_eq!(parameters.recovery_point_id, "backup-1");
        assert_eq!(
            parameters.destination_volume_id,
            "restore-12345678-1234-1234-1234-123456789abc"
        );

        let mut injected = operation;
        injected.request = json!({
            "recoveryPointId": "backup-1",
            "destinationVolumeId": "/host/path"
        });
        assert!(operation_payload(&injected, PayloadContext::default()).is_err());
    }

    #[test]
    fn rollback_uses_only_the_agents_persisted_previous_release() {
        let operation = Operation {
            id: Uuid::new_v4(),
            tenant_id: "tenant".into(),
            target_id: "staging".into(),
            kind: OperationKind::Rollback,
            state: OperationState::Queued,
            request: json!({}),
            result: None,
            error: None,
            created_by: "user".into(),
            created_at: chrono::Utc::now(),
            updated_at: chrono::Utc::now(),
        };
        assert!(matches!(
            operation_payload(&operation, PayloadContext::default()).unwrap(),
            AgentOperation::Rollback(_)
        ));

        let mut injected = operation;
        injected.request = json!({ "releaseDigest": "client-controlled" });
        assert!(operation_payload(&injected, PayloadContext::default()).is_err());
    }

    /// A store that answers each write from a script and logs what it was
    /// asked to record.
    struct ScriptedStore {
        answers: parking_lot::Mutex<std::collections::VecDeque<Result<(), StoreError>>>,
        writes: parking_lot::Mutex<Vec<(OperationState, Option<String>)>>,
        last_result: parking_lot::Mutex<Option<serde_json::Value>>,
    }

    impl ScriptedStore {
        fn new(answers: Vec<Result<(), StoreError>>) -> Self {
            Self {
                answers: parking_lot::Mutex::new(answers.into()),
                writes: parking_lot::Mutex::new(Vec::new()),
                last_result: parking_lot::Mutex::new(None),
            }
        }

        fn write(
            &self,
        ) -> impl Fn(
            OperationState,
            Option<serde_json::Value>,
            Option<OpsErrorBody>,
        ) -> std::future::Ready<Result<Operation, StoreError>>
               + '_ {
            move |next, result, error| {
                *self.last_result.lock() = result;
                self.writes
                    .lock()
                    .push((next, error.map(|error| error.code)));
                let answer = self.answers.lock().pop_front().unwrap_or(Ok(()));
                std::future::ready(answer.map(|()| Operation {
                    id: Uuid::nil(),
                    tenant_id: "tenant".into(),
                    target_id: "staging".into(),
                    kind: OperationKind::Deploy,
                    state: next,
                    request: json!({}),
                    result: None,
                    error: None,
                    created_by: "user".into(),
                    created_at: chrono::Utc::now(),
                    updated_at: chrono::Utc::now(),
                }))
            }
        }
    }

    fn succeeded(since: Instant) -> PendingTerminal {
        PendingTerminal {
            kind: OperationKind::Deploy,
            state: OperationState::Succeeded,
            result: Some(json!({ "ok": true })),
            error: None,
            verified: false,
            since,
            last_error: None,
        }
    }

    fn down() -> Result<(), StoreError> {
        Err(StoreError::Database("connection refused".into()))
    }

    /// F29: a result the store could not take the first time is recorded on a
    /// later tick, verifying only once.
    #[tokio::test]
    async fn a_result_the_store_missed_is_recorded_on_a_later_tick() {
        let start = Instant::now();
        let store = ScriptedStore::new(vec![Ok(()), down(), down(), Ok(())]);
        let mut pending = succeeded(start);
        assert_eq!(
            record_terminal(&mut pending, start, store.write()).await,
            TerminalWrite::Pending
        );
        assert!(pending.verified);
        assert_eq!(
            record_terminal(&mut pending, start + Duration::from_secs(1), store.write()).await,
            TerminalWrite::Pending
        );
        assert_eq!(
            record_terminal(&mut pending, start + Duration::from_secs(2), store.write()).await,
            TerminalWrite::Recorded
        );
        let states: Vec<OperationState> = store.writes.lock().iter().map(|(s, _)| *s).collect();
        assert_eq!(
            states,
            vec![
                OperationState::Verifying,
                OperationState::Succeeded,
                OperationState::Succeeded,
                OperationState::Succeeded,
            ]
        );
    }

    /// F29: a result the store never takes ends as a failed operation with
    /// the reason, so the target's queue moves on.
    #[tokio::test]
    async fn a_result_the_store_never_takes_fails_the_operation_after_the_window() {
        let start = Instant::now();
        let malformed = || Err(StoreError::Database("invalid backup result".into()));
        let store = ScriptedStore::new(vec![Ok(()), malformed(), malformed(), Ok(())]);
        let mut pending = succeeded(start);
        assert_eq!(
            record_terminal(&mut pending, start, store.write()).await,
            TerminalWrite::Pending
        );
        let late = start + TERMINAL_RECORD_WINDOW;
        assert_eq!(
            record_terminal(&mut pending, late, store.write()).await,
            TerminalWrite::Recorded
        );
        let writes = store.writes.lock().clone();
        assert_eq!(
            writes.last(),
            Some(&(
                OperationState::Failed,
                Some("agent_result_unrecorded".to_owned())
            ))
        );
        assert!(
            is_running_release_unknown(store.last_result.lock().as_ref()),
            "the release on record may no longer be the one that runs"
        );

        let store = ScriptedStore::new(vec![Ok(()), malformed(), Ok(())]);
        let mut backup = PendingTerminal {
            kind: OperationKind::Backup,
            ..succeeded(start)
        };
        assert_eq!(
            record_terminal(&mut backup, late, store.write()).await,
            TerminalWrite::Recorded
        );
        assert_eq!(*store.last_result.lock(), None);
    }

    /// An operation already finished (a write whose answer was lost, or one an
    /// operator closed) is let go, not retried.
    #[tokio::test]
    async fn a_finished_or_lost_operation_is_let_go() {
        let start = Instant::now();
        // Verifying was recorded before; the final write then lands.
        let store = ScriptedStore::new(vec![Err(StoreError::InvalidTransition), Ok(())]);
        let mut pending = succeeded(start);
        assert_eq!(
            record_terminal(&mut pending, start, store.write()).await,
            TerminalWrite::Recorded
        );
        let store = ScriptedStore::new(vec![Ok(()), Err(StoreError::InvalidTransition)]);
        assert_eq!(
            record_terminal(&mut succeeded(start), start, store.write()).await,
            TerminalWrite::Gone
        );
        let store = ScriptedStore::new(vec![Err(StoreError::NotFound)]);
        assert_eq!(
            record_terminal(&mut succeeded(start), start, store.write()).await,
            TerminalWrite::Gone
        );
    }
}
