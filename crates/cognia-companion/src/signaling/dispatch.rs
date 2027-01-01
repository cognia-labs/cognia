//! DataChannel ↔ `remote_execution` + `EventBus` bridge. ADR-0021.
//!
//! The pump writes to a [`DataCarrier`], never to a `PeerSession` directly:
//! the carrier picks the open DataChannel when there is one and the relay's
//! data lane otherwise (ADR-0170), so this module is carrier-blind and the
//! two paths cannot drift.
//!
//! Once a peer is present, this module's task owns the bidirectional message
//! pump:
//!
//! - **Inbound** (mobile → desktop): JSON envelope `{ id, method, params }`
//!   gets routed through the canonical `companion_api::remote_execution`
//!   allowlist. The response `{ id, ok, result | error }` is sent back
//!   over the same data channel.
//! - **Outbound** (desktop → mobile): the dispatcher subscribes to the
//!   `EventBus` and forwards every `EventFrame` as a JSON envelope
//!   `{ kind: "event", event, seq, payload }`. Consecutive frames inside a
//!   50 ms window, on any channel, travel together as
//!   `{ kind: "event-batch", event, seq_from, seq_to, frames: [...] }`
//!   (ADR-0127 §2, `companion_api::event_batcher`); a lone frame keeps the
//!   plain shape. The mobile client tracks per-channel cursors on its end
//!   (see `lib/tauri/transport-rtc.ts`).
//!
//! The shared idempotency ledger is keyed by
//! `(device_id, method, idempotency_key)` and includes a parameter digest.
//! An RTC timeout followed by an HTTPS retry therefore cannot execute a write
//! twice or reuse a key for different parameters.

use std::collections::VecDeque;
use std::sync::Arc;

use futures_util::{future::BoxFuture, FutureExt};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::mpsc;

use super::carrier::DataCarrier;
use super::datachannel_framing::MAX_MESSAGE_BYTES;
use crate::{
    event_batcher::{chunk_replay, EventBatcher},
    event_bus::EventFrame,
    middleware::DeviceContext,
    remote_execution::{self, ExecutionOutcome, ExecutionRequest, ExecutionTransport},
    security_store::security_store,
    SharedState,
};

/// Generation of the DataChannel RPC frames, which every request names as
/// `protocolVersion`. Mirrored in `lib/tauri/transport-rtc.ts`; the signaling
/// envelope around them carries no version.
const RTC_PROTOCOL_VERSION: u8 = 2;

