//! Remote command execution pipeline for the companion server.
//!
//! Enforces command manifest validation, transport and listener-plane checks,
//! device authorization, idempotency deduplication, approval gating, and
//! receipt/audit recording across HTTP, WebSocket, WebRTC, and internal
//! callers.

use std::{sync::Arc, time::Duration};

use axum::http::StatusCode;
use cognia_problem::Problem;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tracing::Instrument as _;
use uuid::Uuid;

use super::{
    command_manifest::{
        CommandApproval, CommandDescriptor, CommandIdempotency, CommandOperation,
        CommandReceiptPolicy, CommandTarget, CommandTransport,
    },
    middleware::DeviceContext,
    operations::interrupted_problem,
    security_store::{security_store, IdempotencyDecision, SecurityStore, SecurityStoreError},
    SharedState,
};

// The context registry lives in `remote_context`, so the event bus can register
// pending requests without depending on this pipeline.
pub use super::remote_context::{global, RemoteExecutionContext, RemoteExecutionRegistry};

/// Protocol transport over which a remote execution request arrived.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ExecutionTransport {
    Http,
    WebSocket,
    WebRtc,
    Internal,
}

impl ExecutionTransport {
    pub(super) fn manifest_transport(self) -> CommandTransport {
        match self {
            Self::Http => CommandTransport::Http,
            Self::WebSocket => CommandTransport::Websocket,
            Self::WebRtc => CommandTransport::Webrtc,
            Self::Internal => CommandTransport::Internal,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Http => "http",
            Self::WebSocket => "websocket",
            Self::WebRtc => "webrtc",
            Self::Internal => "internal",
        }
    }
}

/// Which listener a request arrived on, as opposed to which protocol carried
/// it (`ExecutionTransport`).
///
/// The plaintext companion listener is hard-bound to `127.0.0.1` and never to
/// `0.0.0.0` — that bind is the entire justification for it having no TLS — so
/// a request that arrives on it demonstrably came from a process on this
/// machine. Nothing else about a request proves that: a device token, an
/// Origin header and a loopback `Host` header are all forgeable or reusable
/// from off-box.
///
/// One command needs to know. `codeserver_status` withholds the workbench's
/// loopback port from every caller, because a port on the host's loopback is
/// meaningless to anyone who cannot reach that loopback. A browser running ON
/// the host can, and telling it the port is the difference between embedding
/// the workbench and only being able to link to it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ExecutionPlane {
    /// Anything that is not provably same-machine. The default, so a path that
    /// has not thought about this discloses nothing.
    #[default]
    Network,
    /// The loopback-bound plaintext listener.
    LoopbackPlaintext,
}

/// Authenticated command invocation entering the remote execution pipeline.
#[derive(Clone, Debug)]
pub struct ExecutionRequest {
    pub command: String,
    pub args: Value,
    pub principal: DeviceContext,
    pub transport: ExecutionTransport,
    pub plane: ExecutionPlane,
    pub request_id: String,
    pub policy_id: Option<String>,
    pub idempotency_key: Option<String>,
    pub traceparent: Option<String>,
}

impl ExecutionRequest {
    pub fn new(
        command: impl Into<String>,
        args: Value,
        principal: DeviceContext,
        transport: ExecutionTransport,
        idempotency_key: Option<String>,
    ) -> Self {
        let policy_id = args
            .get("policyId")
            .or_else(|| args.get("policy_id"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        Self {
            command: command.into(),
            args,
            principal,
            transport,
            // Opt-in, never inferred. Every constructor that has not proven
            // the caller is on this machine gets the conservative answer.
            plane: ExecutionPlane::Network,
            request_id: Uuid::new_v4().to_string(),
            policy_id,
            idempotency_key,
            traceparent: None,
        }
    }

    /// Record that this request arrived on the loopback-bound listener.
    ///
    /// A builder rather than a `new` parameter so every other entry point keeps
    /// the default: adding a plane argument to the constructor would have made
    /// four callers pick a value for a question they cannot answer, and the
    /// wrong answer is a disclosure.
    pub fn with_plane(mut self, plane: ExecutionPlane) -> Self {
        self.plane = plane;
        self
    }

    pub fn with_traceparent(mut self, traceparent: Option<String>) -> Self {
        self.traceparent = traceparent
            .as_deref()
            .and_then(cognia_observability::trace_context::validate_traceparent);
        self
    }
}

/// Derive a stable UUID from an authenticated protocol request identifier.
/// Adapters use this for durable idempotency when their wire protocol does not
/// require UUID request ids. Tenant and device attribution prevent two callers
/// that reuse the same JSON-RPC id from sharing a ledger entry.
pub(crate) fn derive_protocol_request_uuid(
    principal: &DeviceContext,
    protocol: &str,
    wire_request_id: &Value,
    purpose: &str,
) -> String {
    let wire_request_id = serde_json::to_vec(wire_request_id).unwrap_or_default();
    let mut hasher = Sha256::new();
    for part in [
        principal.tenant_id.as_bytes(),
        principal.device_id.as_bytes(),
        protocol.as_bytes(),
        purpose.as_bytes(),
        wire_request_id.as_slice(),
    ] {
        hasher.update((part.len() as u64).to_be_bytes());
        hasher.update(part);
    }
    let digest = hasher.finalize();
    let mut bytes = [0_u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    // Stamp RFC 9562 variant and a name-based version so diagnostics identify
    // these as deterministic ids rather than random client-generated UUIDs.
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes).to_string()
}

pub(crate) fn protocol_idempotency_key(
    command: &str,
    principal: &DeviceContext,
    protocol: &str,
    wire_request_id: Option<&Value>,
) -> Option<String> {
    super::command_manifest::descriptor(command)
        .filter(|descriptor| descriptor.idempotency == CommandIdempotency::Required)
        .map(|_| {
            wire_request_id.map_or_else(
                || Uuid::new_v4().to_string(),
                |request_id| derive_protocol_request_uuid(principal, protocol, request_id, command),
            )
        })
}

#[derive(Clone, Debug, PartialEq)]
pub enum ExecutionOutcome {
    Completed {
        request_id: String,
        operation_id: Option<String>,
        result: Value,
        replayed: bool,
    },
    Accepted {
        request_id: String,
        operation_id: String,
    },
}

/// The failure document for one request (ADR-0175). `retryable` starts as
/// "a server-side condition" (`status >= 500`), and every producer below that
/// knows better says so on the value it returns.
fn problem(
    request_id: &str,
    status: StatusCode,
    code: impl Into<String>,
    detail: impl Into<String>,
) -> Problem {
    Problem::with_status(status, code, detail).with_request_id(request_id)
}

/// Execution failure enriched with whether it was served by replaying a
/// persisted failed idempotency receipt rather than a fresh failure.
#[derive(Debug, Clone)]
pub struct ExecutionProblem {
    pub problem: Problem,
    pub replayed: bool,
}

impl ExecutionProblem {
    pub fn fresh(problem: Problem) -> Self {
        Self {
            problem,
            replayed: false,
        }
    }

    pub fn replayed(problem: Problem) -> Self {
        Self {
            problem,
            replayed: true,
        }
    }
}

impl From<Problem> for ExecutionProblem {
    fn from(problem: Problem) -> Self {
        Self::fresh(problem)
    }
}

impl std::ops::Deref for ExecutionProblem {
    type Target = Problem;

    fn deref(&self) -> &Self::Target {
        &self.problem
    }
}

/// The single remote command authority with explicit replay metadata on errors.
///
/// A command the ledger deduplicates runs in a task of its own, so the
/// connection that asked for it only waits for the answer. Dropped with that
/// connection (a closed HTTP socket, a lost data channel), it would stop
/// wherever it happened to be and leave its receipt open: the retry that
/// follows a lost connection would then learn neither the result nor that
/// there is none.
pub async fn execute_observed(
    state: &SharedState,
    request: ExecutionRequest,
) -> Result<ExecutionOutcome, ExecutionProblem> {
    let Some(descriptor) = super::command_manifest::descriptor(&request.command)
        .filter(|descriptor| descriptor.idempotency == CommandIdempotency::Required)
    else {
        return observe_execution(state, request).await;
    };
    // The HTTP middleware counts a write only while its connection lives. The
    // other transports take their own slot in `execute_admitted`.
    let admitted_write = (descriptor.operation != CommandOperation::Read
        && matches!(
            request.transport,
            ExecutionTransport::Http | ExecutionTransport::Internal
        ))
    .then(super::server::hold_mutation_guard);
    let request_id = request.request_id.clone();
    let state = state.clone();
    // Boxed, because every layer a future this large moves through copies it on
    // the caller's stack.
    let execution = Box::pin(async move {
        let _admitted_write = admitted_write;
        observe_execution(&state, request).await
    });
    let task = match super::person_partition::caller_generation() {
        Some(generation) => tokio::spawn(super::person_partition::scope_caller_generation(
            generation, execution,
        )),
        None => tokio::spawn(execution),
    };
    task.await.unwrap_or_else(|error| {
        log::error!("remote execution stopped without an answer: {error}");
        Err(interrupted_problem(
            "the command stopped before it reported a result; whether it took effect is unknown",
        )
        .with_request_id(request_id)
        .into())
    })
}

async fn observe_execution(
    state: &SharedState,
    request: ExecutionRequest,
) -> Result<ExecutionOutcome, ExecutionProblem> {
    let started = std::time::Instant::now();
    let command_name = request.command.clone();
    let transport_label = request.transport.label();
    let target = super::command_manifest::descriptor(&request.command)
        .map(|descriptor| format!("{:?}", descriptor.target).to_ascii_lowercase())
        .unwrap_or_else(|| "unknown".to_string());
    let span = tracing::info_span!(
        "companion.rpc.execute",
        rpc.command = %request.command,
        rpc.target = %target,
        rpc.transport = transport_label,
        rpc.outcome = tracing::field::Empty,
        request.id = %request.request_id,
        operation.id = tracing::field::Empty,
    );
    cognia_observability::trace_context::set_parent(&span, request.traceparent.as_deref());
    let result = execute_inner(state, request).instrument(span.clone()).await;
    let outcome_label = match &result {
        Ok(ExecutionOutcome::Completed {
            operation_id,
            replayed,
            ..
        }) => {
            let label = if *replayed { "replayed" } else { "completed" };
            span.record("rpc.outcome", label);
            if let Some(operation_id) = operation_id {
                span.record("operation.id", operation_id.as_str());
            }
            label
        }
        Ok(ExecutionOutcome::Accepted { operation_id, .. }) => {
            span.record("rpc.outcome", "accepted");
            span.record("operation.id", operation_id.as_str());
            "accepted"
        }
        Err(err) => {
            let label = if err.replayed {
                "replayed_error"
            } else {
                "error"
            };
            span.record("rpc.outcome", label);
            if let Some(operation_id) = err.problem.operation_id.as_deref() {
                span.record("operation.id", operation_id);
            }
            label
        }
    };
    super::metrics::record_rpc_method_execution(
        &command_name,
        transport_label,
        outcome_label,
        started.elapsed(),
    );
    result
}

/// The single remote command authority. Wire adapters authenticate their
/// protocol, construct an `ExecutionRequest`, and delegate all governance and
/// dispatch behavior here.
pub async fn execute(
    state: &SharedState,
    request: ExecutionRequest,
) -> Result<ExecutionOutcome, Problem> {
    execute_observed(state, request)
        .await
        .map_err(|err| err.problem)
}

/// The 429 a device gets when it outruns its bucket.
///
/// Two things this answer has to carry, and for a long time it carried neither
/// in a form any client reads.
///
/// **`retryable`.** `problem()` derives it from the status class,
/// which is false for a 429. That default is wrong for exactly this error: we
/// have just computed how long the caller must wait, so "come back then" is the
/// whole message. Left false, the client refuses to retry at all
/// (`transport-companion.ts`: `if (hostSaysRetryable === false) throw lastError`)
/// and records the table as failed for the rest of the run.
///
/// **The wait.** It lived only in `details.retryAfterSeconds`, which no client
/// parses. [`super::rpc_error::RpcError::rate_limited`] on the sibling RPC path had
/// already settled the convention, `retry_after_seconds=N` inside the message,
/// and that is what `retryAfterMsFromErrorMessage` reads. Both paths now answer
/// the same shape, and `details` keeps the machine-readable copy.
///
/// Together these are why a companion's sync bootstrap emptied more than half
/// its mirror on every boot. The burst drains the read bucket, which is
/// expected and self-correcting, but every table refused after that gave up
/// instantly instead of waiting out a refill this host had already quantified.
fn rate_limited_error(request_id: &str, retry_after: std::time::Duration) -> Problem {
    let retry_after_secs = retry_after.as_secs();
    let mut error = problem(
        request_id,
        StatusCode::TOO_MANY_REQUESTS,
        "rate_limited",
        format!(
            "device exceeded the remote execution quota; retry_after_seconds={retry_after_secs}"
        ),
    );
    error.retryable = true;
    error.details = json!({ "retryAfterSeconds": retry_after_secs });
    error
}

/// Which rate-limit bucket a command is charged to. Chunk transfer quotas
/// describe throughput, independently of the command's operation: an upload
/// chunk is still a write for authorization, ordering and idempotency. Opening,
/// committing or deleting a resource remains on the ordinary strict bucket.
pub(super) fn rate_limit_class(descriptor: &CommandDescriptor) -> super::rate_limit::RequestClass {
    if matches!(
        descriptor.name.as_str(),
        "plugin_media_read_chunk"
            | "plugin_media_close_transfer"
            | "task_resource_download_read_chunk"
            | "task_resource_upload_write_chunk"
            | "fs_workspace_file_upload_write_chunk"
            | "code_snapshot_upload_write_chunk"
            | "code_result_read_chunk"
            // A screenshot or PDF a browser attaches is up to 320 chunks;
            // charged to the mutating bucket, one attachment would spend it.
            | "browser_attachment_upload_chunk"
    ) {
        return super::rate_limit::RequestClass::MediaTransfer;
    }
    if descriptor.operation == CommandOperation::Read {
        super::rate_limit::RequestClass::ReadOnly
    } else {
        super::rate_limit::RequestClass::Mutating
    }
}

/// [`rate_limit_class`] for one concrete request.
///
/// `claude_session_control` is one manifest entry for every SDK control
/// method, so its descriptor alone says `side-effect`. A read-only method
/// (the capability probes a chat issues around each turn) is charged to the
/// read bucket instead, which keeps those probes from spending the 10-token
/// mutating bucket the turn's own writes need.
pub(super) fn request_rate_limit_class(
    descriptor: &CommandDescriptor,
    args: &Value,
) -> super::rate_limit::RequestClass {
    // Transient LSP document synchronization and correlated callback replies
    // use the wider bounded bucket. The write descriptor still controls
    // authority and idempotency, and process/configuration RPCs stay strict.
    if descriptor.name == "lsp_host_request"
        && matches!(
            args.get("method").and_then(Value::as_str),
            Some("lsp:didOpen" | "lsp:didChange" | "lsp:didClose" | "lsp:serverResponse")
        )
    {
        return super::rate_limit::RequestClass::ReadOnly;
    }
    if descriptor.name == "claude_session_control"
        && args
            .get("method")
            .and_then(Value::as_str)
            .is_some_and(cognia_sidecar::commands::is_read_only_control_method)
    {
        return super::rate_limit::RequestClass::ReadOnly;
    }
    rate_limit_class(descriptor)
}

/// The answer for a name the contract does not serve: 404 `unknown_command`.
fn missing_command_problem(request_id: &str) -> Problem {
    problem(
        request_id,
        StatusCode::NOT_FOUND,
        "unknown_command",
        "the requested command is not registered",
    )
}

async fn execute_inner(
    state: &SharedState,
    request: ExecutionRequest,
) -> Result<ExecutionOutcome, ExecutionProblem> {
    if request.principal.scope == "person-brain" {
        if request.transport != ExecutionTransport::Internal {
            return Err(problem(
                &request.request_id,
                StatusCode::FORBIDDEN,
                "host_surface_forbidden",
                "host_surface_forbidden",
            )
            .into());
        }
        super::person_chat::person_caller(&request.principal, &request.command)?;
    }
    let descriptor = super::command_manifest::descriptor(&request.command)
        .ok_or_else(|| missing_command_problem(&request.request_id))?;
    let admission = super::host_surface_gate::authorize_execution(
        state,
        &descriptor.capability,
        &descriptor.arm,
        &request.principal,
        &request.args,
    )
    .await?;
    let org_authority = if descriptor.capability == super::org_policy::CAPABILITY {
        Some(super::org_policy::caller(&request.args, &request.principal).await?)
    } else {
        None
    };
    let partition = super::host_surface_gate::person_partition(
        &descriptor.capability,
        &descriptor.arm,
        &request.principal,
    )
    .await?;
    let _person_request = if let Some(person) = partition.as_ref() {
        let fleet = super::person_partition::fleet()
            .ok_or_else(|| super::person_partition::person_problem("host_data_unpartitioned"))?;
        Some(
            fleet
                .acquire(person)
                .await
                .map_err(super::person_partition::person_problem)?,
        )
    } else {
        None
    };
    let receipt_scope = _person_request.as_ref().map(|lease| lease.receipt_scope());
    super::org_policy::scope(
        org_authority,
        super::person_partition::scope_receipts(
            receipt_scope,
            super::person_partition::scope(
                partition,
                execute_with_admission(state, request, descriptor, admission),
            ),
        ),
    )
    .await
}

async fn execute_with_admission(
    state: &SharedState,
    request: ExecutionRequest,
    descriptor: &CommandDescriptor,
    admission: Option<cognia_external_agent::spawn_authority::ExecutionAdmission>,
) -> Result<ExecutionOutcome, ExecutionProblem> {
    cognia_external_agent::spawn_authority::with_execution_admission(
        admission,
        execute_admitted(state, request, descriptor),
    )
    .await
}

async fn execute_admitted(
    state: &SharedState,
    request: ExecutionRequest,
    descriptor: &CommandDescriptor,
) -> Result<ExecutionOutcome, ExecutionProblem> {
    authorize_transport(&request, descriptor)?;
    if let Err(error) = authorize_capability(&request, descriptor) {
        super::audit::record_async(
            "remote_execution_authorize",
            &request.principal.device_id,
            &request.principal.scope,
            "deny",
            json!({
                "command": &request.command,
                "reason": &error.detail,
            }),
        )
        .await;
        return Err(error.into());
    }
    if descriptor.capability == super::org_policy::CAPABILITY {
        super::org_policy::authorize_request(state, &request).await?;
    } else {
        authorize_approval(&request, descriptor)?;
    }
    let (input, plane) = partition_unleased_input(&request, descriptor);
    if let Err(error) = validate_contract_value(
        &request.request_id,
        &request.command,
        input.as_ref().unwrap_or(&request.args),
        cognia_headless_contract::ContractDirection::Input,
        plane,
    ) {
        if request.command == "host_turn_observe" {
            let kind = super::metrics::turns::rejected_kind_for_args(
                input.as_ref().unwrap_or(&request.args),
            );
            super::metrics::turns::record_rejected(kind);
        }
        return Err(error.into());
    }

    if !crate::jwt::is_service_scope(Some(request.principal.scope.as_ref())) {
        // Which bucket this call is charged to is the same question as whether
        // it can change anything, and the manifest already answers it. Reads go
        // to the wide bucket (`RateLimitConfig::read_only_default`), which was
        // sized for exactly one burst: a freshly paired client's `runSyncDown`,
        // 25 handlers back to back, each paging while the Host sets `has_more`.
        //
        // Charging that burst to the strict 10-token bucket — as this call site
        // did while it went through the unclassified `check()` — refused every
        // pull past the tenth. `runSyncDown` records the refusal per table and
        // moves on, so the tail tables ended up silently EMPTY, and the
        // `host_feature_manifest` refresh that follows was refused too, leaving
        // a correctly-paired client stuck on "the Host didn't come online".
        let class = request_rate_limit_class(descriptor, &request.args);
        if let super::rate_limit::RateLimitDecision::Reject { retry_after } = state
            .rate_limiter
            .check_class(&request.principal.device_id, class)
        {
            return Err(rate_limited_error(&request.request_id, retry_after).into());
        }
    }

    // Enforce the shared write-pause/drain barrier at the single
    // transport-agnostic RPC chokepoint so connected WebRTC/relay/A2A/ACP
    // mutating RPCs cannot bypass `pause_writes()` during backup or upgrade.
    // Both `Http` and `Internal` (loopback HTTP) already pass through
    // `reject_mutations_while_draining`, so skipping them avoids double-counting.
    let _write_guard = if descriptor.operation != CommandOperation::Read
        && !matches!(
            request.transport,
            ExecutionTransport::Http | ExecutionTransport::Internal
        )
    {
        Some(
            super::server::try_acquire_mutation_guard().map_err(|mut problem| {
                problem.request_id = request.request_id.clone();
                ExecutionProblem::fresh(problem)
            })?,
        )
    } else {
        None
    };

    if descriptor.idempotency != CommandIdempotency::Required {
        let result = dispatch(state, &request).await?;
        validate_contract_value(
            &request.request_id,
            &request.command,
            &result,
            cognia_headless_contract::ContractDirection::Output,
            contract_plane_for(&request.principal.scope),
        )?;
        return Ok(ExecutionOutcome::Completed {
            request_id: request.request_id,
            operation_id: None,
            result,
            replayed: false,
        });
    }

    let idempotency_key = request.idempotency_key.as_deref().ok_or_else(|| {
        problem(
            &request.request_id,
            StatusCode::BAD_REQUEST,
            "idempotency_key_required",
            "a UUID Idempotency-Key is required for this command",
        )
    })?;
    if Uuid::parse_str(idempotency_key).is_err() {
        return Err(problem(
            &request.request_id,
            StatusCode::BAD_REQUEST,
            "idempotency_key_required",
            "a UUID Idempotency-Key is required for this command",
        )
        .into());
    }

    let store = security_store().ok_or_else(|| store_unavailable(&request.request_id))?;
    let payload = serde_json::to_vec(&json!({
        "command": request.command,
        "args": request.args,
    }))
    .unwrap_or_default();
    let request_hash = hex::encode(Sha256::digest(payload));
    let now = unix_time_secs();
    // P6c ticket secrets must remain ephemeral: persist only the retry hash,
    // and remint against current credentials on a retry, never store a secret receipt.
    if descriptor.receipt_policy() == CommandReceiptPolicy::HostSemantic
        || matches!(
            descriptor.arm.as_str(),
            "person_model_ticket_mint" | "person_agent_lease_prepare"
        )
    {
        return execute_host_semantic_request(
            &store,
            &request,
            &request_hash,
            now,
            dispatch(state, &request),
        )
        .await
        .map_err(ExecutionProblem::fresh);
    }
    execute_receipted_request(
        &store,
        &request,
        &request_hash,
        now,
        dispatch(state, &request),
    )
    .await
}

fn receipt_idempotency_key(request: &ExecutionRequest) -> Result<String, Problem> {
    let key = request
        .idempotency_key
        .as_deref()
        .expect("validated UUID key");
    if let Some((org, user)) = super::org_policy::current_authority() {
        return Ok(super::security_store::OrgReceiptScope::new(&org, &user).key(key));
    }
    if let Some(person) = super::person_partition::current() {
        let scope = super::person_partition::receipt_scope()
            .filter(|scope| scope.local_account_id == person.local_account_id)
            .ok_or_else(|| store_unavailable(&request.request_id))?;
        return Ok(scope.key(key));
    }
    Ok(key.to_owned())
}

/// Run one ledger transaction off the async workers. Each commit waits for the
/// disk, and the headless Host serves every connection from one worker thread.
async fn on_ledger<T: Send + 'static>(
    store: &Arc<SecurityStore>,
    work: impl FnOnce(&SecurityStore) -> Result<T, SecurityStoreError> + Send + 'static,
) -> Result<T, SecurityStoreError> {
    let store = store.clone();
    match tokio::task::spawn_blocking(move || work(&store)).await {
        Ok(result) => result,
        Err(error) if error.is_panic() => std::panic::resume_unwind(error.into_panic()),
        // Only a runtime that is shutting down cancels blocking work, and it
        // drops this task as well.
        Err(_) => std::future::pending().await,
    }
}

/// How one started operation ends in the ledger.
#[derive(Clone)]
enum Settlement {
    Receipt { json: String, succeeded: bool },
    /// Nothing was written: the same key may run again.
    Released,
}

/// The ledger row of one started operation.
#[derive(Clone)]
struct LedgerRow {
    store: Arc<SecurityStore>,
    tenant_id: String,
    device_id: String,
    idempotency_key: String,
}

const SETTLEMENT_RETRY_BASE: Duration = Duration::from_millis(250);
const SETTLEMENT_RETRY_CAP: Duration = Duration::from_secs(60);

impl LedgerRow {
    fn record(&self, settlement: &Settlement) -> Result<(), SecurityStoreError> {
        match settlement {
            Settlement::Receipt { json, succeeded } => self.store.complete_idempotent_operation(
                &self.tenant_id,
                &self.device_id,
                &self.idempotency_key,
                json,
                *succeeded,
                unix_time_secs(),
            ),
            Settlement::Released => self.store.release_unexecuted_operation(
                &self.tenant_id,
                &self.device_id,
                &self.idempotency_key,
                unix_time_secs(),
            ),
        }
    }

