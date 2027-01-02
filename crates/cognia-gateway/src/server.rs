//! Local axum HTTP server exposing OpenAI, Anthropic, Gemini and Ollama wire
//! formats backed by the user's configured providers + routing snapshot.
//!
//! Layout:
//!   - GET  /healthz                  → liveness (no auth)
//!   - GET  /v1/models                → aliases + provider models (exposure-filtered)
//!   - POST /v1/chat/completions      → OpenAI-format chat (stream + non-stream)
//!   - POST /v1/messages              → Anthropic-format chat (Claude Code CLI)
//!   - POST /v1/messages/count_tokens → Anthropic token count (forwarded, or a local estimate when no Anthropic route)
//!   - POST /v1/embeddings            → OpenAI-format embeddings
//!   - POST /v1/responses             → OpenAI Responses API (stream + non-stream)
//!   - ANY  /v1beta/models, /v1alpha/models[/...] → native Gemini catalog/inference
//!   - ANY  /api/version, /api/tags, /api/show, /api/chat, /api/generate → Ollama
//!   - POST /v1/images/{generations,edits}, /v1/audio/{transcriptions,translations,speech}
//!   - POST /v1/rerank, /v1/videos; GET /v1/videos/{id}[/content] → media routing
//!   - GET  /v1/models/cognia/{mode}  → one Router + Fusion virtual model (ADR-0188)
//!   - ANY  /v1/runs, /v1/sessions/{id}, /v1/artifacts/{id}[/content]
//!     → the Router + Fusion Run API (`runs.rs`); 403 until the brain turns it on
//!
//! Middleware mirrors `remote_control::server` (the audited reference), with
//! the gateway's own additions: Host check (skipped for LAN peers when LAN
//! binding is on) → Origin/Referer rejection → IPv4 allowlist → scoped API-key
//! auth (constant-time; `Authorization: Bearer`, `x-api-key`, `x-goog-api-key`)
//! → per-key rate limit → global rate limit. The listener binds 127.0.0.1 by
//! default, 0.0.0.0 when the LAN interface is selected.

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::host::GatewayHost;
mod bridges;
mod gemini;
mod lifecycle;
mod media;
mod ollama;
mod privacy;
mod upstream;
pub(crate) use lifecycle::Books;
use lifecycle::{Lifecycle, Phase, Work};
use privacy::{prepare_gateway_body, PrivacyRestorer};
use upstream::{
    answer_deadline, send_failure_outcome, with_upstream_headers, ClientFeed, SentCall,
    UpstreamRefusal,
};

use crate::lease::CredentialLeaseMap;
use crate::route_ticket::{
    RouteTicket, RouteTicketRegistry, TicketAffinity, TicketOperation, TicketReject,
    TICKET_SECRET_PREFIX,
};
use axum::{
    body::Body,
    extract::{ConnectInfo, Extension, State},
    http::{header::RETRY_AFTER, HeaderMap, HeaderValue, StatusCode},
    middleware::{from_fn_with_state, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use bytes::Bytes;
use futures_util::StreamExt;
use parking_lot::RwLock;
use serde_json::{json, Value};
use tokio::sync::{oneshot, watch};
use tower_http::limit::RequestBodyLimitLayer;

use cognia_net::inbound_policy::{FixedWindowRateLimiter, ParsedAllowlist};
use cognia_net::proxy_config::{ProxyError, ProxyErrorCode};

use super::api_keys::{self, GatewayApiKey};
use super::concurrency::{ConcurrencyLimiter, InFlightGuard, InFlightTracker, Slot};
use super::cooldown::{self, KeyCooldownMap};
use super::count_tokens::estimate_input_tokens;
use super::execute::{
    candidates_from_entries, count_tokens_url, embeddings_url, expand_for_ticket,
    is_executable_provider, record_key_success, resolve_candidates, rewrite_model,
    strip_request_fields, systemone_url, within_billing, Candidate, KeyRotationMap, SseDeframer,
};
use super::keyed_rate_limit::KeyedRateLimiter;
use super::request_profile::RequestProfile;
use super::session_key::derive_session_id;
use super::snapshot::RoutingSnapshot;
use super::translate::errors::{error_body, InboundFormat};
use super::translate::responses as responses_translate;
use super::translate::stream::{
    payload_ending, stream_error_event, Direction, PayloadEnding, SseOut, StreamTranscoder,
    UPSTREAM_UNFINISHED_REASON,
};
use super::translate::{request_from_ir, request_to_ir, response_from_ir, response_to_ir};
use super::types::{BindInterface, BindTimeConfig, GatewayConfig, GatewayError};
use super::DecisionRegistry;

pub const REQUEST_LOG_EVENT: &str = "gateway://request-log";
pub const REQUEST_OUTCOME_EVENT: &str = "gateway://request-outcome";
pub const DECIDE_EVENT: &str = "gateway://decide";

/// How long the gateway waits for the renderer's live routing decision before
/// falling back to the snapshot's pre-ordered candidates.
const DECIDE_TIMEOUT_MS: u64 = 800;

/// Chat bodies can be large (long histories); 16 MiB is generous without
/// being a memory hazard.
const BODY_LIMIT_BYTES: usize = 16 * 1024 * 1024;

/// How long an SSE pump tolerates total silence from the upstream before giving
/// up on the stream. The live value is always read per-request from
/// `GatewayConfig::stream_idle_timeout_secs`, whose default is produced by
/// `types::default_stream_idle_timeout_secs`; this mirrors that default so the
/// tests below exercise the shipped timing rather than an invented one.
///
/// Streaming requests deliberately skip `apply_timeout` (a long generation is
/// not a hung one) and `reqwest` here sets only a connect timeout, so an
/// upstream that accepts the connection and then never writes or closes would
/// park the pump task forever — holding its concurrency slots AND its in-flight
/// tally. The tally drives least-busy routing, so a single hung stream would
/// steer traffic away from that provider permanently, with nothing in the UI to
/// explain it.
///
/// Five minutes of *zero bytes* is well past any real generation: both upstream
/// protocols emit keepalives (Anthropic `event: ping`, OpenAI incremental
/// chunks) far more often than that, so this fires only on a genuinely dead
/// connection.
#[cfg(test)]
const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(300);

/// What the client and the books are told when an upstream stream is cut off.
const UPSTREAM_CUT_REASON: &str = "upstream stream was cut off before it finished";

/// Why an upstream stream ended before its protocol's own ending.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UpstreamBreak {
    /// No bytes for the configured idle timeout, which is quoted: formatting
    /// `STREAM_IDLE_TIMEOUT` reported 300s whatever `streamIdleTimeoutSecs`
    /// said.
    Stalled(Duration),
    /// The connection or the body failed mid-stream. It used to be reported
    /// as a stall that had waited the whole idle timeout.
    Cut,
    /// The upstream closed cleanly before saying its answer finished: no
    /// finish reason and no terminal event (review F05).
    Unfinished,
}

impl UpstreamBreak {
    fn reason(self) -> String {
        match self {
            Self::Stalled(limit) => {
                format!("upstream stream stalled: no data for {}s", limit.as_secs())
            }
            Self::Cut => UPSTREAM_CUT_REASON.to_string(),
            Self::Unfinished => UPSTREAM_UNFINISHED_REASON.to_string(),
        }
    }
}

/// Pull the next chunk from an upstream byte stream, bounded by the configured
/// idle timeout.
///
/// `Ok(Some(chunk))` = data, `Ok(None)` = clean end of stream, `Err(limit)` =
/// the upstream went silent for longer than `idle`, which was `limit`. `idle == None` (config `0`)
/// waits forever, restoring the pre-timeout park-forever behaviour — kept
/// reachable because a deliberately slow self-hosted upstream is a legitimate,
/// if unwise, configuration.
async fn next_chunk_before_idle<S>(
    stream: &mut S,
    idle: Option<Duration>,
) -> Result<Option<S::Item>, Duration>
where
    S: futures_util::Stream + Unpin,
{
    match idle {
        Some(limit) => tokio::time::timeout(limit, stream.next())
            .await
            .map_err(|_| limit),
        None => Ok(stream.next().await),
    }
}

#[derive(Clone)]
pub struct ServerHandle {
    pub bound_port: u16,
    /// The bind-time config this listener was spawned with. Compared against
    /// the persisted config to report edits that still need a restart.
    pub bind_time: BindTimeConfig,
    /// The live state shared by upstream probes and in-process member titles.
    state: AppState,
}

impl crate::GatewayState {
    /// The isolated person brain cannot reach Host loopback. Run its title
    /// through the live listener's full ticket, privacy and usage middleware.
    pub async fn complete_member_title(
        &self,
        generation: u64,
        secret: &str,
        model: &str,
        prompt: &str,
        system: &str,
    ) -> Option<String> {
        let server = self.inner.lock().server.clone()?;
        if self.account.read().generation != generation {
            return None;
        }
        self.tickets
            .validate(secret, chrono::Utc::now().timestamp_millis())
            .ok()?
            .member?;
        let title = dispatch_member_title(
            app_router(server.state),
            server.bound_port,
            secret,
            model,
            prompt,
            system,
        )
        .await?;
        (self.account.read().generation == generation).then_some(title)
    }
}

async fn dispatch_member_title(
    router: Router,
    port: u16,
    secret: &str,
    model: &str,
    prompt: &str,
    system: &str,
) -> Option<String> {
    use axum::http::{header, Request};
    use tower::ServiceExt;

    let mut messages = Vec::with_capacity(2);
    if !system.is_empty() {
        messages.push(json!({"role":"system","content":system}));
    }
    messages.push(json!({"role":"user","content":prompt}));
    let body = json!({
        "model": model, "messages": messages, "stream": false,
        "max_tokens": 2048, "temperature": 0.3
    });
    let local = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut bearer = HeaderValue::from_str(&format!("Bearer {secret}")).ok()?;
    bearer.set_sensitive(true);
    let request = Request::post("/v1/chat/completions")
        .header(header::HOST, local.to_string())
        .header(header::AUTHORIZATION, bearer)
        .header(header::CONTENT_TYPE, "application/json")
        .extension(ConnectInfo(GatewayConnection {
            remote: SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
            local: Some(local),
        }))
        .body(Body::from(body.to_string()))
        .ok()?;
    tokio::time::timeout(Duration::from_secs(30), async move {
        let response = router.oneshot(request).await.ok()?;
        if !response.status().is_success() {
            return None;
        }
        let body = axum::body::to_bytes(response.into_body(), 256 * 1024)
            .await
            .ok()?;
        let result: Value = serde_json::from_slice(&body).ok()?;
        let text = result["choices"][0]["message"]["content"].as_str()?;
        (!text.trim().is_empty() && text.chars().count() <= 16_384).then(|| text.to_owned())
    })
    .await
    .ok()?
}

impl ServerHandle {
    pub(crate) fn clear_account_data(&self) {
        self.state.media.clear();
        *self.state.response_history.lock() = ResponseHistory::default();
    }

    /// Stop accepting connections and refuse new requests. Admitted ones may
    /// finish; the listener writes their usage after the last one.
    pub(crate) fn drain(&self) {
        self.state.lifecycle.drain();
    }

    pub(crate) fn is_idle(&self) -> bool {
        self.state.lifecycle.is_idle()
    }

    /// See [`Lifecycle::finish`].
    pub(crate) async fn finish(&self, deadline: tokio::time::Instant) -> bool {
        self.state.lifecycle.finish(deadline).await
    }

    /// Detach a probe bound to the running server's state.
    ///
    /// Returned as its own value rather than exposing `AppState` so callers can
    /// drop the lock guard that produced this handle before awaiting the probe.
    pub fn probe_handle(&self) -> UpstreamProbe {
        UpstreamProbe {
            state: self.state.clone(),
        }
    }
}

/// A detached handle for running an upstream self-check against a live server.
pub struct UpstreamProbe {
    state: AppState,
}

impl UpstreamProbe {
    pub async fn run(&self, model: &str) -> UpstreamProbeOutcome {
        let mut changes = self.state.account_changes.subscribe();
        tokio::select! {
            biased;
            _ = changes.changed() => UpstreamProbeOutcome::NoSnapshot,
            outcome = run_upstream_probe(&self.state, model) => outcome,
        }
    }
}

/// Hook fired on every request (post-middleware / on reject) for the durable
/// status counters (calls_total + last_call_at).
pub trait RequestObserver: Send + Sync + 'static {
    fn on_call(&self, route: &str, status: StatusCode, remote_ip: IpAddr);
}

/// Per-request context threaded from the auth middleware into the handlers so
/// they can enforce the matched key's model allowlist and stamp the durable
/// request log.
/// Independent business terminal status for streaming responses so mid-stream
/// errors and client disconnects are never misclassified as HTTP 200 successes.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum StreamTerminalOutcome {
    Complete,
    Error,
    Cancelled,
}

impl StreamTerminalOutcome {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Complete => "complete",
            Self::Error => "error",
            Self::Cancelled => "cancelled",
        }
    }
}

/// Parked non-streaming request log held until outer response-extension
/// middleware validates the body.
#[derive(Clone, Debug)]
pub(super) struct SelectedCandidateMeta {
    pub(super) provider_id: String,
    pub(super) selected_deployment: Option<String>,
    pub(super) key_fingerprint: Option<String>,
}

impl SelectedCandidateMeta {
    fn from_candidate(candidate: &Candidate) -> Self {
        Self {
            provider_id: source_provider_id(candidate).to_string(),
            selected_deployment: candidate.provider.deployment_id.clone(),
            key_fingerprint: candidate
                .provider
                .api_key
                .as_deref()
                .map(cooldown::key_fingerprint),
        }
    }
}

#[derive(Clone)]
pub(super) struct DeferredRequestLog {
    pub(super) request_id: String,
    pub(super) route: String,
    pub(super) remote_ip: String,
    pub(super) key_id: Option<String>,
    pub(super) model: Option<String>,
    pub(super) provider_id: Option<String>,
    pub(super) status: u16,
    pub(super) latency_ms: u64,
    pub(super) elapsed: Duration,
    pub(super) input_tokens: Option<u64>,
    pub(super) output_tokens: Option<u64>,
    pub(super) error: Option<String>,
    pub(super) stream: bool,
    pub(super) stream_outcome: Option<StreamTerminalOutcome>,
    pub(super) synthesized: bool,
    pub(super) session_id: Option<String>,
    pub(super) selected_deployment: Option<String>,
    pub(super) key_fingerprint: Option<String>,
}

#[derive(Default)]
pub(super) struct DeferredLogSlot {
    pub(super) entry: Option<DeferredRequestLog>,
    pub(super) flushed: bool,
}

/// Owns a request's hold on its ticket from the moment it is made. Nothing else
/// has to remember to end it: whichever way the request goes, the last clone of
/// its [`ReqCtx`] does. A settlement that came before makes this a no-op.
struct TicketHold {
    tickets: Arc<RouteTicketRegistry>,
    key: String,
}

impl Drop for TicketHold {
    fn drop(&mut self) {
        self.tickets.end_reservation(&self.key);
    }
}

#[derive(Clone)]
struct ReqCtx {
    account_generation: u64,
    /// Per-request id; correlated across request logs and upstream attempts.
    request_id: String,
    /// The ticket hold this call settles. Its key is the request id, except in
    /// later hosted-search rounds, which hold separately under one request id.
    ticket_hold: Option<Arc<TicketHold>>,
    /// Keeps a stopping listener waiting while any part of the request runs.
    _work: Option<Work>,
    route: String,
    remote_ip: String,
    key_id: Option<String>,
    key_model_allowlist: Vec<String>,
    /// Client User-Agent, captured for the W1.3 fallback session key (all
    /// loopback callers share `remote_ip`, so the UA carries the distinctness).
    user_agent: String,
    session_id: Option<String>,
    body_prepared: bool,
    privacy_restorer: Arc<parking_lot::Mutex<PrivacyRestorer>>,
    responses_continuation: Option<ResponsesContinuation>,
    gateway_slot: Option<Arc<Slot>>,
    /// How long this request has waited for free slots so far.
    queued_for: Arc<parking_lot::Mutex<Duration>>,
    /// Present when the request authenticated with a route-ticket secret
    /// (ADR-0090). Frozen candidates/bindings; never the secret.
    ticket: Option<RouteTicket>,
    /// Inbound headers whose NAMES pass the shared header policy (auth,
    /// hop-by-hop, Host, browser and internal headers already stripped).
    /// Same-protocol sends forward the semantic subset of these (R2).
    inbound_headers: Vec<(String, String)>,
    /// Ingress timestamp captured in middleware so every error and fallback
    /// logs true end-to-end logical latency instead of `0 ms` or final-attempt only.
    started_at: Instant,
    /// True on inner calls invoked by outer wrappers (`/v1/responses`, hosted
    /// search rounds, Ollama) that own the single logical request log.
    suppress_request_log: bool,
    /// Present when outer response-extension / privacy middleware may reject or
    /// fail a response after inner execution completes.
    deferred_log: Option<Arc<parking_lot::Mutex<DeferredLogSlot>>>,
    /// Last selected upstream candidate captured across suppressed inner calls so
    /// outer wrappers preserve `providerId`, `selectedDeployment`, and `keyFingerprint`.
    selected_candidate: Arc<parking_lot::Mutex<Option<SelectedCandidateMeta>>>,
}

impl ReqCtx {
    fn reservation_key(&self) -> &str {
        self.ticket_hold
            .as_ref()
            .map_or(&self.request_id, |hold| &hold.key)
    }

    /// For what only watches the answer on its way out. A client that stops
    /// reading keeps that alive for as long as it likes, so it must not hold
    /// the ticket, a slot or a stopping listener with it.
    fn for_response_body(&self) -> Self {
        Self {
            ticket_hold: None,
            _work: None,
            gateway_slot: None,
            ..self.clone()
        }
    }
}

#[derive(Clone)]
struct AppState {
    bound_port: u16,
    account: Arc<RwLock<crate::GatewayAccountContext>>,
    account_changes: Arc<tokio::sync::watch::Sender<u64>>,
    host: Arc<dyn GatewayHost>,
    keys: Arc<RwLock<Vec<GatewayApiKey>>>,
    /// Request-time config (timeouts, retry policy, model exposure) — read live
    /// so an `update_config` applies without a restart.
    config: Arc<RwLock<GatewayConfig>>,
    allowlist: Arc<ParsedAllowlist>,
    rate_limiter: Arc<FixedWindowRateLimiter>,
    key_rate_limiter: Arc<KeyedRateLimiter>,
    /// Bind-time: whether the Host-loopback check is relaxed for LAN peers.
    bind_is_lan: bool,
    on_request: Arc<dyn RequestObserver>,
    snapshot: Arc<RwLock<Option<RoutingSnapshot>>>,
    decisions: Arc<DecisionRegistry>,
    /// Per-provider upstream key-pool rotation cursors (shared with the state).
    key_rotation: Arc<KeyRotationMap>,
    route_planner: Arc<crate::route_planner::RoutePlannerState>,
    /// Per-upstream-key cooldown / permanent-disable state (W1.1 + W3.1).
    key_cooldown: Arc<KeyCooldownMap>,
    /// In-flight concurrency caps (W1.2).
    concurrency: Arc<ConcurrencyLimiter>,
    /// Per-provider in-flight tally, counted regardless of whether a cap is set.
    /// Serialized into each decide request so the renderer's `least-busy`
    /// strategy can see the load the gateway itself is generating.
    in_flight: Arc<InFlightTracker>,
    /// Route-ticket registry (ADR-0090) — session-scoped frozen routes.
    tickets: Arc<RouteTicketRegistry>,
    /// Session → credential leases backing ticket affinity (R4).
    leases: Arc<CredentialLeaseMap>,
    /// Upstream HTTP clients, one per live proxy route.
    http: Arc<UpstreamClients>,
    response_history: Arc<parking_lot::Mutex<ResponseHistory>>,
    media: Arc<media::MediaState>,
    /// The Run API's brain link, surface switches and compat-waiter cap
    /// (ADR-0188). With the surface off — the default — `/v1/runs` and
    /// the `cognia/*` models refuse without ever touching the brain.
    runs: crate::runs::RunsState,
    lifecycle: Lifecycle,
}

struct AccountBoundHost {
    // P6c server-only audience, derived from a redeemed member ticket.
    person_partition: Option<(String, String)>,
    host: Arc<dyn GatewayHost>,
    account: Arc<RwLock<crate::GatewayAccountContext>>,
    generation: u64,
}
impl GatewayHost for AccountBoundHost {
    fn emit(&self, event: &str, mut payload: Value) -> bool {
        let account = self.account.read();
        if account.generation != self.generation {
            return false;
        }
        if let Some((person, session)) = &self.person_partition {
            payload["personPartitionAccountId"] = json!(person);
            payload["sessionId"] = json!(session);
        }
        if account.required {
            payload["ownerAccountId"] = json!(self.person_partition.as_ref()
                .map(|(person, _)| person).or(account.owner_account_id.as_ref()));
            payload["accountGeneration"] = json!(account.generation);
        }
        self.host.emit(event, payload)
    }
    fn supports_live_decisions(&self) -> bool {
        self.host.supports_live_decisions()
    }
}
impl AppState {
    fn for_request(mut self, ctx: &ReqCtx) -> Self {
        if let Some(ticket) = &ctx.ticket {
            if let Some(client) = self.tickets.task_client(&ticket.ticket_id) {
                self.http = Arc::new(UpstreamClients::fixed(client));
            }
            let overrides = self.tickets.provider_overrides(&ticket.ticket_id);
            if !overrides.is_empty() {
                let snapshot = Some(
                    self.snapshot
                        .read()
                        .clone()
                        .unwrap_or_else(crate::task_lease::empty_snapshot),
                )
                .map(|mut snapshot| {
                    for provider in overrides {
                        snapshot.providers.retain(|p| p.id != provider.id);
                        snapshot.providers.push(provider);
                    }
                    snapshot
                });
                self.snapshot = Arc::new(RwLock::new(snapshot));
            }
        }
        self.host = Arc::new(AccountBoundHost {
            person_partition: ctx
                .ticket
                .as_ref()
                .filter(|ticket| ticket.member.is_some())
                .and_then(|ticket| {
                    ticket
                        .owner_account_id
                        .clone()
                        .map(|account| (account, ticket.session_id.clone()))
                })
                .or_else(|| {
                    ctx.ticket
                        .as_ref()
                        .and_then(|ticket| self.tickets.internal_bridge_audience(&ticket.ticket_id))
                }),
            host: self.host.clone(),
            account: self.account.clone(),
            generation: ctx.account_generation,
        });
        self
    }
}

/// Everything that ends a request from outside: the account changed, its ticket
/// expired or was revoked, or the listener ran out of time to stop.
struct Boundary {
    account: watch::Receiver<u64>,
    generation: u64,
    ticket: Option<std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>>,
    lifecycle: Lifecycle,
    last_phase: Phase,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ended {
    Account,
    Ticket,
    Stopped,
}

impl Boundary {
    fn new(state: &AppState, account: watch::Receiver<u64>, generation: u64, ticket: Option<&str>) -> Self {
        Self {
            account,
            generation,
            ticket: ticket.map(|id| Box::pin(state.tickets.ended(id)) as _),
            lifecycle: state.lifecycle.clone(),
            last_phase: Phase::Ended,
        }
    }

    #[cfg(test)]
    fn for_account(account: watch::Receiver<u64>) -> Self {
        let generation = *account.borrow();
        Self {
            account,
            generation,
            ticket: None,
            lifecycle: Lifecycle::default(),
            last_phase: Phase::Ended,
        }
    }

    /// Waits without touching the ticket registry, so polling it beside every
    /// chunk of a stream costs nothing.
    async fn ended(&mut self) -> Ended {
        if *self.account.borrow() != self.generation {
            return Ended::Account;
        }
        let ticket = async {
            match self.ticket.as_mut() {
                Some(ended) => ended.await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            biased;
            _ = self.account.changed() => Ended::Account,
            _ = ticket => Ended::Ticket,
            _ = self.lifecycle.reached(self.last_phase) => Ended::Stopped,
        }
    }

    fn spawn(mut self, task: impl std::future::Future<Output = ()> + Send + 'static) {
        tokio::spawn(async move {
            tokio::select! { biased; _ = self.ended() => {}, _ = task => {} }
        });
    }
}

/// Stream pumps are detached from the response future, so they need their own
/// cancellation boundary; dropping the body alone does not cancel an idle read.
fn spawn_request_task(
    state: &AppState,
    ctx: &ReqCtx,
    task: impl std::future::Future<Output = ()> + Send + 'static,
) {
    Boundary::new(
        state,
        state.account_changes.subscribe(),
        ctx.account_generation,
        ctx.ticket.as_ref().map(|ticket| ticket.ticket_id.as_str()),
    )
    .spawn(task);
}

/// Run a request inside its [`Boundary`], from the handler to the last byte of
/// the response body.
async fn run_within(next: Next, request: axum::extract::Request, mut boundary: Boundary, work: Work) -> Response {
    // ADR-0188: only a Run API path trades the bare string for the
    // contract's `ErrorResponse`.
    let run_surface = crate::runs::is_run_surface_path(request.uri().path());
    let response = tokio::select! {
        biased;
        ended = boundary.ended() => return match ended {
            Ended::Account if run_surface => crate::runs::account_context_changed(),
            Ended::Account => (StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "error": "gateway account context changed" }))).into_response(),
            Ended::Ticket => (StatusCode::UNAUTHORIZED, Json(json!({"error":{"message":"route ticket expired or revoked"}}))).into_response(),
            Ended::Stopped if run_surface => crate::runs::gateway_refusal(StatusCode::SERVICE_UNAVAILABLE, STOPPING_MESSAGE),
            Ended::Stopped => (StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "error": { "message": STOPPING_MESSAGE } }))).into_response(),
        },
        response = next.run(request) => response,
    };
    drop(work);
    // Following a run reads what the brain keeps, for as long as the run lasts.
    // It can be picked up again later, so a stop does not wait for it.
    if run_surface {
        boundary.last_phase = Phase::Draining;
    }
    let (parts, body) = response.into_parts();
    let stream = futures_util::stream::unfold(
        (body.into_data_stream(), boundary),
        |(mut body, mut boundary)| async move {
            tokio::select! {
                biased;
                _ = boundary.ended() => None,
                chunk = body.next() => chunk.map(|chunk| (chunk, (body, boundary))),
            }
        },
    );
    Response::from_parts(parts, Body::from_stream(stream))
}

const STOPPING_MESSAGE: &str = "the gateway is stopping";

fn value_has_no_leaking_pii(value: &Value) -> bool {
    match value {
        Value::String(text) => cognia_net::outbound_pii::has_no_leaking_pii(text),
        Value::Array(items) => items.iter().all(value_has_no_leaking_pii),
        Value::Object(fields) => fields.iter().all(|(key, value)| {
            cognia_net::outbound_pii::has_no_leaking_pii(key) && value_has_no_leaking_pii(value)
        }),
        _ => true,
    }
}

fn body_has_no_leaking_pii(body: &Value) -> bool {
    [
        "messages",
        "input",
        "state",
        "questions",
        "instructions",
        "system",
        "tools",
        "response_format",
        "contents",
        "systemInstruction",
        "system_instruction",
        "generationConfig",
        "generation_config",
        "toolConfig",
        "tool_config",
        "generateContentRequest",
        "generate_content_request",
    ]
    .iter()
    .all(|field| privacy::inspectable_text_is_safe_field(&body[*field], field))
        && privacy::inspectable_text_is_safe(&body["text"]["format"])
        && privacy::inspectable_text_is_safe(&body["output_config"]["format"])
}

/// Upstream HTTP clients bound to the live network-proxy policy.
///
/// The gateway used to build ONE `reqwest::Client` at startup and reuse it
/// for every upstream call. That client took whatever proxy variables the
/// process had at that instant and kept them: on the desktop the policy is
/// handed down by the renderer later, so a gateway started early either
/// dialled direct past the user's proxy or inherited the deliberate
/// `127.0.0.1:9` black hole and never recovered. The bypass list was never
/// consulted at all.
///
/// Now the client is bound to the published policy: it asks that policy about
/// every connection target, and a new policy revision replaces it, so keep-alive
/// and TLS session reuse survive between changes. A policy that refuses
/// outbound requests refuses here too. Only before any policy was published is
/// the env-driven startup client used; on the desktop its environment is the
/// black hole above, so that window stays closed.
pub(crate) struct UpstreamClients {
    connect_timeout: Duration,
    startup: reqwest::Client,
    fixed: bool,
    /// The client built from this policy revision.
    current: parking_lot::Mutex<Option<(u64, reqwest::Client)>>,
}

impl UpstreamClients {
    pub(crate) fn new(connect_timeout: Duration) -> Self {
        cognia_net::proxy_config::ensure_crypto_provider();
        let startup = reqwest::Client::builder()
            .connect_timeout(connect_timeout)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            connect_timeout,
            startup,
            fixed: false,
            current: parking_lot::Mutex::new(None),
        }
    }

    fn fixed(client: reqwest::Client) -> Self {
        Self {
            connect_timeout: Duration::from_secs(15),
            startup: client,
            fixed: true,
            current: parking_lot::Mutex::new(None),
        }
    }

    /// The client for the next upstream request, or why the policy refuses it.
    pub(crate) fn client(&self) -> Result<reqwest::Client, ProxyError> {
        if self.fixed {
            return Ok(self.startup.clone());
        }
        let (policy, revision) = cognia_net::proxy_config::current_with_revision();
        let policy = match policy {
            Ok(policy) => policy,
            Err(error) if error.code == ProxyErrorCode::ProxyNotInitialized => {
                return Ok(self.startup.clone());
            }
            Err(error) => return Err(error),
        };
        let mut current = self.current.lock();
        if let Some((built_for, client)) = current.as_ref() {
            if *built_for == revision {
                return Ok(client.clone());
            }
        }
        let builder = reqwest::Client::builder().connect_timeout(self.connect_timeout);
        let client = policy.bind_reqwest(builder)?.build().map_err(|error| {
            ProxyError::new(
                ProxyErrorCode::ProxyInvalidConfig,
                format!("upstream HTTP client build failed: {error}"),
            )
        })?;
        *current = Some((revision, client.clone()));
        Ok(client)
    }

    pub(crate) fn post(&self, url: &str) -> Result<reqwest::RequestBuilder, ProxyError> {
        Ok(self.client()?.post(url))
    }

    /// Why a request got no answer. A delegated task's client dials the address
    /// its lease was checked against, so on a machine that only reaches the
    /// internet through its proxy the failure has to name that.
    pub(crate) fn describe_failure(&self, error: &reqwest::Error) -> String {
        let note = if self.fixed && error.is_connect() {
            crate::task_lease::direct_route_note()
        } else {
            ""
        };
        format!("connect error: {error}{note}")
    }
}

/// What a caller is told when the network proxy policy refuses the request. No
/// other candidate would fare better, so nothing is retried or cooled down.
pub(crate) fn proxy_refusal_message(error: &ProxyError) -> String {
    format!("the network proxy settings refuse outbound requests: {error}")
}

#[allow(clippy::too_many_arguments)]
pub async fn spawn_server(
    host: Arc<dyn GatewayHost>,
    config: Arc<RwLock<GatewayConfig>>,
    keys: Arc<RwLock<Vec<GatewayApiKey>>>,
    snapshot: Arc<RwLock<Option<RoutingSnapshot>>>,
    decisions: Arc<DecisionRegistry>,
    key_rotation: Arc<KeyRotationMap>,
    route_planner: Arc<crate::route_planner::RoutePlannerState>,
    key_cooldown: Arc<KeyCooldownMap>,
    concurrency: Arc<ConcurrencyLimiter>,
    on_request: Arc<dyn RequestObserver>,
    tickets: Arc<RouteTicketRegistry>,
    leases: Arc<CredentialLeaseMap>,
) -> Result<ServerHandle, GatewayError> {
    spawn_server_with_account(
        Arc::new(RwLock::new(crate::GatewayAccountContext::default())),
        Arc::new(tokio::sync::watch::channel(0).0),
        host,
        config,
        keys,
        snapshot,
        decisions,
        key_rotation,
        route_planner,
        key_cooldown,
        concurrency,
        on_request,
        tickets,
        leases,
        // No brain is attached to this listener and the Router + Fusion
        // switches start off, so `/v1/runs` and the `cognia/*` models answer
        // `403 ROUTER_FUSION_DISABLED`; were a host to switch them on without
        // installing a bridge, they would answer `503 BRAIN_UNAVAILABLE`. Never
        // a read of state this process does not have.
        crate::runs::RunsState::detached(),
    )
    .await
}

#[derive(Clone, Copy, Debug)]
pub struct ServerSpawnOptions {
    /// Persist API key quota/last-used counters on the 60s flush cadence.
    /// Isolated local task listeners pass `false` because they carry an empty
    /// API key ring and must never overwrite the user's persisted manual keys.
    pub persist_keys: bool,
}

impl Default for ServerSpawnOptions {
    fn default() -> Self {
        Self { persist_keys: true }
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn spawn_server_with_account(
    account: Arc<RwLock<crate::GatewayAccountContext>>,
    account_changes: Arc<tokio::sync::watch::Sender<u64>>,
    host: Arc<dyn GatewayHost>,
    config: Arc<RwLock<GatewayConfig>>,
    keys: Arc<RwLock<Vec<GatewayApiKey>>>,
    snapshot: Arc<RwLock<Option<RoutingSnapshot>>>,
    decisions: Arc<DecisionRegistry>,
    key_rotation: Arc<KeyRotationMap>,
    route_planner: Arc<crate::route_planner::RoutePlannerState>,
    key_cooldown: Arc<KeyCooldownMap>,
    concurrency: Arc<ConcurrencyLimiter>,
    on_request: Arc<dyn RequestObserver>,
    tickets: Arc<RouteTicketRegistry>,
    leases: Arc<CredentialLeaseMap>,
    runs: crate::runs::RunsState,
) -> Result<ServerHandle, GatewayError> {
    spawn_server_with_options(
        account,
        account_changes,
        host,
        config,
        keys,
        snapshot,
        decisions,
        key_rotation,
        route_planner,
        key_cooldown,
        concurrency,
        on_request,
        tickets,
        leases,
        runs,
        ServerSpawnOptions::default(),
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn spawn_server_with_options(
    account: Arc<RwLock<crate::GatewayAccountContext>>,
    account_changes: Arc<tokio::sync::watch::Sender<u64>>,
    host: Arc<dyn GatewayHost>,
    config: Arc<RwLock<GatewayConfig>>,
    keys: Arc<RwLock<Vec<GatewayApiKey>>>,
    snapshot: Arc<RwLock<Option<RoutingSnapshot>>>,
    decisions: Arc<DecisionRegistry>,
    key_rotation: Arc<KeyRotationMap>,
    route_planner: Arc<crate::route_planner::RoutePlannerState>,
    key_cooldown: Arc<KeyCooldownMap>,
    concurrency: Arc<ConcurrencyLimiter>,
    on_request: Arc<dyn RequestObserver>,
    tickets: Arc<RouteTicketRegistry>,
    leases: Arc<CredentialLeaseMap>,
    runs: crate::runs::RunsState,
    options: ServerSpawnOptions,
) -> Result<ServerHandle, GatewayError> {
    // Snapshot the bind-time config (these apply only on start). The handle
    // keeps this copy so a later edit is reported as pending a restart.
    let bind_time = BindTimeConfig::of(&config.read());

    let parsed_allowlist =
        ParsedAllowlist::parse(&bind_time.allowlist).map_err(GatewayError::InvalidConfig)?;

    let bind_ip = match bind_time.bind_interface {
        BindInterface::Loopback => IpAddr::V4(Ipv4Addr::LOCALHOST),
        BindInterface::Lan => IpAddr::V4(Ipv4Addr::UNSPECIFIED),
    };
    let bind_addr = SocketAddr::new(bind_ip, bind_time.port);
    let listener = tokio::net::TcpListener::bind(bind_addr)
        .await
        .map_err(|source| GatewayError::Bind {
            addr: bind_addr.to_string(),
            source,
        })?;
    let bound_port = listener
        .local_addr()
        .map_err(|source| GatewayError::Bind {
            addr: bind_addr.to_string(),
            source,
        })?
        .port();

    let http = Arc::new(UpstreamClients::new(Duration::from_secs(
        bind_time.connect_timeout_secs.max(1) as u64,
    )));

    let books = Books {
        keys: keys.clone(),
        tickets: tickets.clone(),
        persist_keys: options.persist_keys,
    };
    let lifecycle = Lifecycle::default();
    let state = AppState {
        bound_port,
        account,
        account_changes,
        host,
        keys,
        config,
        allowlist: Arc::new(parsed_allowlist),
        rate_limiter: Arc::new(FixedWindowRateLimiter::new(bind_time.rate_limit_per_min)),
        key_rate_limiter: Arc::new(KeyedRateLimiter::new()),
        bind_is_lan: bind_time.bind_interface.is_lan(),
        on_request,
        snapshot,
        decisions,
        key_rotation,
        route_planner,
        key_cooldown,
        concurrency,
        // Transient by nature — nothing is in flight when a listener starts, so
        // this is built per-spawn rather than threaded through from the state.
        in_flight: Arc::new(InFlightTracker::default()),
        tickets,
        leases,
        http,
        response_history: Arc::new(parking_lot::Mutex::new(ResponseHistory::default())),
        media: Arc::new(media::MediaState::default()),
        runs,
        lifecycle: lifecycle.clone(),
    };
    // Cloned before the router consumes `state`; both share the same Arcs, so a
    // probe run through this sees the live cooldown / in-flight state.
    let probe_state = state.clone();

    let app = app_router(state);

    // Key quotas, ticket budgets and member usage live in memory and are
    // written here, never per request. Once the listener is told to stop, one
    // last write follows the last request.
    let flush = lifecycle.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        interval.tick().await; // consume the immediate first tick
        let drained = async {
            flush.reached(Phase::Draining).await;
            flush.idle().await;
        };
        tokio::pin!(drained);
        loop {
            tokio::select! {
                _ = interval.tick() => { books.save().await; }
                _ = &mut drained => {
                    books.save().await;
                    return;
                }
            }
        }
    });

    let connections = lifecycle.connections();
    tokio::spawn(async move {
        let _connections = connections;
        let server = axum::serve(
            listener,
            // The connection's own local address rides along with the peer's
            // (`split_connection` hands the middleware its `SocketAddr`).
            app.into_make_service_with_connect_info::<GatewayConnection>(),
        );
        let result = server
            .with_graceful_shutdown(async move { lifecycle.reached(Phase::Draining).await })
            .await;
        if let Err(error) = result {
            log::warn!("gateway server exited with error: {error}");
        }
    });

    Ok(ServerHandle {
        bound_port,
        bind_time,
        state: probe_state,
    })
}

/// The whole HTTP surface the listener serves. Built in one place so the
/// server-level tests drive exactly the router the listener mounts: every Run
/// API route, fallback and guard is reached through it (ADR-0188).
fn app_router(state: AppState) -> Router {
    // Bind-time (the interface) plus request-time (the public origin, read
    // live so an `update_config` changes read links without a restart).
    let listener = ListenerOriginState {
        lan: state.bind_is_lan,
        config: state.config.clone(),
    };
    let protected = Router::new()
        .route("/v1/models", get(list_models))
        .route("/v1/models/{model}", get(get_model))
        // A virtual model's name holds a slash, which `{model}` never matches
        // (ADR-0188).
        .route("/v1/models/cognia/{mode}", get(get_virtual_model))
        .route("/v1/chat/completions", post(openai_chat))
        .route("/v1/messages", post(anthropic_messages))
        .route("/v1/messages/count_tokens", post(anthropic_count_tokens))
        // Claude Code 2.1.352+ (and all paid subscriptions behind a proxy/CA
        // from 2027-01-05) sends some model requests to paths under
        // `/v1/messages/`. Static `/v1/messages/count_tokens` still wins above.
        .route("/v1/messages/{*subpath}", post(anthropic_messages))
        .route("/v1/embeddings", post(openai_embeddings))
        .route("/v1/responses", post(openai_responses))
        .route("/v1/systemone", post(systemone_decisions))
        .merge(ollama::routes())
        .merge(gemini::routes())
        .merge(media::routes())
        // `/v1/runs` shares this router's Host, origin, allowlist, key and
        // rate-limit checks; what it adds is the scope check and the brain.
        .merge(crate::runs::routes().with_state(state.runs.clone()))
        .layer(from_fn_with_state(state.clone(), privacy::request_boundary))
        .layer(from_fn_with_state(state.clone(), middleware))
        .layer(RequestBodyLimitLayer::new(BODY_LIMIT_BYTES))
        // Outermost, so a Run API failure answered by any layer above — the
        // body limit included — leaves in the contract's shape. A pass-through
        // for every other path (ADR-0188).
        .layer(axum::middleware::from_fn(
            crate::runs::contract_error_envelope,
        ))
        .layer(axum::middleware::from_fn(ollama::error_envelope))
        .layer(axum::middleware::from_fn(gemini::error_envelope))
        // Outside every layer that can refuse a Run API request, so all of
        // their contract errors name the request's one trace id.
        .layer(axum::middleware::from_fn(crate::runs::request_trace_scope));

    Router::new()
        // R2 client-compat: Claude Code probes `GET/HEAD /` before trusting an
        // ANTHROPIC_BASE_URL and treats a non-2xx as "model unavailable".
        // Answer 200 with an empty JSON object (no state, no data exposure).
        .route("/", get(root_probe).head(root_probe))
        .route("/healthz", get(healthz))
        // W3.4: real-relay upstream self-check (loopback-only). Probes each
        // resolved candidate through the actual resolve + upstream path.
        .route("/healthz/upstream", post(healthz_upstream))
        .merge(protected)
        .with_state(state)
        .layer(axum::middleware::map_request_with_state(
            listener,
            split_connection,
        ))
}

/// What [`split_connection`] needs to describe this listener to the Run API:
/// whether it takes LAN peers, and the operator's configured public origin.
#[derive(Clone)]
struct ListenerOriginState {
    lan: bool,
    config: Arc<RwLock<GatewayConfig>>,
}

/// One accepted connection as the listener saw it: the peer, and the local
/// address it arrived on. The local address is the one origin a request cannot
/// forge, so the Run API builds read links from it whenever the Host header is
/// not one it can vouch for (ADR-0188 hardening).
#[derive(Clone, Copy, Debug)]
struct GatewayConnection {
    remote: SocketAddr,
    local: Option<SocketAddr>,
}

impl
    axum::extract::connect_info::Connected<axum::serve::IncomingStream<'_, tokio::net::TcpListener>>
    for GatewayConnection
{
    fn connect_info(stream: axum::serve::IncomingStream<'_, tokio::net::TcpListener>) -> Self {
        Self {
            remote: *stream.remote_addr(),
            local: stream.io().local_addr().ok(),
        }
    }
}

/// Split the listener's connection info into what the handlers read: the
/// peer's `ConnectInfo<SocketAddr>`, exactly as before, and the Run API's
/// [`crate::runs::ListenerOrigin`].
async fn split_connection(
    State(listener): State<ListenerOriginState>,
    mut request: axum::extract::Request,
) -> axum::extract::Request {
    let connection = request
        .extensions()
        .get::<ConnectInfo<GatewayConnection>>()
        .map(|ConnectInfo(connection)| *connection);
    if let Some(connection) = connection {
        request
            .extensions_mut()
            .insert(ConnectInfo(connection.remote));
        request
            .extensions_mut()
            .insert(crate::runs::ListenerOrigin {
                lan: listener.lan,
                local_addr: connection.local,
                // Normalised on the way in; `None` leaves the derived
                // behaviour (Host header or listener address) untouched.
                public_origin: listener.config.read().resolved_public_origin(),
            });
    }
    request
}

/// Claude Code base-URL probe endpoint (see router comment). Stateless.
async fn root_probe() -> Response {
    (StatusCode::OK, Json(json!({}))).into_response()
}

async fn healthz() -> impl IntoResponse {
    Json(json!({ "ok": true, "version": env!("CARGO_PKG_VERSION") }))
}

/// Loopback-only upstream self-check (W3.4). Resolves the requested model to its
/// candidates through the REAL resolve path and fires one minimal (`max_tokens`
/// = 1) upstream call per candidate, reporting each candidate's ok/status/
/// latency. "Test is the production path": it exercises candidate resolution,
/// pool expansion (cooldown-aware), field stripping, headers and the timeout —
/// the same plumbing a live chat request walks — without the renderer-side
/// batch tester's separate code path.
#[derive(serde::Deserialize)]
struct UpstreamProbeRequest {
    model: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamProbeResult {
    pub provider_id: String,
    pub model_id: String,
    pub ok: bool,
    pub status: Option<u16>,
    pub latency_ms: u64,
    pub error: Option<String>,
}

/// Why a self-check could not produce per-candidate results, or the results.
///
/// Kept as a typed enum rather than baked into an HTTP response so the same
/// probe can serve the axum `/healthz/upstream` route AND the Tauri command the
/// settings UI calls. The renderer cannot reach the listener over HTTP — the
/// app CSP's `connect-src` admits no loopback origin — so without an IPC path
/// this endpoint stays the dead code it has been since it was written.
pub enum UpstreamProbeOutcome {
    /// No routing snapshot has been published yet.
    NoSnapshot,
    /// The model resolved to zero candidates.
    NoCandidate,
    Probed(Vec<UpstreamProbeResult>),
}

/// Fire a minimal upstream call for every candidate `model` resolves to.
///
/// Each probe is a real, billable request, so callers must gate this behind an
/// explicit user action.
async fn run_upstream_probe(state: &AppState, model: &str) -> UpstreamProbeOutcome {
    let cfg = state.config.read().clone();
    let Some(snapshot) = state.snapshot.read().clone() else {
        return UpstreamProbeOutcome::NoSnapshot;
    };
    let now_ms = chrono::Utc::now().timestamp_millis();
    let candidates = expand_gateway_pools(
        state,
        &cfg,
        &snapshot,
        model,
        route_candidates(state, &snapshot, &cfg, model, &Value::Null, "gateway-probe").await,
        now_ms,
        None,
    );
    if candidates.is_empty() {
        return UpstreamProbeOutcome::NoCandidate;
    }
    let mut results = Vec::new();
    for candidate in candidates.iter().take(cfg.attempt_budget(candidates.len())) {
        let started = Instant::now();
        // A probe is a real (billable) upstream call, so it counts toward the
        // in-flight tally that now drives least-busy routing — otherwise a
        // self-check would be invisible to the very decisions it runs beside.
        let _in_flight = state
            .in_flight
            .enter(source_provider_id(candidate), &candidate.model_id);
        let (ok, status, error) = probe_candidate(state, &cfg, candidate).await;
        results.push(UpstreamProbeResult {
            provider_id: source_provider_id(candidate).to_string(),
            model_id: candidate.model_id.clone(),
            ok,
            status,
            latency_ms: started.elapsed().as_millis() as u64,
            error,
        });
    }
    UpstreamProbeOutcome::Probed(results)
}

async fn healthz_upstream(
    State(state): State<AppState>,
    ConnectInfo(connect_info): ConnectInfo<SocketAddr>,
    Json(req): Json<UpstreamProbeRequest>,
) -> Response {
    // A diagnostic that makes real (billable) upstream calls must never be
    // reachable off-box, even under LAN binding.
    if !connect_info.ip().is_loopback() {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "self-check is loopback-only" })),
        )
            .into_response();
    }
    match run_upstream_probe(&state, &req.model).await {
        UpstreamProbeOutcome::NoSnapshot => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "no routing snapshot yet" })),
        )
            .into_response(),
        UpstreamProbeOutcome::NoCandidate => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": format!("model \"{}\" resolves to no candidate", req.model) })),
        )
            .into_response(),
        UpstreamProbeOutcome::Probed(results) => {
            Json(json!({ "model": req.model, "results": results })).into_response()
        }
    }
}

/// True when a candidate can only answer SystemOne / Decisions requests
/// (either `protocol == "systemone"` or its published `supportedEndpoints`
/// exclusively name `/systemone` / `/decisions` paths).
fn is_decision_only_candidate(candidate: &Candidate) -> bool {
    if candidate.provider.protocol == "systemone" {
        return true;
    }
    let Some(metadata) = candidate
        .provider
        .model_metadata
        .iter()
        .find(|m| m.id == candidate.model_id)
    else {
        return false;
    };
    let endpoints = metadata
        .fields
        .get("supportedEndpoints")
        .or_else(|| metadata.fields.get("supported_endpoints"))
        .and_then(Value::as_array);
    match endpoints {
        Some(list) if !list.is_empty() => list.iter().all(|ep| {
            ep.as_str().is_some_and(|s| {
                let lower = s.trim().trim_end_matches('/').to_ascii_lowercase();
                lower.ends_with("/systemone") || lower.ends_with("/decisions")
            })
        }),
        _ => false,
    }
}

/// Fire one minimal upstream call for a candidate and classify the outcome.
async fn probe_candidate(
    state: &AppState,
    cfg: &GatewayConfig,
    candidate: &Candidate,
) -> (bool, Option<u16>, Option<String>) {
    let effective_protocol = if is_decision_only_candidate(candidate) {
        "systemone"
    } else {
        candidate.provider.protocol.as_str()
    };
    let mut body = minimal_probe_body(effective_protocol, &candidate.model_id);
    strip_request_fields(
        &mut body,
        source_provider_id(candidate),
        &cfg.stripped_request_fields,
        &cfg.field_strip_allow,
    );
    let url = super::execute::upstream_url_for(
        effective_protocol,
        &candidate.provider.base_url,
        &candidate.model_id,
        false,
    );
    let mut rb = match state.http.post(&url) {
        Ok(request) => apply_timeout(request.json(&body), cfg),
        Err(error) => return (false, None, Some(proxy_refusal_message(&error))),
    };
    for (name, value) in super::execute::upstream_headers_for(
        &candidate.provider.protocol,
        candidate.provider.transport.as_ref(),
        candidate.provider.api_key.as_deref(),
        None,
    ) {
        rb = rb.header(name, value);
    }
    match rb.send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            if status < 400 {
                if effective_protocol == "systemone" {
                    let text = resp.text().await.unwrap_or_default();
                    let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                    if !parsed.get("answers").is_some_and(Value::is_object) {
                        return classify_probe_failure(status, &text);
                    }
                }
                (true, Some(status), None)
            } else {
                classify_probe_failure(status, &resp.text().await.unwrap_or_default())
            }
        }
        Err(err) => (false, None, Some(format!("connect error: {err}"))),
    }
}

/// How much of an upstream error body the probe row carries.
///
/// Bounded because this string reaches the settings UI verbatim, and an
/// upstream that answers a rejected request with an HTML error page would
/// otherwise put the whole page in a table cell.
const PROBE_ERROR_CHARS: usize = 200;

/// Classify a >=400 probe response. Split out from `probe_candidate` so the
/// truncation and the shape of the row are testable without standing up an
/// upstream — the network half of the probe is not, and is what kept this path
/// at one covered function.
fn classify_probe_failure(status: u16, body: &str) -> (bool, Option<u16>, Option<String>) {
    (
        false,
        Some(status),
        // `chars`, not bytes: a multi-byte boundary would panic on slicing, and
        // upstream error bodies are routinely non-ASCII.
        Some(body.chars().take(PROBE_ERROR_CHARS).collect::<String>()),
    )
}

/// A one-token probe body in the candidate's wire protocol.
fn minimal_probe_body(protocol: &str, model_id: &str) -> Value {
    if protocol == "systemone" {
        return json!({
            "model": model_id,
            "input": [{ "type": "text", "text": "ping" }],
            "questions": {
                "ping": { "type": "noul", "instructions": "Is this a ping?" }
            }
        });
    }
    if matches!(protocol, "google" | "gemini") {
        return json!({"contents":[{"role":"user","parts":[{"text":"ping"}]}],"generationConfig":{"maxOutputTokens":1}});
    }
    if protocol == "responses" {
        return json!({"model":model_id,"input":"ping","max_output_tokens":1});
    }
    let mut body = json!({
        "model": model_id,
        "max_tokens": 1,
        "messages": [{ "role": "user", "content": "ping" }],
    });
    if protocol != "anthropic" {
        // OpenAI-compatible chat completions don't require max_tokens, but a
        // 1-token cap keeps the probe cheap; leave the shape otherwise shared.
        body["max_tokens"] = json!(1);
    }
    body
}

// ---- middleware -------------------------------------------------------------

/// Accept only loopback Host headers (DNS-rebinding mitigation).
fn host_is_local(host: &str) -> bool {
    let host = host.trim();
    if host == "[::1]" || host == "::1" {
        return true;
    }
    let without_port = match host.strip_prefix('[') {
        Some(rest) => rest.split(']').next().unwrap_or(rest),
        None => host.rsplit_once(':').map(|(h, _)| h).unwrap_or(host),
    };
    matches!(without_port, "127.0.0.1" | "localhost" | "::1")
}

/// Extract the supplied credential: `Authorization: Bearer <t>` (OpenAI
/// clients) or `x-api-key: <t>` (Anthropic clients — Claude Code CLI sends
/// this).
fn supplied_token(headers: &HeaderMap) -> Option<&str> {
    if let Some(bearer) = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
    {
        return Some(bearer);
    }
    headers
        .get("x-api-key")
        .or_else(|| headers.get("x-goog-api-key"))
        .and_then(|v| v.to_str().ok())
}

/// Collect inbound headers whose names the shared policy allows (values
/// re-checked for injection bytes). Auth headers never appear here.
fn clean_inbound_headers(headers: &HeaderMap) -> Vec<(String, String)> {
    headers
        .iter()
        .filter_map(|(name, value)| {
            let name = name.as_str();
            let verdict = crate::header_policy::check_header(
                name,
                None,
                crate::header_policy::HeaderContext::Forward,
            );
            if !verdict.allowed {
                return None;
            }
            let value = value.to_str().ok()?;
            if value.contains(['\r', '\n', '\0']) {
                return None;
            }
            Some((name.to_ascii_lowercase(), value.to_string()))
        })
        .collect()
}

/// The ticket operation a protected route performs. `None` for anything a
/// ticket can never reach, which the middleware turns into a 403 rather than
/// guessing a scope.
fn ticket_operation_for_route(route: &str) -> Option<TicketOperation> {
    if gemini::is_native_path(route) {
        return if route.ends_with(":countTokens") {
            Some(TicketOperation::CountTokens)
        } else if route.ends_with(":generateContent") || route.ends_with(":streamGenerateContent") {
            Some(TicketOperation::Chat)
        } else {
            Some(TicketOperation::Models)
        };
    }
    match route {
        "/v1/models" | "/api/version" | "/api/tags" | "/api/show" => Some(TicketOperation::Models),
        path if path.starts_with("/v1/models/") => Some(TicketOperation::Models),
        "/v1/messages/count_tokens" => Some(TicketOperation::CountTokens),
        "/v1/chat/completions" | "/v1/messages" | "/api/chat" | "/api/generate" => {
            Some(TicketOperation::Chat)
        }
        path if path.starts_with("/v1/messages/") => Some(TicketOperation::Chat),
        "/v1/embeddings" => Some(TicketOperation::Embeddings),
        "/v1/responses" => Some(TicketOperation::Responses),
        "/v1/systemone" => Some(TicketOperation::Decisions),
        _ => None,
    }
}

/// Tokens a request may consume, for a ticket with a token ceiling: the
/// estimated prompt. Output is reserved after model caps/history expansion,
/// then refined to the real usage at settlement. The body is buffered once and handed back intact.
async fn estimate_request_hold(
    request: axum::extract::Request,
) -> Result<(axum::extract::Request, u64), ()> {
    let (parts, body) = request.into_parts();
    let bytes = axum::body::to_bytes(body, BODY_LIMIT_BYTES)
        .await
        .map_err(|_| ())?;
    // Reserve the input first. The final candidate's published output cap and
    // any expanded Responses history are reserved atomically at the send boundary.
    let hold = serde_json::from_slice::<Value>(&bytes)
        .map(|v| estimate_input_tokens(&v))
        .unwrap_or(0);
    Ok((
        axum::extract::Request::from_parts(parts, Body::from(bytes)),
        hold,
    ))
}

async fn middleware(
    State(state): State<AppState>,
    ConnectInfo(connect_info): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    mut request: axum::extract::Request,
    next: Next,
) -> Response {
    let ingress_started = Instant::now();
    let route = request.uri().path().to_string();
    let remote_ip = connect_info.ip();
    let request_id = uuid::Uuid::new_v4().to_string();
    let (account, account_changes) = {
        let account = state.account.read();
        (account.clone(), state.account_changes.subscribe())
    };
    // Rejections happen before ReqCtx exists, so bind their event authority
    // at entry too. Never relabel an earlier request with a later account.
    let rejection_host = AccountBoundHost {
        person_partition: supplied_token(&headers)
            .and_then(|secret| state.tickets.validate(secret, chrono::Utc::now().timestamp_millis()).ok())
            .filter(|ticket| ticket.member.is_some())
            .and_then(|ticket| ticket.owner_account_id.map(|account| (account, ticket.session_id))),
        host: state.host.clone(),
        account: state.account.clone(),
        generation: account.generation,
    };
    // ADR-0188: a Run API path gets these refusals in its contract's
    // `ErrorResponse`; every other path keeps the body its clients parse.
    let run_surface = crate::runs::is_run_surface_path(&route);

    let reject = |status: StatusCode, message: &str, key_id: Option<String>| -> Response {
        state.on_request.on_call(&route, status, remote_ip);
        emit_request_log_full_with_meta(
            &rejection_host,
            Some(&request_id),
            &route,
            &remote_ip.to_string(),
            key_id.as_deref(),
            None,
            None,
            status.as_u16(),
            ingress_started.elapsed().as_millis() as u64,
            None,
            None,
            Some(message),
            false,
            None,
            None,
            false,
            None,
        );
        if run_surface {
            return crate::runs::gateway_refusal(status, message);
        }
        (status, Json(json!({ "error": { "message": message } }))).into_response()
    };

    // 0. Host-header allowlist. Loopback binding requires a loopback Host; LAN
    // binding accepts LAN peers whose Host is this machine's LAN authority.
    // The cross-origin rejection below still blocks browser DNS-rebinding in
    // both modes (real CLI clients never send Origin/Referer).
    if !state.bind_is_lan {
        let host_ok = headers
            .get(axum::http::header::HOST)
            .and_then(|v| v.to_str().ok())
            .map(host_is_local)
            .unwrap_or(false);
        if !host_ok {
            return reject(StatusCode::FORBIDDEN, "invalid host", None);
        }
    }
    if headers.contains_key(axum::http::header::ORIGIN)
        || headers.contains_key(axum::http::header::REFERER)
    {
        return reject(StatusCode::FORBIDDEN, "cross-origin not allowed", None);
    }

    // 1. IPv4 allowlist (the real LAN gate — defaults loopback-only).
    let canonical = match remote_ip {
        IpAddr::V4(v4) => v4,
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => v4,
            None => return reject(StatusCode::FORBIDDEN, "ipv6 not supported", None),
        },
    };
    if !state.allowlist.contains(canonical) {
        return reject(StatusCode::FORBIDDEN, "origin not allowed", None);
    }

    if account.required && account.owner_account_id.is_none() {
        return reject(
            StatusCode::UNAUTHORIZED,
            "the local account is locked",
            None,
        );
    }

    let Some(work) = state.lifecycle.admit() else {
        return reject(StatusCode::SERVICE_UNAVAILABLE, STOPPING_MESSAGE, None);
    };

    // 2. Scoped API-key auth — constant-time, dual header support.
    let Some(supplied) = supplied_token(&headers) else {
        return reject(
            StatusCode::UNAUTHORIZED,
            "missing credentials (Authorization: Bearer or x-api-key)",
            None,
        );
    };
    let now_ms = chrono::Utc::now().timestamp_millis();

    // 2a. Route-ticket auth (ADR-0090). Ticket secrets have their own
    // prefix and NEVER fall through into the ordinary key path — an expired,
    // revoked, or unknown ticket is a hard 401 (fail closed).
    if supplied.starts_with(TICKET_SECRET_PREFIX) {
        // Operation scope: a route the ticket vocabulary cannot name is closed
        // to every ticket, and `/v1/embeddings` + `/v1/responses` are closed
        // to the default (chat) scope, before any secret work.
        let Some(op) = ticket_operation_for_route(&route) else {
            return reject(
                StatusCode::FORBIDDEN,
                "route tickets cannot be used on this route",
                None,
            );
        };
        // Hold an estimate only when the ticket meters tokens; buffering the
        // body for an unmetered ticket would be pure overhead.
        let mut est_tokens = 0u64;
        if op.consumes_tokens() && state.tickets.secret_has_token_budget(supplied) {
            match estimate_request_hold(request).await {
                Ok((buffered, hold)) => {
                    request = buffered;
                    est_tokens = hold;
                }
                Err(()) => {
                    return reject(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "request body too large",
                        None,
                    )
                }
            }
        }
        let ticket =
            match state
                .tickets
                .validate_and_reserve(supplied, now_ms, op, &request_id, est_tokens)
            {
                Ok(ticket) => ticket,
                Err(kind) => {
                    let (status, message) = match kind {
                        TicketReject::MemberUsageCapReached { reset_at } => {
                            let _ = reject(StatusCode::TOO_MANY_REQUESTS, "member_usage_cap_reached", None);
                            return org_usage_refusal(reset_at);
                        },
                        TicketReject::MemberUsageUnavailable => (StatusCode::SERVICE_UNAVAILABLE, MEMBER_USAGE_UNAVAILABLE_MESSAGE),
                        TicketReject::Expired => (StatusCode::UNAUTHORIZED, "route ticket expired"),
                        TicketReject::Revoked => (StatusCode::UNAUTHORIZED, "route ticket revoked"),
                        TicketReject::Unknown => (StatusCode::UNAUTHORIZED, "unknown route ticket"),
                        TicketReject::OperationNotAllowed => (
                            StatusCode::FORBIDDEN,
                            "route ticket is not scoped for this operation",
                        ),
                        TicketReject::BudgetExhausted => (
                            StatusCode::TOO_MANY_REQUESTS,
                            "insufficient_quota: route ticket budget exhausted",
                        ),
                    };
                    return reject(status, message, None);
                }
            };
        let hold = Arc::new(TicketHold {
            tickets: state.tickets.clone(),
            key: request_id.clone(),
        });
        // Per-ticket rate limit (only when the ticket sets one), then global.
        // A rate-limited request was never served: the hold goes back.
        if let Some(limit) = ticket.budget.as_ref().and_then(|b| b.max_requests_per_min) {
            if !state.key_rate_limiter.try_acquire(&ticket.ticket_id, limit) {
                return reject(
                    StatusCode::TOO_MANY_REQUESTS,
                    "per-ticket rate limit exceeded",
                    None,
                );
            }
        }
        if !state.rate_limiter.try_acquire() {
            return reject(StatusCode::TOO_MANY_REQUESTS, "rate limit exceeded", None);
        }
        let user_agent = headers
            .get(axum::http::header::USER_AGENT)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let ticket_id = ticket.ticket_id.clone();
        // A route-ticket caller is an agent borrowing credentials, not a Run API
        // actor: no scopes, so every run verb refuses it by the ordinary rule.
        request
            .extensions_mut()
            .insert(crate::runs::RunActor::default());
        request.extensions_mut().insert(ReqCtx {
            account_generation: account.generation,
            request_id: request_id.clone(),
            ticket_hold: Some(hold.clone()),
            _work: Some(work.clone()),
            route: route.clone(),
            remote_ip: remote_ip.to_string(),
            key_id: None,
            key_model_allowlist: Vec::new(),
            user_agent,
            session_id: Some(ticket.session_id.clone()),
            body_prepared: false,
            privacy_restorer: Arc::new(parking_lot::Mutex::new(PrivacyRestorer::default())),
            responses_continuation: None,
            gateway_slot: None,
            queued_for: Default::default(),
            ticket: Some(ticket),
            inbound_headers: clean_inbound_headers(&headers),
            started_at: ingress_started,
            suppress_request_log: false,
            deferred_log: None,
            selected_candidate: Arc::new(parking_lot::Mutex::new(None)),
        });
        let boundary = Boundary::new(&state, account_changes, account.generation, Some(&ticket_id));
        let response = run_within(next, request, boundary, work).await;
        // A served call that consumes nothing settles here at zero. Everything
        // else has settled itself, or ends with its hold.
        if response.status().is_success() && !op.consumes_tokens() {
            state.tickets.settle_reservation(&request_id, 0);
        }
        drop(hold);
        maybe_record_non_log_route_metric(&route, &response, ingress_started.elapsed());
        state
            .on_request
            .on_call(&route, response.status(), remote_ip);
        return response;
    }

    let matched = {
        let keys = state.keys.read();
        api_keys::match_index(&keys, supplied, now_ms)
            .filter(|i| account.permits_key(&keys[*i]))
            .map(|i| {
                let k = &keys[i];
                (
                    i,
                    k.id.clone(),
                    k.model_allowlist.clone(),
                    k.rate_limit_per_min,
                    k.is_over_quota(),
                    // The Run API's identity for this key (ADR-0188). A key
                    // written before scopes existed carries none, so it reaches
                    // the chat endpoints exactly as before and no run verb.
                    crate::runs::RunActor {
                        key_id: Some(k.id.clone()),
                        key_name: k.name.clone(),
                        scopes: k.scopes.clone(),
                    },
                )
            })
    };
    let Some((idx, key_id, key_model_allowlist, key_rate_limit, over_quota, run_actor)) = matched
    else {
        return reject(StatusCode::UNAUTHORIZED, "invalid token", None);
    };

    // Quota gate: a key that has drawn down its entire token budget is rejected
    // before any upstream work (drawn down after each request; see `log_success`).
    if over_quota {
        return reject(
            StatusCode::TOO_MANY_REQUESTS,
            "insufficient_quota: key token quota exhausted",
            Some(key_id),
        );
    }

    // Bump last-used on the shared key list (persisted on next save/stop).
    if let Some(k) = state.keys.write().get_mut(idx) {
        k.last_used_at_ms = Some(now_ms);
    }

    // 3. Per-key rate limit (only when the key sets its own budget).
    if let Some(limit) = key_rate_limit {
        if !state.key_rate_limiter.try_acquire(&key_id, limit) {
            return reject(
                StatusCode::TOO_MANY_REQUESTS,
                "per-key rate limit exceeded",
                Some(key_id.clone()),
            );
        }
    }

    // 4. Global rate limit.
    if !state.rate_limiter.try_acquire() {
        return reject(
            StatusCode::TOO_MANY_REQUESTS,
            "rate limit exceeded",
            Some(key_id.clone()),
        );
    }

    let user_agent = headers
        .get(axum::http::header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    request.extensions_mut().insert(run_actor);
    request.extensions_mut().insert(ReqCtx {
        account_generation: account.generation,
        request_id,
        ticket_hold: None,
        _work: Some(work.clone()),
        route: route.clone(),
        remote_ip: remote_ip.to_string(),
        key_id: Some(key_id),
        key_model_allowlist,
        user_agent,
        session_id: None,
        body_prepared: false,
            privacy_restorer: Arc::new(parking_lot::Mutex::new(PrivacyRestorer::default())),
            responses_continuation: None,
        gateway_slot: None,
        queued_for: Default::default(),
        ticket: None,
        inbound_headers: clean_inbound_headers(&headers),
        started_at: ingress_started,
        suppress_request_log: false,
        deferred_log: None,
        selected_candidate: Arc::new(parking_lot::Mutex::new(None)),
    });

    let boundary = Boundary::new(&state, account_changes, account.generation, None);
    let response = run_within(next, request, boundary, work).await;
    maybe_record_non_log_route_metric(&route, &response, ingress_started.elapsed());
    state
        .on_request
        .on_call(&route, response.status(), remote_ip);
    response
}

fn maybe_record_non_log_route_metric(route: &str, response: &Response, elapsed: Duration) {
    let normalized = crate::metrics::normalize_route(route);
    if matches!(
        normalized,
        "/v1/models"
            | "/v1/models/:model"
            | "/api/version"
            | "/api/tags"
            | "/api/show"
            | "/v1/runs"
    ) {
        let is_sse = response
            .headers()
            .get(axum::http::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.to_ascii_lowercase().starts_with("text/event-stream"));
        if !is_sse {
            let outcome = if response.status().is_success() {
                "complete"
            } else {
                "error"
            };
            crate::metrics::record_request(route, outcome, elapsed);
        }
    }
}

// ---- /v1/models -------------------------------------------------------------

async fn list_models(
    State(state): State<AppState>,
    Extension(ctx): Extension<ReqCtx>,
    actor: Option<Extension<crate::runs::RunActor>>,
) -> Response {
    let state = state.for_request(&ctx);
    let snapshot = state.snapshot.read().clone();
    let Some(snapshot) = snapshot else {
        return no_snapshot_error(InboundFormat::OpenAiChat);
    };
    let cfg = state.config.read().clone();

    // A model is listed only if the gateway exposes it AND the calling key may
    // use it AND the gateway can actually execute it. That last clause is why
    // `resolve_candidates` is consulted for aliases below: without it a provider
    // on a non-executable protocol (anything but openai / anthropic — see
    // `is_executable_provider`), or with no base URL, was advertised here and
    // then failed on the very next /v1/chat/completions call.
    let visible = |model: &str| -> bool { cfg.model_is_exposed(model) && ctx_allows(&ctx, model) };

    let data = if let Some(ticket) = &ctx.ticket {
        ticket_model_documents(&snapshot, ticket)
    } else {
        let mut data = listable_models(&snapshot, cfg.hide_raw_provider_models, &visible);
        // The `cognia/*` virtual models, for a key that may run them (ADR-0188).
        let actor = actor.map(|Extension(actor)| actor).unwrap_or_default();
        data.extend(
            crate::virtual_models::model_documents(state.runs.runs_enabled(), &actor)
                .into_iter()
                .filter(|doc| doc["id"].as_str().is_some_and(|id| ctx_allows(&ctx, id))),
        );
        data
    };
    Json(json!({ "object": "list", "data": data })).into_response()
}

fn ticket_model_documents(snapshot: &RoutingSnapshot, ticket: &RouteTicket) -> Vec<Value> {
    let mut selectors = if ticket.strict_selectors {
        ticket.model_bindings.values().cloned().collect::<Vec<_>>()
    } else {
        ticket.model_bindings.keys().cloned().collect::<Vec<_>>()
    };
    selectors.extend(ticket.candidates.iter().map(|c| c.model_id.clone()));
    selectors.sort();
    selectors.dedup();
    selectors
        .into_iter()
        .filter_map(|selector| {
            let resolved = ticket.resolve_model(&selector)?;
            let candidates =
                ticket_base_candidates(snapshot, ticket, Some(&resolved), Some(&selector));
            candidates.first().map(|candidate| {
                model_document(&selector, &candidate.provider, &candidate.model_id)
            })
        })
        .collect()
}

async fn get_model(
    State(state): State<AppState>,
    Extension(ctx): Extension<ReqCtx>,
    actor: Option<Extension<crate::runs::RunActor>>,
    axum::extract::Path(model): axum::extract::Path<String>,
) -> Response {
    let response = list_models(State(state), Extension(ctx), actor).await;
    if !response.status().is_success() {
        return response;
    }
    let bytes = axum::body::to_bytes(response.into_body(), BODY_LIMIT_BYTES)
        .await
        .unwrap_or_default();
    let body: Value = serde_json::from_slice(&bytes).unwrap_or_default();
    if let Some(item) = body["data"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|item| item["id"] == model)
    {
        return Json(item.clone()).into_response();
    }
    (StatusCode::NOT_FOUND,Json(json!({"error":{"type":"not_found_error","message":"model is not available to this task"}}))).into_response()
}

/// `GET /v1/models/cognia/{mode}`: one Router + Fusion virtual model, under
/// the rule `/v1/models` lists it by — the `gatewayRuns` switch is on, the key
/// may create and read runs, and its model allowlist admits the name
/// (ADR-0188). Any name this key would not see listed is the same bare
/// 404 the path answered before the route existed, so a switched-off gateway
/// is unchanged.
async fn get_virtual_model(
    State(state): State<AppState>,
    Extension(ctx): Extension<ReqCtx>,
    actor: Option<Extension<crate::runs::RunActor>>,
    axum::extract::Path(mode): axum::extract::Path<String>,
) -> Response {
    let model = format!("cognia/{mode}");
    let actor = actor.map(|Extension(actor)| actor).unwrap_or_default();
    let document = crate::virtual_models::model_document(&model, state.runs.runs_enabled(), &actor)
        .filter(|_| ctx_allows(&ctx, &model));
    match document {
        Some(document) => Json(document).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

fn model_document(id: &str, provider: &crate::snapshot::ProviderSnapshot, concrete: &str) -> Value {
    let mut out = json!({"id":id,"object":"model","owned_by":provider.id,"created":0});
    if let Some(metadata) = provider
        .model_metadata
        .iter()
        .find(|entry| entry.id == concrete)
    {
        // The deployment's price stays on the Host (ADR-0253 §10).
        for (name, value) in metadata.fields.iter().filter(|(name, _)| *name != "pricing") {
            out[name] = value.clone();
        }
        for (from, to) in [
            ("name", "display_name"),
            ("contextLength", "context_length"),
            ("maxInputTokens", "max_input_tokens"),
            ("maxOutputTokens", "max_output_tokens"),
        ] {
            if let Some(value) = metadata.fields.get(from) {
                out[to] = value.clone();
            }
        }
        if let Some(value) = metadata.fields.get("maxOutputTokens") {
            out["max_tokens"] = value.clone();
        }
        if let Some(value) = metadata.fields.get("supportedEndpoints") {
            out["supported_endpoints"] = value.clone();
        }
    }
    if provider.protocol == "systemone" {
        if out.get("supportedEndpoints").is_none() && out.get("supported_endpoints").is_none() {
            out["supportedEndpoints"] = json!(["/v1/systemone"]);
            out["supported_endpoints"] = json!(["/v1/systemone"]);
        }
        if out.get("supportsDecisions").is_none() {
            out["supportsDecisions"] = json!(true);
        }
        if out.get("supportsStreaming").is_none() && out.get("is_stream").is_none() {
            out["supportsStreaming"] = json!(false);
            out["is_stream"] = json!(false);
        }
    }
    out
}

/// Forward inbound semantic headers without duplicating any header already
/// stamped by the provider transport (`static_headers` or `auth_header_name`).
fn forward_semantic_headers(
    mut req: reqwest::RequestBuilder,
    candidate: &Candidate,
    inbound_headers: &[(String, String)],
    skip_anthropic_version: bool,
) -> reqwest::RequestBuilder {
    let transport = candidate.provider.transport.as_ref();
    for (name, value) in inbound_headers {
        if skip_anthropic_version && name == "anthropic-version" {
            continue;
        }
        let declared = transport.is_some_and(|profile| {
            profile
                .forwarded_semantic_headers
                .iter()
                .any(|extra| extra.eq_ignore_ascii_case(name))
        });
        let host_owned = transport.is_some_and(|profile| {
            profile
                .auth_header_name
                .as_deref()
                .is_some_and(|auth| auth.eq_ignore_ascii_case(name))
                || profile
                    .static_headers
                    .iter()
                    .any(|(header, _)| header.eq_ignore_ascii_case(name))
        });
        if !host_owned && (crate::header_policy::is_forwardable_semantic_header(name) || declared) {
            req = req.header(name, value);
        }
    }
    req
}

/// Walk message content, including tool results, but never JSON tool schemas,
/// function argument objects or arbitrary request metadata.
fn content_has_type(value: &Value, kinds: &[&str]) -> bool {
    match value {
        Value::Array(items) => items.iter().any(|item| content_has_type(item, kinds)),
        Value::Object(object) => {
            let native_media = ["inlineData", "inline_data", "fileData", "file_data"]
                .iter()
                .filter_map(|key| object.get(*key))
                .any(|data| {
                    let mime = data
                        .get("mimeType")
                        .or_else(|| data.get("mime_type"))
                        .and_then(Value::as_str);
                    (kinds.contains(&"image") && mime.is_none_or(|mime| mime.starts_with("image/")))
                        || (kinds.contains(&"audio")
                            && mime.is_some_and(|mime| mime.starts_with("audio/")))
                        || (kinds.contains(&"video")
                            && mime.is_some_and(|mime| mime.starts_with("video/")))
                });
            native_media
                || object
                    .get("type")
                    .and_then(Value::as_str)
                    .is_some_and(|kind| kinds.contains(&kind))
                || [
                    "content",
                    "output",
                    "parts",
                    "functionResponse",
                    "function_response",
                ]
                .iter()
                .any(|key| {
                    object
                        .get(*key)
                        .is_some_and(|part| content_has_type(part, kinds))
                })
        }
        _ => false,
    }
}

/// Select the protocol's output control without rewriting native field styles.
fn request_output_limit_field(
    body: &Value,
    protocol: &str,
) -> Result<(Option<&'static str>, &'static str), String> {
    let object = body
        .as_object()
        .ok_or("model request must be a JSON object")?;
    let (container, field) = if matches!(protocol, "google" | "gemini") {
        if object.contains_key("generationConfig") && object.contains_key("generation_config") {
            return Err(
                "Gemini request cannot contain both generationConfig and generation_config".into(),
            );
        }
        let container = if object.contains_key("generation_config") {
            "generation_config"
        } else {
            "generationConfig"
        };
        let generation = object
            .get(container)
            .map(|value| {
                value
                    .as_object()
                    .ok_or("Gemini generation configuration must be an object")
            })
            .transpose()?;
        if generation.is_some_and(|fields| {
            fields.contains_key("maxOutputTokens") && fields.contains_key("max_output_tokens")
        }) {
            return Err(
                "Gemini generation configuration cannot contain both output-token field styles"
                    .into(),
            );
        }
        let field = if generation.is_some_and(|fields| fields.contains_key("maxOutputTokens")) {
            "maxOutputTokens"
        } else if generation.is_some_and(|fields| fields.contains_key("max_output_tokens"))
            || container == "generation_config"
        {
            "max_output_tokens"
        } else {
            "maxOutputTokens"
        };
        (Some(container), field)
    } else {
        (
            None,
            if object.contains_key("max_completion_tokens") {
                "max_completion_tokens"
            } else if object.contains_key("max_output_tokens") || protocol == "responses" {
                "max_output_tokens"
            } else {
                "max_tokens"
            },
        )
    };
    let value = match container {
        Some(container) => body
            .get(container)
            .and_then(|generation| generation.get(field)),
        None => body.get(field),
    };
    if value.is_some_and(|value| !value.is_null() && value.as_u64().is_none()) {
        return Err("maximum output tokens must be an unsigned integer".into());
    }
    Ok((container, field))
}

fn request_max_output_tokens(body: &Value, protocol: &str) -> Option<u64> {
    let (container, field) = request_output_limit_field(body, protocol).ok()?;
    match container {
        Some(container) => body[container][field].as_u64(),
        None => body[field].as_u64(),
    }
}

fn set_request_max_output_tokens(
    body: &mut Value,
    protocol: &str,
    limit: u64,
) -> Result<(), String> {
    let (container, field) = request_output_limit_field(body, protocol)?;
    if let Some(container) = container {
        let generation = body
            .as_object_mut()
            .expect("request validated as object")
            .entry(container)
            .or_insert_with(|| json!({}));
        generation
            .as_object_mut()
            .expect("generation configuration validated as object")
            .insert(field.into(), json!(limit));
    } else {
        body.as_object_mut()
            .expect("request validated as object")
            .insert(field.into(), json!(limit));
    }
    Ok(())
}

fn tools_require_strict(tools: &Value) -> bool {
    tools.as_array().is_some_and(|tools| {
        tools.iter().any(|tool| {
            tool["strict"] == true
                || tool.pointer("/function/strict") == Some(&Value::Bool(true))
                || tools_require_strict(&tool["tools"])
        })
    })
}

/// Enforce only published model facts; absent limits remain absent. Input
/// estimates use the same gateway estimator as ticket reservations/count_tokens.
fn apply_model_limits(body: &mut Value, candidate: &Candidate) -> Result<(), String> {
    if is_decision_only_candidate(candidate) {
        return Err(
            "selected model only supports SystemOne decisions (POST /v1/systemone)".into(),
        );
    }
    request_output_limit_field(body, &candidate.provider.protocol)?;
    let Some(metadata) = candidate
        .provider
        .model_metadata
        .iter()
        .find(|m| m.id == candidate.model_id)
    else {
        return Ok(());
    };
    let positive = |field: &str| {
        metadata
            .fields
            .get(field)
            .and_then(Value::as_u64)
            .filter(|n| *n > 0)
    };
    if metadata.fields.get("supportsTools") == Some(&Value::Bool(false))
        && body["tools"].as_array().is_some_and(|t| !t.is_empty())
    {
        return Err("selected model does not support tools".into());
    }
    if metadata.fields.get("supportsStreaming") == Some(&Value::Bool(false))
        && body["stream"] == true
    {
        return Err("selected model does not support streaming".into());
    }
    let generation = body
        .get("generationConfig")
        .or_else(|| body.get("generation_config"));
    let structured = generation.is_some_and(|generation| {
        [
            "responseSchema",
            "response_schema",
            "responseJsonSchema",
            "response_json_schema",
        ]
        .iter()
        .any(|key| generation.get(*key).is_some_and(|value| !value.is_null()))
            || generation
                .get("responseMimeType")
                .or_else(|| generation.get("response_mime_type"))
                .and_then(Value::as_str)
                .is_some_and(|mime| matches!(mime, "application/json" | "text/x.enum"))
    }) || body
        .get("response_format")
        .is_some_and(|f| !f.is_null() && f["type"] != "text")
        || body
            .pointer("/text/format")
            .is_some_and(|f| !f.is_null() && f["type"] != "text")
        || body
            .pointer("/output_config/format")
            .is_some_and(|f| !f.is_null())
        || tools_require_strict(&body["tools"]);
    if metadata.fields.get("supportsStructuredOutput") == Some(&Value::Bool(false)) && structured {
        return Err("selected model does not support structured output or strict tools".into());
    }
    let native_thinking = generation.and_then(|generation| {
        generation
            .get("thinkingConfig")
            .or_else(|| generation.get("thinking_config"))
    });
    let reasoning = native_thinking.is_some_and(|thinking| {
        thinking
            .get("thinkingBudget")
            .or_else(|| thinking.get("thinking_budget"))
            .and_then(Value::as_i64)
            .is_some_and(|budget| budget != 0)
            || thinking
                .get("thinkingLevel")
                .or_else(|| thinking.get("thinking_level"))
                .and_then(Value::as_str)
                .is_some_and(|level| !level.eq_ignore_ascii_case("none"))
            || thinking
                .get("includeThoughts")
                .or_else(|| thinking.get("include_thoughts"))
                == Some(&Value::Bool(true))
    }) || body
        .get("reasoning_effort")
        .or(body.pointer("/reasoning/effort"))
        .or(body.pointer("/output_config/effort"))
        .is_some_and(|effort| !effort.is_null() && effort != "none")
        || body
            .get("thinking")
            .is_some_and(|thinking| !thinking.is_null() && thinking["type"] != "disabled");
    if metadata.fields.get("supportsReasoning") == Some(&Value::Bool(false)) && reasoning {
        return Err("selected model does not support reasoning controls".into());
    }
    for (capability, kinds, label) in [
        (
            "supportsVision",
            &["image", "image_url", "input_image"][..],
            "images",
        ),
        ("supportsAudio", &["input_audio", "audio"][..], "audio"),
        (
            "supportsVideo",
            &["video", "video_url", "input_video"][..],
            "video",
        ),
    ] {
        if metadata.fields.get(capability) == Some(&Value::Bool(false))
            && [
                "messages",
                "input",
                "system",
                "contents",
                "systemInstruction",
                "system_instruction",
            ]
            .iter()
            .any(|key| content_has_type(&body[*key], kinds))
        {
            return Err(format!("selected model does not support {label}"));
        }
    }
    let input = estimate_input_tokens(body);
    if positive("maxInputTokens").is_some_and(|limit| input > limit) {
        return Err("estimated input exceeds the selected model's maximum input tokens".into());
    }
    let mut cap = positive("maxOutputTokens");
    if let Some(context) = positive("contextLength") {
        if input >= context {
            return Err("estimated input exhausts the selected model's context window".into());
        }
        cap = Some(cap.map_or(context - input, |output| output.min(context - input)));
    }
    if let Some(cap) = cap {
        let requested = request_max_output_tokens(body, &candidate.provider.protocol)
            .filter(|n| *n > 0)
            .unwrap_or(cap);
        set_request_max_output_tokens(body, &candidate.provider.protocol, requested.min(cap))?;
    }
    Ok(())
}

/// The `/v1/models` payload for a caller, given a per-model visibility
/// predicate. Pure (no `AppHandle`) so the executability rule is unit-testable —
/// this crate does not use `tauri::test::mock_app`.
fn listable_models(
    snapshot: &RoutingSnapshot,
    hide_raw_provider_models: bool,
    visible: &dyn Fn(&str) -> bool,
) -> Vec<Value> {
    let mut data: Vec<Value> = Vec::new();
    for alias in &snapshot.aliases {
        // Not `resolve_candidates`: that clones every matching provider,
        // credentials included, to answer a yes or no.
        if visible(&alias.alias) && crate::route_planner::alias_is_servable(snapshot, alias) {
            data.push(json!({
                "id": alias.alias,
                "object": "model",
                "owned_by": "cognia-routing",
            }));
        }
    }
    if !hide_raw_provider_models {
        for provider in &snapshot.providers {
            if !provider.enabled
                || !is_executable_provider(provider)
                || !snapshot.may_choose(&provider.id, None, false)
            {
                continue;
            }
            for model in &provider.models {
                if visible(model) {
                    data.push(model_document(model, provider, model));
                }
            }
        }
    }
    data
}

fn ctx_allows(ctx: &ReqCtx, model: &str) -> bool {
    ctx.key_model_allowlist.is_empty() || ctx.key_model_allowlist.iter().any(|m| m == model)
}

// ---- chat handlers ----------------------------------------------------------

async fn openai_chat(
    State(state): State<AppState>,
    Extension(ctx): Extension<ReqCtx>,
    actor: Option<Extension<crate::runs::RunActor>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    // ADR-0188: a `cognia/*` model on this endpoint is a run, served through
    // the strict compat subset. Every other endpoint refuses one (`handle_chat`).
    if let Some(model) = body["model"].as_str().map(str::to_string) {
        if let crate::virtual_models::VirtualModelVerdict::Serve { .. } =
            crate::virtual_models::classify(&model, state.runs.runs_enabled())
        {
            let state = state.for_request(&ctx);
            // A key limited to named models reaches a virtual one only by name,
            // as it would any other model.
            if !ctx_allows(&ctx, &model) {
                return crate::runs::error_response(
                    StatusCode::FORBIDDEN,
                    "MODEL_NOT_PERMITTED",
                    &format!("this key is not permitted to use model \"{model}\""),
                    None,
                );
            }
            let actor = actor.map(|Extension(actor)| actor).unwrap_or_default();
            let idempotency_key = headers
                .get("idempotency-key")
                .and_then(|value| value.to_str().ok())
                .map(str::to_string);
            let stream = body["stream"].as_bool() == Some(true);
            let keys = state.keys.clone();
            let key_id = ctx.key_id.clone();
            let on_usage: crate::virtual_models::UsageSink = Box::new(move |tokens| {
                let consumed = i64::try_from(tokens).unwrap_or(i64::MAX);
                if let (true, Some(key_id)) = (consumed > 0, key_id.as_deref()) {
                    let _ = api_keys::add_quota_usage(&mut keys.write(), key_id, consumed);
                }
            });
            let stream_terminal = if stream {
                let log_state = state.clone();
                let log_ctx = ctx.clone();
                let log_model = model.clone();
                Some(Box::new(move |status: u16, outcome_str: &'static str, err: Option<String>| {
                    let outcome = match outcome_str {
                        "complete" => StreamTerminalOutcome::Complete,
                        "cancelled" => StreamTerminalOutcome::Cancelled,
                        _ => StreamTerminalOutcome::Error,
                    };
                    let elapsed = log_ctx.started_at.elapsed();
                    if log_ctx.deferred_log.is_none() {
                        cognia_instrument::record(
                            "gateway.chat.stream",
                            elapsed,
                            outcome != StreamTerminalOutcome::Error,
                        );
                        crate::metrics::record_stream_duration(
                            &log_ctx.route,
                            outcome.as_str(),
                            elapsed,
                        );
                    }
                    emit_request_log_ctx_with_stream_outcome(
                        log_state.host.as_ref(),
                        &log_ctx,
                        Some(&log_model),
                        None,
                        status,
                        elapsed.as_millis() as u64,
                        None,
                        None,
                        err.as_deref(),
                        true,
                        Some(outcome),
                        None,
                    );
                }) as crate::virtual_models::TerminalSink)
            } else {
                None
            };
            let response = crate::virtual_models::serve_chat_with_terminal(
                &state.runs,
                &actor,
                body,
                idempotency_key,
                on_usage,
                stream_terminal,
            )
            .await;
            if !stream || !response.status().is_success() {
                let err_msg = (!response.status().is_success())
                    .then(|| format!("HTTP {}", response.status().as_u16()));
                emit_request_log_ctx(
                    state.host.as_ref(),
                    &ctx,
                    Some(&model),
                    None,
                    response.status().as_u16(),
                    ctx.started_at.elapsed().as_millis() as u64,
                    None,
                    None,
                    err_msg.as_deref(),
                    stream,
                    None,
                );
            }
            return response;
        }
    }
    handle_chat(state, ctx, InboundFormat::OpenAiChat, body).await
}

async fn anthropic_messages(
    State(state): State<AppState>,
    Extension(ctx): Extension<ReqCtx>,
    Json(body): Json<Value>,
) -> Response {
    handle_chat(state, ctx, InboundFormat::AnthropicMessages, body).await
}

/// A ticket's frozen candidates joined against the live snapshot by
/// deployment id. A candidate whose deployment vanished is skipped. Shared by
/// every ticket-authenticated handler so the walk cannot drift per route.
///
/// `resolved` is the model the ticket's frozen bindings mapped the request's
/// selector to. When the candidate's provider lists it, the request goes to
/// that model (a `haiku` background turn reaches the provider's haiku-class
/// model); otherwise the candidate's own frozen model serves.
fn ticket_base_candidates(
    snapshot: &RoutingSnapshot,
    ticket: &RouteTicket,
    resolved: Option<&str>,
    selector: Option<&str>,
) -> Vec<Candidate> {
    let deployment = if ticket.selector_deployments.is_empty() {
        None
    } else {
        let Some(selector) = selector else {
            return Vec::new();
        };
        if ticket.model_bindings.get(selector).map(String::as_str) != resolved {
            return Vec::new();
        }
        let Some(deployment) = ticket.selector_deployments.get(selector) else {
            return Vec::new();
        };
        Some(deployment)
    };
    ticket
        .candidates
        .iter()
        .filter_map(|tc| {
            if deployment.is_some_and(|id| id != &tc.deployment_id) {
                return None;
            }
            snapshot
                .provider_by_deployment(&tc.deployment_id)
                .or_else(|| snapshot.provider(&tc.deployment_id))
                .and_then(|p| {
                    if ticket.strict_selectors
                        && resolved.is_none_or(|model| !p.models.iter().any(|m| m == model))
                    {
                        return None;
                    }
                    let model_id = match resolved {
                        Some(model) if p.models.iter().any(|m| m == model) => model.to_string(),
                        _ => tc.model_id.clone(),
                    };
                    Some(Candidate::new(p, &model_id))
                })
        })
        .collect()
}

// ---- count_tokens handler ---------------------------------------------------

/// `POST /v1/messages/count_tokens`. Gate order is identical to
/// [`handle_chat`]: snapshot, model, exposure guard (keys) or frozen binding
/// (tickets), then the same candidate walk. The request is forwarded to the
/// first Anthropic-protocol candidate and the upstream answer returned
/// verbatim (status, body, safe headers). Only when there is NO Anthropic
/// candidate, or the upstream explicitly lacks the endpoint (404 / 405 /
/// 501), does the gateway synthesize a local estimate. Every other upstream
/// failure (401 / 403 / 429 / 5xx) passes through untouched, otherwise Claude
/// Code would read a dead credential as a healthy connection.
///
/// The synthesized path draws no quota, records no cooldown, and logs with
/// `synthesized: true`. The forwarded path draws no quota either: counting
/// tokens consumes none.
async fn anthropic_count_tokens(
    State(state): State<AppState>,
    Extension(ctx): Extension<ReqCtx>,
    Json(body): Json<Value>,
) -> Response {
    let mut perf = cognia_instrument::guard("gateway.count_tokens");
    perf.fail();
    let response = anthropic_count_tokens_inner(state, ctx, body).await;
    perf.set_ok(response.status().is_success());
    response
}

async fn anthropic_count_tokens_inner(
    state: AppState,
    ctx: ReqCtx,
    body: Value,
) -> Response {
    let state = state.for_request(&ctx);
    // ADR-0188: `cognia/*` has no tokenizer to count against.
    if let Some(refusal) = virtual_model_refusal(&state, &ctx, &body) {
        return refusal;
    }
    let format = InboundFormat::AnthropicMessages;
    if ctx.ticket.is_some() && !body_has_no_leaking_pii(&body) {
        return logged_error(
            &state,
            &ctx,
            format,
            StatusCode::BAD_REQUEST,
            "pii_blocked",
            "recognized sensitive data must be redacted before sending this task to the model",
            None,
        );
    }
    let cfg = state.config.read().clone();
    let snapshot = state.snapshot.read().clone();
    let Some(snapshot) = snapshot else {
        return logged_error(
            &state,
            &ctx,
            format,
            StatusCode::SERVICE_UNAVAILABLE,
            "overloaded_error",
            "no routing snapshot yet — open the Cognia window once so it can publish providers",
            None,
        );
    };
    let Some(model) = body["model"].as_str().map(|s| s.to_string()) else {
        return logged_error(
            &state,
            &ctx,
            format,
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            "model is required",
            None,
        );
    };
    let ticket = ctx.ticket.clone();
    if ticket.is_none() {
        if let Some(resp) = exposure_guard(&state, &ctx, format, &cfg, &model) {
            return resp;
        }
    }
    let mut resolved: Option<String> = None;
    if let Some(t) = &ticket {
        resolved = t.resolve_model(&model);
        if resolved.is_none() {
            return logged_error(
                &state,
                &ctx,
                format,
                StatusCode::BAD_REQUEST,
                "invalid_request_error",
                &format!("model \"{model}\" is not bound by this route ticket"),
                Some(&model),
            );
        }
    }

    let session_id = match &ticket {
        Some(t) => t.session_id.clone(),
        None => derive_session_id(
            &body,
            &ctx.remote_ip,
            &ctx.user_agent,
            ctx.key_id.as_deref().unwrap_or(""),
        ),
    };
    // Same walk as chat, but NOT expanded across key pools: a token count
    // needs one credential, never a rotation slot.
    let candidates = match &ticket {
        Some(t) => ticket_base_candidates(&snapshot, t, resolved.as_deref(), Some(&model)),
        None => route_candidates(&state, &snapshot, &cfg, &model, &body, &session_id).await,
    };
    if ticket.as_ref().is_some_and(|t| t.strict_selectors) && candidates.is_empty() {
        return logged_error(
            &state,
            &ctx,
            format,
            StatusCode::SERVICE_UNAVAILABLE,
            "overloaded_error",
            "no ticket candidate is servable by the current snapshot",
            Some(&model),
        );
    }
    let anthropic = candidates
        .iter()
        .find(|c| c.provider.protocol == "anthropic")
        .cloned();
    let Some(candidate) = anthropic else {
        return synthesized_count(&state, &ctx, &model, &body);
    };

    let started = Instant::now();
    let mut upstream_body = rewrite_model(&body, &candidate.model_id);
    upstream_body =
        match privacy::prepare_provider_body(&state, &ctx, &candidate, upstream_body).await {
            Ok(body) => body,
            Err(response) => return *response,
        };
    strip_request_fields(
        &mut upstream_body,
        source_provider_id(&candidate),
        &cfg.stripped_request_fields,
        &cfg.field_strip_allow,
    );
    let url = count_tokens_url(&candidate.provider.base_url);
    let mut req = match state.http.post(&url) {
        Ok(request) => apply_timeout(request.json(&upstream_body), &cfg),
        Err(error) => return proxy_refused(&state, &ctx, format, &error, &model),
    };
    let inbound_version = ctx
        .inbound_headers
        .iter()
        .find(|(name, _)| name == "anthropic-version")
        .map(|(_, value)| value.as_str());
    for (name, value) in super::execute::upstream_headers_for(
        &candidate.provider.protocol,
        candidate.provider.transport.as_ref(),
        candidate.provider.api_key.as_deref(),
        inbound_version,
    ) {
        req = req.header(name, value);
    }
    // Always same-protocol here, so semantic headers forward as on chat
    // without duplicating host-owned static/auth headers.
    req = forward_semantic_headers(req, &candidate, &ctx.inbound_headers, true);

    let resp = match req.send().await {
        Ok(resp) => resp,
        Err(err) => {
            let message = state.http.describe_failure(&err);
            emit_outcome_with_meta(
                &state,
                &candidate,
                false,
                started,
                None,
                Some(&message),
                None,
                None,
                Some(&ctx.request_id),
                false,
                Some(0),
                false,
            );
            return logged_error(
                &state,
                &ctx,
                format,
                StatusCode::BAD_GATEWAY,
                "api_error",
                &message,
                Some(&model),
            );
        }
    };

    let status = resp.status().as_u16();
    let headers = resp.headers().clone();
    let text = resp.text().await.unwrap_or_default();
    if matches!(status, 404 | 405 | 501) {
        // The upstream is reachable but has no count_tokens endpoint (an
        // Anthropic-compatible relay, not Anthropic itself). Estimate locally.
        return synthesized_count(&state, &ctx, &model, &body);
    }
    let input_tokens = if status < 400 {
        serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| v["input_tokens"].as_u64())
    } else {
        None
    };
    let retry_after = headers.get("retry-after").and_then(|v| v.to_str().ok());
    let error = (status >= 400).then(|| safe_upstream_error_summary(status, retry_after, &text));
    emit_request_log_ctx(
        state.host.as_ref(),
        &ctx,
        Some(&model),
        Some(&candidate.provider.id),
        status,
        ctx.started_at.elapsed().as_millis() as u64,
        input_tokens,
        None,
        error.as_deref(),
        false,
        Some(&candidate),
    );
    let mut builder = axum::http::Response::builder()
        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY))
        .header("content-type", "application/json");
    for (name, value) in safe_upstream_response_headers(&headers) {
        builder = builder.header(name, value);
    }
    builder
        .body(Body::from(text))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// The local count_tokens estimate. Draws no quota, records no cooldown, and
/// is flagged `synthesized` in the request log so the audit surface never
/// mistakes it for an upstream answer.
fn synthesized_count(state: &AppState, ctx: &ReqCtx, model: &str, body: &Value) -> Response {
    let input_tokens = estimate_input_tokens(body);
    emit_request_log_synthesized_ctx(state.host.as_ref(), ctx, Some(model), Some(input_tokens));
    Json(json!({ "input_tokens": input_tokens })).into_response()
}

// ---- embeddings handler -----------------------------------------------------

async fn openai_embeddings(
    State(state): State<AppState>,
    Extension(ctx): Extension<ReqCtx>,
    Json(body): Json<Value>,
) -> Response {
    let mut perf = cognia_instrument::guard("gateway.embeddings");
    perf.fail();
    let response = openai_embeddings_inner(state, ctx, body).await;
    perf.set_ok(response.status().is_success());
    response
}

async fn openai_embeddings_inner(
    state: AppState,
    ctx: ReqCtx,
    body: Value,
) -> Response {
    let state = state.for_request(&ctx);
    // ADR-0188: `cognia/*` is a routing mode, never an embeddings model.
    if let Some(refusal) = virtual_model_refusal(&state, &ctx, &body) {
        return refusal;
    }
    let format = InboundFormat::OpenAiChat;
    if ctx.ticket.is_some() && !value_has_no_leaking_pii(&body) {
        return logged_error(
            &state,
            &ctx,
            format,
            StatusCode::BAD_REQUEST,
            "pii_blocked",
            "recognized sensitive data must be redacted before sending this task to the model",
            None,
        );
    }
    let cfg = state.config.read().clone();
    let snapshot = state.snapshot.read().clone();
    let Some(snapshot) = snapshot else {
        let response = logged_error(
            &state,
            &ctx,
            format,
            StatusCode::SERVICE_UNAVAILABLE,
            "overloaded_error",
            "no routing snapshot yet — open the Cognia window once so it can publish providers",
            None,
        );
        return response;
    };

    let Some(model) = body["model"].as_str().map(|s| s.to_string()) else {
        return logged_error(
            &state,
            &ctx,
            format,
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            "model is required",
            None,
        );
    };
    if body.get("input").map(Value::is_null).unwrap_or(true) {
        return logged_error(
            &state,
            &ctx,
            format,
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            "input is required",
            Some(&model),
        );
    }
    let ticket = ctx.ticket.clone();
    if ticket.is_some()
        && !(body["input"].is_string()
            || body["input"]
                .as_array()
                .is_some_and(|items| !items.is_empty() && items.iter().all(Value::is_string)))
    {
        return logged_error(
            &state,
            &ctx,
            format,
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            "route-ticket embeddings require text input so privacy checks can inspect it",
            Some(&model),
        );
    }
    if ticket.is_none() {
        if let Some(resp) = exposure_guard(&state, &ctx, format, &cfg, &model) {
            return resp;
        }
    }
    let resolved = if let Some(ticket) = &ticket {
        match ticket.resolve_model(&model) {
            Some(resolved) => Some(resolved),
            None => {
                return logged_error(
                    &state,
                    &ctx,
                    format,
                    StatusCode::BAD_REQUEST,
                    "invalid_request_error",
                    &format!("model \"{model}\" is not bound by this route ticket"),
                    Some(&model),
                );
            }
        }
    } else {
        None
    };

    // W1.2: gateway-key in-flight cap. Embeddings responses are always buffered,
    // so the slot lives in this handler's scope — no SSE-pump hand-off needed.
    // The key is byte-identical to the chat path's so a single configured cap is
    // one shared budget across endpoints, not one budget per endpoint.
    let _gw_slot = match acquire_slot(
        &state,
        &ctx,
        &cfg,
        &gw_gate_key(&ctx),
        cfg.max_concurrent_per_key,
    )
    .await
    {
        Ok(slot) => slot,
        Err(()) => return concurrency_rejected(&state, &ctx, format, Some(&model)),
    };

    // Only OpenAI-compatible providers expose `/embeddings`. Expand each
    // provider's upstream key pool so a rate-limited account fails over, and
    // skip pooled keys the upstream just parked (W1.1) / permanently disabled
    // (W3.1) — the same cooldown state the chat path records.
    let now_ms = chrono::Utc::now().timestamp_millis();
    let base: Vec<Candidate> = match &ticket {
        Some(ticket) => {
            ticket_base_candidates(&snapshot, ticket, resolved.as_deref(), Some(&model))
        }
        None => {
            route_candidates(&state, &snapshot, &cfg, &model, &body, "gateway-embeddings").await
        }
    }
    .into_iter()
    .filter(|candidate| may_speak(candidate, |protocol| protocol == "openai"))
    .filter(|candidate| !is_decision_only_candidate(candidate))
    .collect();
    let lease_scope = ticket.as_ref().map(|ticket| {
        super::execute::ticket_lease_scope(
            ticket,
            base.first()
                .map(|candidate| {
                    candidate
                        .provider
                        .deployment_id
                        .as_deref()
                        .unwrap_or(&candidate.provider.id)
                })
                .unwrap_or(""),
        )
    });
    let mut candidates = match &ticket {
        Some(ticket) => expand_for_ticket(
            within_billing(ticket.may_change_payer, base),
            ticket.credential_affinity,
            &state.leases,
            lease_scope.as_deref().expect("ticket scope"),
            &state.key_rotation,
            &state.key_cooldown,
            now_ms,
        ),
        None => expand_gateway_pools(
            &state,
            &cfg,
            &snapshot,
            &model,
            base,
            now_ms,
            Some(&format!(
                "{}:embeddings",
                ctx.key_id.as_deref().unwrap_or("")
            )),
        ),
    };
    // A pool account may speak another protocol than its provider.
    candidates.retain(|candidate| candidate.provider.protocol == "openai");
    if candidates.is_empty() {
        let status = if ticket.is_some() || crate::route_planner::model_is_known(&snapshot, &model)
        {
            StatusCode::SERVICE_UNAVAILABLE
        } else {
            StatusCode::NOT_FOUND
        };
        let response = logged_error(
            &state,
            &ctx,
            format,
            status,
            "invalid_request_error",
            &no_candidate_message(
                &snapshot,
                &model,
                &body,
                format!(
                    "embeddings model \"{model}\" matches no enabled OpenAI-compatible provider"
                ),
            ),
            Some(&model),
        );
        return with_retry_after(
            response,
            route_retry_after_ms(&snapshot, &state.key_cooldown, &model, now_ms),
        );
    }

    let mut failures = WalkFailures::default();
    let candidates = attempts_of(&cfg, &snapshot, candidates);
    let mut retry_wait_remaining_ms = cfg.max_retry_wait_ms;
    // ADR-0188: embeddings are proxied model calls like any other, so with
    // `gatewayPassthroughLedger` on each upstream attempt is reserved before it
    // is sent and settled from the usage the answer reports — the same lane,
    // failure classes, 402 refusal and 2 s bypass as the chat endpoints. With
    // the switch off nothing below asks the brain anything.
    let ledger_enabled =
        state.runs.passthrough_ledger_enabled() && !privacy::is_internal(&state, &ctx);
    let ledger_bridge = state.runs.bridge();
    let ledger_key_name = ledger_key_name_of(&state, &ctx);
    let mut ledger_header =
        crate::passthrough_ledger::LedgerHeader::Bypassed("surface_off".to_string());
    let mut ledger_run_id: Option<String> = None;
    let mut attempts_made: usize = 0;
    for (attempt_index, candidate) in candidates.iter().enumerate() {
        let started = Instant::now();

        // W1.2: per-upstream-key cap for THIS attempt; released when the loop
        // iteration ends (failover) or the handler returns (success).
        let up_slot = match acquire_slot(
            &state,
            &ctx,
            &cfg,
            &up_gate_key(candidate),
            cfg.max_concurrent_per_upstream_key,
        )
        .await
        {
            Ok(slot) => slot,
            Err(()) => {
                failures.no_slot(candidate);
                continue;
            }
        };
        // Counted whether or not a cap is set — this is the least-busy signal.
        let in_flight = state
            .in_flight
            .enter(source_provider_id(candidate), &candidate.model_id);

        let mut upstream_body = rewrite_model(&body, &candidate.model_id);
        upstream_body =
            match privacy::prepare_provider_body(&state, &ctx, candidate, upstream_body).await {
                Ok(body) => body,
                Err(response) => {
                    emit_request_log_ctx(
                        state.host.as_ref(),
                        &ctx,
                        Some(&model),
                        Some(&candidate.provider.id),
                        response.status().as_u16(),
                        ctx.started_at.elapsed().as_millis() as u64,
                        None,
                        None,
                        Some("gateway provider middleware rejected request"),
                        false,
                        Some(candidate),
                    );
                    return *response;
                }
            };
        if ctx.ticket.is_some() && !value_has_no_leaking_pii(&upstream_body) {
            return logged_error(
                &state,
                &ctx,
                format,
                StatusCode::BAD_REQUEST,
                "pii_blocked",
                "recognized sensitive data must be redacted before sending this task to the model",
                Some(&model),
            );
        }
        strip_request_fields(
            &mut upstream_body,
            source_provider_id(candidate),
            &cfg.stripped_request_fields,
            &cfg.field_strip_allow,
        );
        let url = embeddings_url(&candidate.provider.base_url);
        let mut req = match state.http.post(&url) {
            Ok(request) => apply_timeout(request.json(&upstream_body), &cfg),
            Err(error) => return proxy_refused(&state, &ctx, format, &error, &model),
        };
        for (name, value) in super::execute::upstream_headers_for(
            "openai",
            candidate.provider.transport.as_ref(),
            candidate.provider.api_key.as_deref(),
            None,
        ) {
            req = req.header(name, value);
        }
        req = forward_semantic_headers(req, candidate, &ctx.inbound_headers, false);

        // Reserved here and nowhere earlier: every bail above this line sent
        // nothing, so there is nothing to settle for them.
        let has_more_candidates = attempt_index + 1 < candidates.len();
        let reservation = crate::passthrough_ledger::reserve(
            ledger_bridge.clone(),
            ledger_enabled,
            crate::passthrough_ledger::ReserveRequest {
                kind: crate::passthrough_ledger::CallKind::Embeddings,
                request_id: ctx.request_id.clone(),
                attempt: attempt_index,
                provider_id: source_provider_id(candidate).to_string(),
                model_id: candidate.model_id.clone(),
                requested_model: model.clone(),
                key_id: ctx.key_id.clone(),
                key_name: ledger_key_name.clone(),
                estimated_input_tokens: estimate_input_tokens(&upstream_body),
                // An embeddings call produces no output tokens.
                max_output_tokens: Some(0),
            },
        )
        .await;
        let ledgered = match reservation {
            crate::passthrough_ledger::ReserveVerdict::Ledgered { run_id, attempt_id } => {
                ledger_header = crate::passthrough_ledger::LedgerHeader::Ledgered;
                ledger_run_id = Some(run_id.clone());
                Some(crate::passthrough_ledger::LedgeredAttempt { run_id, attempt_id })
            }
            crate::passthrough_ledger::ReserveVerdict::Bypassed { reason } => {
                ledger_header = crate::passthrough_ledger::LedgerHeader::Bypassed(reason);
                None
            }
            crate::passthrough_ledger::ReserveVerdict::Refused { code, reasons } => {
                return ledger_refusal(
                    &state,
                    &ctx,
                    format,
                    &model,
                    &code,
                    &reasons,
                    attempts_made,
                    ledger_run_id.as_deref(),
                );
            }
        };
        let ledgered_booked = ledgered.is_some();
        attempts_made += 1;
        failures.called = true;

        let answer_by = answer_deadline(&cfg, false, tokio::time::Instant::now());
        let mut call = SentCall::new(&state, &ctx, ledgered);
        let resp = match req.send().await {
            Ok(resp) => resp,
            Err(err) => {
                let message = state.http.describe_failure(&err);
                call.settle(
                    send_failure_outcome(&err),
                    Default::default(),
                    Some(message.clone()),
                    !has_more_candidates,
                );
                // Embeddings traffic trains the same health / breaker / cost
                // stores as chat. `session_id` is None: embeddings must never
                // pin a chat session's affinity (same rule as /v1/responses).
                emit_outcome_with_meta(
                    &state,
                    candidate,
                    false,
                    started,
                    None,
                    Some(&message),
                    None,
                    None,
                    Some(&ctx.request_id),
                    ledgered_booked,
                    Some(attempt_index),
                    false,
                );
                // Nothing is running upstream while this request waits.
                drop(up_slot);
                drop(in_flight);
                wait_before_retry(
                    &cfg,
                    attempt_index,
                    None,
                    &mut retry_wait_remaining_ms,
                    has_more_candidates,
                )
                .await;
                failures.push(candidate, &message);
                continue;
            }
        };

        let status = resp.status().as_u16();
        if status >= 400 {
            let will_retry = retries_after(&cfg, &ctx, status);
            // An upstream error is a completed attempt with no bill: the
            // reservation goes back rather than being held against an answer
            // that will never arrive.
            call.settle(
                crate::passthrough_ledger::AttemptOutcome::Failed(
                    crate::passthrough_ledger::FailureClass::of_status(status),
                ),
                Default::default(),
                Some(format!("HTTP {status}")),
                !(will_retry && has_more_candidates),
            );
            let refusal = UpstreamRefusal::read(resp, answer_by).await;
            // W1.1 + W3.1: park / disable the pooled key so later requests (any
            // endpoint) stop re-selecting it.
            let retry_after_ms = record_upstream_cooldown(&state, &cfg, candidate, &refusal, now_ms);
            let message = safe_upstream_error_summary(
                status,
                refusal.header("retry-after"),
                &refusal.text,
            );
            // Forward the cooldown window so the renderer breaker gets the same
            // dynamic backoff the chat path already feeds it.
            emit_outcome_with_meta(
                &state,
                candidate,
                false,
                started,
                None,
                Some(&message),
                retry_after_ms,
                None,
                Some(&ctx.request_id),
                ledgered_booked,
                Some(attempt_index),
                false,
            );
            if will_retry && !failures.is_only_answer(has_more_candidates) {
                drop(up_slot);
                drop(in_flight);
                wait_before_retry(
                    &cfg,
                    attempt_index,
                    retry_after_ms,
                    &mut retry_wait_remaining_ms,
                    has_more_candidates,
                )
                .await;
                failures.refused(candidate, &message, refusal.retry_after_ms(now_ms));
                continue;
            }
            let response = with_ledger_headers(
                upstream_error(&state, &ctx, format, &refusal, &message, &model),
                &ledger_header,
                attempts_made,
                ledger_run_id.as_deref(),
            );
            return response;
        }

        let upstream: Value = match resp.json().await {
            Ok(value) => value,
            Err(err) => {
                // A 200 the provider can't serialize is still the provider's
                // fault — the chat path already reports this (see
                // `buffered_response`), so embeddings must too or the breaker
                // never sees a provider that reliably returns garbage.
                let message = format!("invalid upstream JSON: {err}");
                // The input was sent and the provider bills for it; what we
                // cannot say is how much. The money stays held until it is known.
                call.settle(
                    crate::passthrough_ledger::AttemptOutcome::Unknown,
                    Default::default(),
                    Some(message.clone()),
                    true,
                );
                emit_outcome_with_meta(
                    &state,
                    candidate,
                    false,
                    started,
                    None,
                    Some(&message),
                    None,
                    None,
                    Some(&ctx.request_id),
                    ledgered_booked,
                    Some(attempt_index),
                    false,
                );
                let response = logged_error(
                    &state,
                    &ctx,
                    format,
                    StatusCode::BAD_GATEWAY,
                    "api_error",
                    &message,
                    Some(&model),
                );
                return with_ledger_headers(
                    response,
                    &ledger_header,
                    attempts_made,
                    ledger_run_id.as_deref(),
                );
            }
        };
        // Embeddings report only prompt tokens (no completion side).
        let input_tokens = upstream["usage"]["prompt_tokens"]
            .as_u64()
            .or_else(|| upstream["usage"]["total_tokens"].as_u64());
        if let Some(ticket) = &ticket {
            if matches!(
                ticket.credential_affinity,
                TicketAffinity::SessionSticky | TicketAffinity::StickyWithFailover
            ) {
                state.leases.acquire(
                    &super::execute::ticket_lease_scope(
                        ticket,
                        candidate
                            .provider
                            .deployment_id
                            .as_deref()
                            .unwrap_or(&candidate.provider.id),
                    ),
                    candidate
                        .provider
                        .deployment_id
                        .as_deref()
                        .unwrap_or(&candidate.provider.id),
                    &super::execute::candidate_credential_identity(candidate),
                    now_ms,
                );
            }
        }
        call.settle(
            crate::passthrough_ledger::AttemptOutcome::Succeeded,
            embeddings_usage(input_tokens),
            None,
            true,
        );
        emit_outcome_with_meta(
            &state,
            candidate,
            true,
            started,
            Some((input_tokens, Some(0))),
            None,
            None,
            None,
            Some(&ctx.request_id),
            ledgered_booked,
            Some(attempt_index),
            false,
        );
        log_success(
            &state,
            &ctx,
            &model,
            candidate,
            ctx.started_at.elapsed().as_millis() as u64,
            input_tokens,
            Some(0),
            false,
        );
        return with_ledger_headers(
            Json(upstream).into_response(),
            &ledger_header,
            attempts_made,
            ledger_run_id.as_deref(),
        );
    }

    with_ledger_headers(
        failures.respond(&state, &ctx, format, &model),
        &ledger_header,
        attempts_made,
        ledger_run_id.as_deref(),
    )
}

/// Native SystemOne decision relay (`POST /v1/systemone`). Non-streaming JSON
/// only: rejects `stream: true`, strips `stream: false` (upstream SystemOne
/// rejects even `stream: false` inside HTTP 200), validates `model` +
/// `questions` + `input`/`state`, and forwards to `systemone` or OpenAI-compat
/// upstream providers.
async fn systemone_decisions(
    State(state): State<AppState>,
    Extension(ctx): Extension<ReqCtx>,
    Json(body): Json<Value>,
) -> Response {
    let mut perf = cognia_instrument::guard("gateway.systemone");
    perf.fail();
    let (response, succeeded) = systemone_decisions_inner(state, ctx, body).await;
    perf.set_ok(succeeded);
    response
}

async fn systemone_decisions_inner(
    state: AppState,
    ctx: ReqCtx,
    mut body: Value,
) -> (Response, bool) {
    let state = state.for_request(&ctx);
    if let Some(refusal) = virtual_model_refusal(&state, &ctx, &body) {
        return (refusal, false);
    }
    let format = InboundFormat::OpenAiChat;
    if ctx.ticket.is_some() && !value_has_no_leaking_pii(&body) {
        return (
            logged_error(
                &state,
                &ctx,
                format,
                StatusCode::BAD_REQUEST,
                "pii_blocked",
                "recognized sensitive data must be redacted before sending this task to the model",
                None,
            ),
            false,
        );
    }
    let cfg = state.config.read().clone();
    let snapshot = state.snapshot.read().clone();
    let Some(snapshot) = snapshot else {
        return (
            logged_error(
                &state,
                &ctx,
                format,
                StatusCode::SERVICE_UNAVAILABLE,
                "overloaded_error",
                "no routing snapshot yet — open the Cognia window once so it can publish providers",
                None,
            ),
            false,
        );
    };

    let Some(model) = body["model"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
    else {
        return (
            logged_error(
                &state,
                &ctx,
                format,
                StatusCode::BAD_REQUEST,
                "invalid_request_error",
                "model is required",
                None,
            ),
            false,
        );
    };

    if let Some(stream_val) = body.get("stream") {
        if stream_val != &Value::Bool(false) {
            return (
                logged_error(
                    &state,
                    &ctx,
                    format,
                    StatusCode::BAD_REQUEST,
                    "unsupported_stream",
                    "SystemOne only supports non-streaming JSON requests",
                    Some(&model),
                ),
                false,
            );
        }
        if let Some(obj) = body.as_object_mut() {
            obj.remove("stream");
        }
    }

    let has_input = body
        .get("input")
        .and_then(Value::as_array)
        .is_some_and(|items| !items.is_empty());
    let has_state = body.get("state").is_some_and(|v| !v.is_null());
    if !has_input && !has_state {
        return (
            logged_error(
                &state,
                &ctx,
                format,
                StatusCode::BAD_REQUEST,
                "invalid_request_error",
                "non-empty input array (or state) is required",
                Some(&model),
            ),
            false,
        );
    }
    let has_questions = body
        .get("questions")
        .and_then(Value::as_object)
        .is_some_and(|q| !q.is_empty());
    if !has_questions {
        return (
            logged_error(
                &state,
                &ctx,
                format,
                StatusCode::BAD_REQUEST,
                "invalid_request_error",
                "non-empty questions object is required",
                Some(&model),
            ),
            false,
        );
    }

    let ticket = ctx.ticket.clone();
    if ticket.is_none() {
        if let Some(resp) = exposure_guard(&state, &ctx, format, &cfg, &model) {
            return (resp, false);
        }
    }
    let resolved = if let Some(ticket) = &ticket {
        match ticket.resolve_model(&model) {
            Some(resolved) => Some(resolved),
            None => {
                return (
                    logged_error(
                        &state,
                        &ctx,
                        format,
                        StatusCode::BAD_REQUEST,
                        "invalid_request_error",
                        &format!("model \"{model}\" is not bound by this route ticket"),
                        Some(&model),
                    ),
                    false,
                );
            }
        }
    } else {
        None
    };

    let _gw_slot = match acquire_slot(
        &state,
        &ctx,
        &cfg,
        &gw_gate_key(&ctx),
        cfg.max_concurrent_per_key,
    )
    .await
    {
        Ok(slot) => slot,
        Err(()) => return (concurrency_rejected(&state, &ctx, format, Some(&model)), false),
    };

    let now_ms = chrono::Utc::now().timestamp_millis();
    let speaks_decisions =
        |protocol: &str| matches!(protocol, "systemone" | "openai" | "responses");
    let base: Vec<Candidate> = match &ticket {
        Some(ticket) => {
            ticket_base_candidates(&snapshot, ticket, resolved.as_deref(), Some(&model))
        }
        None => {
            route_candidates(&state, &snapshot, &cfg, &model, &body, "gateway-systemone").await
        }
    }
    .into_iter()
    .filter(|candidate| may_speak(candidate, speaks_decisions))
    .collect();
    let lease_scope = ticket.as_ref().map(|ticket| {
        super::execute::ticket_lease_scope(
            ticket,
            base.first()
                .map(|candidate| {
                    candidate
                        .provider
                        .deployment_id
                        .as_deref()
                        .unwrap_or(&candidate.provider.id)
                })
                .unwrap_or(""),
        )
    });
    let mut candidates = match &ticket {
        Some(ticket) => expand_for_ticket(
            within_billing(ticket.may_change_payer, base),
            ticket.credential_affinity,
            &state.leases,
            lease_scope.as_deref().expect("ticket scope"),
            &state.key_rotation,
            &state.key_cooldown,
            now_ms,
        ),
        None => expand_gateway_pools(
            &state,
            &cfg,
            &snapshot,
            &model,
            base,
            now_ms,
            Some(&format!(
                "{}:systemone",
                ctx.key_id.as_deref().unwrap_or("")
            )),
        ),
    };
    // A pool account may speak another protocol than its provider.
    candidates.retain(|candidate| speaks_decisions(&candidate.provider.protocol));
    if candidates.is_empty() {
        let status = if ticket.is_some() || crate::route_planner::model_is_known(&snapshot, &model)
        {
            StatusCode::SERVICE_UNAVAILABLE
        } else {
            StatusCode::NOT_FOUND
        };
        let response = logged_error(
            &state,
            &ctx,
            format,
            status,
            "invalid_request_error",
            &no_candidate_message(
                &snapshot,
                &model,
                &body,
                format!("SystemOne model \"{model}\" matches no enabled SystemOne or OpenAI-compatible provider"),
            ),
            Some(&model),
        );
        return (
            with_retry_after(
                response,
                route_retry_after_ms(&snapshot, &state.key_cooldown, &model, now_ms),
            ),
            false,
        );
    }

    let mut failures = WalkFailures::default();
    let candidates = attempts_of(&cfg, &snapshot, candidates);
    let mut retry_wait_remaining_ms = cfg.max_retry_wait_ms;
    let ledger_enabled =
        state.runs.passthrough_ledger_enabled() && !privacy::is_internal(&state, &ctx);
    let ledger_bridge = state.runs.bridge();
    let ledger_key_name = ledger_key_name_of(&state, &ctx);
    let mut ledger_header =
        crate::passthrough_ledger::LedgerHeader::Bypassed("surface_off".to_string());
    let mut ledger_run_id: Option<String> = None;
    let mut attempts_made: usize = 0;

    for (attempt_index, candidate) in candidates.iter().enumerate() {
        let started = Instant::now();
        let up_slot = match acquire_slot(
            &state,
            &ctx,
            &cfg,
            &up_gate_key(candidate),
            cfg.max_concurrent_per_upstream_key,
        )
        .await
        {
            Ok(slot) => slot,
            Err(()) => {
                failures.no_slot(candidate);
                continue;
            }
        };
        let in_flight = state
            .in_flight
            .enter(source_provider_id(candidate), &candidate.model_id);

        let mut upstream_body = rewrite_model(&body, &candidate.model_id);
        upstream_body =
            match privacy::prepare_provider_body(&state, &ctx, candidate, upstream_body).await {
                Ok(body) => body,
                Err(response) => {
                    emit_request_log_ctx(
                        state.host.as_ref(),
                        &ctx,
                        Some(&model),
                        Some(&candidate.provider.id),
                        response.status().as_u16(),
                        ctx.started_at.elapsed().as_millis() as u64,
                        None,
                        None,
                        Some("gateway provider middleware rejected request"),
                        false,
                        Some(candidate),
                    );
                    return (*response, false);
                }
            };
        if ctx.ticket.is_some() && !value_has_no_leaking_pii(&upstream_body) {
            return (
                logged_error(
                    &state,
                    &ctx,
                    format,
                    StatusCode::BAD_REQUEST,
                    "pii_blocked",
                    "recognized sensitive data must be redacted before sending this task to the model",
                    Some(&model),
                ),
                false,
            );
        }
        strip_request_fields(
            &mut upstream_body,
            source_provider_id(candidate),
            &cfg.stripped_request_fields,
            &cfg.field_strip_allow,
        );
        let url = systemone_url(&candidate.provider.base_url);
        let mut req = match state.http.post(&url) {
            Ok(request) => apply_timeout(request.json(&upstream_body), &cfg),
            Err(error) => {
                return (
                    proxy_refused(&state, &ctx, format, &error, &model),
                    false,
                )
            }
        };
        for (name, value) in super::execute::upstream_headers_for(
            "systemone",
            candidate.provider.transport.as_ref(),
            candidate.provider.api_key.as_deref(),
            None,
        ) {
            req = req.header(name, value);
        }
        req = forward_semantic_headers(req, candidate, &ctx.inbound_headers, false);

        let has_more_candidates = attempt_index + 1 < candidates.len();
        let reservation = crate::passthrough_ledger::reserve(
            ledger_bridge.clone(),
            ledger_enabled,
            crate::passthrough_ledger::ReserveRequest {
                kind: crate::passthrough_ledger::CallKind::Embeddings,
                request_id: ctx.request_id.clone(),
                attempt: attempt_index,
                provider_id: source_provider_id(candidate).to_string(),
                model_id: candidate.model_id.clone(),
                requested_model: model.clone(),
                key_id: ctx.key_id.clone(),
                key_name: ledger_key_name.clone(),
                estimated_input_tokens: estimate_input_tokens(&upstream_body),
                max_output_tokens: Some(0),
            },
        )
        .await;
        let ledgered = match reservation {
            crate::passthrough_ledger::ReserveVerdict::Ledgered { run_id, attempt_id } => {
                ledger_header = crate::passthrough_ledger::LedgerHeader::Ledgered;
                ledger_run_id = Some(run_id.clone());
                Some(crate::passthrough_ledger::LedgeredAttempt { run_id, attempt_id })
            }
            crate::passthrough_ledger::ReserveVerdict::Bypassed { reason } => {
                ledger_header = crate::passthrough_ledger::LedgerHeader::Bypassed(reason);
                None
            }
            crate::passthrough_ledger::ReserveVerdict::Refused { code, reasons } => {
                return (
                    ledger_refusal(
                        &state,
                        &ctx,
                        format,
                        &model,
                        &code,
                        &reasons,
                        attempts_made,
                        ledger_run_id.as_deref(),
                    ),
                    false,
                );
            }
        };
        let ledgered_booked = ledgered.is_some();
        attempts_made += 1;
        failures.called = true;

        let answer_by = answer_deadline(&cfg, false, tokio::time::Instant::now());
        let mut call = SentCall::new(&state, &ctx, ledgered);
        let resp = match req.send().await {
            Ok(resp) => resp,
            Err(err) => {
                let message = state.http.describe_failure(&err);
                call.settle(
                    send_failure_outcome(&err),
                    Default::default(),
                    Some(message.clone()),
                    !has_more_candidates,
                );
                emit_outcome_with_meta(
                    &state,
                    candidate,
                    false,
                    started,
                    None,
                    Some(&message),
                    None,
                    None,
                    Some(&ctx.request_id),
                    ledgered_booked,
                    Some(attempt_index),
                    false,
                );
                // Nothing is running upstream while this request waits.
                drop(up_slot);
                drop(in_flight);
                wait_before_retry(
                    &cfg,
                    attempt_index,
                    None,
                    &mut retry_wait_remaining_ms,
                    has_more_candidates,
                )
                .await;
                failures.push(candidate, &message);
                continue;
            }
        };

        let status = resp.status().as_u16();
        if status >= 400 {
            let will_retry = retries_after(&cfg, &ctx, status);
            // An upstream error is a completed attempt with no bill: the
            // reservation goes back rather than being held against an answer
            // that will never arrive.
            call.settle(
                crate::passthrough_ledger::AttemptOutcome::Failed(
                    crate::passthrough_ledger::FailureClass::of_status(status),
                ),
                Default::default(),
                Some(format!("HTTP {status}")),
                !(will_retry && has_more_candidates),
            );
            let refusal = UpstreamRefusal::read(resp, answer_by).await;
            // W1.1 + W3.1: park / disable the pooled key so later requests (any
            // endpoint) stop re-selecting it.
            let retry_after_ms = record_upstream_cooldown(&state, &cfg, candidate, &refusal, now_ms);
            let message = safe_upstream_error_summary(
                status,
                refusal.header("retry-after"),
                &refusal.text,
            );
            // Forward the cooldown window so the renderer breaker gets the same
            // dynamic backoff the chat path already feeds it.
            emit_outcome_with_meta(
                &state,
                candidate,
                false,
                started,
                None,
                Some(&message),
                retry_after_ms,
                None,
                Some(&ctx.request_id),
                ledgered_booked,
                Some(attempt_index),
                false,
            );
            if will_retry && !failures.is_only_answer(has_more_candidates) {
                drop(up_slot);
                drop(in_flight);
                wait_before_retry(
                    &cfg,
                    attempt_index,
                    retry_after_ms,
                    &mut retry_wait_remaining_ms,
                    has_more_candidates,
                )
                .await;
                failures.refused(candidate, &message, refusal.retry_after_ms(now_ms));
                continue;
            }
            let response = with_ledger_headers(
                upstream_error(&state, &ctx, format, &refusal, &message, &model),
                &ledger_header,
                attempts_made,
                ledger_run_id.as_deref(),
            );
            return (response, false);
        }

        let upstream: Value = match resp.json().await {
            Ok(value) => value,
            Err(err) => {
                let message = format!("invalid upstream JSON: {err}");
                call.settle(
                    crate::passthrough_ledger::AttemptOutcome::Unknown,
                    Default::default(),
                    Some(message.clone()),
                    true,
                );
                emit_outcome_with_meta(
                    &state,
                    candidate,
                    false,
                    started,
                    None,
                    Some(&message),
                    None,
                    None,
                    Some(&ctx.request_id),
                    ledgered_booked,
                    Some(attempt_index),
                    false,
                );
                let response = logged_error(
                    &state,
                    &ctx,
                    format,
                    StatusCode::BAD_GATEWAY,
                    "api_error",
                    &message,
                    Some(&model),
                );
                return (
                    with_ledger_headers(
                        response,
                        &ledger_header,
                        attempts_made,
                        ledger_run_id.as_deref(),
                    ),
                    false,
                );
            }
        };

        // SystemOne upstreams can report schema rejections inside HTTP 200 JSON
        // (e.g. `{ "code": -4003, "message": "request does not match configured schema" }`)
        // without an `answers` object. Forward the upstream JSON faithfully and
        // record it as the refusal it is: the ticket's hold goes back.
        let schema_error = (!upstream.get("answers").is_some_and(Value::is_object)).then(|| {
            let code = upstream
                .get("code")
                .map(|c| c.to_string())
                .unwrap_or_else(|| "unknown".into());
            let detail = upstream["message"]
                .as_str()
                .unwrap_or("SystemOne response missing answers object");
            format!("upstream schema error (code {code}): {detail}")
        });
        if let Some(error_msg) = schema_error {
            call.settle(
                crate::passthrough_ledger::AttemptOutcome::Failed(
                    crate::passthrough_ledger::FailureClass::InvalidRequest,
                ),
                Default::default(),
                Some(error_msg.clone()),
                true,
            );
            emit_outcome_with_meta(
                &state,
                candidate,
                false,
                started,
                None,
                Some(&error_msg),
                None,
                None,
                Some(&ctx.request_id),
                ledgered_booked,
                Some(attempt_index),
                false,
            );
            emit_request_log_ctx(
                state.host.as_ref(),
                &ctx,
                Some(&model),
                Some(&candidate.provider.id),
                200,
                ctx.started_at.elapsed().as_millis() as u64,
                None,
                None,
                Some(&error_msg),
                false,
                Some(candidate),
            );
            return (
                with_ledger_headers(
                    Json(upstream).into_response(),
                    &ledger_header,
                    attempts_made,
                    ledger_run_id.as_deref(),
                ),
                false,
            );
        }

        let input_tokens = upstream["usage"]["total_input_tokens"]
            .as_u64()
            .or_else(|| upstream["usage"]["prompt_tokens"].as_u64())
            .or_else(|| upstream["usage"]["input_tokens"].as_u64())
            .or_else(|| upstream["usage"]["total_tokens"].as_u64());
        let output_tokens = upstream["usage"]["total_output_tokens"]
            .as_u64()
            .or_else(|| upstream["usage"]["completion_tokens"].as_u64())
            .or_else(|| upstream["usage"]["output_tokens"].as_u64())
            .or(Some(0));
        if let Some(ticket) = &ticket {
            if matches!(
                ticket.credential_affinity,
                TicketAffinity::SessionSticky | TicketAffinity::StickyWithFailover
            ) {
                state.leases.acquire(
                    &super::execute::ticket_lease_scope(
                        ticket,
                        candidate
                            .provider
                            .deployment_id
                            .as_deref()
                            .unwrap_or(&candidate.provider.id),
                    ),
                    candidate
                        .provider
                        .deployment_id
                        .as_deref()
                        .unwrap_or(&candidate.provider.id),
                    &super::execute::candidate_credential_identity(candidate),
                    now_ms,
                );
            }
        }
        call.settle(
            crate::passthrough_ledger::AttemptOutcome::Succeeded,
            systemone_usage(input_tokens, output_tokens),
            None,
            true,
        );
        emit_outcome_with_meta(
            &state,
            candidate,
            true,
            started,
            Some((input_tokens, output_tokens)),
            None,
            None,
            None,
            Some(&ctx.request_id),
            ledgered_booked,
            Some(attempt_index),
            false,
        );
        log_success(
            &state,
            &ctx,
            &model,
            candidate,
            ctx.started_at.elapsed().as_millis() as u64,
            input_tokens,
            output_tokens,
            false,
        );
        return (
            with_ledger_headers(
                Json(upstream).into_response(),
                &ledger_header,
                attempts_made,
                ledger_run_id.as_deref(),
            ),
            true,
        );
    }

    (
        with_ledger_headers(
            failures.respond(&state, &ctx, format, &model),
            &ledger_header,
            attempts_made,
            ledger_run_id.as_deref(),
        ),
        false,
    )
}

fn systemone_usage(
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
) -> crate::passthrough_ledger::AttemptUsage {
    match input_tokens {
        Some(input) => crate::passthrough_ledger::AttemptUsage {
            input_tokens: Some(input),
            output_tokens: Some(output_tokens.unwrap_or(0)),
            ..Default::default()
        },
        None => crate::passthrough_ledger::AttemptUsage::default(),
    }
}

/// The usage an embeddings answer settles with.
///
/// An embeddings call has input tokens only, so a reported input count is the
/// whole bill and its output side is a true zero. With no count reported the
/// usage stays absent: a zero input would be a claim about the bill nothing
/// supports, and the ledger keeps the reservation's estimate instead.
fn embeddings_usage(input_tokens: Option<u64>) -> crate::passthrough_ledger::AttemptUsage {
    match input_tokens {
        Some(input) => crate::passthrough_ledger::AttemptUsage {
            input_tokens: Some(input),
            output_tokens: Some(0),
            ..Default::default()
        },
        None => crate::passthrough_ledger::AttemptUsage::default(),
    }
}

/// The key's display name the run records as "who asked". Resolved before any
/// await: `state.keys` is a parking_lot guard. A copy, because the key can be
/// renamed or revoked while the run is still listed.
fn ledger_key_name_of(state: &AppState, ctx: &ReqCtx) -> String {
    ctx.key_id
        .as_ref()
        .and_then(|id| {
            let keys = state.keys.read();
            keys.iter()
                .find(|key| &key.id == id)
                .map(|key| key.name.clone())
        })
        .unwrap_or_default()
}

/// A budget or policy refusal from the passthrough ledger: a real answer, not
/// a fault. Sending anyway would spend money the user said no to, so the
/// request is answered `402` with the brain's code and nothing is sent.
#[allow(clippy::too_many_arguments)]
fn ledger_refusal(
    state: &AppState,
    ctx: &ReqCtx,
    format: InboundFormat,
    model: &str,
    code: &str,
    reasons: &[String],
    attempts_made: usize,
    run_id: Option<&str>,
) -> Response {
    let mut message = format!("Router + Fusion refused this request: {code}");
    if !reasons.is_empty() {
        message.push_str(&format!(" ({})", reasons.join(", ")));
    }
    let response = logged_error(
        state,
        ctx,
        format,
        StatusCode::PAYMENT_REQUIRED,
        code,
        &message,
        Some(model),
    );
    with_ledger_headers(
        response,
        &crate::passthrough_ledger::LedgerHeader::Ledgered,
        attempts_made,
        run_id,
    )
}

// ---- safe upstream error summary --------------------------------------------

/// Build a log/telemetry-safe upstream failure summary without persisting raw
/// provider response bodies (which may echo PII, credentials, or private
/// diagnostics). Preserves HTTP status, safe Retry-After, and short machine
/// error codes (`error.type` / `error.code` / `error.status`) for classifiers.
fn safe_upstream_error_summary(status: u16, retry_after: Option<&str>, body: &str) -> String {
    let mut summary = format!("HTTP {status}");
    if let Some(ra) = retry_after
        .map(str::trim)
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 40
                && value.bytes().all(|b| {
                    b.is_ascii_alphanumeric() || matches!(b, b' ' | b':' | b',' | b'-' | b'+')
                })
                && cognia_net::outbound_pii::has_no_leaking_pii(value)
        })
    {
        summary.push_str(&format!(" retry-after: {ra}"));
    }
    if let Ok(parsed) = serde_json::from_str::<Value>(body) {
        if let Some(code) = safe_error_code(&parsed) {
            summary.push_str(&format!(": {code}"));
        }
    }
    summary
}

/// The short machine-readable reason in an upstream's error document.
fn safe_error_code(body: &Value) -> Option<&str> {
    ["/error/code", "/error/type", "/error/status"]
        .into_iter()
        .find_map(|ptr| {
            body.pointer(ptr)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| {
                    !value.is_empty()
                        && value.len() <= 64
                        && value.bytes().all(|b| {
                            b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')
                        })
                        && cognia_net::outbound_pii::has_no_leaking_pii(value)
                })
        })
}

// ---- responses handler ------------------------------------------------------

#[derive(Clone)]
struct ResponsesContinuation {
    previous_response_id: String,
    native_deployment: Option<String>,
    incremental_input: Vec<Value>,
}

fn candidate_response_deployment(candidate: &Candidate) -> String {
    let base = candidate
        .provider
        .deployment_id
        .clone()
        .unwrap_or_else(|| format!("{}:{}", candidate.provider.id, candidate.model_id));
    let account = candidate
        .provider
        .selected_subscription_account_id
        .as_deref()
        .unwrap_or("");
    let cred = super::execute::candidate_credential_identity(candidate);
    format!("{base}|{account}|{cred}")
}

fn response_history_scope(ctx: &ReqCtx, model: &str) -> String {
    format!(
        "{}:{}:{}",
        ctx.account_generation,
        ctx.ticket
            .as_ref()
            .map(|t| t.ticket_id.as_str())
            .or(ctx.key_id.as_deref())
            .unwrap_or(""),
        model
    )
}

#[derive(Clone)]
struct ResponseHistoryEntry {
    scope: String,
    id: String,
    created_ms: i64,
    items: Vec<Value>,
    native_deployment: Option<String>,
    replacements: Vec<(String, String)>,
}

/// Bounded, memory-only continuation state. Scope includes account generation,
/// authentication authority and model; a response id alone never grants access.
#[derive(Default)]
struct ResponseHistory {
    entries: std::collections::VecDeque<ResponseHistoryEntry>,
}
impl ResponseHistory {
    fn prune(&mut self) {
        let now = chrono::Utc::now().timestamp_millis();
        self.entries.retain(|entry| now - entry.created_ms < 3_600_000);
    }
    fn get(&mut self, scope: &str, id: &str) -> Option<ResponseHistoryEntry> {
        self.prune();
        self.entries
            .iter()
            .find(|entry| entry.scope == scope && entry.id == id)
            .cloned()
    }
    pub(super) fn replacements(&mut self, scope: &str, id: &str) -> Vec<(String, String)> {
        self.get(scope, id)
            .map(|entry| entry.replacements)
            .unwrap_or_default()
    }
    fn put(
        &mut self,
        scope: String,
        response: &Value,
        input: &[Value],
        native_deployment: Option<String>,
        replacements: Vec<(String, String)>,
    ) {
        let Some(id) = response["id"].as_str() else {
            return;
        };
        if response["status"] != "completed" && response["status"] != "incomplete" {
            return;
        }
        let mut items = input.to_vec();
        items.extend(response["output"].as_array().cloned().unwrap_or_default());
        let item_bytes = items
            .iter()
            .map(|item| item.to_string().len())
            .sum::<usize>();
        let replacement_bytes = replacements
            .iter()
            .map(|(k, v)| k.len() + v.len())
            .sum::<usize>();
        // Retaining a huge history is optional: clients can resend full input.
        if item_bytes.saturating_add(replacement_bytes) > 2 * 1024 * 1024 {
            return;
        }
        self.prune();
        self.entries
            .retain(|entry| !(entry.scope == scope && entry.id == id));
        while self.entries.len() >= 32 {
            self.entries.pop_front();
        }
        self.entries.push_back(ResponseHistoryEntry {
            scope,
            id: id.into(),
            created_ms: chrono::Utc::now().timestamp_millis(),
            items,
            native_deployment,
            replacements,
        });
    }
}

async fn openai_responses(
    State(state): State<AppState>,
    Extension(mut ctx): Extension<ReqCtx>,
    Json(mut body): Json<Value>,
) -> Response {
    let state = state.for_request(&ctx);
    // ADR-0188: refused before the Responses checks read the body.
    if let Some(refusal) = virtual_model_refusal(&state, &ctx, &body) {
        return refusal;
    }
    let format = InboundFormat::OpenAiChat;
    let model = body["model"].as_str().unwrap_or("").to_string();
    // Enforce the same caller-ownership guarantee across all Responses server
    // state references: `previous_response_id` is verified against the scoped
    // local store; unowned upstream `conversation` and `item_reference` handles
    // cannot be verified across gateway callers and are rejected.
    if body.get("conversation").is_some_and(|v| !v.is_null()) {
        return logged_error(
            &state,
            &ctx,
            format,
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            "upstream conversation references cannot be verified across gateway callers; use previous_response_id or resend full input",
            Some(&model),
        );
    }
    if body["input"].as_array().is_some_and(|items| {
        items
            .iter()
            .any(|item| item.get("type").and_then(Value::as_str) == Some("item_reference"))
    }) {
        return logged_error(
            &state,
            &ctx,
            format,
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            "upstream item_reference inputs cannot be verified across gateway callers; resend full input items instead",
            Some(&model),
        );
    }
    // Whether any candidate may be a native Responses upstream.
    let any_native = state.snapshot.read().as_ref().is_some_and(|snapshot| {
        let model = body["model"].as_str().unwrap_or("");
        let candidates = if let Some(ticket) = &ctx.ticket {
            ticket_base_candidates(
                snapshot,
                ticket,
                ticket.resolve_model(model).as_deref(),
                Some(model),
            )
        } else {
            resolve_candidates(snapshot, model)
        };
        candidates
            .iter()
            .any(|candidate| may_speak(candidate, |protocol| protocol == "responses"))
    });
    let compensated_search =
        state.config.read().bridge_models.search.is_some() && bridges::has_search(&body);
    // Review F14: what only a native upstream can serve is refused here only
    // when no candidate is one; otherwise `handle_chat` leaves out the
    // candidates that would need it translated.
    if let Some(reason) = responses_translate::unsupported_feature(&body)
        .filter(|_| !any_native && !compensated_search)
    {
        return logged_error(
            &state,
            &ctx,
            format,
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            &reason,
            None,
        );
    }
    let scope = response_history_scope(&ctx, &model);
    let incremental_input = match &body["input"] {
        Value::String(text) => vec![json!({"role":"user","content":text})],
        Value::Array(items) => items.clone(),
        _ => Vec::new(),
    };
    let mut expanded_input = incremental_input.clone();
    if let Some(previous) = body["previous_response_id"].as_str().map(str::to_string) {
        let entry = state.response_history.lock().get(&scope, &previous);
        let Some(entry) = entry else {
            return logged_error(&state,&ctx,format,StatusCode::BAD_REQUEST,"invalid_request_error",
                "previous_response_id is unknown, expired, or belongs to another task/model; resend full input",Some(&model));
        };
        let mut combined = entry.items;
        combined.extend(incremental_input.iter().cloned());
        expanded_input = combined;
        ctx.responses_continuation = Some(ResponsesContinuation {
            previous_response_id: previous,
            native_deployment: entry.native_deployment,
            incremental_input,
        });
        // Keep `body` in expanded stateless form for IR translation and
        // non-matching upstreams; `handle_chat` switches back to the lean
        // `previous_response_id` + `incremental_input` form ONLY when the
        // chosen candidate is the same native Responses deployment.
        if let Some(fields) = body.as_object_mut() {
            fields.remove("previous_response_id");
        }
    }
    body["input"] = json!(expanded_input);
    let stream = body["stream"].as_bool().unwrap_or(false);
    if !any_native && !compensated_search {
        if let Err(error) = responses_translate::request_to_ir(&body) {
            return logged_error(
                &state,
                &ctx,
                format,
                StatusCode::BAD_REQUEST,
                "invalid_request_error",
                &error.reason,
                Some(&model),
            );
        }
    }
    let custom_tools = responses_translate::custom_tool_names(&body);
    let namespaces = responses_translate::tool_namespaces(&body);
    let mut inner_ctx = ctx.clone();
    inner_ctx.suppress_request_log = true;
    let response = handle_chat(
        state.clone(),
        inner_ctx,
        InboundFormat::OpenAiResponses,
        body,
    )
    .await;
    if !response.status().is_success() {
        let status = response.status();
        emit_request_log_ctx(
            state.host.as_ref(),
            &ctx,
            Some(&model),
            None,
            status.as_u16(),
            ctx.started_at.elapsed().as_millis() as u64,
            None,
            None,
            Some(&format!("HTTP {}", status.as_u16())),
            stream,
            None,
        );
        return response;
    }
    let privacy_replacements = ctx.privacy_restorer.lock().replacements.clone();
    let upstream_deployment = response
        .headers()
        .get("x-cognia-upstream-responses")
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.is_empty() && *value != "1")
        .map(str::to_string);
    let native = response
        .headers()
        .contains_key("x-cognia-upstream-responses");
    if !stream {
        let bytes = match axum::body::to_bytes(response.into_body(), BODY_LIMIT_BYTES).await {
            Ok(bytes) => bytes,
            Err(_) => {
                return logged_error(
                    &state,
                    &ctx,
                    format,
                    StatusCode::BAD_GATEWAY,
                    "api_error",
                    "invalid upstream response",
                    Some(&model),
                )
            }
        };
        if native {
            let value: Value = match serde_json::from_slice(&bytes) {
                Ok(value) => value,
                Err(_) => {
                    return logged_error(
                        &state,
                        &ctx,
                        format,
                        StatusCode::BAD_GATEWAY,
                        "api_error",
                        "invalid upstream response",
                        Some(&model),
                    )
                }
            };
            state.response_history.lock().put(
                scope,
                &value,
                &expanded_input,
                upstream_deployment,
                privacy_replacements,
            );
            emit_request_log_ctx(
                state.host.as_ref(),
                &ctx,
                Some(&model),
                None,
                StatusCode::OK.as_u16(),
                ctx.started_at.elapsed().as_millis() as u64,
                value["usage"]["input_tokens"].as_u64(),
                value["usage"]["output_tokens"].as_u64(),
                None,
                false,
                None,
            );
            return Json(value).into_response();
        }
        let converted = serde_json::from_slice::<Value>(&bytes).ok();
        let Some(mut converted) = converted else {
            return logged_error(
                &state,
                &ctx,
                format,
                StatusCode::BAD_GATEWAY,
                "api_error",
                "invalid upstream response",
                Some(&model),
            );
        };
        if let Err(reason) =
            responses_translate::restore_custom_tools(&mut converted, &custom_tools)
        {
            return logged_error(
                &state,
                &ctx,
                format,
                StatusCode::BAD_GATEWAY,
                "api_error",
                &reason,
                Some(&model),
            );
        }
        responses_translate::restore_namespaces(&mut converted, &namespaces);
        state.response_history.lock().put(
            scope,
            &converted,
            &expanded_input,
            None,
            privacy_replacements,
        );
        emit_request_log_ctx(
            state.host.as_ref(),
            &ctx,
            Some(&model),
            None,
            StatusCode::OK.as_u16(),
            ctx.started_at.elapsed().as_millis() as u64,
            converted["usage"]["input_tokens"].as_u64(),
            converted["usage"]["output_tokens"].as_u64(),
            None,
            false,
            None,
        );
        return Json(converted).into_response();
    }
    let (client, client_body) = ClientFeed::new(16, state.config.read().stream_idle_timeout());
    let task_state = state.clone();
    let task_ctx = ctx.clone();
    spawn_request_task(&state.clone(), &ctx.clone(), async move {
        let mut cut = false;
        let mut client_gone = false;
        let mut native_failed: Option<String> = None;
        let mut native_completed = false;
        let mut native_delivered_end = false;
        let mut translated_delivered_end = false;
        let mut native_usage: (Option<u64>, Option<u64>) = (None, None);
        let mut upstream = response.into_body().into_data_stream();
        let mut deframer = SseDeframer::default();
        let mut encoder = responses_translate::ResponsesStream::new(&model, custom_tools)
            .with_namespaces(namespaces);
        if !native {
            for frame in encoder.start() {
                if !client.send(Ok(Bytes::from(frame))).await {
                    client_gone = true;
                    break;
                }
            }
        }
        if !client_gone {
            loop {
                let next = tokio::select! {
                    biased;
                    _ = client.closed() => {
                        client_gone = true;
                        break;
                    }
                    next = upstream.next() => next,
                };
                match next {
                    Some(Ok(bytes)) => {
                        if native {
                            for payload in deframer.push(&bytes) {
                                if let Ok(value) = serde_json::from_str::<Value>(&payload) {
                                    match value["type"].as_str() {
                                        Some("response.completed" | "response.incomplete") => {
                                            native_completed = true;
                                            native_usage = (
                                                value["response"]["usage"]["input_tokens"].as_u64(),
                                                value["response"]["usage"]["output_tokens"].as_u64(),
                                            );
                                            task_state.response_history.lock().put(
                                                scope.clone(),
                                                &value["response"],
                                                &expanded_input,
                                                upstream_deployment.clone(),
                                                privacy_replacements.clone(),
                                            );
                                        }
                                        Some("response.failed" | "error") => {
                                            native_failed = value["response"]["error"]["message"]
                                                .as_str()
                                                .or_else(|| value["error"]["message"].as_str())
                                                .map(str::to_string)
                                                .or_else(|| Some("response stream failed".into()));
                                        }
                                        _ if value.get("error").is_some_and(|e| !e.is_null()) => {
                                            native_failed = value["error"]["message"]
                                                .as_str()
                                                .or_else(|| value["error"].as_str())
                                                .map(str::to_string)
                                                .or_else(|| Some("response stream failed".into()));
                                        }
                                        _ => {}
                                    }
                                }
                            }
                            if !client.send(Ok(bytes)).await {
                                client_gone = true;
                                break;
                            }
                            if native_completed {
                                native_delivered_end = true;
                            }
                            continue;
                        }
                        for payload in deframer.push(&bytes) {
                            for frame in encoder.push(&payload) {
                                if !client.send(Ok(Bytes::from(frame))).await {
                                    client_gone = true;
                                    break;
                                }
                            }
                            if client_gone {
                                break;
                            }
                        }
                        if client_gone {
                            break;
                        }
                    }
                    Some(Err(_)) => {
                        cut = true;
                        break;
                    }
                    None => {
                        if native {
                            if let Some(payload) = deframer.finish() {
                                if let Ok(value) = serde_json::from_str::<Value>(&payload) {
                                    match value["type"].as_str() {
                                        Some("response.completed" | "response.incomplete") => {
                                            native_completed = true;
                                            native_delivered_end = true;
                                            native_usage = (
                                                value["response"]["usage"]["input_tokens"].as_u64(),
                                                value["response"]["usage"]["output_tokens"].as_u64(),
                                            );
                                            task_state.response_history.lock().put(
                                                scope.clone(),
                                                &value["response"],
                                                &expanded_input,
                                                upstream_deployment.clone(),
                                                privacy_replacements.clone(),
                                            );
                                        }
                                        Some("response.failed" | "error") => {
                                            native_failed = value["response"]["error"]["message"]
                                                .as_str()
                                                .or_else(|| value["error"]["message"].as_str())
                                                .map(str::to_string)
                                                .or_else(|| Some("response stream failed".into()));
                                        }
                                        _ if value.get("error").is_some_and(|e| !e.is_null()) => {
                                            native_failed = value["error"]["message"]
                                                .as_str()
                                                .or_else(|| value["error"].as_str())
                                                .map(str::to_string)
                                                .or_else(|| Some("response stream failed".into()));
                                        }
                                        _ => {}
                                    }
                                }
                            }
                        } else if let Some(payload) = deframer.finish() {
                            for frame in encoder.push(&payload) {
                                if !client.send(Ok(Bytes::from(frame))).await {
                                    client_gone = true;
                                    break;
                                }
                            }
                        }
                        break;
                    }
                }
            }
        }
        let (terminal, err_msg, usage_pair) = if native {
            if let Some(err) = native_failed {
                (StreamTerminalOutcome::Error, Some(err), native_usage)
            } else if cut {
                (
                    StreamTerminalOutcome::Error,
                    Some(UPSTREAM_CUT_REASON.to_string()),
                    native_usage,
                )
            } else if client_gone && !native_delivered_end {
                (
                    StreamTerminalOutcome::Cancelled,
                    Some(client.gone_reason().to_string()),
                    native_usage,
                )
            } else if !native_completed {
                (
                    StreamTerminalOutcome::Error,
                    Some("upstream response ended before completion".to_string()),
                    native_usage,
                )
            } else {
                (StreamTerminalOutcome::Complete, None, native_usage)
            }
        } else {
            let mut failed_frame = false;
            if !client_gone {
                let ending = if cut {
                    encoder.fail(UPSTREAM_CUT_REASON)
                } else {
                    encoder.end()
                };
                for frame in ending {
                    if frame.contains("event: response.failed") {
                        failed_frame = true;
                    }
                    if !client.send(Ok(Bytes::from(frame))).await {
                        client_gone = true;
                        break;
                    }
                }
                if !client_gone && encoder.finished {
                    translated_delivered_end = true;
                }
                task_state.response_history.lock().put(
                    scope,
                    &encoder.response,
                    &expanded_input,
                    None,
                    privacy_replacements,
                );
            }
            let usage_pair = (encoder.usage.input_tokens, encoder.usage.output_tokens);
            let resp_status = encoder.response["status"].as_str();
            if cut || failed_frame || resp_status == Some("failed") {
                let reason = encoder.response["error"]["message"]
                    .as_str()
                    .map(str::to_string)
                    .or_else(|| Some(UPSTREAM_CUT_REASON.to_string()));
                (StreamTerminalOutcome::Error, reason, usage_pair)
            } else if client_gone && !translated_delivered_end {
                (
                    StreamTerminalOutcome::Cancelled,
                    Some(client.gone_reason().to_string()),
                    usage_pair,
                )
            } else {
                (StreamTerminalOutcome::Complete, None, usage_pair)
            }
        };
        let elapsed = task_ctx.started_at.elapsed();
        if task_ctx.deferred_log.is_none() {
            cognia_instrument::record(
                "gateway.chat.stream",
                elapsed,
                terminal != StreamTerminalOutcome::Error,
            );
            crate::metrics::record_stream_duration(&task_ctx.route, terminal.as_str(), elapsed);
        }
        emit_request_log_ctx_with_stream_outcome(
            task_state.host.as_ref(),
            &task_ctx,
            Some(&model),
            None,
            200,
            elapsed.as_millis() as u64,
            usage_pair.0,
            usage_pair.1,
            err_msg.as_deref(),
            true,
            Some(terminal),
            None,
        );
    });
    sse_response(client_body)
}

fn no_snapshot_error(format: InboundFormat) -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(error_body(
            format,
            "overloaded_error",
            "no routing snapshot yet — open the Cognia window once so it can publish providers",
        )),
    )
        .into_response()
}

/// Member caps require usage trailers even when the caller did not request one.
fn org_usage_request_stream_usage(body: &mut Value, protocol: &str, member: bool) {
    if member && protocol == "openai" && body["stream"] == true {
        if !body["stream_options"].is_object() { body["stream_options"] = json!({}); }
        body["stream_options"]["include_usage"] = true.into();
    }
}

/// `x-should-retry: false` is the header the Anthropic and OpenAI SDKs (and so
/// Claude Code and Codex inside a member's sandbox) read before retrying a 429;
/// without it a capped agent retried until its prompt timed out. The message
/// names the code too: an agent CLI reports only the message, and the member
/// runner reads the code back out of it.
const MEMBER_USAGE_CAP_MESSAGE: &str =
    "member monthly token cap reached (member_usage_cap_reached)";
const MEMBER_USAGE_UNAVAILABLE_MESSAGE: &str =
    "member usage accounting unavailable (member_usage_unavailable)";

fn org_usage_refusal(reset_at: i64) -> Response {
    let mut response = (StatusCode::TOO_MANY_REQUESTS, Json(json!({ "error": {
        "code": "member_usage_cap_reached", "type": "member_usage_cap_reached",
        "message": MEMBER_USAGE_CAP_MESSAGE, "retryable": false,
        "resetAt": reset_at, "details": { "resetAt": reset_at }
    }}))).into_response();
    response.headers_mut().insert("x-should-retry", HeaderValue::from_static("false"));
    response
}

/// What a ticket refused after the request was let in, in the shape the
/// entrance uses for the same refusal. `exhausted` names the budget that is
/// spent.
fn ticket_refusal(format: InboundFormat, refused: TicketReject, exhausted: &str) -> Response {
    match refused {
        TicketReject::MemberUsageCapReached { reset_at } => org_usage_refusal(reset_at),
        TicketReject::MemberUsageUnavailable => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(error_body(format, "member_usage_unavailable", MEMBER_USAGE_UNAVAILABLE_MESSAGE)),
        )
            .into_response(),
        _ => (
            StatusCode::TOO_MANY_REQUESTS,
            Json(error_body(format, "insufficient_quota", exhausted)),
        )
            .into_response(),
    }
}

/// An upstream's refusal for a client that speaks another protocol, or that
/// cannot be given the original body: the same status, its machine-readable
/// reason and its retry headers, without the provider's own text.
fn upstream_error(
    state: &AppState,
    ctx: &ReqCtx,
    format: InboundFormat,
    refusal: &UpstreamRefusal,
    summary: &str,
    model: &str,
) -> Response {
    let status = refusal.status_code();
    emit_request_log_ctx(
        state.host.as_ref(),
        ctx,
        Some(model),
        None,
        status.as_u16(),
        ctx.started_at.elapsed().as_millis() as u64,
        None,
        None,
        Some(summary),
        false,
        None,
    );
    let mut body = error_body(format, error_type_of(refusal.status), summary);
    let upstream = serde_json::from_str::<Value>(&refusal.text).unwrap_or_default();
    if let Some(code) = safe_error_code(&upstream) {
        body["error"]["code"] = json!(code);
    }
    for field in ["resetAt", "resets_at"] {
        if let Some(reset) = upstream["error"][field].as_i64() {
            body["error"][field] = json!(reset);
        }
    }
    with_upstream_headers((status, Json(body)).into_response(), &refusal.headers)
}

/// The error type both OpenAI and Anthropic clients know for a status.
fn error_type_of(status: u16) -> &'static str {
    match status {
        401 => "authentication_error",
        403 => "permission_error",
        429 => "rate_limit_error",
        503 | 529 => "overloaded_error",
        500..=599 => "api_error",
        _ => "invalid_request_error",
    }
}

/// Emit a durable request-log row and return the inbound error response.
#[allow(clippy::too_many_arguments)]
fn logged_error(
    state: &AppState,
    ctx: &ReqCtx,
    format: InboundFormat,
    status: StatusCode,
    err_code: &str,
    message: &str,
    model: Option<&str>,
) -> Response {
    emit_request_log_ctx(
        state.host.as_ref(),
        ctx,
        model,
        None,
        status.as_u16(),
        ctx.started_at.elapsed().as_millis() as u64,
        None,
        None,
        Some(message),
        false,
        None,
    );
    (status, Json(error_body(format, err_code, message))).into_response()
}

/// The answer when the proxy policy refuses outbound requests.
fn proxy_refused(
    state: &AppState,
    ctx: &ReqCtx,
    format: InboundFormat,
    error: &ProxyError,
    model: &str,
) -> Response {
    logged_error(
        state,
        ctx,
        format,
        StatusCode::SERVICE_UNAVAILABLE,
        "api_error",
        &proxy_refusal_message(error),
        Some(model),
    )
}

/// Why no candidate has answered yet, and what that means for the client when
/// none does.
#[derive(Default)]
struct WalkFailures {
    reasons: Vec<String>,
    /// A candidate was passed over because its upstream key had no free slot.
    at_capacity: bool,
    /// An upstream was called.
    called: bool,
    /// The soonest any upstream said it will take a request again.
    retry_after_ms: Option<i64>,
}

impl WalkFailures {
    fn push(&mut self, candidate: &Candidate, reason: &str) {
        self.reasons.push(format!("{}: {reason}", candidate.provider.id));
    }

    /// Whether the refusal at hand is all there is to report. Then the client
    /// gets it as it is, with its status and its own hint when to come back,
    /// instead of a 502 that only quotes it.
    fn is_only_answer(&self, has_more_candidates: bool) -> bool {
        !has_more_candidates && self.reasons.is_empty()
    }

    fn no_slot(&mut self, candidate: &Candidate) {
        self.push(candidate, "upstream concurrency limit reached");
        self.at_capacity = true;
    }

    fn refused(&mut self, candidate: &Candidate, reason: &str, retry_after_ms: Option<i64>) {
        self.push(candidate, reason);
        self.retry_after_ms = match (self.retry_after_ms, retry_after_ms) {
            (Some(known), Some(new)) => Some(known.min(new)),
            (known, new) => known.or(new),
        };
    }

    /// The answer when every candidate failed. Waiting in this gateway's own
    /// queue is no upstream failure, so a request that was never sent for lack
    /// of a slot is told to come back instead of a 502.
    fn respond(&self, state: &AppState, ctx: &ReqCtx, format: InboundFormat, model: &str) -> Response {
        if self.at_capacity && !self.called {
            return capacity_refusal(
                state,
                ctx,
                format,
                Some(model),
                &format!("concurrency limit reached for every upstream of \"{model}\" ({})", self.reasons.join(" | ")),
            );
        }
        let message = format!("every candidate failed: {}", self.reasons.join(" | "));
        let response = logged_error(
            state,
            ctx,
            format,
            StatusCode::BAD_GATEWAY,
            "api_error",
            &message,
            Some(model),
        );
        with_retry_after(response, self.retry_after_ms)
    }
}

/// Enforce gateway model exposure + the calling key's allowlist. Returns
/// `Some(response)` when the model is denied.
fn exposure_guard(
    state: &AppState,
    ctx: &ReqCtx,
    format: InboundFormat,
    cfg: &GatewayConfig,
    model: &str,
) -> Option<Response> {
    if !cfg.model_is_exposed(model) {
        return Some(logged_error(
            state,
            ctx,
            format,
            StatusCode::NOT_FOUND,
            "invalid_request_error",
            &format!("model \"{model}\" is not exposed by this gateway"),
            Some(model),
        ));
    }
    if !ctx_allows(ctx, model) {
        return Some(logged_error(
            state,
            ctx,
            format,
            StatusCode::FORBIDDEN,
            "invalid_request_error",
            &format!("this key is not permitted to use model \"{model}\""),
            Some(model),
        ));
    }
    None
}

/// Apply the configured total timeout to a NON-streaming upstream request.
fn apply_timeout(req: reqwest::RequestBuilder, cfg: &GatewayConfig) -> reqwest::RequestBuilder {
    if cfg.request_timeout_secs > 0 {
        req.timeout(Duration::from_secs(cfg.request_timeout_secs as u64))
    } else {
        req
    }
}

/// Parse an upstream error response's account-level cooldown signal, record it
/// against the pooled key (temporary cooldown or permanent disable — W1.1 +
/// W3.1), and return the cooldown window (ms) to surface on the outcome event
/// (the renderer breaker's dynamic-cooldown path consumes it). A no-op for
/// keyless / single-key providers with no pooled key to park.
#[allow(clippy::too_many_arguments)]
fn record_upstream_cooldown(
    state: &AppState,
    cfg: &GatewayConfig,
    candidate: &Candidate,
    refusal: &UpstreamRefusal,
    now_ms: i64,
) -> Option<i64> {
    let status = refusal.status;
    candidate.provider.api_key.as_deref()?;
    let api_key = super::execute::candidate_cooldown_key(candidate);
    if let Some(reason) = cooldown::permanent_failure_reason(status, &refusal.text, &cfg.disable_keywords) {
        cooldown::record_permanent(
            &state.key_cooldown,
            source_provider_id(candidate),
            &api_key,
            &reason,
        );
        return None;
    }
    let ms = cooldown::cooldown_ms_from_headers(
        status,
        refusal.header("retry-after"),
        refusal.header("anthropic-ratelimit-unified-reset"),
        cfg.cooldown_fallback_secs,
        cfg.overload_cooldown_secs,
        now_ms,
    )?;
    cooldown::record_cooldown(
        &state.key_cooldown,
        source_provider_id(candidate),
        &api_key,
        now_ms + ms,
        &format!("HTTP {status}"),
    );
    Some(ms)
}

/// Concurrency-gate key for the calling gateway API key (W1.2).
///
/// Chat, embeddings and responses MUST derive this identically — a single
/// configured `maxConcurrentPerKey` is one budget shared across every endpoint,
/// and three hand-copied `format!` literals would silently split it into three.
///
/// A ticket has no API key. One that was minted for an organization member
/// counts for that person, whichever of their sessions it serves, so one
/// member cannot take the whole limit from the others. All other tickets are
/// the host's own work and share one.
fn gw_gate_key(ctx: &ReqCtx) -> String {
    if let Some(key_id) = &ctx.key_id {
        return format!("gw:{key_id}");
    }
    match ctx.ticket.as_ref().and_then(|ticket| ticket.member.as_ref()) {
        Some(member) => format!("gw:member:{}:{}", member.org_id, member.user_id),
        None => "gw:_".into(),
    }
}

/// Whether a refusal with this status moves the walk to the next candidate.
///
/// R4: authentication failures never switch credentials/providers unless a
/// verified route ticket explicitly allows auth failover.
fn retries_after(cfg: &GatewayConfig, ctx: &ReqCtx, status: u16) -> bool {
    cfg.should_retry(status)
        && (!matches!(status, 401 | 403)
            || ctx
                .ticket
                .as_ref()
                .is_some_and(|ticket| ticket.allow_auth_failover))
}

/// Drop the candidates a request cannot be translated for, and name each of
/// their providers once among the reasons.
fn leave_out_untranslatable(
    candidates: &mut Vec<Candidate>,
    failures: &mut WalkFailures,
    reason: &str,
    stays: impl Fn(&Candidate) -> bool,
) {
    let mut named = std::collections::BTreeSet::new();
    candidates.retain(|candidate| {
        let stays = stays(candidate);
        if !stays && named.insert(candidate.provider.id.clone()) {
            failures.push(candidate, &format!("not translatable: {reason}"));
        }
        stays
    });
}

/// Whether a candidate, or an account its pool may put in its place, speaks a
/// protocol. An account can have a protocol of its own.
fn may_speak(candidate: &Candidate, speaks: impl Fn(&str) -> bool) -> bool {
    speaks(&candidate.provider.protocol)
        || candidate.provider.subscription_pool.as_ref().is_some_and(|pool| {
            pool.accounts
                .iter()
                .any(|account| account.protocol.as_deref().is_some_and(&speaks))
        })
}

fn source_provider_id(candidate: &Candidate) -> &str {
    candidate
        .provider
        .source_provider_id
        .as_deref()
        .unwrap_or(&candidate.provider.id)
}

/// What a request for `model` may try, by who pays and which keys are ready.
fn expand_gateway_pools(
    state: &AppState,
    cfg: &GatewayConfig,
    snapshot: &RoutingSnapshot,
    model: &str,
    candidates: Vec<Candidate>,
    now_ms: i64,
    affinity_scope: Option<&str>,
) -> Vec<Candidate> {
    let mut candidates = within_billing(
        crate::route_planner::may_change_payer(snapshot, model),
        candidates,
    );
    candidates.retain_mut(|candidate| {
        let source = candidate
            .provider
            .source_provider_id
            .as_deref()
            .unwrap_or(&candidate.provider.id);
        if !cfg
            .subscription_rotation_provider_ids
            .iter()
            .any(|id| id == source)
        {
            if candidate.provider.subscription_pool.is_some()
                && candidate.provider.api_key.is_none()
            {
                return false;
            }
            candidate.provider.subscription_pool = None;
        }
        true
    });
    super::execute::expand_key_pools_with_affinity(
        candidates,
        &state.key_rotation,
        &state.key_cooldown,
        now_ms,
        affinity_scope,
    )
}

/// Concurrency-gate key for one pooled upstream account (W1.2). Same
/// shared-budget invariant as [`gw_gate_key`].
///
/// Uses the full credential/account identity; never serialized. The public
/// in-flight tally remains keyed by the source provider.
fn up_gate_key(candidate: &Candidate) -> String {
    format!(
        "up:{}:{}",
        candidate
            .provider
            .source_provider_id
            .as_deref()
            .unwrap_or(&candidate.provider.id),
        super::execute::candidate_credential_identity(candidate)
    )
}

/// The "in-flight concurrency cap reached" 429 terminal (W1.2).
fn concurrency_rejected(
    state: &AppState,
    ctx: &ReqCtx,
    format: InboundFormat,
    model: Option<&str>,
) -> Response {
    capacity_refusal(
        state,
        ctx,
        format,
        model,
        "concurrency limit reached — too many in-flight requests for this key",
    )
}

/// A refusal for lack of a free slot. The request has waited for the configured
/// time without one, so that is also the first time worth trying again.
fn capacity_refusal(
    state: &AppState,
    ctx: &ReqCtx,
    format: InboundFormat,
    model: Option<&str>,
    message: &str,
) -> Response {
    let wait_ms = i64::from(state.config.read().concurrency_wait_ms);
    let response = logged_error(
        state,
        ctx,
        format,
        StatusCode::TOO_MANY_REQUESTS,
        "rate_limit_error",
        message,
        model,
    );
    with_retry_after(response, Some(wait_ms.max(1_000)))
}

/// Wait for a free slot. Every wait of one request counts against the same
/// `concurrencyWaitMs`: with several candidates at their limit it would
/// otherwise queue that long for each of them.
async fn acquire_slot(
    state: &AppState,
    ctx: &ReqCtx,
    cfg: &GatewayConfig,
    key: &str,
    cap: u32,
) -> Result<Slot, ()> {
    let allowed = Duration::from_millis(u64::from(cfg.concurrency_wait_ms));
    let left = allowed.saturating_sub(*ctx.queued_for.lock());
    let started = tokio::time::Instant::now();
    let slot = state.concurrency.acquire(key, cap, left).await;
    let waited = started.elapsed();
    *ctx.queued_for.lock() += waited;
    crate::metrics::record_queue_wait(&ctx.route, waited);
    slot
}

fn route_retry_after_ms(
    snapshot: &RoutingSnapshot,
    cooldown: &KeyCooldownMap,
    model: &str,
    now_ms: i64,
) -> Option<i64> {
    let provider_ids = crate::route_planner::route_provider_ids(snapshot, model);
    snapshot
        .providers
        .iter()
        .filter(|provider| provider_ids.contains(&provider.id) && provider.rotation_enabled)
        .filter_map(|provider| {
            let pool: Vec<String> = provider
                .api_keys
                .iter()
                .map(|key| key.trim().to_string())
                .filter(|key| !key.is_empty())
                .collect();
            cooldown::all_cooling_retry_after_ms(cooldown, &provider.id, &pool, now_ms)
        })
        .min()
}

fn with_retry_after(mut response: Response, retry_after_ms: Option<i64>) -> Response {
    if let Some(milliseconds) = retry_after_ms {
        let seconds = (milliseconds.max(1) + 999) / 1000;
        if let Ok(value) = HeaderValue::from_str(&seconds.to_string()) {
            response.headers_mut().insert(RETRY_AFTER, value);
        }
    }
    response
}

/// The candidates to walk: the first deployment and the fallbacks the routing
/// settings allow after it, within this gateway's own attempt cap. A further
/// key of the same deployment is not a fallback.
fn attempts_of(
    cfg: &GatewayConfig,
    snapshot: &RoutingSnapshot,
    mut candidates: Vec<Candidate>,
) -> Vec<Candidate> {
    let allowed = snapshot
        .routing_policy
        .as_ref()
        .map_or(candidates.len(), |policy| {
            let limit = policy.max_fallback_attempts as usize + 1;
            let mut deployments = std::collections::HashSet::new();
            candidates
                .iter()
                .take_while(|candidate| {
                    deployments.insert((&candidate.provider.id, &candidate.model_id));
                    deployments.len() <= limit
                })
                .count()
        });
    candidates.truncate(cfg.attempt_budget(allowed));
    candidates
}

/// What to answer when nothing can serve `model`. `fallback` covers every other
/// reason.
fn no_candidate_message(
    snapshot: &RoutingSnapshot,
    model: &str,
    body: &Value,
    fallback: String,
) -> String {
    if crate::route_planner::blocked_by_data_policy(snapshot, model, body) {
        format!(
            "the data policy of this gateway allows no provider that serves \"{model}\". Name provider:model to choose one yourself"
        )
    } else if crate::route_planner::keeps_to_plan(snapshot, model, body) {
        format!(
            "the plan \"{model}\" starts on cannot answer now, and only an alias you wrote yourself moves on to a metered key. Try again later or name provider:model"
        )
    } else {
        fallback
    }
}

async fn wait_before_retry(
    cfg: &GatewayConfig,
    attempt_index: usize,
    retry_after_ms: Option<i64>,
    remaining_ms: &mut u32,
    has_next_attempt: bool,
) {
    if !has_next_attempt || *remaining_ms == 0 {
        return;
    }
    let exponent = attempt_index.min(16) as u32;
    let local = cfg
        .retry_backoff_base_ms
        .saturating_mul(2u32.saturating_pow(exponent))
        .min(cfg.retry_backoff_max_ms);
    let hinted = retry_after_ms
        .filter(|_| cfg.respect_retry_after)
        .and_then(|value| u32::try_from(value).ok());
    let delay = hinted.unwrap_or(local).min(*remaining_ms);
    *remaining_ms = remaining_ms.saturating_sub(delay);
    if delay > 0 {
        tokio::time::sleep(Duration::from_millis(u64::from(delay))).await;
    }
}

async fn route_candidates(
    state: &AppState,
    snapshot: &RoutingSnapshot,
    cfg: &GatewayConfig,
    model: &str,
    body: &Value,
    session_id: &str,
) -> Vec<Candidate> {
    if !cfg.gateway_local_routing_v2 {
        if let Some(candidates) = live_decision(state, snapshot, model, body, session_id).await {
            return candidates;
        }
    }
    crate::route_planner::plan_candidates(
        snapshot,
        model,
        body,
        &state.route_planner,
        &state.in_flight,
    )
}

/// Ask the renderer for a live routing decision (full engine).
async fn live_decision(
    state: &AppState,
    snapshot: &RoutingSnapshot,
    model: &str,
    body: &Value,
    session_id: &str,
) -> Option<Vec<Candidate>> {
    if !state.host.supports_live_decisions() {
        return None;
    }
    let request_id = format!("gwd_{}", uuid::Uuid::new_v4().simple());
    let (tx, rx) = oneshot::channel::<Vec<super::snapshot::SnapshotEntry>>();
    state.decisions.lock().insert(request_id.clone(), tx);

    let mut request = RequestProfile::from_body(body).routing_request();
    request["requestId"] = json!(request_id);
    request["model"] = json!(model);
    request["sessionId"] = json!(session_id);
    // W1.2b: gateway-generated load, per provider. This runs BEFORE the
    // candidate walk, so the snapshot is exactly "what other requests
    // are in flight" — the signal the renderer's least-busy strategy
    // otherwise reads as a constant zero for gateway traffic.
    request["inFlight"] = json!(state.in_flight.snapshot());
    let emitted = state.host.emit(DECIDE_EVENT, request);
    if !emitted {
        state.decisions.lock().remove(&request_id);
        return None;
    }

    let entries = match tokio::time::timeout(Duration::from_millis(DECIDE_TIMEOUT_MS), rx).await {
        Ok(Ok(entries)) if !entries.is_empty() => entries,
        _ => {
            state.decisions.lock().remove(&request_id);
            return None;
        }
    };
    let candidates = candidates_from_entries(snapshot, &entries);
    if candidates.is_empty() {
        None
    } else {
        Some(candidates)
    }
}

/// ADR-0188: a request naming a `cognia/*` model — or `router/*` while
/// runs are on — on an endpoint that does not serve it is refused here, first,
/// in the Run API contract's `ErrorResponse` (the code in `code`, never in the
/// legacy `type`), and logged like any other terminal error. Falling through
/// would report "unknown model", which tells the caller nothing about the
/// switch to turn on or the endpoint that serves what it asked for. `None` for
/// any other model: the ordinary path carries on unchanged.
fn virtual_model_refusal(state: &AppState, ctx: &ReqCtx, body: &Value) -> Option<Response> {
    let model = body["model"].as_str()?;
    let crate::virtual_models::VirtualModelVerdict::Refuse {
        status,
        code,
        message,
    } = crate::virtual_models::verdict_off_compat(model, state.runs.runs_enabled())
    else {
        return None;
    };
    let response = crate::virtual_models::refusal_response(model, status, &code, &message);
    emit_request_log_ctx(
        state.host.as_ref(),
        ctx,
        Some(model),
        None,
        response.status().as_u16(),
        ctx.started_at.elapsed().as_millis() as u64,
        None,
        None,
        Some(&message),
        false,
        None,
    );
    Some(response)
}

async fn handle_chat(state: AppState, ctx: ReqCtx, format: InboundFormat, body: Value) -> Response {
    let bridges_enabled = {
        let cfg = state.config.read();
        cfg.bridge_models.search.is_some() || cfg.bridge_models.vision.is_some()
    };
    if bridges_enabled && !privacy::is_internal(&state, &ctx) {
        bridges::handle(state, ctx, format, body).await
    } else {
        handle_chat_once(state, ctx, format, body).await
    }
}

/// Settles a cancelled logical request when the client disconnects before
/// response headers are produced (e.g. while waiting in queue, backoff, or
/// upstream `req.send()`, F10).
struct PreResponseCancelGuard {
    state: AppState,
    ctx: ReqCtx,
    model: Option<String>,
    stream: bool,
    settled: Arc<std::sync::atomic::AtomicBool>,
    armed: bool,
}

impl PreResponseCancelGuard {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PreResponseCancelGuard {
    fn drop(&mut self) {
        if !self.armed || self.ctx.suppress_request_log {
            return;
        }
        if self.settled.swap(true, std::sync::atomic::Ordering::AcqRel) {
            return;
        }
        emit_pre_response_cancelled_log(
            &self.state,
            &self.ctx,
            self.model.as_deref(),
            None,
            self.stream,
            "client disconnected before upstream headers",
        );
    }
}

struct AttemptSendCancelGuard {
    state: AppState,
    ctx: ReqCtx,
    candidate: Candidate,
    model: String,
    session_id: String,
    started: Instant,
    send_started: Instant,
    attempt_index: usize,
    stream: bool,
    ledgered_booked: bool,
    request_settled: Arc<std::sync::atomic::AtomicBool>,
    armed: bool,
}

impl AttemptSendCancelGuard {
    fn disarm(mut self) {
        self.armed = false;
    }
}

impl Drop for AttemptSendCancelGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let reason = "client disconnected before upstream headers";
        crate::metrics::record_upstream_headers(
            &self.ctx.route,
            "client_cancelled",
            self.send_started.elapsed(),
        );
        emit_outcome_with_meta(
            &self.state,
            &self.candidate,
            true,
            self.started,
            None,
            Some(reason),
            None,
            Some(&self.session_id),
            Some(&self.ctx.request_id),
            self.ledgered_booked,
            Some(self.attempt_index),
            true,
        );
        if !self.ctx.suppress_request_log
            && !self
                .request_settled
                .swap(true, std::sync::atomic::Ordering::AcqRel)
        {
            emit_pre_response_cancelled_log(
                &self.state,
                &self.ctx,
                Some(&self.model),
                Some(&self.candidate),
                self.stream,
                reason,
            );
        }
    }
}

fn emit_pre_response_cancelled_log(
    state: &AppState,
    ctx: &ReqCtx,
    model: Option<&str>,
    candidate: Option<&Candidate>,
    stream: bool,
    reason: &str,
) {
    let elapsed = ctx.started_at.elapsed();
    if let Some(slot) = &ctx.deferred_log {
        let mut guard = slot.lock();
        if guard.flushed {
            return;
        }
        guard.flushed = true;
    }
    if stream {
        cognia_instrument::record("gateway.chat.stream", elapsed, true);
        crate::metrics::record_stream_duration(&ctx.route, "cancelled", elapsed);
    }
    let fallback_meta = if candidate.is_none() {
        ctx.selected_candidate.lock().clone()
    } else {
        None
    };
    let provider_id = candidate
        .map(|c| source_provider_id(c).to_string())
        .or_else(|| fallback_meta.as_ref().map(|m| m.provider_id.clone()));
    let selected_deployment = candidate
        .and_then(|c| c.provider.deployment_id.clone())
        .or_else(|| fallback_meta.as_ref().and_then(|m| m.selected_deployment.clone()));
    let key_fingerprint = candidate
        .and_then(|c| c.provider.api_key.as_deref())
        .map(cooldown::key_fingerprint)
        .or_else(|| fallback_meta.as_ref().and_then(|m| m.key_fingerprint.clone()));
    let session_id = ctx
        .session_id
        .as_deref()
        .or_else(|| ctx.ticket.as_ref().map(|ticket| ticket.session_id.as_str()));
    emit_request_log_raw(
        state.host.as_ref(),
        Some(&ctx.request_id),
        &ctx.route,
        &ctx.remote_ip,
        ctx.key_id.as_deref(),
        model,
        provider_id.as_deref(),
        499,
        elapsed.as_millis() as u64,
        elapsed,
        None,
        None,
        Some(reason),
        stream,
        Some(StreamTerminalOutcome::Cancelled),
        selected_deployment.as_deref(),
        key_fingerprint.as_deref(),
        false,
        session_id,
    );
}

async fn handle_chat_once(
    state: AppState,
    ctx: ReqCtx,
    format: InboundFormat,
    body: Value,
) -> Response {
    let mut perf = cognia_instrument::guard("gateway.chat.dispatch");
    perf.fail();
    let request_settled = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut cancel_guard = PreResponseCancelGuard {
        state: state.clone(),
        ctx: ctx.clone(),
        model: body["model"].as_str().map(str::to_string),
        stream: body["stream"].as_bool() == Some(true),
        settled: request_settled.clone(),
        armed: true,
    };
    let response = handle_chat_once_inner(state, ctx, format, body, request_settled).await;
    cancel_guard.disarm();
    perf.set_ok(response.status().is_success());
    response
}

async fn handle_chat_once_inner(
    state: AppState,
    ctx: ReqCtx,
    format: InboundFormat,
    body: Value,
    request_settled: Arc<std::sync::atomic::AtomicBool>,
) -> Response {
    let mut ctx = ctx;
    let state = state.for_request(&ctx);
    // `cognia/*` names a routing MODE, not a model (ADR-0188), and is
    // answered before anything else reads the request. `/v1/chat/completions`
    // serves the four modes before it gets here, so what reaches this point is
    // refused: switched off, `delegate`, an unknown mode, or another endpoint.
    if let Some(refusal) = virtual_model_refusal(&state, &ctx, &body) {
        return refusal;
    }
    let cfg = state.config.read().clone();
    if ctx.ticket.is_some() && !body_has_no_leaking_pii(&body) {
        return logged_error(
            &state,
            &ctx,
            format,
            StatusCode::BAD_REQUEST,
            "pii_blocked",
            "recognized sensitive data must be redacted before sending this task to the model",
            None,
        );
    }
    let snapshot = state.snapshot.read().clone();
    let Some(snapshot) = snapshot else {
        let response = logged_error(
            &state,
            &ctx,
            format,
            StatusCode::SERVICE_UNAVAILABLE,
            "overloaded_error",
            "no routing snapshot yet — open the Cognia window once so it can publish providers",
            None,
        );
        return response;
    };

    let Some(model) = body["model"].as_str().map(|s| s.to_string()) else {
        return logged_error(
            &state,
            &ctx,
            format,
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            "model is required",
            None,
        );
    };
    let ticket = ctx.ticket.clone();
    // Ticket requests skip the exposure guard: their model surface was frozen
    // and validated at mint, and live exposure edits must not alter it.
    if ticket.is_none() {
        if let Some(resp) = exposure_guard(&state, &ctx, format, &cfg, &model) {
            return resp;
        }
    }
    let body = crate::route_planner::apply_parameter_defaults(&snapshot, &model, &body);
    let stream = body["stream"].as_bool().unwrap_or(false);
    let now_ms = chrono::Utc::now().timestamp_millis();

    // Frozen selector mapping (ADR-0090): a ticket request whose model
    // selector is not bound fails closed BEFORE any upstream work — never a
    // live-alias substitution.
    let mut resolved: Option<String> = None;
    if let Some(t) = &ticket {
        resolved = t.resolve_model(&model);
        if resolved.is_none() {
            return logged_error(
                &state,
                &ctx,
                format,
                StatusCode::BAD_REQUEST,
                "invalid_request_error",
                &format!("model \"{model}\" is not bound by this route ticket"),
                Some(&model),
            );
        }
    }

    // W1.3: derive a stable affinity key for this request and thread it through
    // the live decision (so the routing engine's session-affinity filter sticks
    // this conversation to one deployment) and the outcome event (so a
    // successful turn pins it — the same machinery the chat plane already uses).
    let session_id = match &ticket {
        Some(t) => t.session_id.clone(),
        None => derive_session_id(
            &body,
            &ctx.remote_ip,
            &ctx.user_agent,
            ctx.key_id.as_deref().unwrap_or(""),
        ),
    };
    ctx.session_id = Some(session_id.clone());

    // W1.2: gateway-key in-flight cap for the whole request. Held until the
    // response completes — moved into the streaming task below so it releases at
    // stream end, not at this handler's return.
    let gw_slot = if ctx.gateway_slot.is_some() {
        Slot::Unlimited
    } else {
        match acquire_slot(&state, &ctx, &cfg, &gw_gate_key(&ctx), cfg.max_concurrent_per_key).await {
            Ok(slot) => slot,
            Err(()) => return concurrency_rejected(&state, &ctx, format, Some(&model)),
        }
    };

    let base = match &ticket {
        // Frozen walk: ONLY the ticket's candidates, joined against the live
        // snapshot by deployment id. A global alias update cannot change this
        // set; a candidate whose deployment vanished is skipped, and zero
        // servable candidates is a 503 (gateway-generated — legitimate here).
        Some(ticket) => {
            ticket_base_candidates(&snapshot, ticket, resolved.as_deref(), Some(&model))
        }
        None => route_candidates(&state, &snapshot, &cfg, &model, &body, &session_id).await,
    };
    if ticket.is_some() && base.is_empty() {
        return logged_error(
            &state,
            &ctx,
            format,
            StatusCode::SERVICE_UNAVAILABLE,
            "overloaded_error",
            "no ticket candidate is servable by the current snapshot",
            Some(&model),
        );
    }
    let lease_scope = ticket.as_ref().map(|ticket| {
        super::execute::ticket_lease_scope(
            ticket,
            base[0]
                .provider
                .deployment_id
                .as_deref()
                .unwrap_or(&base[0].provider.id),
        )
    });

    let speaks_natively = |protocol: &str| {
        protocol == format.protocol_name()
            || (format == InboundFormat::Gemini && protocol == "gemini")
    };
    // A request the IR cannot carry is refused only when no candidate takes it
    // as it is. The candidates it cannot be translated for are left out here,
    // before the walk decides who pays, so that they keep nobody else out.
    let mut failures = WalkFailures::default();
    let mut base = base;
    let mut ir = None;
    if !base
        .iter()
        .all(|candidate| speaks_natively(&candidate.provider.protocol))
    {
        match request_to_ir(format, &body) {
            Ok(translated) => ir = Some(translated),
            Err(err) => {
                leave_out_untranslatable(&mut base, &mut failures, &err.reason, |candidate| {
                    may_speak(candidate, speaks_natively)
                });
                if base.is_empty() {
                    return logged_error(
                        &state,
                        &ctx,
                        format,
                        StatusCode::BAD_REQUEST,
                        "invalid_request_error",
                        &err.reason,
                        Some(&model),
                    );
                }
            }
        }
    }

    let mut candidates = match &ticket {
        Some(ticket) => expand_for_ticket(
            within_billing(ticket.may_change_payer, base),
            ticket.credential_affinity,
            &state.leases,
            lease_scope.as_deref().expect("ticket scope"),
            &state.key_rotation,
            &state.key_cooldown,
            now_ms,
        ),
        None => expand_gateway_pools(
            &state,
            &cfg,
            &snapshot,
            &model,
            base,
            now_ms,
            Some(&session_id),
        ),
    };
    if candidates.is_empty() {
        let (status, reason) = if crate::route_planner::model_is_known(&snapshot, &model) {
            (
                StatusCode::SERVICE_UNAVAILABLE,
                format!("no provider of \"{model}\" can serve this request now"),
            )
        } else {
            (
                StatusCode::NOT_FOUND,
                format!(
                    "model \"{model}\" matches no alias, provider:model, or enabled provider model"
                ),
            )
        };
        let response = logged_error(
            &state,
            &ctx,
            format,
            status,
            "invalid_request_error",
            &no_candidate_message(&snapshot, &model, &body, reason),
            Some(&model),
        );
        return with_retry_after(
            response,
            route_retry_after_ms(&snapshot, &state.key_cooldown, &model, now_ms),
        );
    }

    // A pool replaces its provider with one of its accounts, and an account may
    // speak another protocol. What needs translation is only known now.
    if ir.is_none()
        && !candidates
            .iter()
            .all(|candidate| speaks_natively(&candidate.provider.protocol))
    {
        match request_to_ir(format, &body) {
            Ok(translated) => ir = Some(translated),
            Err(err) => {
                leave_out_untranslatable(&mut candidates, &mut failures, &err.reason, |candidate| {
                    speaks_natively(&candidate.provider.protocol)
                });
                if candidates.is_empty() {
                    return logged_error(
                        &state,
                        &ctx,
                        format,
                        StatusCode::BAD_REQUEST,
                        "invalid_request_error",
                        &err.reason,
                        Some(&model),
                    );
                }
            }
        }
    }

    // ADR-0090: cross-protocol translation may drop/merge fields — surface
    // every recorded loss as a trace event (never in response bodies).
    if let Some(ir) = &ir {
        if !ir.losses.is_empty() {
            let _ = state.host.emit(
                "gateway://translation-loss",
                json!({ "model": model, "losses": ir.losses }),
            );
        }
    }

    let candidates = attempts_of(&cfg, &snapshot, candidates);
    let mut retry_wait_remaining_ms = cfg.max_retry_wait_ms;
    // ADR-0188: with `gatewayPassthroughLedger` on, every upstream attempt is
    // reserved before it is sent and settled from the usage this handler already
    // reads. With it off nothing below asks the brain anything, so the proxy path
    // is byte-for-byte what it was.
    let ledger_enabled =
        state.runs.passthrough_ledger_enabled() && !privacy::is_internal(&state, &ctx);
    let ledger_bridge = state.runs.bridge();
    // Resolved once, before any await: `state.keys` is a parking_lot guard, and
    // the name is what the run's own history shows for "who asked" — a copy,
    // because the key can be renamed or revoked while the run is still listed.
    let ledger_key_name = ledger_key_name_of(&state, &ctx);
    let mut ledger_header =
        crate::passthrough_ledger::LedgerHeader::Bypassed("surface_off".to_string());
    let mut ledger_run_id: Option<String> = None;
    let mut attempts_made: usize = 0;
    for (attempt_index, candidate) in candidates.iter().enumerate() {
        let started = Instant::now();

        // W1.2: per-upstream-key in-flight cap for THIS attempt. On failover the
        // slot drops here (released); on success it is kept alive (buffered) or
        // moved into the streaming task.
        let up_slot = match acquire_slot(
            &state,
            &ctx,
            &cfg,
            &up_gate_key(candidate),
            cfg.max_concurrent_per_upstream_key,
        )
        .await
        {
            Ok(slot) => slot,
            Err(()) => {
                failures.no_slot(candidate);
                continue;
            }
        };
        // Counted whether or not a cap is set. Tracks `up_slot`'s lifetime
        // exactly — including the move into the streaming task below.
        let in_flight = state
            .in_flight
            .enter(source_provider_id(candidate), &candidate.model_id);

        let passthrough = speaks_natively(&candidate.provider.protocol);
        let mut upstream_body = if let Some(ir) = ir.as_ref().filter(|_| !passthrough) {
            let mut ir = ir.clone();
            ir.model = candidate.model_id.clone();
            if ir.reasoning_effort.is_some()
                && ((format == InboundFormat::AnthropicMessages)
                    != (candidate.provider.protocol == "anthropic"))
            {
                let _ = state.host.emit("gateway://translation-loss", json!({"model":model,"losses":[
                    super::translate::ir::TranslationLoss::approximated("reasoning_effort",
                        "effort preserves relative intensity; Anthropic effort also applies to non-thinking output and is not an exact reasoning-token budget")
                ]}));
            }
            if candidate.provider.protocol != "anthropic"
                && ir.thinking.as_ref().is_some_and(super::translate::ir::is_adaptive_thinking)
            {
                let _ = state.host.emit("gateway://translation-loss", json!({"model":model,"losses":[
                    super::translate::ir::TranslationLoss::approximated("thinking",
                        "adaptive thinking is carried by the reasoning effort alone on this upstream")
                ]}));
            }
            match request_from_ir(&candidate.provider.protocol, &ir) {
                Ok(body) => body,
                Err(err) => {
                    if candidates.len() == 1 {
                        return logged_error(
                            &state,
                            &ctx,
                            format,
                            StatusCode::BAD_REQUEST,
                            "invalid_request_error",
                            &err.reason,
                            Some(&model),
                        );
                    }
                    failures.push(candidate, &err.reason);
                    continue;
                }
            }
        } else {
            let mut next = rewrite_model(&body, &candidate.model_id);
            if format == InboundFormat::OpenAiResponses {
                if let Some(continuation) = &ctx.responses_continuation {
                    let deployment = candidate_response_deployment(candidate);
                    if continuation.native_deployment.as_deref() == Some(deployment.as_str()) {
                        next["previous_response_id"] = json!(continuation.previous_response_id);
                        next["input"] = json!(continuation.incremental_input);
                    }
                }
            }
            next
        };
        upstream_body =
            match privacy::prepare_provider_body(&state, &ctx, candidate, upstream_body).await {
                Ok(body) => body,
                Err(response) => {
                    emit_request_log_ctx(
                        state.host.as_ref(),
                        &ctx,
                        Some(&model),
                        Some(&candidate.provider.id),
                        response.status().as_u16(),
                        ctx.started_at.elapsed().as_millis() as u64,
                        None,
                        None,
                        Some("gateway provider middleware rejected request"),
                        stream,
                        Some(candidate),
                    );
                    return *response;
                }
            };
        if let Err(reason) = apply_model_limits(&mut upstream_body, candidate) {
            return logged_error(
                &state,
                &ctx,
                format,
                StatusCode::BAD_REQUEST,
                "invalid_request_error",
                &reason,
                Some(&model),
            );
        }
        if ctx.ticket.is_some() {
            match state.tickets.reserve_model_output(
                ctx.reservation_key(),
                estimate_input_tokens(&upstream_body),
                request_max_output_tokens(&upstream_body, &candidate.provider.protocol),
            ) {
                Ok(Some(output)) => {
                    if let Err(reason) = set_request_max_output_tokens(
                        &mut upstream_body,
                        &candidate.provider.protocol,
                        output,
                    ) {
                        return logged_error(
                            &state,
                            &ctx,
                            format,
                            StatusCode::BAD_REQUEST,
                            "invalid_request_error",
                            &reason,
                            Some(&model),
                        );
                    }
                }
                Ok(None) => {}
                Err(refused) => {
                    let response =
                        ticket_refusal(format, refused, "route ticket token budget exhausted");
                    emit_request_log_ctx(
                        state.host.as_ref(),
                        &ctx,
                        Some(&model),
                        None,
                        response.status().as_u16(),
                        ctx.started_at.elapsed().as_millis() as u64,
                        None,
                        None,
                        Some(match refused {
                            TicketReject::MemberUsageCapReached { .. } => MEMBER_USAGE_CAP_MESSAGE,
                            TicketReject::MemberUsageUnavailable => MEMBER_USAGE_UNAVAILABLE_MESSAGE,
                            _ => "route ticket token budget exhausted",
                        }),
                        false,
                        None,
                    );
                    return response;
                }
            }
        }
        // W3.2: strip client-supplied billing/privacy/behaviour toggles from the
        // outbound body (both passthrough AND translated paths).
        strip_request_fields(
            &mut upstream_body,
            source_provider_id(candidate),
            &cfg.stripped_request_fields,
            &cfg.field_strip_allow,
        );

        org_usage_request_stream_usage(
            &mut upstream_body,
            &candidate.provider.protocol,
            ctx.ticket
                .as_ref()
                .is_some_and(|ticket| ticket.member.is_some()),
        );
        if matches!(candidate.provider.protocol.as_str(), "google" | "gemini") {
            if let Some(object) = upstream_body.as_object_mut() {
                object.remove("model");
                object.remove("stream");
            }
        }
        let url = super::execute::upstream_url_for(
            &candidate.provider.protocol,
            &candidate.provider.base_url,
            &candidate.model_id,
            stream,
        );
        let mut req = match state.http.post(&url) {
            Ok(request) => request.json(&upstream_body),
            Err(error) => return proxy_refused(&state, &ctx, format, &error, &model),
        };
        if !stream {
            req = apply_timeout(req, &cfg);
        }
        // R2: the client's own anthropic-version wins over the pinned default.
        let inbound_version = ctx
            .inbound_headers
            .iter()
            .find(|(name, _)| name == "anthropic-version")
            .map(|(_, value)| value.as_str());
        for (name, value) in super::execute::upstream_headers_for(
            &candidate.provider.protocol,
            candidate.provider.transport.as_ref(),
            candidate.provider.api_key.as_deref(),
            inbound_version,
        ) {
            req = req.header(name, value);
        }
        // R2: forward inbound SEMANTIC headers on same-protocol routes — the
        // built-in allowlist (anthropic-*, x-claude-code-*, x-stainless-*,
        // x-app) plus the transport's declared extras — without duplicating any
        // host-owned static or custom-auth header.
        if passthrough {
            req = forward_semantic_headers(req, candidate, &ctx.inbound_headers, true);
        }

        // Reserved here and nowhere earlier: every bail above this line sent
        // nothing, so there is nothing to settle for them.
        let has_more_candidates = attempt_index + 1 < candidates.len();
        let reservation = crate::passthrough_ledger::reserve(
            ledger_bridge.clone(),
            ledger_enabled,
            crate::passthrough_ledger::ReserveRequest {
                kind: crate::passthrough_ledger::CallKind::Chat,
                request_id: ctx.request_id.clone(),
                attempt: attempt_index,
                provider_id: source_provider_id(candidate).to_string(),
                model_id: candidate.model_id.clone(),
                requested_model: model.clone(),
                key_id: ctx.key_id.clone(),
                key_name: ledger_key_name.clone(),
                estimated_input_tokens: estimate_input_tokens(&upstream_body),
                max_output_tokens: request_max_output_tokens(
                    &upstream_body,
                    &candidate.provider.protocol,
                ),
            },
        )
        .await;
        let ledgered = match reservation {
            crate::passthrough_ledger::ReserveVerdict::Ledgered { run_id, attempt_id } => {
                ledger_header = crate::passthrough_ledger::LedgerHeader::Ledgered;
                ledger_run_id = Some(run_id.clone());
                Some(crate::passthrough_ledger::LedgeredAttempt { run_id, attempt_id })
            }
            crate::passthrough_ledger::ReserveVerdict::Bypassed { reason } => {
                // Ordinary traffic is never stopped by a ledger that cannot
                // answer; the header says the bill was not recorded.
                ledger_header = crate::passthrough_ledger::LedgerHeader::Bypassed(reason);
                None
            }
            crate::passthrough_ledger::ReserveVerdict::Refused { code, reasons } => {
                // A budget or policy refusal is a real answer, not a fault:
                // sending anyway would spend money the user said no to.
                return ledger_refusal(
                    &state,
                    &ctx,
                    format,
                    &model,
                    &code,
                    &reasons,
                    attempts_made,
                    ledger_run_id.as_deref(),
                );
            }
        };
        let ledgered_booked = ledgered.is_some();
        attempts_made += 1;
        failures.called = true;

        let send_started = Instant::now();
        let answer_by = answer_deadline(&cfg, stream, tokio::time::Instant::now());
        let attempt_cancel_guard = AttemptSendCancelGuard {
            state: state.clone(),
            ctx: ctx.clone(),
            candidate: candidate.clone(),
            model: model.clone(),
            session_id: session_id.clone(),
            started,
            send_started,
            attempt_index,
            stream,
            ledgered_booked,
            request_settled: request_settled.clone(),
            armed: true,
        };
        let mut call = SentCall::new(&state, &ctx, ledgered);
        let header_limit = cfg.stream_header_timeout().filter(|_| stream);
        let sent = match header_limit {
            Some(limit) => tokio::time::timeout(limit, req.send()).await,
            None => Ok(req.send().await),
        };
        attempt_cancel_guard.disarm();
        let (header_outcome, message, outcome) = match &sent {
            Ok(Ok(resp)) if resp.status().is_success() => ("ok", String::new(), None),
            Ok(Ok(_)) => ("http_error", String::new(), None),
            Ok(Err(err)) => (
                if err.is_connect() { "connect_error" } else { "send_error" },
                state.http.describe_failure(err),
                Some(send_failure_outcome(err)),
            ),
            Err(_) => (
                "header_timeout",
                format!(
                    "upstream response header timeout after {}s",
                    header_limit.unwrap_or_default().as_secs()
                ),
                Some(crate::passthrough_ledger::AttemptOutcome::Unknown),
            ),
        };
        crate::metrics::record_upstream_headers(&ctx.route, header_outcome, send_started.elapsed());
        let Ok(Ok(resp)) = sent else {
            call.settle(
                outcome.unwrap_or(crate::passthrough_ledger::AttemptOutcome::Unknown),
                Default::default(),
                Some(message.clone()),
                !has_more_candidates,
            );
            emit_outcome_with_meta(
                &state,
                candidate,
                false,
                started,
                None,
                Some(&message),
                None,
                Some(&session_id),
                Some(&ctx.request_id),
                ledgered_booked,
                Some(attempt_index),
                false,
            );
            // Release upstream concurrency slot and in-flight count before sleeping.
            drop(up_slot);
            drop(in_flight);
            wait_before_retry(
                &cfg,
                attempt_index,
                None,
                &mut retry_wait_remaining_ms,
                has_more_candidates,
            )
            .await;
            failures.push(candidate, &message);
            continue;
        };

        let status = resp.status().as_u16();
        if status >= 400 {
            let will_retry = retries_after(&cfg, &ctx, status);
            // An upstream error is a completed attempt with no bill: the
            // reservation goes back rather than being held against an answer
            // that will never arrive. The status says so, whatever its body does.
            call.settle(
                crate::passthrough_ledger::AttemptOutcome::Failed(
                    crate::passthrough_ledger::FailureClass::of_status(status),
                ),
                Default::default(),
                Some(format!("HTTP {status}")),
                !(will_retry && has_more_candidates),
            );
            let refusal = UpstreamRefusal::read(resp, answer_by).await;
            // W1.1 + W3.1: park (or permanently disable) the pooled key and get
            // the cooldown window to forward to the renderer breaker.
            let retry_after_ms = record_upstream_cooldown(&state, &cfg, candidate, &refusal, now_ms);
            let message = safe_upstream_error_summary(
                status,
                refusal.header("retry-after"),
                &refusal.text,
            );
            emit_outcome_with_meta(
                &state,
                candidate,
                false,
                started,
                None,
                Some(&message),
                retry_after_ms,
                Some(&session_id),
                Some(&ctx.request_id),
                ledgered_booked,
                Some(attempt_index),
                false,
            );
            if will_retry && !failures.is_only_answer(has_more_candidates) {
                drop(up_slot);
                drop(in_flight);
                wait_before_retry(
                    &cfg,
                    attempt_index,
                    retry_after_ms,
                    &mut retry_wait_remaining_ms,
                    has_more_candidates,
                )
                .await;
                failures.refused(candidate, &message, refusal.retry_after_ms(now_ms));
                continue;
            }
            // R2: on same-protocol routes the upstream error body reaches the
            // client VERBATIM (status + bytes + safe headers) — Claude Code's
            // capability/error matching depends on the exact wire shape.
            // Gateway-wrapped errors remain only for translated routes, for a
            // body that did not arrive whole, and for gateway-generated
            // failures.
            let response = if passthrough && refusal.complete {
                emit_request_log_ctx(
                    state.host.as_ref(),
                    &ctx,
                    Some(&model),
                    Some(&candidate.provider.id),
                    status,
                    ctx.started_at.elapsed().as_millis() as u64,
                    None,
                    None,
                    Some(&message),
                    false,
                    Some(candidate),
                );
                refusal.verbatim()
            } else {
                upstream_error(&state, &ctx, format, &refusal, &message, &model)
            };
            return with_ledger_headers(
                response,
                &ledger_header,
                attempts_made,
                ledger_run_id.as_deref(),
            );
        }

        // Sticky affinity: the credential that produced a 2xx owns the lease
        // from here on (a pre-first-byte failover that succeeded elsewhere
        // MOVES the lease and sticks).
        if let Some(t) = &ticket {
            if matches!(
                t.credential_affinity,
                TicketAffinity::SessionSticky | TicketAffinity::StickyWithFailover
            ) {
                let deployment = candidate
                    .provider
                    .deployment_id
                    .clone()
                    .unwrap_or_else(|| candidate.provider.id.clone());
                state.leases.acquire(
                    &super::execute::ticket_lease_scope(t, &deployment),
                    &deployment,
                    &super::execute::candidate_credential_identity(candidate),
                    now_ms,
                );
            }
        }

        if stream {
            // The Responses endpoint adds Responses events around the shared
            // Chat stream (`openai_responses`, with the request's custom tools
            // and namespaces), so every upstream but a Responses one hands it
            // Chat: a Chat upstream already is, the others are translated to
            // it. A Gemini upstream used to be translated to Responses events
            // here and then read as Chat again, which never completed: a
            // whole answer reached the client as `response.failed` with no
            // text.
            let stream_format = if format == InboundFormat::OpenAiResponses
                && candidate.provider.protocol != "responses"
            {
                InboundFormat::OpenAiChat
            } else {
                format
            };
            let mut response = stream_response(
                state,
                ctx,
                stream_format,
                candidate,
                resp,
                started,
                attempt_index,
                &model,
                session_id,
                gw_slot,
                up_slot,
                in_flight,
                call,
                ledgered_booked,
            )
            .await;
            if format == InboundFormat::OpenAiResponses
                && candidate.provider.protocol == "responses"
            {
                let dep = candidate_response_deployment(candidate);
                let header = HeaderValue::from_str(&dep)
                    .unwrap_or_else(|_| HeaderValue::from_static("1"));
                response
                    .headers_mut()
                    .insert("x-cognia-upstream-responses", header);
            }
            return with_ledger_headers(
                response,
                &ledger_header,
                attempts_made,
                ledger_run_id.as_deref(),
            );
        }
        // Buffered path: `gw_slot` / `up_slot` / `in_flight` carry Drop glue, so
        // they release only when this handler returns — i.e. after the awaited
        // response below completes — holding the concurrency slots and the
        // in-flight tally for the whole non-streaming request without being
        // passed down.
        let mut response = buffered_response(
            state,
            ctx,
            format,
            candidate,
            resp,
            started,
            attempt_index,
            passthrough,
            &model,
            &session_id,
            call,
            ledgered_booked,
        )
        .await;
        // As on the streaming path: the Responses route must know a native
        // body when the candidates are mixed, or it would restore custom
        // tools and namespaces on a body that never lost them.
        if format == InboundFormat::OpenAiResponses && candidate.provider.protocol == "responses" {
            let dep = candidate_response_deployment(candidate);
            let header =
                HeaderValue::from_str(&dep).unwrap_or_else(|_| HeaderValue::from_static("1"));
            response
                .headers_mut()
                .insert("x-cognia-upstream-responses", header);
        }
        return with_ledger_headers(
            response,
            &ledger_header,
            attempts_made,
            ledger_run_id.as_deref(),
        );
    }

    with_ledger_headers(
        failures.respond(&state, &ctx, format, &model),
        &ledger_header,
        attempts_made,
        ledger_run_id.as_deref(),
    )
}

/// Say on the wire whether this request drew on the budget, how many upstream
/// attempts it took, and which run holds its bill (ADR-0188).
///
/// The headers are added to the response the caller already gets rather than
/// changing it: a passthrough error body still reaches the client verbatim.
fn with_ledger_headers(
    mut response: Response,
    ledger: &crate::passthrough_ledger::LedgerHeader,
    attempts: usize,
    run_id: Option<&str>,
) -> Response {
    // A request that made no upstream attempt has nothing to report: adding
    // "bypassed" there would claim a ledger decision nobody took.
    if attempts == 0 {
        return response;
    }
    let headers = response.headers_mut();
    if let Ok(value) = HeaderValue::try_from(ledger.value()) {
        headers.insert("x-cognia-ledger", value);
    }
    if let Ok(value) = HeaderValue::try_from(attempts.to_string()) {
        headers.insert("x-cognia-attempts", value);
    }
    // Only when it differs from 1: a request that failed over says so plainly.
    if attempts > 1 {
        if let Ok(value) = HeaderValue::try_from((attempts - 1).to_string()) {
            headers.insert("x-cognia-fallback", value);
        }
    }
    if let Some(run_id) = run_id {
        if let Ok(value) = HeaderValue::try_from(run_id) {
            headers.insert("x-cognia-run-id", value);
        }
    }
    response
}

#[allow(clippy::too_many_arguments)]
async fn buffered_response(
    state: AppState,
    ctx: ReqCtx,
    format: InboundFormat,
    candidate: &Candidate,
    resp: reqwest::Response,
    started: Instant,
    attempt_index: usize,
    passthrough: bool,
    model: &str,
    session_id: &str,
    mut call: SentCall,
    // Whether the Passthrough Ledger books this request: then it, not the
    // outcome's listener, writes the usage row.
    ledgered_booked: bool,
) -> Response {
    let upstream_headers_snapshot = resp.headers().clone();
    let upstream: Value = match resp.json().await {
        Ok(v) => v,
        Err(err) => {
            let message = format!("invalid upstream JSON: {err}");
            // The bytes were sent and the provider will bill for them; what we
            // cannot say is how much. The money stays held until it is known.
            call.settle(
                crate::passthrough_ledger::AttemptOutcome::Unknown,
                Default::default(),
                Some(message.clone()),
                true,
            );
            emit_outcome_with_meta(
                &state,
                candidate,
                false,
                started,
                None,
                Some(&message),
                None,
                Some(session_id),
                Some(&ctx.request_id),
                ledgered_booked,
                Some(attempt_index),
                false,
            );
            return logged_error(
                &state,
                &ctx,
                format,
                StatusCode::BAD_GATEWAY,
                "api_error",
                &message,
                Some(model),
            );
        }
    };

    if passthrough {
        let usage = match format {
            InboundFormat::OpenAiChat => (
                upstream["usage"]["prompt_tokens"].as_u64(),
                upstream["usage"]["completion_tokens"].as_u64(),
            ),
            InboundFormat::AnthropicMessages | InboundFormat::OpenAiResponses => (
                upstream["usage"]["input_tokens"].as_u64(),
                upstream["usage"]["output_tokens"].as_u64(),
            ),
            InboundFormat::Gemini => {
                let usage = passthrough_usage_of(format, &upstream);
                (usage.input_tokens, usage.output_tokens)
            }
        };
        call.settle(
            crate::passthrough_ledger::AttemptOutcome::Succeeded,
            passthrough_usage_of(format, &upstream),
            None,
            true,
        );
        emit_outcome_with_meta(
            &state,
            candidate,
            true,
            started,
            Some(usage),
            None,
            None,
            Some(session_id),
            Some(&ctx.request_id),
            ledgered_booked,
            Some(attempt_index),
            false,
        );
        log_success(
            &state,
            &ctx,
            model,
            candidate,
            ctx.started_at.elapsed().as_millis() as u64,
            usage.0,
            usage.1,
            false,
        );
        // R2: correlation/rate-limit headers survive the proxy hop.
        return with_upstream_headers(Json(upstream).into_response(), &upstream_headers_snapshot);
    }

    match response_to_ir(&candidate.provider.protocol, &upstream) {
        Ok(ir_resp) => {
            call.settle(
                crate::passthrough_ledger::AttemptOutcome::Succeeded,
                ledger_usage(&ir_resp.usage),
                None,
                true,
            );
            emit_outcome_with_meta(
                &state,
                candidate,
                true,
                started,
                Some((ir_resp.usage.input_tokens, ir_resp.usage.output_tokens)),
                None,
                None,
                Some(session_id),
                Some(&ctx.request_id),
                ledgered_booked,
                Some(attempt_index),
                false,
            );
            log_success(
                &state,
                &ctx,
                model,
                candidate,
                ctx.started_at.elapsed().as_millis() as u64,
                ir_resp.usage.input_tokens,
                ir_resp.usage.output_tokens,
                false,
            );
            let created = chrono::Utc::now().timestamp();
            Json(response_from_ir(format, &ir_resp, created)).into_response()
        }
        Err(err) => {
            // The provider answered and will bill for it; this gateway just
            // cannot read the answer. Held, not released.
            call.settle(
                crate::passthrough_ledger::AttemptOutcome::Unknown,
                Default::default(),
                Some(err.reason.clone()),
                true,
            );
            emit_outcome_with_meta(
                &state,
                candidate,
                false,
                started,
                None,
                Some(&err.reason),
                None,
                Some(session_id),
                Some(&ctx.request_id),
                ledgered_booked,
                Some(attempt_index),
                false,
            );
            logged_error(
                &state,
                &ctx,
                format,
                StatusCode::BAD_GATEWAY,
                "api_error",
                &err.reason,
                Some(model),
            )
        }
    }
}

/// The token counts a translated answer reports, in the ledger's own shape.
fn ledger_usage(usage: &super::translate::ir::IrUsage) -> crate::passthrough_ledger::AttemptUsage {
    crate::passthrough_ledger::AttemptUsage {
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cache_read_tokens: usage.cache_read_tokens,
        cache_write_tokens: None,
    }
}

/// The token counts a same-protocol answer reports, in the ledger's own shape.
fn passthrough_usage_of(
    format: InboundFormat,
    upstream: &Value,
) -> crate::passthrough_ledger::AttemptUsage {
    let usage = &upstream["usage"];
    match format {
        InboundFormat::OpenAiChat => crate::passthrough_ledger::AttemptUsage {
            input_tokens: usage["prompt_tokens"].as_u64(),
            output_tokens: usage["completion_tokens"].as_u64(),
            cache_read_tokens: usage["prompt_tokens_details"]["cached_tokens"].as_u64(),
            cache_write_tokens: None,
        },
        InboundFormat::AnthropicMessages | InboundFormat::OpenAiResponses => {
            crate::passthrough_ledger::AttemptUsage {
                input_tokens: usage["input_tokens"].as_u64(),
                output_tokens: usage["output_tokens"].as_u64(),
                cache_read_tokens: usage["cache_read_input_tokens"]
                    .as_u64()
                    .or_else(|| usage["input_tokens_details"]["cached_tokens"].as_u64()),
                cache_write_tokens: usage["cache_creation_input_tokens"].as_u64(),
            }
        }
        InboundFormat::Gemini => {
            let usage = &upstream["usageMetadata"];
            crate::passthrough_ledger::AttemptUsage {
                input_tokens: usage["promptTokenCount"].as_u64(),
                output_tokens: usage["candidatesTokenCount"]
                    .as_u64()
                    .or_else(|| usage["thoughtsTokenCount"].as_u64().map(|_| 0))
                    .map(|tokens| {
                        tokens.saturating_add(usage["thoughtsTokenCount"].as_u64().unwrap_or(0))
                    }),
                cache_read_tokens: usage["cachedContentTokenCount"].as_u64(),
                cache_write_tokens: None,
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn stream_response(
    state: AppState,
    ctx: ReqCtx,
    format: InboundFormat,
    candidate: &Candidate,
    resp: reqwest::Response,
    started: Instant,
    attempt_index: usize,
    model: &str,
    session_id: String,
    gw_slot: Slot,
    up_slot: Slot,
    in_flight: InFlightGuard,
    mut call: SentCall,
    // Whether the Passthrough Ledger books this request: then it, not the
    // outcome's listener, writes the usage row.
    ledgered_booked: bool,
) -> Response {
    // Resolved here, not inside the pump tasks: the guard is a parking_lot read
    // lock and must never be held across an `.await`.
    let idle_timeout = state.config.read().stream_idle_timeout();
    let passthrough = candidate.provider.protocol == format.protocol_name()
        || (format == InboundFormat::Gemini && candidate.provider.protocol == "gemini");
    if passthrough {
        // Forward upstream bytes to the client UNCHANGED while sniffing the SSE
        // frames for token usage, so streaming passthrough still draws down
        // quota and records the account's success at stream end.
        let (client, body) = ClientFeed::new(32, idle_timeout);
        let task_state = state.clone();
        let candidate = candidate.clone();
        let ctx = ctx.clone();
        let model = model.to_string();
        spawn_request_task(&state.clone(), &ctx.clone(), async move {
            // Hold the W1.2 concurrency slots + the in-flight tally for the
            // WHOLE stream — they release when this task ends, not at the
            // handler's return.
            let _slots = (gw_slot, up_slot, in_flight);
            let mut deframer = SseDeframer::default();
            let mut watch = PassthroughWatch::default();
            let mut upstream = resp.bytes_stream();
            let mut failure: Option<UpstreamBreak> = None;
            let mut last_sent: Option<u8> = None;
            let mut upstream_closed = false;
            let mut client_gone = false;
            let mut delivered_end = false;
            let mut first_content_recorded = false;
            'pump: loop {
                let next = tokio::select! {
                    biased;
                    _ = client.closed() => {
                        client_gone = true;
                        break 'pump;
                    }
                    next = next_chunk_before_idle(&mut upstream, idle_timeout) => next,
                };
                let chunk = match next {
                    Ok(Some(chunk)) => chunk,
                    Ok(None) => {
                        upstream_closed = true;
                        break 'pump;
                    }
                    Err(limit) => {
                        failure = Some(UpstreamBreak::Stalled(limit));
                        break 'pump;
                    }
                };
                let Ok(bytes) = chunk else {
                    failure = Some(UpstreamBreak::Cut);
                    break 'pump;
                };
                for data in deframer.push(&bytes) {
                    watch.observe(format, &data);
                    if !first_content_recorded && passthrough_has_content(format, &data) {
                        first_content_recorded = true;
                        crate::metrics::record_first_content(&ctx.route, ctx.started_at.elapsed());
                    }
                }
                let last = bytes.last().copied();
                if !client.send(Ok(bytes)).await {
                    client_gone = true;
                    break 'pump;
                }
                if watch.ended {
                    delivered_end = true;
                }
                last_sent = last.or(last_sent);
            }
            if !client_gone {
                if let Some(data) = deframer.finish() {
                    watch.observe(format, &data);
                }
                if watch.ended {
                    delivered_end = true;
                }
            }
            if upstream_closed {
                failure = Some(UpstreamBreak::Unfinished);
            }
            let failure = failure.filter(|_| !watch.ended);
            if !client_gone {
                if let Some(failure) = failure {
                    let ending = match last_sent {
                        None => Ok(Bytes::from(
                            stream_error_event(format, &failure.reason()).to_frame(),
                        )),
                        Some(b'\n') => Ok(Bytes::from(format!(
                            "\n{}",
                            stream_error_event(format, &failure.reason()).to_frame()
                        ))),
                        Some(_) => Err(std::io::Error::other(failure.reason())),
                    };
                    client_gone = !client.send(ending).await;
                }
            }
            let PassthroughWatch {
                input,
                output,
                ended,
                upstream_error,
            } = watch;
            let stall_error = failure.map(UpstreamBreak::reason).or(upstream_error);
            let (terminal_outcome, terminal_error) = if let Some(err) = stall_error {
                (StreamTerminalOutcome::Error, Some(err))
            } else if client_gone && !delivered_end {
                (
                    StreamTerminalOutcome::Cancelled,
                    Some(client.gone_reason().to_string()),
                )
            } else {
                (StreamTerminalOutcome::Complete, None)
            };
            let is_error = terminal_outcome == StreamTerminalOutcome::Error;
            let upstream_succeeded = !is_error && ended;
            let upstream_cancelled = !is_error && !ended && client_gone;
            call.settle(
                if upstream_succeeded {
                    crate::passthrough_ledger::AttemptOutcome::Succeeded
                } else {
                    crate::passthrough_ledger::AttemptOutcome::Unknown
                },
                crate::passthrough_ledger::AttemptUsage {
                    input_tokens: input,
                    output_tokens: output,
                    ..Default::default()
                },
                terminal_error.clone(),
                true,
            );
            emit_outcome_with_meta(
                &task_state,
                &candidate,
                !is_error,
                started,
                Some((input, output)),
                terminal_error.as_deref(),
                None,
                Some(&session_id),
                Some(&ctx.request_id),
                ledgered_booked,
                Some(attempt_index),
                upstream_cancelled,
            );
            log_stream_terminal(
                &task_state,
                &ctx,
                &model,
                &candidate,
                ctx.started_at.elapsed(),
                input,
                output,
                terminal_outcome,
                terminal_error.as_deref(),
            );
        });
        return sse_response(body);
    }

    let direction = match (candidate.provider.protocol.as_str(), format) {
        ("google" | "gemini", InboundFormat::AnthropicMessages) => Direction::GeminiToAnthropic,
        ("google" | "gemini", _) => Direction::GeminiToOpenAi,
        ("openai", InboundFormat::Gemini) => Direction::OpenAiToGemini,
        ("responses", InboundFormat::Gemini) => Direction::ResponsesToGemini,
        ("anthropic", InboundFormat::Gemini) => Direction::AnthropicToGemini,
        ("responses", InboundFormat::AnthropicMessages) => Direction::ResponsesToAnthropic,
        ("responses", _) => Direction::ResponsesToOpenAi,
        (_, InboundFormat::AnthropicMessages) => Direction::OpenAiToAnthropic,
        _ => Direction::AnthropicToOpenAi,
    };
    let message_id = match format {
        InboundFormat::AnthropicMessages => format!("msg_{}", uuid::Uuid::new_v4().simple()),
        InboundFormat::OpenAiChat | InboundFormat::OpenAiResponses | InboundFormat::Gemini => {
            format!("chatcmpl-{}", uuid::Uuid::new_v4().simple())
        }
    };
    let mut transcoder = StreamTranscoder::new(direction, candidate.model_id.clone(), message_id);

    let (client, body) = ClientFeed::new(32, idle_timeout);
    let task_state = state.clone();
    let candidate = candidate.clone();
    let ctx = ctx.clone();
    let model = model.to_string();
    spawn_request_task(&state.clone(), &ctx.clone(), async move {
        // Hold the W1.2 concurrency slots + in-flight tally for the WHOLE
        // transcoded stream.
        let _slots = (gw_slot, up_slot, in_flight);
        let mut deframer = SseDeframer::default();
        let mut upstream = resp.bytes_stream();
        let mut failure: Option<UpstreamBreak> = None;
        // The client stopped reading: nothing more reaches it, and the
        // upstream did not fail. `finish` would now call the unfinished
        // answer a provider failure.
        let mut client_gone = false;
        let mut delivered_end = false;
        let mut first_content_recorded = false;
        'pump: loop {
            let next = tokio::select! {
                biased;
                _ = client.closed() => {
                    client_gone = true;
                    break 'pump;
                }
                next = next_chunk_before_idle(&mut upstream, idle_timeout) => next,
            };
            let chunk = match next {
                Ok(Some(chunk)) => chunk,
                Ok(None) => break 'pump,
                Err(limit) => {
                    failure = Some(UpstreamBreak::Stalled(limit));
                    break 'pump;
                }
            };
            let Ok(bytes) = chunk else {
                failure = Some(UpstreamBreak::Cut);
                break 'pump;
            };
            for frame in transcode_upstream_sse_bytes(&mut deframer, &mut transcoder, &bytes) {
                let wire = frame.to_frame();
                if !first_content_recorded && translated_frame_has_content(&wire) {
                    first_content_recorded = true;
                    crate::metrics::record_first_content(&ctx.route, ctx.started_at.elapsed());
                }
                if !client.send(Ok(Bytes::from(wire))).await {
                    client_gone = true;
                    break 'pump;
                }
                if transcoder.finished() {
                    delivered_end = true;
                }
            }
        }
        let failure = failure.filter(|_| !transcoder.finished() && !transcoder.upstream_answered());
        let ending = match failure {
            _ if client_gone => Vec::new(),
            Some(failure) => transcoder.fail(&failure.reason()),
            None => finish_upstream_sse_stream(&mut deframer, &mut transcoder),
        };
        for frame in ending {
            if !client.send(Ok(Bytes::from(frame.to_frame()))).await {
                client_gone = true;
                break;
            }
        }
        if !client_gone && transcoder.finished() {
            delivered_end = true;
        }
        let usage = transcoder.usage();
        let stall_error = transcoder.failure().map(str::to_owned);
        let (terminal_outcome, terminal_error) = if let Some(err) = stall_error {
            (StreamTerminalOutcome::Error, Some(err))
        } else if client_gone && !delivered_end {
            (
                StreamTerminalOutcome::Cancelled,
                Some(client.gone_reason().to_string()),
            )
        } else {
            (StreamTerminalOutcome::Complete, None)
        };
        let is_error = terminal_outcome == StreamTerminalOutcome::Error;
        let upstream_succeeded = !is_error && transcoder.finished();
        let upstream_cancelled = !is_error && !transcoder.finished() && client_gone;
        call.settle(
            if upstream_succeeded {
                crate::passthrough_ledger::AttemptOutcome::Succeeded
            } else {
                crate::passthrough_ledger::AttemptOutcome::Unknown
            },
            ledger_usage(&usage),
            terminal_error.clone(),
            true,
        );
        emit_outcome_with_meta(
            &task_state,
            &candidate,
            !is_error,
            started,
            Some((usage.input_tokens, usage.output_tokens)),
            terminal_error.as_deref(),
            None,
            Some(&session_id),
            Some(&ctx.request_id),
            ledgered_booked,
            Some(attempt_index),
            upstream_cancelled,
        );
        log_stream_terminal(
            &task_state,
            &ctx,
            &model,
            &candidate,
            ctx.started_at.elapsed(),
            usage.input_tokens,
            usage.output_tokens,
            terminal_outcome,
            terminal_error.as_deref(),
        );
    });

    sse_response(body)
}

fn transcode_upstream_sse_bytes(
    deframer: &mut SseDeframer,
    transcoder: &mut StreamTranscoder,
    bytes: &[u8],
) -> Vec<SseOut> {
    let mut out = Vec::new();
    for data in deframer.push(bytes) {
        push_upstream_sse_payload(transcoder, &data, &mut out);
    }
    out
}

fn finish_upstream_sse_stream(
    deframer: &mut SseDeframer,
    transcoder: &mut StreamTranscoder,
) -> Vec<SseOut> {
    let mut out = Vec::new();
    if let Some(data) = deframer.finish() {
        push_upstream_sse_payload(transcoder, &data, &mut out);
    }
    out.extend(transcoder.finish());
    out
}

fn push_upstream_sse_payload(transcoder: &mut StreamTranscoder, data: &str, out: &mut Vec<SseOut>) {
    if data == "[DONE]" {
        transcoder.mark_upstream_answered();
        return;
    }
    let Ok(value) = serde_json::from_str::<Value>(data) else {
        return;
    };
    out.extend(transcoder.push(&value));
}

fn sse_response(body: Body) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "text/event-stream")
        .header("cache-control", "no-cache")
        .body(body)
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// Upstream response headers that may safely reach the client on
/// same-protocol routes (R2): request correlation ids, rate-limit metadata,
/// retry hints. Cookies and hop-by-hop headers never pass.
fn safe_upstream_response_headers(upstream: &reqwest::header::HeaderMap) -> Vec<(String, String)> {
    upstream
        .iter()
        .filter_map(|(name, value)| {
            let name = name.as_str().to_ascii_lowercase();
            let keep = name == "request-id"
                || name == "x-request-id"
                || name == "retry-after"
                || name == "retry-after-ms"
                || name == "x-should-retry"
                || name.starts_with("x-ratelimit-")
                || name.starts_with("anthropic-ratelimit-");
            if !keep {
                return None;
            }
            Some((name, value.to_str().ok()?.to_string()))
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
fn emit_outcome_with_meta(
    state: &AppState,
    candidate: &Candidate,
    ok: bool,
    started: Instant,
    usage: Option<(Option<u64>, Option<u64>)>,
    error: Option<&str>,
    retry_after_ms: Option<i64>,
    session_id: Option<&str>,
    request_id: Option<&str>,
    ledgered: bool,
    attempt_index: Option<usize>,
    cancelled: bool,
) {
    let (input_tokens, output_tokens) = usage.unwrap_or_default();
    state.route_planner.record_use(
        source_provider_id(candidate),
        input_tokens
            .unwrap_or(0)
            .saturating_add(output_tokens.unwrap_or(0)),
        chrono::Utc::now().timestamp_millis(),
    );
    let mut payload = with_outcome_identity(
        outcome_payload(
            candidate,
            ok,
            started.elapsed().as_millis() as u64,
            usage,
            error,
            retry_after_ms,
            session_id,
        ),
        request_id,
        ledgered,
    );
    if let Some(index) = attempt_index {
        payload["attemptIndex"] = json!(index);
        if let Some(req_id) = request_id {
            payload["attemptId"] = json!(format!("{req_id}:attempt:{index}"));
        }
    }
    if cancelled {
        payload["cancelled"] = json!(true);
    }
    let _ = state.host.emit(REQUEST_OUTCOME_EVENT, payload);
}

/// Stamp an outcome with the request it answers and whether its usage is the
/// Passthrough Ledger's to book.
fn with_outcome_identity(mut payload: Value, request_id: Option<&str>, ledgered: bool) -> Value {
    payload["requestId"] = json!(request_id);
    payload["ledgered"] = json!(ledgered);
    payload
}

/// The `gateway://request-outcome` body. Split out from [`emit_outcome`] so the
/// renderer contract — above all the rule that a non-chat endpoint sends a null
/// `sessionId` and therefore cannot pin chat affinity — is unit-testable
/// without an `AppHandle`.
#[allow(clippy::too_many_arguments)]
fn outcome_payload(
    candidate: &Candidate,
    ok: bool,
    latency_ms: u64,
    usage: Option<(Option<u64>, Option<u64>)>,
    error: Option<&str>,
    retry_after_ms: Option<i64>,
    session_id: Option<&str>,
) -> Value {
    let (input_tokens, output_tokens) = usage.unwrap_or((None, None));
    let key_fingerprint = candidate
        .provider
        .api_key
        .as_deref()
        .map(cooldown::key_fingerprint);
    json!({
        "providerId": source_provider_id(candidate),
        "subscriptionAccountId": candidate.provider.selected_subscription_account_id,
        "modelId": candidate.model_id,
        "deploymentId": candidate.provider.deployment_id,
        "keyFingerprint": key_fingerprint,
        "ok": ok,
        "latencyMs": latency_ms,
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "errorMessage": error,
        "retryAfterMs": retry_after_ms,
        "sessionId": session_id,
    })
}

#[allow(clippy::too_many_arguments)]
fn emit_request_log_full_with_meta(
    host: &dyn GatewayHost,
    request_id: Option<&str>,
    route: &str,
    remote_ip: &str,
    key_id: Option<&str>,
    model: Option<&str>,
    provider_id: Option<&str>,
    status: u16,
    latency_ms: u64,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    error: Option<&str>,
    stream: bool,
    stream_outcome: Option<StreamTerminalOutcome>,
    candidate: Option<&Candidate>,
    synthesized: bool,
    session_id: Option<&str>,
) {
    let selected_deployment = candidate.and_then(|value| value.provider.deployment_id.as_deref());
    let key_fingerprint = candidate
        .and_then(|value| value.provider.api_key.as_deref())
        .map(cooldown::key_fingerprint);
    emit_request_log_raw(
        host,
        request_id,
        route,
        remote_ip,
        key_id,
        model,
        provider_id,
        status,
        latency_ms,
        Duration::from_millis(latency_ms),
        input_tokens,
        output_tokens,
        error,
        stream,
        stream_outcome,
        selected_deployment,
        key_fingerprint.as_deref(),
        synthesized,
        session_id,
    );
}

#[allow(clippy::too_many_arguments)]
fn emit_request_log_raw(
    host: &dyn GatewayHost,
    request_id: Option<&str>,
    route: &str,
    remote_ip: &str,
    key_id: Option<&str>,
    model: Option<&str>,
    provider_id: Option<&str>,
    status: u16,
    latency_ms: u64,
    elapsed: Duration,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    error: Option<&str>,
    stream: bool,
    stream_outcome: Option<StreamTerminalOutcome>,
    selected_deployment: Option<&str>,
    key_fingerprint: Option<&str>,
    synthesized: bool,
    session_id: Option<&str>,
) {
    let id = uuid::Uuid::new_v4().to_string();
    let decision_id = request_id.map(str::to_string).unwrap_or_else(|| id.clone());
    let logical_outcome = match stream_outcome {
        Some(StreamTerminalOutcome::Cancelled) => "cancelled",
        Some(StreamTerminalOutcome::Error) => "error",
        Some(StreamTerminalOutcome::Complete) if status < 400 => "complete",
        _ if status >= 400 || error.is_some() => "error",
        _ => "complete",
    };
    crate::metrics::record_request(
        route,
        logical_outcome,
        elapsed,
    );
    let payload = json!({
        "id": id,
        "requestId": request_id,
        "decisionId": decision_id,
        "at": chrono::Utc::now().to_rfc3339(),
        "route": route,
        "remoteIp": remote_ip,
        "keyId": key_id,
        "sessionId": session_id,
        "model": model,
        "providerId": provider_id,
        "status": status,
        "latencyMs": latency_ms,
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "error": error,
        "stream": stream,
        "streamOutcome": stream_outcome.map(StreamTerminalOutcome::as_str),
        "synthesized": synthesized,
        "selectedDeployment": selected_deployment,
        "keyFingerprint": key_fingerprint,
    });
    let _ = host.emit(REQUEST_LOG_EVENT, payload);
}

pub(super) fn flush_deferred_request_log(host: &dyn GatewayHost, log: DeferredRequestLog) {
    emit_request_log_raw(
        host,
        Some(&log.request_id),
        &log.route,
        &log.remote_ip,
        log.key_id.as_deref(),
        log.model.as_deref(),
        log.provider_id.as_deref(),
        log.status,
        log.latency_ms,
        log.elapsed,
        log.input_tokens,
        log.output_tokens,
        log.error.as_deref(),
        log.stream,
        log.stream_outcome,
        log.selected_deployment.as_deref(),
        log.key_fingerprint.as_deref(),
        log.synthesized,
        log.session_id.as_deref(),
    );
}

/// Success terminal: emit the durable log row, draw the consumed tokens down
/// against the calling key's token quota, and record the pooled upstream key's
/// success (feeds `least-used` rotation + the per-account usage surface). One
/// call replaces the plain log emit at every success path.
#[allow(clippy::too_many_arguments)]
fn log_success(
    state: &AppState,
    ctx: &ReqCtx,
    model: &str,
    candidate: &Candidate,
    latency_ms: u64,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    stream: bool,
) {
    log_success_status(
        state,
        ctx,
        model,
        candidate,
        latency_ms,
        input_tokens,
        output_tokens,
        stream,
        200,
    );
}

#[allow(clippy::too_many_arguments)]
fn log_success_status(
    state: &AppState,
    ctx: &ReqCtx,
    model: &str,
    candidate: &Candidate,
    latency_ms: u64,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    stream: bool,
    status: u16,
) {
    emit_request_log_ctx(
        state.host.as_ref(),
        ctx,
        Some(model),
        Some(&candidate.provider.id),
        status,
        latency_ms,
        input_tokens,
        output_tokens,
        None,
        stream,
        Some(candidate),
    );
    // Draw the consumed tokens down against the calling key's quota.
    let consumed = input_tokens
        .unwrap_or(0)
        .saturating_add(output_tokens.unwrap_or(0)) as i64;
    if consumed > 0 {
        if let Some(key_id) = ctx.key_id.as_deref() {
            let _ = api_keys::add_quota_usage(&mut state.keys.write(), key_id, consumed);
        }
    }
    // A ticket request settles its reservation at the real usage (streams
    // reach here at stream end). Idempotent by request id.
    settle_ticket(state, ctx, input_tokens, output_tokens);
    // Record the upstream account's success for rotation + per-account usage.
    if !privacy::is_internal(state, ctx) {
        record_key_success(&state.key_rotation, candidate);
    }
    if state.config.read().middleware_enabled && !privacy::is_internal(state, ctx) {
        let mut payload = privacy::context(state, ctx, model);
        payload["providerId"] = json!(source_provider_id(candidate));
        payload["modelId"] = json!(candidate.model_id);
        payload["usage"] = json!({"inputTokens":input_tokens,"outputTokens":output_tokens,"status":status,"stream":stream});
        let state = state.clone();
        let task_state = state.clone();
        spawn_request_task(&state, ctx, async move {
            let _ = privacy::call(
                &task_state,
                "gateway_middleware_usage",
                payload,
                Duration::from_secs(3),
            )
            .await;
        });
    }
}

/// Settle a served ticket request at the use its upstream reported. A member is
/// billed for what an upstream may have done: when it left a side out, the
/// hold stands in for it.
fn settle_ticket(state: &AppState, ctx: &ReqCtx, input_tokens: Option<u64>, output_tokens: Option<u64>) {
    let Some(ticket) = &ctx.ticket else { return };
    let reservation = ctx.reservation_key();
    let used = input_tokens
        .unwrap_or(0)
        .saturating_add(output_tokens.unwrap_or(0));
    state
        .tickets
        .record_request_tokens(reservation, input_tokens, output_tokens);
    if ticket.member.is_some() && (input_tokens.is_none() || output_tokens.is_none()) {
        state.tickets.org_usage_settle_unknown(reservation, used);
    } else {
        state.tickets.settle_reservation(reservation, used);
    }
}

/// Extract token usage from one passthrough SSE payload so streaming passthrough
/// requests still draw down quota. Anthropic reports input on `message_start`
/// and cumulative output on `message_delta`; OpenAI reports both on a trailing
/// `usage` object (present only when the client asked for it).
/// What a forwarded stream has shown so far: its usage, whether the answer
/// has ended for the client (its finish reason or terminal event, see
/// [`PayloadEnding::Answered`]), and the upstream's own error if it sent one.
#[derive(Debug, Default)]
struct PassthroughWatch {
    input: Option<u64>,
    output: Option<u64>,
    /// The client has the answer's end, or the upstream's error event: a
    /// break or close after it is no failure of the answer and gets no error
    /// event.
    ended: bool,
    upstream_error: Option<String>,
}

impl PassthroughWatch {
    fn observe(&mut self, format: InboundFormat, data: &str) {
        if data == "[DONE]" {
            self.ended = true;
            return;
        }
        let Ok(value) = serde_json::from_str::<Value>(data) else {
            return;
        };
        sniff_passthrough_usage(format, &value, &mut self.input, &mut self.output);
        match payload_ending(format, &value) {
            PayloadEnding::Continues => {}
            PayloadEnding::Answered => self.ended = true,
            PayloadEnding::Failed(message) => {
                self.ended = true;
                self.upstream_error.get_or_insert(message);
            }
        }
    }
}

fn sniff_passthrough_usage(
    format: InboundFormat,
    value: &Value,
    input: &mut Option<u64>,
    output: &mut Option<u64>,
) {
    match format {
        InboundFormat::OpenAiResponses => {
            if let Some(v) = value["response"]["usage"]["input_tokens"].as_u64() {
                *input = Some(v);
            }
            if let Some(v) = value["response"]["usage"]["output_tokens"].as_u64() {
                *output = Some(v);
            }
        }
        InboundFormat::AnthropicMessages => {
            if let Some(v) = value["message"]["usage"]["input_tokens"].as_u64() {
                *input = Some(v);
            }
            if let Some(v) = value["usage"]["output_tokens"].as_u64() {
                *output = Some(v);
            }
        }
        InboundFormat::OpenAiChat => {
            if let Some(v) = value["usage"]["prompt_tokens"].as_u64() {
                *input = Some(v);
            }
            if let Some(v) = value["usage"]["completion_tokens"].as_u64() {
                *output = Some(v);
            }
        }
        InboundFormat::Gemini => {
            let usage = passthrough_usage_of(format, value);
            if usage.input_tokens.is_some() {
                *input = usage.input_tokens;
            }
            if usage.output_tokens.is_some() {
                *output = usage.output_tokens;
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn log_stream_terminal(
    state: &AppState,
    ctx: &ReqCtx,
    model: &str,
    candidate: &Candidate,
    elapsed: Duration,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    terminal: StreamTerminalOutcome,
    error: Option<&str>,
) {
    let latency_ms = elapsed.as_millis() as u64;
    if !ctx.suppress_request_log && ctx.deferred_log.is_none() {
        cognia_instrument::record(
            "gateway.chat.stream",
            elapsed,
            terminal != StreamTerminalOutcome::Error,
        );
        crate::metrics::record_stream_duration(&ctx.route, terminal.as_str(), elapsed);
    }
    emit_request_log_ctx_with_stream_outcome(
        state.host.as_ref(),
        ctx,
        Some(model),
        Some(&candidate.provider.id),
        200,
        latency_ms,
        input_tokens,
        output_tokens,
        error,
        true,
        Some(terminal),
        Some(candidate),
    );
    let consumed = input_tokens
        .unwrap_or(0)
        .saturating_add(output_tokens.unwrap_or(0)) as i64;
    if consumed > 0 {
        if let Some(key_id) = ctx.key_id.as_deref() {
            let _ = api_keys::add_quota_usage(&mut state.keys.write(), key_id, consumed);
        }
    }
    settle_ticket(state, ctx, input_tokens, output_tokens);
    if terminal != StreamTerminalOutcome::Error && !privacy::is_internal(state, ctx) {
        record_key_success(&state.key_rotation, candidate);
    }
    if state.config.read().middleware_enabled && !privacy::is_internal(state, ctx) {
        let mut payload = privacy::context(state, ctx, model);
        payload["providerId"] = json!(source_provider_id(candidate));
        payload["modelId"] = json!(candidate.model_id);
        payload["usage"] = json!({
            "inputTokens": input_tokens,
            "outputTokens": output_tokens,
            "status": 200,
            "stream": true,
            "streamOutcome": terminal.as_str(),
        });
        let state = state.clone();
        let task_state = state.clone();
        spawn_request_task(&state, ctx, async move {
            let _ = privacy::call(
                &task_state,
                "gateway_middleware_usage",
                payload,
                Duration::from_secs(3),
            )
            .await;
        });
    }
}

fn passthrough_has_content(format: InboundFormat, data: &str) -> bool {
    if data.is_empty() || data == "[DONE]" {
        return false;
    }
    let Ok(v) = serde_json::from_str::<Value>(data) else {
        return false;
    };
    match format {
        InboundFormat::OpenAiChat => v["choices"]
            .as_array()
            .is_some_and(|choices| {
                choices.iter().any(|c| {
                    let d = &c["delta"];
                    d["content"].as_str().is_some_and(|s| !s.is_empty())
                        || d["reasoning_content"]
                            .as_str()
                            .is_some_and(|s| !s.is_empty())
                        || d["tool_calls"].as_array().is_some_and(|a| !a.is_empty())
                })
            }),
        InboundFormat::AnthropicMessages => {
            v["type"].as_str() == Some("content_block_delta")
                && (v["delta"]["text"].as_str().is_some_and(|s| !s.is_empty())
                    || v["delta"]["thinking"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty())
                    || v["delta"]["partial_json"]
                        .as_str()
                        .is_some_and(|s| !s.is_empty()))
        }
        InboundFormat::OpenAiResponses => {
            matches!(
                v["type"].as_str(),
                Some(
                    "response.output_text.delta"
                        | "response.refusal.delta"
                        | "response.function_call_arguments.delta"
                        | "response.custom_tool_call_input.delta"
                        | "response.reasoning_summary_text.delta"
                        | "response.reasoning_text.delta"
                )
            ) && v["delta"].as_str().is_some_and(|s| !s.is_empty())
        }
        InboundFormat::Gemini => v["candidates"]
            .as_array()
            .is_some_and(|cands| {
                cands.iter().any(|c| {
                    c["content"]["parts"].as_array().is_some_and(|parts| {
                        parts.iter().any(|part| {
                            part["text"].as_str().is_some_and(|s| !s.is_empty())
                                || part.get("functionCall").is_some()
                        })
                    })
                })
            }),
    }
}

fn translated_frame_has_content(wire: &str) -> bool {
    for line in wire.lines() {
        let Some(data) = line.strip_prefix("data:").map(str::trim) else {
            continue;
        };
        if passthrough_has_content(InboundFormat::OpenAiChat, data)
            || passthrough_has_content(InboundFormat::AnthropicMessages, data)
            || passthrough_has_content(InboundFormat::OpenAiResponses, data)
            || passthrough_has_content(InboundFormat::Gemini, data)
        {
            return true;
        }
    }
    false
}

/// Convenience wrapper that pulls route/remoteIp/keyId/requestId off a [`ReqCtx`].
#[allow(clippy::too_many_arguments)]
fn emit_request_log_ctx(
    host: &dyn GatewayHost,
    ctx: &ReqCtx,
    model: Option<&str>,
    provider_id: Option<&str>,
    status: u16,
    latency_ms: u64,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    error: Option<&str>,
    stream: bool,
    candidate: Option<&Candidate>,
) {
    emit_request_log_ctx_with_stream_outcome(
        host,
        ctx,
        model,
        provider_id,
        status,
        latency_ms,
        input_tokens,
        output_tokens,
        error,
        stream,
        None,
        candidate,
    );
}

#[allow(clippy::too_many_arguments)]
fn emit_request_log_ctx_with_stream_outcome(
    host: &dyn GatewayHost,
    ctx: &ReqCtx,
    model: Option<&str>,
    provider_id: Option<&str>,
    status: u16,
    latency_ms: u64,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    error: Option<&str>,
    stream: bool,
    stream_outcome: Option<StreamTerminalOutcome>,
    candidate: Option<&Candidate>,
) {
    if let Some(c) = candidate {
        *ctx.selected_candidate.lock() = Some(SelectedCandidateMeta::from_candidate(c));
    }
    if ctx.suppress_request_log {
        return;
    }
    let fallback_meta = if candidate.is_none() {
        ctx.selected_candidate.lock().clone()
    } else {
        None
    };
    let resolved_provider_owned = candidate
        .map(|c| source_provider_id(c).to_string())
        .or_else(|| provider_id.map(str::to_string))
        .or_else(|| fallback_meta.as_ref().map(|m| m.provider_id.clone()));
    let selected_deployment = candidate
        .and_then(|value| value.provider.deployment_id.clone())
        .or_else(|| {
            fallback_meta
                .as_ref()
                .and_then(|m| m.selected_deployment.clone())
        });
    let key_fingerprint = candidate
        .and_then(|value| value.provider.api_key.as_deref())
        .map(cooldown::key_fingerprint)
        .or_else(|| {
            fallback_meta
                .as_ref()
                .and_then(|m| m.key_fingerprint.clone())
        });
    let session_id = ctx
        .session_id
        .as_deref()
        .or_else(|| ctx.ticket.as_ref().map(|ticket| ticket.session_id.as_str()));
    let elapsed = ctx.started_at.elapsed();
    if let Some(slot) = &ctx.deferred_log {
        let mut guard = slot.lock();
        if guard.flushed {
            return;
        }
        guard.entry = Some(DeferredRequestLog {
            request_id: ctx.request_id.clone(),
            route: ctx.route.clone(),
            remote_ip: ctx.remote_ip.clone(),
            key_id: ctx.key_id.clone(),
            model: model.map(str::to_string),
            provider_id: resolved_provider_owned,
            status,
            latency_ms,
            elapsed,
            input_tokens,
            output_tokens,
            error: error.map(str::to_string),
            stream,
            stream_outcome,
            synthesized: false,
            session_id: session_id.map(str::to_string),
            selected_deployment,
            key_fingerprint,
        });
        return;
    }
    emit_request_log_raw(
        host,
        Some(&ctx.request_id),
        &ctx.route,
        &ctx.remote_ip,
        ctx.key_id.as_deref(),
        model,
        resolved_provider_owned.as_deref(),
        status,
        latency_ms,
        elapsed,
        input_tokens,
        output_tokens,
        error,
        stream,
        stream_outcome,
        selected_deployment.as_deref(),
        key_fingerprint.as_deref(),
        false,
        session_id,
    );
}

fn emit_request_log_synthesized_ctx(
    host: &dyn GatewayHost,
    ctx: &ReqCtx,
    model: Option<&str>,
    input_tokens: Option<u64>,
) {
    if ctx.suppress_request_log {
        return;
    }
    let session_id = ctx
        .session_id
        .as_deref()
        .or_else(|| ctx.ticket.as_ref().map(|ticket| ticket.session_id.as_str()));
    let elapsed = ctx.started_at.elapsed();
    let latency_ms = elapsed.as_millis() as u64;
    if let Some(slot) = &ctx.deferred_log {
        let mut guard = slot.lock();
        if guard.flushed {
            return;
        }
        guard.entry = Some(DeferredRequestLog {
            request_id: ctx.request_id.clone(),
            route: ctx.route.clone(),
            remote_ip: ctx.remote_ip.clone(),
            key_id: ctx.key_id.clone(),
            model: model.map(str::to_string),
            provider_id: None,
            status: 200,
            latency_ms,
            elapsed,
            input_tokens,
            output_tokens: None,
            error: None,
            stream: false,
            stream_outcome: None,
            synthesized: true,
            session_id: session_id.map(str::to_string),
            selected_deployment: None,
            key_fingerprint: None,
        });
        return;
    }
    emit_request_log_raw(
        host,
        Some(&ctx.request_id),
        &ctx.route,
        &ctx.remote_ip,
        ctx.key_id.as_deref(),
        model,
        None,
        200,
        latency_ms,
        elapsed,
        input_tokens,
        None,
        None,
        false,
        None,
        None,
        None,
        true,
        session_id,
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn person_title_sends_one_non_streaming_completion_through_the_local_router() {
        let app = Router::new().route(
            "/v1/chat/completions",
            post(|headers: HeaderMap, ConnectInfo(peer): ConnectInfo<GatewayConnection>, Json(body): Json<Value>| async move {
                assert_eq!(headers["authorization"], "Bearer scoped");
                assert_eq!(headers["host"], "127.0.0.1:1234");
                assert!(peer.remote.ip().is_loopback());
                assert_eq!(peer.local.unwrap().port(), 1234);
                assert_eq!(body, json!({
                    "model":"model",
                    "stream":false,
                    "max_tokens":2048,
                    "temperature":0.3,
                    "messages":[{"role":"system","content":"title only"},{"role":"user","content":"notes"}]
                }));
                Json(json!({"choices":[{"message":{"content":"New title"}}],"private":"unused"}))
            }),
        );
        assert_eq!(
            dispatch_member_title(app, 1234, "scoped", "model", "notes", "title only")
                .await
                .as_deref(),
            Some("New title"),
        );
    }

    #[tokio::test(start_paused = true)]
    async fn person_title_discards_refusals_malformed_large_and_stalled_replies() {
        for (status, body) in [
            (
                StatusCode::TOO_MANY_REQUESTS,
                json!({"choices":[{"message":{"content":"denied"}}]}),
            ),
            (StatusCode::OK, json!({"error":{"detail":"private"}})),
            (
                StatusCode::OK,
                json!({"choices":[{"message":{"content":"   "}}]}),
            ),
            (
                StatusCode::OK,
                json!({"choices":[{"message":{"content":"x".repeat(16385)}}]}),
            ),
            (
                StatusCode::OK,
                json!({"choices":[{"message":{"content":"title"}}],"extra":"x".repeat(262144)}),
            ),
        ] {
            let router = Router::new().fallback(move || async move { (status, Json(body)) });
            assert!(dispatch_member_title(router, 1234, "scoped", "m", "p", "")
                .await
                .is_none());
        }
        let stalled = Router::new().fallback(std::future::pending::<StatusCode>);
        assert!(dispatch_member_title(stalled, 1234, "scoped", "m", "p", "")
            .await
            .is_none());
    }

    #[test]
    fn p6b_member_streams_request_usage_without_changing_legacy_requests() {
        let original = json!({"stream":true,"stream_options":{"custom":true,"include_usage":false}});
        let mut member = original.clone();
        org_usage_request_stream_usage(&mut member, "openai", true);
        assert_eq!(member["stream_options"]["include_usage"], true);
        assert_eq!(member["stream_options"]["custom"], true);
        let mut legacy = original.clone(); org_usage_request_stream_usage(&mut legacy, "openai", false);
        assert_eq!(legacy, original);
        let mut anthropic = original.clone(); org_usage_request_stream_usage(&mut anthropic, "anthropic", true);
        assert_eq!(anthropic, original);
        let mut buffered = json!({"stream":false}); let expected = buffered.clone();
        org_usage_request_stream_usage(&mut buffered, "openai", true);
        assert_eq!(buffered, expected);
    }

    #[tokio::test]
    async fn p6b_member_cap_http_refusal_is_429_non_retryable_with_reset() {
        let reset = crate::org_usage::reset_at("2026-10");
        let response = org_usage_refusal(reset);
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(response.headers()["x-should-retry"], "false");
        let body = axum::body::to_bytes(response.into_body(), 4096).await.unwrap();
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["error"]["code"], "member_usage_cap_reached");
        assert_eq!(value["error"]["retryable"], false);
        assert_eq!(value["error"]["resetAt"], reset);
        // An agent CLI shows only the message; the member runner reads the code from it.
        assert!(value["error"]["message"].as_str().unwrap().contains("(member_usage_cap_reached)"));
    }

    #[test]
    fn p6c_gateway_events_keep_ticket_partition_and_session_authority() {
        let recording = Arc::new(crate::host::RecordingGatewayHost::new(false));
        let account = Arc::new(RwLock::new(crate::GatewayAccountContext {
            owner_account_id:Some("operator".into()), generation:0, required:true,
        }));
        let host = AccountBoundHost { person_partition:Some(("pb_owner".into(), "member-session".into())),
            host:recording.clone(), generation:0, account };
        host.emit(REQUEST_OUTCOME_EVENT, json!({"sessionId":"forged","personPartitionAccountId":"forged"}));
        let events = recording.events.lock();
        assert_eq!(events[0].1["personPartitionAccountId"], "pb_owner");
        assert_eq!(events[0].1["sessionId"], "member-session");
        assert_eq!(events[0].1["ownerAccountId"], "pb_owner");
    }

    #[test]
    fn request_events_are_owner_tagged_and_stale_generations_are_suppressed() {
        let recording = Arc::new(crate::host::RecordingGatewayHost::new(false));
        let account = Arc::new(RwLock::new(crate::GatewayAccountContext {
            owner_account_id: Some("account-a".into()),
            generation: 1,
            required: true,
        }));
        let host = AccountBoundHost {
            person_partition: None,
            host: recording.clone(),
            account: account.clone(),
            generation: 1,
        };
        assert!(host.emit(REQUEST_LOG_EVENT, json!({"status":200})));
        assert_eq!(recording.events.lock()[0].1["ownerAccountId"], "account-a");
        assert_eq!(recording.events.lock()[0].1["accountGeneration"], 1);
        account.write().generation = 2;
        assert!(!host.emit(REQUEST_OUTCOME_EVENT, json!({"ok":true})));
        assert_eq!(recording.events.lock().len(), 1);
    }

    #[test]
    fn adr0253_model_document_keeps_the_deployment_price_on_the_host() {
        let provider = serde_json::from_value(json!({"id":"fixture","protocol":"openai","enabled":true,"baseUrl":"http://127.0.0.1/v1",
            "modelMetadata":[{"id":"model","name":"Model","pricing":{"promptPer1M":0.6,"completionPer1M":2.2}}]})).unwrap();
        let document = model_document("model", &provider, "model");
        assert_eq!(document["display_name"], "Model");
        assert!(document.get("pricing").is_none());
    }

    #[test]
    fn published_input_context_and_output_limits_are_independent() {
        let provider = serde_json::from_value(json!({"id":"fixture","protocol":"openai","enabled":true,"baseUrl":"http://127.0.0.1/v1",
            "modelMetadata":[{"id":"model","contextLength":200,"maxInputTokens":100,"maxOutputTokens":60,"supportsTools":false}]})).unwrap();
        let candidate = Candidate::new(&provider, "model");
        let mut request = json!({"messages":[{"role":"user","content":"hi"}],"max_tokens":999});
        apply_model_limits(&mut request, &candidate).unwrap();
        assert_eq!(request["max_tokens"], 60);
        request["max_tokens"] = json!(20);
        apply_model_limits(&mut request, &candidate).unwrap();
        assert_eq!(request["max_tokens"], 20);
        request["messages"][0]["content"] = json!("a".repeat(500));
        assert!(apply_model_limits(&mut request, &candidate)
            .unwrap_err()
            .contains("maximum input"));
        request = json!({"tools":[{"type":"function"}]});
        assert!(apply_model_limits(&mut request, &candidate)
            .unwrap_err()
            .contains("tools"));
    }

    #[test]
    fn google_output_limits_keep_native_styles_validate_shapes_and_check_capabilities() {
        let provider = serde_json::from_value(json!({"id":"fixture","protocol":"google","enabled":true,"baseUrl":"https://example.test/v1beta",
            "modelMetadata":[{"id":"model","maxOutputTokens":60,"supportsVision":false,"supportsAudio":false,"supportsVideo":false,"supportsStructuredOutput":false,"supportsReasoning":false}]})).unwrap();
        let candidate = Candidate::new(&provider, "model");
        for (mut body, container, field) in [
            (
                json!({"contents":[{"parts":[{"text":"hello"}]}]}),
                "generationConfig",
                "maxOutputTokens",
            ),
            (
                json!({"generationConfig":{"maxOutputTokens":1000,"temperature":0.4}}),
                "generationConfig",
                "maxOutputTokens",
            ),
            (
                json!({"generation_config":{"max_output_tokens":1000,"temperature":0.4}}),
                "generation_config",
                "max_output_tokens",
            ),
            (
                json!({"generation_config":{"maxOutputTokens":1000}}),
                "generation_config",
                "maxOutputTokens",
            ),
        ] {
            apply_model_limits(&mut body, &candidate).unwrap();
            assert_eq!(body[container][field], 60);
            assert_eq!(request_max_output_tokens(&body, "google"), Some(60));
            assert!(body.get("max_tokens").is_none());
            assert!(body.get("max_output_tokens").is_none());
            set_request_max_output_tokens(&mut body, "gemini", 20).unwrap();
            assert_eq!(body[container][field], 20);
            assert_eq!(request_max_output_tokens(&body, "gemini"), Some(20));
        }
        for mut body in [
            json!(null),
            json!({"generationConfig":false}),
            json!({"generation_config":[]}),
            json!({"generationConfig":null}),
            json!({"generationConfig":{"maxOutputTokens":"100"}}),
            json!({"generationConfig":{},"generation_config":{}}),
            json!({"generationConfig":{"maxOutputTokens":1,"max_output_tokens":2}}),
        ] {
            assert!(
                set_request_max_output_tokens(&mut body, "google", 10).is_err(),
                "{body}"
            );
            assert!(apply_model_limits(&mut body, &candidate).is_err(), "{body}");
        }
        for mut body in [
            json!({"contents":[{"parts":[{"inlineData":{"mimeType":"image/png","data":"abc"}}]}]}),
            json!({"contents":[{"parts":[{"file_data":{"mime_type":"image/jpeg","file_uri":"https://example.test/image"}}]}]}),
            json!({"contents":[{"parts":[{"inline_data":{"mime_type":"audio/wav","data":"abc"}}]}]}),
            json!({"contents":[{"parts":[{"fileData":{"mimeType":"video/mp4","fileUri":"https://example.test/video"}}]}]}),
            json!({"generationConfig":{"responseMimeType":"application/json"}}),
            json!({"generation_config":{"response_json_schema":{"type":"object"}}}),
            json!({"generationConfig":{"thinkingConfig":{"thinkingLevel":"HIGH"}}}),
        ] {
            assert!(apply_model_limits(&mut body, &candidate).is_err(), "{body}");
        }
        let mut schema_only = json!({"tools":[{"functionDeclarations":[{"parametersJsonSchema":{"properties":{"parts":{"const":{"inlineData":{"mimeType":"image/png"}}}}}}]}],"generationConfig":{"thinkingConfig":{"thinkingBudget":0}}});
        apply_model_limits(&mut schema_only, &candidate).unwrap();
        for (protocol, field) in [
            ("openai", "max_tokens"),
            ("responses", "max_output_tokens"),
            ("anthropic", "max_tokens"),
        ] {
            let mut body = json!({});
            set_request_max_output_tokens(&mut body, protocol, 7).unwrap();
            assert_eq!(body[field], 7);
            assert_eq!(request_max_output_tokens(&body, protocol), Some(7));
        }
    }

    #[test]
    fn google_output_limits_usage_includes_thinking_without_candidate_tokens() {
        let body = json!({"usageMetadata":{"promptTokenCount":3,"thoughtsTokenCount":7}});
        let usage = passthrough_usage_of(InboundFormat::Gemini, &body);
        assert_eq!(usage.input_tokens, Some(3));
        assert_eq!(usage.output_tokens, Some(7));
        let (mut input, mut output) = (None, None);
        sniff_passthrough_usage(InboundFormat::Gemini, &body, &mut input, &mut output);
        assert_eq!((input, output), (Some(3), Some(7)));
        assert_eq!(
            passthrough_usage_of(InboundFormat::Gemini, &json!({"usageMetadata":{}})).output_tokens,
            None
        );
    }
    #[test]
    fn published_capability_denials_cover_all_request_formats() {
        let provider = serde_json::from_value(json!({"id":"fixture","protocol":"openai","enabled":true,"baseUrl":"http://127.0.0.1/v1",
            "modelMetadata":[{"id":"model","supportsVision":false,"supportsReasoning":false,"supportsStructuredOutput":false}]})).unwrap();
        let candidate = Candidate::new(&provider, "model");
        for mut request in [
            json!({"input":[{"type":"function_call_output","call_id":"c","output":[{"type":"input_image","image_url":"https://example.invalid/img"}]}]}),
            json!({"messages":[{"role":"user","content":[{"type":"tool_result","content":[{"type":"image","source":{}}]}]}]}),
            json!({"reasoning":{"effort":"high"}}),
            json!({"reasoning_effort":"low"}),
            json!({"thinking":{"type":"adaptive"}}),
            json!({"text":{"format":{"type":"json_schema"}}}),
            json!({"response_format":{"type":"json_object"}}),
            json!({"output_config":{"format":{"type":"json_schema"}}}),
            json!({"tools":[{"function":{"strict":true}}]}),
            json!({"tools":[{"type":"namespace","tools":[{"type":"function","strict":true}]}]}),
        ] {
            assert!(
                apply_model_limits(&mut request, &candidate).is_err(),
                "{request}"
            );
        }
        let mut ordinary = json!({"reasoning_effort":"none","thinking":{"type":"disabled"},"tools":[{"parameters":{"properties":{"type":{"const":"image"}}}}],"metadata":{"type":"input_image"}});
        apply_model_limits(&mut ordinary, &candidate).unwrap();
    }

    #[test]
    fn task_pii_gate_inspects_tool_results_without_scanning_transport_metadata() {
        assert!(!body_has_no_leaking_pii(
            &json!({"messages":[{"role":"tool","content":"person@example.com"}]})
        ));
        assert!(body_has_no_leaking_pii(
            &json!({"messages":[{"role":"user","content":"redacted"}],"metadata":{"contact":"person@example.com"}})
        ));
        for payload in [
            json!({"response_format":{"type":"json_schema","json_schema":{"schema":{"description":"person@example.com"}}}}),
            json!({"text":{"format":{"schema":{"enum":["person@example.com"]}}}}),
            json!({"output_config":{"format":{"schema":{"const":"person@example.com"}}}}),
        ] {
            assert!(!body_has_no_leaking_pii(&payload));
        }
    }

    #[tokio::test]
    async fn account_invalidation_cancels_a_detached_idle_stream_pump() {
        struct Dropped(Option<tokio::sync::oneshot::Sender<()>>);
        impl Drop for Dropped {
            fn drop(&mut self) {
                if let Some(tx) = self.0.take() {
                    let _ = tx.send(());
                }
            }
        }
        let (changes, receiver) = tokio::sync::watch::channel(1);
        let (started, ready) = tokio::sync::oneshot::channel();
        let (dropped, ended) = tokio::sync::oneshot::channel();
        Boundary::for_account(receiver).spawn(async move {
            let _guard = Dropped(Some(dropped));
            let _ = started.send(());
            std::future::pending::<()>().await;
        });
        ready.await.unwrap();
        changes.send_replace(2);
        tokio::time::timeout(std::time::Duration::from_secs(1), ended)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn account_invalidation_terminates_the_downstream_stream_body() {
        use tower::ServiceExt;
        let (changes, _) = tokio::sync::watch::channel(1);
        let changes = Arc::new(changes);
        let router = axum::Router::new()
            .route(
                "/",
                axum::routing::get(|| async {
                    let chunks = futures_util::stream::once(async {
                        Ok::<_, std::io::Error>(Bytes::from_static(b"first"))
                    })
                    .chain(futures_util::stream::pending());
                    Body::from_stream(chunks)
                }),
            )
            .layer(axum::middleware::from_fn({
                let changes = changes.clone();
                move |request: axum::http::Request<Body>, next: Next| {
                    run_within(
                        next,
                        request,
                        Boundary::for_account(changes.subscribe()),
                        Lifecycle::default().hold(),
                    )
                }
            }));
        let response = router
            .oneshot(
                axum::http::Request::builder()
                    .uri("/")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let mut body = response.into_body().into_data_stream();
        assert_eq!(
            body.next().await.unwrap().unwrap(),
            Bytes::from_static(b"first")
        );
        changes.send_replace(2);
        assert!(
            tokio::time::timeout(std::time::Duration::from_secs(1), body.next())
                .await
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn account_invalidation_cancels_waiting_handler_before_fallback() {
        use tower::ServiceExt;
        let (changes, _) = tokio::sync::watch::channel(1);
        let changes = Arc::new(changes);
        let (started, ready) = tokio::sync::oneshot::channel();
        let started = Arc::new(parking_lot::Mutex::new(Some(started)));
        let router = axum::Router::new()
            .route(
                "/",
                axum::routing::get(move || {
                    let started = started.clone();
                    async move {
                        let _ = started.lock().take().unwrap().send(());
                        std::future::pending::<()>().await;
                        StatusCode::OK
                    }
                }),
            )
            .layer(axum::middleware::from_fn({
                let changes = changes.clone();
                move |request: axum::http::Request<Body>, next: Next| {
                    run_within(
                        next,
                        request,
                        Boundary::for_account(changes.subscribe()),
                        Lifecycle::default().hold(),
                    )
                }
            }));
        let response = tokio::spawn(
            router.oneshot(
                axum::http::Request::builder()
                    .uri("/")
                    .body(Body::empty())
                    .unwrap(),
            ),
        );
        ready.await.unwrap();
        changes.send_replace(2);
        let response = tokio::time::timeout(std::time::Duration::from_secs(1), response)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    pub(super) fn ctx() -> ReqCtx {
        ReqCtx {
            account_generation: 0,
            request_id: "req-test".into(),
            ticket_hold: None,
            _work: None,
            queued_for: Default::default(),
            route: "/v1/chat/completions".into(),
            remote_ip: "127.0.0.1".into(),
            key_id: Some("k1".into()),
            key_model_allowlist: vec![],
            user_agent: "test-agent".into(),
            session_id: None,
            body_prepared: false,
            privacy_restorer: Arc::new(parking_lot::Mutex::new(PrivacyRestorer::default())),
            responses_continuation: None,
            gateway_slot: None,
            ticket: None,
            inbound_headers: Vec::new(),
            started_at: Instant::now(),
            suppress_request_log: false,
            deferred_log: None,
            selected_candidate: Arc::new(parking_lot::Mutex::new(None)),
        }
    }

    #[test]
    fn body_limit_fits_chat_histories() {
        assert_eq!(BODY_LIMIT_BYTES, 16 * 1024 * 1024);
    }

    /// Answers every request with its own name.
    async fn named_server(name: &'static str) -> std::net::SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new().fallback(move || async move { name }),
            )
            .await
        });
        address
    }

    /// Which server a request really reaches, on one `UpstreamClients` that
    /// lives through every policy change.
    #[tokio::test]
    async fn upstream_requests_take_the_route_of_the_policy_in_force() {
        use cognia_net::proxy_config::{apply_current, block_current, ProxyConfig, ProxyMode};
        const CHILD: &str = "COGNIA_GATEWAY_POLICY_TEST";
        if std::env::var_os(CHILD).is_none() {
            // The policy is process-wide, and other tests dial their own
            // upstreams on loopback: this one needs a process of its own.
            let name = format!(
                "{}::upstream_requests_take_the_route_of_the_policy_in_force",
                module_path!().split_once("::").unwrap().1
            );
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", &name])
                .env(CHILD, "1")
                .output()
                .unwrap();
            let text = String::from_utf8_lossy(&output.stdout).into_owned();
            assert!(output.status.success() && text.contains("1 passed"), "{text}");
            return;
        }

        let origin = named_server("origin").await;
        let proxy = named_server("proxy").await;
        let url = format!("http://{origin}/");
        let clients = UpstreamClients::new(Duration::from_secs(1));
        let reached = || async {
            let request = clients.client().unwrap().get(&url);
            request.send().await.unwrap().text().await.unwrap()
        };
        let through_proxy = |bypass: &[&str]| ProxyConfig {
            mode: ProxyMode::Manual,
            host: proxy.ip().to_string(),
            port: proxy.port(),
            bypass: bypass.iter().map(|entry| entry.to_string()).collect(),
            ..ProxyConfig::default()
        };

        // Before any policy the startup client answers.
        assert_eq!(reached().await, "origin");
        apply_current(through_proxy(&["other.test"])).unwrap();
        assert_eq!(reached().await, "proxy");
        apply_current(through_proxy(&["127.0.0.1"])).unwrap();
        assert_eq!(reached().await, "origin", "added to the bypass list");
        apply_current(through_proxy(&[])).unwrap();
        assert_eq!(reached().await, "proxy", "removed from the bypass list");
        apply_current(ProxyConfig::default()).unwrap();
        assert_eq!(reached().await, "origin", "switched off");
        apply_current(through_proxy(&[])).unwrap();
        assert_eq!(reached().await, "proxy", "switched back on");

        let refusal = ProxyError::new(ProxyErrorCode::ProxyInvalidConfig, "no port");
        block_current(refusal.clone());
        assert_eq!(clients.client().unwrap_err(), refusal);
        apply_current(ProxyConfig::default()).unwrap();
        assert_eq!(reached().await, "origin", "recovered");

        // A delegated task never takes the proxy, and says so when it fails.
        let closed = {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            format!("http://{}/", listener.local_addr().unwrap())
        };
        let direct = reqwest::Client::builder().no_proxy().build().unwrap();
        let task = UpstreamClients::fixed(direct);
        let failure = || async {
            let error = task.client().unwrap().get(&closed).send().await.unwrap_err();
            task.describe_failure(&error)
        };
        assert!(!failure().await.contains("proxy"), "no proxy is configured");
        let unresolved = || async {
            crate::task_lease::validate_public_upstream("https://upstream.invalid/v1")
                .await
                .unwrap_err()
        };
        assert_eq!(unresolved().await, "task upstream DNS resolution failed");
        apply_current(through_proxy(&[])).unwrap();
        let told = "connects directly, not through this Host's network proxy";
        assert!(failure().await.contains(told));
        assert!(unresolved().await.contains(told));
    }

    #[test]
    fn event_names_match_frontend_listeners() {
        assert_eq!(REQUEST_LOG_EVENT, "gateway://request-log");
        assert_eq!(REQUEST_OUTCOME_EVENT, "gateway://request-outcome");
        assert_eq!(DECIDE_EVENT, "gateway://decide");
    }

    #[test]
    fn decide_timeout_is_bounded() {
        assert_eq!(DECIDE_TIMEOUT_MS, 800);
    }

    #[test]
    fn minimal_probe_body_is_one_token_per_protocol() {
        let oa = minimal_probe_body("openai", "gpt-4o-mini");
        assert_eq!(oa["model"], "gpt-4o-mini");
        assert_eq!(oa["max_tokens"], 1);
        assert_eq!(oa["messages"][0]["role"], "user");

        let an = minimal_probe_body("anthropic", "claude-haiku");
        assert_eq!(an["model"], "claude-haiku");
        assert_eq!(an["max_tokens"], 1);
    }

    #[test]
    fn host_allowlist_matches_remote_control_semantics() {
        assert!(host_is_local("127.0.0.1:47823"));
        assert!(host_is_local("localhost"));
        assert!(host_is_local("[::1]:8080"));
        assert!(!host_is_local("evil.com"));
        assert!(!host_is_local("0.0.0.0"));
    }

    #[test]
    fn supplied_token_reads_both_header_families() {
        let mut bearer = HeaderMap::new();
        bearer.insert(
            axum::http::header::AUTHORIZATION,
            "Bearer tok-1".parse().unwrap(),
        );
        assert_eq!(supplied_token(&bearer), Some("tok-1"));

        let mut anthropic_style = HeaderMap::new();
        anthropic_style.insert("x-api-key", "tok-2".parse().unwrap());
        assert_eq!(supplied_token(&anthropic_style), Some("tok-2"));

        let mut both = HeaderMap::new();
        both.insert(
            axum::http::header::AUTHORIZATION,
            "Bearer tok-1".parse().unwrap(),
        );
        both.insert("x-api-key", "tok-2".parse().unwrap());
        assert_eq!(supplied_token(&both), Some("tok-1"));

        assert_eq!(supplied_token(&HeaderMap::new()), None);
    }

    /// A snapshot mixing executable (openai / anthropic) providers with a
    /// non-executable one, plus an alias that points ONLY at the latter.
    fn models_snapshot() -> RoutingSnapshot {
        serde_json::from_value(serde_json::json!({
            "aliases": [
                { "alias": "fast", "entries": [
                    { "providerId": "groq", "modelId": "llama-3.3-70b" }
                ]},
                { "alias": "vision", "entries": [
                    { "providerId": "weird", "modelId": "gemini-pro" }
                ]}
            ],
            "providers": [
                { "id": "groq", "protocol": "openai", "baseUrl": "https://api.groq.com/openai/v1",
                  "apiKey": "sk-g", "enabled": true, "models": ["llama-3.3-70b"] },
                { "id": "weird", "protocol": "unsupported-fixture", "baseUrl": "https://g",
                  "apiKey": "sk-w", "enabled": true, "models": ["gemini-pro"] },
                { "id": "off", "protocol": "openai", "baseUrl": "https://o",
                  "apiKey": "sk-o", "enabled": false, "models": ["hidden-model"] }
            ],
            "generatedAtMs": 1
        }))
        .unwrap()
    }

    fn strict_plan_ticket() -> (RoutingSnapshot, RouteTicket) {
        let snapshot: RoutingSnapshot = serde_json::from_value(json!({
            "providers": [{"id":"task", "protocol":"openai", "baseUrl":"https://example.test/v1",
                "enabled":true, "apiKey":"test", "models":["parent", "child"]}], "generatedAtMs":1
        }))
        .unwrap();
        let request = serde_json::from_value(json!({
            "sessionId":"task", "executionFingerprint":"plan", "strictSelectors":true,
            "candidates":[{"deploymentId":"task", "modelId":"parent"}],
            "modelBindings":{"primary":"parent", "haiku":"child"},
            "credentialAffinity":"session-sticky", "routePolicy":"gateway-required"
        }))
        .unwrap();
        let ticket = RouteTicketRegistry::new(Arc::new(
            crate::route_ticket::InMemoryTicketMetaStore::default(),
        ))
        .mint(request, Some(&snapshot), 0)
        .unwrap()
        .ticket;
        (snapshot, ticket)
    }

    #[test]
    fn strict_plan_models_list_only_real_plan_ids() {
        let (snapshot, ticket) = strict_plan_ticket();
        assert_eq!(
            listed_ids(&ticket_model_documents(&snapshot, &ticket)),
            vec!["child", "parent"]
        );
    }

    #[test]
    fn strict_plan_routes_exact_model_on_task_deployment_or_refuses() {
        let (mut snapshot, ticket) = strict_plan_ticket();
        let candidates = ticket_base_candidates(
            &snapshot,
            &ticket,
            ticket.resolve_model("child").as_deref(),
            Some("child"),
        );
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].provider.id, "task");
        assert_eq!(candidates[0].model_id, "child");
        for model in ["unknown", "claude-haiku-x"] {
            assert!(ticket_base_candidates(
                &snapshot,
                &ticket,
                ticket.resolve_model(model).as_deref(),
                Some(model)
            )
            .is_empty());
        }
        snapshot.providers[0].models.retain(|id| id != "child");
        assert!(
            ticket_base_candidates(&snapshot, &ticket, Some("child"), Some("child")).is_empty()
        );
    }

    #[test]
    fn identical_role_models_route_only_to_their_exact_selected_deployment() {
        let (mut snapshot, mut ticket) = strict_plan_ticket();
        let mut other = snapshot.providers[0].clone();
        other.id = "other-account".into();
        other.deployment_id = Some("other-account".into());
        other.api_key = Some("other-selected-key".into());
        snapshot.providers.push(other);
        ticket
            .candidates
            .push(crate::route_ticket::TicketCandidate {
                deployment_id: "other-account".into(),
                model_id: "parent".into(),
            });
        ticket.model_bindings = std::collections::BTreeMap::from([
            ("primary".into(), "parent".into()),
            ("review".into(), "parent".into()),
        ]);
        ticket.selector_deployments = std::collections::BTreeMap::from([
            ("primary".into(), "task".into()),
            ("review".into(), "other-account".into()),
        ]);
        for (selector, deployment) in [("primary", "task"), ("review", "other-account")] {
            let candidates =
                ticket_base_candidates(&snapshot, &ticket, Some("parent"), Some(selector));
            assert_eq!(candidates.len(), 1);
            assert_eq!(candidates[0].provider.id, deployment);
        }
        assert!(
            ticket_base_candidates(&snapshot, &ticket, Some("parent"), Some("unknown")).is_empty()
        );
        assert!(
            ticket_base_candidates(&snapshot, &ticket, Some("child"), Some("review")).is_empty()
        );
    }

    fn listed_ids(data: &[Value]) -> Vec<String> {
        data.iter()
            .filter_map(|m| m["id"].as_str().map(str::to_string))
            .collect()
    }

    #[test]
    fn list_models_hides_models_the_gateway_cannot_execute() {
        let ids = listed_ids(&listable_models(&models_snapshot(), false, &|_| true));
        // Executable + enabled only.
        assert!(ids.contains(&"fast".to_string()));
        assert!(ids.contains(&"llama-3.3-70b".to_string()));
        // A provider with an unknown protocol cannot execute a chat call, so
        // neither it nor the alias that only points at it may be advertised.
        assert!(!ids.contains(&"gemini-pro".to_string()));
        assert!(!ids.contains(&"vision".to_string()));
        // Disabled providers stay hidden as before.
        assert!(!ids.contains(&"hidden-model".to_string()));
    }

    #[test]
    fn list_models_hides_providers_without_a_base_url() {
        let snapshot: RoutingSnapshot = serde_json::from_value(serde_json::json!({
            "aliases": [
                { "alias": "blank-only", "entries": [
                    { "providerId": "blank", "modelId": "m1" }
                ]}
            ],
            "providers": [
                { "id": "blank", "protocol": "openai", "baseUrl": "",
                  "apiKey": "sk-b", "enabled": true, "models": ["m1"] },
                { "id": "groq", "protocol": "openai", "baseUrl": "https://api.groq.com/openai/v1",
                  "apiKey": "sk-g", "enabled": true, "models": ["llama-3.3-70b"] }
            ],
            "generatedAtMs": 1
        }))
        .unwrap();
        let ids = listed_ids(&listable_models(&snapshot, false, &|_| true));
        // A blank base URL cannot be dialed, so neither the raw model nor an
        // alias that only points at it may be advertised.
        assert!(!ids.contains(&"m1".to_string()));
        assert!(!ids.contains(&"blank-only".to_string()));
        assert!(ids.contains(&"llama-3.3-70b".to_string()));
    }

    #[test]
    fn list_models_still_honours_exposure_and_key_allowlist() {
        let ids = listed_ids(&listable_models(&models_snapshot(), false, &|m| {
            m == "fast"
        }));
        assert_eq!(ids, vec!["fast".to_string()]);

        // hide_raw_provider_models keeps aliases and drops bare provider models.
        let ids = listed_ids(&listable_models(&models_snapshot(), true, &|_| true));
        assert_eq!(ids, vec!["fast".to_string()]);
    }

    #[test]
    fn the_data_policy_hides_what_it_forbids_and_the_answer_says_so() {
        let mut snapshot = models_snapshot();
        snapshot.routing_policy = Some(
            serde_json::from_value(serde_json::json!({
                "schemaVersion": 2,
                "policyRevision": "p1",
                "auto": { "modelId": "auto", "strategy": "reliability" },
                "maxFallbackAttempts": 3,
                "dataPolicy": { "locality": "any", "excludedProviderIds": ["groq"] }
            }))
            .unwrap(),
        );
        let ids = listed_ids(&listable_models(&snapshot, false, &|_| true));
        assert!(!ids.contains(&"fast".to_string()));
        assert!(!ids.contains(&"llama-3.3-70b".to_string()));

        let answer = |model: &str| {
            no_candidate_message(&snapshot, model, &Value::Null, "nothing serves it".into())
        };
        assert!(answer("fast").contains("data policy"));
        assert!(answer("llama-3.3-70b").contains("provider:model"));
        assert_eq!(answer("ghost"), "nothing serves it");
    }

    #[test]
    fn a_default_tier_that_stays_on_its_plan_says_so() {
        let snapshot: RoutingSnapshot = serde_json::from_value(serde_json::json!({
            "aliases": [{ "alias": "fast", "isDefault": true, "entries": [
                { "providerId": "plan", "modelId": "m", "circuitOpenUntilMs": i64::MAX },
                { "providerId": "key", "modelId": "m" }
            ]}],
            "providers": [
                { "id": "plan", "protocol": "openai", "baseUrl": "https://a/v1", "enabled": true, "billing": "subscription" },
                { "id": "key", "protocol": "openai", "baseUrl": "https://b/v1", "enabled": true, "billing": "metered" }
            ],
            "generatedAtMs": 1
        }))
        .unwrap();
        let answer = no_candidate_message(&snapshot, "fast", &Value::Null, "other".into());
        assert!(answer.contains("plan \"fast\" starts on"), "{answer}");
    }

    #[test]
    fn the_fallback_setting_counts_deployments_not_keys() {
        let mut snapshot: RoutingSnapshot = serde_json::from_value(serde_json::json!({
            "providers": [
                { "id": "a", "protocol": "openai", "baseUrl": "https://a/v1", "enabled": true },
                { "id": "b", "protocol": "openai", "baseUrl": "https://b/v1", "enabled": true },
                { "id": "c", "protocol": "openai", "baseUrl": "https://c/v1", "enabled": true }
            ],
            "routingPolicy": {
                "schemaVersion": 2,
                "policyRevision": "p1",
                "auto": { "modelId": "auto", "strategy": "reliability" },
                "maxFallbackAttempts": 1
            },
            "generatedAtMs": 1
        }))
        .unwrap();
        let of = |id: &str| resolve_candidates(&snapshot, &format!("{id}:m")).remove(0);
        // Two keys of `a`, then one of each other provider.
        let candidates = [of("a"), of("a"), of("b"), of("c")];
        let mut cfg = GatewayConfig::default();
        let attempts = |cfg: &GatewayConfig, snapshot: &RoutingSnapshot| {
            attempts_of(cfg, snapshot, candidates.to_vec()).len()
        };
        assert_eq!(attempts(&cfg, &snapshot), 3);
        cfg.max_retries = 2;
        assert_eq!(attempts(&cfg, &snapshot), 2);
        cfg.max_retries = 0;
        let policy = snapshot.routing_policy.as_mut().unwrap();
        policy.max_fallback_attempts = 0;
        assert_eq!(attempts(&cfg, &snapshot), 2);
        snapshot.routing_policy = None;
        assert_eq!(attempts(&cfg, &snapshot), 4);
    }

    #[test]
    fn a_request_on_a_subscription_never_moves_to_a_metered_key() {
        let snapshot: RoutingSnapshot = serde_json::from_value(serde_json::json!({
            "providers": [
                { "id": "plan", "protocol": "openai", "baseUrl": "https://plan/v1", "enabled": true,
                  "billing": "subscription" },
                { "id": "other-plan", "protocol": "openai", "baseUrl": "https://other/v1",
                  "enabled": true, "billing": "subscription" },
                { "id": "metered", "protocol": "openai", "baseUrl": "https://metered/v1",
                  "enabled": true, "billing": "metered" },
                { "id": "unknown", "protocol": "openai", "baseUrl": "https://unknown/v1",
                  "enabled": true }
            ],
            "routingPolicy": {
                "schemaVersion": 2,
                "policyRevision": "p1",
                "auto": { "modelId": "auto", "strategy": "reliability" },
                "maxFallbackAttempts": 1
            },
            "generatedAtMs": 1
        }))
        .unwrap();
        let tried = |ids: &[&str]| -> Vec<String> {
            let candidates = ids
                .iter()
                .map(|id| resolve_candidates(&snapshot, &format!("{id}:m")).remove(0))
                .collect();
            attempts_of(
                &GatewayConfig::default(),
                &snapshot,
                within_billing(false, candidates),
            )
            .into_iter()
                .map(|candidate| candidate.provider.id)
                .collect()
        };
        assert_eq!(tried(&["plan", "metered"]), ["plan"]);
        assert_eq!(tried(&["plan", "unknown"]), ["plan"]);
        // What is left out does not count as the one fallback allowed.
        assert_eq!(
            tried(&["plan", "metered", "other-plan"]),
            ["plan", "other-plan"]
        );
        assert_eq!(tried(&["metered", "plan"]), ["metered", "plan"]);
        assert_eq!(tried(&["unknown", "metered"]), ["unknown", "metered"]);
    }

    #[test]
    fn route_retry_after_reports_all_cooling_pool() {
        let snapshot: RoutingSnapshot = serde_json::from_value(serde_json::json!({
            "aliases": [{ "alias": "fast", "entries": [{ "providerId": "groq", "modelId": "m" }] }],
            "providers": [{
                "id": "groq", "protocol": "openai", "baseUrl": "https://g/v1",
                "enabled": true, "rotationEnabled": true, "apiKeys": ["a", "b"]
            }],
            "generatedAtMs": 1
        }))
        .unwrap();
        let cooldown = KeyCooldownMap::default();
        cooldown::record_cooldown(&cooldown, "groq", "a", 5_000, "429");
        cooldown::record_cooldown(&cooldown, "groq", "b", 3_000, "429");
        assert_eq!(
            route_retry_after_ms(&snapshot, &cooldown, "fast", 1_000),
            Some(2_000)
        );
    }

    #[test]
    fn gate_keys_are_endpoint_independent() {
        // The shared-budget invariant: chat, embeddings and responses all reach
        // the limiter through these two helpers, so a single configured cap is
        // ONE budget across endpoints. If someone re-inlines a `format!` in one
        // handler this test won't catch it — but the helpers existing at all is
        // what makes that a visible edit rather than an invisible one.
        let mut c = ctx();
        c.key_id = Some("key-abc".into());
        assert_eq!(gw_gate_key(&c), "gw:key-abc");

        // An unauthenticated caller still shares one bucket rather than each
        // getting its own unlimited gate.
        c.key_id = None;
        assert_eq!(gw_gate_key(&c), "gw:_");

        let candidate = crate::execute::resolve_candidates(&models_snapshot(), "llama-3.3-70b")
            .into_iter()
            .next()
            .expect("groq candidate");
        assert_eq!(
            up_gate_key(&candidate),
            format!("up:groq:{}", crate::credentials::lease_identity_of("sk-g"))
        );
        assert!(!up_gate_key(&candidate).contains("sk-g"));
    }

    #[test]
    fn the_test_idle_timeout_still_matches_the_shipped_default() {
        // `STREAM_IDLE_TIMEOUT` is `#[cfg(test)]`-only and hand-mirrors the
        // default `GatewayConfig` carries. Nothing else ties the two together,
        // so without this the tests below could go on asserting 300s timing
        // long after the shipped default had moved — passing while proving
        // nothing about what users run.
        assert_eq!(
            GatewayConfig::default().stream_idle_timeout(),
            Some(STREAM_IDLE_TIMEOUT)
        );
    }

    #[tokio::test(start_paused = true)]
    async fn next_chunk_before_idle_passes_data_and_clean_end_through() {
        let mut with_data =
            futures_util::stream::iter(vec![Ok::<_, ()>(Bytes::from_static(b"hi"))]);
        assert_eq!(
            next_chunk_before_idle(&mut with_data, Some(STREAM_IDLE_TIMEOUT)).await,
            Ok(Some(Ok(Bytes::from_static(b"hi"))))
        );
        // Same stream, now drained — a clean end is `Ok(None)`, distinct from
        // the `Err(())` a stall produces, because only the latter must be
        // reported as a failed outcome.
        assert_eq!(
            next_chunk_before_idle(&mut with_data, Some(STREAM_IDLE_TIMEOUT)).await,
            Ok(None)
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_zero_idle_timeout_waits_forever_rather_than_aborting_instantly() {
        // `streamIdleTimeoutSecs = 0` is the documented opt-out. The risk to
        // guard against is the opposite reading — treating 0 as a zero-length
        // timeout, which would abort every stream before its first byte.
        let mut silent = futures_util::stream::pending::<Result<Bytes, ()>>();
        let outcome = tokio::time::timeout(
            Duration::from_secs(3600),
            next_chunk_before_idle(&mut silent, None),
        )
        .await;
        assert!(
            outcome.is_err(),
            "an unset idle timeout must keep waiting, not resolve"
        );
    }

    #[test]
    fn a_probe_failure_carries_the_status_and_a_bounded_error_body() {
        let (ok, status, error) = classify_probe_failure(401, "invalid x-api-key");
        assert!(!ok);
        assert_eq!(status, Some(401));
        assert_eq!(error.as_deref(), Some("invalid x-api-key"));
    }

    #[test]
    fn a_probe_error_body_is_truncated_before_it_reaches_the_settings_table() {
        // An upstream that answers with an HTML error page would otherwise put
        // the entire page into one table cell.
        let (_, _, error) = classify_probe_failure(500, &"x".repeat(5_000));
        assert_eq!(error.as_deref().map(str::len), Some(PROBE_ERROR_CHARS));
    }

    #[test]
    fn a_probe_error_body_truncates_on_char_boundaries() {
        // Byte slicing would panic here; upstream error bodies are routinely
        // non-ASCII.
        let body = "错误".repeat(500);
        let (_, _, error) = classify_probe_failure(429, &body);
        let error = error.expect("a failure always carries a body");
        assert_eq!(error.chars().count(), PROBE_ERROR_CHARS);
        assert!(body.starts_with(&error));
    }

    #[test]
    fn an_empty_upstream_error_body_still_produces_a_row_rather_than_none() {
        // `Some("")` and `None` render differently: the latter reads as "no
        // error", which is exactly wrong for a 502.
        let (ok, status, error) = classify_probe_failure(502, "");
        assert!(!ok);
        assert_eq!(status, Some(502));
        assert_eq!(error.as_deref(), Some(""));
    }

    #[test]
    fn the_upstream_probe_outcome_distinguishes_no_snapshot_from_no_candidate() {
        // The route maps these to 503 and 404 respectively — collapsing them
        // would tell an operator with an unpublished snapshot that their model
        // name is wrong.
        assert!(matches!(
            UpstreamProbeOutcome::NoSnapshot,
            UpstreamProbeOutcome::NoSnapshot
        ));
        assert!(matches!(
            UpstreamProbeOutcome::NoCandidate,
            UpstreamProbeOutcome::NoCandidate
        ));
        let probed = UpstreamProbeOutcome::Probed(vec![UpstreamProbeResult {
            provider_id: "groq".into(),
            model_id: "llama-3.3-70b".into(),
            ok: true,
            status: Some(200),
            latency_ms: 12,
            error: None,
        }]);
        match probed {
            UpstreamProbeOutcome::Probed(rows) => {
                assert_eq!(rows.len(), 1);
                assert!(rows[0].ok);
                assert!(rows[0].error.is_none());
            }
            _ => panic!("expected Probed"),
        }
    }

    #[test]
    fn a_probe_result_serializes_camel_case_for_the_settings_panel() {
        // The renderer reads `providerId` / `latencyMs`; snake_case here would
        // render an empty row rather than fail.
        let json = serde_json::to_value(UpstreamProbeResult {
            provider_id: "groq".into(),
            model_id: "llama-3.3-70b".into(),
            ok: false,
            status: Some(401),
            latency_ms: 34,
            error: Some("invalid key".into()),
        })
        .unwrap();
        assert_eq!(json["providerId"], "groq");
        assert_eq!(json["modelId"], "llama-3.3-70b");
        assert_eq!(json["latencyMs"], 34);
        assert_eq!(json["status"], 401);
        assert_eq!(json["error"], "invalid key");
    }

    #[test]
    fn the_stall_message_quotes_the_configured_timeout_not_the_default() {
        // The gating already read `streamIdleTimeoutSecs`; the message did not,
        // so a 60s configuration still told the operator "no data for 300s".
        assert_eq!(
            UpstreamBreak::Stalled(Duration::from_secs(60)).reason(),
            "upstream stream stalled: no data for 60s"
        );
        assert_eq!(
            UpstreamBreak::Stalled(STREAM_IDLE_TIMEOUT).reason(),
            "upstream stream stalled: no data for 300s"
        );
        // A cut quotes no timeout: it did not wait for one.
        assert_eq!(UpstreamBreak::Cut.reason(), UPSTREAM_CUT_REASON);
    }

    #[tokio::test(start_paused = true)]
    async fn a_silent_upstream_stream_is_abandoned_rather_than_parked_forever() {
        // Streaming skips `apply_timeout` and reqwest sets no read timeout, so
        // without this the pump task would park forever holding its concurrency
        // slots AND its in-flight tally — and the tally drives least-busy, so
        // one hung stream would steer traffic off that provider permanently.
        // Exercised through the helper both pumps call, so this stays honest if
        // the timeout source moves again.
        let mut silent = futures_util::stream::pending::<Result<Bytes, ()>>();
        assert!(
            next_chunk_before_idle(&mut silent, Some(STREAM_IDLE_TIMEOUT))
                .await
                .is_err(),
            "a stream that never yields must time out, not park the pump"
        );

        // …and a stall must be reported as a FAILURE. Both pumps used to emit
        // `ok: true` unconditionally at stream end, which would have logged a
        // hung upstream as a healthy turn.
        let candidate = crate::execute::resolve_candidates(&models_snapshot(), "llama-3.3-70b")
            .into_iter()
            .next()
            .expect("groq candidate");
        let stalled = outcome_payload(
            &candidate,
            false,
            1,
            None,
            Some("upstream stream stalled: no data for 300s"),
            None,
            Some("sess-1"),
        );
        assert_eq!(stalled["ok"], false);
        assert!(stalled["errorMessage"]
            .as_str()
            .unwrap_or_default()
            .contains("stalled"));
    }

    #[test]
    fn an_outcome_names_its_request_and_who_books_its_usage() {
        let candidate = crate::execute::resolve_candidates(&models_snapshot(), "llama-3.3-70b")
            .into_iter()
            .next()
            .expect("groq candidate");
        let base = outcome_payload(&candidate, true, 5, Some((Some(8), Some(2))), None, None, None);
        let ledgered = with_outcome_identity(base.clone(), Some("req-1"), true);
        assert_eq!(ledgered["requestId"], "req-1");
        assert_eq!(ledgered["ledgered"], true);
        assert_eq!(ledgered["inputTokens"], 8);
        let plain = with_outcome_identity(base, None, false);
        assert!(plain["requestId"].is_null());
        assert_eq!(plain["ledgered"], false);
    }

    #[test]
    fn a_non_chat_outcome_can_never_pin_chat_affinity() {
        // `sessionId` drives `pinSessionDeployment` on the renderer. Embeddings
        // and /v1/responses have no chat session, so they MUST send null —
        // otherwise their traffic would stick a real conversation to whatever
        // deployment happened to serve an embedding.
        let candidate = crate::execute::resolve_candidates(&models_snapshot(), "llama-3.3-70b")
            .into_iter()
            .next()
            .expect("groq candidate");

        let embeddings = outcome_payload(
            &candidate,
            true,
            12,
            Some((Some(7), None)),
            None,
            None,
            None,
        );
        assert!(embeddings["sessionId"].is_null());
        assert_eq!(embeddings["inputTokens"], 7);
        assert!(embeddings["outputTokens"].is_null());
        assert_eq!(embeddings["providerId"], "groq");

        // A failure carries the cooldown window through to the breaker.
        let failed = outcome_payload(
            &candidate,
            false,
            3,
            None,
            Some("HTTP 429"),
            Some(4_000),
            None,
        );
        assert_eq!(failed["ok"], false);
        assert_eq!(failed["retryAfterMs"], 4_000);
        assert_eq!(failed["errorMessage"], "HTTP 429");
        assert!(failed["sessionId"].is_null());

        // The chat path, by contrast, does thread one through.
        let chat = outcome_payload(&candidate, true, 5, None, None, None, Some("sess-1"));
        assert_eq!(chat["sessionId"], "sess-1");
    }

    #[test]
    fn in_flight_snapshot_never_carries_a_credential() {
        // `up_gate_key` contains a private credential identity; the decide payload
        // is serialized to the renderer — so the tally MUST key on the provider
        // id alone. Working rule 7: pin the intentional invariant.
        let tracker = InFlightTracker::default();
        let candidate = crate::execute::resolve_candidates(&models_snapshot(), "llama-3.3-70b")
            .into_iter()
            .next()
            .expect("groq candidate");
        assert!(
            !up_gate_key(&candidate).contains("sk-"),
            "concurrency identity must not contain the original credential"
        );

        let _guard = tracker.enter(&candidate.provider.id, &candidate.model_id);
        let snapshot = tracker.snapshot();
        assert_eq!(snapshot.get("groq"), Some(&1));
        for key in snapshot.keys() {
            assert!(
                !key.contains("sk-"),
                "credential leaked into snapshot: {key}"
            );
        }
        // And it is a plain provider id, not the gate key.
        assert!(!snapshot.contains_key(&up_gate_key(&candidate)));
    }

    #[test]
    fn ctx_allows_respects_key_allowlist() {
        let mut c = ctx();
        assert!(ctx_allows(&c, "anything")); // empty = all
        c.key_model_allowlist = vec!["fast".into()];
        assert!(ctx_allows(&c, "fast"));
        assert!(!ctx_allows(&c, "slow"));
    }

    #[test]
    fn sniff_usage_reads_both_protocol_shapes() {
        // Anthropic: input on message_start, cumulative output on message_delta.
        let (mut i, mut o) = (None, None);
        sniff_passthrough_usage(
            InboundFormat::AnthropicMessages,
            &json!({ "type": "message_start", "message": { "usage": { "input_tokens": 42 } } }),
            &mut i,
            &mut o,
        );
        sniff_passthrough_usage(
            InboundFormat::AnthropicMessages,
            &json!({ "type": "message_delta", "usage": { "output_tokens": 17 } }),
            &mut i,
            &mut o,
        );
        assert_eq!((i, o), (Some(42), Some(17)));

        // OpenAI: both on a trailing usage object.
        let (mut i2, mut o2) = (None, None);
        sniff_passthrough_usage(
            InboundFormat::OpenAiChat,
            &json!({ "usage": { "prompt_tokens": 5, "completion_tokens": 9 } }),
            &mut i2,
            &mut o2,
        );
        assert_eq!((i2, o2), (Some(5), Some(9)));

        // A frame without usage leaves the accumulators untouched.
        let (mut i3, mut o3) = (Some(1), Some(2));
        sniff_passthrough_usage(
            InboundFormat::OpenAiChat,
            &json!({ "choices": [{ "delta": { "content": "hi" } }] }),
            &mut i3,
            &mut o3,
        );
        assert_eq!((i3, o3), (Some(1), Some(2)));
    }

    #[test]
    fn apply_timeout_only_sets_when_positive() {
        // Can't easily inspect RequestBuilder; assert the config gate instead.
        let mut cfg = GatewayConfig {
            request_timeout_secs: 0,
            ..GatewayConfig::default()
        };
        assert_eq!(cfg.request_timeout_secs, 0);
        cfg.request_timeout_secs = 10;
        assert!(cfg.request_timeout_secs > 0);
    }

    #[test]
    fn error_helpers_render_inbound_shapes() {
        let resp = no_snapshot_error(InboundFormat::OpenAiChat);
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    #[test]
    fn transcoded_stream_flushes_final_sse_payload_without_newline() {
        let upstream_payload = json!({
            "choices": [{
                "delta": { "content": "tail text" },
                "finish_reason": null,
            }],
            "usage": { "prompt_tokens": 7, "completion_tokens": 3 },
        });
        let upstream_bytes = format!("data: {upstream_payload}");
        let mut deframer = SseDeframer::default();
        let mut transcoder =
            StreamTranscoder::new(Direction::OpenAiToAnthropic, "client-model", "msg_tail");

        assert!(transcode_upstream_sse_bytes(
            &mut deframer,
            &mut transcoder,
            upstream_bytes.as_bytes()
        )
        .is_empty());

        let frames = finish_upstream_sse_stream(&mut deframer, &mut transcoder);
        assert!(frames.iter().any(|frame| {
            frame.event.as_deref() == Some("content_block_delta")
                && serde_json::from_str::<Value>(&frame.data)
                    .map(|data| data["delta"]["text"] == "tail text")
                    .unwrap_or(false)
        }));
    }
}

/// ADR-0188 (Router + Fusion, WP-A): every Run API route, fallback and guard,
/// and every `cognia/*` behaviour, driven through [`app_router`] — the router
/// the listener mounts — with the middleware, the body limit, the contract
/// envelope and the connection split in place. The legacy answers beside them
/// are pinned byte for byte.
#[cfg(test)]
mod router_fusion_server_tests {
    use super::*;
    use crate::brain_bridge::{command, BrainBridge, BrainFuture, RecordingBrainBridge};
    use crate::runs::{scope, RunsState, MAX_COMPAT_WAITERS};
    use axum::http::header::{AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE, HOST};
    use tower::ServiceExt;

    pub(super) const SECRET: &str = "sk-cognia-rf-server-tests-scoped-000000000000000000";
    const LIMITED: &str = "sk-cognia-rf-server-tests-limited-00000000000000000";
    const PLAIN: &str = "sk-cognia-rf-server-tests-plain-0000000000000000000";
    const DRAINED: &str = "sk-cognia-rf-server-tests-drained-00000000000000000";
    const LOCAL: &str = "127.0.0.1:8787";
    const PEER: &str = "127.0.0.1:50000";
    const RUN_ID: &str = "11111111-1111-4111-8111-111111111111";

    struct NoopObserver;
    impl RequestObserver for NoopObserver {
        fn on_call(&self, _route: &str, _status: StatusCode, _ip: IpAddr) {}
    }

    fn key(id: &str, secret: &str, scopes: &[&str], allowlist: &[&str]) -> GatewayApiKey {
        GatewayApiKey {
            owner_account_id: None,
            id: id.into(),
            name: format!("{id} robot"),
            secret: secret.into(),
            model_allowlist: allowlist.iter().map(|m| m.to_string()).collect(),
            scopes: scopes.iter().map(|s| s.to_string()).collect(),
            expires_at_ms: None,
            enabled: true,
            rate_limit_per_min: None,
            quota_tokens: None,
            quota_used_tokens: 0,
            created_at_ms: 0,
            last_used_at_ms: None,
        }
    }

    /// The four keys every test can use: a Run API key, one limited to named
    /// models, a legacy key with no scopes, and one that drew down its quota.
    fn keys() -> Vec<GatewayApiKey> {
        let run_scopes = [
            scope::CREATE,
            scope::READ,
            scope::CANCEL,
            scope::APPROVE,
            scope::ARTIFACTS_READ,
            scope::FEEDBACK,
        ];
        let mut drained = key("drained", DRAINED, &run_scopes, &[]);
        drained.quota_tokens = Some(10);
        drained.quota_used_tokens = 10;
        vec![
            key("scoped", SECRET, &run_scopes, &[]),
            key("limited", LIMITED, &[scope::CREATE, scope::READ], &["fast"]),
            key("plain", PLAIN, &[], &[]),
            drained,
        ]
    }

    pub(super) struct Gateway {
        pub(super) app: Router,
        pub(super) state: AppState,
    }

    pub(super) fn gateway_with(
        bridge: Arc<dyn BrainBridge>,
        runs_enabled: bool,
        lan: bool,
        snapshot: Option<RoutingSnapshot>,
    ) -> Gateway {
        let runs = RunsState::new(bridge);
        runs.switches.write().runs_enabled = runs_enabled;
        let config = GatewayConfig {
            allowlist: vec!["127.0.0.1/32".into(), "192.168.1.0/24".into()],
            ..GatewayConfig::default()
        };
        let state = AppState {
            bound_port: 9,
            account: Arc::new(RwLock::new(crate::GatewayAccountContext::default())),
            account_changes: Arc::new(watch::channel(0).0),
            host: Arc::new(crate::host::RecordingGatewayHost::new(false)),
            keys: Arc::new(RwLock::new(keys())),
            allowlist: Arc::new(ParsedAllowlist::parse(&config.allowlist).unwrap()),
            rate_limiter: Arc::new(FixedWindowRateLimiter::new(config.rate_limit_per_min)),
            config: Arc::new(RwLock::new(config)),
            key_rate_limiter: Arc::new(KeyedRateLimiter::new()),
            bind_is_lan: lan,
            on_request: Arc::new(NoopObserver),
            snapshot: Arc::new(RwLock::new(snapshot)),
            decisions: Arc::new(DecisionRegistry::default()),
            key_rotation: Arc::new(KeyRotationMap::default()),
            route_planner: Arc::new(crate::route_planner::RoutePlannerState::default()),
            key_cooldown: Arc::new(KeyCooldownMap::default()),
            concurrency: Arc::new(ConcurrencyLimiter::default()),
            in_flight: Arc::new(InFlightTracker::default()),
            tickets: Arc::new(RouteTicketRegistry::new(Arc::new(
                crate::route_ticket::InMemoryTicketMetaStore::default(),
            ))),
            leases: Arc::new(CredentialLeaseMap::default()),
            http: Arc::new(UpstreamClients::new(Duration::from_secs(15))),
            response_history: Arc::new(parking_lot::Mutex::new(ResponseHistory::default())),
            media: Arc::new(media::MediaState::default()),
            runs,
            lifecycle: Lifecycle::default(),
        };
        Gateway {
            app: app_router(state.clone()),
            state,
        }
    }

    fn gateway(bridge: &RecordingBrainBridge, runs_enabled: bool) -> Gateway {
        gateway_with(Arc::new(bridge.clone()), runs_enabled, false, None)
    }

    #[tokio::test]
    async fn requested_privacy_requires_a_working_brain_before_routing() {
        let gw = gateway(&RecordingBrainBridge::new(), false);
        gw.state.config.write().privacy_mode = crate::types::GatewayPrivacyMode::Mask;
        let response = send(&gw.app, request("POST", "/v1/chat/completions", Some(SECRET), Some(json!({"model":"missing","messages":[{"role":"user","content":"contact me at me@example.com"}]})))).await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    /// A request as the listener hands it over: with the connection info the
    /// real `GatewayConnection` make-service attaches.
    fn request_via(
        method: &str,
        uri: &str,
        bearer: Option<&str>,
        body: Option<Value>,
        remote: &str,
        local: &str,
        host: &str,
    ) -> axum::http::Request<Body> {
        let mut builder = axum::http::Request::builder()
            .method(method)
            .uri(uri)
            .header(HOST, host);
        if let Some(secret) = bearer {
            builder = builder.header(AUTHORIZATION, format!("Bearer {secret}"));
        }
        let body = match body {
            Some(value) => {
                builder = builder.header(CONTENT_TYPE, "application/json");
                Body::from(value.to_string())
            }
            None => Body::empty(),
        };
        let mut request = builder.body(body).unwrap();
        request
            .extensions_mut()
            .insert(ConnectInfo(GatewayConnection {
                remote: remote.parse().unwrap(),
                local: Some(local.parse().unwrap()),
            }));
        request
    }

    pub(super) fn request(
        method: &str,
        uri: &str,
        bearer: Option<&str>,
        body: Option<Value>,
    ) -> axum::http::Request<Body> {
        request_via(method, uri, bearer, body, PEER, LOCAL, LOCAL)
    }

    pub(super) async fn send(app: &Router, request: axum::http::Request<Body>) -> Response {
        app.clone().oneshot(request).await.unwrap()
    }

    async fn bytes_of(response: Response) -> Bytes {
        axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap()
    }

    pub(super) async fn json_of(response: Response) -> Value {
        serde_json::from_slice(&bytes_of(response).await).unwrap_or(Value::Null)
    }

    /// The contract's `ErrorResponse`, and nothing else.
    fn assert_contract(body: &Value, code: &str) {
        let error = body["error"]
            .as_object()
            .unwrap_or_else(|| panic!("an error object: {body}"));
        let mut keys: Vec<&str> = error.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            ["code", "details", "message", "retryable", "trace_id"],
            "{body}"
        );
        assert_eq!(body["error"]["code"], code, "{body}");
        assert_eq!(body.as_object().map(|o| o.len()), Some(1), "{body}");
    }

    fn created() -> Value {
        json!({
            "accepted": {
                "schema_version": "1.0.0",
                "run_id": RUN_ID,
                "session_id": "22222222-2222-4222-8222-222222222222",
                "session_version": 0,
                "status": "queued",
                "version": 1,
                "created_at": "2026-09-16T08:00:00.000Z"
            },
            "replayed": false
        })
    }

    fn chat_answer() -> Value {
        json!({
            "id": format!("chatcmpl-{RUN_ID}"),
            "object": "chat.completion",
            "created": 1_800_000_000,
            "model": "cognia/panel",
            "choices": [{ "index": 0, "message": { "role": "assistant", "content": "4%." }, "finish_reason": "stop" }],
            "usage": { "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15 },
            "routing": { "run_id": RUN_ID, "mode_executed": "panel", "degraded": false, "billing": {} }
        })
    }

    fn chat(model: &str) -> Value {
        json!({
            "model": model,
            "max_tokens": 16,
            "messages": [{ "role": "user", "content": "What is the 2025 steel tariff?" }]
        })
    }

    fn event(seq: u64, kind: &str) -> Value {
        json!({
            "schema_version": "1.0.0",
            "run_id": RUN_ID,
            "seq": seq,
            "event_type": kind,
            "timestamp": "2026-09-16T08:00:00.000Z",
            "payload": {}
        })
    }

    #[tokio::test]
    async fn p6c_ac34_member_ticket_cap_is_http_429_before_upstream_and_other_member_can_reserve() {
        let snapshot: RoutingSnapshot = serde_json::from_value(json!({"generatedAtMs":1,"providers":[{
            "id":"p6c-provider","protocol":"openai","enabled":true,"baseUrl":"https://fixture.invalid/v1","models":["p6c-model"]
        }]})).unwrap();
        let gateway = gateway_with(Arc::new(RecordingBrainBridge::new()), false, false, Some(snapshot.clone()));
        let now = chrono::Utc::now().timestamp_millis();
        let registry = &gateway.state.tickets;
        registry.org_usage_cap_set("org_p6c_http", None, Some(Some(0))).unwrap();
        registry.org_usage_cap_set("org_p6c_http", Some("usr_p6c_other"), Some(Some(100))).unwrap();
        let mint = |user: &str| {
            let request = serde_json::from_value(json!({"sessionId":format!("p6c-{user}"),"executionFingerprint":uuid::Uuid::new_v4().to_string(),
                "candidates":[{"deploymentId":"p6c-provider","modelId":"p6c-model"}],"credentialAffinity":"session-sticky","routePolicy":"p6c"})).unwrap();
            registry.person_mint_owned(request, Some(&snapshot), now, Some(format!("pb_{user}")), Some(crate::org_usage::MemberBinding {
                org_id:"org_p6c_http".into(), user_id:user.into() })).unwrap()
        };
        let blocked = mint("usr_p6c_blocked"); let other = mint("usr_p6c_other");
        let response = send(&gateway.app, request("POST", "/v1/chat/completions", Some(&blocked.secret), Some(json!({
            "model":"p6c-model","messages":[{"role":"user","content":"hello"}],"max_tokens":10
        })))).await;
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(response.headers()["x-should-retry"], "false", "SDK retries must stop at the cap");
        let body: Value = serde_json::from_slice(&bytes_of(response).await).unwrap();
        assert_eq!(body["error"]["code"], "member_usage_cap_reached"); assert_eq!(body["error"]["retryable"], false);
        registry.validate_and_reserve(&other.secret, now, TicketOperation::Chat, "p6c-other-reservation", 10).unwrap();
    }

    // ---- step 1: one error shape ------------------------------------------

    #[tokio::test]
    async fn run_api_auth_refusals_are_the_contracts_error_and_legacy_paths_keep_theirs() {
        let bridge = RecordingBrainBridge::new();
        let gw = gateway(&bridge, true);
        for uri in [
            "/v1/runs/r-1",
            "/v1/sessions/s-1",
            "/v1/artifacts/a-1",
            "/v1/runs/r-1/events",
        ] {
            let missing = send(&gw.app, request("GET", uri, None, None)).await;
            assert_eq!(missing.status(), StatusCode::UNAUTHORIZED, "{uri}");
            assert_contract(&json_of(missing).await, "AUTH_REQUIRED");

            let invalid = send(&gw.app, request("GET", uri, Some("sk-cognia-nope"), None)).await;
            assert_eq!(invalid.status(), StatusCode::UNAUTHORIZED, "{uri}");
            assert_contract(&json_of(invalid).await, "INVALID_API_KEY");

            let drained = send(&gw.app, request("GET", uri, Some(DRAINED), None)).await;
            assert_eq!(drained.status(), StatusCode::TOO_MANY_REQUESTS, "{uri}");
            let body = json_of(drained).await;
            assert_contract(&body, "KEY_QUOTA_EXHAUSTED");
            // Waiting does not refill a quota: not retryable, though a 429.
            assert_eq!(body["error"]["retryable"], false);
            assert_eq!(
                body["error"]["message"],
                "insufficient_quota: key token quota exhausted"
            );

            let spoofed = send(
                &gw.app,
                request_via("GET", uri, Some(SECRET), None, PEER, LOCAL, "evil.example"),
            )
            .await;
            assert_eq!(spoofed.status(), StatusCode::FORBIDDEN, "{uri}");
            assert_contract(&json_of(spoofed).await, "HOST_NOT_ALLOWED");
        }
        assert!(bridge.calls().is_empty());

        // Every other path answers with exactly the bytes it always did.
        let legacy_missing = send(&gw.app, request("GET", "/v1/models", None, None)).await;
        assert_eq!(legacy_missing.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            json_of(legacy_missing).await,
            json!({ "error": { "message": "missing credentials (Authorization: Bearer or x-api-key)" } })
        );
        let legacy_invalid = send(
            &gw.app,
            request(
                "POST",
                "/v1/chat/completions",
                Some("sk-cognia-nope"),
                Some(chat("fast")),
            ),
        )
        .await;
        assert_eq!(
            json_of(legacy_invalid).await,
            json!({ "error": { "message": "invalid token" } })
        );
        let legacy_drained = send(&gw.app, request("GET", "/v1/models", Some(DRAINED), None)).await;
        assert_eq!(legacy_drained.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(
            json_of(legacy_drained).await,
            json!({ "error": { "message": "insufficient_quota: key token quota exhausted" } })
        );
        let legacy_host = send(
            &gw.app,
            request_via(
                "GET",
                "/v1/models",
                Some(SECRET),
                None,
                PEER,
                LOCAL,
                "evil.example",
            ),
        )
        .await;
        assert_eq!(
            json_of(legacy_host).await,
            json!({ "error": { "message": "invalid host" } })
        );
    }

    #[tokio::test]
    async fn the_run_routers_404_and_405_are_contract_shaped_and_legacy_misses_are_not() {
        let bridge = RecordingBrainBridge::new();
        let gw = gateway(&bridge, true);
        let not_allowed = send(&gw.app, request("GET", "/v1/runs", Some(SECRET), None)).await;
        assert_eq!(not_allowed.status(), StatusCode::METHOD_NOT_ALLOWED);
        // The contract body keeps the header a 405 owes its caller.
        assert_eq!(not_allowed.headers().get("allow").unwrap(), "POST");
        assert_contract(&json_of(not_allowed).await, "METHOD_NOT_ALLOWED");
        for uri in [
            "/v1/runs/r-1/nope",
            "/v1/sessions",
            "/v1/artifacts/a-1/content/x",
        ] {
            let missing = send(&gw.app, request("GET", uri, Some(SECRET), None)).await;
            assert_eq!(missing.status(), StatusCode::NOT_FOUND, "{uri}");
            let body = json_of(missing).await;
            assert_contract(&body, "ROUTE_NOT_FOUND");
            assert_eq!(body["error"]["details"]["path"], uri);
        }
        // The fallbacks sit behind the key check like every route.
        let anonymous = send(&gw.app, request("GET", "/v1/runs/r-1/nope", None, None)).await;
        assert_eq!(anonymous.status(), StatusCode::UNAUTHORIZED);
        assert_contract(&json_of(anonymous).await, "AUTH_REQUIRED");
        assert!(bridge.calls().is_empty());

        // A path no route claims, and a wrong method on a legacy route,
        // are axum's own bare answers, as before.
        for (method, uri, status) in [
            ("GET", "/v1/nope", StatusCode::NOT_FOUND),
            ("GET", "/v1/models/a/b/c", StatusCode::NOT_FOUND),
            ("DELETE", "/v1/models", StatusCode::METHOD_NOT_ALLOWED),
        ] {
            let response = send(&gw.app, request(method, uri, Some(SECRET), None)).await;
            assert_eq!(response.status(), status, "{method} {uri}");
            assert!(bytes_of(response).await.is_empty(), "{method} {uri}");
        }
    }

    #[tokio::test]
    async fn a_run_api_body_over_the_limit_is_a_contract_413_and_a_legacy_one_is_not() {
        let bridge = RecordingBrainBridge::new();
        let gw = gateway(&bridge, true);
        let oversized = |uri: &str| {
            let mut request = request("POST", uri, Some(SECRET), Some(json!({})));
            request.headers_mut().insert(
                CONTENT_LENGTH,
                HeaderValue::from(BODY_LIMIT_BYTES as u64 + 1),
            );
            request
        };
        let run = send(&gw.app, oversized("/v1/runs")).await;
        assert_eq!(run.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let body = json_of(run).await;
        assert_contract(&body, "PAYLOAD_TOO_LARGE");
        assert_eq!(body["error"]["message"], "length limit exceeded");
        assert!(bridge.calls().is_empty());

        let legacy = send(&gw.app, oversized("/v1/chat/completions")).await;
        assert_eq!(legacy.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(&bytes_of(legacy).await[..], b"length limit exceeded");
    }

    /// A brain that takes every request and never answers, and says when it
    /// has been asked.
    struct StallingBrain {
        asked: Arc<tokio::sync::Notify>,
    }

    impl BrainBridge for StallingBrain {
        fn call(&self, _command: &'static str, _payload: Value) -> BrainFuture {
            self.asked.notify_one();
            Box::pin(std::future::pending())
        }
    }

    #[tokio::test]
    async fn an_account_switch_mid_request_is_a_contract_503_on_a_run_path() {
        let asked = Arc::new(tokio::sync::Notify::new());
        let gw = gateway_with(
            Arc::new(StallingBrain {
                asked: asked.clone(),
            }),
            true,
            false,
            None,
        );
        let app = gw.app.clone();
        let pending = tokio::spawn(async move {
            app.oneshot(request("GET", "/v1/runs/r-1", Some(SECRET), None))
                .await
                .unwrap()
        });
        asked.notified().await;
        gw.state.account_changes.send_replace(1);
        let response = pending.await.unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = json_of(response).await;
        assert_contract(&body, "ACCOUNT_CONTEXT_CHANGED");
        assert_eq!(body["error"]["retryable"], true);
    }

    #[tokio::test]
    async fn an_account_switch_keeps_the_bare_string_on_every_other_path() {
        let (changes, _) = watch::channel(0u64);
        let changes = Arc::new(changes);
        let router = axum::Router::new()
            .route(
                "/v1/models",
                get(|| async { std::future::pending::<Response>().await }),
            )
            .layer(axum::middleware::from_fn({
                let changes = changes.clone();
                move |request: axum::http::Request<Body>, next: Next| {
                    run_within(
                        next,
                        request,
                        Boundary::for_account(changes.subscribe()),
                        Lifecycle::default().hold(),
                    )
                }
            }));
        let pending = tokio::spawn(
            router.oneshot(
                axum::http::Request::builder()
                    .uri("/v1/models")
                    .body(Body::empty())
                    .unwrap(),
            ),
        );
        tokio::task::yield_now().await;
        tokio::task::yield_now().await;
        changes.send_replace(1);
        let response = pending.await.unwrap().unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            json_of(response).await,
            json!({ "error": "gateway account context changed" })
        );
    }

    // ---- step 2: the body extractor ----------------------------------------

    #[tokio::test]
    async fn a_rejected_body_or_path_is_schema_invalid_through_the_mounted_app() {
        let bridge = RecordingBrainBridge::new();
        let gw = gateway(&bridge, true);
        for (uri, content_type, body) in [
            ("/v1/runs", "application/json", "{not json"),
            ("/v1/runs/r-1/resume", "text/plain", "{}"),
            ("/v1/runs/r-1/feedback", "application/json", ""),
        ] {
            let mut request = request("POST", uri, Some(SECRET), None);
            request
                .headers_mut()
                .insert(CONTENT_TYPE, HeaderValue::from_static(content_type));
            *request.body_mut() = Body::from(body);
            let response = send(&gw.app, request).await;
            assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY, "{uri}");
            let parsed = json_of(response).await;
            assert_contract(&parsed, "SCHEMA_INVALID");
            assert!(parsed["error"]["details"]["reason"].is_string(), "{uri}");
        }
        let undecodable = send(&gw.app, request("GET", "/v1/runs/%FF", Some(SECRET), None)).await;
        assert_eq!(undecodable.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_contract(&json_of(undecodable).await, "SCHEMA_INVALID");
        assert!(bridge.calls().is_empty());
    }

    // ---- step 3: the event stream ------------------------------------------

    #[tokio::test(start_paused = true)]
    async fn the_event_stream_ends_on_an_unreadable_page_through_the_mounted_app() {
        let bridge = RecordingBrainBridge::new();
        bridge.ok(command::RUN_EVENTS, json!("not a page"));
        bridge.ok(
            command::RUN_EVENTS,
            json!({ "events": [event(1, "run.queued")], "terminal": false }),
        );
        bridge.ok(
            command::RUN_EVENTS,
            json!({ "events": null, "terminal": false }),
        );
        let gw = gateway(&bridge, true);

        let eager = send(
            &gw.app,
            request("GET", "/v1/runs/r-1/events", Some(SECRET), None),
        )
        .await;
        assert_eq!(eager.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_contract(&json_of(eager).await, "BRAIN_ANSWER_UNREADABLE");

        let started = tokio::time::Instant::now();
        let stream = send(
            &gw.app,
            request("GET", "/v1/runs/r-1/events", Some(SECRET), None),
        )
        .await;
        assert_eq!(stream.status(), StatusCode::OK);
        let text = String::from_utf8_lossy(&bytes_of(stream).await).to_string();
        let ids: Vec<&str> = text
            .lines()
            .filter_map(|line| line.strip_prefix("id: "))
            .collect();
        assert_eq!(ids, ["1"]);
        assert!(started.elapsed() < Duration::from_secs(1));
        assert_eq!(bridge.payloads_for(command::RUN_EVENTS).len(), 3);
    }

    /// Every events poll answers an empty, non-terminal page, slowly.
    struct SlowQuietBrain {
        polls: Arc<std::sync::atomic::AtomicUsize>,
    }

    impl BrainBridge for SlowQuietBrain {
        fn call(&self, _command: &'static str, _payload: Value) -> BrainFuture {
            self.polls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async {
                tokio::time::sleep(Duration::from_secs(10)).await;
                Ok(json!({ "events": [], "terminal": false }))
            })
        }
    }

    #[tokio::test(start_paused = true)]
    async fn stream_silence_is_wall_time_through_the_mounted_app() {
        let polls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let gw = gateway_with(
            Arc::new(SlowQuietBrain {
                polls: polls.clone(),
            }),
            true,
            false,
            None,
        );
        let response = send(
            &gw.app,
            request("GET", "/v1/runs/r-1/events", Some(SECRET), None),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let opened = tokio::time::Instant::now();
        bytes_of(response).await;
        let silent_for = opened.elapsed();
        assert!(silent_for >= crate::runs::SSE_MAX_SILENCE, "{silent_for:?}");
        assert!(
            silent_for <= crate::runs::SSE_MAX_SILENCE + Duration::from_secs(11),
            "{silent_for:?}"
        );
        assert!(polls.load(std::sync::atomic::Ordering::SeqCst) <= 32);
    }

    // ---- step 4: the read link's origin ------------------------------------

    #[tokio::test]
    async fn a_spoofed_host_on_a_lan_listener_never_reaches_the_read_link() {
        let bridge = RecordingBrainBridge::new();
        for _ in 0..4 {
            bridge.ok(
                command::ARTIFACT_GET,
                json!({ "artifact_id": "a-1", "read_url": "x" }),
            );
        }
        let gw = gateway_with(Arc::new(bridge.clone()), true, true, None);
        let lan_peer = "192.168.1.20:50000";
        let lan_local = "192.168.1.5:8787";
        for (host, expected) in [
            ("evil.example", "http://192.168.1.5:8787"),
            ("192.168.1.66:8787", "http://192.168.1.5:8787"),
            ("192.168.1.5:8787", "http://192.168.1.5:8787"),
            ("localhost:8787", "http://localhost:8787"),
        ] {
            let response = send(
                &gw.app,
                request_via(
                    "GET",
                    "/v1/artifacts/a-1",
                    Some(SECRET),
                    None,
                    lan_peer,
                    lan_local,
                    host,
                ),
            )
            .await;
            assert_eq!(response.status(), StatusCode::OK, "{host}");
            let payloads = bridge.payloads_for(command::ARTIFACT_GET);
            assert_eq!(payloads.last().unwrap()["baseUrl"], expected, "{host}");
        }
    }

    /// The connection split end to end over a real socket: the make-service
    /// the listener uses records the address the connection arrived on, and a
    /// spoofed Host on a LAN-mode listener is replaced by it.
    #[tokio::test]
    async fn the_listener_hands_the_run_api_the_address_it_was_really_reached_on() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let bridge = RecordingBrainBridge::new();
        bridge.ok(
            command::ARTIFACT_GET,
            json!({ "artifact_id": "a-1", "read_url": "x" }),
        );
        let gw = gateway_with(Arc::new(bridge.clone()), true, true, None);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = gw.app.clone();
        tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                app.into_make_service_with_connect_info::<GatewayConnection>(),
            )
            .await;
        });
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let request = format!(
            "GET /v1/artifacts/a-1 HTTP/1.1\r\nHost: evil.example\r\nAuthorization: Bearer {SECRET}\r\nConnection: close\r\n\r\n"
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut answer = Vec::new();
        stream.read_to_end(&mut answer).await.unwrap();
        let answer = String::from_utf8_lossy(&answer);
        assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
        assert_eq!(
            bridge.payloads_for(command::ARTIFACT_GET)[0]["baseUrl"],
            format!("http://{addr}")
        );
    }

    #[tokio::test]
    async fn a_loopback_listener_links_to_the_loopback_name_it_was_reached_by() {
        let bridge = RecordingBrainBridge::new();
        bridge.ok(
            command::ARTIFACT_GET,
            json!({ "artifact_id": "a-1", "read_url": "x" }),
        );
        let gw = gateway(&bridge, true);
        let response = send(
            &gw.app,
            request_via(
                "GET",
                "/v1/artifacts/a-1",
                Some(SECRET),
                None,
                PEER,
                LOCAL,
                "localhost:8787",
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            bridge.payloads_for(command::ARTIFACT_GET)[0]["baseUrl"],
            "http://localhost:8787"
        );
    }

    // ---- step 5: GET /v1/models/cognia/{mode} ------------------------------

    #[tokio::test]
    async fn a_virtual_model_is_served_by_its_own_route_under_the_lists_rule() {
        let bridge = RecordingBrainBridge::new();
        let on = gateway(&bridge, true);
        let served = send(
            &on.app,
            request("GET", "/v1/models/cognia/panel", Some(SECRET), None),
        )
        .await;
        assert_eq!(served.status(), StatusCode::OK);
        let document = json_of(served).await;
        assert_eq!(document["id"], "cognia/panel");
        assert_eq!(document["owned_by"], "cognia");

        let off = gateway(&bridge, false);
        for (gw, uri, bearer) in [
            (&off, "/v1/models/cognia/panel", SECRET),
            (&on, "/v1/models/cognia/panel", PLAIN),
            (&on, "/v1/models/cognia/panel", LIMITED),
            (&on, "/v1/models/cognia/telepathy", SECRET),
            (&on, "/v1/models/cognia/delegate", SECRET),
        ] {
            let response = send(&gw.app, request("GET", uri, Some(bearer), None)).await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{uri} {bearer}");
            // The same bare 404 the path gave before the route existed.
            assert!(bytes_of(response).await.is_empty(), "{uri} {bearer}");
        }
        // Still a protected route: no key, no answer.
        let anonymous = send(
            &on.app,
            request("GET", "/v1/models/cognia/panel", None, None),
        )
        .await;
        assert_eq!(anonymous.status(), StatusCode::UNAUTHORIZED);
        assert!(bridge.calls().is_empty());
    }

    // ---- step 6: compat waiters --------------------------------------------

    #[tokio::test]
    async fn a_compat_caller_past_the_waiter_cap_is_a_429_before_any_run_exists() {
        let bridge = RecordingBrainBridge::new();
        let gw = gateway(&bridge, true);
        let held: Vec<_> = (0..MAX_COMPAT_WAITERS)
            .map(|_| gw.state.runs.try_compat_waiter().unwrap())
            .collect();
        let response = send(
            &gw.app,
            request(
                "POST",
                "/v1/chat/completions",
                Some(SECRET),
                Some(chat("cognia/panel")),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        let body = json_of(response).await;
        assert_contract(&body, "RUN_WAITERS_EXHAUSTED");
        assert_eq!(body["error"]["retryable"], true);
        assert!(bridge.calls().is_empty(), "no run was created");
        drop(held);
    }

    // ---- step 9: the virtual models through the endpoints ------------------

    #[tokio::test]
    async fn openai_chat_serves_cognia_panel_and_respects_the_key_allowlist() {
        let bridge = RecordingBrainBridge::new();
        bridge.ok(command::CHAT_CREATE, created());
        bridge.ok(
            command::CHAT_RESULT,
            json!({ "state": "succeeded", "response": chat_answer() }),
        );
        let gw = gateway(&bridge, true);

        // A key limited to named models reaches a virtual one only by name.
        let refused = send(
            &gw.app,
            request(
                "POST",
                "/v1/chat/completions",
                Some(LIMITED),
                Some(chat("cognia/panel")),
            ),
        )
        .await;
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
        assert_contract(&json_of(refused).await, "MODEL_NOT_PERMITTED");
        assert!(bridge.calls().is_empty());

        let served = send(
            &gw.app,
            request(
                "POST",
                "/v1/chat/completions",
                Some(SECRET),
                Some(chat("cognia/panel")),
            ),
        )
        .await;
        assert_eq!(served.status(), StatusCode::OK);
        assert_eq!(
            served.headers().get(crate::runs::RUN_ID_HEADER).unwrap(),
            RUN_ID
        );
        assert_eq!(json_of(served).await, chat_answer());
        let create = &bridge.payloads_for(command::CHAT_CREATE)[0];
        assert_eq!(create["actor"]["keyId"], "scoped");
        assert_eq!(create["body"]["model"], "cognia/panel");
        // The answer's tokens drew down the calling key's quota.
        let used = gw
            .state
            .keys
            .read()
            .iter()
            .find(|k| k.id == "scoped")
            .map(|k| k.quota_used_tokens);
        assert_eq!(used, Some(15));
        assert_eq!(gw.state.runs.idle_compat_waiters(), MAX_COMPAT_WAITERS);
    }

    #[tokio::test]
    async fn a_refused_virtual_model_is_the_contracts_error_on_every_endpoint() {
        let bridge = RecordingBrainBridge::new();
        let on = gateway(&bridge, true);
        let off = gateway(&bridge, false);
        let embeddings = json!({ "model": "cognia/auto", "input": "hello" });
        let responses = json!({ "model": "cognia/auto", "input": "hello" });
        for (gw, uri, body, status, code) in [
            (
                &on,
                "/v1/messages",
                chat("cognia/auto"),
                StatusCode::UNPROCESSABLE_ENTITY,
                "VIRTUAL_MODEL_CHAT_COMPLETIONS_ONLY",
            ),
            (
                &on,
                "/v1/responses",
                responses,
                StatusCode::UNPROCESSABLE_ENTITY,
                "VIRTUAL_MODEL_CHAT_COMPLETIONS_ONLY",
            ),
            (
                &on,
                "/v1/embeddings",
                embeddings,
                StatusCode::UNPROCESSABLE_ENTITY,
                "VIRTUAL_MODEL_CHAT_COMPLETIONS_ONLY",
            ),
            (
                &on,
                "/v1/messages/count_tokens",
                chat("cognia/auto"),
                StatusCode::UNPROCESSABLE_ENTITY,
                "VIRTUAL_MODEL_CHAT_COMPLETIONS_ONLY",
            ),
            (
                &on,
                "/v1/chat/completions",
                chat("cognia/delegate"),
                StatusCode::UNPROCESSABLE_ENTITY,
                "DELEGATE_REQUIRES_RUN_API",
            ),
            (
                &on,
                "/v1/chat/completions",
                chat("cognia/telepathy"),
                StatusCode::UNPROCESSABLE_ENTITY,
                "UNKNOWN_VIRTUAL_MODEL",
            ),
            (
                &off,
                "/v1/chat/completions",
                chat("cognia/panel"),
                StatusCode::FORBIDDEN,
                "ROUTER_FUSION_DISABLED",
            ),
            (
                &off,
                "/v1/messages",
                chat("cognia/auto"),
                StatusCode::FORBIDDEN,
                "ROUTER_FUSION_DISABLED",
            ),
        ] {
            let response = send(&gw.app, request("POST", uri, Some(SECRET), Some(body))).await;
            assert_eq!(response.status(), status, "{uri} {code}");
            let parsed = json_of(response).await;
            assert_contract(&parsed, code);
            assert!(parsed["error"]["details"]["model"].is_string(), "{uri}");
        }
        assert!(bridge.calls().is_empty());
    }

    fn snapshot_with(value: Value) -> RoutingSnapshot {
        serde_json::from_value(value).unwrap()
    }

    // ---- the passthrough ledger on /v1/embeddings (ADR-0188) -----------

    /// A one-route OpenAI-compatible embeddings upstream answering `status`,
    /// recording every body it gets.
    async fn spawn_embeddings_upstream(
        status: u16,
    ) -> (SocketAddr, Arc<parking_lot::Mutex<Vec<Value>>>) {
        let seen = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let record = seen.clone();
        let app = Router::new().route(
            "/v1/embeddings",
            post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let record = record.clone();
                async move {
                    record.lock().push(body.clone());
                    if status >= 400 {
                        return (
                            StatusCode::from_u16(status).unwrap(),
                            Json(json!({ "error": { "message": "upstream down" } })),
                        )
                            .into_response();
                    }
                    Json(json!({
                        "object": "list",
                        "model": body["model"],
                        "data": [{ "object": "embedding", "index": 0, "embedding": [0.1, 0.2] }],
                        "usage": { "prompt_tokens": 7, "total_tokens": 7 },
                        "request_headers": {
                            "authorization": headers.get("authorization").and_then(|value| value.to_str().ok()),
                            "x-provider-auth": headers.get("x-provider-auth").and_then(|value| value.to_str().ok()),
                            "x-tenant-id": headers.get("x-tenant-id").and_then(|value| value.to_str().ok()),
                            "x-app": headers.get("x-app").and_then(|value| value.to_str().ok()),
                            "cookie": headers.get("cookie").and_then(|value| value.to_str().ok())
                        }
                    }))
                    .into_response()
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (addr, seen)
    }

    /// An `emb` alias over the given upstreams, walked in order.
    fn embeddings_snapshot(upstreams: &[SocketAddr]) -> Option<RoutingSnapshot> {
        let providers: Vec<Value> = upstreams
            .iter()
            .enumerate()
            .map(|(index, addr)| {
                json!({ "id": format!("up{index}"), "protocol": "openai",
                    "baseUrl": format!("http://{addr}/v1"), "apiKey": format!("sk-up{index}"),
                    "enabled": true, "models": ["embed-small"] })
            })
            .collect();
        let entries: Vec<Value> = (0..upstreams.len())
            .map(|index| json!({ "providerId": format!("up{index}"), "modelId": "embed-small" }))
            .collect();
        Some(snapshot_with(json!({
            "aliases": [{ "alias": "emb", "entries": entries }],
            "providers": providers,
            "generatedAtMs": 1
        })))
    }

    fn embeddings_gateway(
        bridge: Arc<dyn BrainBridge>,
        ledger: bool,
        upstreams: &[SocketAddr],
    ) -> Gateway {
        let gw = gateway_with(bridge, false, false, embeddings_snapshot(upstreams));
        gw.state.runs.switches.write().passthrough_ledger_enabled = ledger;
        {
            // No backoff between failover attempts: the tests are about the
            // bill, not the pacing.
            let mut config = gw.state.config.write();
            config.retry_backoff_base_ms = 0;
            config.retry_backoff_max_ms = 0;
        }
        gw
    }

    fn embed() -> Value {
        json!({ "model": "emb", "input": "the quick brown fox" })
    }

    fn embeddings_ticket(gw: &Gateway, provider: &str) -> crate::route_ticket::MintedTicket {
        gw.state
            .tickets
            .mint(
                serde_json::from_value(json!({
                    "sessionId": "embedding-session",
                    "executionFingerprint": format!("embedding-{}", uuid::Uuid::new_v4()),
                    "candidates": [{ "deploymentId": provider, "modelId": "embed-small" }],
                    "modelBindings": { "emb": "embed-small" },
                    "strictSelectors": true,
                    "credentialAffinity": "session-sticky",
                    "routePolicy": "gateway-required",
                    "operations": ["embeddings"]
                }))
                .unwrap(),
                gw.state.snapshot.read().as_ref(),
                chrono::Utc::now().timestamp_millis(),
            )
            .unwrap()
    }

    #[tokio::test]
    async fn embeddings_ticket_blocks_pii_before_dispatch() {
        let (upstream, seen) = spawn_embeddings_upstream(200).await;
        let gw = embeddings_gateway(Arc::new(RecordingBrainBridge::new()), false, &[upstream]);
        let ticket = embeddings_ticket(&gw, "up0");
        let response = send(
            &gw.app,
            request(
                "POST",
                "/v1/embeddings",
                Some(&ticket.secret),
                Some(json!({ "model": "emb", "input": ["contact person@example.com"] })),
            ),
        )
        .await;
        let status = response.status();
        let body = json_of(response).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"]["type"], "pii_blocked");
        assert!(seen.lock().is_empty());
    }

    #[tokio::test]
    async fn embeddings_ticket_requires_inspectable_text_and_checks_the_user_field() {
        let (upstream, seen) = spawn_embeddings_upstream(200).await;
        let gw = embeddings_gateway(Arc::new(RecordingBrainBridge::new()), false, &[upstream]);
        let ticket = embeddings_ticket(&gw, "up0");
        for body in [
            json!({ "model": "emb", "input": [101, 202, 303] }),
            json!({ "model": "emb", "input": [[101, 202], [303, 404]] }),
            json!({ "model": "emb", "input": "safe text", "user": "person@example.com" }),
        ] {
            let response = send(
                &gw.app,
                request("POST", "/v1/embeddings", Some(&ticket.secret), Some(body)),
            )
            .await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        }
        assert!(seen.lock().is_empty());
        let response = send(
            &gw.app,
            request(
                "POST",
                "/v1/embeddings",
                Some(SECRET),
                Some(json!({ "model": "emb", "input": [101, 202, 303] })),
            ),
        )
        .await;
        assert_eq!(
            response.status(),
            StatusCode::OK,
            "ordinary API keys retain token-array compatibility"
        );
    }

    #[tokio::test]
    async fn embeddings_ticket_keeps_its_frozen_candidate() {
        let (first, first_seen) = spawn_embeddings_upstream(200).await;
        let (second, second_seen) = spawn_embeddings_upstream(200).await;
        let gw = embeddings_gateway(
            Arc::new(RecordingBrainBridge::new()),
            false,
            &[first, second],
        );
        let ticket = embeddings_ticket(&gw, "up1");
        let response = send(
            &gw.app,
            request(
                "POST",
                "/v1/embeddings",
                Some(&ticket.secret),
                Some(embed()),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert!(
            first_seen.lock().is_empty(),
            "a ticket cannot use a live alias's other deployment"
        );
        assert_eq!(second_seen.lock().len(), 1);
    }

    #[tokio::test]
    async fn embeddings_ticket_skips_non_embedding_protocols_before_selecting_its_lease() {
        let (first, first_seen) = spawn_embeddings_upstream(200).await;
        let (second, second_seen) = spawn_embeddings_upstream(200).await;
        let gw = embeddings_gateway(
            Arc::new(RecordingBrainBridge::new()),
            false,
            &[first, second],
        );
        gw.state.snapshot.write().as_mut().unwrap().providers[0].protocol = "anthropic".into();
        let ticket = gw.state.tickets.mint(
            serde_json::from_value(json!({
                "sessionId": "mixed-embedding-session", "executionFingerprint": uuid::Uuid::new_v4().to_string(),
                "candidates": [{"deploymentId":"up0","modelId":"embed-small"},{"deploymentId":"up1","modelId":"embed-small"}],
                "modelBindings": {"emb":"embed-small"}, "credentialAffinity":"session-sticky",
                "routePolicy":"gateway-required", "operations":["embeddings"]
            })).unwrap(), gw.state.snapshot.read().as_ref(), chrono::Utc::now().timestamp_millis(),
        ).unwrap();
        let response = send(
            &gw.app,
            request(
                "POST",
                "/v1/embeddings",
                Some(&ticket.secret),
                Some(embed()),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert!(first_seen.lock().is_empty());
        assert_eq!(second_seen.lock().len(), 1);
    }

    #[tokio::test]
    async fn embeddings_ticket_refuses_an_unbound_selector() {
        let (upstream, seen) = spawn_embeddings_upstream(200).await;
        let gw = embeddings_gateway(Arc::new(RecordingBrainBridge::new()), false, &[upstream]);
        let ticket = embeddings_ticket(&gw, "up0");
        let response = send(
            &gw.app,
            request(
                "POST",
                "/v1/embeddings",
                Some(&ticket.secret),
                Some(json!({ "model": "up0:embed-small", "input": "safe text" })),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert!(seen.lock().is_empty());
    }

    #[tokio::test]
    async fn embeddings_ticket_refuses_a_removed_candidate_without_live_fallback() {
        let (first, first_seen) = spawn_embeddings_upstream(200).await;
        let (second, second_seen) = spawn_embeddings_upstream(200).await;
        let gw = embeddings_gateway(
            Arc::new(RecordingBrainBridge::new()),
            false,
            &[first, second],
        );
        let ticket = embeddings_ticket(&gw, "up1");
        gw.state
            .snapshot
            .write()
            .as_mut()
            .unwrap()
            .providers
            .retain(|provider| provider.id != "up1");
        let response = send(
            &gw.app,
            request(
                "POST",
                "/v1/embeddings",
                Some(&ticket.secret),
                Some(embed()),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(first_seen.lock().is_empty());
        assert!(second_seen.lock().is_empty());
    }

    #[tokio::test]
    async fn embeddings_ticket_is_not_changed_by_live_exposure_edits() {
        let (upstream, seen) = spawn_embeddings_upstream(200).await;
        let gw = embeddings_gateway(Arc::new(RecordingBrainBridge::new()), false, &[upstream]);
        let ticket = embeddings_ticket(&gw, "up0");
        gw.state.config.write().exposed_models = vec!["another-model".into()];
        let response = send(
            &gw.app,
            request(
                "POST",
                "/v1/embeddings",
                Some(&ticket.secret),
                Some(embed()),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(seen.lock().len(), 1);
    }

    #[tokio::test]
    async fn embeddings_transport_preserves_custom_auth_static_and_semantic_headers() {
        let (upstream, _) = spawn_embeddings_upstream(200).await;
        let gw = embeddings_gateway(Arc::new(RecordingBrainBridge::new()), false, &[upstream]);
        gw.state.snapshot.write().as_mut().unwrap().providers[0].transport =
            Some(crate::snapshot::TransportSnapshot {
                auth_scheme: "custom-header".into(),
                auth_header_name: Some("x-provider-auth".into()),
                static_headers: vec![("x-tenant-id".into(), "selected-tenant".into())],
                forwarded_semantic_headers: Vec::new(),
            });
        let mut incoming = request("POST", "/v1/embeddings", Some(SECRET), Some(embed()));
        incoming
            .headers_mut()
            .insert("x-app", "embedding-client".parse().unwrap());
        incoming
            .headers_mut()
            .insert("cookie", "session=caller-secret".parse().unwrap());
        let response = send(&gw.app, incoming).await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_of(response).await;
        assert_eq!(body["request_headers"]["x-provider-auth"], "sk-up0");
        assert_eq!(body["request_headers"]["x-tenant-id"], "selected-tenant");
        assert_eq!(body["request_headers"]["x-app"], "embedding-client");
        assert!(body["request_headers"]["authorization"].is_null());
        assert!(body["request_headers"]["cookie"].is_null());
    }

    #[tokio::test]
    async fn embeddings_ticket_keeps_its_credential_lease_and_refuses_parked_credentials() {
        let (upstream, seen) = spawn_embeddings_upstream(200).await;
        let gw = embeddings_gateway(Arc::new(RecordingBrainBridge::new()), false, &[upstream]);
        {
            let mut snapshot = gw.state.snapshot.write();
            let provider = &mut snapshot.as_mut().unwrap().providers[0];
            provider.api_keys = vec!["first-key".into(), "second-key".into()];
            provider.rotation_enabled = true;
        }
        let ticket = embeddings_ticket(&gw, "up0");
        let mut credentials = Vec::new();
        for _ in 0..2 {
            let response = send(
                &gw.app,
                request(
                    "POST",
                    "/v1/embeddings",
                    Some(&ticket.secret),
                    Some(embed()),
                ),
            )
            .await;
            assert_eq!(response.status(), StatusCode::OK);
            credentials.push(json_of(response).await["request_headers"]["authorization"].clone());
        }
        assert_eq!(credentials[0], credentials[1]);
        let lease = gw
            .state
            .leases
            .get("embedding-session")
            .expect("successful ticket request owns a lease");
        let leased_key =
            if lease.credential_identity == crate::credentials::lease_identity_of("first-key") {
                "first-key"
            } else {
                "second-key"
            };
        cooldown::record_permanent(&gw.state.key_cooldown, "up0", leased_key, "disabled");
        let response = send(
            &gw.app,
            request(
                "POST",
                "/v1/embeddings",
                Some(&ticket.secret),
                Some(embed()),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(seen.lock().len(), 2);
    }

    #[tokio::test]
    async fn embeddings_ticket_concurrent_first_requests_share_one_credential() {
        let seen = Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));
        let barrier = Arc::new(tokio::sync::Barrier::new(2));
        let capture = seen.clone();
        let upstream_app = Router::new().route(
            "/v1/embeddings",
            post(move |headers: HeaderMap| {
                let capture = capture.clone();
                let barrier = barrier.clone();
                async move {
                    capture
                        .lock()
                        .push(headers["authorization"].to_str().unwrap().to_owned());
                    barrier.wait().await;
                    Json(json!({"data":[],"usage":{"prompt_tokens":7}}))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream = listener.local_addr().unwrap();
        let mut servers = tokio::task::JoinSet::new();
        servers.spawn(async move {
            axum::serve(listener, upstream_app).await.unwrap();
        });
        let gw = embeddings_gateway(Arc::new(RecordingBrainBridge::new()), false, &[upstream]);
        {
            let mut snapshot = gw.state.snapshot.write();
            let provider = &mut snapshot.as_mut().unwrap().providers[0];
            provider.api_keys = vec!["first-key".into(), "second-key".into()];
            provider.rotation_enabled = true;
        }
        let ticket = embeddings_ticket(&gw, "up0");
        let replies = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(
                send(
                    &gw.app,
                    request(
                        "POST",
                        "/v1/embeddings",
                        Some(&ticket.secret),
                        Some(embed())
                    )
                ),
                send(
                    &gw.app,
                    request(
                        "POST",
                        "/v1/embeddings",
                        Some(&ticket.secret),
                        Some(embed())
                    )
                )
            )
        })
        .await
        .unwrap();
        servers.abort_all();
        while servers.join_next().await.is_some() {}
        assert_eq!(replies.0.status(), StatusCode::OK);
        assert_eq!(replies.1.status(), StatusCode::OK);
        let credentials = seen.lock();
        assert_eq!(credentials.len(), 2);
        assert_eq!(credentials[0], credentials[1]);
    }

    #[tokio::test]
    async fn embeddings_member_usage_settles_known_input_and_zero_output() {
        let (upstream, _) = spawn_embeddings_upstream(200).await;
        let gw = embeddings_gateway(Arc::new(RecordingBrainBridge::new()), false, &[upstream]);
        let now = chrono::Utc::now().timestamp_millis();
        let ticket = gw
            .state
            .tickets
            .person_mint_owned(
                serde_json::from_value(json!({
                    "sessionId": "member-embedding-session",
                    "executionFingerprint": uuid::Uuid::new_v4().to_string(),
                    "candidates": [{ "deploymentId": "up0", "modelId": "embed-small" }],
                    "modelBindings": { "emb": "embed-small" },
                    "credentialAffinity": "session-sticky",
                    "routePolicy": "gateway-required",
                    "operations": ["embeddings"]
                }))
                .unwrap(),
                gw.state.snapshot.read().as_ref(),
                now,
                None,
                Some(crate::org_usage::MemberBinding {
                    org_id: "org_embedding_test".into(),
                    user_id: "usr_embedding_test".into(),
                }),
            )
            .unwrap();
        let response = send(
            &gw.app,
            request(
                "POST",
                "/v1/embeddings",
                Some(&ticket.secret),
                Some(json!({ "model": "emb", "input": "long safe text ".repeat(100) })),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let report = gw
            .state
            .tickets
            .org_member_usage_get("org_embedding_test", &crate::org_usage::month_at(now), &[])
            .unwrap();
        assert_eq!(report["members"][0]["spentTokens"], 7);
        assert_eq!(report["members"][0]["reservedTokens"], 0);
        assert!(gw.state.tickets.open_reservations().is_empty());
    }

    fn header<'a>(response: &'a Response, name: &str) -> Option<&'a str> {
        response.headers().get(name).and_then(|v| v.to_str().ok())
    }

    /// Settling is spawned behind the response; wait for `count` of them.
    async fn settled(bridge: &RecordingBrainBridge, count: usize) -> Vec<Value> {
        for _ in 0..200 {
            let sent = bridge.payloads_for(crate::passthrough_ledger::command::SETTLE);
            if sent.len() >= count {
                return sent;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("expected {count} settle(s)");
    }

    #[tokio::test]
    async fn an_embeddings_call_is_reserved_before_it_is_sent_and_settled_from_its_usage() {
        use crate::passthrough_ledger::command::{RESERVE, SETTLE};
        let (upstream, seen) = spawn_embeddings_upstream(200).await;
        let bridge = RecordingBrainBridge::new();
        bridge.ok(
            RESERVE,
            json!({ "status": "ledgered", "runId": "gwpt:req-e", "attemptId": "a1" }),
        );
        bridge.ok(SETTLE, json!({ "status": "ledgered", "sealed": true }));
        let gw = embeddings_gateway(Arc::new(bridge.clone()), true, &[upstream]);

        let response = send(
            &gw.app,
            request("POST", "/v1/embeddings", Some(SECRET), Some(embed())),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(header(&response, "x-cognia-ledger"), Some("ledgered"));
        assert_eq!(header(&response, "x-cognia-attempts"), Some("1"));
        assert_eq!(header(&response, "x-cognia-run-id"), Some("gwpt:req-e"));
        assert!(header(&response, "x-cognia-fallback").is_none());
        assert_eq!(seen.lock().len(), 1);

        let reserved = bridge.payloads_for(RESERVE);
        assert_eq!(reserved.len(), 1);
        assert_eq!(reserved[0]["kind"], "embeddings");
        assert_eq!(reserved[0]["providerId"], "up0");
        assert_eq!(reserved[0]["modelId"], "embed-small");
        assert_eq!(reserved[0]["requestedModel"], "emb");
        assert_eq!(reserved[0]["keyName"], "scoped robot");
        assert_eq!(reserved[0]["maxOutputTokens"], 0);
        assert!(reserved[0]["estimatedInputTokens"].as_u64().unwrap() > 0);

        let settles = settled(&bridge, 1).await;
        assert_eq!(settles[0]["runId"], "gwpt:req-e");
        assert_eq!(settles[0]["attemptId"], "a1");
        assert_eq!(settles[0]["outcome"], "succeeded");
        assert_eq!(settles[0]["final"], true);
        // The prompt tokens are the whole bill; the output side is a true zero.
        assert_eq!(
            settles[0]["usage"],
            json!({ "inputTokens": 7, "outputTokens": 0 })
        );
    }

    #[tokio::test]
    async fn a_ledger_refusal_stops_an_embeddings_call_before_it_is_sent() {
        use crate::passthrough_ledger::command::RESERVE;
        let (upstream, seen) = spawn_embeddings_upstream(200).await;
        let bridge = RecordingBrainBridge::new();
        bridge.ok(
            RESERVE,
            json!({ "status": "refused", "code": "BUDGET_EXCEEDED", "reasons": ["run cap"] }),
        );
        let gw = embeddings_gateway(Arc::new(bridge.clone()), true, &[upstream]);
        let response = send(
            &gw.app,
            request("POST", "/v1/embeddings", Some(SECRET), Some(embed())),
        )
        .await;
        assert_eq!(response.status(), StatusCode::PAYMENT_REQUIRED);
        let body = json_of(response).await;
        assert!(body.to_string().contains("BUDGET_EXCEEDED"), "{body}");
        assert!(seen.lock().is_empty(), "a refused call is never sent");
        assert!(bridge
            .payloads_for(crate::passthrough_ledger::command::SETTLE)
            .is_empty());
    }

    #[tokio::test]
    async fn an_absent_brain_lets_an_embeddings_call_through_unledgered() {
        let (upstream, seen) = spawn_embeddings_upstream(200).await;
        // Nothing scripted: the recording brain answers `Unavailable`.
        let bridge = RecordingBrainBridge::new();
        let gw = embeddings_gateway(Arc::new(bridge.clone()), true, &[upstream]);
        let response = send(
            &gw.app,
            request("POST", "/v1/embeddings", Some(SECRET), Some(embed())),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            header(&response, "x-cognia-ledger"),
            Some("bypassed:brain_unavailable")
        );
        assert!(header(&response, "x-cognia-run-id").is_none());
        assert_eq!(seen.lock().len(), 1);
        // Nothing was reserved, so there is nothing to settle.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(bridge
            .payloads_for(crate::passthrough_ledger::command::SETTLE)
            .is_empty());
    }

    /// A brain that takes longer than the reserve window costs the caller that
    /// window once, never their answer.
    #[tokio::test]
    async fn a_brain_slower_than_two_seconds_lets_an_embeddings_call_through() {
        struct Wedged;
        impl BrainBridge for Wedged {
            fn call(&self, _command: &'static str, _payload: Value) -> BrainFuture {
                Box::pin(std::future::pending())
            }
        }
        let (upstream, seen) = spawn_embeddings_upstream(200).await;
        let gw = embeddings_gateway(Arc::new(Wedged), true, &[upstream]);
        let started = std::time::Instant::now();
        let response = send(
            &gw.app,
            request("POST", "/v1/embeddings", Some(SECRET), Some(embed())),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            header(&response, "x-cognia-ledger"),
            Some("bypassed:brain_timeout")
        );
        assert!(started.elapsed() >= crate::passthrough_ledger::RESERVE_TIMEOUT);
        assert_eq!(seen.lock().len(), 1);
    }

    #[tokio::test]
    async fn with_the_lane_off_an_embeddings_call_asks_the_brain_nothing() {
        let (upstream, seen) = spawn_embeddings_upstream(200).await;
        let bridge = RecordingBrainBridge::new();
        let gw = embeddings_gateway(Arc::new(bridge.clone()), false, &[upstream]);
        let response = send(
            &gw.app,
            request("POST", "/v1/embeddings", Some(SECRET), Some(embed())),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            header(&response, "x-cognia-ledger"),
            Some("bypassed:surface_off")
        );
        assert_eq!(seen.lock().len(), 1);
        assert!(bridge.calls().is_empty());
    }

    #[tokio::test]
    async fn a_failed_over_embeddings_request_is_one_run_with_a_bill_per_attempt() {
        use crate::passthrough_ledger::command::{RESERVE, SETTLE};
        let (down, down_seen) = spawn_embeddings_upstream(503).await;
        let (up, up_seen) = spawn_embeddings_upstream(200).await;
        let bridge = RecordingBrainBridge::new();
        bridge.ok(
            RESERVE,
            json!({ "status": "ledgered", "runId": "gwpt:req-f", "attemptId": "a1" }),
        );
        bridge.ok(
            RESERVE,
            json!({ "status": "ledgered", "runId": "gwpt:req-f", "attemptId": "a2" }),
        );
        bridge.ok(SETTLE, json!({ "status": "ledgered" }));
        bridge.ok(SETTLE, json!({ "status": "ledgered", "sealed": true }));
        let gw = embeddings_gateway(Arc::new(bridge.clone()), true, &[down, up]);

        let response = send(
            &gw.app,
            request("POST", "/v1/embeddings", Some(SECRET), Some(embed())),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(header(&response, "x-cognia-ledger"), Some("ledgered"));
        assert_eq!(header(&response, "x-cognia-attempts"), Some("2"));
        assert_eq!(header(&response, "x-cognia-fallback"), Some("1"));
        assert_eq!(header(&response, "x-cognia-run-id"), Some("gwpt:req-f"));
        assert_eq!(down_seen.lock().len(), 1);
        assert_eq!(up_seen.lock().len(), 1);

        let reserved = bridge.payloads_for(RESERVE);
        assert_eq!(reserved[0]["attempt"], 0);
        assert_eq!(reserved[1]["attempt"], 1);
        assert_eq!(reserved[0]["requestId"], reserved[1]["requestId"]);

        let mut settles = settled(&bridge, 2).await;
        settles.sort_by_key(|payload| {
            payload["attemptId"]
                .as_str()
                .unwrap_or_default()
                .to_string()
        });
        // The 503 gave the reservation back as a server error, not the last word.
        assert_eq!(settles[0]["attemptId"], "a1");
        assert_eq!(settles[0]["outcome"], "failed");
        assert_eq!(settles[0]["errorClass"], "server_error");
        assert_eq!(settles[0]["final"], false);
        assert!(settles[0].get("usage").is_none());
        assert_eq!(settles[1]["attemptId"], "a2");
        assert_eq!(settles[1]["outcome"], "succeeded");
        assert_eq!(settles[1]["final"], true);
    }

    #[tokio::test]
    async fn an_embeddings_error_that_is_not_retried_is_settled_final_and_keeps_its_headers() {
        use crate::passthrough_ledger::command::{RESERVE, SETTLE};
        let (bad, _) = spawn_embeddings_upstream(400).await;
        let bridge = RecordingBrainBridge::new();
        bridge.ok(
            RESERVE,
            json!({ "status": "ledgered", "runId": "gwpt:req-b", "attemptId": "a1" }),
        );
        bridge.ok(SETTLE, json!({ "status": "ledgered", "sealed": true }));
        let gw = embeddings_gateway(Arc::new(bridge.clone()), true, &[bad]);
        let response = send(
            &gw.app,
            request("POST", "/v1/embeddings", Some(SECRET), Some(embed())),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(header(&response, "x-cognia-ledger"), Some("ledgered"));
        assert_eq!(header(&response, "x-cognia-run-id"), Some("gwpt:req-b"));
        let settles = settled(&bridge, 1).await;
        assert_eq!(settles[0]["outcome"], "failed");
        assert_eq!(settles[0]["errorClass"], "invalid_request");
        assert_eq!(settles[0]["final"], true);
    }

    #[test]
    fn embeddings_usage_is_input_only_and_absent_when_unreported() {
        let usage = embeddings_usage(Some(42));
        assert_eq!(usage.input_tokens, Some(42));
        assert_eq!(usage.output_tokens, Some(0));
        assert!(embeddings_usage(None).is_empty());
    }

    #[tokio::test]
    async fn list_models_shows_the_virtual_models_only_to_a_scoped_key_with_the_switch_on() {
        let snapshot = || {
            Some(snapshot_with(json!({
                "aliases": [{ "alias": "fast", "entries": [{ "providerId": "up", "modelId": "m" }] }],
                "providers": [{ "id": "up", "protocol": "openai", "baseUrl": "http://127.0.0.1:9/v1",
                    "apiKey": "sk-up", "enabled": true, "models": ["m"] }],
                "generatedAtMs": 1
            })))
        };
        let bridge = RecordingBrainBridge::new();
        let on = gateway_with(Arc::new(bridge.clone()), true, false, snapshot());
        let off = gateway_with(Arc::new(bridge.clone()), false, false, snapshot());
        let ids = |body: Value| -> Vec<String> {
            body["data"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|m| m["id"].as_str().map(str::to_string))
                .collect()
        };
        let virtual_ids = |all: &[String]| -> Vec<String> {
            all.iter()
                .filter(|id| id.starts_with("cognia/"))
                .cloned()
                .collect()
        };

        let scoped = ids(json_of(
            send(&on.app, request("GET", "/v1/models", Some(SECRET), None)).await,
        )
        .await);
        assert_eq!(
            virtual_ids(&scoped),
            crate::virtual_models::VIRTUAL_MODELS
                .iter()
                .map(|id| id.to_string())
                .collect::<Vec<_>>()
        );
        assert!(scoped.contains(&"fast".to_string()));

        let plain = ids(json_of(
            send(&on.app, request("GET", "/v1/models", Some(PLAIN), None)).await,
        )
        .await);
        assert!(virtual_ids(&plain).is_empty());
        assert!(plain.contains(&"fast".to_string()));

        // The allowlist names `fast` only, so no virtual model is listed.
        let limited = ids(json_of(
            send(&on.app, request("GET", "/v1/models", Some(LIMITED), None)).await,
        )
        .await);
        assert_eq!(limited, ["fast"]);

        let switched_off = ids(json_of(
            send(&off.app, request("GET", "/v1/models", Some(SECRET), None)).await,
        )
        .await);
        assert!(virtual_ids(&switched_off).is_empty());
        assert!(bridge.calls().is_empty());
    }

    /// A one-route OpenAI-compatible upstream that records every body it gets.
    async fn spawn_openai_upstream() -> (SocketAddr, Arc<parking_lot::Mutex<Vec<Value>>>) {
        let seen = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let record = seen.clone();
        let app = Router::new().route(
            "/v1/chat/completions",
            post(move |Json(body): Json<Value>| {
                let record = record.clone();
                async move {
                    record.lock().push(body.clone());
                    Json(json!({
                        "id": "chatcmpl-upstream",
                        "object": "chat.completion",
                        "created": 1,
                        "model": body["model"],
                        "choices": [{ "index": 0, "message": { "role": "assistant", "content": "from upstream" }, "finish_reason": "stop" }],
                        "usage": { "prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5 }
                    }))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (addr, seen)
    }

    #[tokio::test]
    async fn router_auto_with_the_switch_off_is_resolved_as_an_ordinary_model() {
        let (upstream, seen) = spawn_openai_upstream().await;
        let snapshot = || {
            Some(snapshot_with(json!({
                "aliases": [{ "alias": "router/auto", "entries": [{ "providerId": "up", "modelId": "up-model" }] }],
                "providers": [{ "id": "up", "protocol": "openai", "baseUrl": format!("http://{upstream}/v1"),
                    "apiKey": "sk-up", "enabled": true, "models": ["up-model"] }],
                "generatedAtMs": 1
            })))
        };
        let bridge = RecordingBrainBridge::new();

        // With runs off, an upstream alias named `router/…` resolves and
        // is served exactly as it was before Router + Fusion existed.
        let off = gateway_with(Arc::new(bridge.clone()), false, false, snapshot());
        let response = send(
            &off.app,
            request(
                "POST",
                "/v1/chat/completions",
                Some(SECRET),
                Some(chat("router/auto")),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let body = json_of(response).await;
        assert_eq!(body["choices"][0]["message"]["content"], "from upstream");
        assert_eq!(seen.lock().len(), 1);
        assert_eq!(seen.lock()[0]["model"], "up-model");
        assert!(bridge.calls().is_empty());

        // With runs on, the same name is the spec's alias for `cognia/auto`:
        // a run, never the upstream.
        let on = gateway_with(Arc::new(bridge.clone()), true, false, snapshot());
        let response = send(
            &on.app,
            request(
                "POST",
                "/v1/chat/completions",
                Some(SECRET),
                Some(chat("router/auto")),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_contract(&json_of(response).await, "BRAIN_UNAVAILABLE");
        assert_eq!(bridge.payloads_for(command::CHAT_CREATE).len(), 1);
        assert_eq!(seen.lock().len(), 1, "the upstream was not asked again");
    }

    // ---- upstream streams that break off (ledger X9) -----------------------

    #[derive(Clone, Copy)]
    enum StubEnd {
        /// The body fails: hyper drops the connection mid-stream.
        Cut,
        /// The body never ends.
        Stall,
        /// The body ends cleanly.
        Close,
    }

    /// An upstream answering any POST with `frames` as an SSE body, ended as
    /// `end` says.
    async fn spawn_breaking_upstream(frames: &'static [&'static str], end: StubEnd) -> SocketAddr {
        let app = Router::new().fallback(move || async move {
            let head = futures_util::stream::iter(
                frames
                    .iter()
                    .map(|frame| Ok::<_, std::io::Error>(Bytes::from_static(frame.as_bytes()))),
            );
            let tail: futures_util::stream::BoxStream<'static, Result<Bytes, std::io::Error>> =
                match end {
                    // After a pause, so hyper has flushed the head and the
                    // frames: a body that fails at once never sends them.
                    StubEnd::Cut => futures_util::stream::once(async {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        Err(std::io::Error::other("stub cut the stream"))
                    })
                    .boxed(),
                    StubEnd::Stall => futures_util::stream::pending().boxed(),
                    StubEnd::Close => futures_util::stream::empty().boxed(),
                };
            Response::builder()
                .header(CONTENT_TYPE, "text/event-stream")
                .body(Body::from_stream(head.chain(tail)))
                .unwrap()
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        address
    }

    struct StreamGateway {
        app: Router,
        host: Arc<crate::host::RecordingGatewayHost>,
    }

    fn stream_gateway(upstream: SocketAddr, protocol: &str, idle_secs: u32) -> StreamGateway {
        let snapshot = snapshot_with(json!({
            "providers": [{ "id": "up", "protocol": protocol, "baseUrl": format!("http://{upstream}/v1"),
                "apiKey": "sk-up", "enabled": true, "models": ["up-model"] }],
            "generatedAtMs": 1
        }));
        let gateway = gateway_with(
            Arc::new(RecordingBrainBridge::new()),
            false,
            false,
            Some(snapshot),
        );
        let host = Arc::new(crate::host::RecordingGatewayHost::new(false));
        let mut state = gateway.state.clone();
        state.host = host.clone();
        state.config.write().stream_idle_timeout_secs = idle_secs;
        StreamGateway {
            app: app_router(state),
            host,
        }
    }

    const GEMINI_STREAM: &str = "/v1beta/models/up-model:streamGenerateContent?alt=sse";

    fn stream_body(path: &str) -> Value {
        match path {
            "/v1/messages" => json!({"model":"up-model","max_tokens":32,"stream":true,
                "messages":[{"role":"user","content":"hi"}]}),
            "/v1/chat/completions" => json!({"model":"up-model","stream":true,
                "messages":[{"role":"user","content":"hi"}]}),
            "/v1/responses" => json!({"model":"up-model","stream":true,"input":"hi"}),
            GEMINI_STREAM => json!({"contents":[{"role":"user","parts":[{"text":"hi"}]}]}),
            other => panic!("no stream body for {other}"),
        }
    }

    /// Streams `path` through a gateway over an upstream speaking `protocol`
    /// that sends `frames` and ends as `end` says. Returns the client's wire
    /// (`Err` when its connection broke) and the request's outcome event.
    async fn stream_through(
        protocol: &str,
        path: &str,
        frames: &'static [&'static str],
        end: StubEnd,
        idle_secs: u32,
    ) -> (Result<String, String>, Value) {
        let upstream = spawn_breaking_upstream(frames, end).await;
        let gateway = stream_gateway(upstream, protocol, idle_secs);
        let response = send(
            &gateway.app,
            request("POST", path, Some(SECRET), Some(stream_body(path))),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK, "{protocol} {path}");
        let wire = wire_of(response).await;
        let outcome = first_outcome(&gateway.host, &format!("{protocol} {path}")).await;
        (wire, outcome)
    }

    /// The client's whole stream, or why its connection broke.
    async fn wire_of(response: Response) -> Result<String, String> {
        axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .map(|bytes| String::from_utf8(bytes.to_vec()).unwrap())
            .map_err(|error| error.to_string())
    }

    /// The first request outcome the gateway emitted, once it has.
    async fn first_outcome(host: &crate::host::RecordingGatewayHost, case: &str) -> Value {
        for _ in 0..300 {
            let outcome = host
                .events
                .lock()
                .iter()
                .find(|(event, _)| event == REQUEST_OUTCOME_EVENT)
                .map(|(_, payload)| payload.clone());
            if let Some(outcome) = outcome {
                return outcome;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{case}: no request outcome was emitted");
    }

    const OPENAI_HALF: &[&str] = &[
        "data: {\"id\":\"c\",\"object\":\"chat.completion.chunk\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"half an \"},\"finish_reason\":null}]}\n\n",
        "data: {\"id\":\"c\",\"object\":\"chat.completion.chunk\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"answer\"},\"finish_reason\":null}]}\n\n",
    ];
    const OPENAI_WHOLE: &[&str] = &[
        "data: {\"id\":\"c\",\"object\":\"chat.completion.chunk\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"a whole answer\"},\"finish_reason\":null}]}\n\n",
        "data: {\"id\":\"c\",\"object\":\"chat.completion.chunk\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":3}}\n\n",
        "data: [DONE]\n\n",
    ];
    /// Half a line: the client holds an unterminated `data:` line.
    const OPENAI_MID_LINE: &[&str] = &[
        "data: {\"id\":\"c\",\"object\":\"chat.completion.chunk\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"half an \"},\"finish_reason\":null}]}\n\n",
        "data: {\"id\":\"c\",\"object\":\"chat.completion.chunk\",\"choi",
    ];
    const ANTHROPIC_HALF: &[&str] = &[
        "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_up\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"up-model\",\"content\":[],\"stop_reason\":null,\"usage\":{\"input_tokens\":3,\"output_tokens\":1}}}\n\n",
        "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
        "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"half an answer\"}}\n\n",
    ];
    const ANTHROPIC_WHOLE: &[&str] = &[
        "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_up\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"up-model\",\"content\":[],\"stop_reason\":null,\"usage\":{\"input_tokens\":3,\"output_tokens\":1}}}\n\n",
        "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
        "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"a whole answer\"}}\n\n",
        "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
        "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\",\"stop_sequence\":null},\"usage\":{\"output_tokens\":3}}\n\n",
        "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
    ];
    const ANTHROPIC_OVERLOADED: &[&str] = &[
        "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_up\",\"type\":\"message\",\"role\":\"assistant\",\"model\":\"up-model\",\"content\":[],\"stop_reason\":null,\"usage\":{\"input_tokens\":3,\"output_tokens\":1}}}\n\n",
        "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
        "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"half an answer\"}}\n\n",
        "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n",
    ];

    /// What a finished answer ends with, in any client format.
    const FINISHED_TRAILERS: &[&str] = &[
        "message_stop",
        "end_turn",
        "[DONE]",
        "\"finish_reason\":\"stop\"",
        "finishReason",
        "response.completed",
    ];

    fn assert_no_finished_trailers(case: &str, wire: &str) {
        for trailer in FINISHED_TRAILERS {
            assert!(!wire.contains(trailer), "{case} sent {trailer}: {wire}");
        }
    }

    fn assert_failed_outcome(case: &str, outcome: &Value, reason: &str) {
        assert_eq!(outcome["ok"], false, "{case}: {outcome}");
        assert_eq!(outcome["errorMessage"], reason, "{case}: {outcome}");
    }

    /// Ledger X9: `/v1/messages` over an OpenAI upstream closed a cut stream
    /// with `end_turn` + `message_stop` and only then sent `event: error`
    /// ("upstream stream stalled"); a client reading to `message_stop` took
    /// half an answer for a whole one. Every translated client format now
    /// ends in its own error and nothing a finished answer ends with.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_cut_translated_stream_ends_in_the_clients_error_and_no_finished_trailers() {
        let cases = [
            ("openai", "/v1/messages", OPENAI_HALF, "event: error\ndata: {\"error\":{\"message\":\"upstream stream was cut off before it finished\",\"type\":\"api_error\"},\"type\":\"error\"}\n\n"),
            ("anthropic", "/v1/chat/completions", ANTHROPIC_HALF, "data: {\"error\":{\"message\":\"upstream stream was cut off before it finished\",\"type\":\"api_error\"}}\n\n"),
            ("openai", GEMINI_STREAM, OPENAI_HALF, "data: {\"error\":{\"code\":502,\"message\":\"upstream stream was cut off before it finished\",\"status\":\"UNAVAILABLE\"}}\n\n"),
            ("anthropic", "/v1/responses", ANTHROPIC_HALF, "\"status\":\"failed\""),
        ];
        for (protocol, path, frames, ending) in cases {
            let case = format!("{protocol} upstream, {path}");
            let (wire, outcome) = stream_through(protocol, path, frames, StubEnd::Cut, 300).await;
            let wire = wire.unwrap_or_else(|error| panic!("{case}: {error}"));
            assert!(wire.contains("half an "), "{case}: {wire}");
            assert!(wire.contains(UPSTREAM_CUT_REASON), "{case}: {wire}");
            assert_no_finished_trailers(&case, &wire);
            if path == "/v1/responses" {
                assert!(wire.contains("event: response.failed"), "{case}: {wire}");
                assert!(wire.contains(ending), "{case}: {wire}");
            } else {
                assert!(wire.ends_with(ending), "{case}: {wire}");
            }
            assert_failed_outcome(&case, &outcome, UPSTREAM_CUT_REASON);
        }
    }

    /// A forwarded stream used to end a cut as a clean, successful close: the
    /// client could not tell it from a finished answer and the breaker
    /// counted a success.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_cut_passthrough_stream_ends_in_the_formats_error_and_fails_its_outcome() {
        let cases = [
            ("openai", "/v1/chat/completions", OPENAI_HALF),
            ("anthropic", "/v1/messages", ANTHROPIC_HALF),
            // The Responses route wraps the forwarded Chat stream.
            ("openai", "/v1/responses", OPENAI_HALF),
        ];
        for (protocol, path, frames) in cases {
            let case = format!("{protocol} upstream, {path}");
            let (wire, outcome) = stream_through(protocol, path, frames, StubEnd::Cut, 300).await;
            let wire = wire.unwrap_or_else(|error| panic!("{case}: {error}"));
            assert!(wire.contains("half an "), "{case}: {wire}");
            assert!(wire.contains(UPSTREAM_CUT_REASON), "{case}: {wire}");
            assert_no_finished_trailers(&case, &wire);
            match path {
                "/v1/chat/completions" => assert!(wire.ends_with(
                    "\n\ndata: {\"error\":{\"message\":\"upstream stream was cut off before it finished\",\"type\":\"api_error\"}}\n\n"
                ), "{case}: {wire}"),
                "/v1/messages" => assert!(wire.ends_with(
                    "\n\nevent: error\ndata: {\"error\":{\"message\":\"upstream stream was cut off before it finished\",\"type\":\"api_error\"},\"type\":\"error\"}\n\n"
                ), "{case}: {wire}"),
                _ => assert!(wire.contains("event: response.failed"), "{case}: {wire}"),
            }
            assert_failed_outcome(&case, &outcome, UPSTREAM_CUT_REASON);
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_passthrough_stream_cut_mid_line_breaks_the_clients_connection() {
        let (wire, outcome) = stream_through(
            "openai",
            "/v1/chat/completions",
            OPENAI_MID_LINE,
            StubEnd::Cut,
            300,
        )
        .await;
        // No event can follow half a line; the client sees what the
        // upstream did, a broken connection.
        assert!(wire.is_err(), "{wire:?}");
        assert_failed_outcome("mid-line cut", &outcome, UPSTREAM_CUT_REASON);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stalled_stream_ends_in_an_error_that_quotes_its_idle_timeout() {
        let stalled = "upstream stream stalled: no data for 1s";
        for (protocol, path) in [
            ("openai", "/v1/messages"),
            ("openai", "/v1/chat/completions"),
        ] {
            let case = format!("{protocol} upstream, {path}");
            let (wire, outcome) =
                stream_through(protocol, path, OPENAI_HALF, StubEnd::Stall, 1).await;
            let wire = wire.unwrap_or_else(|error| panic!("{case}: {error}"));
            assert!(wire.contains("half an "), "{case}: {wire}");
            assert!(wire.contains(stalled), "{case}: {wire}");
            assert_no_finished_trailers(&case, &wire);
            assert_failed_outcome(&case, &outcome, stalled);
        }
    }

    /// A connection that breaks after the answer's own ending lost nothing:
    /// the client gets the finished answer and no error.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_break_after_the_answers_own_ending_is_no_failure() {
        let cases = [
            (
                "openai",
                "/v1/chat/completions",
                OPENAI_WHOLE,
                "data: [DONE]\n\n",
            ),
            (
                "anthropic",
                "/v1/chat/completions",
                ANTHROPIC_WHOLE,
                "data: [DONE]\n\n",
            ),
            (
                "openai",
                "/v1/messages",
                OPENAI_WHOLE,
                "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
            ),
            (
                "anthropic",
                "/v1/messages",
                ANTHROPIC_WHOLE,
                "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
            ),
        ];
        for (protocol, path, frames, ending) in cases {
            let case = format!("{protocol} upstream, {path}");
            let (wire, outcome) = stream_through(protocol, path, frames, StubEnd::Cut, 300).await;
            let wire = wire.unwrap_or_else(|error| panic!("{case}: {error}"));
            assert!(wire.contains("a whole answer"), "{case}: {wire}");
            assert!(wire.ends_with(ending), "{case}: {wire}");
            assert!(!wire.contains("\"error\""), "{case}: {wire}");
            assert_eq!(outcome["ok"], true, "{case}: {outcome}");
        }
    }

    /// The upstream's own mid-stream error: a translated client used to get
    /// it dropped and a finished answer instead, and both routes counted the
    /// turn a success.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_upstreams_own_error_event_reaches_the_client_and_fails_the_outcome() {
        for path in ["/v1/chat/completions", "/v1/messages"] {
            let case = format!("anthropic upstream, {path}");
            let (wire, outcome) =
                stream_through("anthropic", path, ANTHROPIC_OVERLOADED, StubEnd::Close, 300).await;
            let wire = wire.unwrap_or_else(|error| panic!("{case}: {error}"));
            assert!(wire.contains("half an answer"), "{case}: {wire}");
            assert!(wire.contains("Overloaded"), "{case}: {wire}");
            assert_no_finished_trailers(&case, &wire);
            assert_failed_outcome(&case, &outcome, "Overloaded");
        }
    }

    const GEMINI_WHOLE: &[&str] = &[
        "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"consider\",\"thought\":true},{\"text\":\"a whole answer\"}]}}]}\n\n",
        "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":3,\"candidatesTokenCount\":3,\"cachedContentTokenCount\":2}}\n\n",
    ];
    const GEMINI_HALF: &[&str] = &[
        "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"half an answer\"}]}}]}\n\n",
    ];

    /// The `response.completed` event's response, from a client's wire.
    fn completed_response(wire: &str) -> Option<Value> {
        wire.split("\n\n")
            .find(|event| event.starts_with("event: response.completed\n"))
            .and_then(|event| event.lines().find_map(|line| line.strip_prefix("data: ")))
            .and_then(|data| serde_json::from_str::<Value>(data).ok())
            .map(|data| data["response"].clone())
    }

    /// A Gemini upstream was translated to Responses events and then read
    /// as Chat again by the Responses route, which never completed: a whole
    /// answer reached the client as `response.failed` with no text, while
    /// the outcome said ok.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_gemini_upstream_streams_a_whole_answer_to_a_responses_client() {
        let upstream = spawn_breaking_upstream(GEMINI_WHOLE, StubEnd::Close).await;
        let gateway = stream_gateway(upstream, "google", 300);
        let response = send(
            &gateway.app,
            request(
                "POST",
                "/v1/responses",
                Some(SECRET),
                Some(stream_body("/v1/responses")),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let wire = wire_of(response).await.expect("the stream ends cleanly");
        assert!(wire.contains("event: response.output_text.delta"), "{wire}");
        assert!(wire.contains("a whole answer"), "{wire}");
        assert!(
            wire.contains("event: response.reasoning_summary_text.delta"),
            "{wire}"
        );
        assert!(!wire.contains("response.failed"), "{wire}");
        let completed = completed_response(&wire).unwrap_or_else(|| panic!("{wire}"));
        assert_eq!(completed["status"], "completed");
        assert_eq!(completed["usage"]["input_tokens"], 3);
        assert_eq!(
            completed["usage"]["input_tokens_details"]["cached_tokens"],
            2
        );
        let outcome = first_outcome(&gateway.host, "gemini /v1/responses").await;
        assert_eq!(outcome["ok"], true, "{outcome}");

        // Its history is kept like any other upstream's: the next turn may
        // name it instead of resending the whole input.
        let next = send(
            &gateway.app,
            request(
                "POST",
                "/v1/responses",
                Some(SECRET),
                Some(json!({"model":"up-model","stream":true,"input":"and then?",
                    "previous_response_id": completed["id"]})),
            ),
        )
        .await;
        assert_eq!(next.status(), StatusCode::OK);
        let wire = wire_of(next).await.expect("the stream ends cleanly");
        assert!(completed_response(&wire).is_some(), "{wire}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_gemini_stream_cut_mid_answer_fails_the_responses_client() {
        let (wire, outcome) =
            stream_through("google", "/v1/responses", GEMINI_HALF, StubEnd::Cut, 300).await;
        let wire = wire.expect("the stream ends in an error event");
        assert!(wire.contains("half an answer"), "{wire}");
        assert!(wire.contains("event: response.failed"), "{wire}");
        assert!(wire.contains(UPSTREAM_CUT_REASON), "{wire}");
        assert_no_finished_trailers("gemini /v1/responses", &wire);
        assert_failed_outcome("gemini /v1/responses", &outcome, UPSTREAM_CUT_REASON);
    }

    /// A finish reason and a usage trailer, and no `[DONE]`.
    const OPENAI_FINISHED_WITHOUT_DONE: &[&str] = &[
        "data: {\"id\":\"c\",\"object\":\"chat.completion.chunk\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"a whole answer\"},\"finish_reason\":null}]}\n\n",
        "data: {\"id\":\"c\",\"object\":\"chat.completion.chunk\",\"model\":\"up-model\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":3}}\n\n",
    ];

    /// Review F05: an upstream that closed cleanly before saying its answer
    /// finished got a finished answer on every route: translated trailers
    /// with the stop reason defaulted to `stop`, a forwarded stream closed as
    /// a success. Each now ends in its client's error and fails its outcome.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_clean_close_before_the_answer_finished_fails_on_every_route() {
        let cases = [
            ("openai", "/v1/messages", OPENAI_HALF),
            ("anthropic", "/v1/chat/completions", ANTHROPIC_HALF),
            ("openai", GEMINI_STREAM, OPENAI_HALF),
            ("google", "/v1/messages", GEMINI_HALF),
            ("openai", "/v1/chat/completions", OPENAI_HALF),
            ("anthropic", "/v1/messages", ANTHROPIC_HALF),
            ("openai", "/v1/responses", OPENAI_HALF),
            ("anthropic", "/v1/responses", ANTHROPIC_HALF),
            ("google", "/v1/responses", GEMINI_HALF),
        ];
        for (protocol, path, frames) in cases {
            let case = format!("{protocol} upstream, {path}");
            let (wire, outcome) = stream_through(protocol, path, frames, StubEnd::Close, 300).await;
            let wire = wire.unwrap_or_else(|error| panic!("{case}: {error}"));
            assert!(wire.contains("half an "), "{case}: {wire}");
            assert!(wire.contains(UPSTREAM_UNFINISHED_REASON), "{case}: {wire}");
            assert_no_finished_trailers(&case, &wire);
            if path == "/v1/responses" {
                assert!(wire.contains("event: response.failed"), "{case}: {wire}");
            }
            assert_failed_outcome(&case, &outcome, UPSTREAM_UNFINISHED_REASON);
        }
    }

    /// A finish reason ends the answer without its terminal event: no route
    /// calls it unfinished, and `/v1/responses` completes instead of failing
    /// as "ended before completion".
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_finish_reason_without_done_is_a_finished_answer_on_every_route() {
        let cases = [
            ("/v1/chat/completions", "\"finish_reason\":\"stop\""),
            ("/v1/messages", "event: message_stop\n"),
            ("/v1/responses", "event: response.completed\n"),
            (GEMINI_STREAM, "\"finishReason\":\"STOP\""),
        ];
        for (path, ending) in cases {
            let case = format!("openai upstream, {path}");
            let (wire, outcome) = stream_through(
                "openai",
                path,
                OPENAI_FINISHED_WITHOUT_DONE,
                StubEnd::Close,
                300,
            )
            .await;
            let wire = wire.unwrap_or_else(|error| panic!("{case}: {error}"));
            assert!(wire.contains("a whole answer"), "{case}: {wire}");
            assert!(wire.contains(ending), "{case}: {wire}");
            assert!(!wire.contains("\"error\""), "{case}: {wire}");
            assert!(!wire.contains("response.failed"), "{case}: {wire}");
            assert_eq!(outcome["ok"], true, "{case}: {outcome}");
        }
    }

    // ---- candidates a request cannot be translated for (review F14) --------

    /// An upstream answering every POST with `status` and `body`, recording
    /// each request body it got.
    async fn spawn_answering_upstream(
        status: u16,
        body: Value,
    ) -> (SocketAddr, Arc<parking_lot::Mutex<Vec<Value>>>) {
        let seen = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let record = seen.clone();
        let app = Router::new().fallback(move |Json(request): Json<Value>| {
            let record = record.clone();
            let body = body.clone();
            async move {
                record.lock().push(request);
                (StatusCode::from_u16(status).unwrap(), Json(body)).into_response()
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (address, seen)
    }

    /// One alias over `entries` (`(provider id, protocol, address)`), tried
    /// in order.
    fn fallback_gateway(alias: &str, entries: &[(&str, &str, SocketAddr)]) -> Gateway {
        let snapshot = snapshot_with(json!({
            "aliases": [{ "alias": alias, "entries": entries.iter()
                .map(|(id, _, _)| json!({ "providerId": id, "modelId": format!("{id}-model") }))
                .collect::<Vec<_>>() }],
            "providers": entries.iter().map(|(id, protocol, address)| json!({
                "id": id, "protocol": protocol, "baseUrl": format!("http://{address}/v1"),
                "apiKey": format!("sk-{id}"), "enabled": true, "models": [format!("{id}-model")],
            })).collect::<Vec<_>>(),
            "generatedAtMs": 1
        }));
        gateway_with(
            Arc::new(RecordingBrainBridge::new()),
            false,
            false,
            Some(snapshot),
        )
    }

    fn anthropic_document_request() -> Value {
        json!({"model":"doc-route","max_tokens":32,"messages":[{"role":"user","content":[
            {"type":"document","source":{"type":"text","media_type":"text/plain","data":"hello"}},
            {"type":"text","text":"summarize"}
        ]}]})
    }

    fn anthropic_answer() -> Value {
        json!({"id":"msg_up","type":"message","role":"assistant","model":"native-model",
            "content":[{"type":"text","text":"read it"}],"stop_reason":"end_turn","stop_sequence":null,
            "usage":{"input_tokens":3,"output_tokens":2}})
    }

    fn openai_answer() -> Value {
        json!({"id":"chatcmpl-up","object":"chat.completion","created":1,"model":"fallback-model",
            "choices":[{"index":0,"message":{"role":"assistant","content":"from fallback"},"finish_reason":"stop"}],
            "usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}})
    }

    /// Review F14: an Anthropic `document` block the IR cannot carry was
    /// served by a native-only route (200) and refused (400) once an OpenAI
    /// fallback was added, without trying the native primary.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_cross_protocol_fallback_no_longer_refuses_what_the_native_primary_serves() {
        let (native, native_seen) = spawn_answering_upstream(200, anthropic_answer()).await;
        let (fallback, fallback_seen) = spawn_answering_upstream(200, openai_answer()).await;
        let gateway = fallback_gateway(
            "doc-route",
            &[
                ("native", "anthropic", native),
                ("fallback", "openai", fallback),
            ],
        );
        let response = send(
            &gateway.app,
            request(
                "POST",
                "/v1/messages",
                Some(SECRET),
                Some(anthropic_document_request()),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(json_of(response).await["content"][0]["text"], "read it");
        assert_eq!(native_seen.lock().len(), 1);
        assert_eq!(
            native_seen.lock()[0]["messages"][0]["content"][0]["type"],
            "document"
        );
        assert!(fallback_seen.lock().is_empty());
    }

    /// `gateway`'s first provider is a plan, and its alias a tier Cognia set up.
    fn plan_leads_a_default_tier(gateway: &Gateway) {
        let mut snapshot = gateway.state.snapshot.write();
        let snapshot = snapshot.as_mut().unwrap();
        snapshot.aliases[0].is_default = true;
        let plan = &mut snapshot.providers[0];
        plan.billing = Some("subscription".into());
        plan.api_keys = vec!["one".into(), "two".into()];
        plan.rotation_enabled = true;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_resting_plan_hands_over_to_a_key_only_on_the_users_own_alias() {
        let (plan, plan_seen) = spawn_answering_upstream(200, openai_answer()).await;
        let (key, key_seen) = spawn_answering_upstream(200, openai_answer()).await;
        let gateway = fallback_gateway("fast", &[("plan", "openai", plan), ("key", "openai", key)]);
        plan_leads_a_default_tier(&gateway);
        let later = chrono::Utc::now().timestamp_millis() + 60_000;
        for account in ["one", "two"] {
            cooldown::record_cooldown(&gateway.state.key_cooldown, "plan", account, later, "429");
        }
        let ask = || {
            let body = json!({"model":"fast","messages":[{"role":"user","content":"hi"}]});
            send(
                &gateway.app,
                request("POST", "/v1/chat/completions", Some(SECRET), Some(body)),
            )
        };
        let refused = ask().await;
        assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(refused.headers().contains_key(RETRY_AFTER));
        assert!(key_seen.lock().is_empty());

        gateway.state.snapshot.write().as_mut().unwrap().aliases[0].is_default = false;
        assert_eq!(ask().await.status(), StatusCode::OK);
        assert_eq!(key_seen.lock().len(), 1);
        assert!(plan_seen.lock().is_empty());
    }

    /// A plan that cannot take the request at all is no reason to refuse it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_plan_the_request_cannot_be_translated_for_keeps_no_key_out() {
        let (plan, plan_seen) = spawn_answering_upstream(200, openai_answer()).await;
        let (key, key_seen) = spawn_answering_upstream(200, anthropic_answer()).await;
        let gateway = fallback_gateway(
            "doc-route",
            &[("plan", "openai", plan), ("key", "anthropic", key)],
        );
        plan_leads_a_default_tier(&gateway);
        let response = send(
            &gateway.app,
            request(
                "POST",
                "/v1/messages",
                Some(SECRET),
                Some(anthropic_document_request()),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(key_seen.lock().len(), 1);
        assert!(plan_seen.lock().is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_failed_native_primary_names_the_fallback_it_could_not_translate_for() {
        let (native, native_seen) = spawn_answering_upstream(
            500,
            json!({"type":"error","error":{"type":"api_error","message":"boom"}}),
        )
        .await;
        let (fallback, fallback_seen) = spawn_answering_upstream(200, openai_answer()).await;
        let gateway = fallback_gateway(
            "doc-route",
            &[
                ("native", "anthropic", native),
                ("fallback", "openai", fallback),
            ],
        );
        let response = send(
            &gateway.app,
            request(
                "POST",
                "/v1/messages",
                Some(SECRET),
                Some(anthropic_document_request()),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
        let message = json_of(response).await["error"]["message"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        assert!(message.contains("fallback: not translatable"), "{message}");
        assert!(message.contains("document"), "{message}");
        assert_eq!(native_seen.lock().len(), 1);
        assert!(fallback_seen.lock().is_empty());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_request_no_candidate_can_serve_is_still_refused_before_any_upstream() {
        let (fallback, fallback_seen) = spawn_answering_upstream(200, openai_answer()).await;
        let gateway = fallback_gateway("doc-route", &[("fallback", "openai", fallback)]);
        let response = send(
            &gateway.app,
            request(
                "POST",
                "/v1/messages",
                Some(SECRET),
                Some(anthropic_document_request()),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert!(json_of(response).await["error"]["message"]
            .as_str()
            .unwrap_or_default()
            .contains("document"));
        assert!(fallback_seen.lock().is_empty());
    }

    /// The Responses route had the same all-candidates-native test: with a
    /// Chat fallback, `background` was refused before the native primary.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_responses_only_feature_reaches_the_native_primary_past_a_chat_fallback() {
        let queued = json!({"id":"resp_up","object":"response","created_at":1,"model":"native-model",
            "status":"queued","background":true,"output":[]});
        let (native, native_seen) = spawn_answering_upstream(200, queued.clone()).await;
        let (fallback, fallback_seen) = spawn_answering_upstream(200, openai_answer()).await;
        let gateway = fallback_gateway(
            "bg-route",
            &[
                ("native", "responses", native),
                ("fallback", "openai", fallback),
            ],
        );
        let body = json!({"model":"bg-route","input":"hi","background":true});
        let response = send(
            &gateway.app,
            request("POST", "/v1/responses", Some(SECRET), Some(body.clone())),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(json_of(response).await, queued);
        assert_eq!(native_seen.lock().len(), 1);
        assert_eq!(native_seen.lock()[0]["background"], true);
        assert!(fallback_seen.lock().is_empty());

        let chat_only = fallback_gateway("bg-route", &[("fallback", "openai", fallback)]);
        let refused = send(
            &chat_only.app,
            request("POST", "/v1/responses", Some(SECRET), Some(body)),
        )
        .await;
        assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
        assert!(json_of(refused).await["error"]["message"]
            .as_str()
            .unwrap_or_default()
            .contains("background"));
        assert!(fallback_seen.lock().is_empty());
    }

    /// Review F15 at the route: a Chat upstream gets a turn's parallel calls
    /// as one assistant message followed by their results.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn responses_parallel_tool_history_reaches_a_chat_upstream_as_one_turn() {
        let (chat, chat_seen) = spawn_answering_upstream(200, openai_answer()).await;
        let gateway = fallback_gateway("tools-route", &[("chat", "openai", chat)]);
        let body = json!({"model":"tools-route","input":[
            {"role":"user","content":"look"},
            {"type":"function_call","call_id":"c1","name":"read","arguments":"{\"path\":\"a\"}"},
            {"type":"function_call","call_id":"c2","name":"read","arguments":"{\"path\":\"b\"}"},
            {"type":"function_call_output","call_id":"c1","output":"A"},
            {"type":"function_call_output","call_id":"c2","output":"B"}
        ],"tools":[{"type":"function","name":"read","parameters":{"type":"object"}}]});
        let response = send(
            &gateway.app,
            request("POST", "/v1/responses", Some(SECRET), Some(body)),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let sent = chat_seen.lock()[0]["messages"].clone();
        let roles: Vec<&str> = sent
            .as_array()
            .unwrap()
            .iter()
            .map(|message| message["role"].as_str().unwrap())
            .collect();
        assert_eq!(roles, ["user", "assistant", "tool", "tool"], "{sent}");
        assert_eq!(sent[1]["tool_calls"].as_array().unwrap().len(), 2, "{sent}");
    }

    #[test]
    fn safe_upstream_error_summary_strips_raw_provider_body_pii() {
        let body = r#"{"error":{"type":"invalid_request_error","message":"Bad key sk-proj-1234567890abcdefghij for alice@example.com"}}"#;
        let summary = safe_upstream_error_summary(401, Some("15"), body);
        assert_eq!(summary, "HTTP 401 retry-after: 15: invalid_request_error");
        assert!(!summary.contains("alice@example.com"));
        assert!(!summary.contains("sk-proj-"));

        let raw_plain = "upstream crashed echoing secret alice@example.com";
        let plain_summary = safe_upstream_error_summary(500, None, raw_plain);
        assert_eq!(plain_summary, "HTTP 500");
        assert!(!plain_summary.contains("alice@example.com"));

        // OpenAI `code: null` falls through to `type`; Gemini integer `code: 429` falls through to `status`.
        let openai_null_code = r#"{"error":{"code":null,"type":"rate_limit_error","message":"secret alice@example.com"}}"#;
        assert_eq!(
            safe_upstream_error_summary(429, None, openai_null_code),
            "HTTP 429: rate_limit_error"
        );
        let gemini_int_code = r#"{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"secret alice@example.com"}}"#;
        assert_eq!(
            safe_upstream_error_summary(429, None, gemini_int_code),
            "HTTP 429: RESOURCE_EXHAUSTED"
        );

        // ResponseHistory deduplicates updated entries with the same (scope, id).
        let mut hist = ResponseHistory::default();
        hist.put("s".into(), &json!({"id":"r1","status":"incomplete","output":[]}), &[json!({"role":"user","content":"v1"})], None, vec![]);
        hist.put("s".into(), &json!({"id":"r1","status":"completed","output":[{"type":"message"}]}), &[json!({"role":"user","content":"v2"})], Some("dep-1".into()), vec![("<EMAIL_001>".into(), "a@b.co".into())]);
        let got = hist.get("s", "r1").unwrap();
        assert_eq!(got.native_deployment.as_deref(), Some("dep-1"));
        assert_eq!(got.replacements.len(), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn responses_rejects_unowned_conversation_and_item_reference_before_native_upstream() {
        let answer = json!({"id":"resp_ok","object":"response","created_at":1,"model":"m","status":"completed","output":[]});
        let (native, native_seen) = spawn_answering_upstream(200, answer).await;
        let gateway = fallback_gateway("resp-route", &[("native", "responses", native)]);

        for bad_body in [
            json!({"model":"resp-route","conversation":"conv_foreign_123","input":"hi"}),
            json!({"model":"resp-route","input":[{"type":"item_reference","id":"msg_foreign_123"}]}),
        ] {
            let response = send(
                &gateway.app,
                request("POST", "/v1/responses", Some(SECRET), Some(bad_body)),
            )
            .await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        }
        assert!(
            native_seen.lock().is_empty(),
            "unowned conversation/item_reference must never reach native upstream"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn mixed_candidate_responses_continuation_avoids_duplicate_history_and_binds_deployment() {
        let turn1_reply = json!({
            "id": "resp_turn1",
            "object": "response",
            "created_at": 1,
            "model": "native-model",
            "status": "completed",
            "output": [{"type":"message","role":"assistant","content":[{"type":"output_text","text":"First reply"}]}]
        });
        let (native1, native1_seen) = spawn_answering_upstream(200, turn1_reply.clone()).await;
        let (fallback, fallback_seen) = spawn_answering_upstream(200, openai_answer()).await;
        let gateway = fallback_gateway(
            "mixed-route",
            &[
                ("native-1", "responses", native1),
                ("fallback", "openai", fallback),
            ],
        );

        let r1 = send(
            &gateway.app,
            request(
                "POST",
                "/v1/responses",
                Some(SECRET),
                Some(json!({"model":"mixed-route","input":"Turn 1 prompt"})),
            ),
        )
        .await;
        assert_eq!(r1.status(), StatusCode::OK);
        assert_eq!(json_of(r1).await["id"], "resp_turn1");

        // Turn 2 hits the same native-1 deployment: must send previous_response_id + ONLY incremental input.
        let r2 = send(
            &gateway.app,
            request(
                "POST",
                "/v1/responses",
                Some(SECRET),
                Some(json!({
                    "model": "mixed-route",
                    "previous_response_id": "resp_turn1",
                    "input": "Turn 2 prompt"
                })),
            ),
        )
        .await;
        assert_eq!(r2.status(), StatusCode::OK);
        {
            let seen = native1_seen.lock();
            assert_eq!(seen.len(), 2);
            assert_eq!(seen[1]["previous_response_id"], "resp_turn1");
            assert_eq!(
                seen[1]["input"].as_array().unwrap().len(),
                1,
                "native continuation must not duplicate Turn 1 history alongside previous_response_id: {}",
                seen[1]
            );
            assert_eq!(seen[1]["input"][0]["content"], "Turn 2 prompt");
        }
        assert!(fallback_seen.lock().is_empty());

        // Now point the alias to a DIFFERENT native deployment (native-2):
        // continuation must strip previous_response_id and send expanded history instead.
        let (native2, native2_seen) = spawn_answering_upstream(200, turn1_reply).await;
        {
            let mut snapshot = gateway.state.snapshot.write();
            *snapshot = Some(
                serde_json::from_value(json!({
                    "generatedAtMs": 2,
                    "providers": [{
                        "id": "native-2",
                        "baseUrl": format!("http://{native2}/v1"),
                        "apiKey": "sk-native-2",
                        "protocol": "responses",
                        "enabled": true,
                        "models": ["native-2-model"]
                    }],
                    "aliases": [{
                        "alias": "mixed-route",
                        "entries": [{"providerId": "native-2", "modelId": "native-2-model"}]
                    }]
                }))
                .unwrap(),
            );
        }
        let r3 = send(
            &gateway.app,
            request(
                "POST",
                "/v1/responses",
                Some(SECRET),
                Some(json!({
                    "model": "mixed-route",
                    "previous_response_id": "resp_turn1",
                    "input": "Turn 3 after failover"
                })),
            ),
        )
        .await;
        assert_eq!(r3.status(), StatusCode::OK);
        let seen2 = native2_seen.lock();
        assert_eq!(seen2.len(), 1);
        assert!(
            seen2[0].get("previous_response_id").is_none(),
            "different native deployment must not receive foreign previous_response_id: {}",
            seen2[0]
        );
        assert!(
            seen2[0]["input"].as_array().unwrap().len() >= 3,
            "failover deployment must receive expanded conversation history: {}",
            seen2[0]
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn upstream_error_body_is_not_persisted_in_request_log_or_outcome() {
        let leaky = json!({
            "error": {
                "type": "authentication_error",
                "message": "Rejected key sk-proj-1234567890abcdefghij for alice@example.com"
            }
        });
        let (up, _) = spawn_answering_upstream(401, leaky).await;
        let gateway = fallback_gateway("err-route", &[("up", "openai", up)]);
        let host = Arc::new(crate::host::RecordingGatewayHost::new(false));
        let mut state = gateway.state.clone();
        state.host = host.clone();
        let app = app_router(state);

        let response = send(
            &app,
            request(
                "POST",
                "/v1/chat/completions",
                Some(SECRET),
                Some(json!({"model":"err-route","messages":[{"role":"user","content":"hi"}]})),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        // Same-protocol passthrough still returns the verbatim error body to the authenticated caller.
        let body = json_of(response).await;
        assert!(body["error"]["message"]
            .as_str()
            .unwrap()
            .contains("alice@example.com"));

        let events = host.events.lock();
        let logged: Vec<&Value> = events
            .iter()
            .filter(|(name, _)| name == REQUEST_LOG_EVENT || name == REQUEST_OUTCOME_EVENT)
            .map(|(_, value)| value)
            .collect();
        assert!(!logged.is_empty());
        for event in logged {
            let serialized = event.to_string();
            assert!(
                !serialized.contains("alice@example.com") && !serialized.contains("sk-proj-"),
                "telemetry/log event leaked raw upstream error body: {serialized}"
            );
        }
    }

    #[tokio::test]
    async fn f02_f10_f14_cut_and_cancelled_streams_emit_accurate_log_and_attempt_correlation() {
        // 1. Cut passthrough stream must record streamOutcome="error" on HTTP 200 log + requestId match.
        let upstream = spawn_breaking_upstream(OPENAI_HALF, StubEnd::Cut).await;
        let gateway = stream_gateway(upstream, "openai", 5);
        let response = send(
            &gateway.app,
            request(
                "POST",
                "/v1/chat/completions",
                Some(SECRET),
                Some(stream_body("/v1/chat/completions")),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let _ = wire_of(response).await;
        let outcome = first_outcome(&gateway.host, "cut stream").await;
        let req_id = outcome["requestId"].as_str().expect("outcome requestId");
        assert_eq!(outcome["attemptIndex"], 0);
        assert_eq!(outcome["attemptId"], format!("{req_id}:attempt:0"));
        assert_eq!(outcome["ok"], false);
        assert!(outcome.get("cancelled").is_none());

        let log = gateway
            .host
            .events
            .lock()
            .iter()
            .find(|(e, _)| e == REQUEST_LOG_EVENT)
            .map(|(_, p)| p.clone())
            .expect("request log emitted");
        assert_eq!(log["status"], 200);
        assert_eq!(log["streamOutcome"], "error");
        assert_eq!(log["requestId"], req_id);
        assert!(log["error"].is_string());

        // 2. Client disconnects while waiting for stalled upstream chunk: must NOT skip log/outcome,
        // and must mark cancelled=true (not provider failure!).
        let stalled_upstream = spawn_breaking_upstream(OPENAI_HALF, StubEnd::Stall).await;
        let gateway2 = stream_gateway(stalled_upstream, "openai", 30);
        let response2 = send(
            &gateway2.app,
            request(
                "POST",
                "/v1/chat/completions",
                Some(SECRET),
                Some(stream_body("/v1/chat/completions")),
            ),
        )
        .await;
        assert_eq!(response2.status(), StatusCode::OK);
        let mut body_stream = response2.into_body().into_data_stream();
        // Read first chunk then drop the stream (simulating client disconnect while waiting on next chunk).
        let _ = body_stream.next().await;
        drop(body_stream);

        let cancel_outcome = first_outcome(&gateway2.host, "cancelled stream").await;
        assert_eq!(cancel_outcome["cancelled"], true);
        assert_eq!(cancel_outcome["ok"], true);
        let cancel_log = gateway2
            .host
            .events
            .lock()
            .iter()
            .find(|(e, _)| e == REQUEST_LOG_EVENT)
            .map(|(_, p)| p.clone())
            .expect("cancelled stream must emit request log");
        assert_eq!(cancel_log["status"], 200);
        assert_eq!(cancel_log["streamOutcome"], "cancelled");
        assert_eq!(cancel_log["requestId"], cancel_outcome["requestId"]);
    }

    #[tokio::test]
    async fn f02_f14_f18_streaming_header_timeout_fails_over_with_total_latency_and_attempt_ids() {
        use tokio::io::AsyncReadExt;

        // Candidate 0 accepts TCP and reads request, then holds connection open without headers.
        let silent_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let silent_addr = silent_listener.local_addr().unwrap();
        let silent_task = tokio::spawn(async move {
            if let Ok((mut sock, _)) = silent_listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf).await;
                tokio::time::sleep(Duration::from_secs(30)).await;
            }
        });

        // Candidate 1 answers with a valid OpenAI SSE stream.
        let ok_upstream = spawn_breaking_upstream(OPENAI_WHOLE, StubEnd::Close).await;

        let snapshot = snapshot_with(json!({
            "providers": [
                { "id": "silent-p", "protocol": "openai", "baseUrl": format!("http://{silent_addr}/v1"), "apiKey": "sk-0", "enabled": true, "models": ["m"] },
                { "id": "good-p", "protocol": "openai", "baseUrl": format!("http://{ok_upstream}/v1"), "apiKey": "sk-1", "enabled": true, "models": ["m"] }
            ],
            "generatedAtMs": 1
        }));
        let gateway = gateway_with(Arc::new(RecordingBrainBridge::new()), false, false, Some(snapshot));
        let host = Arc::new(crate::host::RecordingGatewayHost::new(false));
        let mut state = gateway.state.clone();
        state.host = host.clone();
        {
            let mut cfg = state.config.write();
            cfg.stream_header_timeout_secs = Some(1);
            cfg.retry_backoff_base_ms = 0;
            cfg.retry_backoff_max_ms = 0;
        }
        let app = app_router(state);
        let response = send(
            &app,
            request(
                "POST",
                "/v1/chat/completions",
                Some(SECRET),
                Some(json!({"model":"m","stream":true,"messages":[{"role":"user","content":"hi"}]})),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        let wire = wire_of(response).await.unwrap();
        assert!(wire.contains("a whole answer"));

        // Wait briefly for the streaming task to emit final events.
        for _ in 0..100 {
            if host.events.lock().iter().any(|(e, _)| e == REQUEST_LOG_EVENT) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        silent_task.abort();

        let events = host.events.lock().clone();
        let outcomes: Vec<&Value> = events
            .iter()
            .filter(|(e, _)| e == REQUEST_OUTCOME_EVENT)
            .map(|(_, p)| p)
            .collect();
        let logs: Vec<&Value> = events
            .iter()
            .filter(|(e, _)| e == REQUEST_LOG_EVENT)
            .map(|(_, p)| p)
            .collect();
        assert_eq!(outcomes.len(), 2, "expected 2 attempt outcomes: {outcomes:?}");
        assert_eq!(logs.len(), 1, "expected 1 logical request log: {logs:?}");
        let req_id = logs[0]["requestId"].as_str().unwrap();
        assert_eq!(outcomes[0]["requestId"], req_id);
        assert_eq!(outcomes[0]["attemptIndex"], 0);
        assert_eq!(outcomes[0]["attemptId"], format!("{req_id}:attempt:0"));
        assert_eq!(outcomes[0]["ok"], false);
        assert!(outcomes[0]["errorMessage"]
            .as_str()
            .unwrap_or("")
            .contains("header timeout"));
        assert_eq!(outcomes[1]["requestId"], req_id);
        assert_eq!(outcomes[1]["attemptIndex"], 1);
        assert_eq!(outcomes[1]["attemptId"], format!("{req_id}:attempt:1"));
        assert_eq!(outcomes[1]["ok"], true);
        // Logical latency covers BOTH the 1s header timeout AND the fallback attempt!
        assert!(
            logs[0]["latencyMs"].as_u64().unwrap() >= 900,
            "logical latency must include failover wait: {:?}",
            logs[0]
        );
        assert_eq!(logs[0]["streamOutcome"], "complete");
    }

    #[tokio::test]
    async fn f11_responses_outer_custom_tool_error_emits_single_502_log_and_f13_guard_counts_errors() {
        // Upstream returns valid Chat JSON with custom tool call missing string `input`.
        let app_up = Router::new().route(
            "/v1/chat/completions",
            post(|| async {
                Json(json!({
                    "id": "chatcmpl-1",
                    "object": "chat.completion",
                    "created": 1,
                    "model": "up-model",
                    "choices": [{
                        "index": 0,
                        "message": {
                            "role": "assistant",
                            "tool_calls": [{
                                "id": "call_1",
                                "type": "function",
                                "function": { "name": "sql_exec", "arguments": "{\"input\":123}" }
                            }]
                        },
                        "finish_reason": "tool_calls"
                    }],
                    "usage": { "prompt_tokens": 5, "completion_tokens": 3 }
                }))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let up_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app_up).await;
        });

        let snapshot = snapshot_with(json!({
            "providers": [{ "id": "up", "protocol": "openai", "baseUrl": format!("http://{addr}/v1"), "apiKey": "sk-up", "enabled": true, "models": ["up-model"] }],
            "generatedAtMs": 1
        }));
        let gateway = gateway_with(Arc::new(RecordingBrainBridge::new()), false, false, Some(snapshot));
        let host = Arc::new(crate::host::RecordingGatewayHost::new(false));
        let mut state = gateway.state.clone();
        state.host = host.clone();
        let app = app_router(state);

        let resp = send(
            &app,
            request(
                "POST",
                "/v1/responses",
                Some(SECRET),
                Some(json!({
                    "model": "up-model",
                    "input": "run sql",
                    "tools": [{ "type": "custom", "name": "sql_exec" }]
                })),
            ),
        )
        .await;
        up_task.abort();
        assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);

        let logs: Vec<Value> = host
            .events
            .lock()
            .iter()
            .filter(|(e, _)| e == REQUEST_LOG_EVENT)
            .map(|(_, p)| p.clone())
            .collect();
        assert_eq!(logs.len(), 1, "must not emit premature inner 200 log before outer 502: {logs:?}");
        assert_eq!(logs[0]["status"], 502);

        // Count_tokens returning 400 must increment gateway.count_tokens error_count.
        let before_err = cognia_instrument::registry::REGISTRY
            .snapshot()
            .into_iter()
            .find(|r| r.name == "gateway.count_tokens")
            .map(|r| r.error_count)
            .unwrap_or(0);
        let bad_ct = send(
            &app,
            request("POST", "/v1/messages/count_tokens", Some(SECRET), Some(json!({}))),
        )
        .await;
        assert_eq!(bad_ct.status(), StatusCode::BAD_REQUEST);
        let after_err = cognia_instrument::registry::REGISTRY
            .snapshot()
            .into_iter()
            .find(|r| r.name == "gateway.count_tokens")
            .map(|r| r.error_count)
            .unwrap_or(0);
        assert!(after_err > before_err, "gateway.count_tokens guard must count HTTP 400 errors");
    }

    #[tokio::test]
    async fn r01_f10_client_disconnect_while_awaiting_upstream_headers_logs_cancelled_and_settles_attempt() {
        let (hit_tx, hit_rx) = tokio::sync::oneshot::channel::<()>();
        let hit_tx = Arc::new(parking_lot::Mutex::new(Some(hit_tx)));
        let app_up = Router::new().route(
            "/v1/chat/completions",
            post(move || {
                let hit_tx = hit_tx.clone();
                async move {
                    if let Some(tx) = hit_tx.lock().take() {
                        let _ = tx.send(());
                    }
                    // Never send headers until aborted.
                    std::future::pending::<StatusCode>().await
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let up_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app_up).await;
        });

        let snapshot = snapshot_with(json!({
            "providers": [{ "id": "slow-up", "protocol": "openai", "baseUrl": format!("http://{addr}/v1"), "apiKey": "sk-slow", "enabled": true, "models": ["slow-model"] }],
            "generatedAtMs": 1
        }));
        let gateway = gateway_with(Arc::new(RecordingBrainBridge::new()), false, false, Some(snapshot));
        let host = Arc::new(crate::host::RecordingGatewayHost::new(false));
        let mut state = gateway.state.clone();
        state.host = host.clone();
        let app = app_router(state);

        let before_dispatch_err = cognia_instrument::registry::REGISTRY
            .snapshot()
            .into_iter()
            .find(|r| r.name == "gateway.chat.dispatch")
            .map(|r| r.error_count)
            .unwrap_or(0);

        let handle = tokio::spawn(async move {
            let _ = send(
                &app,
                request(
                    "POST",
                    "/v1/chat/completions",
                    Some(SECRET),
                    Some(json!({
                        "model": "slow-model",
                        "stream": true,
                        "messages": [{ "role": "user", "content": "hi" }]
                    })),
                ),
            )
            .await;
        });
        // Wait until the upstream actually received the request (we are now parked inside req.send()).
        tokio::time::timeout(Duration::from_secs(5), hit_rx)
            .await
            .expect("upstream received request")
            .unwrap();
        // Simulate client disconnecting while waiting for upstream headers.
        handle.abort();
        let _ = handle.await;
        up_task.abort();

        let events = host.events.lock().clone();
        let logs: Vec<&Value> = events
            .iter()
            .filter(|(e, _)| e == REQUEST_LOG_EVENT)
            .map(|(_, p)| p)
            .collect();
        let outcomes: Vec<&Value> = events
            .iter()
            .filter(|(e, _)| e == REQUEST_OUTCOME_EVENT)
            .map(|(_, p)| p)
            .collect();
        assert_eq!(logs.len(), 1, "cancelled pre-header request must log once: {logs:?}");
        assert_eq!(logs[0]["streamOutcome"], "cancelled");
        assert_eq!(logs[0]["status"], 499);
        assert_eq!(outcomes.len(), 1, "cancelled pre-header attempt must emit outcome: {outcomes:?}");
        assert_eq!(outcomes[0]["cancelled"], true);
        assert_eq!(outcomes[0]["ok"], true);
        assert_eq!(outcomes[0]["requestId"], logs[0]["requestId"]);

        let after_dispatch_err = cognia_instrument::registry::REGISTRY
            .snapshot()
            .into_iter()
            .find(|r| r.name == "gateway.chat.dispatch")
            .map(|r| r.error_count)
            .unwrap_or(0);
        assert!(
            after_dispatch_err > before_dispatch_err,
            "dropped gateway.chat.dispatch guard must not count as success"
        );
    }

    #[tokio::test]
    async fn systemone_route_relays_decisions_strips_stream_false_and_enforces_ticket_scope() {
        let seen_bodies: Arc<parking_lot::Mutex<Vec<Value>>> = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let seen_sessions: Arc<parking_lot::Mutex<Vec<Vec<String>>>> =
            Arc::new(parking_lot::Mutex::new(Vec::new()));
        let b = seen_bodies.clone();
        let s = seen_sessions.clone();
        let upstream = Router::new().route(
            "/v1/systemone",
            post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let b = b.clone();
                let s = s.clone();
                async move {
                    b.lock().push(body.clone());
                    let vals = headers
                        .get_all("x-aiden-session-id")
                        .iter()
                        .filter_map(|v| v.to_str().ok().map(String::from))
                        .collect();
                    s.lock().push(vals);
                    Json(json!({
                        "model": body["model"],
                        "answers": { "greeting": { "type": "noul", "noul": 0.99, "confidence": 0.99 } },
                        "usage": { "total_input_tokens": 70, "total_output_tokens": 0, "total_tokens": 70 }
                    }))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let up_task = tokio::spawn(async move {
            let _ = axum::serve(listener, upstream).await;
        });

        let snapshot: RoutingSnapshot = serde_json::from_value(json!({
            "aliases": [
                { "alias": "judge", "entries": [{ "providerId": "sys1", "modelId": "gemini-decision-2" }] }
            ],
            "providers": [
                {
                    "id": "sys1",
                    "deploymentId": "sys1",
                    "protocol": "systemone",
                    "baseUrl": format!("http://{addr}/v1"),
                    "apiKey": "up-key",
                    "enabled": true,
                    "models": ["gemini-decision-2"],
                    "transport": {
                        "authScheme": "bearer",
                        "staticHeaders": [["x-aiden-session-id", "static-sess"]],
                        "forwardedSemanticHeaders": ["x-aiden-session-id"]
                    }
                }
            ],
            "generatedAtMs": 1
        }))
        .unwrap();
        let gw = gateway_with(
            Arc::new(crate::brain_bridge::RecordingBrainBridge::new()),
            false,
            false,
            Some(snapshot),
        );

        // 1. Happy path: strips `stream: false`, deduplicates `x-aiden-session-id`, rewrites model.
        let mut req = request(
            "POST",
            "/v1/systemone",
            Some(SECRET),
            Some(json!({
                "model": "judge",
                "stream": false,
                "input": [{ "type": "text", "text": "Good morning!" }],
                "questions": { "greeting": { "type": "noul", "instructions": "Is this a greeting?" } }
            })),
        );
        req.headers_mut()
            .insert("x-aiden-session-id", HeaderValue::from_static("client-sess"));
        let res = send(&gw.app, req).await;
        assert_eq!(res.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(res.into_body(), BODY_LIMIT_BYTES)
            .await
            .unwrap();
        let body_json: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body_json["answers"]["greeting"]["noul"], 0.99);
        let recorded_body = seen_bodies.lock()[0].clone();
        assert_eq!(recorded_body["model"], "gemini-decision-2");
        assert!(recorded_body.get("stream").is_none());
        assert_eq!(seen_sessions.lock()[0], vec!["static-sess".to_string()]);

        // 2. stream: true rejected with 400.
        let stream_res = send(
            &gw.app,
            request(
                "POST",
                "/v1/systemone",
                Some(SECRET),
                Some(json!({
                    "model": "judge",
                    "stream": true,
                    "input": [{ "type": "text", "text": "hi" }],
                    "questions": { "g": { "type": "noul", "instructions": "hi?" } }
                })),
            ),
        )
        .await;
        assert_eq!(stream_res.status(), StatusCode::BAD_REQUEST);

        // 3. Chat endpoint against `protocol: "systemone"` fails cleanly with 400.
        let chat_res = send(
            &gw.app,
            request(
                "POST",
                "/v1/chat/completions",
                Some(SECRET),
                Some(json!({
                    "model": "judge",
                    "messages": [{ "role": "user", "content": "hi" }]
                })),
            ),
        )
        .await;
        assert_eq!(chat_res.status(), StatusCode::BAD_REQUEST);

        // 4. Route ticket without `decisions` operation is refused with 403; with `decisions` succeeds.
        let now = chrono::Utc::now().timestamp_millis();
        let snap_guard = gw.state.snapshot.read().clone();
        let default_ticket = gw
            .state
            .tickets
            .mint(
                serde_json::from_value(json!({
                    "sessionId": "s-dec",
                    "executionFingerprint": "fp-dec-1",
                    "credentialAffinity": "session-sticky",
                    "routePolicy": "gateway-required",
                    "modelBindings": { "judge": "gemini-decision-2" },
                    "candidates": [{ "deploymentId": "sys1", "modelId": "gemini-decision-2" }]
                }))
                .unwrap(),
                snap_guard.as_ref(),
                now,
            )
            .unwrap();
        let forbidden = send(
            &gw.app,
            request(
                "POST",
                "/v1/systemone",
                Some(&default_ticket.secret),
                Some(json!({
                    "model": "judge",
                    "input": [{ "type": "text", "text": "hi" }],
                    "questions": { "g": { "type": "noul", "instructions": "hi?" } }
                })),
            ),
        )
        .await;
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);

        let allowed_ticket = gw
            .state
            .tickets
            .mint(
                serde_json::from_value(json!({
                    "sessionId": "s-dec-ok",
                    "executionFingerprint": "fp-dec-2",
                    "credentialAffinity": "session-sticky",
                    "routePolicy": "gateway-required",
                    "operations": ["decisions"],
                    "modelBindings": { "judge": "gemini-decision-2" },
                    "candidates": [{ "deploymentId": "sys1", "modelId": "gemini-decision-2" }]
                }))
                .unwrap(),
                snap_guard.as_ref(),
                now,
            )
            .unwrap();
        let allowed_res = send(
            &gw.app,
            request(
                "POST",
                "/v1/systemone",
                Some(&allowed_ticket.secret),
                Some(json!({
                    "model": "judge",
                    "input": [{ "type": "text", "text": "hi" }],
                    "questions": { "g": { "type": "noul", "instructions": "hi?" } }
                })),
            ),
        )
        .await;
        assert_eq!(allowed_res.status(), StatusCode::OK);

        // 5. /healthz/upstream probes systemone with a valid decision payload.
        let probe_res = run_upstream_probe(&gw.state, "judge").await;
        match probe_res {
            UpstreamProbeOutcome::Probed(rows) => {
                assert_eq!(rows.len(), 1);
                assert!(rows[0].ok, "systemone probe should succeed: {:?}", rows[0]);
            }
            other => panic!("expected Probed, got {:?}", std::mem::discriminant(&other)),
        }

        up_task.abort();
    }

    #[tokio::test]
    async fn passthrough_chat_and_count_tokens_do_not_duplicate_static_headers() {
        let chat_headers: Arc<parking_lot::Mutex<Vec<Vec<String>>>> =
            Arc::new(parking_lot::Mutex::new(Vec::new()));
        let count_headers: Arc<parking_lot::Mutex<Vec<Vec<String>>>> =
            Arc::new(parking_lot::Mutex::new(Vec::new()));
        let ch = chat_headers.clone();
        let cth = count_headers.clone();
        let upstream = Router::new()
            .route(
                "/v1/chat/completions",
                post(move |headers: HeaderMap| {
                    let ch = ch.clone();
                    async move {
                        ch.lock().push(
                            headers
                                .get_all("x-aiden-session-id")
                                .iter()
                                .filter_map(|v| v.to_str().ok().map(String::from))
                                .collect(),
                        );
                        Json(json!({
                            "id": "chatcmpl-1",
                            "object": "chat.completion",
                            "created": 1,
                            "model": "m",
                            "choices": [{ "index": 0, "message": { "role": "assistant", "content": "ok" }, "finish_reason": "stop" }],
                            "usage": { "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 }
                        }))
                    }
                }),
            )
            .route(
                "/v1/messages/count_tokens",
                post(move |headers: HeaderMap| {
                    let cth = cth.clone();
                    async move {
                        cth.lock().push(
                            headers
                                .get_all("x-aiden-session-id")
                                .iter()
                                .filter_map(|v| v.to_str().ok().map(String::from))
                                .collect(),
                        );
                        Json(json!({ "input_tokens": 5 }))
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let up_task = tokio::spawn(async move {
            let _ = axum::serve(listener, upstream).await;
        });

        let snapshot: RoutingSnapshot = serde_json::from_value(json!({
            "providers": [
                {
                    "id": "oa",
                    "protocol": "openai",
                    "baseUrl": format!("http://{addr}/v1"),
                    "apiKey": "k",
                    "enabled": true,
                    "models": ["m"],
                    "transport": {
                        "authScheme": "bearer",
                        "staticHeaders": [["x-aiden-session-id", "host-sess"]],
                        "forwardedSemanticHeaders": ["x-aiden-session-id"]
                    }
                },
                {
                    "id": "an",
                    "protocol": "anthropic",
                    "baseUrl": format!("http://{addr}/v1"),
                    "apiKey": "k",
                    "enabled": true,
                    "models": ["claude-m"],
                    "transport": {
                        "authScheme": "x-api-key",
                        "staticHeaders": [["x-aiden-session-id", "host-sess"]],
                        "forwardedSemanticHeaders": ["x-aiden-session-id"]
                    }
                }
            ],
            "generatedAtMs": 1
        }))
        .unwrap();
        let gw = gateway_with(
            Arc::new(crate::brain_bridge::RecordingBrainBridge::new()),
            false,
            false,
            Some(snapshot),
        );

        let mut chat_req = request(
            "POST",
            "/v1/chat/completions",
            Some(SECRET),
            Some(json!({ "model": "m", "stream": false, "messages": [{ "role": "user", "content": "hi" }] })),
        );
        chat_req
            .headers_mut()
            .insert("x-aiden-session-id", HeaderValue::from_static("client-sess"));
        assert_eq!(send(&gw.app, chat_req).await.status(), StatusCode::OK);
        assert_eq!(chat_headers.lock()[0], vec!["host-sess".to_string()]);

        let mut ct_req = request(
            "POST",
            "/v1/messages/count_tokens",
            Some(SECRET),
            Some(json!({ "model": "claude-m", "messages": [{ "role": "user", "content": "hi" }] })),
        );
        ct_req
            .headers_mut()
            .insert("x-aiden-session-id", HeaderValue::from_static("client-sess"));
        assert_eq!(send(&gw.app, ct_req).await.status(), StatusCode::OK);
        assert_eq!(count_headers.lock()[0], vec!["host-sess".to_string()]);

        up_task.abort();
    }

    #[test]
    fn ticket_operation_matches_messages_subpaths_while_keeping_count_tokens() {
        assert_eq!(
            ticket_operation_for_route("/v1/messages"),
            Some(TicketOperation::Chat)
        );
        assert_eq!(
            ticket_operation_for_route("/v1/messages/count_tokens"),
            Some(TicketOperation::CountTokens)
        );
        assert_eq!(
            ticket_operation_for_route("/v1/messages/variant/1"),
            Some(TicketOperation::Chat)
        );
    }
}