/// Inbound DataChannel frame shape (mobile → desktop). Mirror of
/// `lib/tauri/transport-rtc.ts:RtcMessage`.
#[derive(Debug, Deserialize)]
pub struct InboundRpc {
    pub id: String,
    pub method: String,
    #[serde(default)]
    pub params: Value,
    /// Optional idempotency key (UUID) supplied by mutating callers. The
    /// adapter passes it through to the durable ledger in
    /// `companion_api::remote_execution`, matching the HTTP path.
    #[serde(default, rename = "idempotencyKey")]
    pub idempotency_key: Option<String>,
    /// The caller's W3C trace context, the frame's twin of the HTTP
    /// `traceparent` header. Optional: an older client omits it, and
    /// `ExecutionRequest::with_traceparent` drops a malformed value.
    #[serde(default)]
    pub traceparent: Option<String>,
    /// The UUID under which the answer may come as a binary resource when it is
    /// too large for one message. Optional: an older client omits it, and hears
    /// `response_too_large` instead of nothing.
    #[serde(default, rename = "largeResultId")]
    pub large_result_id: Option<String>,
    #[serde(rename = "protocolVersion")]
    pub protocol_version: u8,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InboundBinaryResource {
    kind: String,
    id: String,
    protocol_version: u8,
    resource: BinaryResourceRequest,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BinaryResourceRequest {
    kind: String,
    session_id: String,
    hash: String,
    variant: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BinaryResourceStart<'a> {
    kind: &'static str,
    id: &'a str,
    media_type: &'a str,
    total_bytes: usize,
    total_chunks: u32,
}

/// Outbound DataChannel frame shape (desktop → mobile).
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum OutboundFrame {
    Response(ResponseFrame),
    Event(EventOutbound),
    EventBatch(EventBatchOutbound),
}

/// ADR-0127 §2: several consecutive frames, on any channel, in one
/// DataChannel message. `frames` keeps the per-frame `EventOutbound` shape so
/// the client can feed each one through its existing single-frame handler.
#[derive(Debug, Serialize)]
pub struct EventBatchOutbound {
    /// Always `"event-batch"`.
    pub kind: &'static str,
    /// The first frame's channel; each frame in `frames` names its own.
    pub event: String,
    pub seq_from: u64,
    pub seq_to: u64,
    pub frames: Vec<EventOutbound>,
}

/// Encode one batch as an outbound frame: a lone frame is a plain `event`.
pub fn outbound_for_batch(batch: Vec<EventFrame>) -> Option<OutboundFrame> {
    let mut frames: Vec<EventOutbound> = batch
        .into_iter()
        .map(|frame| EventOutbound {
            kind: "event",
            event: frame.event_type,
            seq: frame.seq,
            payload: frame.payload,
        })
        .collect();
    match frames.len() {
        0 => None,
        1 => frames.pop().map(OutboundFrame::Event),
        _ => Some(OutboundFrame::EventBatch(EventBatchOutbound {
            kind: "event-batch",
            event: frames[0].event.clone(),
            seq_from: frames[0].seq,
            seq_to: frames[frames.len() - 1].seq,
            frames,
        })),
    }
}

#[derive(Debug, Serialize)]
pub struct ResponseFrame {
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ErrorBody>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorBody {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
}

impl ErrorBody {
    pub(crate) fn simple(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            retryable: None,
            retry_after_ms: None,
            request_id: None,
            details: None,
            operation_id: None,
        }
    }

    fn from_problem(problem: cognia_problem::Problem) -> Self {
        let retry_after_ms = problem
            .details
            .get("retryAfterSeconds")
            .and_then(Value::as_u64)
            .map(|secs| secs.saturating_mul(1_000));
        let details = match problem.details {
            Value::Object(ref map) if map.is_empty() => None,
            Value::Null => None,
            other => Some(other),
        };
        let request_id = (!problem.request_id.is_empty()).then_some(problem.request_id);
        Self {
            code: problem.code,
            message: problem.detail,
            retryable: Some(problem.retryable),
            retry_after_ms,
            request_id,
            details,
            operation_id: problem.operation_id,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct EventOutbound {
    /// Always `"event"`. Discriminates this frame from a response.
    pub kind: &'static str,
    pub event: String,
    pub seq: u64,
    pub payload: Value,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum EventControl {
    Watch { channels: Vec<String>, since: Option<u64> },
    /// Replay everything after `since`, then keep streaming. A peer that names
    /// a `barrier` hears it back before the replay: whatever reached it earlier
    /// was sent before this request and is in the replay again.
    #[serde(rename = "event-resume")]
    Resume { since: u64, barrier: Option<String> },
    #[serde(rename = "event-ack")]
    Ack { seq: u64 },
    /// Widen or narrow which channels this data channel receives. The WebRTC
    /// twin of the `/ws/events` `subscribe` frame, so a peer does not have to
    /// fall back to the WebSocket just to opt into a stream.
    #[serde(rename = "event-subscribe")]
    Subscribe(crate::event_channels::SubscribeRequest),
}

const MAX_QUEUED_RPCS: usize = 64;
const MAX_PARALLEL_READS: usize = 8;

type RpcWork = BoxFuture<'static, Result<(), String>>;

/// Reads may progress alongside a slow mutation. Mutations start in arrival
/// order, one at a time. The JoinSet owns cancellation: dropping a dispatcher
/// aborts its active jobs rather than leaving detached peer work behind. A
/// mutation the ledger already started only loses its listener: it finishes in
/// its own task and leaves its receipt (`remote_execution::execute_observed`).
#[derive(Default)]
struct RpcWorkQueue {
    queued: VecDeque<(bool, RpcWork)>,
    running: tokio::task::JoinSet<(bool, Result<(), String>)>,
    reads: usize,
    mutation: bool,
    failed: bool,
}

impl RpcWorkQueue {
    fn is_full(&self) -> bool {
        self.queued.len() + self.running.len() >= MAX_QUEUED_RPCS
    }

    fn push(&mut self, read_only: bool, work: RpcWork) {
        self.queued.push_back((read_only, work));
        self.start_ready();
    }

    fn start_ready(&mut self) {
        while let Some(index) = self.queued.iter().position(|(read_only, _)| {
            if *read_only {
                self.reads < MAX_PARALLEL_READS
            } else {
                !self.mutation
            }
        }) {
            let (read_only, work) = self.queued.remove(index).expect("queued work exists");
            if read_only {
                self.reads += 1;
            } else {
                self.mutation = true;
            }
            self.running.spawn(async move {
                let result = std::panic::AssertUnwindSafe(work)
                    .catch_unwind()
                    .await
                    .unwrap_or_else(|_| Err("RPC worker panicked".into()));
                (read_only, result)
            });
        }
    }

    async fn complete_next(&mut self) -> Option<Result<(), String>> {
        let outcome = self.running.join_next().await?;
        let result = match outcome {
            Ok((read_only, result)) => {
                if read_only {
                    self.reads -= 1;
                } else {
                    self.mutation = false;
                }
                result
            }
            Err(error) => {
                // A panicked task cannot report its class. Abort the queue so
                // a lost mutation slot never silently wedges later writes.
                self.running.abort_all();
                self.queued.clear();
                self.failed = true;
                return Some(Err(format!("RPC worker failed: {error}")));
            }
        };
        self.start_ready();
        Some(result)
    }
}

fn inbound_allows_parallel(bytes: &[u8]) -> bool {
    let Ok(value) = serde_json::from_slice::<Value>(bytes) else {
        return false;
    };
    if matches!(
        value.get("kind").and_then(Value::as_str),
        Some("binary-resource" | "operation-get" | "catalog-get")
    ) {
        return true;
    }
    let method = value.get("method").and_then(Value::as_str);
    // An LSP mutation may be suspended waiting for its server callback.
    // The correlated response must be able to release that same mutation.
    if method == Some("lsp_host_request")
        && value.pointer("/params/method").and_then(Value::as_str) == Some("lsp:serverResponse")
    {
        return true;
    }
    method.and_then(crate::command_manifest::descriptor)
        .is_some_and(|descriptor| {
            descriptor.operation == crate::command_manifest::CommandOperation::Read
        })
}

/// Spawn the dispatcher task. The returned `JoinHandle` is cancelled by
/// dropping or aborting; consumers should keep it around for the lifetime
/// of the data channel.
pub fn spawn(
    carrier: Arc<DataCarrier>,
    inbound_data: mpsc::Receiver<Vec<u8>>,
    state: SharedState,
    device_id: String,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        // Main DataChannel and relay share this admission; no event/media
        // subscription attaches before it. RPCs remain gated per command.
        if let Err(error) =
            super::client::authorize_datachannel(super::peer::DATACHANNEL_LABEL, &device_id).await
        {
            log::warn!("signaling::dispatch: device {device_id} refused: {}", error.code);
            carrier.set_relay_open(false);
            if let Some(peer) = carrier.detach_peer().await {
                peer.close().await;
            }
            return;
        }
        run(carrier, inbound_data, state, device_id).await;
    })
}

async fn run(
    peer: Arc<DataCarrier>,
    mut inbound_data: mpsc::Receiver<Vec<u8>>,
    state: SharedState,
    device_id: String,
) {
    // Ask the runtime whether there is a host, which it answers the way the
    // HTTP RPC path resolves one (ADR-0059 R5): the desktop `AppHandle` when
    // the WebView shell is up, else the headless services registry
    // `cognia-server` installs at boot. This used to be
    // hard-wired to `DispatchHost::Tauri(app)`, which made the whole WebRTC
    // tier unreachable from a headless install even though every other
    // companion transport already supported it.
    //
    // `None` (neither a WebView nor a headless registry — bare test states and
    // the `cognia-webrtc-peer` harness) is NOT a reason to drop frames: the
    // event-forwarding half below needs no host at all, and inbound RPCs get
    // the same structured `service_unavailable` the HTTP path returns.
    if !state.runtime.can_dispatch(&state) {
        log::warn!(
            "signaling::dispatch: no dispatch host for device {device_id}; \
             events still forward, inbound RPCs answer service_unavailable"
        );
    }
    // Channels this data channel receives. WebRTC peers are always paired
    // devices — the loopback brain reaches the bus over `/internal/events`,
    // never over a peer connection — so `Device` is both correct and the
    // conservative reading if that ever stops being true.
    let mut subscription = crate::event_channels::EventSubscription::defaults_for(
        crate::event_channels::ConnectionScope::Device,
    );
    // This lane authenticates a device ID. LSP additionally needs the tenant;
    // an ambiguous ID cannot receive either tenant's private callback stream.
    let lsp_tenant = security_store()
        .and_then(|store| store.unambiguous_device_tenant(&device_id).ok().flatten());

    // Subscribe to EventBus with since=None → start at high-water mark
    // (matches the existing WS subscription default behaviour).
    use crate::event_bus::SubscribeResult;
    let now_ms = crate::signaling::envelope::now_ms();
    // A burst past the broadcast channel refills from the replay buffer
    // (`LiveReceiver`), so the device only resyncs when frames were dropped.
    let mut event_rx = match state.event_bus.subscribe(None, now_ms) {
        SubscribeResult::Ok {
            receiver,
            replay_cursor,
            ..
        } => crate::event_bus::LiveReceiver::new(state.event_bus.clone(), receiver, replay_cursor),
        SubscribeResult::ResyncRequired => {
            // None means "subscribe from the high-water mark", so resync
            // should be impossible here. Treat as a soft failure: log and
            // bail; the data channel stays alive for RPC-only traffic
            // until the peer reconnects (which forces a fresh subscribe).
            log::error!(
                "signaling::dispatch: event bus resync required at subscribe time; \
                 dispatcher will run RPC-only for device {device_id}"
            );
            return;
        }
    };
    // Event-plane lease for this data channel. WebRTC subscribes at the bus's
    // high-water mark, so there is no backlog to drain and the stream is ready
    // the moment the subscription exists.
    //
    // Nothing used to register a WebRTC peer as present at all: liveness lived
    // in a WebSocket-only refcount, so an RTC-only phone read as offline. It
    // collected a native push for every prompt already on its screen, and — once
    // attach leases started requiring a live event stream — could only ever
    // attach as an observer.
    let event_lease = crate::event_leases::EventStreamLeaseGuard::open(
        &device_id,
        crate::event_leases::EventStreamTransport::Rtc,
    );
    event_lease.advance(crate::event_leases::EventStreamState::Ready);

    let mut reassembler = crate::signaling::datachannel_framing::ChunkReassembler::default();
    // ADR-0127 §2: per-subscriber batching lives here, in the send loop.
    let mut batcher = EventBatcher::new();
    let mut rpc_work = RpcWorkQueue::default();
    // What this device may hear, as `/ws/events` decides it. `None`
    // forwards no event frames; inbound RPCs are still answered.
    // Subscribed before standing is first decided, so a revocation during
    // that lookup still reaches this channel.
    let mut closures = crate::standing::authority().closures();
    let mut audience = rtc_events_audience(&device_id).await.ok();
    let mut audience_ticker = tokio::time::interval(std::time::Duration::from_secs(25));
    audience_ticker.tick().await;
    // ADR-0253 §3: a departure, a suspension or a lost device ends this
    // channel at once. While open, its person counts as present.
    let channel_person = rtc_device_principal(&device_id).ok().flatten()
        .as_ref().and_then(crate::host_surface_gate::bound_person);
    let _standing_presence = channel_person.clone().map(|person| crate::standing::authority().presence(person));
    // Set when standing ends the channel: the peer is closed below, so the
    // device learns it at once instead of timing out on a channel no one reads.
    let mut standing_closed = device_standing_revoked(&state, &device_id);

    while !standing_closed {
        tokio::select! {
            biased;

            closure = closures.recv() => {
                match closure {
                    Ok(closure) if closure.closes(&device_id, channel_person.as_ref()) => { standing_closed = true; break; }
                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Closed) => {}
                    // Missed closures: decide this channel's standing now.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        if device_standing_revoked(&state, &device_id) {
                            standing_closed = true;
                            break;
                        }
                        match rtc_events_audience(&device_id).await {
                            Ok(next) => audience = Some(next),
                            Err(status) if status < 500 => { standing_closed = true; break; }
                            Err(_) => {}
                        }
                    }
                }
            }

            _ = audience_ticker.tick() => {
                if device_standing_revoked(&state, &device_id) {
                    standing_closed = true;
                    break;
                }
                // A promotion widens the stream, a demotion narrows it, a
                // departure ends it; while the authority cannot say, keep it.
                match rtc_events_audience(&device_id).await {
                    Ok(next) => audience = Some(next),
                    Err(status) if status < 500 => audience = None,
                    Err(_) => {}
                }
            }

            completed = rpc_work.complete_next(), if !rpc_work.running.is_empty() => {
                if let Some(Err(error)) = completed {
                    log::warn!("signaling::dispatch: inbound worker error: {error}");
                }
                if rpc_work.failed { break; }
            }

            // Batch window expired — flush what accumulated.
            _ = batch_window(batcher.deadline()) => {
                if device_standing_revoked(&state, &device_id) {
                    standing_closed = true;
                    break;
                }
                if let Some(batch) = batcher.take_due(tokio::time::Instant::now()) {
                    if let Some(outbound) = outbound_for_batch(batch) {
                        if let Err(e) = send_outbound(&peer, &outbound).await {
                            log::warn!(
                                "signaling::dispatch: forward event batch failed: {e}; data channel may be closed"
                            );
                        }
                    }
                }
            }

            maybe_inbound = inbound_data.recv() => {
                let Some(bytes) = maybe_inbound else { break };
                use crate::signaling::datachannel_framing::ReassemblyResult;
                match reassembler.accept(
                    &bytes,
                    crate::signaling::envelope::now_ms(),
                ) {
                    ReassemblyResult::Message { bytes, message_id } => {
                        if let Some(message_id) = message_id {
                            let _ = peer.send_bytes(
                                crate::signaling::datachannel_framing::ack(&message_id)
                            ).await;
                        }
                        if let Ok(control) = serde_json::from_slice::<EventControl>(&bytes) {
                            if device_standing_revoked(&state, &device_id) {
                                standing_closed = true;
                                break;
                            }
                            match control {
                                EventControl::Watch { channels, since } => {
                                    let Ok(request) = serde_json::from_value(json!({"mode":"replace","channels":channels})) else { continue; };
                                    let outcome = subscription.apply(&request);
                                    if !outcome.rejected.is_empty() {
                                        let _ = peer.send_bytes(serde_json::to_vec(&json!({"kind":"event-subscribed","channels":outcome.channels,"rejected":outcome.rejected})).unwrap_or_default()).await;
                                        continue;
                                    }
                                    // Discard pre-barrier live batches. The atomic bus subscription
                                    // supplies every retained frame after the caller's cursor instead.
                                    let _ = batcher.drain();
                                    match state.event_bus.subscribe(since, crate::signaling::envelope::now_ms()) {
                                        SubscribeResult::Ok { receiver, replay, replay_cursor } => {
                                            event_rx = crate::event_bus::LiveReceiver::new(state.event_bus.clone(), receiver, replay_cursor);
                                            let _ = peer.send_bytes(serde_json::to_vec(&json!({"kind":"event-watch-ready","cursor":since.unwrap_or(replay_cursor),"channels":outcome.channels,"rejected":[]})).unwrap_or_default()).await;
                                            send_replay(&peer, replay, |frame| frame_visible(frame, &device_id, lsp_tenant.as_deref(), audience.as_ref(), &subscription)).await;
                                        }
                                        SubscribeResult::ResyncRequired => {
                                            let _ = peer.send_bytes(serde_json::to_vec(&json!({"kind":"resync_required","domains":["*"],"cursor":state.event_bus.high_water_seq()})).unwrap_or_default()).await;
                                        }
                                    }
                                }
                                EventControl::Resume { since, barrier } => {
                                    let resumed = state.event_bus.subscribe(
                                        Some(since),
                                        crate::signaling::envelope::now_ms(),
                                    );
                                    // The replay from `since` holds every frame of the
                                    // pending live batch again. Sent first, the batch
                                    // would move the peer's cursor past the older frames
                                    // the replay is about to deliver.
                                    let _ = batcher.drain();
                                    if let Some(barrier) = barrier {
                                        let _ = peer.send_bytes(
                                            serde_json::to_vec(&json!({
                                                "kind": "event-resumed",
                                                "barrier": barrier,
                                            })).unwrap_or_default()
                                        ).await;
                                    }
                                    match resumed {
                                        SubscribeResult::Ok { receiver, replay, replay_cursor } => {
                                            event_rx = crate::event_bus::LiveReceiver::new(
                                                state.event_bus.clone(),
                                                receiver,
                                                replay_cursor,
                                            );
                                            send_replay(&peer, replay, |frame| frame_visible(frame, &device_id, lsp_tenant.as_deref(), audience.as_ref(), &subscription)).await;
                                        }
                                        SubscribeResult::ResyncRequired => {
                                            let _ = peer.send_bytes(
                                                serde_json::to_vec(&json!({
                                                    "kind": "resync_required",
                                                    "domains": ["*"],
                                                    "cursor": state.event_bus.high_water_seq(),
                                                })).unwrap_or_default()
                                            ).await;
                                        }
                                    }
                                }
                                EventControl::Ack { seq } => {
                                    log::trace!(
                                        "signaling::dispatch: device {device_id} acked event seq {seq}"
                                    );
                                }
                                EventControl::Subscribe(request) => {
                                    let outcome = subscription.apply(&request);
                                    // ADR-0127: flush pending batched frames before
                                    // the control reply so a narrowing subscribe is
                                    // never followed by frames from a dropped channel.
                                    if let Some(pending) = batcher.drain() {
                                        if let Some(outbound) = outbound_for_batch(pending) {
                                            let _ = send_outbound(&peer, &outbound).await;
                                        }
                                    }
                                    // Answer with the resulting set, refusals
                                    // included. A peer that asked for a channel
                                    // it may not have needs to hear so, not to
                                    // wait on a stream that will never arrive.
                                    let _ = peer.send_bytes(
                                        serde_json::to_vec(&json!({
                                            "kind": "event-subscribed",
                                            "channels": outcome.channels,
                                            "rejected": outcome.rejected,
                                        })).unwrap_or_default()
                                    ).await;
                                }
                            }
                            continue;
                        }
                        if device_standing_revoked(&state, &device_id) {
                            standing_closed = true;
                            break;
                        }
                        if rpc_work.is_full() {
                            // Refuse admission before any side effect and preserve
                            // the request id so the caller can apply quota backoff.
                            if let Ok(value) = serde_json::from_slice::<Value>(&bytes) {
                                if let Some(id) = value.get("id").and_then(Value::as_str) {
                                    let response = OutboundFrame::Response(ResponseFrame {
                                        id: id.to_string(), ok: false, result: None,
                                        error: Some(ErrorBody {
                                            code: "rate_limited".into(),
                                            message: "peer execution queue full; retry_after_seconds=1".into(),
                                            retryable: Some(true),
                                            retry_after_ms: Some(1_000),
                                            request_id: None,
                                            details: Some(json!({ "retryAfterSeconds": 1 })),
                                            operation_id: None,
                                        }),
                                    });
                                    let _ = send_outbound(&peer, &response).await;
                                }
                            }
                            continue;
                        }
                        let read_only = inbound_allows_parallel(&bytes);
                        let peer = peer.clone();
                        let state = state.clone();
                        let device_id = device_id.clone();
                        let lsp_tenant = lsp_tenant.clone();
                        rpc_work.push(read_only, Box::pin(async move {
                            handle_inbound(&peer, bytes, &state, &device_id, lsp_tenant.as_deref()).await
                        }));
                    }
                    ReassemblyResult::Cancel { message_id, reason } => {
                        if !message_id.is_empty() {
                            let _ = peer.send_bytes(
                                crate::signaling::datachannel_framing::cancel(
                                    &message_id,
                                    reason,
                                )
                            ).await;
                        }
                    }
                    ReassemblyResult::Ack { .. }
                    | ReassemblyResult::PeerCancel { .. }
                    | ReassemblyResult::Partial => {}
                }
            }

            recv_result = event_rx.recv() => {
                use tokio::sync::broadcast::error::RecvError;
                match recv_result {
                    Ok(frame) => {
                        if !frame_visible(
                            &frame,
                            &device_id,
                            lsp_tenant.as_deref(),
                            audience.as_ref(),
                            &subscription,
                        ) {
                            continue;
                        }
                        if device_standing_revoked(&state, &device_id) {
                            standing_closed = true;
                            break;
                        }
                        for batch in batcher.push(frame, tokio::time::Instant::now()) {
                            let Some(outbound) = outbound_for_batch(batch) else { continue };
                            if let Err(e) = send_outbound(&peer, &outbound).await {
                                log::warn!(
                                    "signaling::dispatch: forward event failed: {e}; data channel may be closed"
                                );
                                // Drain remaining events but stop forwarding —
                                // the WS path will pick up once the DC is gone.
                            }
                        }
                    }
                    Err(RecvError::Lagged(n)) => {
                        if device_standing_revoked(&state, &device_id) {
                            standing_closed = true;
                            break;
                        }
                        log::warn!(
                            "signaling::dispatch: lagged {n} frames past the replay buffer; requiring explicit resync"
                        );
                        if let Some(pending) = batcher.drain() {
                            if let Some(outbound) = outbound_for_batch(pending) {
                                let _ = send_outbound(&peer, &outbound).await;
                            }
                        }
                        let _ = peer.send_bytes(
                            serde_json::to_vec(&json!({
                                "kind": "resync_required",
                                "domains": ["*"],
                                "cursor": state.event_bus.high_water_seq(),
                            })).unwrap_or_default()
                        ).await;
                    }
                    Err(RecvError::Closed) => break,
                }
            }
        }
    }
    if standing_closed {
        peer.set_relay_open(false);
        if let Some(connection) = peer.detach_peer().await {
            connection.close().await;
        }
    }
}

/// Whether `device_id` may hear this frame, live or replayed.
fn frame_visible(
    frame: &EventFrame,
    device_id: &str,
    lsp_tenant: Option<&str>,
    audience: Option<&crate::host_surface_gate::EventsAudience>,
    subscription: &crate::event_channels::EventSubscription,
) -> bool {
    frame.visible_to(device_id)
        && (frame.event_type != crate::event_channels::DEVICE_LSP_EVENT
            || frame.visible_to_tenant(lsp_tenant))
        && crate::person_chat::person_connection_visible(frame, device_id, None)
        && crate::person_partition::event_visible(frame, device_id, None)
        && audience.is_some_and(|audience| audience.allows(frame))
        && subscription.allows(&frame.event_type)
}

/// Send the visible part of a replay in order; a closed carrier ends it.
async fn send_replay(
    peer: &DataCarrier,
    replay: Vec<EventFrame>,
    visible: impl Fn(&EventFrame) -> bool,
) {
    for batch in chunk_replay(replay.into_iter().filter(|frame| visible(frame)).collect()) {
        let Some(outbound) = outbound_for_batch(batch) else {
            continue;
        };
        if send_outbound(peer, &outbound).await.is_err() {
            break;
        }
    }
}

/// Reject a frame whose `protocolVersion` this host does not speak, or `None`
/// when it does. Shaped like [`revocation_reject`] so the gate is reachable
/// from a test — `handle_inbound` itself needs a live peer and shared state.
fn protocol_version_reject(version: u8, request_id: &str) -> Option<OutboundFrame> {
    if version == RTC_PROTOCOL_VERSION {
        return None;
    }
    Some(OutboundFrame::Response(ResponseFrame {
        id: request_id.to_string(),
        ok: false,
        result: None,
        error: Some(ErrorBody::simple(
            "unsupported_protocol",
            format!("only RTC protocolVersion {RTC_PROTOCOL_VERSION} is supported"),
        )),
    }))
}

async fn handle_inbound(
    peer: &DataCarrier,
    bytes: Vec<u8>,
    state: &SharedState,
    device_id: &str,
    lsp_tenant: Option<&str>,
) -> Result<(), String> {
    log::debug!(
        "signaling::dispatch: inbound {} bytes for device {device_id}",
        bytes.len()
    );
    let envelope: Value =
        serde_json::from_slice(&bytes).map_err(|e| format!("malformed inbound frame: {e}"))?;
    if envelope.get("kind").and_then(Value::as_str) == Some("binary-resource") {
        let request_id = envelope
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let request = match serde_json::from_value::<InboundBinaryResource>(envelope) {
            Ok(request) => request,
            Err(_) if uuid::Uuid::parse_str(&request_id).is_ok() => {
                return send_binary_resource_error(peer, request_id, "INVALID_PARAMS").await;
            }
            Err(_) => return Err("malformed binary resource request".to_string()),
        };
        return handle_binary_resource(peer, request, state, device_id).await;
    }
    let operation_lookup = envelope.get("kind").and_then(Value::as_str) == Some("operation-get");
    // The catalog over the relay (ADR-0175): what this device may dispatch
    // here, which HTTP serves as `GET /api/catalog`.
    let catalog_lookup = envelope.get("kind").and_then(Value::as_str) == Some("catalog-get");
    let rpc: InboundRpc =
        serde_json::from_value(envelope).map_err(|e| format!("malformed inbound rpc: {e}"))?;
    log::debug!("signaling::dispatch: inbound rpc method={}", rpc.method);
    // Start WebRTC plane observation right after envelope parse so version/revocation
    // rejects, security-store unavailability, operation-get, and catalog-get are all observed.
    let observation = crate::metrics::RpcObservation::start(crate::metrics::RpcPlane::WebRtc);

    let request_id = rpc.id.clone();
    if let Some(frame) = protocol_version_reject(rpc.protocol_version, &request_id) {
        let sent = send_outbound(peer, &frame).await.map_err(|e| e.to_string());
        observation.finish(crate::metrics::RpcOutcome::Error { rejection: None });
        return sent;
    }

    // Revocation parity with the HTTP path (`middleware.rs` step 4). The
    // DataChannel is bound to authenticated role keys, but unlike the HTTP JWT
    // middleware this path does not otherwise consult the deny list.
    if let Some(frame) = revocation_reject(&state.deny_list, device_id, &request_id) {
        let sent = send_outbound(peer, &frame).await.map_err(|e| e.to_string());
        observation.finish(crate::metrics::RpcOutcome::Error { rejection: None });
        return sent;
    }

    let Some(security) = security_store() else {
        observation.finish(crate::metrics::RpcOutcome::Error {
            rejection: Some(crate::metrics::RpcRejection::Unavailable),
        });
        return Err("security store unavailable".to_string());
    };
    let lsp = matches!(rpc.method.as_str(), "lsp_host_ensure" | "lsp_host_request");
    let tenant_id = if lsp || crate::deployment::deployment_mode() == crate::deployment::DeploymentMode::MultiTenant {
        security.unambiguous_device_tenant(device_id)
    } else { security.active_device_tenant(device_id) }
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "registered device principal unavailable".to_string())?;
    if lsp && lsp_tenant != Some(tenant_id.as_str()) {
        return Err("registered LSP device principal changed".into());
    }
    let principal = DeviceContext {
        device_id: device_id.to_string(),
        tenant_id,
        scope: "device".to_string(),
        granted_scopes: Vec::new(),
        authorization_capabilities: None,
    };
    if operation_lookup {
        let operation_id = rpc.params.get("operationId").and_then(Value::as_str).unwrap_or_default();
        let result = if rpc.method != "host.operation.get" || uuid::Uuid::parse_str(operation_id).is_err() {
            Err(cognia_problem::Problem::new(400, "invalid_operation_id", "operation-get requires an operation UUID"))
        } else {
            crate::api::operation_document(&principal, operation_id).await
        };
        let (rpc_outcome, frame) = match result {
            Ok(value) => (
                crate::metrics::RpcOutcome::Completed,
                ResponseFrame { id: request_id, ok: true, result: Some(value), error: None },
            ),
            Err(error) => {
                let rejection = crate::metrics::RpcRejection::classify(
                    error.status_code(),
                    &error.code,
                );
                (
                    crate::metrics::RpcOutcome::Error { rejection },
                    ResponseFrame { id: request_id, ok: false, result: None, error: Some(ErrorBody::from_problem(error)) },
                )
            }
        };
        let sent = send_response(peer, frame, rpc.large_result_id.as_deref()).await;
        return finish_answered(observation, rpc_outcome, sent);
    }
    if catalog_lookup {
        let (rpc_outcome, frame) = match crate::catalog::relay_catalog_page(&principal, &rpc.method, &rpc.params) {
            Ok(value) => (
                crate::metrics::RpcOutcome::Completed,
                ResponseFrame { id: request_id, ok: true, result: Some(value), error: None },
            ),
            Err(error) => {
                let rejection = crate::metrics::RpcRejection::classify(
                    error.status_code(),
                    &error.code,
                );
                (
                    crate::metrics::RpcOutcome::Error { rejection },
                    ResponseFrame { id: request_id, ok: false, result: None, error: Some(ErrorBody::from_problem(error)) },
                )
            }
        };
        let sent = send_response(peer, frame, rpc.large_result_id.as_deref()).await;
        return finish_answered(observation, rpc_outcome, sent);
    }
    let large_result_id = rpc.large_result_id.clone();
    let execution_request = rpc_execution_request(rpc, principal);