    /// Ask a ledger that could not write (a full disk, a locked file) again
    /// until it can. Bounded by itself: a ledger that cannot record a receipt
    /// cannot start another operation either.
    async fn record_until_written(self, settlement: Settlement) {
        let mut delay = SETTLEMENT_RETRY_BASE;
        loop {
            tokio::time::sleep(delay).await;
            let (row, attempt) = (self.clone(), settlement.clone());
            match on_ledger(&self.store, move |_| row.record(&attempt)).await {
                Err(SecurityStoreError::Sqlite(_)) => {
                    delay = (delay * 2).min(SETTLEMENT_RETRY_CAP);
                }
                Err(error) => {
                    log::warn!("an operation's outcome could not be recorded: {error}");
                    return;
                }
                Ok(()) => return,
            }
        }
    }
}

/// A started operation and the promise that its ledger row ends in this
/// process. A row left running answers 202 to every retry until the next
/// start, so a task that stops without settling records an unknown outcome.
struct StartedOperation {
    row: LedgerRow,
    settled: bool,
}

impl StartedOperation {
    /// Record the outcome. The caller may answer with it even when the ledger
    /// cannot take it yet: the receipt written later is the same one.
    async fn settle(mut self, settlement: Settlement) -> Result<(), SecurityStoreError> {
        self.settled = true;
        let (row, attempt) = (self.row.clone(), settlement.clone());
        match on_ledger(&self.row.store, move |_| row.record(&attempt)).await {
            Err(SecurityStoreError::Sqlite(error)) => {
                log::warn!("an operation's outcome is not recorded yet: {error}");
                tokio::spawn(self.row.clone().record_until_written(settlement));
                Ok(())
            }
            recorded => recorded,
        }
    }
}

impl Drop for StartedOperation {
    fn drop(&mut self) {
        if self.settled {
            return;
        }
        super::metrics::record_operation(super::metrics::OperationOutcome::Interrupted);
        let problem = interrupted_problem(
            "the operation stopped before it reported a result; whether it took effect is unknown",
        );
        let settlement = Settlement::Receipt {
            json: json!({ "httpStatus": problem.status, "error": problem }).to_string(),
            succeeded: false,
        };
        // Written here rather than in a task: a runtime that is shutting down
        // drops this operation and runs no new task.
        if matches!(
            self.row.record(&settlement),
            Err(SecurityStoreError::Sqlite(_))
        ) {
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(self.row.clone().record_until_written(settlement));
            }
        }
    }
}

async fn execute_receipted_request(
    store: &Arc<SecurityStore>,
    request: &ExecutionRequest,
    request_hash: &str,
    now: i64,
    dispatch: impl std::future::Future<Output = Result<Value, Problem>>,
) -> Result<ExecutionOutcome, ExecutionProblem> {
    let record_op = |outcome: super::metrics::OperationOutcome| {
        if request.command != "host_turn_observe" {
            super::metrics::record_operation(outcome);
        }
    };
    let row = LedgerRow {
        store: store.clone(),
        tenant_id: request.principal.tenant_id.clone(),
        device_id: request.principal.device_id.clone(),
        idempotency_key: receipt_idempotency_key(request)?,
    };
    let begin = {
        let (row, request_hash) = (row.clone(), request_hash.to_owned());
        on_ledger(store, move |ledger| {
            ledger.begin_idempotent_operation(
                &row.tenant_id,
                &row.device_id,
                &local_host_id(),
                &row.idempotency_key,
                &request_hash,
                now,
            )
        })
    };
    let operation_id = match begin
        .await
        .map_err(|error| map_store_error(&request.request_id, error))?
    {
        IdempotencyDecision::InProgress { operation_id } => {
            record_op(super::metrics::OperationOutcome::Accepted);
            return Ok(ExecutionOutcome::Accepted {
                request_id: request.request_id.clone(),
                operation_id,
            });
        }
        IdempotencyDecision::Completed {
            operation_id,
            receipt_json,
        } => {
            record_op(super::metrics::OperationOutcome::Replayed);
            return replay_receipt(&request.request_id, operation_id, &receipt_json)
                .map_err(ExecutionProblem::replayed);
        }
        IdempotencyDecision::Started { operation_id } => operation_id,
    };
    let operation = StartedOperation {
        row,
        settled: false,
    };

    let result = dispatch.await.and_then(|result| {
        validate_contract_value(
            &request.request_id,
            &request.command,
            &result,
            cognia_headless_contract::ContractDirection::Output,
            contract_plane_for(&request.principal.scope),
        )?;
        Ok(result)
    });
    let settlement = match &result {
        Ok(result) => Settlement::Receipt {
            json: json!({ "httpStatus": 200, "result": result }).to_string(),
            succeeded: true,
        },
        // Refused before anything was written (ADR-0250 §4). Completing the
        // operation with this refusal would replay it to the retry it invites,
        // so the operation is given back for that retry instead.
        Err(error) if error.code == crate::data_plane::HOST_UNAVAILABLE => Settlement::Released,
        Err(error) => Settlement::Receipt {
            json: json!({ "httpStatus": error.status, "error": error }).to_string(),
            succeeded: false,
        },
    };
    let released = matches!(settlement, Settlement::Released);
    operation
        .settle(settlement)
        .await
        .map_err(|error| map_store_error(&request.request_id, error))?;
    match result {
        Ok(result) => {
            record_op(super::metrics::OperationOutcome::Completed);
            Ok(ExecutionOutcome::Completed {
                request_id: request.request_id.clone(),
                operation_id: Some(operation_id),
                result,
                replayed: false,
            })
        }
        Err(error) => {
            if !released {
                record_op(super::metrics::OperationOutcome::Failed);
            }
            Err(ExecutionProblem::fresh(
                error.with_operation_id(operation_id),
            ))
        }
    }
}

/// Every transport uses this hash-only path for private, Host-owned retries.
/// A future is intentional: wire-key conflicts refuse before domain work starts.
async fn execute_host_semantic_request(
    store: &Arc<SecurityStore>,
    request: &ExecutionRequest,
    request_hash: &str,
    now: i64,
    dispatch: impl std::future::Future<Output = Result<Value, Problem>>,
) -> Result<ExecutionOutcome, Problem> {
    let person_retry_key = if request.principal.scope == "person-brain" {
        Some(receipt_idempotency_key(request)?)
    } else {
        None
    };
    let (tenant_id, device_id) = (
        request.principal.tenant_id.clone(),
        request.principal.device_id.clone(),
    );
    let retry_key = person_retry_key
        .or_else(|| request.idempotency_key.clone())
        .expect("validated UUID key");
    let request_hash = request_hash.to_owned();
    let first_claim = on_ledger(store, move |ledger| {
        ledger.bind_host_semantic_request(&tenant_id, &device_id, &retry_key, &request_hash, now)
    })
    .await
    .map_err(|error| map_store_error(&request.request_id, error))?;
    // A title may already have been billed when the first response was lost.
    if !first_claim && request.command == "person_model_title_complete" {
        return Err(map_store_error(
            &request.request_id,
            SecurityStoreError::ReceiptUnavailable,
        ));
    }
    // Other Host domains recheck approvals, source access and deletion fences on retry.
    let result = dispatch.await?;
    validate_contract_value(
        &request.request_id,
        &request.command,
        &result,
        cognia_headless_contract::ContractDirection::Output,
        contract_plane_for(&request.principal.scope),
    )?;
    Ok(ExecutionOutcome::Completed {
        request_id: request.request_id.clone(),
        operation_id: None,
        result,
        replayed: false,
    })
}

/// Which contract plane a request scope maps to.
///
/// `prepare_remote_args` (rpc/source_control.rs) rewrites device-scope
/// arguments from workspace-relative coordinates into real paths and leaves
/// service-scope arguments untouched, so the two planes accept different — and
/// both correct — request shapes. Validating everything against the service
/// shape rejected every device `git_*` request with 422 before dispatch.
/// The device plane requires `adminLease` on every interactive command, and a
/// partitioned person-host-state submit is exempt from the lease
/// (`authorize_approval`). Its body is validated as the un-leased shape the
/// service plane publishes, without any lease a client still attached (the
/// brain strips that field anyway). Every other request is unchanged.
fn partition_unleased_input(
    request: &ExecutionRequest,
    descriptor: &CommandDescriptor,
) -> (Option<Value>, cognia_headless_contract::ContractPlane) {
    if descriptor.approval != CommandApproval::Interactive
        || (partition_host_state_capability(&descriptor.arm).is_none()
            && member_desktop_capability(descriptor, super::deployment::deployment_mode())
                .is_none())
    {
        return (None, contract_plane_for(&request.principal.scope));
    }
    let mut input = request.args.clone();
    if let Some(map) = input.as_object_mut() {
        map.remove("adminLease");
        map.remove("admin_lease");
    }
    (
        Some(input),
        cognia_headless_contract::ContractPlane::Service,
    )
}

fn contract_plane_for(scope: &str) -> cognia_headless_contract::ContractPlane {
    if scope == "person-brain" {
        return cognia_headless_contract::ContractPlane::Service;
    }
    if crate::jwt::is_service_scope(Some(scope.as_ref())) {
        cognia_headless_contract::ContractPlane::Service
    } else {
        cognia_headless_contract::ContractPlane::Device
    }
}

// The `Problem` intentionally carries the complete receipt-ready failure
// payload used at the remote execution boundary.
#[allow(clippy::result_large_err)]
fn validate_contract_value(
    request_id: &str,
    command: &str,
    value: &Value,
    direction: cognia_headless_contract::ContractDirection,
    plane: cognia_headless_contract::ContractPlane,
) -> Result<(), Problem> {
    if !super::command_manifest::headless_contract_enforced() {
        return Ok(());
    }
    let contract = super::command_manifest::headless_contract().map_err(|_| {
        let mut error = problem(
            request_id,
            StatusCode::SERVICE_UNAVAILABLE,
            "contract_unavailable",
            "the Headless contract catalog is unavailable",
        );
        error.retryable = false;
        error
    })?;
    let validation = match direction {
        cognia_headless_contract::ContractDirection::Input => {
            contract.validate_input_on(plane, command, value)
        }
        cognia_headless_contract::ContractDirection::Output => {
            contract.validate_output(command, value)
        }
    };
    validation.map_err(|violation| {
        super::metrics::record_contract_violation(direction);
        let (status, code, message, violations) = match violation {
            cognia_headless_contract::ContractViolation::UnknownCommand { .. } => (
                StatusCode::SERVICE_UNAVAILABLE,
                "contract_unavailable",
                "the Headless command has no generated contract",
                Vec::new(),
            ),
            cognia_headless_contract::ContractViolation::Invalid { violations, .. }
                if direction == cognia_headless_contract::ContractDirection::Input =>
            {
                (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "contract_input_violation",
                    "the request body violates the Headless command contract",
                    violations,
                )
            }
            cognia_headless_contract::ContractViolation::Invalid { violations, .. } => (
                StatusCode::INTERNAL_SERVER_ERROR,
                "contract_output_violation",
                "the command result violates the Headless command contract",
                violations,
            ),
        };
        let mut error = problem(request_id, status, code, message);
        error.retryable = false;
        error.details = json!({ "violations": violations });
        error
    })
}

/// Whether a principal of this kind may reach `descriptor` over `transport`.
///
/// The one transport predicate, shared by dispatch (`authorize_transport`) and
/// by discovery (`catalog.rs`), so the catalog can never advertise a command
/// the transport gate would refuse. The service principal owns the internal
/// plane and nothing else. A device owns the device transports the contract
/// lists for an `execution` or `host-admin` command and nothing else.
pub(super) fn transport_admits(
    service_principal: bool,
    transport: ExecutionTransport,
    descriptor: &CommandDescriptor,
) -> bool {
    if transport == ExecutionTransport::Internal {
        return service_principal;
    }
    !service_principal
        && matches!(
            descriptor.target,
            CommandTarget::Execution | CommandTarget::HostAdmin
        )
        && descriptor
            .transports
            .contains(&transport.manifest_transport())
}

/// Whether `principal` holds `capability`: the authorization snapshot when
/// the authenticating adapter loaded one (including an empty one), otherwise
/// the durable security store.
#[allow(clippy::result_large_err)]
pub(super) fn capability_granted(
    principal: &DeviceContext,
    capability: &str,
    request_id: &str,
) -> Result<bool, Problem> {
    match snapshot_capability_decision(principal, capability) {
        Some(granted) => Ok(granted),
        None => security_store()
            .ok_or_else(|| store_unavailable(request_id))?
            .has_capability(&principal.tenant_id, &principal.device_id, capability)
            .map_err(|error| map_store_error(request_id, error)),
    }
}

/// Which commands one principal may dispatch over one transport: the transport
/// predicate, the descriptor's capability, then a restricted device's workspace
/// grants (ADR-0245). This is what `GET /api/catalog` filters by (ADR-0175). It
/// cannot see a request body, so the per-payload capability
/// `payload_required_capability` adds for a handful of commands, and the
/// workspace a restricted device names (`restricted_workspace_access`), are
/// still checked at dispatch time only.
///
/// It holds what the security store said about the principal, so one walk over
/// the contract reads the store once. Load a new one for every request: a
/// changed grant must take effect with the next.
pub(super) struct CommandAdmission {
    service_principal: bool,
    transport: ExecutionTransport,
    mode: super::deployment::DeploymentMode,
    capabilities: Vec<String>,
    /// What a restricted device's grants allow on at least one workspace.
    /// `None` for every other device.
    workspace_grants: Option<Vec<cognia_companion_security::device_grants::WorkspaceCapability>>,
}

impl CommandAdmission {
    #[allow(clippy::result_large_err)]
    pub(super) fn load(
        principal: &DeviceContext,
        transport: ExecutionTransport,
        request_id: &str,
    ) -> Result<Self, Problem> {
        Self::load_in_mode(
            principal,
            transport,
            request_id,
            super::deployment::deployment_mode(),
        )
    }

    #[allow(clippy::result_large_err)]
    fn load_in_mode(
        principal: &DeviceContext,
        transport: ExecutionTransport,
        request_id: &str,
        mode: super::deployment::DeploymentMode,
    ) -> Result<Self, Problem> {
        use cognia_companion_security::device_grants::WorkspaceCapability;
        let mut admission = Self {
            service_principal: crate::jwt::is_service_scope(Some(principal.scope.as_ref())),
            transport,
            mode,
            capabilities: Vec::new(),
            workspace_grants: None,
        };
        // Only a device has grants to read, and no device comes in on the
        // internal plane.
        if admission.service_principal || transport == ExecutionTransport::Internal {
            return Ok(admission);
        }
        let store = security_store();
        admission.capabilities = match (&principal.authorization_capabilities, &store) {
            (Some(capabilities), _) => capabilities.clone(),
            (None, Some(store)) => store
                .granted_capabilities(&principal.tenant_id, &principal.device_id)
                .map_err(|error| map_store_error(request_id, error))?,
            (None, None) => return Err(store_unavailable(request_id)),
        };
        // Without a security store no device is recorded as restricted; the
        // catalog then lists only what the device's capabilities admit.
        if let Some(store) = store {
            if store
                .is_restricted_device(&principal.tenant_id, &principal.device_id)
                .map_err(|error| map_store_error(request_id, error))?
            {
                let grants = store
                    .list_workspace_grants(&principal.tenant_id, Some(&principal.device_id))
                    .map_err(|error| map_store_error(request_id, error))?;
                admission.workspace_grants = Some(
                    grants
                        .iter()
                        .filter_map(|grant| WorkspaceCapability::parse(&grant.capability))
                        .collect(),
                );
            }
        }
        Ok(admission)
    }