    let (rpc_outcome, response) = match remote_execution::execute_observed(state, execution_request).await {
        Ok(ExecutionOutcome::Completed { result, .. }) => (
            crate::metrics::RpcOutcome::Completed,
            ResponseFrame {
                id: request_id,
                ok: true,
                result: Some(result),
                error: None,
            },
        ),
        // The document HTTP answers with its 202, so a caller that moves
        // between the two transports reads one receipt.
        Ok(ExecutionOutcome::Accepted { operation_id, request_id: execution_id }) => (
            crate::metrics::RpcOutcome::Accepted,
            ResponseFrame {
                id: request_id,
                ok: true,
                result: Some(json!(crate::operations::Operation::running(operation_id, execution_id))),
                error: None,
            },
        ),
        Err(error) if error.replayed => (
            crate::metrics::RpcOutcome::ReplayedError,
            ResponseFrame {
                id: request_id,
                ok: false,
                result: None,
                error: Some(ErrorBody::from_problem(error.problem)),
            },
        ),
        Err(error) => {
            let rejection = crate::metrics::RpcRejection::classify(
                error.problem.status_code(),
                &error.problem.code,
            );
            (
                crate::metrics::RpcOutcome::Error { rejection },
                ResponseFrame {
                    id: request_id,
                    ok: false,
                    result: None,
                    error: Some(ErrorBody::from_problem(error.problem)),
                },
            )
        }
    };

    let sent = send_response(peer, response, large_result_id.as_deref()).await;
    finish_answered(observation, rpc_outcome, sent)
}

/// Whether the caller got the answer itself, or word that it is too large.
#[derive(Debug, PartialEq, Eq)]
enum Answered {
    InFull,
    TooLarge,
}

fn finish_answered(
    observation: crate::metrics::RpcObservation,
    outcome: crate::metrics::RpcOutcome,
    sent: Result<Answered, String>,
) -> Result<(), String> {
    match sent {
        Ok(Answered::InFull) => observation.finish(outcome),
        _ => observation.finish(crate::metrics::RpcOutcome::Error { rejection: None }),
    }
    sent.map(|_| ())
}

/// Answer one RPC.
///
/// The framing refuses a message above [`MAX_MESSAGE_BYTES`], and a refused
/// answer used to reach nobody: the caller waited out its timeout and asked for
/// the same thing again. A larger answer travels as a binary resource under the
/// id the caller offered for that, or else the caller is told it is too large.
async fn send_response(
    peer: &DataCarrier,
    frame: ResponseFrame,
    large_result_id: Option<&str>,
) -> Result<Answered, String> {
    let id = frame.id.clone();
    let bytes =
        serde_json::to_vec(&OutboundFrame::Response(frame)).map_err(|error| error.to_string())?;
    if bytes.len() <= MAX_MESSAGE_BYTES {
        return peer
            .send_bytes(bytes)
            .await
            .map(|_| Answered::InFull)
            .map_err(|error| error.to_string());
    }
    let resource_id =
        large_result_id.filter(|id| id.len() == 36 && uuid::Uuid::parse_str(id).is_ok());
    if let (Some(resource_id), true) = (resource_id, bytes.len() <= MAX_BINARY_RESOURCE_BYTES) {
        return send_resource(peer, resource_id, "application/json", &bytes)
            .await
            .map(|_| Answered::InFull);
    }
    log::warn!(
        "signaling::dispatch: answer of {} bytes is too large to send",
        bytes.len()
    );
    let mut error = ErrorBody::simple(
        "response_too_large",
        "the answer is too large for this connection",
    );
    error.retryable = Some(false);
    error.details = Some(json!({ "bytes": bytes.len(), "limitBytes": MAX_MESSAGE_BYTES }));
    let refusal = OutboundFrame::Response(ResponseFrame {
        id,
        ok: false,
        result: None,
        error: Some(error),
    });
    send_outbound(peer, &refusal)
        .await
        .map(|_| Answered::TooLarge)
        .map_err(|error| error.to_string())
}

/// Announce a resource, then send its bytes in chunks.
async fn send_resource(
    peer: &DataCarrier,
    id: &str,
    media_type: &str,
    bytes: &[u8],
) -> Result<(), String> {
    // Chunk size follows the path the bytes will take: 32 KiB on a
    // DataChannel, 20 KiB through the relay (see `carrier.rs`). The peer
    // only checks that the announced count matches the chunk headers.
    let total_chunks = bytes.len().max(1).div_ceil(peer.binary_chunk_bytes().await) as u32;
    let start = BinaryResourceStart {
        kind: "binary-resource-start",
        id,
        media_type,
        total_bytes: bytes.len(),
        total_chunks,
    };
    peer.send_bytes(serde_json::to_vec(&start).map_err(|error| error.to_string())?)
        .await
        .map_err(|error| error.to_string())?;
    peer.send_binary_resource(id, bytes)
        .await
        .map_err(|error| error.to_string())
}

/// The `ExecutionRequest` a DataChannel RPC frame names: the frame's id as the
/// request id and its trace context as the span parent, like the HTTP adapter.
fn rpc_execution_request(rpc: InboundRpc, principal: DeviceContext) -> ExecutionRequest {
    let request_id = rpc.id;
    let mut execution_request = ExecutionRequest::new(
        rpc.method,
        rpc.params,
        principal,
        ExecutionTransport::WebRtc,
        rpc.idempotency_key,
    )
    .with_traceparent(rpc.traceparent);
    execution_request.request_id = request_id;
    execution_request
}

const MAX_BINARY_RESOURCE_BYTES: usize = 10 * 1024 * 1024;

async fn send_binary_resource_error(
    peer: &DataCarrier,
    request_id: String,
    code: &str,
) -> Result<(), String> {
    let frame = OutboundFrame::Response(ResponseFrame {
        id: request_id,
        ok: false,
        result: None,
        error: Some(ErrorBody::simple(code, "binary resource request failed")),
    });
    send_outbound(peer, &frame)
        .await
        .map_err(|error| error.to_string())
}