    pub(super) fn admits(&self, descriptor: &CommandDescriptor) -> bool {
        // The service catalog stays the whole remote set on every Host (the
        // Brain validates against it); single-user calls to the org commands are
        // refused at dispatch with org_scope_unavailable, and no single-user
        // device grant carries org.policy.manage.
        if !transport_admits(self.service_principal, self.transport, descriptor) {
            return false;
        }
        if self.service_principal {
            return true;
        }
        let capability = org_policy_device_capability(descriptor, self.mode)
            .or_else(|| member_desktop_capability(descriptor, self.mode))
            .unwrap_or(descriptor.capability.as_str());
        self.capabilities.iter().any(|granted| granted == capability)
            || self.restricted_device_admits(descriptor)
    }

    /// The open commands, and each scoped command whose grant the restricted
    /// device holds on at least one workspace.
    fn restricted_device_admits(&self, descriptor: &CommandDescriptor) -> bool {
        use cognia_companion_security::device_grants::{
            WorkspaceCapability, RESTRICTED_DEVICE_OPEN_COMMANDS,
        };
        let Some(grants) = &self.workspace_grants else {
            return false;
        };
        match WorkspaceCapability::for_command(&descriptor.arm) {
            Some(capability) => grants.contains(&capability),
            None => RESTRICTED_DEVICE_OPEN_COMMANDS.contains(&descriptor.arm.as_str()),
        }
    }
}

#[allow(clippy::result_large_err)]
fn authorize_transport(
    request: &ExecutionRequest,
    descriptor: &CommandDescriptor,
) -> Result<(), Problem> {
    if request.principal.scope == "person-brain" {
        super::person_chat::person_caller(&request.principal, &descriptor.arm)?;
        return if request.transport == ExecutionTransport::Internal {
            Ok(())
        } else {
            Err(problem(
                &request.request_id,
                StatusCode::FORBIDDEN,
                "host_surface_forbidden",
                "host_surface_forbidden",
            ))
        };
    }
    let allowed = transport_admits(
        crate::jwt::is_service_scope(Some(request.principal.scope.as_ref())),
        request.transport,
        descriptor,
    );
    if !allowed {
        return Err(problem(
            &request.request_id,
            StatusCode::FORBIDDEN,
            "command_transport_forbidden",
            "the command cannot run through this principal and transport",
        ));
    }
    Ok(())
}

/// What a restricted device's workspace grants (ADR-0245) make of one request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RestrictedWorkspaceAccess {
    /// Not a restricted device, or a command no workspace grant concerns.
    NotApplicable,
    /// A command a restricted device runs with no Host capability
    /// (`RESTRICTED_DEVICE_OPEN_COMMANDS`): its discovery, and the manifest.
    Open,
    /// A scoped command on a workspace the device holds the grant for.
    Granted,
    /// A scoped command the device's grants do not cover.
    Refused(cognia_companion_security::device_grants::WorkspaceCapability),
}

/// The `workspaceId` a request names, trimmed; `None` when absent or blank.
fn requested_workspace_id(request: &ExecutionRequest) -> Option<&str> {
    request
        .args
        .get("workspaceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
}

/// Whether a restricted device's grants cover `request`. A scoped
/// command is covered only when it names a `workspaceId`, names no `root`,
/// and the device holds the matching non-dormant grant on that workspace.
/// The grant is the owner's standing approval for those commands too
/// (`authorize_approval`), so it is re-read here on every request: a revoke
/// takes effect for the next operation (ADR-0245 §6).
#[allow(clippy::result_large_err)]
fn restricted_workspace_access(
    request: &ExecutionRequest,
    descriptor: &CommandDescriptor,
) -> Result<RestrictedWorkspaceAccess, Problem> {
    use cognia_companion_security::device_grants::{
        WorkspaceCapability, RESTRICTED_DEVICE_OPEN_COMMANDS,
    };
    let workspace_capability = WorkspaceCapability::for_command(&descriptor.arm);
    let open = RESTRICTED_DEVICE_OPEN_COMMANDS.contains(&descriptor.arm.as_str());
    if workspace_capability.is_none() && !open {
        return Ok(RestrictedWorkspaceAccess::NotApplicable);
    }
    // Without a security store no device is recorded as restricted, so the
    // caller's missing capability stands and the command is refused.
    let Some(store) = security_store() else {
        return Ok(RestrictedWorkspaceAccess::NotApplicable);
    };
    if !store
        .is_restricted_device(&request.principal.tenant_id, &request.principal.device_id)
        .map_err(|error| map_store_error(&request.request_id, error))?
    {
        return Ok(RestrictedWorkspaceAccess::NotApplicable);
    }
    let Some(capability) = workspace_capability else {
        return Ok(RestrictedWorkspaceAccess::Open);
    };
    let names_root = request.args.get("root").is_some_and(|root| !root.is_null());
    if let (Some(workspace_id), false) = (requested_workspace_id(request), names_root) {
        if store
            .has_workspace_capability(
                &request.principal.tenant_id,
                &request.principal.device_id,
                workspace_id,
                capability,
            )
            .map_err(|error| map_store_error(&request.request_id, error))?
        {
            return Ok(RestrictedWorkspaceAccess::Granted);
        }
    }
    Ok(RestrictedWorkspaceAccess::Refused(capability))
}

#[allow(clippy::result_large_err)]
fn authorize_capability(
    request: &ExecutionRequest,
    descriptor: &CommandDescriptor,
) -> Result<(), Problem> {
    if request.principal.scope == "person-brain" {
        super::person_chat::person_caller(&request.principal, &descriptor.arm)?;
        return Ok(());
    }
    if crate::jwt::is_service_scope(Some(request.principal.scope.as_ref())) {
        return Ok(());
    }
    let partition = partition_host_state_capability(&descriptor.arm);
    // The Host gate already required live org.policy.manage. A tenant admin
    // needs ordinary device data access, never operator secret.manage/host.admin.
    let mode = super::deployment::deployment_mode();
    let org_policy = org_policy_device_capability(descriptor, mode)
        .or_else(|| member_desktop_capability(descriptor, mode));
    let payload =
        super::payload_capability::payload_required_capability(&request.command, &request.args);
    let required = [
        Some(org_policy.unwrap_or_else(|| partition.unwrap_or(descriptor.capability.as_str()))),
        // A control attach in a partition drives only its owner's own data:
        // the Remote Control grant (`workspace.write`) is the owner writing it.
        match (partition, payload) {
            (Some(_), Some("workspace.write")) => Some("client.write"),
            // Controlling one's own desktop is not administering the Host.
            _ if member_desktop_capability(descriptor, mode).is_some() => None,
            (_, payload) => payload,
        },
    ];
    for capability in required.into_iter().flatten() {
        let granted = capability_granted(&request.principal, capability, &request.request_id)?;
        if !granted {
            // ADR-0245 §2–§3: A restricted device holds zero Host-level
            // capabilities. Its per-workspace grants (`workspace_grants`)
            // authorize only workspace file and history commands, each named by
            // `workspaceId` and run under the root the Host resolves for it
            // (`rpc::filesystem` and `rpc::data_sync`); a request naming its own `root` is
            // refused, so a grant on one workspace never reaches another.
            // The open commands (discovery, the manifest) answer with the
            // device's own grants.
            match restricted_workspace_access(request, descriptor)? {
                RestrictedWorkspaceAccess::NotApplicable => {}
                RestrictedWorkspaceAccess::Open | RestrictedWorkspaceAccess::Granted => continue,
                RestrictedWorkspaceAccess::Refused(ws_cap) => {
                    let mut error = problem(
                        &request.request_id,
                        StatusCode::FORBIDDEN,
                        "missing_workspace_grant",
                        "this restricted device requires an explicit workspace grant for this workspace",
                    );
                    error.details = json!({
                        "capability": ws_cap.as_str(),
                        "workspaceId": requested_workspace_id(request),
                    });
                    return Err(error);
                }
            }
            let mut error = problem(
                &request.request_id,
                StatusCode::FORBIDDEN,
                "missing_capability",
                "the device is not authorized for this command",
            );
            error.details = json!({ "capability": capability });
            return Err(error);
        }
    }
    Ok(())
}

fn org_policy_device_capability(
    descriptor: &CommandDescriptor,
    mode: super::deployment::DeploymentMode,
) -> Option<&'static str> {
    (descriptor.capability == super::org_policy::CAPABILITY
        && super::org_policy::COMMANDS.contains(&descriptor.arm.as_str())
        && mode == super::deployment::DeploymentMode::MultiTenant)
        .then_some("client.read")
}

/// A member acts on their own desktop, and does not administer the Host for
/// it (ADR-0276). The Host gate checks their standing, and the allocator that
/// the desktop is theirs and that they agreed to it, or that they may reclaim
/// it for the organization.
fn member_desktop_capability(
    descriptor: &CommandDescriptor,
    mode: super::deployment::DeploymentMode,
) -> Option<&'static str> {
    member_consent_approves(&descriptor.arm, mode).then_some("client.read")
}

/// On an organization's Host a member's own consent approves their desktop, and
/// a member can hold no admin lease. The RPC dispatcher checks leases once more
/// and has to exempt the same commands.
pub fn member_consent_approves(arm: &str, mode: super::deployment::DeploymentMode) -> bool {
    mode == super::deployment::DeploymentMode::MultiTenant
        && super::host_surface_gate::member_desktop_command(arm)
}

/// Only the gate's typed, admitted partition can select this capability.
/// Request arguments (including callerPartition) cannot weaken device grants.
fn partition_host_state_capability(arm: &str) -> Option<&'static str> {
    super::person_partition::current()?;
    super::host_surface_policy::POLICY
        .as_ref()
        .ok()?
        .person_host_state_capability(arm)
}

fn snapshot_capability_decision(principal: &DeviceContext, capability: &str) -> Option<bool> {
    principal
        .authorization_capabilities
        .as_ref()
        .map(|capabilities| capabilities.iter().any(|granted| granted == capability))
}

#[allow(clippy::result_large_err)]
fn authorize_approval(
    request: &ExecutionRequest,
    descriptor: &CommandDescriptor,
) -> Result<(), Problem> {
    if request.principal.scope == "person-brain" {
        super::person_chat::person_caller(&request.principal, &descriptor.arm)?;
        return Ok(());
    }
    // The loopback-only service principal is the policy authority for the
    // internal Brain plane. Device transports must still present interactive
    // leases or signed host policies according to the manifest.
    if crate::jwt::is_service_scope(Some(request.principal.scope.as_ref()))
        && request.transport == ExecutionTransport::Internal
    {
        return Ok(());
    }
    // P5d submits mutate only the partition owner's data. Dormant execution
    // intents are refused per action by that brain; no Host admin lease applies.
    if partition_host_state_capability(&descriptor.arm).is_some() {
        return Ok(());
    }
    // The member's own consent is the approval, and the ledger spends it once.
    if member_desktop_capability(descriptor, super::deployment::deployment_mode()).is_some() {
        return Ok(());
    }
    match descriptor.approval {
        CommandApproval::None => Ok(()),
        // The command that MINTS a lease cannot be asked to present one. Its
        // interactive approval is enforced inside the dispatch arm, by
        // `host_consent` — a human answering on the host. This arm used to
        // accept `args.confirmed == true` instead, which let the caller assert
        // its own confirmation; that is the hole `host_consent` closes, and
        // re-adding an argument check here would reopen it.
        CommandApproval::Interactive if request.command == "host_admin_lease_issue" => Ok(()),
        // ADR-0245: an owner's `files.write` grant on a workspace is the
        // standing approval for a restricted device's file writes there. The
        // device cannot mint a lease (`host_admin_lease_issue` needs
        // `host.admin`), so without this a write grant authorized nothing.
        // Re-read per request, like the capability check, so a revoke stops
        // the next write.
        CommandApproval::Interactive
            if restricted_workspace_access(request, descriptor)?
                == RestrictedWorkspaceAccess::Granted =>
        {
            Ok(())
        }
        CommandApproval::Interactive => super::admin_lease::validate_call(
            &request.principal.device_id,
            &request.command,
            &request.args,
        )
        .map_err(|_| {
            problem(
                &request.request_id,
                StatusCode::PRECONDITION_REQUIRED,
                "interactive_approval_required",
                "a current device-bound approval lease is required",
            )
        }),
        CommandApproval::SignedPolicy => {
            let policy_id = request.policy_id.as_deref().ok_or_else(|| {
                problem(
                    &request.request_id,
                    StatusCode::PRECONDITION_REQUIRED,
                    "signed_policy_required",
                    "an active host policy is required",
                )
            })?;
            let policy = security_store()
                .ok_or_else(|| store_unavailable(&request.request_id))?
                .authorize_host_policy(
                    &request.principal.tenant_id,
                    policy_id,
                    &descriptor.capability,
                    &request.command,
                    unix_time_secs(),
                )
                .map_err(|error| map_store_error(&request.request_id, error))?;
            if json_subset_matches(
                policy.get("constraints").unwrap_or(&Value::Null),
                &request.args,
            ) {
                Ok(())
            } else {
                Err(problem(
                    &request.request_id,
                    StatusCode::FORBIDDEN,
                    "policy_constraints_mismatch",
                    "the request exceeds the active host policy",
                ))
            }
        }
    }
}

#[allow(clippy::result_large_err)]
async fn dispatch(state: &SharedState, request: &ExecutionRequest) -> Result<Value, Problem> {
    state
        .runtime
        .dispatch(
            &request.command,
            request.args.clone(),
            state,
            &request.principal,
            request.plane,
        )
        .await
        .map_err(|(status, axum::Json(error))| {
            // `RpcError` is the arm-internal shape. This is the plane boundary where
            // it becomes the one document, and the arm's own answer on whether a
            // retry can succeed must not be replaced by a guess from the status.
            let mut mapped = problem(&request.request_id, status, error.code, error.message);
            if let Some(details) = error.details {
                mapped.details = details;
            }
            mapped.retryable(error.retryable)
        })
}

#[allow(clippy::result_large_err)]
fn replay_receipt(
    request_id: &str,
    operation_id: String,
    receipt_json: &str,
) -> Result<ExecutionOutcome, Problem> {
    let receipt: Value = serde_json::from_str(receipt_json).unwrap_or_else(|_| json!({}));
    if let Some(result) = receipt.get("result").cloned().or_else(|| {
        receipt
            .get("body")
            .cloned()
            .filter(|body| body.get("error").is_none())
    }) {
        return Ok(ExecutionOutcome::Completed {
            request_id: request_id.to_string(),
            operation_id: Some(operation_id),
            result,
            replayed: true,
        });
    }
    let status = receipt
        .get("httpStatus")
        .and_then(Value::as_u64)
        .and_then(|value| u16::try_from(value).ok())
        .unwrap_or(500);
    let detail = receipt
        .get("error")
        .or_else(|| receipt.get("body").and_then(|body| body.get("error")));
    // Receipts written since ADR-0175 hold the whole problem document. Older
    // rows hold `{code, message, retryable, details}`, which `parse` also reads.
    // Either way the replay answers under the id of the request that asked,
    // exactly like a replayed success does.
    let error = detail
        .and_then(|value| Problem::parse(value, status))
        .unwrap_or_else(|| Problem::new(status, "operation_failed", "the prior operation failed"))
        .with_request_id(request_id)
        .with_operation_id(operation_id);
    Err(error)
}

pub(super) fn json_subset_matches(expected: &Value, actual: &Value) -> bool {
    fn matches(expected: &Value, actual: &Value, depth: usize) -> bool {
        match (expected, actual) {
            (Value::Object(expected), Value::Object(actual)) => {
                (depth == 0 || expected.len() == actual.len())
                    && expected.iter().all(|(key, value)| {
                        actual
                            .get(key)
                            .is_some_and(|actual| matches(value, actual, depth + 1))
                    })
            }
            _ => expected == actual,
        }
    }
    matches(expected, actual, 0)
}

fn map_store_error(request_id: &str, error: SecurityStoreError) -> Problem {
    match error {
        SecurityStoreError::ReceiptUnavailable => {
            let mut error = problem(
                request_id,
                StatusCode::GONE,
                "receipt_unavailable",
                "the result is unavailable; do not automatically repeat the side effect",
            );
            error.retryable = false;
            error
        }
        SecurityStoreError::IdempotencyConflict => problem(
            request_id,
            StatusCode::CONFLICT,
            "idempotency_conflict",
            "the idempotency key was already used with different parameters",
        ),
        SecurityStoreError::InvalidPolicy => problem(
            request_id,
            StatusCode::FORBIDDEN,
            "invalid_policy",
            "the host policy is invalid, inactive, or does not cover this command",
        ),
        _ => store_unavailable(request_id),
    }
}

fn store_unavailable(request_id: &str) -> Problem {
    problem(
        request_id,
        StatusCode::SERVICE_UNAVAILABLE,
        "security_store_unavailable",
        "the security database could not complete the request",
    )
}

fn unix_time_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn local_host_id() -> String {
    std::env::var("COGNIA_HOST_ID")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "local-host".to_string())
}