async fn handle_binary_resource(
    peer: &DataCarrier,
    request: InboundBinaryResource,
    state: &SharedState,
    device_id: &str,
) -> Result<(), String> {
    if request.kind != "binary-resource" || request.protocol_version != RTC_PROTOCOL_VERSION {
        return send_binary_resource_error(peer, request.id, "unsupported_protocol").await;
    }
    if uuid::Uuid::parse_str(&request.id).is_err()
        || request.resource.kind != "session-media"
        || request.resource.session_id.is_empty()
        || request.resource.session_id.len() > 512
        || request.resource.hash.len() != 64
        || !request
            .resource
            .hash
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        || !matches!(
            request.resource.variant.as_str(),
            "thumbnail" | "canonical" | "original"
        )
    {
        return send_binary_resource_error(peer, request.id, "INVALID_PARAMS").await;
    }
    // Tenant-agnostic on purpose: this path has no tenant until the
    // `active_device_tenant` lookup further down, and that lookup is strict
    // about `status = 'active'`, so a suspended or revoked device is refused
    // there regardless. See `DenyList::is_revoked_in_any_tenant`.
    if state.deny_list.is_revoked_in_any_tenant(device_id) {
        return send_binary_resource_error(peer, request.id, "device_revoked").await;
    }
    if !matches!(
        state
            .rate_limiter
            .check_class(device_id, crate::rate_limit::RequestClass::MediaTransfer),
        crate::rate_limit::RateLimitDecision::Accept
    ) {
        return send_binary_resource_error(peer, request.id, "rate_limited").await;
    }
    let Some(data_plane) = crate::data_plane::DataPlane::pick(state) else {
        return send_binary_resource_error(peer, request.id, "service_unavailable").await;
    };
    let principal = match rtc_device_principal(device_id) {
        Ok(principal) => principal,
        Err(_) => return send_binary_resource_error(peer, request.id, "forbidden").await,
    };
    let reader = crate::data_plane::PairedReader::for_device(
        principal
            .as_ref()
            .map(|principal| principal.tenant_id.as_str()),
        device_id,
    );
    if reader == crate::data_plane::PairedReader::Member
        && crate::deployment::deployment_mode() == crate::deployment::DeploymentMode::MultiTenant
        && crate::person_partition::current().is_none()
    {
        return send_binary_resource_error(peer, request.id, "personal_visibility_unavailable")
            .await;
    }
    let media = match data_plane
        .for_paired_reader(reader)
        .session_media(
            request.resource.session_id,
            request.resource.hash,
            request.resource.variant,
        )
        .await
    {
        Ok(media) => media,
        Err(code) if matches!(code.as_str(), "MEDIA_NOT_FOUND" | "INVALID_PARAMS") => {
            return send_binary_resource_error(peer, request.id, &code).await;
        }
        Err(_) => {
            return send_binary_resource_error(peer, request.id, "service_unavailable").await;
        }
    };
    if media.bytes.len() > MAX_BINARY_RESOURCE_BYTES {
        return send_binary_resource_error(peer, request.id, "binary_resource_too_large").await;
    }
    send_resource(peer, &request.id, &media.media_type, &media.bytes).await
}

/// Build a `device_revoked` rejection frame for an inbound DataChannel RPC when
/// `device_id` is on the deny list, else `None`. Pure so the revocation parity
/// with the HTTP path is unit-testable without a live WebRTC peer.
fn revocation_reject(
    deny_list: &crate::deny_list::DenyList,
    device_id: &str,
    request_id: &str,
) -> Option<OutboundFrame> {
    // See the note on the binary-resource gate above: no tenant is available
    // this early, and the authoritative per-tenant check follows immediately.
    if deny_list.is_revoked_in_any_tenant(device_id) {
        Some(OutboundFrame::Response(ResponseFrame {
            id: request_id.to_string(),
            ok: false,
            result: None,
            error: Some(ErrorBody::simple(
                "device_revoked",
                "this device has been revoked",
            )),
        }))
    } else {
        None
    }
}

/// Sleep until the batch window closes; pends forever while idle so the
/// `select!` arm never fires spuriously.
async fn batch_window(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending::<()>().await,
    }
}

async fn send_outbound(
    peer: &DataCarrier,
    frame: &OutboundFrame,
) -> Result<(), super::peer::PeerSendError> {
    let bytes =
        serde_json::to_vec(frame).map_err(|e| super::peer::PeerSendError::Webrtc(e.to_string()))?;
    peer.send_bytes(bytes).await
}

// ---------------------------------------------------------------------------
// Internal helpers exposed for tests / introspection.
// ---------------------------------------------------------------------------

#[allow(dead_code)]
pub(super) fn encode_response_for_test(id: &str, result: Value) -> Vec<u8> {
    let frame = OutboundFrame::Response(ResponseFrame {
        id: id.to_string(),
        ok: true,
        result: Some(result),
        error: None,
    });
    serde_json::to_vec(&frame).expect("serialize")
}

#[allow(dead_code)]
pub(super) fn encode_event_for_test(event: &str, seq: u64, payload: Value) -> Vec<u8> {
    let frame = OutboundFrame::Event(EventOutbound {
        kind: "event",
        event: event.to_string(),
        seq,
        payload,
    });
    serde_json::to_vec(&frame).expect("serialize")
}

// Pre-allocate a no-op json call for tests that need a valid frame.
#[allow(dead_code)]
pub(super) fn empty_rpc_for_test(id: &str, method: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "id": id,
        "method": method,
        "params": {},
    }))
    .expect("serialize")
}

/// Whether `device_id` has lost active standing in the in-process deny list or
/// persisted security store (including out-of-process CLI revocation).
///
/// Only returns `true` on an affirmative revocation/inactive status; transient
/// store errors and synthetic tests without a security store return `false`.
fn device_standing_revoked(state: &SharedState, device_id: &str) -> bool {
    if state.deny_list.is_revoked_in_any_tenant(device_id) {
        return true;
    }
    let Some(security) = security_store() else {
        return false;
    };
    let multi_tenant =
        crate::deployment::deployment_mode() == crate::deployment::DeploymentMode::MultiTenant;
    let active = if multi_tenant {
        security.unambiguous_device_tenant(device_id)
    } else {
        security.active_device_tenant(device_id)
    };
    matches!(active, Ok(None))
}

/// The event audience of a paired device on a data channel: the same
/// decision `/ws/events` makes (`host_surface_gate::events_audience`), with the
/// device's tenant resolved the way inbound RPCs resolve it. `Err` carries the
/// refusal's HTTP status.
async fn rtc_events_audience(device_id: &str) -> Result<crate::host_surface_gate::EventsAudience, u16> {
    match rtc_device_principal(device_id)? {
        Some(principal) => crate::host_surface_gate::events_audience(&principal).await.map_err(|problem| problem.status),
        // Synthetic single-user contexts with no security store installed.
        None => Ok(crate::host_surface_gate::EventsAudience::Host),
    }
}