/// A host whose commands a test scripts, behind a ledger of its own.
#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use crate::security_store::{install_security_store, test_guard};
    use crate::CompanionState;

    pub(crate) type Answer =
        futures_util::future::BoxFuture<'static, crate::runtime::DispatchResult>;

    struct ScriptedRuntime<F>(F);

    #[async_trait::async_trait]
    impl<F> crate::runtime::CompanionRuntime for ScriptedRuntime<F>
    where
        F: Fn(&str, Value, &SharedState) -> Answer + Send + Sync + 'static,
    {
        fn ide_relay_routes(&self) -> axum::Router<SharedState> {
            axum::Router::new()
        }

        fn can_dispatch(&self, _: &SharedState) -> bool {
            true
        }

        async fn dispatch(
            &self,
            command: &str,
            args: Value,
            state: &SharedState,
            _: &DeviceContext,
            _: ExecutionPlane,
        ) -> crate::runtime::DispatchResult {
            (self.0)(command, args, state).await
        }
    }

    pub(crate) struct ScriptedHost {
        pub(crate) state: SharedState,
        pub(crate) store: Arc<SecurityStore>,
        pub(crate) database: std::path::PathBuf,
        former: Option<Arc<SecurityStore>>,
        _directory: tempfile::TempDir,
        _guard: std::sync::MutexGuard<'static, ()>,
    }

    impl ScriptedHost {
        pub(crate) fn new(
            script: impl Fn(&str, Value, &SharedState) -> Answer + Send + Sync + 'static,
        ) -> Self {
            let guard = test_guard();
            let directory = tempfile::tempdir().unwrap();
            let database = directory.path().join("security.sqlite");
            let store = SecurityStore::open(&database).unwrap();
            let former = security_store();
            install_security_store(Some(store.clone()));
            let state = Arc::new(CompanionState {
                secret: parking_lot::RwLock::new(vec![0; 32]),
                deny_list: Arc::new(crate::deny_list::DenyList::new()),
                renderer: None,
                runtime: Arc::new(ScriptedRuntime(script)),
                idempotency: Arc::new(crate::idempotency::IdempotencyCache::new()),
                event_bus: crate::event_bus::EventBus::new(),
                sync_bridge: crate::sync_bridge::SyncBridge::new(),
                desktop_messages_bridge: crate::desktop_messages_bridge::DesktopMessagesBridge::new(
                ),
                desktop_writes_bridge: crate::desktop_writes_bridge::DesktopWritesBridge::new(),
                sync_registry: crate::sync_registry::SyncTableRegistry::with_defaults(),
                rate_limiter: crate::rate_limit::RateLimiter::with_defaults(),
                push_tokens: crate::push::PushTokenRegistry::new(),
            });
            Self {
                state,
                store,
                database,
                former,
                _directory: directory,
                _guard: guard,
            }
        }
    }

    impl Drop for ScriptedHost {
        fn drop(&mut self) {
            install_security_store(self.former.take());
        }
    }

    /// One `agent_interrupt` of a caller that `transport` admits: on the
    /// internal plane the service, who has no request quota a polling test
    /// would spend.
    pub(crate) fn interrupt_request(transport: ExecutionTransport) -> ExecutionRequest {
        let service = transport == ExecutionTransport::Internal;
        ExecutionRequest::new(
            "agent_interrupt",
            json!({ "session_id": "s-1" }),
            DeviceContext {
                device_id: "device-a".into(),
                tenant_id: "tenant-a".into(),
                scope: if service { "service" } else { "device" }.into(),
                granted_scopes: Vec::new(),
                authorization_capabilities: (!service).then(|| vec!["agent.run".into()]),
            },
            transport,
            Some(Uuid::new_v4().to_string()),
        )
    }

    /// Ask again under the same key until the ledger stops answering that the
    /// operation still runs.
    pub(crate) async fn settled(
        state: &SharedState,
        request: &ExecutionRequest,
    ) -> Result<ExecutionOutcome, ExecutionProblem> {
        for _ in 0..300 {
            match execute_observed(state, request.clone()).await {
                Ok(ExecutionOutcome::Accepted { .. }) => {
                    tokio::time::sleep(Duration::from_millis(10)).await
                }
                settled => return settled,
            }
        }
        panic!("the operation never ended in the ledger");
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::{interrupt_request, settled, Answer, ScriptedHost};
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Notify;

    /// A command that says when it runs and then waits to be let go.
    #[derive(Clone, Default)]
    struct Gate {
        started: Arc<Notify>,
        release: Arc<Notify>,
        calls: Arc<AtomicUsize>,
    }

    impl Gate {
        fn answer(&self) -> Answer {
            let gate = self.clone();
            Box::pin(async move {
                gate.calls.fetch_add(1, Ordering::SeqCst);
                gate.started.notify_one();
                gate.release.notified().await;
                Ok(Value::Null)
            })
        }
    }

    #[tokio::test]
    async fn a_command_outlives_the_connection_that_asked_for_it() {
        for transport in [ExecutionTransport::Internal, ExecutionTransport::WebRtc] {
            let gate = Gate::default();
            let script = gate.clone();
            let host = ScriptedHost::new(move |_, _, _| script.answer());
            let request = interrupt_request(transport);
            let caller = tokio::spawn({
                let (state, request) = (host.state.clone(), request.clone());
                async move { execute_observed(&state, request).await }
            });
            gate.started.notified().await;
            caller.abort();
            assert!(caller.await.unwrap_err().is_cancelled());

            let retry = execute_observed(&host.state, request.clone()).await.unwrap();
            assert!(matches!(retry, ExecutionOutcome::Accepted { .. }));
            // A backup that pauses writes now waits for the command as it would
            // with the connection still there.
            let pause = tokio::spawn(super::super::server::pause_writes());
            tokio::time::sleep(Duration::from_millis(60)).await;
            assert!(!pause.is_finished());

            gate.release.notify_one();
            drop(pause.await.unwrap().unwrap());
            let outcome = settled(&host.state, &request).await.unwrap();
            assert!(
                matches!(outcome, ExecutionOutcome::Completed { replayed: true, .. }),
                "{outcome:?}"
            );
            assert_eq!(gate.calls.load(Ordering::SeqCst), 1);
        }
    }

    #[tokio::test]
    async fn a_connection_lost_at_any_moment_leaves_no_operation_running() {
        let calls = Arc::new(AtomicUsize::new(0));
        let counted = calls.clone();
        let host = ScriptedHost::new(move |_, _, _| {
            counted.fetch_add(1, Ordering::SeqCst);
            Box::pin(async {
                tokio::time::sleep(Duration::from_millis(1)).await;
                Ok(Value::Null)
            })
        });
        for moment in 0..24 {
            let request = interrupt_request(ExecutionTransport::Internal);
            let caller = tokio::spawn({
                let (state, request) = (host.state.clone(), request.clone());
                async move { execute_observed(&state, request).await }
            });
            tokio::time::sleep(Duration::from_micros(150 * moment)).await;
            caller.abort();
            let _ = caller.await;
            let before = calls.load(Ordering::SeqCst);
            settled(&host.state, &request).await.unwrap();
            assert!(calls.load(Ordering::SeqCst) <= before + 1);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 24, "one dispatch per key");
    }

    /// The HTTP twin of a lost data channel: hyper drops the handler when the
    /// client closes its socket.
    #[tokio::test]
    async fn a_closed_http_socket_leaves_a_receipt_for_the_retry() {
        use tokio::io::AsyncWriteExt as _;
        let gate = Gate::default();
        let script = gate.clone();
        let host = ScriptedHost::new(move |_, _, _| script.answer());
        let request = interrupt_request(ExecutionTransport::Internal);
        let dropped = Arc::new(Notify::new());
        struct OnDrop(Arc<Notify>);
        impl Drop for OnDrop {
            fn drop(&mut self) {
                self.0.notify_one();
            }
        }
        let route = axum::routing::post({
            let (state, request, dropped) = (host.state.clone(), request.clone(), dropped.clone());
            move || async move {
                let _dropped = OnDrop(dropped);
                execute_observed(&state, request).await.is_ok().to_string()
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(listener, axum::Router::new().route("/", route)).await
        });
        let mut socket = tokio::net::TcpStream::connect(address).await.unwrap();
        socket
            .write_all(b"POST / HTTP/1.1\r\nhost: localhost\r\ncontent-length: 0\r\n\r\n")
            .await
            .unwrap();
        gate.started.notified().await;
        drop(socket);
        tokio::time::timeout(Duration::from_secs(5), dropped.notified())
            .await
            .expect("the server drops the request of a closed socket");

        gate.release.notify_one();
        let outcome = settled(&host.state, &request).await.unwrap();
        assert!(matches!(outcome, ExecutionOutcome::Completed { replayed: true, .. }));
        assert_eq!(gate.calls.load(Ordering::SeqCst), 1);
        server.abort();
    }

    #[tokio::test]
    async fn a_command_that_stops_without_an_answer_is_recorded_as_unknown() {
        let calls = Arc::new(AtomicUsize::new(0));
        let counted = calls.clone();
        let host = ScriptedHost::new(move |_, _, _| {
            counted.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { panic!("scripted panic") })
        });
        let request = interrupt_request(ExecutionTransport::Internal);
        let error = execute_observed(&host.state, request.clone())
            .await
            .unwrap_err();
        assert_eq!(error.code, "operation_interrupted");
        assert!(!error.retryable, "the outcome is unknown");
        let replay = settled(&host.state, &request).await.unwrap_err();
        assert!(replay.replayed);
        assert_eq!(replay.code, "operation_interrupted");
        assert!(!replay.retryable);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_dropped_execution_records_its_unknown_outcome_itself() {
        let host = ScriptedHost::new(|_, _, _| Box::pin(async { Ok(Value::Null) }));
        let request = interrupt_request(ExecutionTransport::Internal);
        let started = Arc::new(Notify::new());
        let dispatch = {
            let started = started.clone();
            async move {
                started.notify_one();
                std::future::pending().await
            }
        };
        tokio::select! {
            _ = execute_receipted_request(&host.store, &request, "hash", unix_time_secs(), dispatch) => {
                panic!("the dispatch never answers")
            }
            () = started.notified() => {}
        }
        let replay = execute_receipted_request(
            &host.store,
            &request,
            "hash",
            unix_time_secs(),
            async { panic!("an unknown outcome is never run again") },
        )
        .await
        .unwrap_err();
        assert!(replay.replayed);
        assert_eq!(replay.code, "operation_interrupted");
    }

    #[tokio::test]
    async fn a_result_the_ledger_cannot_take_yet_is_answered_and_recorded_later() {
        let calls = Arc::new(AtomicUsize::new(0));
        let counted = calls.clone();
        let host = ScriptedHost::new(move |_, _, _| {
            counted.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(Value::Null) })
        });
        let database = rusqlite::Connection::open(&host.database).unwrap();
        database
            .execute_batch(
                "CREATE TRIGGER full BEFORE UPDATE ON idempotency_records
                 BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
            )
            .unwrap();
        let request = interrupt_request(ExecutionTransport::Internal);
        let outcome = execute_observed(&host.state, request.clone()).await.unwrap();
        assert!(matches!(outcome, ExecutionOutcome::Completed { replayed: false, .. }));
        assert!(matches!(
            execute_observed(&host.state, request.clone()).await.unwrap(),
            ExecutionOutcome::Accepted { .. }
        ));
        database.execute_batch("DROP TRIGGER full;").unwrap();
        let outcome = settled(&host.state, &request).await.unwrap();
        assert!(matches!(outcome, ExecutionOutcome::Completed { replayed: true, .. }));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[allow(clippy::result_large_err)]
    fn command_admitted_in_mode(
        principal: &DeviceContext,
        transport: ExecutionTransport,
        descriptor: &CommandDescriptor,
        request_id: &str,
        mode: super::super::deployment::DeploymentMode,
    ) -> Result<bool, Problem> {
        CommandAdmission::load_in_mode(principal, transport, request_id, mode)
            .map(|admission| admission.admits(descriptor))
    }

    #[test]
    fn p6a_org_static_grants_cannot_weaken_operator_credential_commands() {
        let original =
            super::super::command_manifest::descriptor("host_provider_credential_set").unwrap();
        assert!(org_policy_device_capability(
            original,
            super::super::deployment::DeploymentMode::MultiTenant
        )
        .is_none());
        let mut org = original.clone();
        org.capability = super::super::org_policy::CAPABILITY.into();
        org.arm = "org_model_credential_set".into();
        assert_eq!(
            org_policy_device_capability(
                &org,
                super::super::deployment::DeploymentMode::MultiTenant
            ),
            Some("client.read")
        );
        let admin_device = execution_request("device", Some(vec!["client.read".into()]));
        assert!(command_admitted_in_mode(
            &admin_device.principal,
            ExecutionTransport::Http,
            &org,
            "p6a",
            super::super::deployment::DeploymentMode::MultiTenant
        )
        .unwrap());
        assert!(!command_admitted_in_mode(
            &admin_device.principal,
            ExecutionTransport::Http,
            original,
            "p6a",
            super::super::deployment::DeploymentMode::MultiTenant
        )
        .unwrap());
        assert!(!command_admitted_in_mode(
            &admin_device.principal,
            ExecutionTransport::Http,
            &org,
            "p6a",
            super::super::deployment::DeploymentMode::SingleUser
        )
        .unwrap());
        let no_grants = execution_request("device", Some(vec![]));
        assert!(!command_admitted_in_mode(
            &no_grants.principal,
            ExecutionTransport::Http,
            &org,
            "p6a",
            super::super::deployment::DeploymentMode::MultiTenant
        )
        .unwrap());
        assert!(org_policy_device_capability(
            &org,
            super::super::deployment::DeploymentMode::SingleUser
        )
        .is_none());
        org.arm = "host_provider_credential_set".into();
        assert!(org_policy_device_capability(
            &org,
            super::super::deployment::DeploymentMode::MultiTenant
        )
        .is_none());
    }

    #[test]
    fn a_member_uses_their_own_desktop_without_administering_the_host() {
        use super::super::deployment::DeploymentMode::{MultiTenant, SingleUser};
        let member = execution_request("device", Some(vec!["client.read".into()]));
        let admitted = |name: &str, mode| {
            let descriptor = super::super::command_manifest::descriptor(name).unwrap();
            command_admitted_in_mode(
                &member.principal,
                ExecutionTransport::Http,
                descriptor,
                "wp5c",
                mode,
            )
            .unwrap()
        };
        for name in [
            "managed_desktop_quote",
            "managed_desktop_create",
            "managed_desktop_delete",
            "remote_desktop_session_open",
        ] {
            assert!(admitted(name, MultiTenant), "{name}");
            assert!(!admitted(name, SingleUser), "{name}");
        }
        for name in [
            "managed_desktop_config_save",
            "managed_desktop_control_input",
            "managed_desktop_files_read",
            "remote_desktop_target_save",
        ] {
            assert!(!admitted(name, MultiTenant), "{name}");
        }
    }

    #[tokio::test]
    async fn p6d_task_mint_retry_requires_uuid_and_never_persists_lease_secret() {
        let descriptor = crate::command_manifest::descriptor("person_agent_lease_prepare").unwrap();
        assert_eq!(descriptor.idempotency, CommandIdempotency::Required);
        let store = SecurityStore::in_memory().unwrap();
        let mut request = execution_request("person-brain", None);
        request.command = "person_agent_lease_prepare".into();
        request.idempotency_key = Some(Uuid::new_v4().to_string());
        for secret in ["p6d-lease-secret-first", "p6d-lease-secret-reminted"] {
            let result = json!({"ticketId":"rt_p6d","secret":secret,"endpoint":"http://127.0.0.1:19384/v1",
                "accountGeneration":1,"ownerAccountId":"pb_p6d","expiresAtMs":1});
            let outcome = execute_host_semantic_request(
                &store,
                &request,
                "p6d-same",
                unix_time_secs(),
                async { Ok(result.clone()) },
            )
            .await
            .unwrap();
            let ExecutionOutcome::Completed {
                result: actual,
                operation_id,
                replayed,
                ..
            } = outcome
            else {
                panic!("completed");
            };
            assert_eq!(actual, result);
            assert!(operation_id.is_none());
            assert!(!replayed);
        }
        let conflict = execute_host_semantic_request(
            &store,
            &request,
            "p6d-conflict",
            unix_time_secs(),
            async {
                panic!("changed retry must not mint");
            },
        )
        .await
        .unwrap_err();
        assert_eq!(conflict.status_code(), StatusCode::CONFLICT);
    }

    #[tokio::test]
    async fn member_title_retries_never_bill_twice_or_replay_private_text() {
        let store = SecurityStore::in_memory().unwrap();
        let mut request = execution_request("person-brain", None);
        request.command = "person_model_title_complete".into();
        request.idempotency_key = Some(Uuid::new_v4().to_string());
        let calls = std::cell::Cell::new(0);
        let infer = || async {
            calls.set(calls.get() + 1);
            tokio::task::yield_now().await;
            Ok(json!({"text":"A private title"}))
        };
        let (first, concurrent) = tokio::join!(
            execute_host_semantic_request(&store, &request, "same", 100, infer()),
            execute_host_semantic_request(&store, &request, "same", 100, infer()),
        );
        // The claims are written on other threads, so either may come first.
        let (first, concurrent) = if first.is_ok() { (first, concurrent) } else { (concurrent, first) };
        assert!(
            matches!(first, Ok(ExecutionOutcome::Completed { result, .. })
            if result == json!({"text":"A private title"}))
        );
        let retry = execute_host_semantic_request(&store, &request, "same", 101, infer()).await;
        assert_eq!(calls.get(), 1);
        for duplicate in [concurrent, retry] {
            let error = duplicate.unwrap_err();
            assert_eq!(error.status_code(), StatusCode::GONE);
            assert_eq!(error.code, "receipt_unavailable");
            assert!(!error.retryable);
        }
        let conflict = execute_host_semantic_request(&store, &request, "other", 102, infer())
            .await
            .unwrap_err();
        assert_eq!(conflict.status_code(), StatusCode::CONFLICT);
        assert_eq!(calls.get(), 1);
    }

    #[tokio::test]
    async fn p6c_mint_retry_hash_is_durable_but_ticket_secret_is_not_a_receipt() {
        let store = SecurityStore::in_memory().unwrap();
        let mut request = execution_request("person-brain", None);
        request.command = "person_model_ticket_mint".into();
        request.idempotency_key = Some(Uuid::new_v4().to_string());
        for secret in ["sk-cognia-rt-first", "sk-cognia-rt-second"] {
            let result = json!({"ticketId":"rt_p6c","secret":secret,"endpoint":"http://127.0.0.1:19384/v1",
                "gatewayPort":19384,"provider":"fixture","model":"fixture-model","expiresAt":1,"credentialFingerprint":"123456abcdef"});
            let outcome = execute_host_semantic_request(
                &store,
                &request,
                "same-hash",
                unix_time_secs(),
                async { Ok(result.clone()) },
            )
            .await
            .unwrap();
            let ExecutionOutcome::Completed {
                result: actual,
                operation_id,
                replayed,
                ..
            } = outcome
            else {
                panic!("completed");
            };
            assert_eq!(actual, result);
            assert!(operation_id.is_none());
            assert!(!replayed);
        }
        let error = execute_host_semantic_request(
            &store,
            &request,
            "different-hash",
            unix_time_secs(),
            async { panic!("conflicting retry must not redispatch") },
        )
        .await
        .unwrap_err();
        assert_eq!(error.status_code(), StatusCode::CONFLICT);
    }

    #[tokio::test]
    async fn p6a_org_receipts_are_namespaced_by_verified_org_and_user() {
        let mut request = execution_request("device", None);
        request.idempotency_key = Some(Uuid::new_v4().to_string());
        let key = |org: &str, user: &str| {
            super::super::org_policy::scope(Some((org.into(), user.into())), async {
                receipt_idempotency_key(&request).unwrap()
            })
        };
        let a = key("org_p6a_one", "usr_p6a_one").await;
        assert_eq!(a, key("org_p6a_one", "usr_p6a_one").await);
        assert_ne!(a, key("org_p6a_two", "usr_p6a_one").await);
        assert_ne!(a, key("org_p6a_one", "usr_p6a_two").await);
        assert_eq!(
            receipt_idempotency_key(&request).unwrap(),
            request.idempotency_key.unwrap()
        );
    }

    #[tokio::test]
    async fn p5_partition_receipts_execute_again_after_purge_and_never_replay_for_another_person() {
        use crate::person_partition::{scope, scope_receipts, PersonPartition, PersonReceiptScope};
        let store = SecurityStore::in_memory().unwrap();
        let mut request = execution_request("device", None);
        request.command = "register_push_token".into();
        request.idempotency_key = Some(Uuid::new_v4().to_string());
        let person = PersonPartition::new("org_a".into(), "usr_aaa".into());
        let first = PersonReceiptScope {
            local_account_id: person.local_account_id.clone(),
            data_generation: Uuid::new_v4().to_string(),
        };
        let executions = std::sync::atomic::AtomicUsize::new(0);
        let run = |person, receipt| {
            scope_receipts(
                Some(receipt),
                scope(Some(person), async {
                    execute_receipted_request(
                        &store,
                        &request,
                        "same-hash",
                        unix_time_secs(),
                        async {
                            executions.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            Ok(Value::Null)
                        },
                    )
                    .await
                    .unwrap()
                }),
            )
        };
        let old_id = match run(person.clone(), first.clone()).await {
            ExecutionOutcome::Completed {
                operation_id: Some(id),
                replayed: false,
                ..
            } => id,
            other => panic!("unexpected {other:?}"),
        };
        assert!(matches!(
            run(person.clone(), first.clone()).await,
            ExecutionOutcome::Completed { replayed: true, .. }
        ));
        let b = PersonPartition::new("org_a".into(), "usr_bbb".into());
        let b_scope = PersonReceiptScope {
            local_account_id: b.local_account_id.clone(),
            data_generation: Uuid::new_v4().to_string(),
        };
        assert!(matches!(
            run(b, b_scope.clone()).await,
            ExecutionOutcome::Completed {
                replayed: false,
                ..
            }
        ));
        assert!(store
            .person_operation("tenant-a", "device-a", &old_id, &b_scope)
            .unwrap()
            .is_none());
        assert_eq!(store.purge_person_receipts(&person.local_account_id).unwrap(), 1);
        let fresh = PersonReceiptScope {
            data_generation: Uuid::new_v4().to_string(),
            ..first
        };
        assert!(
            matches!(run(person, fresh).await, ExecutionOutcome::Completed { operation_id: Some(id), replayed: false, .. } if id != old_id)
        );
        assert_eq!(executions.load(std::sync::atomic::Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn p5_single_user_receipt_key_result_and_replay_remain_legacy() {
        let store = SecurityStore::in_memory().unwrap();
        let mut request = execution_request("device", None);
        request.command = "register_push_token".into();
        request.idempotency_key = Some(Uuid::new_v4().to_string());
        assert_eq!(
            receipt_idempotency_key(&request).unwrap(),
            request.idempotency_key.clone().unwrap()
        );
        let first = execute_receipted_request(&store, &request, "hash", unix_time_secs(), async {
            Ok(Value::Null)
        })
        .await
        .unwrap();
        let ExecutionOutcome::Completed {
            operation_id: Some(id),
            result,
            replayed: false,
            ..
        } = first
        else {
            panic!("first execution");
        };
        assert_eq!(result, Value::Null);
        let replay = execute_receipted_request(&store, &request, "hash", unix_time_secs(), async {
            panic!("legacy receipt must replay")
        })
        .await
        .unwrap();
        assert!(
            matches!(replay, ExecutionOutcome::Completed { operation_id: Some(replayed_id), result: Value::Null, replayed: true, .. } if replayed_id == id)
        );
        assert!(store
            .operation_person_account("tenant-a", "device-a", &id)
            .unwrap()
            .is_none());
    }

    /// ADR-0250 §4: a write a degraded host refused (`HOST_UNAVAILABLE`)
    /// wrote nothing, so its retry under the same idempotency key must run
    /// again once the brain is back, not replay the refusal. The key still
    /// refuses a different request.
    #[tokio::test]
    async fn a_host_unavailable_refusal_is_not_replayed_to_the_retry_it_invites() {
        let store = SecurityStore::in_memory().unwrap();
        let mut request = execution_request("device", None);
        request.command = "message_send".into();
        request.idempotency_key = Some(Uuid::new_v4().to_string());

        let refused =
            execute_receipted_request(&store, &request, "hash", unix_time_secs(), async {
                Err(problem(
                    "req",
                    StatusCode::SERVICE_UNAVAILABLE,
                    crate::data_plane::HOST_UNAVAILABLE,
                    "the host's brain is not connected; nothing was written",
                )
                .retryable(true))
            })
            .await
            .unwrap_err();
        assert_eq!(refused.code, crate::data_plane::HOST_UNAVAILABLE);
        let refused_id = refused.operation_id.clone().expect("operation id");

        let conflicting =
            execute_receipted_request(&store, &request, "other-hash", unix_time_secs(), async {
                panic!("a different request under the same key must not run")
            })
            .await
            .unwrap_err();
        assert_eq!(conflicting.status_code(), StatusCode::CONFLICT);

        let retried =
            execute_receipted_request(&store, &request, "hash", unix_time_secs(), async {
                Ok(json!({ "message_id": "m1" }))
            })
            .await
            .unwrap();
        assert!(
            matches!(&retried, ExecutionOutcome::Completed { operation_id: Some(id), replayed: false, .. } if *id == refused_id),
            "the retry runs again under the same operation: {retried:?}"
        );

        let replay = execute_receipted_request(&store, &request, "hash", unix_time_secs(), async {
            panic!("a completed success replays")
        })
        .await
        .unwrap();
        assert!(matches!(
            replay,
            ExecutionOutcome::Completed { replayed: true, .. }
        ));
    }

    /// Any other failure stays a completed receipt, replayed to the retry.
    #[tokio::test]
    async fn other_failures_still_complete_and_replay() {
        let store = SecurityStore::in_memory().unwrap();
        let mut request = execution_request("device", None);
        request.command = "message_send".into();
        request.idempotency_key = Some(Uuid::new_v4().to_string());
        let first = execute_receipted_request(&store, &request, "hash", unix_time_secs(), async {
            Err(problem(
                "req",
                StatusCode::BAD_REQUEST,
                "SESSION_NOT_FOUND",
                "no such session",
            ))
        })
        .await
        .unwrap_err();
        assert_eq!(first.code, "SESSION_NOT_FOUND");
        let replayed =
            execute_receipted_request(&store, &request, "hash", unix_time_secs(), async {
                panic!("a completed failure replays")
            })
            .await;
        assert!(!first.replayed);
        assert!(
            matches!(&replayed, Err(err) if err.replayed
                && err.code == "SESSION_NOT_FOUND"
                && err.operation_id == first.operation_id),
            "a completed failure replays as the same refusal with replayed=true: {replayed:?}"
        );

        // Host_turn_observe receipts must never bump durable cognia_rpc_operations_total.
        let op_count = |outcome: &str| -> u64 {
            crate::operations::operation_counts()
                .into_iter()
                .find(|(k, _)| *k == outcome)
                .map(|(_, v)| v)
                .unwrap_or(0)
        };
        let before_completed = op_count("completed");
        let before_replayed = op_count("replayed");
        let mut obs_req = execution_request("service", None);
        obs_req.command = "host_turn_observe".into();
        obs_req.idempotency_key = Some(Uuid::new_v4().to_string());
        let _ = execute_receipted_request(&store, &obs_req, "obs-hash", unix_time_secs(), async {
            Ok(json!({ "ok": true }))
        })
        .await
        .unwrap();
        let _ = execute_receipted_request(&store, &obs_req, "obs-hash", unix_time_secs(), async {
            panic!("should replay")
        })
        .await
        .unwrap();
        assert_eq!(op_count("completed"), before_completed);
        assert_eq!(op_count("replayed"), before_replayed);
    }

    #[tokio::test]
    async fn canonical_matrix_backup_never_persists_private_recovery_inputs_or_results() {
        matrix_private_receipt("connectors_matrix_crypto_backup", json!({"action":"prepare","adapterId":"fixture","recoveryKey":"fixture-backup-input-secret"}), json!({"recoveryKey":"fixture-backup-recovery-secret", "version":null, "createPending":false, "backupInfo":{"algorithm":"m.megolm_backup.v1.curve25519-aes-sha2","auth_data":{"public_key":"fixture-public","signatures":{}}}}), vec![b"fixture-backup-input-secret".to_vec(),b"fixture-backup-recovery-secret".to_vec()]).await;
    }

    #[tokio::test]
    async fn canonical_matrix_verification_never_persists_qr_shared_secrets() {
        let input = b"fixture-qr-input-secret".to_vec();
        let output = b"fixture-qr-output-secret".to_vec();
        let secrets = vec![
            serde_json::to_vec(&input).unwrap(),
            serde_json::to_vec(&output).unwrap(),
        ];
        matrix_private_receipt("connectors_matrix_crypto_verification", json!({"action":"scanQr","adapterId":"fixture","userId":"@bob:example.org","flowId":"flow","qrBytes":input}), json!({"flowId":"flow","userId":"@bob:example.org","deviceId":"BOB","state":"qr","deviceVerified":false,"requests":[],"qrBytes":output}), secrets).await;
    }

    async fn matrix_private_receipt(
        command: &'static str,
        input: Value,
        output: Value,
        secrets: Vec<Vec<u8>>,
    ) {
        use crate::*;
        use cognia_companion_security::security_store::{
            install_security_store, security_store, test_guard,
        };
        use std::sync::atomic::{AtomicUsize, Ordering};
        let _guard = test_guard();
        struct Restore(Option<Arc<SecurityStore>>);
        impl Drop for Restore {
            fn drop(&mut self) {
                install_security_store(self.0.take());
            }
        }
        let _restore = Restore(security_store());
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("security.sqlite");
        let store = SecurityStore::open(&path).unwrap();
        install_security_store(Some(store.clone()));
        struct Runtime {
            current: parking_lot::Mutex<Value>,
            command: &'static str,
            calls: AtomicUsize,
        }
        #[async_trait::async_trait]
        impl crate::runtime::CompanionRuntime for Runtime {
            fn ide_relay_routes(&self) -> axum::Router<SharedState> {
                axum::Router::new()
            }
            fn can_dispatch(&self, _: &SharedState) -> bool {
                true
            }
            async fn dispatch(
                &self,
                command: &str,
                _: Value,
                _: &SharedState,
                _: &DeviceContext,
                _: ExecutionPlane,
            ) -> crate::runtime::DispatchResult {
                assert_eq!(command, self.command);
                self.calls.fetch_add(1, Ordering::SeqCst);
                Ok(self.current.lock().clone())
            }
        }
        let runtime = Arc::new(Runtime {
            current: parking_lot::Mutex::new(output),
            command,
            calls: AtomicUsize::new(0),
        });
        let state = Arc::new(CompanionState {
            secret: parking_lot::RwLock::new(vec![0; 32]),
            deny_list: Arc::new(deny_list::DenyList::new()),
            renderer: None,
            runtime: runtime.clone(),
            idempotency: Arc::new(idempotency::IdempotencyCache::new()),
            event_bus: event_bus::EventBus::new(),
            sync_bridge: sync_bridge::SyncBridge::new(),
            desktop_messages_bridge: desktop_messages_bridge::DesktopMessagesBridge::new(),
            desktop_writes_bridge: desktop_writes_bridge::DesktopWritesBridge::new(),
            sync_registry: sync_registry::SyncTableRegistry::with_defaults(),
            rate_limiter: rate_limit::RateLimiter::with_defaults(),
            push_tokens: push::PushTokenRegistry::new(),
        });
        let request = ExecutionRequest::new(
            command,
            json!({"req":input}),
            execution_request("service", None).principal,
            ExecutionTransport::Internal,
            Some(Uuid::new_v4().to_string()),
        );
        for _ in 0..2 {
            let outcome = execute(&state, request.clone()).await.unwrap();
            assert!(matches!(
                outcome,
                ExecutionOutcome::Completed {
                    operation_id: None,
                    replayed: false,
                    ..
                }
            ));
        }
        assert_eq!(runtime.calls.load(Ordering::SeqCst), 2);
        let database = rusqlite::Connection::open(&path).unwrap();
        let (status, receipt): (String, Option<String>) = database
            .query_row(
                "SELECT status,receipt_json FROM idempotency_records",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(status, "host-semantic");
        assert!(receipt.is_none());
        let runs: i64 = database
            .query_row("SELECT count(*) FROM runs", [], |row| row.get(0))
            .unwrap();
        assert_eq!(runs, 0);
        let mut conflict = request.clone();
        conflict.args["req"]["adapterId"] = json!("another");
        assert_eq!(
            execute(&state, conflict).await.unwrap_err().status_code(),
            StatusCode::CONFLICT
        );
        assert_eq!(runtime.calls.load(Ordering::SeqCst), 2);
        for entry in std::fs::read_dir(directory.path()).unwrap() {
            let file = entry.unwrap().path();
            if file.is_file() {
                let bytes = std::fs::read(file).unwrap();
                for secret in &secrets {
                    assert!(!bytes.windows(secret.len()).any(|value| value == secret));
                }
            }
        }
    }

    #[tokio::test]
    async fn canonical_lark_auth_rechecks_current_identity_without_persisting_secret_receipts() {
        use crate::*;
        use cognia_companion_security::security_store::{
            install_security_store, security_store, test_guard,
        };
        use std::sync::atomic::{AtomicUsize, Ordering};
        let _guard = test_guard();
        struct Restore(Option<Arc<SecurityStore>>);
        impl Drop for Restore {
            fn drop(&mut self) {
                install_security_store(self.0.take());
            }
        }
        let _restore = Restore(security_store());
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("security.sqlite");
        let store = SecurityStore::open(&path).unwrap();
        install_security_store(Some(store.clone()));
        struct Runtime {
            current: parking_lot::Mutex<Value>,
            calls: AtomicUsize,
        }
        #[async_trait::async_trait]
        impl crate::runtime::CompanionRuntime for Runtime {
            fn ide_relay_routes(&self) -> axum::Router<SharedState> {
                axum::Router::new()
            }
            fn can_dispatch(&self, _: &SharedState) -> bool {
                true
            }
            async fn dispatch(
                &self,
                command: &str,
                _: Value,
                _: &SharedState,
                _: &DeviceContext,
                _: ExecutionPlane,
            ) -> crate::runtime::DispatchResult {
                assert_eq!(command, "connectors_lark_user_auth");
                self.calls.fetch_add(1, Ordering::SeqCst);
                Ok(self.current.lock().clone())
            }
        }
        let runtime = Arc::new(Runtime {
            current: parking_lot::Mutex::new(json!({
                "authorizationEpoch":"epoch-a", "configured":true, "accessToken":"fixture-access-secret",
                "refreshToken":"fixture-refresh-secret", "refreshRevision":"revision-a", "accountLabel":"Fixture", "scopes":[]
            })),
            calls: AtomicUsize::new(0),
        });
        let state = Arc::new(CompanionState {
            secret: parking_lot::RwLock::new(vec![0; 32]),
            deny_list: Arc::new(deny_list::DenyList::new()),
            renderer: None,
            runtime: runtime.clone(),
            idempotency: Arc::new(idempotency::IdempotencyCache::new()),
            event_bus: event_bus::EventBus::new(),
            sync_bridge: sync_bridge::SyncBridge::new(),
            desktop_messages_bridge: desktop_messages_bridge::DesktopMessagesBridge::new(),
            desktop_writes_bridge: desktop_writes_bridge::DesktopWritesBridge::new(),
            sync_registry: sync_registry::SyncTableRegistry::with_defaults(),
            rate_limiter: rate_limit::RateLimiter::with_defaults(),
            push_tokens: push::PushTokenRegistry::new(),
        });
        let request = ExecutionRequest::new(
            "connectors_lark_user_auth",
            json!({"input":{"action":"snapshot","adapterId":"fixture",
                "principal":"4d2c1b0a99887766554433221100ffeeddccbbaa99887766554433221100ffee"}}),
            execution_request("service", None).principal,
            ExecutionTransport::Internal,
            Some(Uuid::new_v4().to_string()),
        );
        for expected_epoch in ["epoch-a", "revoked"] {
            if expected_epoch == "revoked" {
                *runtime.current.lock() = json!({"authorizationEpoch":"revoked", "configured":true,
                    "accessToken":null, "refreshToken":null, "refreshRevision":null, "accountLabel":null, "scopes":[]});
            }
            let outcome = execute(&state, request.clone()).await.unwrap();
            let ExecutionOutcome::Completed {
                result,
                operation_id,
                replayed,
                ..
            } = outcome
            else {
                panic!("completed");
            };
            assert_eq!(result["authorizationEpoch"], expected_epoch);
            assert!(operation_id.is_none());
            assert!(!replayed);
        }
        assert_eq!(runtime.calls.load(Ordering::SeqCst), 2);
        let database = rusqlite::Connection::open(&path).unwrap();
        let (status, receipt): (String, Option<String>) = database
            .query_row(
                "SELECT status,receipt_json FROM idempotency_records",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(status, "host-semantic");
        assert!(receipt.is_none());
        let runs: i64 = database
            .query_row("SELECT count(*) FROM runs", [], |row| row.get(0))
            .unwrap();
        assert_eq!(runs, 0);
        let mut conflict = request.clone();
        conflict.args["input"]["adapterId"] = json!("another-adapter");
        assert_eq!(
            execute(&state, conflict).await.unwrap_err().status_code(),
            StatusCode::CONFLICT
        );
        assert_eq!(runtime.calls.load(Ordering::SeqCst), 2);
        for legacy_status in ["failed", "running"] {
            database
                .execute(
                    "UPDATE idempotency_records SET status=?1, receipt_json=?2",
                    rusqlite::params![
                        legacy_status,
                        if legacy_status == "failed" {
                            Some(r#"{"error":{"code":"unavailable"}}"#)
                        } else {
                            None
                        }
                    ],
                )
                .unwrap();
            let outcome = execute(&state, request.clone()).await.unwrap();
            assert!(
                matches!(outcome, ExecutionOutcome::Completed { operation_id: None, replayed: false, result, .. }
                if result["authorizationEpoch"] == "revoked")
            );
        }
        let receipt: Option<String> = database
            .query_row("SELECT receipt_json FROM idempotency_records", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert!(receipt.is_none());
        assert_eq!(runtime.calls.load(Ordering::SeqCst), 4);

        // An arbitrary plugin callback may legally return the exact auth DTO.
        // Current stores classify results by command, never by the shape of
        // the reply. A Host-owned secret stays hidden across a restart.
        let auth_operation: String = database
            .query_row("SELECT operation_id FROM idempotency_records", [], |row| row.get(0))
            .unwrap();
        assert!(store.operation("tenant-a", "device-a", &auth_operation).unwrap().is_none());
        let callback = ExecutionRequest::new(
            "plugin_invoke_js_callback",
            json!({
                "plugin_id":"fixture","plugin_path":"fixture","entry":"fixture",
                "callback_id":"callback","args":null,"generation":"fixture"
            }),
            request.principal.clone(),
            ExecutionTransport::Internal,
            Some(Uuid::new_v4().to_string()),
        );
        let hash = hex::encode(Sha256::digest(
            serde_json::to_vec(&json!({"command":callback.command,"args":callback.args})).unwrap(),
        ));
        let opaque = json!({"authorizationEpoch":"opaque","configured":false,"accessToken":"callback-value",
            "refreshToken":null,"refreshRevision":null,"accountLabel":null,"scopes":[]});
        let initial = execute_receipted_request(&store, &callback, &hash, unix_time_secs(), async {
            Ok(opaque.clone())
        })
        .await
        .unwrap();
        let ExecutionOutcome::Completed { operation_id: Some(callback_id), replayed: false, .. } = initial else {
            panic!("the plugin callback must produce a new durable receipt");
        };
        let reopened = SecurityStore::open(&path).unwrap();
        install_security_store(Some(reopened.clone()));
        assert!(reopened.operation("tenant-a", "device-a", &auth_operation).unwrap().is_none());
        for (tenant, device) in [("tenant-a", "device-b"), ("tenant-b", "device-a")] {
            assert!(reopened.operation(tenant, device, &callback_id).unwrap().is_none());
        }
        let outcome = execute(&state, callback.clone()).await.unwrap();
        assert!(
            matches!(outcome,ExecutionOutcome::Completed{replayed:true,result,..} if result==opaque)
        );
        assert!(reopened.operation("tenant-a", "device-a", &callback_id).unwrap().is_some());
        let mut changed = callback.clone();
        changed.args["entry"] = json!("changed");
        assert_eq!(
            execute(&state, changed).await.unwrap_err().status_code(),
            StatusCode::CONFLICT
        );
        reopened
            .bind_host_semantic_request(
                &callback.principal.tenant_id,
                &callback.principal.device_id,
                &receipt_idempotency_key(&callback).unwrap(),
                &hash,
                unix_time_secs(),
            )
            .unwrap();
        assert!(reopened.operation("tenant-a", "device-a", &callback_id).unwrap().is_none());
        let error = execute(&state, callback).await.unwrap_err();
        assert_eq!(error.status_code(), StatusCode::GONE);
        assert_eq!(error.code, "receipt_unavailable");
        assert!(
            !error.retryable,
            "lost historic receipts must not trigger automatic side-effect replay"
        );
        assert_eq!(runtime.calls.load(Ordering::SeqCst), 4);
    }

    #[tokio::test]
    async fn p4_runtime_dispatch_receives_typed_admission_and_clears_it_after_the_request() {
        use crate::*;
        use cognia_external_agent::spawn_authority::{
            execution_admission, ExecutionAdmission, PlacementBinding,
        };
        struct Runtime {
            expected: Option<PlacementBinding>,
        }
        #[async_trait::async_trait]
        impl crate::runtime::CompanionRuntime for Runtime {
            fn ide_relay_routes(&self) -> axum::Router<SharedState> {
                axum::Router::new()
            }
            fn can_dispatch(&self, _: &SharedState) -> bool {
                true
            }
            async fn dispatch(
                &self,
                _: &str,
                args: Value,
                _: &SharedState,
                _: &DeviceContext,
                _: ExecutionPlane,
            ) -> crate::runtime::DispatchResult {
                assert!(
                    args.get("binding").is_none(),
                    "authority must not be injected into request args"
                );
                assert_eq!(
                    execution_admission().map(|decision| decision.binding),
                    self.expected
                );
                Ok(Value::String("Running".into()))
            }
        }
        let decision = ExecutionAdmission {
            binding: PlacementBinding {
                org_id: "org_a".into(),
                workspace_id: "w".into(),
                actor_user_id: "usr_a".into(),
                run_id: "host-run".into(),
            },
            actions: vec!["execution.request".into(), "workspace.read".into()],
        };
        for admission in [None, Some(decision)] {
            let state = Arc::new(CompanionState {
                secret: parking_lot::RwLock::new(vec![0; 32]),
                deny_list: Arc::new(deny_list::DenyList::new()),
                renderer: None,
                runtime: Arc::new(Runtime {
                    expected: admission.as_ref().map(|decision| decision.binding.clone()),
                }),
                idempotency: Arc::new(idempotency::IdempotencyCache::new()),
                event_bus: event_bus::EventBus::new(),
                sync_bridge: sync_bridge::SyncBridge::new(),
                desktop_messages_bridge: desktop_messages_bridge::DesktopMessagesBridge::new(),
                desktop_writes_bridge: desktop_writes_bridge::DesktopWritesBridge::new(),
                sync_registry: sync_registry::SyncTableRegistry::with_defaults(),
                rate_limiter: rate_limit::RateLimiter::with_defaults(),
                push_tokens: push::PushTokenRegistry::new(),
            });
            let request = ExecutionRequest::new(
                "get_external_agent_status",
                json!({"agent_id":"agent"}),
                execution_request("service", None).principal,
                ExecutionTransport::Internal,
                None,
            );
            let descriptor = command_manifest::descriptor(&request.command).unwrap();
            assert!(matches!(
                execute_with_admission(&state, request, descriptor, admission)
                    .await
                    .unwrap(),
                ExecutionOutcome::Completed {
                    result: Value::String(_),
                    ..
                }
            ));
            assert!(execution_admission().is_none());
        }
    }

    #[test]
    fn a_restricted_devices_workspace_grant_reaches_only_its_workspace_file_commands() {
        use crate::device_grants::{InvitationKind, WorkspaceCapability};
        use crate::security_store::{install_security_store, test_guard, SecurityStore};

        let _guard = test_guard();
        let store = SecurityStore::in_memory().unwrap();
        let invitation = store
            .create_invitation_with_kind("tenant-a", "owner", InvitationKind::Restricted, 100, 300)
            .unwrap();
        let challenge = store.issue_challenge("tenant-a", 100, 120).unwrap();
        store
            .register_owner_device(
                "tenant-a",
                &invitation,
                &challenge.id,
                &challenge.nonce,
                "device-a",
                "Guest",
                "pem",
                "tp",
                105,
            )
            .unwrap();
        store
            .grant_workspace_capability(
                "tenant-a",
                "device-a",
                "ws-a",
                WorkspaceCapability::FilesWrite,
                "dir-ws-a",
                None,
                "owner",
                110,
            )
            .unwrap();
        install_security_store(Some(store));

        let outcome = |command: &str, args: Value| {
            let descriptor = crate::command_manifest::descriptor(command).unwrap();
            let mut request = execution_request("device", Some(vec![]));
            request.command = command.into();
            request.args = args;
            authorize_capability(&request, descriptor).map_err(|error| error.code)
        };
        let write = json!({ "workspaceId": "ws-a", "relPath": "a.txt", "content": "x" });
        assert!(outcome("fs_write_workspace_file", write.clone()).is_ok());
        // A grant on one workspace used to stand in for every `workspace.write`
        // command that carried its id.
        assert_eq!(
            outcome("code_snapshot_apply", json!({ "workspaceId": "ws-a" })).unwrap_err(),
            "missing_capability"
        );
        // The Host resolves the root; a request naming its own is refused.
        let mut with_root = write.clone();
        with_root["root"] = json!("/somewhere/else");
        assert_eq!(
            outcome("fs_write_workspace_file", with_root).unwrap_err(),
            "missing_workspace_grant"
        );
        let mut other_workspace = write;
        other_workspace["workspaceId"] = json!("ws-b");
        assert_eq!(
            outcome("fs_write_workspace_file", other_workspace).unwrap_err(),
            "missing_workspace_grant"
        );
        assert_eq!(
            outcome(
                "fs_read_workspace_file",
                json!({ "workspaceId": "ws-a", "relPath": "a" })
            )
            .unwrap_err(),
            "missing_workspace_grant"
        );
        install_security_store(None);
    }

    #[test]
    fn a_restricted_devices_grants_open_discovery_the_catalog_and_its_writes() {
        use crate::device_grants::{InvitationKind, WorkspaceCapability};
        use crate::security_store::{install_security_store, test_guard, SecurityStore};

        let _guard = test_guard();
        let store = SecurityStore::in_memory().unwrap();
        let invitation = store
            .create_invitation_with_kind("tenant-a", "owner", InvitationKind::Restricted, 100, 300)
            .unwrap();
        let challenge = store.issue_challenge("tenant-a", 100, 120).unwrap();
        store
            .register_owner_device(
                "tenant-a",
                &invitation,
                &challenge.id,
                &challenge.nonce,
                "device-a",
                "Guest",
                "pem",
                "tp",
                105,
            )
            .unwrap();
        for capability in [
            WorkspaceCapability::FilesWrite,
            WorkspaceCapability::SessionsRead,
        ] {
            store
                .grant_workspace_capability(
                    "tenant-a", "device-a", "ws-a", capability, "dir-ws-a", None, "owner", 110,
                )
                .unwrap();
        }
        install_security_store(Some(store));

        let request = |command: &str, args: Value| {
            let mut request = execution_request("device", Some(vec![]));
            request.command = command.into();
            request.args = args;
            request
        };
        let descriptor = |command: &str| crate::command_manifest::descriptor(command).unwrap();

        // Discovery and the manifest need no Host capability: both answer
        // with the device's own grants, so its client can start at all.
        for command in ["fs_workspace_roots", "host_feature_manifest"] {
            let open = request(command, json!({}));
            assert!(
                authorize_capability(&open, descriptor(command)).is_ok(),
                "{command}"
            );
            assert!(
                authorize_approval(&open, descriptor(command)).is_ok(),
                "{command}"
            );
        }
        // Everything else about the Host stays closed, observation included.
        for command in ["host_capabilities", "message_send", "host_state_snapshot"] {
            assert_eq!(
                authorize_capability(&request(command, json!({})), descriptor(command))
                    .unwrap_err()
                    .code,
                "missing_capability",
                "{command}"
            );
        }

        // The write grant is the owner's approval: no lease for its writes,
        // because a restricted device cannot mint one.
        let write = request(
            "fs_write_workspace_file",
            json!({ "workspaceId": "ws-a", "relPath": "a.txt", "content": "x" }),
        );
        assert!(authorize_approval(&write, descriptor("fs_write_workspace_file")).is_ok());
        let elsewhere = request(
            "fs_write_workspace_file",
            json!({ "workspaceId": "ws-b", "relPath": "a.txt", "content": "x" }),
        );
        assert_eq!(
            authorize_approval(&elsewhere, descriptor("fs_write_workspace_file"))
                .unwrap_err()
                .code,
            "interactive_approval_required"
        );

        for name in ["session_list", "message_get_by_session"] {
            assert!(authorize_capability(
                &request(name, json!({"workspaceId": "ws-a"})),
                descriptor(name)
            )
            .is_ok());
            for args in [
                json!({}),
                json!({"workspaceId": "ws-b"}),
                json!({"workspaceId": "ws-a", "root": "/tmp"}),
            ] {
                assert_eq!(
                    authorize_capability(&request(name, args), descriptor(name))
                        .unwrap_err()
                        .code,
                    "missing_workspace_grant"
                );
            }
        }
        // A history grant admits exactly the two scoped page commands.
        let principal = write.principal.clone();
        let admitted = |command: &str| {
            command_admitted_in_mode(
                &principal,
                ExecutionTransport::Http,
                descriptor(command),
                "catalog",
                super::super::deployment::DeploymentMode::SingleUser,
            )
            .unwrap()
        };
        assert!(admitted("fs_workspace_roots"));
        assert!(admitted("host_feature_manifest"));
        assert!(!admitted("host_capabilities"));
        assert!(admitted("fs_write_workspace_file"));
        assert!(admitted("fs_trash_workspace_entry"));
        assert!(!admitted("fs_read_workspace_file"));
        assert!(!admitted("code_snapshot_apply"));
        assert!(admitted("session_list"));
        assert!(admitted("message_get_by_session"));
        assert!(!admitted("message_send"));
        assert!(!admitted("session_history_search"));
        security_store()
            .unwrap()
            .revoke_workspace_capability(
                "tenant-a",
                "device-a",
                "ws-a",
                WorkspaceCapability::SessionsRead,
                "owner",
                115,
            )
            .unwrap();
        assert!(!admitted("session_list"));
        assert!(authorize_capability(
            &request("message_get_by_session", json!({"workspaceId": "ws-a"})),
            descriptor("message_get_by_session")
        )
        .is_err());
        install_security_store(None);
    }

    #[test]
    fn an_unrestricted_device_still_needs_a_lease_for_workspace_file_writes() {
        use crate::security_store::{install_security_store, test_guard, SecurityStore};

        let _guard = test_guard();
        install_security_store(Some(SecurityStore::in_memory().unwrap()));
        let mut write = execution_request("device", Some(vec!["workspace.write".into()]));
        write.command = "fs_write_workspace_file".into();
        write.args = json!({ "workspaceId": "ws-a", "relPath": "a.txt", "content": "x" });
        let descriptor = crate::command_manifest::descriptor("fs_write_workspace_file").unwrap();
        assert_eq!(
            authorize_approval(&write, descriptor).unwrap_err().code,
            "interactive_approval_required"
        );
        install_security_store(None);
    }

    fn execution_request(scope: &str, capabilities: Option<Vec<String>>) -> ExecutionRequest {
        ExecutionRequest::new(
            "agent_send",
            json!({}),
            DeviceContext {
                device_id: "device-a".to_string(),
                tenant_id: "tenant-a".to_string(),
                scope: scope.to_string(),
                granted_scopes: Vec::new(),
                authorization_capabilities: capabilities,
            },
            ExecutionTransport::Http,
            None,
        )
    }

    #[test]
    fn p6b_org_writes_pass_approval_without_consent_lease_or_host_policy() {
        for command in super::super::org_policy::COMMANDS
            .iter()
            .filter(|command| super::super::org_policy::is_write(command))
        {
            let descriptor = super::super::command_manifest::descriptor(command).unwrap();
            for scope in ["device", "owner"] {
                let mut request = execution_request(scope, Some(vec!["org.policy.manage".into()]));
                request.command = (*command).into();
                assert_eq!(request.args, json!({}));
                assert!(request.policy_id.is_none());
                assert_eq!(descriptor.approval, CommandApproval::None);
                assert!(authorize_capability(&request, descriptor).is_ok());
                assert!(authorize_approval(&request, descriptor).is_ok());
            }
        }
    }

    #[test]
    fn p6b_org_contracts_drop_admin_leases_and_include_bundled_agents() {
        use cognia_headless_contract::{ContractDirection, ContractPlane};
        for (command, args) in [
            (
                "org_model_credential_set",
                json!({"provider":"openai","apiKey":"p6b-contract-key"}),
            ),
            ("org_model_credential_delete", json!({"provider":"openai"})),
            (
                "org_agent_policy_set",
                json!({"allowedAgents":[],"defaultAgent":null}),
            ),
            ("org_usage_cap_set", json!({"defaultMonthlyTokens":null})),
            (
                "org_member_usage_cap_set",
                json!({"userId":"usr_p6b_contract","monthlyTokens":"default"}),
            ),
        ] {
            for plane in [ContractPlane::Device, ContractPlane::Service] {
                assert!(
                    validate_contract_value("p6b", command, &args, ContractDirection::Input, plane)
                        .is_ok(),
                    "{command}"
                );
                let mut obsolete = args.clone();
                obsolete["adminLease"] = "obsolete".into();
                assert!(
                    validate_contract_value(
                        "p6b",
                        command,
                        &obsolete,
                        ContractDirection::Input,
                        plane
                    )
                    .is_err(),
                    "{command}"
                );
            }
        }
        let output =
            serde_json::to_value(super::super::org_agent_policy::get("org_p6b_contract").unwrap())
                .unwrap();
        for command in ["org_agent_policy_get", "org_agent_policy_set"] {
            assert!(validate_contract_value(
                "p6b",
                command,
                &output,
                ContractDirection::Output,
                ContractPlane::Device
            )
            .is_ok());
            let mut missing = output.clone();
            missing.as_object_mut().unwrap().remove("bundledAgents");
            assert!(validate_contract_value(
                "p6b",
                command,
                &missing,
                ContractDirection::Output,
                ContractPlane::Device
            )
            .is_err());
        }
    }

    /// The bootstrap burst must land on the wide bucket.
    ///
    /// `runSyncDown` walks every companion-sync handler back to back and each
    /// pages while the Host sets `has_more`. Charged to the strict 10-token
    /// bucket, everything past the tenth pull is refused and the tail tables
    /// stay silently empty — the failure this classification exists to prevent.
    #[test]
    fn sync_bootstrap_reads_are_charged_to_the_read_only_bucket() {
        for command in [
            "sync_pull",
            "host_feature_manifest",
            "session_list",
            "message_get_by_session",
        ] {
            let descriptor = super::super::command_manifest::descriptor(command)
                .unwrap_or_else(|| panic!("{command} must be a registered command"));
            assert_eq!(
                rate_limit_class(descriptor),
                super::super::rate_limit::RequestClass::ReadOnly,
                "{command} is a read and must not spend the strict bucket"
            );
        }
    }

    /// A quota refusal must be answerable, not terminal.
    ///
    /// The client's whole retry decision is `detail.retryable`, and its wait is
    /// parsed out of the message. Getting either wrong turns "wait 3 seconds"
    /// into "this table failed", which is how a bootstrap burst used to leave
    /// half a companion's mirror empty until the next launch.
    #[test]
    fn a_quota_refusal_is_retryable_and_says_how_long_to_wait() {
        let error = rate_limited_error("req-1", std::time::Duration::from_secs(3));

        assert_eq!(error.status_code(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(error.code, "rate_limited");
        assert!(
            error.retryable,
            "a 429 the host itself timed is retryable; `is_server_error()` is the wrong default here"
        );
        assert!(
            error.detail.contains("retry_after_seconds=3"),
            "the wait must ride in the detail, which is where the client parses it: {}",
            error.detail
        );
        assert_eq!(error.details["retryAfterSeconds"], json!(3));
    }

    /// The two 429 producers must not drift apart. A client cannot be expected
    /// to parse one shape from the RPC plane and another from the device plane.
    #[test]
    fn both_rate_limit_paths_agree_on_the_wire_shape() {
        let device_plane = rate_limited_error("req-1", std::time::Duration::from_secs(7));
        let (status, rpc_plane) = super::super::rpc_error::RpcError::rate_limited(7);

        assert_eq!(device_plane.status_code(), status);
        assert_eq!(device_plane.code, rpc_plane.0.code);
        assert!(device_plane.detail.contains("retry_after_seconds=7"));
        assert!(rpc_plane.0.message.contains("retry_after_seconds=7"));
        assert_eq!(device_plane.retryable, rpc_plane.0.retryable);
    }

    #[test]
    fn writes_and_side_effects_stay_on_the_strict_bucket() {
        for command in ["agent_send", "app_settings_update"] {
            let descriptor = super::super::command_manifest::descriptor(command)
                .unwrap_or_else(|| panic!("{command} must be a registered command"));
            assert_eq!(
                rate_limit_class(descriptor),
                super::super::rate_limit::RequestClass::Mutating,
                "{command} can change state and must stay strictly limited"
            );
        }
    }

    /// Every command the manifest calls a `read` must use a read budget —
    /// a guard against the classification silently regressing to `check()`.
    #[test]
    fn manifest_read_operations_all_map_to_the_read_only_class() {
        let mut reads = 0usize;
        for descriptor in super::super::command_manifest::commands() {
            let expected = if matches!(
                descriptor.name.as_str(),
                "plugin_media_read_chunk"
                    | "plugin_media_close_transfer"
                    | "task_resource_download_read_chunk"
                    | "task_resource_upload_write_chunk"
                    | "fs_workspace_file_upload_write_chunk"
                    | "code_snapshot_upload_write_chunk"
                    | "code_result_read_chunk"
                    | "browser_attachment_upload_chunk"
            ) {
                super::super::rate_limit::RequestClass::MediaTransfer
            } else if descriptor.operation == CommandOperation::Read {
                reads += 1;
                super::super::rate_limit::RequestClass::ReadOnly
            } else {
                super::super::rate_limit::RequestClass::Mutating
            };
            assert_eq!(
                rate_limit_class(descriptor),
                expected,
                "{} classified against its manifest operation",
                descriptor.name
            );
        }
        assert!(reads > 0, "the manifest must declare read commands");
    }

    #[test]
    fn only_bulk_transfer_commands_use_the_transfer_budget() {
        use super::super::rate_limit::RequestClass;
        for command in [
            "plugin_media_read_chunk",
            "plugin_media_close_transfer",
            "task_resource_download_read_chunk",
            "task_resource_upload_write_chunk",
            "fs_workspace_file_upload_write_chunk",
            "code_snapshot_upload_write_chunk",
            "code_result_read_chunk",
        ] {
            assert_eq!(
                rate_limit_class(super::super::command_manifest::descriptor(command).unwrap()),
                RequestClass::MediaTransfer
            );
        }
        for command in ["video_get_info", "plugin_media_get_video_frame"] {
            assert_eq!(
                rate_limit_class(super::super::command_manifest::descriptor(command).unwrap()),
                RequestClass::ReadOnly
            );
        }
        for command in [
            "video_analyze",
            "video_trim",
            "plugin_media_export_video",
            "task_resource_upload_open",
            "task_resource_upload_commit",
            "fs_workspace_file_upload_open",
            "fs_workspace_file_upload_commit",
        ] {
            assert_eq!(
                rate_limit_class(super::super::command_manifest::descriptor(command).unwrap()),
                RequestClass::Mutating
            );
        }
    }

    #[test]
    fn lsp_editor_traffic_and_process_operations_have_separate_throughput() {
        use super::super::rate_limit::RequestClass;
        let descriptor = super::super::command_manifest::descriptor("lsp_host_request").unwrap();
        for method in ["lsp:didOpen", "lsp:didChange", "lsp:didClose", "lsp:serverResponse"] {
            assert_eq!(
                request_rate_limit_class(descriptor, &json!({"method": method})),
                RequestClass::ReadOnly
            );
        }
        for method in ["lsp:start", "lsp:stop", "lsp:install", "lsp:request"] {
            assert_eq!(
                request_rate_limit_class(descriptor, &json!({"method": method})),
                RequestClass::Mutating
            );
        }
    }

    #[test]
    fn session_control_probes_draw_on_the_read_bucket_and_controls_do_not() {
        use super::super::rate_limit::RequestClass;
        let descriptor =
            super::super::command_manifest::descriptor("claude_session_control").unwrap();
        for method in ["getContextUsage", "supportedCommands", "mcpServerStatus"] {
            assert_eq!(
                request_rate_limit_class(descriptor, &json!({ "method": method })),
                RequestClass::ReadOnly,
                "{method}"
            );
        }
        for args in [
            json!({ "method": "setModel" }),
            json!({ "method": "steer" }),
            json!({}),
            json!({ "method": 7 }),
        ] {
            assert_eq!(
                request_rate_limit_class(descriptor, &args),
                RequestClass::Mutating,
                "{args}"
            );
        }
        // Every other command keeps its manifest classification whatever its args say.
        let send = super::super::command_manifest::descriptor("agent_send").unwrap();
        assert_eq!(
            request_rate_limit_class(send, &json!({ "method": "getContextUsage" })),
            rate_limit_class(send)
        );
    }

    #[tokio::test]
    async fn p5d_partition_capability_and_approval_do_not_change_legacy_calls() {
        for arm in [
            "host_state_status",
            "host_state_snapshot",
            "host_state_submit",
            "host_feature_manifest",
            "session_attach",
            "session_detach",
            "session_mark_read",
            "session_mark_unread",
            "session_set_attention",
        ] {
            let descriptor = super::super::command_manifest::descriptor(arm).unwrap();
            let mut request = execution_request(
                "device",
                Some(vec!["client.read".into(), "client.write".into()]),
            );
            request.command = arm.into();
            request.args = json!({"callerPartition":true});
            assert_eq!(
                authorize_capability(&request, descriptor).unwrap_err().code,
                "missing_capability"
            );
            let partition =
                super::super::person_partition::PersonPartition::new("org".into(), "user".into());
            super::super::person_partition::scope(Some(partition), async {
                assert!(authorize_capability(&request, descriptor).is_ok());
                assert!(authorize_approval(&request, descriptor).is_ok());
                if arm == "session_attach" {
                    // A control attach (the absent mode) needs the owner's write grant.
                    request.principal.authorization_capabilities = Some(vec!["client.read".into()]);
                    assert_eq!(
                        authorize_capability(&request, descriptor).unwrap_err().code,
                        "missing_capability"
                    );
                    request.args = json!({"callerPartition":true, "mode":"observe"});
                    assert!(authorize_capability(&request, descriptor).is_ok());
                }
                if matches!(
                    arm,
                    "session_mark_read" | "session_mark_unread" | "session_set_attention"
                ) {
                    request.principal.authorization_capabilities = Some(vec!["client.read".into()]);
                    assert_eq!(
                        authorize_capability(&request, descriptor).unwrap_err().code,
                        "missing_capability"
                    );
                }
                request.principal.authorization_capabilities = Some(vec![]);
                assert_eq!(
                    authorize_capability(&request, descriptor).unwrap_err().code,
                    "missing_capability"
                );
                assert!(partition_host_state_capability("shell_exec").is_none());
            })
            .await;
            request.principal.authorization_capabilities =
                Some(vec![descriptor.capability.clone()]);
            assert!(authorize_capability(&request, descriptor).is_ok());
            if arm == "host_state_submit" {
                assert_eq!(
                    authorize_approval(&request, descriptor).unwrap_err().code,
                    "interactive_approval_required"
                );
            } else {
                assert!(authorize_approval(&request, descriptor).is_ok());
            }
        }
    }

    #[tokio::test]
    async fn p5d_partition_submit_validates_the_unleased_shape_only_in_a_partition() {
        let descriptor = super::super::command_manifest::descriptor("host_state_submit").unwrap();
        let mut request = execution_request("device", Some(vec!["client.write".into()]));
        request.command = "host_state_submit".into();
        request.args = json!({"accountId":"a", "adminLease":"lease"});
        let (input, plane) = partition_unleased_input(&request, descriptor);
        assert!(input.is_none());
        assert_eq!(plane, cognia_headless_contract::ContractPlane::Device);
        let partition =
            super::super::person_partition::PersonPartition::new("org".into(), "user".into());
        super::super::person_partition::scope(Some(partition), async {
            let (input, plane) = partition_unleased_input(&request, descriptor);
            assert_eq!(input, Some(json!({"accountId":"a"})));
            assert_eq!(plane, cognia_headless_contract::ContractPlane::Service);
            // A non-interactive partition arm keeps its own plane.
            let status = super::super::command_manifest::descriptor("host_state_status").unwrap();
            assert!(partition_unleased_input(&request, status).0.is_none());
        })
        .await;
    }

    #[test]
    fn empty_authorization_snapshot_denies_without_store_fallback() {
        let request = execution_request("device", Some(Vec::new()));
        let descriptor = super::super::command_manifest::descriptor("agent_send").unwrap();

        let error = authorize_capability(&request, descriptor).unwrap_err();

        assert_eq!(error.code, "missing_capability");
    }

    #[test]
    fn absent_authorization_snapshot_requests_store_fallback() {
        let request = execution_request("device", None);
        let descriptor = super::super::command_manifest::descriptor("agent_send").unwrap();

        assert_eq!(
            snapshot_capability_decision(&request.principal, &descriptor.capability),
            None
        );
    }

    #[test]
    fn service_principal_bypasses_device_capability_lookup() {
        let request = execution_request("service", None);
        let descriptor = super::super::command_manifest::descriptor("agent_send").unwrap();

        assert!(authorize_capability(&request, descriptor).is_ok());
    }

    #[test]
    fn agent_schedules_require_scheduler_and_process_capabilities() {
        let mut request = ExecutionRequest::new(
            "scheduled_task_create",
            json!({ "input": { "type": "agent" } }),
            DeviceContext {
                device_id: "device-a".to_string(),
                tenant_id: "tenant-a".to_string(),
                scope: "device".to_string(),
                granted_scopes: Vec::new(),
                authorization_capabilities: Some(vec!["scheduler.manage".to_string()]),
            },
            ExecutionTransport::Http,
            None,
        );
        let descriptor =
            super::super::command_manifest::descriptor("scheduled_task_create").unwrap();

        assert_eq!(
            authorize_capability(&request, descriptor).unwrap_err().code,
            "missing_capability"
        );

        request
            .principal
            .authorization_capabilities
            .as_mut()
            .unwrap()
            .push("process.spawn".to_string());
        assert!(authorize_capability(&request, descriptor).is_ok());
    }

    #[test]
    fn squad_start_requires_agent_grant_and_device_bound_approval_on_every_transport() {
        let descriptor = super::super::command_manifest::descriptor("team_run_start")
            .expect("manual Squad start must be registered");
        assert_eq!(descriptor.idempotency, CommandIdempotency::Required);
        assert_eq!(descriptor.approval, CommandApproval::Interactive);
        assert_eq!(descriptor.capability, "agent.run");
        let device_id = "squad-start-approval-test";
        let lease = super::super::admin_lease::issue(
            device_id,
            vec!["team_run_start".into()],
            Some(120),
            true,
        )
        .unwrap();
        for transport in [
            ExecutionTransport::Http,
            ExecutionTransport::WebSocket,
            ExecutionTransport::WebRtc,
        ] {
            let mut request = execution_request("device", Some(vec![]));
            request.command = "team_run_start".into();
            request.transport = transport;
            request.principal.device_id = device_id.into();
            assert!(authorize_transport(&request, descriptor).is_ok());
            assert_eq!(
                authorize_capability(&request, descriptor).unwrap_err().code,
                "missing_capability"
            );
            request.principal.authorization_capabilities = Some(vec!["agent.run".into()]);
            assert!(authorize_capability(&request, descriptor).is_ok());
            assert_eq!(
                authorize_approval(&request, descriptor).unwrap_err().code,
                "interactive_approval_required"
            );
            request.args = json!({ "adminLease": lease.token });
            assert!(authorize_approval(&request, descriptor).is_ok());
            request.principal.device_id = "another-device".into();
            assert!(authorize_approval(&request, descriptor).is_err());
        }
        super::super::admin_lease::revoke_device(device_id);
        let mut revoked = execution_request("device", Some(vec!["agent.run".into()]));
        revoked.command = "team_run_start".into();
        revoked.principal.device_id = device_id.into();
        revoked.args = json!({ "adminLease": lease.token });
        assert!(authorize_approval(&revoked, descriptor).is_err());
    }

    #[test]
    fn squad_start_contract_preserves_admission_and_rejects_client_authority() {
        use cognia_headless_contract::{ContractDirection, ContractPlane};
        let input = json!({
            "teamId": "squad-1", "launchId": "e04469bc-e100-43f8-9e15-a96c0d7f1847",
            "goal": "Review release", "ultracode": true, "adminLease": "lease",
        });
        assert!(validate_contract_value(
            "squad-request",
            "team_run_start",
            &input,
            ContractDirection::Input,
            ContractPlane::Device
        )
        .is_ok());
        for (key, value) in [
            ("launchId", json!("not-a-uuid")),
            ("teamId", json!(" ")),
            ("callerDeviceId", json!("spoofed")),
            ("permissionCeiling", json!({})),
            ("origin", json!("scheduler")),
            ("parentRunId", json!("replace-other-run")),
        ] {
            let mut invalid = input.clone();
            invalid[key] = value;
            assert!(
                validate_contract_value(
                    "squad-request",
                    "team_run_start",
                    &invalid,
                    ContractDirection::Input,
                    ContractPlane::Device
                )
                .is_err(),
                "must reject {key}"
            );
        }
        for missing in ["teamId", "launchId", "adminLease"] {
            let mut invalid = input.clone();
            invalid.as_object_mut().unwrap().remove(missing);
            assert!(
                validate_contract_value(
                    "squad-request",
                    "team_run_start",
                    &invalid,
                    ContractDirection::Input,
                    ContractPlane::Device
                )
                .is_err(),
                "must require {missing}"
            );
        }
        for output in [
            json!({"started": true, "runId": "run", "executionRunId": "execution:team:run", "squadName": "S", "duplicate": true}),
            json!({"started": false, "reason": "not_ready", "blockers": [{"code": "environment_unenforceable", "action": "configure_environment", "detail": {"environmentId": "env", "missingCapabilities": ["sandbox"]}}]}),
            json!({"started": false, "reason": "already_running", "runId": "live", "executionRunId": "execution:team:live"}),
        ] {
            assert!(validate_contract_value(
                "squad-request",
                "team_run_start",
                &output,
                ContractDirection::Output,
                ContractPlane::Device
            )
            .is_ok());
        }
        assert!(validate_contract_value(
            "squad-request",
            "team_run_start",
            &json!({"ok": true}),
            ContractDirection::Output,
            ContractPlane::Device
        )
        .is_err());
    }

    #[test]
    fn agent_control_grant_authorizes_the_external_agent_process_plane() {
        for command in [
            "spawn_external_agent",
            "send_to_external_agent",
            "kill_external_agent",
            "external_agent_delete_gateway_task",
        ] {
            let mut request = execution_request("device", Some(vec!["process.spawn".into()]));
            request.command = command.to_string();
            let descriptor = super::super::command_manifest::descriptor(command)
                .unwrap_or_else(|| panic!("{command} must be a registered command"));

            assert!(authorize_capability(&request, descriptor).is_ok());
            assert!(
                authorize_approval(&request, descriptor).is_ok(),
                "{command} must not require a second policy after Agent Control was granted"
            );
        }
    }

    #[test]
    fn preview_commands_admit_only_loopback_service_and_never_replay_capabilities() {
        for command in [
            "sandbox_preview_context",
            "sandbox_preview_create",
            "sandbox_preview_list",
            "sandbox_preview_open",
            "sandbox_preview_revoke",
        ] {
            let descriptor =
                super::super::command_manifest::descriptor(command).expect("preview command");
            assert_eq!(descriptor.target, CommandTarget::Service);
            assert!(transport_admits(
                true,
                ExecutionTransport::Internal,
                descriptor
            ));
            for transport in [
                ExecutionTransport::Internal,
                ExecutionTransport::Http,
                ExecutionTransport::WebSocket,
                ExecutionTransport::WebRtc,
            ] {
                assert!(
                    !transport_admits(false, transport, descriptor),
                    "{command} admits a paired device"
                );
                if transport != ExecutionTransport::Internal {
                    assert!(!transport_admits(true, transport, descriptor));
                }
            }
            if matches!(command, "sandbox_preview_create" | "sandbox_preview_open") {
                assert_eq!(descriptor.idempotency, CommandIdempotency::Forbidden);
                assert!(protocol_idempotency_key(
                    command,
                    &execution_request("service", None).principal,
                    "http",
                    Some(&json!(1))
                )
                .is_none());
            }
        }
    }

    #[test]
    fn preview_output_contracts_accept_real_grants_and_ephemeral_bootstrap_responses() {
        use crate::sandbox_previews::{
            CreatedSandboxPreview, SandboxPreviewContext, SandboxPreviewTarget,
        };
        use cognia_task_workspace::{PreviewAudience, PreviewGrantV1, PreviewPort, WorkspaceState};
        let grant = PreviewGrantV1 {
            version: 1,
            id: "grant".into(),
            project_id: "project".into(),
            workspace_id: "workspace".into(),
            provider: "local".into(),
            container_id: "container".into(),
            runtime_generation: "generation".into(),
            port: PreviewPort::Fixed { port: 3000 },
            resolved_port: 3000,
            port_lease: None,
            audience: PreviewAudience::LocalOwner,
            created_at: 1_000,
            expires_at: 901_000,
            revision: 1,
            revoked: false,
            origin: "http://p-grant.localhost:12345".into(),
        };
        let created = serde_json::to_value(CreatedSandboxPreview {
            grant: grant.clone(),
            bootstrap_url: format!("{}/__cognia_bootstrap#ephemeral", grant.origin),
        })
        .unwrap();
        let context = SandboxPreviewContext {
            targets: vec![SandboxPreviewTarget {
                workspace_id: grant.workspace_id.clone(),
                provider: grant.provider.clone(),
                container_id: grant.container_id.clone(),
                execution_root: "/workspace".into(),
                ports: vec![cognia_sandbox_pool::runtime::RuntimePort {
                    container_id: grant.container_id.clone(),
                    project_id: grant.project_id.clone(),
                    port: 3000,
                    label: None,
                    path: "/".into(),
                }],
                workspace_state: WorkspaceState::Active,
                port_lease: None,
            }],
            snapshot_usage_bytes: 0,
            sandbox_snapshot_budget_bytes: 1_073_741_824,
        };
        for (command, value) in [
            (
                "sandbox_preview_context",
                serde_json::to_value(context).unwrap(),
            ),
            ("sandbox_preview_create", created.clone()),
            ("sandbox_preview_open", created),
            (
                "sandbox_preview_list",
                serde_json::to_value(cognia_problem::paging::Page::from_offset(
                    vec![grant.clone()],
                    0,
                    false,
                ))
                .unwrap(),
            ),
            (
                "sandbox_preview_revoke",
                serde_json::to_value(grant).unwrap(),
            ),
        ] {
            validate_contract_value(
                "preview-contract",
                command,
                &value,
                cognia_headless_contract::ContractDirection::Output,
                cognia_headless_contract::ContractPlane::Service,
            )
            .unwrap_or_else(|error| panic!("{command}: {error:?}"));
        }
    }

    #[test]
    fn internal_transport_requires_service_principal() {
        let descriptor = super::super::command_manifest::descriptor("agent_send").unwrap();
        let mut service = execution_request("service", None);
        service.transport = ExecutionTransport::Internal;
        assert!(authorize_transport(&service, descriptor).is_ok());

        let mut device = execution_request("device", Some(vec!["agent.run".into()]));
        device.transport = ExecutionTransport::Internal;
        assert_eq!(
            authorize_transport(&device, descriptor).unwrap_err().code,
            "command_transport_forbidden"
        );
    }

    #[test]
    fn service_principal_cannot_use_public_transports() {
        let descriptor = super::super::command_manifest::descriptor("agent_send").unwrap();
        let service = execution_request("service", None);
        assert_eq!(
            authorize_transport(&service, descriptor).unwrap_err().code,
            "command_transport_forbidden"
        );
    }

    #[test]
    fn execution_request_normalizes_the_optional_policy_id() {
        let mut camel_case = execution_request("device", Some(vec!["agent.run".into()]));
        camel_case.args = json!({ "policyId": "policy-a" });
        let camel_case = ExecutionRequest::new(
            camel_case.command,
            camel_case.args,
            camel_case.principal,
            camel_case.transport,
            None,
        );
        assert_eq!(camel_case.policy_id.as_deref(), Some("policy-a"));

        let snake_case = ExecutionRequest::new(
            "agent_send",
            json!({ "policy_id": "policy-b" }),
            camel_case.principal,
            ExecutionTransport::Http,
            None,
        );
        assert_eq!(snake_case.policy_id.as_deref(), Some("policy-b"));
    }

    #[test]
    fn execution_request_carries_only_valid_w3c_trace_context() {
        let valid = format!("00-{}-{}-01", "a".repeat(32), "b".repeat(16));
        let request = execution_request("service", None).with_traceparent(Some(valid.clone()));
        assert_eq!(request.traceparent.as_deref(), Some(valid.as_str()));

        let request = execution_request("service", None)
            .with_traceparent(Some("not-a-traceparent".to_string()));
        assert_eq!(request.traceparent, None);
    }

    #[test]
    fn strict_contract_errors_are_typed_and_do_not_echo_values() {
        let error = validate_contract_value(
            "request-a",
            "browser_session_ensure",
            &json!({
                "chatSessionId": "chat-a",
                "workspaceId": "workspace-a",
                "userEnabled": true,
                "unexpected": "do-not-leak-this-value",
            }),
            cognia_headless_contract::ContractDirection::Input,
            cognia_headless_contract::ContractPlane::Device,
        )
        .unwrap_err();

        assert_eq!(error.status_code(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(error.code, "contract_input_violation");
        assert_eq!(error.request_id, "request-a");
        assert!(!error.retryable);
        assert!(!error.details.to_string().contains("do-not-leak-this-value"));
    }

    /// The payloads real companion clients put on the wire must pass the
    /// enforced input contract.
    ///
    /// Every existing contract test asserts a payload the TEST author chose.
    /// None assert a payload a CLIENT actually sends, and the two had drifted:
    /// `CompanionTransport.call` does `JSON.stringify(args)` with no casing
    /// conversion, so whatever `lib/**` passes is exactly what is validated.
    /// A schema that disagrees with the caller rejects every request with 422
    /// before dispatch is ever reached — invisible to the dispatch-arm tests,
    /// which call the arms directly.
    ///
    /// Each case below is copied from the real call site named in the comment.
    /// Update them by re-reading that call site, never by relaxing the schema.
    #[test]
    fn real_client_payloads_pass_the_enforced_input_contract() {
        // lib/ai/agent/execution/sidecar-client.ts — sendPrompt
        let cases: &[(&str, Value)] = &[
            (
                "agent_send",
                json!({ "sessionId": "session-a", "prompt": "hello", "options": {} }),
            ),
            // lib/ai/agent/execution/sidecar-client.ts — approveTool
            (
                "agent_resolve_permission",
                json!({
                    "sessionId": "session-a",
                    "requestId": "request-a",
                    "decision": "allow",
                    "remoteExecutionContext": {
                        "hostId": "host-a",
                        "originDeviceId": "device-a",
                        "sessionId": "session-a",
                        "generation": 1,
                        "requestId": "request-a",
                        "issuedAt": 0,
                        "expiresAt": 0,
                    },
                }),
            ),
            // lib/git/commands.ts:62 — prepareGitTransportArgs, remote shape.
            // `adminLease` is appended at commands.ts:123 because git_clone is
            // `approval: interactive`.
            (
                "git_clone",
                json!({
                    "remoteUrl": "https://example.invalid/a.git",
                    "workspaceId": "workspace-a",
                    "destinationRelativePath": "a",
                    "adminLease": "lease-a",
                }),
            ),
            // lib/git/target.ts:46 — gitTargetArgs, the shape every other
            // git_* command carries on the device plane.
            (
                "git_status",
                json!({ "workspaceId": "workspace-a", "relativePath": "repo" }),
            ),
        ];

        let failures: Vec<String> = cases
            .iter()
            .filter_map(|(command, payload)| {
                validate_contract_value(
                    "request-a",
                    command,
                    payload,
                    cognia_headless_contract::ContractDirection::Input,
                    cognia_headless_contract::ContractPlane::Device,
                )
                .err()
                .map(|error| format!("{command}: {} {}", error.code, error.details))
            })
            .collect();

        assert!(
            failures.is_empty(),
            "real client payloads rejected by the enforced contract:\n  {}",
            failures.join("\n  ")
        );
    }

    #[test]
    fn workflow_approval_list_output_contract_accepts_the_runtime_envelope() {
        validate_contract_value(
            "request-approval-list",
            "workflow_approval_list",
            &json!({ "approvals": [] }),
            cognia_headless_contract::ContractDirection::Output,
            cognia_headless_contract::ContractPlane::Service,
        )
        .expect("workflow approval list uses an object envelope on every host");
    }

    /// Response schemas are typed from the dispatch arm's return expression,
    /// not from the `#[tauri::command]` signature — the two differ, and that is
    /// the whole reason this ratchet is per-command rather than mechanical.
    ///
    /// Serializing the REAL Rust value is what makes tightening a schema safe.
    /// Output validation is enforced at `:293` and `:362`, so a schema that
    /// disagrees with the struct turns a working command into an error
    /// response. Because these schemas are closed (`additionalProperties:
    /// false`), adding a field to one of these structs would break the command
    /// at runtime with no other signal — this test is that signal, and it goes
    /// red at compile time for a rename and at assert time for an addition.
    #[test]
    fn terminal_responses_match_their_enforced_output_contracts() {
        use cognia_terminal::complete::PathCandidate;
        use cognia_terminal::exec::TerminalExecResult;
        use cognia_terminal::host::{HostReplayBounds, HostSessionInfo, IntegrationCapabilities};
        use cognia_terminal::session::SessionOrigin;

        let session = HostSessionInfo {
            id: "session-a".to_string(),
            host_id: "host-a".to_string(),
            kind: cognia_terminal::host::SessionKind::LocalPty,
            profile_id: "profile-a".to_string(),
            project_id: Some("project-a".to_string()),
            extension_id: None,
            origin: SessionOrigin::Remote,
            shell: "/bin/zsh".to_string(),
            process_id: Some(4242),
            created_at: 1,
            last_activity_at: 2,
            current_controller: Some("device-a".to_string()),
            attached_clients: 1,
            participants: Vec::new(),
            alive: true,
            sandboxed: false,
            integration_capabilities: IntegrationCapabilities {
                osc633: true,
                command_status: true,
                cwd_tracking: true,
                degraded_reason: None,
            },
            integration_ready: true,
            shell_generation: 0,
            replay: HostReplayBounds {
                first_sequence: 0,
                last_sequence: 9,
                retained_bytes: 4096,
                truncated: false,
            },
            // Skipped by serde when None, present when Some — both spellings
            // have to satisfy the same schema, so the list below sends one of
            // each rather than only the populated shape.
            ssh_host_key_status: Some("trusted".to_string()),
            ssh_host_key_fingerprint: Some("SHA256:abc".to_string()),
        };
        let mut local_session = session.clone();
        local_session.kind = cognia_terminal::host::SessionKind::Ssh;
        local_session.origin = SessionOrigin::Local;
        local_session.project_id = None;
        local_session.current_controller = None;
        local_session.ssh_host_key_status = None;
        local_session.ssh_host_key_fingerprint = None;

        let exec_ok = TerminalExecResult {
            stdout: "ok\n".to_string(),
            stderr: String::new(),
            exit_code: Some(0),
            timed_out: false,
        };
        // A timeout kill leaves no exit code. `exitCode: null` is a SUCCESSFUL
        // response, so the schema has to admit it.
        let exec_timeout = TerminalExecResult {
            stdout: String::new(),
            stderr: "timed out".to_string(),
            exit_code: None,
            timed_out: true,
        };

        let cases: Vec<(&str, Value)> = vec![
            (
                "terminal_list_all",
                serde_json::to_value(vec![session.clone(), local_session.clone()]).unwrap(),
            ),
            (
                "terminal_list_for_project",
                serde_json::to_value(vec![session]).unwrap(),
            ),
            // An empty list is the common case on a host with no sessions.
            (
                "terminal_list_all",
                serde_json::to_value(Vec::<HostSessionInfo>::new()).unwrap(),
            ),
            ("terminal_exec", serde_json::to_value(exec_ok).unwrap()),
            // Head-word completion. A page of executable names since ADR-0175
            // B3 (`{items, nextPageToken}`), including the last page, which
            // carries no token, and the empty page a host with no match
            // returns.
            (
                "terminal_list_path_executables",
                json!({ "items": ["git", "git-lfs", "gitk"], "nextPageToken": "bzoz" }),
            ),
            (
                "terminal_list_path_executables",
                json!({ "items": ["git", "git-lfs", "gitk"] }),
            ),
            ("terminal_list_path_executables", json!({ "items": [] })),
            ("terminal_exec", serde_json::to_value(exec_timeout).unwrap()),
            (
                "terminal_complete_paths",
                serde_json::to_value(vec![
                    PathCandidate {
                        name: "src".to_string(),
                        is_dir: true,
                    },
                    PathCandidate {
                        name: "Cargo.toml".to_string(),
                        is_dir: false,
                    },
                ])
                .unwrap(),
            ),
            // `terminal_kill_port` returns the PIDs it signalled, and returning
            // none is a success, not an error.
            (
                "terminal_kill_port",
                serde_json::to_value(vec![4242u32]).unwrap(),
            ),
            (
                "terminal_kill_port",
                serde_json::to_value(Vec::<u32>::new()).unwrap(),
            ),
            // The one arm in this submodule that really does return null.
            ("terminal_kill", Value::Null),
        ];

        let failures: Vec<String> = cases
            .iter()
            .filter_map(|(command, value)| {
                validate_contract_value(
                    "request-a",
                    command,
                    value,
                    cognia_headless_contract::ContractDirection::Output,
                    cognia_headless_contract::ContractPlane::Device,
                )
                .err()
                .map(|error| format!("{command}: {} {}", error.code, error.details))
            })
            .collect();

        assert!(
            failures.is_empty(),
            "real terminal responses rejected by the enforced output contract:\n  {}",
            failures.join("\n  ")
        );
    }

    /// The companion assertion to the one above: the tightened schemas must
    /// still REJECT a wrong shape. A schema that accepts everything passes the
    /// test above too, so without this the ratchet could be satisfied by
    /// writing `properties` that constrain nothing.
    #[test]
    fn tightened_terminal_contracts_still_reject_wrong_shapes() {
        let rejected: Vec<(&str, Value)> = vec![
            // Was `LegacyList` — any array at all used to pass.
            ("terminal_list_all", json!([{ "id": "session-a" }])),
            // Was `LegacyResult` — a bare string used to pass.
            ("terminal_exec", json!("ok")),
            // exitCode is an integer or null, never a string.
            (
                "terminal_exec",
                json!({ "stdout": "", "stderr": "", "exitCode": "0", "timedOut": false }),
            ),
            ("terminal_complete_paths", json!([{ "name": "src" }])),
            // Executable names come back inside a page envelope. The bare
            // array this command answered before ADR-0175, a wrapper under
            // the wrong key, and a non-string element are the three ways an
            // arm gets this wrong, and none of them fails locally, only here.
            ("terminal_list_path_executables", json!(["git"])),
            (
                "terminal_list_path_executables",
                json!({ "names": ["git"] }),
            ),
            ("terminal_list_path_executables", json!({ "items": [1, 2] })),
            ("terminal_kill_port", json!(["4242"])),
        ];

        let accepted: Vec<&str> = rejected
            .iter()
            .filter(|(command, value)| {
                validate_contract_value(
                    "request-a",
                    command,
                    value,
                    cognia_headless_contract::ContractDirection::Output,
                    cognia_headless_contract::ContractPlane::Device,
                )
                .is_ok()
            })
            .map(|(command, _)| *command)
            .collect();

        assert!(
            accepted.is_empty(),
            "these malformed responses still pass — the schema is not actually tightened: {accepted:?}"
        );
    }

    /// `secret_store_get` was declared
    /// `LegacyRecord` — `{"type":"object"}`. The arm returns
    /// `to_json(Option<String>)`, so every SUCCESSFUL read put a bare string
    /// (or null, for an absent key) on the wire and the enforced output
    /// contract rejected it with `contract_output_violation`. Reading a secret
    /// from any remote or mobile client could not succeed.
    ///
    /// The bug hid inside the "vacuous response schema" pile because
    /// `LegacyRecord` reads like a catch-all. It is not one: it constrains the
    /// root to an object, and this command never returns an object.
    #[test]
    fn secret_reads_put_a_bare_string_or_null_on_the_wire() {
        for command in ["secret_store_get"] {
            for value in [json!("s3cret"), Value::Null] {
                validate_contract_value(
                    "request-a",
                    command,
                    &value,
                    cognia_headless_contract::ContractDirection::Output,
                    cognia_headless_contract::ContractPlane::Device,
                )
                .unwrap_or_else(|error| {
                    panic!(
                        "{command} rejected {value}: {} {}",
                        error.code, error.details
                    )
                });
            }
        }
    }

    /// A field the catalog does not know turns the whole answer into a 500, so
    /// the viewer never opens. `inputReceipts` did that.
    #[test]
    fn an_opened_screen_with_every_field_fits_its_contract() {
        use cognia_remote_desktop::session::{SessionMode, SessionOpened, SessionTransport};
        let opened = SessionOpened {
            input_receipts: Some(true),
            session_id: "session-a".into(),
            transport: SessionTransport::Companion,
            url: Some("ws://127.0.0.1:1/".into()),
            mode: SessionMode::Control,
            expires_at: 1,
            lease: None,
        };
        let mut opened = serde_json::to_value(opened).unwrap();
        opened["lease"] = json!({"token": "token", "fence": 1, "expiresAt": 1});
        validate_contract_value(
            "request-a",
            "remote_desktop_session_open",
            &opened,
            cognia_headless_contract::ContractDirection::Output,
            cognia_headless_contract::ContractPlane::Device,
        )
        .unwrap_or_else(|error| panic!("{} {}", error.code, error.details));
    }

    #[test]
    fn chat_submodule_responses_match_their_enforced_output_contracts() {
        use cognia_agents::commands::{AgentReadResult, AgentWriteResult};

        let read_ok = AgentReadResult {
            path: Some("/home/a/.claude/settings.json".to_string()),
            exists: true,
            writable: true,
            format: "json".to_string(),
            raw: "{}".to_string(),
            parsed: json!({ "model": "opus" }),
            parse_error: None,
        };
        // The agent isn't supported on this OS: path is null and raw is empty.
        let read_absent = AgentReadResult {
            path: None,
            exists: false,
            writable: false,
            format: "toml".to_string(),
            raw: String::new(),
            parsed: Value::Null,
            parse_error: None,
        };
        // The file existed but would not parse — the only shape that carries
        // `parseError`, which serde omits entirely in the other two.
        let read_broken = AgentReadResult {
            path: Some("/home/a/.codex/config.toml".to_string()),
            exists: true,
            writable: true,
            format: "toml".to_string(),
            raw: "{{{".to_string(),
            parsed: Value::Null,
            parse_error: Some("expected a table".to_string()),
        };

        let cases: Vec<(&str, Value)> = vec![
            // `claude::commands::SidecarStatus`, whose serialization is pinned
            // beside it.
            ("claude_sidecar_status", json!({ "ready": true })),
            // The run_code launcher state a current Host reports (ADR-0117).
            (
                "claude_sidecar_status",
                json!({
                    "ready": true,
                    "liveSessionIds": ["s1"],
                    "codeSandbox": { "available": true, "backend": "macos-sandbox-exec", "generation": 3 },
                }),
            ),
            (
                "claude_sidecar_status",
                json!({ "ready": false, "codeSandbox": { "available": false, "reason": "killed" } }),
            ),
            ("read_agent_config", serde_json::to_value(read_ok).unwrap()),
            (
                "read_agent_config",
                serde_json::to_value(read_absent).unwrap(),
            ),
            (
                "read_agent_config",
                serde_json::to_value(read_broken).unwrap(),
            ),
            (
                "write_agent_config",
                serde_json::to_value(AgentWriteResult {
                    path: "/home/a/.claude/settings.json".to_string(),
                    backup_path: Some("/home/a/.claude/settings.json.bak".to_string()),
                })
                .unwrap(),
            ),
            (
                "write_agent_config",
                serde_json::to_value(AgentWriteResult {
                    path: "/home/a/.claude/settings.json".to_string(),
                    backup_path: None,
                })
                .unwrap(),
            ),
            ("secret_store_set", Value::Null),
            ("secret_store_delete", Value::Null),
        ];

        let failures: Vec<String> = cases
            .iter()
            .filter_map(|(command, value)| {
                validate_contract_value(
                    "request-a",
                    command,
                    value,
                    cognia_headless_contract::ContractDirection::Output,
                    cognia_headless_contract::ContractPlane::Device,
                )
                .err()
                .map(|error| format!("{command}: {} {}", error.code, error.details))
            })
            .collect();

        assert!(
            failures.is_empty(),
            "real chat-submodule responses rejected by the enforced output contract:\n  {}",
            failures.join("\n  ")
        );
    }

    #[test]
    fn tightened_chat_contracts_still_reject_wrong_shapes() {
        let rejected: Vec<(&str, Value)> = vec![
            // AgentReadResult carries no rename_all, so the wire keys are
            // snake_case. A camelCase payload is a different, wrong shape.
            (
                "read_agent_config",
                json!({
                    "path": null, "exists": false, "writable": false,
                    "format": "json", "raw": "", "parsed": null,
                    "parseError": 42
                }),
            ),
            // `format` is one of exactly three vendor formats.
            (
                "read_agent_config",
                json!({
                    "path": null, "exists": false, "writable": false,
                    "format": "yaml", "raw": "", "parsed": null
                }),
            ),
            ("claude_sidecar_status", json!({ "ready": "yes" })),
            ("write_agent_config", json!({})),
            // A secret is a string or null — never a wrapper object.
            ("secret_store_get", json!({ "value": "s3cret" })),
        ];

        let accepted: Vec<&str> = rejected
            .iter()
            .filter(|(command, value)| {
                validate_contract_value(
                    "request-a",
                    command,
                    value,
                    cognia_headless_contract::ContractDirection::Output,
                    cognia_headless_contract::ContractPlane::Device,
                )
                .is_ok()
            })
            .map(|(command, _)| *command)
            .collect();

        assert!(
            accepted.is_empty(),
            "these malformed responses still pass — the schema is not actually tightened: {accepted:?}"
        );
    }

    /// `fleet_get_snapshot` was declared `LegacyList` — `{"type":"array"}` —
    /// while its arm serializes `FleetSnapshot`, a struct, which is always a
    /// JSON object. Every snapshot request failed enforced output validation,
    /// so no remote or mobile client could load the Agent Fleet view at all.
    ///
    /// The contradiction was already written down beside the arm: the
    /// `fleet_event_payload` helper immediately above it calls
    /// `as_object_mut()` and errors with "fleet snapshot must serialize as an
    /// object". Nothing compared that to the declared response schema.
    #[test]
    fn fleet_snapshot_is_an_object_not_an_array() {
        let snapshot =
            serde_json::to_value(cognia_fleet::registry::FleetRegistry::new().snapshot(0)).unwrap();
        assert!(
            snapshot.is_object(),
            "FleetSnapshot must serialize as an object: {snapshot}"
        );

        validate_contract_value(
            "request-a",
            "fleet_get_snapshot",
            &snapshot,
            cognia_headless_contract::ContractDirection::Output,
            cognia_headless_contract::ContractPlane::Device,
        )
        .unwrap_or_else(|error| {
            panic!(
                "fleet_get_snapshot rejected a real snapshot: {} {}",
                error.code, error.details
            )
        });
    }

    #[test]
    fn diagnostics_submodule_responses_match_their_enforced_output_contracts() {
        let cases: Vec<(&str, Value)> = vec![
            // An empty log directory still returns the full envelope.
            (
                "logs_query",
                json!({
                    "entries": [],
                    "fileSize": 0,
                    "scannedBytes": 0,
                    "truncated": false,
                    "path": "/var/log/cognia/cognia.jsonl"
                }),
            ),
            // A populated entry, plus one where serde skips epochMs and fields.
            (
                "logs_query",
                json!({
                    "entries": [
                        {
                            "timestamp": "2026-08-15T00:00:00Z",
                            "epochMs": 1_755_216_000_000i64,
                            "level": "INFO",
                            "target": "cognia::companion",
                            "message": "listening",
                            "fields": { "port": 8765 }
                        },
                        {
                            "timestamp": "2026-08-15T00:00:01Z",
                            "level": "WARN",
                            "target": "cognia::fleet",
                            "message": "slow"
                        }
                    ],
                    "fileSize": 4096,
                    "scannedBytes": 4096,
                    "truncated": true,
                    "path": "/var/log/cognia/cognia.jsonl"
                }),
            ),
            ("logs_list_files", json!([])),
            (
                "logs_list_files",
                json!([
                    { "name": "cognia.jsonl", "size": 10, "modifiedMs": 1 },
                    { "name": "cognia.log", "size": 0 }
                ]),
            ),
            (
                "fleet_worker_enrollment_create",
                json!({
                    "enrollment": "enroll-a",
                    "expiresAtMs": 1_755_216_600_000i64,
                    "baseUrl": "https://worker.example",
                    "fingerprint": "sha256:abc",
                    "tenantId": "tenant-a"
                }),
            ),
            ("fleet_worker_list", json!([])),
            // serde(flatten): DeviceSummary's fields sit BESIDE hostRef, not
            // nested under a `device` key.
            (
                "fleet_worker_list",
                json!([{
                    "deviceId": "device-a",
                    "displayName": "Worker A",
                    "role": "worker",
                    "status": "active",
                    "createdAt": 1,
                    "updatedAt": 2,
                    "capabilities": ["agent.worker"],
                    "hostRef": "host-a"
                }]),
            ),
            // Every one of these arms returns a bare bool.
            ("fleet_permission_respond", json!(true)),
            ("fleet_question_respond", json!(false)),
            ("fleet_question_reject", json!(true)),
            // Result<String, _>.
            ("fleet_opencode_send_message", json!("message-a")),
            // `.map(|()| Value::Null)` — provably null, but spelled differently
            // from the `Ok(Value::Null)` the other null arms use.
            ("fleet_focus_terminal", Value::Null),
            ("fleet_interrupt_session", Value::Null),
            // kind=entry carries jti+expiresAt; kind=surface carries neither.
            (
                "lark_entry_issue",
                json!({ "token": "t", "jti": "j", "expiresAt": 1_000 }),
            ),
            ("lark_entry_issue", json!({ "token": "t" })),
            ("lark_result_complete", json!({ "accepted": true })),
            ("lark_metrics_record", json!({ "ok": true })),
            ("host_turn_observe", json!({ "ok": true })),
        ];

        let failures: Vec<String> = cases
            .iter()
            .filter_map(|(command, value)| {
                validate_contract_value(
                    "request-a",
                    command,
                    value,
                    cognia_headless_contract::ContractDirection::Output,
                    cognia_headless_contract::ContractPlane::Device,
                )
                .err()
                .map(|error| format!("{command}: {} {}", error.code, error.details))
            })
            .collect();

        assert!(
            failures.is_empty(),
            "real diagnostics responses rejected by the enforced output contract:\n  {}",
            failures.join("\n  ")
        );
    }

    #[test]
    fn tightened_diagnostics_contracts_still_reject_wrong_shapes() {
        let rejected: Vec<(&str, Value)> = vec![
            // The bug this batch fixed, asserted from the other direction.
            ("fleet_get_snapshot", json!([])),
            ("logs_query", json!([])),
            // `entries` is required even when empty.
            (
                "logs_query",
                json!({ "fileSize": 0, "scannedBytes": 0, "truncated": false, "path": "/p" }),
            ),
            // The pre-flatten shape, which would nest the device fields.
            (
                "fleet_worker_list",
                json!([{ "device": { "deviceId": "device-a" }, "hostRef": "host-a" }]),
            ),
            ("fleet_permission_respond", json!("true")),
            ("fleet_opencode_send_message", json!({ "id": "message-a" })),
            // `ok` is literal true — a false here would mean the arm returned
            // success for an unknown metric, which it never does.
            ("lark_metrics_record", json!({ "ok": false })),
            ("host_turn_observe", json!({ "ok": false })),
            ("lark_entry_issue", json!({ "jti": "j" })),
        ];

        let accepted: Vec<&str> = rejected
            .iter()
            .filter(|(command, value)| {
                validate_contract_value(
                    "request-a",
                    command,
                    value,
                    cognia_headless_contract::ContractDirection::Output,
                    cognia_headless_contract::ContractPlane::Device,
                )
                .is_ok()
            })
            .map(|(command, _)| *command)
            .collect();

        assert!(
            accepted.is_empty(),
            "these malformed responses still pass — the schema is not actually tightened: {accepted:?}"
        );
    }

    #[test]
    fn failed_receipt_replay_preserves_contract_violation_details() {
        let receipt = json!({
            "httpStatus": 500,
            "error": {
                "code": "contract_output_violation",
                "message": "response violates the command contract",
                "retryable": true,
                "details": {
                    "violations": [{
                        "instancePath": "/result",
                        "schemaPath": "/properties/result/type"
                    }]
                }
            }
        });

        let error = replay_receipt("request-a", "operation-a".to_string(), &receipt.to_string())
            .unwrap_err();

        assert_eq!(error.code, "contract_output_violation");
        assert_eq!(error.operation_id.as_deref(), Some("operation-a"));
        assert_eq!(error.details, receipt["error"]["details"]);
    }

    #[tokio::test]
    async fn private_retries_refresh_cleanup_and_recheck_deleted_or_revoked_results() {
        let store = SecurityStore::in_memory().unwrap();
        let mut request = execution_request("device", Some(vec!["host.execute".into()]));
        request.command = "managed_desktop_results_commit_delete".into();
        request.idempotency_key = Some(Uuid::new_v4().to_string());
        let id = Uuid::new_v4().to_string();
        for (index, transport) in [
            ExecutionTransport::Http,
            ExecutionTransport::WebSocket,
            ExecutionTransport::WebRtc,
            ExecutionTransport::Internal,
        ]
        .into_iter()
        .enumerate()
        {
            request.transport = transport;
            let receipt = json!({"operationId":id,"state":"committed","cleanupPending":index == 0,
                "taskIds":if index == 0 { vec![] } else { vec!["newly-discovered-task"] }});
            let result = execute_host_semantic_request(&store, &request, "same-hash", 100, async {
                Ok(receipt.clone())
            })
            .await
            .unwrap();
            match result {
                ExecutionOutcome::Completed {
                    result,
                    operation_id,
                    replayed,
                    ..
                } => {
                    assert_eq!(result, receipt);
                    assert!(operation_id.is_none());
                    assert!(!replayed);
                }
                _ => panic!("semantic retry must call the Host, never return a cached operation"),
            }
        }
        let denied = execute_host_semantic_request(&store, &request, "same-hash", 101, async {
            Err(problem(
                "request",
                StatusCode::FORBIDDEN,
                "evidence_unavailable",
                "deleted or revoked",
            ))
        })
        .await
        .unwrap_err();
        assert_eq!(denied.code, "evidence_unavailable");
        let dispatched = std::sync::atomic::AtomicBool::new(false);
        let conflict =
            execute_host_semantic_request(&store, &request, "different-hash", 102, async {
                dispatched.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(json!({}))
            })
            .await
            .unwrap_err();
        assert_eq!(conflict.code, "idempotency_conflict");
        assert!(!dispatched.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn protocol_request_uuid_is_stable_and_principal_scoped() {
        let principal = execution_request("device", Some(Vec::new())).principal;
        let first = derive_protocol_request_uuid(&principal, "acp", &json!(42), "agent_send");
        let retry = derive_protocol_request_uuid(&principal, "acp", &json!(42), "agent_send");
        let other_request =
            derive_protocol_request_uuid(&principal, "acp", &json!(43), "agent_send");

        assert_eq!(first, retry);
        assert_ne!(first, other_request);
        assert!(Uuid::parse_str(&first).is_ok());
    }

    #[test]
    fn protocol_idempotency_is_manifest_driven_and_retry_stable() {
        let principal = execution_request("device", Some(Vec::new())).principal;
        let first = protocol_idempotency_key("agent_send", &principal, "a2a", Some(&json!(7)));
        let retry = protocol_idempotency_key("agent_send", &principal, "a2a", Some(&json!(7)));
        let read =
            protocol_idempotency_key("claude_sidecar_status", &principal, "a2a", Some(&json!(7)));

        assert_eq!(first, retry);
        assert!(first.is_some());
        assert_eq!(read, None);
    }
}