/// The device principal a data channel acts as, with its tenant resolved the
/// way inbound RPCs resolve it.
///
/// When a security store is installed, a device without an active tenant
/// (revoked, suspended, or unknown — including out-of-process CLI revocation)
/// is refused with `Err(403)` on BOTH single-user and multi-tenant Hosts.
/// `Ok(None)` is returned only on single-user Hosts with no security store.
fn rtc_device_principal(device_id: &str) -> Result<Option<DeviceContext>, u16> {
    let multi_tenant = crate::deployment::deployment_mode() == crate::deployment::DeploymentMode::MultiTenant;
    let Some(security) = security_store() else {
        return if multi_tenant { Err(403) } else { Ok(None) };
    };
    let tenant = if multi_tenant {
        security.unambiguous_device_tenant(device_id)
    } else {
        security.active_device_tenant(device_id)
    }
    .map_err(|_| 503u16)?;
    let Some(tenant_id) = tenant else {
        return Err(403);
    };
    Ok(Some(DeviceContext {
        device_id: device_id.to_string(),
        tenant_id,
        scope: "device".to_string(),
        granted_scopes: Vec::new(),
        authorization_capabilities: None,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn watch_test_state() -> SharedState {
        Arc::new(crate::CompanionState {
            secret: parking_lot::RwLock::new(vec![0; 32]),
            deny_list: Arc::new(crate::deny_list::DenyList::new()),
            renderer: None,
            runtime: crate::runtime::unwired(),
            idempotency: Arc::new(crate::idempotency::IdempotencyCache::new()),
            event_bus: crate::event_bus::EventBus::new(),
            sync_bridge: crate::sync_bridge::SyncBridge::new(),
            desktop_messages_bridge: crate::desktop_messages_bridge::DesktopMessagesBridge::new(),
            desktop_writes_bridge: crate::desktop_writes_bridge::DesktopWritesBridge::new(),
            sync_registry: crate::sync_registry::SyncTableRegistry::with_defaults(),
            rate_limiter: crate::rate_limit::RateLimiter::with_defaults(),
            push_tokens: crate::push::PushTokenRegistry::new(),
        })
    }

    struct RestoreSecurityStore(Option<Arc<crate::security_store::SecurityStore>>);

    impl Drop for RestoreSecurityStore {
        fn drop(&mut self) {
            crate::security_store::install_security_store(self.0.take());
        }
    }

    async fn relay_json(receiver: &mut mpsc::Receiver<super::super::carrier::RelayFrame>) -> Value {
        let frame = tokio::time::timeout(std::time::Duration::from_secs(2), receiver.recv())
            .await
            .expect("dispatcher must answer before the test deadline")
            .expect("relay remains open");
        let super::super::carrier::RelayFrame::Text(bytes) = frame else {
            panic!("control and event frames must use text");
        };
        serde_json::from_slice(&bytes).expect("small relay frames are unchunked JSON")
    }

    fn answer_of(id: &str, body: String) -> ResponseFrame {
        ResponseFrame {
            id: id.into(),
            ok: true,
            result: Some(Value::String(body)),
            error: None,
        }
    }

    #[tokio::test]
    async fn an_answer_too_large_for_one_message_travels_as_the_offered_resource() {
        use super::super::carrier::RelayFrame;
        use super::super::datachannel_framing::BINARY_RESOURCE_HEADER_BYTES;
        let (outbound, mut received) = mpsc::channel(4_096);
        let carrier = DataCarrier::with_relay(outbound);
        let resource = uuid::Uuid::new_v4().to_string();
        // Three bytes a character: the limit is on bytes, not on length.
        let body = "\u{4e2d}".repeat(400_000);
        let sent = send_response(&carrier, answer_of("rpc-1", body.clone()), Some(&resource)).await;
        assert_eq!(sent, Ok(Answered::InFull));

        let start = relay_json(&mut received).await;
        assert_eq!(start["kind"], "binary-resource-start");
        assert_eq!(start["id"], resource);
        assert_eq!(start["mediaType"], "application/json");
        let mut bytes = Vec::new();
        let mut chunks = 0;
        while let Ok(frame) = received.try_recv() {
            let RelayFrame::Binary(frame) = frame else {
                panic!("the resource is raw chunks only")
            };
            bytes.extend_from_slice(&frame[BINARY_RESOURCE_HEADER_BYTES..]);
            chunks += 1;
        }
        assert_eq!(start["totalChunks"], chunks);
        assert_eq!(start["totalBytes"], bytes.len());
        let answer: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(answer["id"], "rpc-1");
        assert_eq!(answer["ok"], true);
        assert_eq!(answer["result"], body);
    }

    #[tokio::test]
    async fn an_answer_nobody_can_take_is_refused_instead_of_dropped() {
        let too_large = MAX_MESSAGE_BYTES + 1;
        for (offered, size) in [
            (None, too_large),
            (Some("not-a-uuid".to_string()), too_large),
            (
                Some(uuid::Uuid::new_v4().to_string()),
                MAX_BINARY_RESOURCE_BYTES + 1,
            ),
        ] {
            let (outbound, mut received) = mpsc::channel(8);
            let carrier = DataCarrier::with_relay(outbound);
            let sent = send_response(
                &carrier,
                answer_of("rpc-2", "x".repeat(size)),
                offered.as_deref(),
            )
            .await;
            assert_eq!(sent, Ok(Answered::TooLarge));
            let answer = relay_json(&mut received).await;
            assert_eq!(answer["id"], "rpc-2");
            assert_eq!(answer["ok"], false);
            assert_eq!(answer["error"]["code"], "response_too_large");
            assert_eq!(answer["error"]["retryable"], false);
            assert_eq!(answer["error"]["details"]["limitBytes"], MAX_MESSAGE_BYTES);
            assert!(received.try_recv().is_err());
        }
    }

    #[tokio::test]
    async fn an_answer_that_fits_stays_one_message() {
        let (outbound, mut received) = mpsc::channel(8);
        let carrier = DataCarrier::with_relay(outbound);
        let resource = uuid::Uuid::new_v4().to_string();
        let sent = send_response(&carrier, answer_of("rpc-3", "ok".into()), Some(&resource)).await;
        assert_eq!(sent, Ok(Answered::InFull));
        assert_eq!(relay_json(&mut received).await["result"], "ok");
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn event_watch_barrier_replays_then_delivers_live_wildcards_once() {
        let _guard = crate::security_store::test_guard();
        let _restore = RestoreSecurityStore(security_store());
        crate::security_store::install_security_store(None);
        let state = watch_test_state();
        let bus = state.event_bus.clone();
        let cursor = bus
            .publish("claude://message".into(), json!({"old": true}))
            .seq;
        let first = bus.publish(
            "connectors://onebot/alpha/event".into(),
            json!({"index": 1}),
        );
        bus.publish("claude://message".into(), json!({"excluded": "replay"}));
        let second = bus.publish("connectors://onebot/beta/event".into(), json!({"index": 2}));
        // A one-frame carrier queue holds replay behind the ready marker, so
        // live publication below interleaves with replay transmission.
        let (outbound, mut received) = mpsc::channel(1);
        let carrier = DataCarrier::with_relay(outbound);
        let (inbound, commands) = mpsc::channel(8);
        inbound
            .send(
                serde_json::to_vec(&json!({
                    "kind": "watch",
                    "channels": ["connectors://*"],
                    "since": cursor,
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        let dispatcher = tokio::spawn(run(carrier, commands, state, "watch-device".into()));
        let ready = relay_json(&mut received).await;
        assert_eq!(ready["kind"], "event-watch-ready");
        assert_eq!(ready["cursor"], cursor);
        assert_eq!(ready["channels"], json!(["connectors://*"]));
        assert_eq!(ready["rejected"], json!([]));
        let third = bus.publish(
            "connectors://onebot/alpha/event".into(),
            json!({"index": 3}),
        );
        bus.publish("claude://message".into(), json!({"excluded": "live"}));
        bus.publish(
            "connectors://lark-oauth/callback".into(),
            json!({"secret": "service-only"}),
        );
        bus.publish(
            "connectors://onebot/alpha/event".into(),
            json!({
                "remoteExecutionContext": {"originDeviceId": "another-device"},
            }),
        );
        let fourth = bus.publish("connectors://onebot/done/event".into(), json!({"index": 4}));
        let mut events = Vec::new();
        while events
            .last()
            .and_then(|frame: &Value| frame["seq"].as_u64())
            != Some(fourth.seq)
        {
            let frame = relay_json(&mut received).await;
            match frame["kind"].as_str() {
                Some("event") => events.push(frame),
                Some("event-batch") => {
                    events.extend(frame["frames"].as_array().unwrap().iter().cloned())
                }
                other => panic!("unexpected post-barrier frame: {other:?}"),
            }
        }
        assert_eq!(
            events
                .iter()
                .map(|frame| frame["seq"].as_u64().unwrap())
                .collect::<Vec<_>>(),
            vec![first.seq, second.seq, third.seq, fourth.seq]
        );
        assert_eq!(
            events
                .iter()
                .map(|frame| frame["payload"]["index"].as_u64().unwrap())
                .collect::<Vec<_>>(),
            vec![1, 2, 3, 4]
        );
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), received.recv())
                .await
                .is_err(),
            "excluded, duplicate, and foreign-device frames must not follow the stream"
        );
        drop(inbound);
        tokio::time::timeout(std::time::Duration::from_secs(2), dispatcher)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn resume_replays_in_order_behind_its_barrier_and_never_resends_the_pending_batch_first() {
        let _guard = crate::security_store::test_guard();
        let _restore = RestoreSecurityStore(security_store());
        crate::security_store::install_security_store(None);
        let state = watch_test_state();
        let bus = state.event_bus.clone();
        let cursor = bus.publish("claude://message".into(), json!({"index": 0})).seq;
        let missed = bus.publish("claude://message".into(), json!({"index": 1}));
        let (outbound, mut received) = mpsc::channel(32);
        let carrier = DataCarrier::with_relay(outbound);
        let (inbound, commands) = mpsc::channel(8);
        let dispatcher = tokio::spawn(run(carrier, commands, state, "resume-device".into()));
        // The answer proves the dispatcher is live, so the next frame lands in
        // its open batch window instead of in a later subscription.
        inbound
            .send(serde_json::to_vec(&json!({"kind": "event-subscribe", "mode": "add", "channels": []})).unwrap())
            .await
            .unwrap();
        assert_eq!(relay_json(&mut received).await["kind"], "event-subscribed");
        let live = bus.publish("claude://message".into(), json!({"index": 2}));
        inbound
            .send(serde_json::to_vec(&json!({"kind": "event-resume", "since": cursor, "barrier": "r1"})).unwrap())
            .await
            .unwrap();
        let mut order = Vec::new();
        let mut resumed = false;
        while order.last() != Some(&live.seq) || !resumed {
            let frame = relay_json(&mut received).await;
            match frame["kind"].as_str() {
                Some("event-resumed") => {
                    assert_eq!(frame["barrier"], "r1");
                    // Whatever came earlier is what the peer drops.
                    order.clear();
                    resumed = true;
                }
                Some("event") => order.push(frame["seq"].as_u64().unwrap()),
                Some("event-batch") => order.extend(
                    frame["frames"].as_array().unwrap().iter().map(|frame| frame["seq"].as_u64().unwrap()),
                ),
                other => panic!("unexpected frame: {other:?}"),
            }
        }
        assert_eq!(order, vec![missed.seq, live.seq]);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), received.recv())
                .await
                .is_err(),
            "the pending live batch must not follow the replay either"
        );
        drop(inbound);
        tokio::time::timeout(std::time::Duration::from_secs(2), dispatcher)
            .await
            .unwrap()
            .unwrap();
    }

    fn register_operation_device(store: &crate::security_store::SecurityStore, device: &str) {
        let challenge = store.issue_challenge("relay-tenant", 100, 60).unwrap();
        let invitation = store
            .create_owner_invitation("relay-tenant", "local-trust-root", 100, 60)
            .unwrap();
        store
            .register_owner_device(
                "relay-tenant",
                &invitation,
                &challenge.id,
                &challenge.nonce,
                device,
                "Relay test",
                "pem",
                &format!("thumb-{device}"),
                101,
            )
            .unwrap();
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn operation_get_handler_returns_owned_receipts_and_rejects_invalid_or_foreign_reads() {
        use crate::security_store::{IdempotencyDecision, OrgReceiptScope, SecurityStore};
        let _guard = crate::security_store::test_guard();
        let _restore = RestoreSecurityStore(security_store());
        let ledger = SecurityStore::in_memory().unwrap();
        register_operation_device(&ledger, "relay-owner");
        register_operation_device(&ledger, "relay-other");
        crate::security_store::install_security_store(Some(ledger.clone()));
        let begin = |key: &str| {
            let IdempotencyDecision::Started { operation_id } = ledger
                .begin_idempotent_operation("relay-tenant", "relay-owner", "host", key, "hash", 100)
                .unwrap()
            else {
                panic!("new operation");
            };
            operation_id
        };
        let operation = begin("owned-key");
        let state = watch_test_state();
        let (outbound, mut received) = mpsc::channel(8);
        let carrier = DataCarrier::with_relay(outbound);
        let request = |method: &str, operation_id: &str| {
            serde_json::to_vec(&json!({
                "kind": "operation-get", "id": "relay-request", "method": method,
                "params": {"operationId": operation_id}, "protocolVersion": RTC_PROTOCOL_VERSION,
            }))
            .unwrap()
        };
        handle_inbound(
            &carrier,
            request("host.operation.get", &operation),
            &state,
            "relay-owner",
            None,
        )
        .await
        .unwrap();
        let running = relay_json(&mut received).await;
        assert_eq!(running["id"], "relay-request");
        assert_eq!(running["ok"], true);
        assert_eq!(running["result"]["id"], operation);
        assert_eq!(running["result"]["done"], false);
        ledger
            .complete_idempotent_operation(
                "relay-tenant",
                "relay-owner",
                "owned-key",
                r#"{"result":{"answer":42}}"#,
                true,
                102,
            )
            .unwrap();
        handle_inbound(
            &carrier,
            request("host.operation.get", &operation),
            &state,
            "relay-owner",
            None,
        )
        .await
        .unwrap();
        let completed = relay_json(&mut received).await;
        assert_eq!(completed["ok"], true);
        assert_eq!(completed["result"]["done"], true);
        assert_eq!(completed["result"]["result"], json!({"answer": 42}));
        for (method, id, device, code) in [
            (
                "host.operation.get",
                "not-a-uuid",
                "relay-owner",
                "invalid_operation_id",
            ),
            (
                "session_delete",
                operation.as_str(),
                "relay-owner",
                "invalid_operation_id",
            ),
            (
                "host.operation.get",
                operation.as_str(),
                "relay-other",
                "operation_not_found",
            ),
        ] {
            handle_inbound(&carrier, request(method, id), &state, device, None)
                .await
                .unwrap();
            let refused = relay_json(&mut received).await;
            assert_eq!(refused["id"], "relay-request");
            assert_eq!(refused["ok"], false);
            assert_eq!(refused["error"]["code"], code);
            assert!(refused.get("result").is_none());
        }
        let person = crate::person_partition::PersonReceiptScope {
            local_account_id: crate::person_partition::PersonPartition::new(
                "org_relay".into(),
                "usr_relay".into(),
            )
            .local_account_id,
            data_generation: uuid::Uuid::new_v4().to_string(),
        };
        let person_operation = begin(&person.key("person-key"));
        let org_operation = begin(&OrgReceiptScope::new("org_relay", "usr_relay").key("org-key"));
        for id in [person_operation, org_operation] {
            handle_inbound(
                &carrier,
                request("host.operation.get", &id),
                &state,
                "relay-owner",
                None,
            )
            .await
            .unwrap();
            let refused = relay_json(&mut received).await;
            assert_eq!(
                refused["ok"], false,
                "a device must not inherit historical person/org authority"
            );
            assert!(refused.get("result").is_none());
        }
    }

    #[test]
    fn main_and_relay_dispatcher_gate_before_starting_the_event_or_rpc_pump() {
        let source = include_str!("dispatch.rs");
        let spawn = source.split("pub fn spawn(").nth(1).unwrap().split("async fn run(").next().unwrap();
        assert!(spawn.find("authorize_datachannel(").unwrap() < spawn.find("run(carrier,").unwrap());
        assert!(spawn.contains("carrier.set_relay_open(false)"));
        assert!(spawn.contains("carrier.detach_peer()"));
    }

    /// A caller that loses the data channel asks again over HTTP, and the other
    /// way round, so both read one document for a command that still runs.
    #[tokio::test]
    async fn a_running_command_is_answered_with_the_operation_document_of_http() {
        let (started, release) = (
            Arc::new(tokio::sync::Notify::new()),
            Arc::new(tokio::sync::Notify::new()),
        );
        let host = {
            let (started, release) = (started.clone(), release.clone());
            crate::remote_execution::test_support::ScriptedHost::new(move |_, _, _| {
                let (started, release) = (started.clone(), release.clone());
                Box::pin(async move {
                    started.notify_one();
                    release.notified().await;
                    Ok(Value::Null)
                })
            })
        };
        register_operation_device(&host.store, "relay-owner");
        let (outbound, mut received) = mpsc::channel(8);
        let carrier = DataCarrier::with_relay(outbound);
        let frame = serde_json::to_vec(&json!({
            "id": "relay-request",
            "method": "agent_interrupt",
            "params": { "session_id": "s-1" },
            "idempotencyKey": uuid::Uuid::new_v4().to_string(),
            "protocolVersion": RTC_PROTOCOL_VERSION,
        }))
        .unwrap();
        let first = tokio::spawn({
            let (carrier, frame, state) = (carrier.clone(), frame.clone(), host.state.clone());
            async move { handle_inbound(&carrier, frame, &state, "relay-owner", None).await }
        });
        started.notified().await;
        handle_inbound(&carrier, frame, &host.state, "relay-owner", None)
            .await
            .unwrap();
        let running = relay_json(&mut received).await;
        let keys = |value: &Value| value.as_object().unwrap().keys().cloned().collect::<Vec<_>>();
        let http = json!(crate::operations::Operation::running("operation", "request"));
        assert_eq!(running["ok"], true, "{running}");
        assert_eq!(running["result"]["done"], false);
        assert_eq!(keys(&running["result"]), keys(&http));
        release.notify_one();
        first.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn a_closed_data_channel_leaves_the_receipt_of_the_mutation_it_started() {
        use crate::remote_execution::{test_support, ExecutionOutcome, ExecutionTransport};
        let (started, release) = (
            Arc::new(tokio::sync::Notify::new()),
            Arc::new(tokio::sync::Notify::new()),
        );
        let host = {
            let (started, release) = (started.clone(), release.clone());
            test_support::ScriptedHost::new(move |_, _, _| {
                let (started, release) = (started.clone(), release.clone());
                Box::pin(async move {
                    started.notify_one();
                    release.notified().await;
                    Ok(Value::Null)
                })
            })
        };
        let request = test_support::interrupt_request(ExecutionTransport::WebRtc);
        let mut queue = RpcWorkQueue::default();
        queue.push(false, {
            let (state, request) = (host.state.clone(), request.clone());
            Box::pin(async move {
                crate::remote_execution::execute(&state, request)
                    .await
                    .map(drop)
                    .map_err(|problem| problem.detail)
            })
        });
        started.notified().await;
        drop(queue);
        release.notify_one();
        let outcome = test_support::settled(&host.state, &request).await.unwrap();
        assert!(matches!(outcome, ExecutionOutcome::Completed { replayed: true, .. }));
    }

    #[tokio::test]
    async fn slow_mutation_does_not_block_reads_and_mutations_keep_order() {
        let mut queue = RpcWorkQueue::default();
        let (release, gate) = tokio::sync::oneshot::channel();
        let completed = Arc::new(parking_lot::Mutex::new(Vec::new()));
        let first = completed.clone();
        queue.push(
            false,
            Box::pin(async move {
                let _ = gate.await;
                first.lock().push("first write");
                Ok(())
            }),
        );
        let second = completed.clone();
        queue.push(
            false,
            Box::pin(async move {
                second.lock().push("second write");
                Ok(())
            }),
        );
        let read = completed.clone();
        queue.push(
            true,
            Box::pin(async move {
                read.lock().push("read");
                Ok(())
            }),
        );
        tokio::time::timeout(std::time::Duration::from_secs(1), queue.complete_next())
            .await
            .expect("read cannot wait for slow mutation")
            .unwrap()
            .unwrap();
        assert_eq!(*completed.lock(), vec!["read"]);
        release.send(()).unwrap();
        queue.complete_next().await.unwrap().unwrap();
        queue.complete_next().await.unwrap().unwrap();
        assert_eq!(
            *completed.lock(),
            vec!["read", "first write", "second write"]
        );
    }

    #[tokio::test]
    async fn rpc_queue_bounds_parallel_reads_and_aborts_on_drop() {
        let mut queue = RpcWorkQueue::default();
        let live = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        struct Running(Arc<std::sync::atomic::AtomicUsize>);
        impl Drop for Running {
            fn drop(&mut self) {
                self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            }
        }
        for _ in 0..MAX_QUEUED_RPCS {
            let live = live.clone();
            queue.push(
                true,
                Box::pin(async move {
                    live.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let _running = Running(live);
                    std::future::pending().await
                }),
            );
        }
        tokio::task::yield_now().await;
        assert!(queue.is_full());
        assert_eq!(
            live.load(std::sync::atomic::Ordering::SeqCst),
            MAX_PARALLEL_READS
        );
        drop(queue);
        tokio::task::yield_now().await;
        assert_eq!(live.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn panicked_mutation_releases_its_ordering_slot() {
        let mut queue = RpcWorkQueue::default();
        queue.push(false, Box::pin(async { panic!("test worker panic") }));
        queue.push(false, Box::pin(async { Ok(()) }));
        assert!(queue.complete_next().await.unwrap().is_err());
        assert!(queue.complete_next().await.unwrap().is_ok());
    }

    #[test]
    fn binary_reads_have_independent_transfer_quota() {
        let limiter = crate::rate_limit::RateLimiter::with_defaults();
        for _ in 0..10 {
            let _ = limiter.check("media-reader");
        }
        assert!(matches!(
            limiter.check("media-reader"),
            crate::rate_limit::RateLimitDecision::Reject { .. }
        ));
        for _ in 0..32 {
            assert!(matches!(
                limiter.check_class(
                    "media-reader",
                    crate::rate_limit::RequestClass::MediaTransfer
                ),
                crate::rate_limit::RateLimitDecision::Accept
            ));
        }
        assert!(inbound_allows_parallel(br#"{"kind":"binary-resource"}"#));
        assert!(!inbound_allows_parallel(br#"{"method":"unknown-write"}"#));
    }

    #[test]
    fn response_frame_serializes_ok() {
        let frame = OutboundFrame::Response(ResponseFrame {
            id: "rpc-1".into(),
            ok: true,
            result: Some(json!({"value": 42})),
            error: None,
        });
        let text = serde_json::to_string(&frame).unwrap();
        assert!(text.contains(r#""id":"rpc-1""#));
        assert!(text.contains(r#""ok":true"#));
        assert!(text.contains(r#""value":42"#));
        // The serializer omits `error` because of skip_serializing_if.
        assert!(!text.contains(r#""error""#));
    }

    #[test]
    fn response_frame_serializes_err() {
        let frame = OutboundFrame::Response(ResponseFrame {
            id: "rpc-2".into(),
            ok: false,
            result: None,
            error: Some(ErrorBody::simple("unknown_command", "not exposed")),
        });
        let text = serde_json::to_string(&frame).unwrap();
        assert!(text.contains(r#""ok":false"#));
        assert!(text.contains(r#""code":"unknown_command""#));
        assert!(text.contains(r#""message":"not exposed""#));
        assert!(!text.contains(r#""result""#));
    }

    #[test]
    fn error_body_from_problem_preserves_adr_0175_retry_and_backoff_fields() {
        let problem = cognia_problem::Problem::new(503, "server_draining", "server is draining")
            .retryable(true)
            .with_detail_field("retryAfterSeconds", 15);
        let body = ErrorBody::from_problem(problem);
        let serialized = serde_json::to_value(&body).unwrap();
        assert_eq!(serialized["code"], "server_draining");
        assert_eq!(serialized["message"], "server is draining");
        assert_eq!(serialized["retryable"], true);
        assert_eq!(serialized["retryAfterMs"], 15_000);
        assert!(serialized["requestId"].as_str().is_some());
        assert_eq!(serialized["details"]["retryAfterSeconds"], 15);
    }

    #[test]
    fn event_frame_serializes_with_kind_discriminator() {
        let frame = OutboundFrame::Event(EventOutbound {
            kind: "event",
            event: "claude://session-event".into(),
            seq: 7,
            payload: json!({"a": 1}),
        });
        let text = serde_json::to_string(&frame).unwrap();
        assert!(text.contains(r#""kind":"event""#));
        assert!(text.contains(r#""event":"claude://session-event""#));
        assert!(text.contains(r#""seq":7"#));
    }

    /// ADR-0127 §2: a batch of one stays a plain `event`; two or more become
    /// `event-batch` whose inner frames keep the per-frame shape.
    #[test]
    fn outbound_for_batch_keeps_single_frames_plain_and_envelopes_runs() {
        let mk = |seq: u64| EventFrame {
            event_type: "claude://message".into(),
            seq,
            payload: json!({ "seq": seq }),
            ts_ms: 0,
            target_device_id: None,
            partition_account_id: None,
        };
        assert!(outbound_for_batch(vec![]).is_none());

        let one = serde_json::to_value(outbound_for_batch(vec![mk(3)]).unwrap()).unwrap();
        assert_eq!(one["kind"], "event");
        assert_eq!(one["seq"], 3);

        let many =
            serde_json::to_value(outbound_for_batch(vec![mk(3), mk(4), mk(6)]).unwrap()).unwrap();
        assert_eq!(many["kind"], "event-batch");
        assert_eq!(many["event"], "claude://message");
        assert_eq!(many["seq_from"], 3);
        assert_eq!(many["seq_to"], 6);
        let frames = many["frames"].as_array().unwrap();
        assert_eq!(frames.len(), 3);
        assert_eq!(frames[0]["kind"], "event");
        assert_eq!(frames[2]["seq"], 6);
        assert_eq!(frames[2]["payload"]["seq"], 6);
    }

    #[test]
    fn inbound_rpc_parses() {
        let raw =
            br#"{"id":"r1","method":"session_list","params":{"limit":50},"protocolVersion":2}"#;
        let rpc: InboundRpc = serde_json::from_slice(raw).unwrap();
        assert_eq!(rpc.id, "r1");
        assert_eq!(rpc.method, "session_list");
        assert_eq!(rpc.idempotency_key, None);
        assert_eq!(rpc.params["limit"], 50);
    }

    #[test]
    fn a_frame_from_another_protocol_version_is_refused() {
        // The version is not decoration: a client using an unsupported protocol version reaching the host must be
        // told so rather than having its params interpreted under the wrong
        // contract. Only the parse was covered before.
        let frame = protocol_version_reject(1, "r1").expect("v1 must be refused");
        let OutboundFrame::Response(body) = frame else {
            panic!("expected a response frame");
        };
        assert_eq!(body.id, "r1");
        assert!(!body.ok);
        assert_eq!(
            body.error.as_ref().map(|e| e.code.as_str()),
            Some("unsupported_protocol")
        );
    }

    #[test]
    fn the_supported_protocol_version_passes_the_gate() {
        assert!(protocol_version_reject(RTC_PROTOCOL_VERSION, "r1").is_none());
    }

    #[test]
    fn an_rpc_frame_carries_its_trace_context_into_the_execution_request() {
        let principal = || DeviceContext {
            device_id: "dev-1".to_string(),
            tenant_id: "tnt_alpha".to_string(),
            scope: "device".to_string(),
            granted_scopes: Vec::new(),
            authorization_capabilities: None,
        };
        let traced = br#"{"id":"r1","method":"agent_send","params":{},"traceparent":"00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01","protocolVersion":2}"#;
        let rpc: InboundRpc = serde_json::from_slice(traced).unwrap();
        let request = rpc_execution_request(rpc, principal());
        assert_eq!(request.request_id, "r1");
        assert_eq!(
            request.traceparent.as_deref(),
            Some("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")
        );

        // An older client omits the field; a malformed one is not a parent.
        for raw in [
            &br#"{"id":"r2","method":"agent_send","params":{},"protocolVersion":2}"#[..],
            &br#"{"id":"r3","method":"agent_send","params":{},"traceparent":"garbage","protocolVersion":2}"#[..],
        ] {
            let rpc: InboundRpc = serde_json::from_slice(raw).unwrap();
            assert_eq!(rpc_execution_request(rpc, principal()).traceparent, None);
        }
    }

    #[test]
    fn inbound_rpc_accepts_optional_idempotency_key() {
        let raw = br#"{"id":"r1","method":"agent_send","params":{},"idempotencyKey":"uuid","protocolVersion":2}"#;
        let rpc: InboundRpc = serde_json::from_slice(raw).unwrap();
        assert_eq!(rpc.idempotency_key.as_deref(), Some("uuid"));
        assert_eq!(rpc.protocol_version, 2);
    }

    // ── Revocation parity on the DataChannel path (P1-1 / C3) ──────────────

    #[test]
    fn revocation_reject_returns_none_for_active_device() {
        let deny = crate::deny_list::DenyList::new();
        assert!(revocation_reject(&deny, "active-device", "req-1").is_none());
    }

    #[test]
    fn revocation_reject_builds_error_frame_for_revoked_device() {
        let deny = crate::deny_list::DenyList::new();
        deny.revoke("tnt_alpha", "revoked-device");
        let frame = revocation_reject(&deny, "revoked-device", "req-2")
            .expect("a revoked device must be rejected on the DataChannel path too");
        let text = serde_json::to_string(&frame).unwrap();
        assert!(text.contains(r#""id":"req-2""#));
        assert!(text.contains(r#""ok":false"#));
        assert!(text.contains(r#""code":"device_revoked""#));
    }

    #[test]
    fn operation_observation_is_a_read_control_frame() {
        assert!(inbound_allows_parallel(br#"{"kind":"operation-get","method":"host.operation.get","params":{"operationId":"00000000-0000-4000-8000-000000000001"}}"#));
        assert!(inbound_allows_parallel(br#"{"kind":"catalog-get","method":"host.catalog.get","params":{"cursor":0}}"#));
    }

    #[tokio::test]
    async fn lsp_callback_responses_can_complete_a_running_mutation() {
        let response = br#"{"method":"lsp_host_request","params":{"method":"lsp:serverResponse","payloadJson":"{}"}}"#;
        assert!(inbound_allows_parallel(response));
        assert!(!inbound_allows_parallel(
            br#"{"method":"lsp_host_request","params":{"method":"lsp:start","payloadJson":"{}"}}"#
        ));
        let mut queue = RpcWorkQueue::default();
        let (reply, pending) = tokio::sync::oneshot::channel();
        queue.push(false, Box::pin(async move {
            pending.await.map_err(|error| error.to_string())
        }));
        queue.push(inbound_allows_parallel(response), Box::pin(async move {
            reply.send(()).map_err(|_| "request was dropped".to_owned())
        }));
        for _ in 0..2 {
            tokio::time::timeout(std::time::Duration::from_secs(1), queue.complete_next())
                .await.expect("callback must release the in-flight mutation")
                .expect("queued job").expect("fixture job succeeded");
        }
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn cli_revocation_in_single_user_mode_denies_audience_and_closes_live_stream_with_zero_new_events() {
        use crate::security_store::SecurityStore;
        let _guard = crate::security_store::test_guard();
        let _restore = RestoreSecurityStore(security_store());
        let ledger = SecurityStore::in_memory().unwrap();
        register_operation_device(&ledger, "cli-revoked-device");
        crate::security_store::install_security_store(Some(ledger.clone()));

        assert_eq!(
            rtc_events_audience("cli-revoked-device").await,
            Ok(crate::host_surface_gate::EventsAudience::Host)
        );

        let state = watch_test_state();
        let bus = state.event_bus.clone();
        let (outbound, mut received) = mpsc::channel(8);
        let carrier = DataCarrier::with_relay(outbound);
        let (inbound, commands) = mpsc::channel(8);
        inbound
            .send(
                serde_json::to_vec(&json!({
                    "kind": "watch",
                    "channels": ["connectors://*"],
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        let dispatcher = tokio::spawn(run(
            carrier,
            commands,
            state,
            "cli-revoked-device".into(),
        ));
        let ready = relay_json(&mut received).await;
        assert_eq!(ready["kind"], "event-watch-ready");

        // Simulate out-of-process CLI revocation: directly revoke in SQLite
        // without notifying in-process `standing::authority().closures()` or `deny_list`.
        ledger
            .revoke_device("relay-tenant", "local-cli-trust-root", "cli-revoked-device", true, 200)
            .unwrap();

        // Audience and principal resolution must refuse with 403 instead of falling back to Host.
        assert_eq!(rtc_device_principal("cli-revoked-device").unwrap_err(), 403);
        assert_eq!(rtc_events_audience("cli-revoked-device").await.unwrap_err(), 403);

        // Publish a fresh Host event after revocation; the revoked channel must
        // deliver ZERO post-revocation events and close immediately.
        bus.publish(
            "connectors://onebot/secret/event".into(),
            json!({"secret": "must-not-deliver"}),
        );
        let next = tokio::time::timeout(std::time::Duration::from_secs(2), received.recv())
            .await
            .expect("revoked relay stream must close promptly");
        assert!(
            next.is_none(),
            "revoked device must receive zero post-revocation frames, got {next:?}"
        );
        tokio::time::timeout(std::time::Duration::from_secs(2), dispatcher)
            .await
            .unwrap()
            .unwrap();
    }
}
