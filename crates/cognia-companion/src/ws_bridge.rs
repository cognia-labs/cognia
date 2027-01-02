//! Bridge WebSocket — `GET /internal/bridge` (ADR-0059, protocol v3).
//!
//! The headless Node brain connects here and becomes the data plane: the
//! companion bridges (`sync_bridge`, `desktop_messages_bridge`,
//! `desktop_writes_bridge`, and the MCP orchestration proxy) emit request
//! frames through [`SocketBridgeTransport`] instead of a Tauri `AppHandle`,
//! and the brain answers with `respond` frames that route back into the same
//! `resolve()` machinery the desktop WebView uses.
//!
//! This channel carries ONLY host-local bridge request/respond plus
//! lifecycle frames (`hello`/`hello_ack`/`ping`/`pong`/`token_refresh`).
//! All other server→brain events (`claude://message`, `a2ui://dispatch`,
//! `external-agent://*`, `connectors://webhook/<id>`) ride the existing
//! `/ws/events` via `EventBus::publish`.
//!
//! # Wire protocol (v1) — golden fixtures
//!
//! The frame shapes are frozen in `cli/src/serve/fixtures/bridge-frames.json`,
//! asserted byte-for-byte by both this module's tests (`include_str!`) and the
//! TS side (`cli/src/serve/protocol.test.ts`). Sync event payloads are
//! snake_case; messages/writes payloads are camelCase — byte-identical to the
//! desktop Tauri event payloads. Respond payloads are the Tauri
//! response-command args verbatim (camelCase `requestId`).
//!
//! # Connection lifecycle
//!
//! 1. The brain connects with its **service-scope** JWT (loopback-only,
//!    enforced by `require_service_jwt`); this handler additionally rejects
//!    non-service scopes before the upgrade.
//! 2. The brain must send `hello` within [`HELLO_TIMEOUT`]; the server
//!    validates `protocol == 1` and the account, replies `hello_ack`, and
//!    installs the connection as the process-wide socket bridge.
//! 3. Single-connection policy: a new brain connection replaces the old one
//!    (the old socket is closed). Disconnect clears the slot so pending
//!    bridge requests fail fast on their next emit.
//! 4. The server pings every [`HEARTBEAT_SECS`]; the brain's pongs carry an
//!    RSS gauge (`rssBytes`) surfaced to healthz/metrics.
//!
//! Storage follows the module-global-static idiom of `TLS_FINGERPRINT` /
//! `ADVERTISED_PORT` — a
//! `CompanionState` field would force-thread through its many constructors.

use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::Arc;
use std::collections::HashMap;

use axum::{
    extract::{
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
        State,
    },
    response::Response,
};
use futures_util::{
    stream::{SplitSink, SplitStream},
    Sink, SinkExt as _, StreamExt as _,
};
use once_cell::sync::Lazy;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{mpsc, watch, Notify, OwnedSemaphorePermit, Semaphore};
use tokio::time::{interval, Duration, Instant};

use super::bridge_transport::{BridgeRequestGuard, BridgeTransport};
use super::middleware::DeviceContext;
use super::SharedState;

// ---------------------------------------------------------------------------
// Protocol constants
// ---------------------------------------------------------------------------

/// Bridge protocol version. Bumped only on breaking frame-shape changes;
/// mismatches close the socket with code 1002.
pub const BRIDGE_PROTOCOL_VERSION: u32 = 3;

/// How long the server waits for the brain's `hello` before closing 1002.
#[cfg(not(any(test, feature = "test-support")))]
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(any(test, feature = "test-support"))]
const HELLO_TIMEOUT: Duration = Duration::from_millis(400);

/// Interval between server-sent protocol pings.
const HEARTBEAT_SECS: u64 = 25;
/// Heartbeats in a row a brain may leave unanswered (75 s) before the server
/// closes its connection and tells its supervisor to kill it (ADR-0260 §5). A
/// brain whose event loop is blocked answers nothing at all.
pub const MISSED_PONG_LIMIT: u32 = 3;

/// How long a close frame may wait on a peer that has stopped reading.
const CLOSE_SEND_TIMEOUT: Duration = Duration::from_secs(5);

/// Upper bound on a single bridge frame. `respond` frames carry whole table
/// deltas (`sync_pull` of a large messages table), so this is far larger than
/// the events-WS cap. The route is service-scope + loopback-only, so the DoS
/// surface is the co-located brain process, not the network.
const MAX_BRIDGE_FRAME_BYTES: usize = 64 * 1024 * 1024;
const MAX_BRIDGE_QUEUE_FRAMES: usize = 64;
const MAX_BRIDGE_QUEUE_BYTES: usize = 64 * 1024 * 1024;
const MAX_BRIDGE_IN_FLIGHT: usize = 128;

/// WS close code for protocol errors (RFC 6455 §7.4.1).
const CLOSE_PROTOCOL_ERROR: u16 = 1002;

/// WS close code for policy violations (account mismatch).
const CLOSE_POLICY_VIOLATION: u16 = 1008;

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

/// One bridge WS frame. Tag values and field names are the wire contract —
/// see the golden fixtures. Unknown `type` tags fail to parse and are
/// logged + ignored by the socket loop, per the contract.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum BridgeFrame {
    /// brain → server, first frame after connect.
    Hello {
        v: u32,
        role: String,
        #[serde(rename = "brainVersion")]
        brain_version: String,
        protocol: u32,
        #[serde(rename = "accountId")]
        local_account_id: String,
        #[serde(default)]
        capabilities: Vec<String>,
        /// Empty when the brain sent none, so that it is refused and told so
        /// rather than left to time out.
        #[serde(default, rename = "executionHash")]
        execution_hash: String,
        #[serde(rename = "contractVersion")]
        contract_version: u32,
    },
    /// server → brain, reply to a valid `hello`.
    HelloAck {
        v: u32,
        #[serde(rename = "serverVersion")]
        server_version: String,
        protocol: u32,
        #[serde(rename = "accountId")]
        local_account_id: String,
        #[serde(rename = "executionHash")]
        execution_hash: String,
        #[serde(rename = "contractVersion")]
        contract_version: u32,
    },
    /// server → brain, instead of `hello_ack`, when the server will not take
    /// this brain: its bridge protocol or its Headless contract differs from
    /// the server's. The socket closes right after. A brain that reads it
    /// stops and reports the mismatch instead of reconnecting, because the
    /// next attempt would be refused for the same reason (ADR-0224).
    HelloRefused {
        v: u32,
        /// `protocol_mismatch` or `contract_mismatch`.
        reason: String,
        #[serde(rename = "serverVersion")]
        server_version: String,
        protocol: u32,
        #[serde(rename = "executionHash")]
        execution_hash: String,
        #[serde(rename = "contractVersion")]
        contract_version: u32,
    },
    /// server → brain: a bridge request. `event` is the Tauri channel name;
    /// `payload` is byte-identical to the desktop event payload.
    Event {
        v: u32,
        event: String,
        payload: Value,
    },
    /// brain → server: the response-command args verbatim, routed by
    /// `command` to the matching bridge's `resolve()`.
    Respond {
        v: u32,
        command: String,
        payload: Value,
    },
    /// Keepalive (either direction).
    Ping { v: u32, ts: i64 },
    /// Keepalive reply; the brain's pongs carry its RSS gauge and how many
    /// runs it is executing (ADR-0224: a host updates only when idle).
    Pong {
        v: u32,
        ts: i64,
        #[serde(rename = "rssBytes", default)]
        rss_bytes: u64,
        #[serde(rename = "lastFlushAt", default)]
        last_flush_at: i64,
        #[serde(
            rename = "activeRuns",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        active_runs: Option<u32>,
        /// Headless runtimes that failed to start (ADR-0059); absent when
        /// none did and from the server's own pongs.
        #[serde(
            rename = "failedRuntimes",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        failed_runtimes: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        bootstrapped: Option<bool>,
        #[serde(
            rename = "failedRequiredRuntimes",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        failed_required_runtimes: Option<Vec<String>>,
        #[serde(
            rename = "restartingRequiredRuntimes",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        restarting_required_runtimes: Option<Vec<String>>,
        /// Plugins this start held back (ADR-0260 §6); absent from a brain
        /// started without a startup decision and from the server's pongs.
        #[serde(
            rename = "heldPlugins",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        held_plugins: Option<u64>,
        /// Interrupted work items its boot replay gate holds (ADR-0260 §4).
        #[serde(
            rename = "heldReplays",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        held_replays: Option<u64>,
        /// Work accepted but not started yet; absent until the brain has
        /// counted it and from the server's pongs.
        #[serde(
            rename = "queuedWork",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        queued_work: Option<u32>,
    },
    /// server → brain: a re-minted service token (12h refresh, R8).
    TokenRefresh { v: u32, token: String },
    /// server → brain: an authenticated worker became available.
    WorkerAttach {
        v: u32,
        #[serde(rename = "connectionId")]
        connection_id: String,
        #[serde(rename = "hostRef")]
        host_ref: String,
        manifest: Value,
    },
    /// Bidirectional opaque Agent RPC v2 frame multiplexed by connection id.
    WorkerFrame {
        v: u32,
        #[serde(rename = "connectionId")]
        connection_id: String,
        frame: String,
    },
    /// server → brain: an authenticated worker attachment ended.
    WorkerDetach {
        v: u32,
        #[serde(rename = "connectionId")]
        connection_id: String,
        #[serde(rename = "hostRef")]
        host_ref: String,
        reason: String,
    },
}

// ---------------------------------------------------------------------------
// Socket transport
// ---------------------------------------------------------------------------

/// [`BridgeTransport`] that frames bridge requests onto the connected brain's
/// WebSocket. Created per-connection by the socket handler; the sender half
/// feeds the connection's outgoing pump.
pub struct SocketBridgeTransport {
    tx: mpsc::Sender<QueuedBridgeMessage>,
    conn_id: u64,
    queued_bytes: Arc<Semaphore>,
    in_flight: Arc<Semaphore>,
    disconnected: watch::Sender<bool>,
}

struct QueuedBridgeMessage {
    message: Message,
    _bytes: OwnedSemaphorePermit,
}

impl SocketBridgeTransport {
    fn new(tx: mpsc::Sender<QueuedBridgeMessage>, conn_id: u64) -> Arc<Self> {
        let (disconnected, _) = watch::channel(false);
        Arc::new(Self {
            tx,
            conn_id,
            queued_bytes: Arc::new(Semaphore::new(MAX_BRIDGE_QUEUE_BYTES)),
            in_flight: Arc::new(Semaphore::new(MAX_BRIDGE_IN_FLIGHT)),
            disconnected,
        })
    }

    /// Serialize and enqueue a frame. Fails when the connection is gone.
    fn send_frame(&self, frame: &BridgeFrame) -> Result<(), String> {
        if *self.disconnected.borrow() {
            return Err("brain bridge disconnected".to_string());
        }
        let text = serde_json::to_string(frame)
            .map_err(|e| format!("failed to serialize bridge frame: {e}"))?;
        let byte_count = u32::try_from(text.len())
            .map_err(|_| "brain bridge overloaded: frame exceeds queue budget".to_string())?;
        let bytes = Arc::clone(&self.queued_bytes)
            .try_acquire_many_owned(byte_count)
            .map_err(|_| "brain bridge overloaded: outgoing byte budget exhausted".to_string())?;
        self.tx
            .try_send(QueuedBridgeMessage {
                message: Message::Text(text.into()),
                _bytes: bytes,
            })
            .map_err(|error| match error {
                mpsc::error::TrySendError::Full(_) => {
                    "brain bridge overloaded: outgoing frame queue is full".to_string()
                }
                mpsc::error::TrySendError::Closed(_) => "brain bridge disconnected".to_string(),
            })
    }

    fn mark_disconnected(&self) {
        self.disconnected.send_replace(true);
    }
}

impl BridgeTransport for SocketBridgeTransport {
    fn emit(&self, channel: &str, payload: Value) -> Result<(), String> {
        self.send_frame(&BridgeFrame::Event {
            v: BRIDGE_PROTOCOL_VERSION,
            event: channel.to_string(),
            payload,
        })
    }

    fn reserve_request(&self) -> Result<BridgeRequestGuard, String> {
        if *self.disconnected.borrow() {
            return Err("brain bridge disconnected".to_string());
        }
        let permit = Arc::clone(&self.in_flight)
            .try_acquire_owned()
            .map_err(|_| "brain bridge overloaded: in-flight request limit reached".to_string())?;
        Ok(BridgeRequestGuard::scoped(
            self.disconnected.subscribe(),
            permit,
        ))
    }

    fn kind(&self) -> &'static str {
        "socket"
    }
}

// ---------------------------------------------------------------------------
// Process-global connection slot
// ---------------------------------------------------------------------------

/// Metadata from the brain's `hello`, surfaced to healthz (R8).
#[derive(Debug, Clone, Serialize)]
pub struct BrainHello {
    pub brain_version: String,
    #[serde(rename = "account_id")]
    pub local_account_id: String,
    pub capabilities: Vec<String>,
    pub execution_hash: String,
    pub contract_version: u32,
}

struct PersonBridges {
    writes: Arc<super::desktop_writes_bridge::DesktopWritesBridge>,
    messages: Arc<super::desktop_messages_bridge::DesktopMessagesBridge>,
    sync: Arc<super::sync_bridge::SyncBridge>,
}

struct BridgeSlot {
    runtime_health: BrainRuntimeHealth,
    person: Option<Arc<PersonBridges>>,
    rss_bytes: u64,
    /// This connection's last activity report; `None` until its first pong.
    activity: Option<BrainActivity>,
    /// Monotonic counter incremented each time this slot receives an activity pong.
    activity_seq: u64,
    transport: Arc<SocketBridgeTransport>,
    /// Signals the owning socket task to shut down (single-connection
    /// replacement: the new connection closes the old).
    shutdown: watch::Sender<bool>,
    hello: BrainHello,
    /// Fake bridge ownership is scoped to one state in tests. Real brain
    /// sockets remain process-global and therefore have no owner.
    #[cfg(any(test, feature = "test-support"))]
    test_owner: Option<usize>,
}

static CONN_COUNTER: AtomicU64 = AtomicU64::new(1);
// Unlike READY, this survives a hello immediately followed by disconnect.
static ACCEPTED_BRAIN_GENERATION: AtomicU64 = AtomicU64::new(0);

pub fn accepted_brain_generation() -> u64 {
    ACCEPTED_BRAIN_GENERATION.load(Ordering::SeqCst)
}

static SOCKET_BRIDGE: Lazy<RwLock<HashMap<String, BridgeSlot>>> = Lazy::new(|| RwLock::new(HashMap::new()));

/// Readiness channel — `true` while a brain is connected and helloed.
/// The brain supervisor (R8) uses this as its readiness probe.
static READY: Lazy<(watch::Sender<bool>, watch::Receiver<bool>)> =
    Lazy::new(|| watch::channel(false));

/// Why the server last refused a brain, until a brain is accepted. The
/// supervisor reads it to stop respawning a brain that cannot be accepted,
/// and `/healthz` and `/readyz` report it (ADR-0224).
static BRAIN_REFUSAL: Lazy<RwLock<Option<BrainRefusal>>> = Lazy::new(|| RwLock::new(None));

/// Bumped on every refusal, so the supervisor can wait for one.
static REFUSALS: Lazy<(watch::Sender<u64>, watch::Receiver<u64>)> = Lazy::new(|| watch::channel(0));

/// A brain the server would not take, and both sides of the mismatch.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrainRefusal {
    /// `protocol_mismatch` or `contract_mismatch`.
    pub reason: String,
    pub at_ms: i64,
    pub brain: BridgeIdentity,
    pub server: BridgeIdentity,
}

/// One side's bridge identity, as each side reported it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeIdentity {
    pub version: String,
    pub protocol: u32,
    pub contract_version: u32,
    pub execution_hash: String,
}

/// Why the last brain was refused, while no brain has been accepted since.
pub fn brain_refusal() -> Option<BrainRefusal> {
    BRAIN_REFUSAL.read().clone()
}

/// How often each account's brain left [`MISSED_PONG_LIMIT`] heartbeats in a
/// row unanswered and had its connection closed.
static UNRESPONSIVE: Lazy<watch::Sender<HashMap<String, u64>>> =
    Lazy::new(|| watch::Sender::new(HashMap::new()));

/// One account's unresponsive brain, as its own supervisor waits for it. The
/// supervisor kills the brain: a blocked event loop never reconnects.
pub struct UnresponsiveBrain {
    local_account_id: String,
    seen: u64,
    counts: watch::Receiver<HashMap<String, u64>>,
}

impl UnresponsiveBrain {
    /// Resolves once there are reports since the last one seen. Cancel-safe.
    pub async fn reported(&mut self) {
        loop {
            let count =
                unresponsive_count(&self.counts.borrow_and_update(), &self.local_account_id);
            if count != self.seen {
                self.seen = count;
                return;
            }
            // The sender is a static, so this only ever wakes on a change.
            let _ = self.counts.changed().await;
        }
    }
}

fn unresponsive_count(counts: &HashMap<String, u64>, local_account_id: &str) -> u64 {
    counts.get(local_account_id).copied().unwrap_or(0)
}

/// Watch for reports about `local_account_id`'s brain from now on.
pub fn watch_unresponsive(local_account_id: &str) -> UnresponsiveBrain {
    let mut counts = UNRESPONSIVE.subscribe();
    let seen = unresponsive_count(&counts.borrow_and_update(), local_account_id);
    UnresponsiveBrain {
        local_account_id: local_account_id.to_owned(),
        seen,
        counts,
    }
}

fn record_unresponsive(local_account_id: &str) {
    UNRESPONSIVE.send_modify(|counts| *counts.entry(local_account_id.to_owned()).or_default() += 1);
}

/// Whether the heartbeat that is due finds the brain unresponsive: `missed`
/// counts the pings in a row that got no pong before the next one was due.
fn heartbeat_missed(missed: &mut u32, pong_since_last_ping: bool, pinged_before: bool) -> bool {
    if !pinged_before || pong_since_last_ping {
        *missed = 0;
    } else {
        *missed += 1;
    }
    *missed >= MISSED_PONG_LIMIT
}

/// Wakes on every refusal.
pub fn subscribe_refusals() -> watch::Receiver<u64> {
    REFUSALS.1.clone()
}

fn record_refusal(refusal: BrainRefusal) {
    log::error!(
        "companion-api ws-bridge: refused brain {} ({}): brain protocol {} contract {} execution {}, \
         server {} protocol {} contract {} execution {}",
        refusal.brain.version,
        refusal.reason,
        refusal.brain.protocol,
        refusal.brain.contract_version,
        refusal.brain.execution_hash,
        refusal.server.version,
        refusal.server.protocol,
        refusal.server.contract_version,
        refusal.server.execution_hash,
    );
    *BRAIN_REFUSAL.write() = Some(refusal);
    REFUSALS
        .0
        .send_modify(|count| *count = count.wrapping_add(1));
}

/// Latest RSS gauge from the brain's pong frames (0 = unknown).
static BRAIN_RSS_BYTES: AtomicU64 = AtomicU64::new(0);
static BRAIN_LAST_FLUSH_AT: AtomicI64 = AtomicI64::new(0);
/// Runs the brain reported executing; negative while it has reported none.
static BRAIN_ACTIVE_RUNS: AtomicI64 = AtomicI64::new(-1);
/// When it last reported them (epoch ms).
static BRAIN_ACTIVITY_AT: AtomicI64 = AtomicI64::new(0);
/// Notified whenever any connected brain (operator or person) reports fresh
/// `active_runs` in a pong, or disconnects, so pre-switch idle gates can await
/// a live snapshot instead of trusting a stale cached zero.
static BRAIN_ACTIVITY_NOTIFY: Lazy<Notify> = Lazy::new(Notify::new);
/// What the operator brain's current start holds back, from its pongs
/// (ADR-0260 §6). `None` until a brain started with a decision reports.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrainStartupHolds {
    pub plugins: u64,
    pub replays: u64,
}

static BRAIN_STARTUP_HOLDS: Lazy<parking_lot::Mutex<Option<BrainStartupHolds>>> =
    Lazy::new(|| parking_lot::Mutex::new(None));

static BRAIN_QUEUED_WORK: Lazy<parking_lot::Mutex<Option<u32>>> =
    Lazy::new(|| parking_lot::Mutex::new(None));

/// Work the operator brain had accepted but not started, as its last pong
/// counted it. Kept after a disconnect: it is what waits for the brain's return.
pub fn brain_queued_work() -> Option<u32> {
    *BRAIN_QUEUED_WORK.lock()
}

pub fn brain_startup_holds() -> Option<BrainStartupHolds> {
    *BRAIN_STARTUP_HOLDS.lock()
}

/// One atomic runtime-health snapshot, replaced by each pong.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BrainRuntimeHealth {
    /// None identifies legacy brains. Advertised runtime-health starts at false.
    pub bootstrapped: Option<bool>,
    pub failed: Vec<String>,
    pub failed_required: Vec<String>,
    pub restarting_required: Vec<String>,
}

impl BrainRuntimeHealth {
    pub fn required_ready(&self) -> bool {
        self.bootstrapped != Some(false)
            && self.failed_required.is_empty()
            && self.restarting_required.is_empty()
    }
}

static BRAIN_RUNTIME_HEALTH: Lazy<parking_lot::Mutex<BrainRuntimeHealth>> =
    Lazy::new(|| parking_lot::Mutex::new(BrainRuntimeHealth::default()));
const MAX_RUNTIME_NAME: usize = 64;
const MAX_FAILED_RUNTIMES: usize = 64;

pub fn brain_runtime_health() -> BrainRuntimeHealth {
    BRAIN_RUNTIME_HEALTH.lock().clone()
}

/// Read connection presence and its report under the same slot lock, so an
/// update never mistakes a disconnect's cleared gauges for a healthy baseline.
pub fn connected_brain_runtime_health() -> Option<BrainRuntimeHealth> {
    let slot = SOCKET_BRIDGE.read();
    slot.values().find(|slot| slot.person.is_none()).map(|_| brain_runtime_health())
}

/// Read only the current connection's report. Replacing the socket resets
/// the bootstrap gate even when the same account reconnects.
pub fn connected_person_runtime_health(local_account_id: &str) -> Option<BrainRuntimeHealth> {
    SOCKET_BRIDGE.read().get(local_account_id)
        .filter(|slot| slot.person.is_some())
        .map(|slot| slot.runtime_health.clone())
}

pub fn brain_failed_runtimes() -> Vec<String> {
    brain_runtime_health().failed
}

fn runtime_names(names: Vec<String>) -> Vec<String> {
    let mut result = Vec::new();
    for name in names.into_iter().filter(|name| !name.is_empty()) {
        let name: String = name.chars().take(MAX_RUNTIME_NAME).collect();
        if !result.contains(&name) {
            result.push(name);
        }
        if result.len() == MAX_FAILED_RUNTIMES {
            break;
        }
    }
    result
}

fn record_runtime_health(
    health: &mut BrainRuntimeHealth,
    failed: Vec<String>,
    bootstrapped: Option<bool>,
    failed_required: Vec<String>,
    restarting_required: Vec<String>,
) {
    // An advertised new brain may not erase the bootstrap gate by omitting it.
    health.bootstrapped = bootstrapped.or(health.bootstrapped);
    health.failed_required = runtime_names(failed_required);
    health.restarting_required = runtime_names(restarting_required);
    health.failed = runtime_names(
        failed
            .into_iter()
            .chain(health.failed_required.clone())
            .collect(),
    );
}

/// What the connected brain last said it was doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BrainActivity {
    pub active_runs: u32,
    pub reported_at_ms: i64,
}

impl BrainActivity {
    /// The reported run count while the report is fresh (three heartbeats),
    /// `None` once a connected brain has gone quiet and the count is unknown.
    pub fn fresh_runs(&self, now_ms: i64) -> Option<u32> {
        let fresh_within = 3 * BRAIN_HEARTBEAT.as_millis() as i64;
        (now_ms - self.reported_at_ms <= fresh_within).then_some(self.active_runs)
    }
}

/// The brain's last activity report, `None` while no brain is connected or it
/// has not reported yet. Reports arrive with each heartbeat pong.
pub fn brain_activity() -> Option<BrainActivity> {
    let runs = BRAIN_ACTIVE_RUNS.load(Ordering::SeqCst);
    (runs >= 0).then(|| BrainActivity {
        active_runs: runs as u32,
        reported_at_ms: BRAIN_ACTIVITY_AT.load(Ordering::SeqCst),
    })
}

/// How often the server pings the brain, so a reader can tell a stale report.
pub const BRAIN_HEARTBEAT: Duration = Duration::from_secs(HEARTBEAT_SECS);

fn reset_brain_gauges(bootstrapped: Option<bool>) {
    BRAIN_RSS_BYTES.store(0, Ordering::SeqCst);
    BRAIN_LAST_FLUSH_AT.store(0, Ordering::SeqCst);
    BRAIN_ACTIVE_RUNS.store(-1, Ordering::SeqCst);
    BRAIN_ACTIVITY_AT.store(0, Ordering::SeqCst);
    *BRAIN_STARTUP_HOLDS.lock() = None;
    *BRAIN_RUNTIME_HEALTH.lock() = BrainRuntimeHealth {
        bootstrapped,
        ..Default::default()
    };
}

/// Install a new connection as the process-wide socket bridge, closing any
/// previous connection. Returns after the swap.
fn install_socket_bridge(
    transport: Arc<SocketBridgeTransport>,
    shutdown: watch::Sender<bool>,
    hello: BrainHello,
    _test_owner: Option<usize>,
    person: bool,
) {
    let old = {
        let mut slot = SOCKET_BRIDGE.write();
        // Publish the replacement's bootstrap gate in the same write that
        // clears the old report. Readers must never see a legacy-ready default
        // between these transitions while the previous bridge is still ready.
        let bootstrapped = hello
            .capabilities
            .iter()
            .any(|capability| capability == "runtime-health")
            .then_some(false);
        if !person { reset_brain_gauges(bootstrapped); }
        if !person { ACCEPTED_BRAIN_GENERATION.fetch_add(1, Ordering::SeqCst); }
        let old_key = if person { Some(hello.local_account_id.clone()) }
            else { slot.iter().find(|(_, slot)| slot.person.is_none()).map(|(account, _)| account.clone()) };
        let old = old_key.and_then(|key| slot.remove(&key));
        slot.insert(hello.local_account_id.clone(), BridgeSlot {
            runtime_health: BrainRuntimeHealth { bootstrapped, ..Default::default() },
            person: person.then(|| Arc::new(PersonBridges {
                writes: super::desktop_writes_bridge::DesktopWritesBridge::new(),
                messages: super::desktop_messages_bridge::DesktopMessagesBridge::new(),
                sync: super::sync_bridge::SyncBridge::new(),
            })),
            rss_bytes: 0,
            activity: None,
            activity_seq: 0,
            transport,
            shutdown,
            hello,
            #[cfg(any(test, feature = "test-support"))]
            test_owner: _test_owner,
        });
        old
    };
    if let Some(old) = old {
        log::info!("companion-api ws-bridge: replacing existing brain connection");
        old.transport.mark_disconnected();
        let _ = old.shutdown.send(true);
    }
    if !person {
        let _ = READY.0.send(true);
        super::ws_worker::announce_all_workers();
    }
}

/// Clear the slot iff it is still owned by `conn_id` (a replaced connection
/// must not clear its successor's slot).
fn clear_socket_bridge_if(conn_id: u64) {
    let mut slots = SOCKET_BRIDGE.write();
    let key = slots.iter().find(|(_, slot)| slot.transport.conn_id == conn_id).map(|(id, _)| id.clone());
    if let Some(key) = key {
        if let Some(slot) = slots.remove(&key) {
            if slot.person.is_none() {
                reset_brain_gauges(None);
                let _ = READY.0.send(false);
            }
            BRAIN_ACTIVITY_NOTIFY.notify_waiters();
        }
    }
}

pub fn disconnect_account(local_account_id: &str) {
    if let Some(slot) = SOCKET_BRIDGE.write().remove(local_account_id) {
        slot.transport.mark_disconnected();
        let _ = slot.shutdown.send(true);
        BRAIN_ACTIVITY_NOTIFY.notify_waiters();
    }
}

pub fn account_connected(local_account_id: &str) -> bool { SOCKET_BRIDGE.read().contains_key(local_account_id) }
pub fn account_rss_bytes(local_account_id: &str) -> u64 { SOCKET_BRIDGE.read().get(local_account_id).map_or(0, |slot| slot.rss_bytes) }
/// A connected brain's last activity report, by account. A person brain's runs
/// are its member agent turns, which outlive the request that started them.
pub fn account_activity(local_account_id: &str) -> Option<BrainActivity> {
    SOCKET_BRIDGE.read().get(local_account_id).and_then(|slot| slot.activity)
}
/// Ask a connected person-brain slot for an activity pong now. Operator
/// slots are excluded; returns false if absent or the ping cannot be queued.
pub fn request_account_activity(local_account_id: &str) -> bool {
    let slots = SOCKET_BRIDGE.read();
    let Some(slot) = slots.get(local_account_id).filter(|slot| slot.person.is_some()) else { return false; };
    slot.transport.send_frame(&BridgeFrame::Ping { v: BRIDGE_PROTOCOL_VERSION, ts: now_ms() }).is_ok()
}

/// Solicit a fresh activity pong from every connected brain (operator + person
/// brains) and wait up to `timeout` for every still-connected slot to advance
/// its monotonic `activity_seq`.
///
/// Returns `true` when every connected brain reported freshly (or when no
/// brain is connected), and `false` if any connected brain failed to answer
/// before `timeout` — preventing an updater from switching on a 75s-old zero.
pub async fn refresh_brain_activities(timeout: Duration) -> bool {
    let targets: Vec<(String, u64, u64, Arc<SocketBridgeTransport>)> = {
        let slots = SOCKET_BRIDGE.read();
        slots
            .iter()
            .map(|(local_account_id, slot)| {
                (
                    local_account_id.clone(),
                    slot.transport.conn_id,
                    slot.activity_seq,
                    Arc::clone(&slot.transport),
                )
            })
            .collect()
    };
    if targets.is_empty() {
        return true;
    }
    let ping = BridgeFrame::Ping {
        v: BRIDGE_PROTOCOL_VERSION,
        ts: now_ms(),
    };
    for (_, _, _, transport) in &targets {
        let _ = transport.send_frame(&ping);
    }

    let deadline = Instant::now() + timeout;
    loop {
        // Register the Notify waiter BEFORE reading `SOCKET_BRIDGE` so a
        // fast Pong arriving between the check and `.await` cannot lose its
        // wakeup and stall writes for the full 3s timeout.
        let notified = BRAIN_ACTIVITY_NOTIFY.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        let all_fresh = {
            let slots = SOCKET_BRIDGE.read();
            targets.iter().all(|(local_account_id, conn_id, seq_before, _)| {
                match slots.get(local_account_id) {
                    // Disconnected or replaced: handled by `brain_unavailable` / fresh connection.
                    None => true,
                    Some(slot) if slot.transport.conn_id != *conn_id => slot.activity_seq > 0,
                    Some(slot) => slot.activity_seq > *seq_before,
                }
            })
        };
        if all_fresh {
            return true;
        }
        let now = Instant::now();
        if now >= deadline {
            return false;
        }
        if tokio::time::timeout(deadline - now, notified).await.is_err() {
            // Re-check once after timeout in case the pong landed right at the boundary.
            let slots = SOCKET_BRIDGE.read();
            return targets.iter().all(|(local_account_id, conn_id, seq_before, _)| {
                match slots.get(local_account_id) {
                    None => true,
                    Some(slot) if slot.transport.conn_id != *conn_id => slot.activity_seq > 0,
                    Some(slot) => slot.activity_seq > *seq_before,
                }
            });
        }
    }
}

/// Every connected person brain's last activity report, `None` for one that
/// has not reported since it connected.
pub fn person_activities() -> Vec<Option<BrainActivity>> {
    SOCKET_BRIDGE.read().values().filter(|slot| slot.person.is_some()).map(|slot| slot.activity).collect()
}
pub fn send_account_token_refresh(local_account_id: &str, token: String) -> Result<(), String> {
    let slots = SOCKET_BRIDGE.read();
    let slot = slots.get(local_account_id).ok_or("no connected brain")?;
    slot.transport.send_frame(&BridgeFrame::TokenRefresh { v: BRIDGE_PROTOCOL_VERSION, token })
}

fn person_bridges() -> Option<Arc<PersonBridges>> {
    let person = super::person_partition::current()?;
    SOCKET_BRIDGE.read().get(&person.local_account_id).and_then(|slot| slot.person.clone())
}
pub fn writes_bridge(state: &SharedState) -> Arc<super::desktop_writes_bridge::DesktopWritesBridge> {
    if super::person_partition::current().is_some() { return person_bridges().map(|bridges| bridges.writes.clone()).unwrap_or_else(super::desktop_writes_bridge::DesktopWritesBridge::new); }
    state.desktop_writes_bridge.clone()
}
pub fn messages_bridge(state: &SharedState) -> Arc<super::desktop_messages_bridge::DesktopMessagesBridge> {
    if super::person_partition::current().is_some() { return person_bridges().map(|bridges| bridges.messages.clone()).unwrap_or_else(super::desktop_messages_bridge::DesktopMessagesBridge::new); }
    state.desktop_messages_bridge.clone()
}
pub fn sync_bridge(state: &SharedState) -> Arc<super::sync_bridge::SyncBridge> {
    if super::person_partition::current().is_some() { return person_bridges().map(|bridges| bridges.sync.clone()).unwrap_or_else(super::sync_bridge::SyncBridge::new); }
    state.sync_bridge.clone()
}

/// The connected brain's transport, if any.
pub fn socket_bridge_transport() -> Option<Arc<SocketBridgeTransport>> {
    SOCKET_BRIDGE
        .read()
        .values().find(|slot| slot.person.is_none())
        .map(|s| Arc::clone(&s.transport))
}

/// Resolve the connected socket for one state. In production this is the
/// process-global brain; tests additionally prevent a state-scoped fake from
/// leaking into unrelated parallel cases.
pub(crate) fn socket_bridge_transport_for_state(
    _state: &SharedState,
) -> Option<Arc<SocketBridgeTransport>> {
    let slots = SOCKET_BRIDGE.read();
    let slot = if let Some(person) = super::person_partition::current() {
        slots.get(&person.local_account_id).filter(|slot| slot.person.is_some())
    } else { slots.values().find(|slot| slot.person.is_none()) };
    #[cfg(any(test, feature = "test-support"))]
    if slot
        .as_ref()
        .and_then(|slot| slot.test_owner)
        .is_some_and(|owner| owner != Arc::as_ptr(_state) as usize)
    {
        return None;
    }
    slot.as_ref().map(|slot| Arc::clone(&slot.transport))
}

/// Whether a brain is currently connected and helloed.
pub fn bridge_connected() -> bool {
    SOCKET_BRIDGE.read().values().any(|slot| slot.person.is_none())
}

/// The connected brain's hello metadata (healthz).
pub fn brain_hello() -> Option<BrainHello> {
    SOCKET_BRIDGE.read().values().find(|slot| slot.person.is_none()).map(|s| s.hello.clone())
}

/// Capability a brain must announce before it will answer a media read.
///
/// Adding a `respond` command does not change the command catalog, so the
/// execution hash stays equal and an older brain connects to a newer server
/// perfectly happily. Without this check it then simply never answers a
/// `companion://session-media-request`, and the device waits out the full
/// timeout for a retryable 503 that describes nothing. The handshake already
/// carries capabilities; this reads them.
pub const MEDIA_CAPABILITY: &str = "media";

/// Whether the connected brain announced it can answer media reads.
///
/// `true` when no brain is connected: the desktop data plane answers media
/// through Tauri IPC and never consults this.
pub fn brain_serves_media() -> bool {
    brain_announces(MEDIA_CAPABILITY)
}

/// Capability a brain must announce before it will answer the live file-share
/// host's two FileSpace requests (ADR-0222 §7.2): a slice of a session upload
/// or artifact a share serves from `/uploads` or `/artifacts`, and a
/// conversation's mount table. Same reasoning as [`MEDIA_CAPABILITY`]: an
/// older brain would otherwise leave the WebDAV or SFTP client, or the device
/// creating a grant, waiting out the timeout.
pub const FILESPACE_CAPABILITY: &str = "filespace";

/// Whether the connected brain announced it can answer FileSpace requests.
/// `true` when no brain is connected, like [`brain_serves_media`].
pub fn brain_serves_filespace() -> bool {
    brain_announces(FILESPACE_CAPABILITY)
}

fn brain_announces(wanted: &str) -> bool {
    SOCKET_BRIDGE
        .read()
        .values().find(|slot| slot.person.is_none())
        .map(|slot| {
            slot.hello
                .capabilities
                .iter()
                .any(|capability| capability == wanted)
        })
        .unwrap_or(true)
}

/// Whether a brain is connected and accepted right now.
pub fn bridge_ready() -> bool {
    *READY.1.borrow()
}

/// Subscribe to bridge readiness transitions (R8 brain supervisor probe).
pub fn subscribe_bridge_ready() -> watch::Receiver<bool> {
    READY.1.clone()
}

/// Latest RSS gauge from the brain's pongs — `0` when unknown/disconnected.
pub fn brain_rss_bytes() -> u64 {
    BRAIN_RSS_BYTES.load(Ordering::SeqCst)
}

/// Push a re-minted service token to the connected brain (R8, 12h refresh).
#[allow(dead_code)] // consumed by the brain supervisor (R8).
pub fn send_token_refresh(token: String) -> Result<(), String> {
    let slot = SOCKET_BRIDGE.read();
    match slot.values().find(|slot| slot.person.is_none()) {
        Some(s) => s.transport.send_frame(&BridgeFrame::TokenRefresh {
            v: BRIDGE_PROTOCOL_VERSION,
            token,
        }),
        None => Err("no connected brain".to_string()),
    }
}

pub(crate) fn send_worker_attach(
    tenant_id: String,
    connection_id: String,
    host_ref: String,
    manifest: Value,
) -> Result<(), String> {
    send_worker_bridge_frame(
        &tenant_id,
        BridgeFrame::WorkerAttach {
            v: BRIDGE_PROTOCOL_VERSION,
            connection_id,
            host_ref,
            manifest,
        },
    )
}

pub(crate) fn send_worker_frame(
    tenant_id: String,
    connection_id: String,
    frame: String,
) -> Result<(), String> {
    send_worker_bridge_frame(
        &tenant_id,
        BridgeFrame::WorkerFrame {
            v: BRIDGE_PROTOCOL_VERSION,
            connection_id,
            frame,
        },
    )
}

pub(crate) fn send_worker_detach(
    tenant_id: String,
    connection_id: String,
    host_ref: String,
    reason: String,
) -> Result<(), String> {
    send_worker_bridge_frame(
        &tenant_id,
        BridgeFrame::WorkerDetach {
            v: BRIDGE_PROTOCOL_VERSION,
            connection_id,
            host_ref,
            reason,
        },
    )
}

fn send_worker_bridge_frame(tenant_id: &str, frame: BridgeFrame) -> Result<(), String> {
    let slot = SOCKET_BRIDGE.read();
    match slot.values().find(|slot| slot.person.is_none()) {
        Some(slot) if slot.hello.local_account_id == tenant_id => slot.transport.send_frame(&frame),
        Some(_) => Err("worker tenant does not match the connected brain".to_string()),
        None => Err("no connected brain".to_string()),
    }
}

pub fn current_brain_account_id() -> Option<String> {
    SOCKET_BRIDGE
        .read()
        .values().find(|slot| slot.person.is_none())
        .map(|slot| slot.hello.local_account_id.clone())
}

// ---------------------------------------------------------------------------
// Transport resolution
// ---------------------------------------------------------------------------

/// Pick the bridge transport for a data-plane request: the connected brain
/// wins, then the desktop WebView, else an error the caller maps to 503.
///
/// ADR-0059: the brain owns the data, so there is no store to fall back to.
pub fn resolve_bridge_transport(state: &SharedState) -> Result<Arc<dyn BridgeTransport>, String> {
    if let Some(socket) = socket_bridge_transport_for_state(state) {
        return Ok(socket);
    }
    if super::person_partition::current().is_some() { return Err("person_brain_starting".into()); }
    if let Some(renderer) = state.renderer.as_ref() {
        return Ok(renderer.bridge_transport());
    }
    Err("no bridge transport available (no connected brain, no WebView)".to_string())
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/// Axum handler for `GET /internal/bridge`.
///
/// `require_service_jwt` has already verified the JWT (and enforced loopback
/// for service scope); this handler additionally rejects non-service scopes —
/// a person brain must never become the data plane.
pub async fn ws_bridge_handler(
    ws: WebSocketUpgrade,
    State(state): State<SharedState>,
    request: axum::extract::Request,
) -> Response {
    let Some(ctx) = request.extensions().get::<DeviceContext>().cloned() else {
        return super::api::public_error_response(
            axum::http::StatusCode::UNAUTHORIZED,
            "missing_device_context",
            "JWT middleware did not run",
            false,
            serde_json::json!({}),
        );
    };
    if !crate::jwt::is_service_scope(Some(ctx.scope.as_ref())) && ctx.scope != "person-brain" {
        return super::api::public_error_response(
            axum::http::StatusCode::FORBIDDEN,
            "service_scope_required",
            "the bridge WS is reserved for the headless brain's service token",
            false,
            serde_json::json!({}),
        );
    }

    let person_token = request.extensions().get::<crate::jwt::PersonBrainClaims>().cloned();
    if ctx.scope == "person-brain" && !person_token.as_ref().is_some_and(|token|
        super::person_partition::fleet().is_some_and(|fleet| fleet.accepts_bridge(&ctx.tenant_id, &token.generation))) {
        let (status, retryable) = super::person_partition::person_problem_status("person_brain_stopping");
        return super::api::public_error_response(status,
            "person_brain_stopping", "person brain is not active", retryable, serde_json::json!({}));
    }
    ws.max_message_size(MAX_BRIDGE_FRAME_BYTES)
        .max_frame_size(MAX_BRIDGE_FRAME_BYTES)
        .on_upgrade(move |socket| handle_socket(socket, state, ctx.tenant_id, person_token))
}

/// Send a close frame with `code`/`reason`, ignoring transport errors and a
/// peer that no longer reads.
pub(crate) async fn close_with<S>(socket: &mut S, code: u16, reason: &str)
where
    S: Sink<Message> + Unpin,
{
    let close = socket.send(Message::Close(Some(CloseFrame {
        code,
        reason: reason.to_string().into(),
    })));
    let _ = tokio::time::timeout(CLOSE_SEND_TIMEOUT, close).await;
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

/// Refuse a brain: record why, tell it in a `hello_refused` frame it can act
/// on, then close. A brain built before the frame existed ignores it and sees
/// the 1002 close; the supervisor reads the record either way.
async fn refuse(
    socket: &mut WebSocket,
    reason: &str,
    brain: BridgeIdentity,
    server_contract: Option<(u32, String)>,
    close_reason: &str,
    person: bool,
) {
    let (contract_version, execution_hash) = server_contract.unwrap_or_default();
    let server = BridgeIdentity {
        version: env!("CARGO_PKG_VERSION").to_string(),
        protocol: BRIDGE_PROTOCOL_VERSION,
        contract_version,
        execution_hash,
    };
    let refusal = BrainRefusal {
        reason: reason.to_string(),
        at_ms: now_ms(),
        brain,
        server: server.clone(),
    };
    if !person { record_refusal(refusal); }
    let frame = BridgeFrame::HelloRefused {
        v: BRIDGE_PROTOCOL_VERSION,
        reason: reason.to_string(),
        server_version: server.version,
        protocol: server.protocol,
        execution_hash: server.execution_hash,
        contract_version: server.contract_version,
    };
    if let Ok(text) = serde_json::to_string(&frame) {
        let _ = socket.send(Message::Text(text.into())).await;
    }
    close_with(socket, CLOSE_PROTOCOL_ERROR, close_reason).await;
}

/// Drive one brain connection.
async fn handle_socket(mut socket: WebSocket, state: SharedState, local_account_id: String, person_token: Option<crate::jwt::PersonBrainClaims>) {
    let person = person_token.is_some();
    // ── 1. Await hello ───────────────────────────────────────────────────────
    let hello = match tokio::time::timeout(HELLO_TIMEOUT, await_hello(&mut socket)).await {
        Ok(Some(hello)) => hello,
        Ok(None) => return, // socket closed / transport error mid-handshake
        Err(_) => {
            close_with(&mut socket, CLOSE_PROTOCOL_ERROR, "no hello within timeout").await;
            return;
        }
    };

    let BridgeFrame::Hello {
        protocol,
        local_account_id: hello_account,
        brain_version,
        capabilities,
        execution_hash,
        contract_version,
        ..
    } = hello
    else {
        unreachable!("await_hello only returns Hello frames");
    };

    let brain_identity = BridgeIdentity {
        version: brain_version.clone(),
        protocol,
        contract_version,
        execution_hash: execution_hash.clone(),
    };
    if protocol != BRIDGE_PROTOCOL_VERSION {
        let server_contract = super::command_manifest::headless_contract().ok();
        refuse(
            &mut socket,
            "protocol_mismatch",
            brain_identity,
            server_contract
                .as_ref()
                .map(|c| (c.schema_version(), c.execution_hash().to_string())),
            &format!(
                "unsupported bridge protocol {protocol} (server speaks {BRIDGE_PROTOCOL_VERSION})"
            ),
            person,
        )
        .await;
        return;
    }
    let contract = match super::command_manifest::headless_contract() {
        Ok(contract) => contract,
        Err(_) => {
            close_with(
                &mut socket,
                CLOSE_PROTOCOL_ERROR,
                "Headless contract unavailable",
            )
            .await;
            return;
        }
    };
    if execution_hash != contract.execution_hash() || contract_version != contract.schema_version()
    {
        super::metrics::record_contract_mismatch();
        refuse(
            &mut socket,
            "contract_mismatch",
            brain_identity,
            Some((
                contract.schema_version(),
                contract.execution_hash().to_string(),
            )),
            "Headless contract mismatch",
            person,
        )
        .await;
        return;
    }
    if hello_account != local_account_id {
        close_with(
            &mut socket,
            CLOSE_POLICY_VIOLATION,
            "hello accountId does not match the service token's account",
        )
        .await;
        return;
    }

    // Purge/idle stop may race a socket waiting for hello. Recheck the
    // lifecycle reservation before installing; an old token cannot create an
    // unsupervised slot once the fleet has stopped its account.
    if person && !super::person_partition::fleet().is_some_and(|fleet| fleet.accepts_bridge(&local_account_id, &person_token.as_ref().expect("person token").generation)) {
        close_with(&mut socket, CLOSE_POLICY_VIOLATION, "person brain is no longer active").await;
        return;
    }

    // ── 2. hello_ack ─────────────────────────────────────────────────────────
    let ack = BridgeFrame::HelloAck {
        v: BRIDGE_PROTOCOL_VERSION,
        server_version: env!("CARGO_PKG_VERSION").to_string(),
        protocol: BRIDGE_PROTOCOL_VERSION,
        local_account_id: local_account_id.clone(),
        execution_hash: contract.execution_hash().to_string(),
        contract_version: contract.schema_version(),
    };
    let ack_text = match serde_json::to_string(&ack) {
        Ok(t) => t,
        Err(e) => {
            log::warn!("companion-api ws-bridge: failed to serialize hello_ack: {e}");
            return;
        }
    };
    if socket.send(Message::Text(ack_text.into())).await.is_err() {
        return;
    }

    // ── 3. Install as the process-wide socket bridge ─────────────────────────
    let conn_id = CONN_COUNTER.fetch_add(1, Ordering::SeqCst);
    let (out_tx, out_rx) = mpsc::channel::<QueuedBridgeMessage>(MAX_BRIDGE_QUEUE_FRAMES);
    let transport = SocketBridgeTransport::new(out_tx, conn_id);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    if !person { BRAIN_REFUSAL.write().take(); }
    let hello = BrainHello {
            brain_version,
            local_account_id: local_account_id.clone(),
            capabilities,
            execution_hash,
            contract_version,
        };
    let installed = if let Some(token) = person_token.as_ref() {
        super::person_partition::fleet().and_then(|fleet| fleet.bridge_authority(&local_account_id))
            .is_some_and(|authority| authority.admit(&token.generation, ||
                install_socket_bridge(Arc::clone(&transport), shutdown_tx, hello, None, true)))
    } else {
        install_socket_bridge(Arc::clone(&transport), shutdown_tx, hello, None, false);
        true
    };
    if !installed {
        close_with(&mut socket, CLOSE_POLICY_VIOLATION, "person brain is no longer active").await;
        return;
    }
    log::info!("companion-api ws-bridge: brain connected (conn {conn_id})");

    // ── 4. Pump loop ─────────────────────────────────────────────────────────
    let (mut sink, stream) = socket.split();
    let end = pump(
        &state,
        &transport,
        &local_account_id,
        &mut sink,
        stream,
        out_rx,
        shutdown_rx,
    )
    .await;

    // Before the close frame, which may wait on a brain that reads nothing.
    transport.mark_disconnected();
    clear_socket_bridge_if(conn_id);
    match end {
        PumpEnd::Closed => {}
        PumpEnd::Replaced => {
            close_with(
                &mut sink,
                CLOSE_POLICY_VIOLATION,
                "replaced by a newer brain connection",
            )
            .await;
        }
        PumpEnd::Unresponsive => {
            log::error!(
                "companion-api ws-bridge: brain {local_account_id} answered none of the last {MISSED_PONG_LIMIT} heartbeats; closing and asking its supervisor to kill it"
            );
            record_unresponsive(&local_account_id);
        }
    }
    log::info!("companion-api ws-bridge: brain disconnected (conn {conn_id})");
}

/// Why a brain connection's pump stopped.
enum PumpEnd {
    Closed,
    /// A newer connection for the account took over.
    Replaced,
    Unresponsive,
}

/// Carry frames both ways until the connection ends.
///
/// Writing is its own future beside the reads, the heartbeat and the
/// replacement signal. A brain that stops reading fills the socket's buffers
/// and blocks the write for good; awaited inside the loop, that write held up
/// the very heartbeat that has to notice it.
async fn pump(
    state: &SharedState,
    transport: &SocketBridgeTransport,
    local_account_id: &str,
    sink: &mut SplitSink<WebSocket, Message>,
    mut stream: SplitStream<WebSocket>,
    out_rx: mpsc::Receiver<QueuedBridgeMessage>,
    mut shutdown_rx: watch::Receiver<bool>,
) -> PumpEnd {
    let ping_due = Notify::new();
    let writer = write_outgoing(sink, out_rx, &ping_due);
    tokio::pin!(writer);
    let mut hb_ticker = interval(Duration::from_secs(HEARTBEAT_SECS));
    hb_ticker.tick().await; // consume the immediate first tick
    // ADR-0260 §5: consecutive pings the brain left unanswered.
    let mut missed_pongs = 0u32;
    let mut pinged = false;
    let mut pong_since_last_ping = false;

    loop {
        tokio::select! {
            () = &mut writer => return PumpEnd::Closed,

            // Incoming frame from the brain. The transport answers WS pings.
            msg = stream.next() => match msg {
                Some(Ok(Message::Text(text))) => {
                    if handle_brain_frame(state, text.as_str(), transport, local_account_id) {
                        pong_since_last_ping = true;
                    }
                }
                Some(Ok(Message::Close(_)) | Err(_)) | None => return PumpEnd::Closed,
                Some(Ok(_)) => {} // binary and WS control frames carry nothing
            },

            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    return PumpEnd::Replaced;
                }
            }

            _ = hb_ticker.tick() => {
                if heartbeat_missed(&mut missed_pongs, pong_since_last_ping, pinged) {
                    return PumpEnd::Unresponsive;
                }
                pinged = true;
                pong_since_last_ping = false;
                ping_due.notify_one();
            }
        }
    }
}

/// Write queued frames, and a ping whenever one is due, until the socket fails
/// or the transport is dropped. Pings go ahead of the queue, and one waiting
/// ping stands for any that come due behind it.
async fn write_outgoing(
    sink: &mut SplitSink<WebSocket, Message>,
    mut out_rx: mpsc::Receiver<QueuedBridgeMessage>,
    ping_due: &Notify,
) {
    loop {
        // The permit is released once the frame is written: it bounds the queue.
        let (message, _bytes) = tokio::select! {
            biased;
            () = ping_due.notified() => {
                let ping = BridgeFrame::Ping { v: BRIDGE_PROTOCOL_VERSION, ts: now_ms() };
                match serde_json::to_string(&ping) {
                    Ok(text) => (Message::Text(text.into()), None),
                    Err(e) => {
                        log::warn!("companion-api ws-bridge: failed to serialize ping: {e}");
                        continue;
                    }
                }
            }
            queued = out_rx.recv() => match queued {
                Some(queued) => (queued.message, Some(queued._bytes)),
                None => return, // transport dropped — should not happen while installed
            },
        };
        if sink.send(message).await.is_err() {
            return;
        }
    }
}

/// Read frames until the first `hello`. Non-hello frames before the handshake
/// are logged and ignored. Returns `None` when the socket closes first.
async fn await_hello(socket: &mut WebSocket) -> Option<BridgeFrame> {
    loop {
        match socket.recv().await? {
            Ok(Message::Text(text)) => match serde_json::from_str::<BridgeFrame>(text.as_str()) {
                Ok(frame @ BridgeFrame::Hello { .. }) => return Some(frame),
                Ok(other) => {
                    log::debug!(
                        "companion-api ws-bridge: ignoring pre-hello frame: {:?}",
                        std::mem::discriminant(&other)
                    );
                }
                Err(e) => {
                    log::debug!("companion-api ws-bridge: unparseable pre-hello frame: {e}");
                }
            },
            Ok(Message::Close(_)) => return None,
            Ok(_) => {}
            Err(_) => return None,
        }
    }
}

/// Dispatch one parsed brain→server frame.
/// Handle one frame from a connected brain. Answers whether it was a pong, so
/// the heartbeat can tell an answered ping from other traffic.
fn handle_brain_frame(
    state: &SharedState,
    text: &str,
    transport: &SocketBridgeTransport,
    local_account_id: &str,
) -> bool {
    if !SOCKET_BRIDGE
        .read()
        .get(local_account_id)
        .is_some_and(|slot| slot.transport.conn_id == transport.conn_id)
    {
        return false;
    }
    let frame = match serde_json::from_str::<BridgeFrame>(text) {
        Ok(f) => f,
        Err(e) => {
            log::debug!("companion-api ws-bridge: ignoring unparseable frame: {e}");
            return false;
        }
    };
    let pong = matches!(frame, BridgeFrame::Pong { .. });
    dispatch_brain_frame(state, frame, transport, local_account_id);
    pong
}

fn dispatch_brain_frame(
    state: &SharedState,
    frame: BridgeFrame,
    transport: &SocketBridgeTransport,
    local_account_id: &str,
) {
    match frame {
        BridgeFrame::Respond {
            command, payload, ..
        } => {
            let slots = SOCKET_BRIDGE.read();
            let Some(slot) = slots.get(local_account_id).filter(|slot| slot.transport.conn_id == transport.conn_id) else { return; };
            let person = slot.person.clone();
            drop(slots);
            if let Some(bridges) = person {
                route_person_respond(state, local_account_id, &bridges, &command, payload);
            } else { route_respond(state, &command, payload); }
        },
        BridgeFrame::Pong {
            rss_bytes,
            last_flush_at,
            active_runs,
            failed_runtimes,
            bootstrapped,
            failed_required_runtimes,
            restarting_required_runtimes,
            held_plugins,
            held_replays,
            queued_work,
            ..
        } => {
            let mut slots = SOCKET_BRIDGE.write();
            let Some(slot) = slots.get_mut(local_account_id).filter(|slot| slot.transport.conn_id == transport.conn_id) else { return; };
            slot.rss_bytes = rss_bytes;
            // Advance `activity_seq` on EVERY Pong (including legacy brains
            // with `active_runs: None`) so `refresh_brain_activities` wakes
            // immediately without holding writes paused for 3s, while leaving
            // `slot.activity = None` so `IdleReport::is_idle()` still rejects
            // unknown run counts (P2-6).
            slot.activity_seq = slot.activity_seq.wrapping_add(1);
            if let Some(runs) = active_runs {
                slot.activity = Some(BrainActivity { active_runs: runs, reported_at_ms: now_ms() });
            }
            if slot.person.is_some() {
                record_runtime_health(
                    &mut slot.runtime_health,
                    failed_runtimes.unwrap_or_default(),
                    bootstrapped,
                    failed_required_runtimes.unwrap_or_default(),
                    restarting_required_runtimes.unwrap_or_default(),
                );
                drop(slots);
                BRAIN_ACTIVITY_NOTIFY.notify_waiters();
                return;
            }
            BRAIN_RSS_BYTES.store(rss_bytes, Ordering::SeqCst);
            BRAIN_LAST_FLUSH_AT.store(last_flush_at, Ordering::SeqCst);
            // Every brain pong carries the full list; absence means none.
            record_runtime_health(
                &mut BRAIN_RUNTIME_HEALTH.lock(),
                failed_runtimes.unwrap_or_default(),
                bootstrapped,
                failed_required_runtimes.unwrap_or_default(),
                restarting_required_runtimes.unwrap_or_default(),
            );
            if let Some(runs) = active_runs {
                BRAIN_ACTIVE_RUNS.store(i64::from(runs), Ordering::SeqCst);
                BRAIN_ACTIVITY_AT.store(now_ms(), Ordering::SeqCst);
            }
            *BRAIN_QUEUED_WORK.lock() = queued_work;
            if held_plugins.is_some() || held_replays.is_some() {
                *BRAIN_STARTUP_HOLDS.lock() = Some(BrainStartupHolds {
                    plugins: held_plugins.unwrap_or_default(),
                    replays: held_replays.unwrap_or_default(),
                });
            }
            drop(slots);
            BRAIN_ACTIVITY_NOTIFY.notify_waiters();
        }
        BridgeFrame::Ping { ts, .. } => {
            let _ = transport.send_frame(&BridgeFrame::Pong {
                v: BRIDGE_PROTOCOL_VERSION,
                ts,
                rss_bytes: 0,
                last_flush_at: 0,
                active_runs: None,
                failed_runtimes: None,
                bootstrapped: None,
                failed_required_runtimes: None,
                restarting_required_runtimes: None,
                held_plugins: None,
                held_replays: None,
                queued_work: None,
            });
        }
        BridgeFrame::WorkerFrame {
            connection_id,
            frame,
            ..
        } => {
            if SOCKET_BRIDGE.read().get(local_account_id).is_some_and(|slot| slot.person.is_some()) { return; }
            if let Err(error) = super::ws_worker::send_to_worker(local_account_id, &connection_id, frame)
            {
                log::debug!("companion-api ws-bridge: worker frame rejected: {error}");
            }
        }
        BridgeFrame::Hello { .. } => {
            log::debug!("companion-api ws-bridge: ignoring duplicate hello");
        }
        other => {
            log::debug!(
                "companion-api ws-bridge: ignoring unexpected brain frame: {:?}",
                std::mem::discriminant(&other)
            );
        }
    }
}

fn resolve_orchestration_response(payload: Value) -> Result<(), String> {
    let id = payload
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| "missing orchestration response id".to_string())?
        .to_string();
    let reply =
        serde_json::from_value::<cognia_mcp_server::orchestration_proxy::OrchestrationReply>(
            payload,
        )
        .map_err(|error| error.to_string())?;
    let services = super::runtime::headless()
        .ok_or_else(|| "headless services are unavailable".to_string())?;
    services.resolve_orchestration_reply(&id, reply);
    Ok(())
}

/// Route a `respond` frame to the matching bridge's `resolve()`. All
/// resolvers are no-op-safe for unknown / timed-out request ids.
/// Decode one `companion_media_response` payload.
///
/// Typed fields rather than a header bag: Tauri normalizes header case and a
/// JSON object does not, so mirroring "headers" across the two transports
/// would let casing drift turn into a silent miss on one of them. Validation
/// itself is shared with the desktop path
/// (`desktop_messages_bridge::media_response_from_parts`).
fn media_response_from_payload(
    payload: Value,
) -> Result<super::desktop_messages_bridge::MediaBridgeResponse, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    let request_id = payload
        .get("requestId")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let encoded = payload
        .get("bodyBase64")
        .and_then(Value::as_str)
        .unwrap_or_default();
    // Refuse on the ENCODED length first. Decoding to find out how big it is
    // would mean allocating the very thing the cap exists to refuse, and
    // base64 never shrinks its input.
    if encoded.len() > super::desktop_messages_bridge::MAX_MEDIA_BYTES * 4 / 3 + 4 {
        return Err(format!(
            "media body too large ({} encoded bytes)",
            encoded.len()
        ));
    }
    let bytes = STANDARD
        .decode(encoded)
        .map_err(|error| format!("media body is not valid base64: {error}"))?;
    super::desktop_messages_bridge::media_response_from_parts(
        request_id,
        bytes,
        payload
            .get("mediaType")
            .and_then(Value::as_str)
            .map(str::to_owned),
        payload
            .get("etag")
            .and_then(Value::as_str)
            .map(str::to_owned),
        payload
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_owned),
    )
}

/// Each person slot owns its response pools. A response naming another
/// slot's request id cannot resolve it, including after socket replacement.
fn route_person_respond(state: &SharedState, local_account_id: &str, bridges: &PersonBridges, command: &str, payload: Value) {
    match command {
        "companion_sync_pull_response" => {
            if let Ok(response) = serde_json::from_value(payload) { bridges.sync.resolve(response); }
        }
        "companion_message_response" => {
            if let Ok(response) = serde_json::from_value(payload) { bridges.messages.resolve(response); }
        }
        "companion_desktop_write_response" => {
            if let Ok(response) = serde_json::from_value(payload) { bridges.writes.resolve(response); }
        }
        "companion_event_publish" => {
            // The data roster publishes only invalidations, transcript
            // revisions and its member agent's live reply. No service-level
            // publications, worker frames, Host configuration, orchestration
            // or arbitrary event topics.
            let Some(topic) = payload.get("topic").and_then(Value::as_str) else { return; };
            let Some(event) = payload.get("event") else { return; };
            if topic == TRANSCRIPT_LIVE_TOPIC {
                let Some(frame) = transcript_live_envelope(event) else {
                    log::warn!("companion-api ws-bridge: refusing a malformed or oversized live reply frame");
                    return;
                };
                if !TRANSCRIPT_LIVE_PACE.admit(local_account_id, &frame, live_now_ms()) { return; }
                let Some(person) = super::person_partition::fleet().and_then(|fleet| fleet.person(local_account_id)) else { return; };
                super::person_chat::person_publish_live(&state.event_bus, TRANSCRIPT_LIVE_TOPIC, &frame, &person);
                return;
            }
            let event = match topic {
                "sync://invalidate" => event.clone(),
                TRANSCRIPT_REVISION_TOPIC => match transcript_revision_envelope(event) { Some(event) => event, None => return },
                _ => return,
            };
            let Some(person) = super::person_partition::fleet().and_then(|fleet| fleet.person(local_account_id)) else { return; };
            state.event_bus.publish_person(topic.to_string(), event, person.local_account_id);
        }
        // The brain's HostState: every confirmed change to its member's
        // conversations. This arm was missing, so the changes were dropped
        // and a member's device learned a turn's fate (or why a send was
        // refused) only by re-reading a snapshot. Always stamped to this
        // brain's own partition, whatever session the event names.
        "companion_host_state_publish" => {
            if payload.get("topic").and_then(Value::as_str) != Some("host-state://action") { return; }
            let Some(event) = payload.get("event") else { return; };
            let Some(person) = super::person_partition::fleet().and_then(|fleet| fleet.person(local_account_id)) else { return; };
            super::person_chat::person_publish_to(&state.event_bus, "host-state://action", event, &person);
        }
        _ => {},
    }
}

fn route_respond(state: &SharedState, command: &str, payload: Value) {
    match command {
        "companion_sync_pull_response" => {
            match serde_json::from_value::<super::sync_bridge::SyncPullResponse>(payload) {
                Ok(response) => state.sync_bridge.resolve(response),
                Err(e) => log::warn!("companion-api ws-bridge: bad sync respond payload: {e}"),
            }
        }
        "companion_message_response" => {
            match serde_json::from_value::<super::desktop_messages_bridge::MessageBridgeResponse>(
                payload,
            ) {
                Ok(response) => state.desktop_messages_bridge.resolve(response),
                Err(e) => log::warn!("companion-api ws-bridge: bad message respond payload: {e}"),
            }
        }
        // ADR-0059: the brain's answer to `host_runtime_list` /
        // `host_runtime_restart`, asked by `runtime_control::call_brain`.
        "companion_runtime_control_response" => super::runtime_control::resolve(payload),
        "companion_desktop_write_response" => {
            match serde_json::from_value::<super::desktop_writes_bridge::DesktopWriteResponse>(
                payload,
            ) {
                Ok(response) => state.desktop_writes_bridge.resolve(response),
                Err(e) => log::warn!("companion-api ws-bridge: bad write respond payload: {e}"),
            }
        }
        // The arm this whole path was missing. `respondSessionMedia` has always
        // emitted this command, and without a match here every frame it sent
        // hit the `other =>` warning below and was dropped, so the oneshot in
        // `pending_media` never resolved and `GET /api/sessions/{id}/media/…`
        // timed out on every headless host.
        //
        // Bytes ride as base64 in an ordinary `respond` payload because the v3
        // frame set is JSON text only (see the `Message::Binary` arm above,
        // which ignores binary), and a payload capped at 10 MB inflates to
        // ~13.4 MB against a 64 MB frame ceiling.
        "companion_media_response" => match media_response_from_payload(payload) {
            Ok(response) => state.desktop_messages_bridge.resolve_media(response),
            Err(error) => {
                log::warn!("companion-api ws-bridge: bad media respond payload: {error}")
            }
        },
        // ADR-0188: the headless Node backend publishes the account's two gateway
        // switches (`lib/headless/runtimes/router-fusion.ts`), because the
        // headless gateway's snapshot is projected from the profile store and
        // carries none. The payload is validated whole; a desktop has no sink,
        // since its window pushes the switches inside its routing snapshot.
        super::gateway_brain::PUBLISH_SWITCHES_COMMAND => {
            match super::gateway_brain::publish_switches(payload) {
                Ok(_) => {}
                Err(super::gateway_brain::PublishSwitchesError::NoGateway) => log::debug!(
                    "companion-api ws-bridge: gateway switches published with no headless gateway to take them"
                ),
                Err(super::gateway_brain::PublishSwitchesError::Malformed(reason)) => {
                    log::warn!("companion-api ws-bridge: bad gateway switches payload: {reason}")
                }
            }
        }
        "companion_host_state_publish" => {
            let topic = payload.get("topic").and_then(Value::as_str);
            let event = payload.get("event").cloned();
            match (topic, event) {
                (Some("host-state://action"), Some(event)) => {
                    super::person_chat::person_publish(&state.event_bus, "host-state://action", &event);
                }
                _ => log::warn!("companion-api ws-bridge: bad HostState publish payload"),
            }
        }
        // ADR-0131 cross-shell inbox relay — the headless Node backend has no Tauri
        // runtime, so it cannot `emit` onto the event bus the way the desktop
        // webview does (`lib/companion/host-event-publisher.ts`). It pipes
        // host events through here instead.
        //
        // The topic is checked against a CLOSED allowlist rather than passed
        // through: `route_respond` runs on an authenticated bridge, but the
        // bridge peer is the brain process, and letting it name arbitrary
        // topics would let a compromised brain publish e.g.
        // `host-state://action` frames that clients treat as authoritative.
        // Push topics carry ids only; authenticated foreground WS topics may
        // carry the full approval or remote-step request.
        "companion_event_publish" => {
            const ALLOWED_TOPICS: &[&str] = &[
                "sync://invalidate",
                "connector://message-added",
                "room://turn-settled",
                "workflow://run-status",
                "workflow://run-terminal",
                "workflow://approval-request",
                "workflow://approval-resolved",
                "workflow://approval-pending",
                // A workflow waiting on a human-input form, and its end. The
                // request rides the authenticated socket; the pending push
                // carries ids only.
                "workflow://human-input-request",
                "workflow://human-input-resolved",
                "workflow://human-input-pending",
                // ADR-0224: an unattended run parked on a person, and its
                // answer. Ids, kind, class and a deep link only.
                "run://approval-pending",
                "run://approval-resolved",
                "workflow://step-execute",
                "workflow://step-pending",
                "thread-handoff://offer",
                // The brain runs host-owned external agents for clients that
                // cannot spawn one; this is the only way that turn reaches the
                // client that asked for it.
                "external-agent://session-event",
                // A watched session is blocked on a tool-use approval and the
                // brain has named the devices holding a control attachment
                // (`lib/companion/needs-input-notifier.ts`). Ids + deep link
                // only; the push sanitizer strips the audience before it
                // transits a provider.
                "companion://needs-input",
                // A transcript the brain wrote moved (a reply it kept for a
                // paired client's turn). Session id + revision only — see
                // `transcript_revision_envelope` — so clients refetch through
                // `session_timeline` instead of waiting for a reload.
                TRANSCRIPT_REVISION_TOPIC,
            ];
            let topic = payload.get("topic").and_then(Value::as_str);
            let event = payload.get("event").cloned();
            match (topic, event) {
                (Some(TRANSCRIPT_REVISION_TOPIC), Some(event)) => {
                    match transcript_revision_envelope(&event) {
                        Some(envelope) => {
                            super::person_chat::person_publish(&state.event_bus, TRANSCRIPT_REVISION_TOPIC, &envelope);
                        }
                        None => log::warn!(
                            "companion-api ws-bridge: bad transcript revision payload"
                        ),
                    }
                }
                (Some(topic), Some(event)) if ALLOWED_TOPICS.contains(&topic) => {
                    super::person_chat::person_publish(&state.event_bus, topic, &event);
                }
                (Some(topic), _) => {
                    log::warn!(
                        "companion-api ws-bridge: refusing to publish disallowed topic {topic:?}"
                    );
                }
                _ => log::warn!("companion-api ws-bridge: bad event publish payload"),
            }
        }
        "orchestration_proxy_response" => {
            if let Err(error) = resolve_orchestration_response(payload) {
                log::warn!("companion-api ws-bridge: bad orchestration respond payload: {error}");
            }
        }
        "companion_perf_frame" => {
            let device_id = payload
                .get("deviceId")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty());
            let event = payload
                .get("event")
                .and_then(Value::as_str)
                .filter(|value| *value == "perf://frame");
            let frame = payload.get("frame").cloned();
            match (device_id, event, frame) {
                (Some(device_id), Some(event), Some(frame)) => {
                    state.event_bus.publish_ephemeral_to(
                        event.to_string(),
                        frame,
                        device_id.to_string(),
                    );
                }
                _ => log::warn!("companion-api ws-bridge: bad performance frame payload"),
            }
        }
        other => {
            log::warn!("companion-api ws-bridge: unknown respond command {other:?}, ignoring");
        }
    }
}

const TRANSCRIPT_REVISION_TOPIC: &str = "transcript://revision";

/// Most turn keys one revision frame may name (`TRANSCRIPT_REVISION_TURN_KEYS_MAX`
/// in `lib/chat/transcript/revision-events.ts`).
const TRANSCRIPT_REVISION_TURN_KEYS_MAX: usize = 16;
/// A turn key is an explicit key or `turn:<message id>`: an id, never text.
const TRANSCRIPT_REVISION_TURN_KEY_MAX_BYTES: usize = 256;

/// The only fields a brain-published `transcript://revision` frame may carry.
///
/// The channel is documented as content-free (`event_channels.rs`), and this
/// keeps it so whatever the brain sends: a session id and a revision number,
/// the keys of the turns that changed, plus the runtime generation and
/// database name a destructive invalidation names. Anything else is dropped; a
/// frame without a session id or revision is refused. A malformed or oversized
/// `turnKeys` is dropped rather than trimmed: a partial list would tell a
/// client that turns it omits are unchanged, while no list makes it re-read
/// every turn it holds.
fn transcript_revision_envelope(event: &Value) -> Option<Value> {
    let session_id = event
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())?;
    let revision = event.get("revision").and_then(Value::as_u64)?;
    let mut envelope = serde_json::Map::new();
    envelope.insert("sessionId".into(), Value::String(session_id.to_string()));
    envelope.insert("revision".into(), Value::from(revision));
    if let Some(Value::Array(keys)) = event.get("turnKeys") {
        let named: Vec<&str> = keys.iter().filter_map(Value::as_str).collect();
        let well_formed = !named.is_empty()
            && named.len() == keys.len()
            && named.len() <= TRANSCRIPT_REVISION_TURN_KEYS_MAX
            && named
                .iter()
                .all(|key| !key.is_empty() && key.len() <= TRANSCRIPT_REVISION_TURN_KEY_MAX_BYTES);
        if well_formed {
            envelope.insert(
                "turnKeys".into(),
                Value::Array(
                    named
                        .into_iter()
                        .map(|key| Value::String(key.to_string()))
                        .collect(),
                ),
            );
        }
    }
    for key in ["runtimeGeneration", "databaseName"] {
        if let Some(value) = event.get(key).and_then(Value::as_str) {
            envelope.insert(key.into(), Value::String(value.to_string()));
        }
    }
    Some(Value::Object(envelope))
}

const TRANSCRIPT_LIVE_TOPIC: &str = "transcript://live";
/// The largest live reply frame a person brain may publish. The brain keeps
/// its own frames under 200 KiB (`lib/chat/transcript/live-frames.ts`) and
/// sends `reset` instead of a bigger one. The shared contract pins this budget.
const TRANSCRIPT_LIVE_MAX_BYTES: usize = 200 * 1024;
/// Ids in a live frame are session and message ids, never content.
const TRANSCRIPT_LIVE_MAX_ID: usize = 256;

/// The only shape a person brain's `transcript://live` frame may take.
///
/// A member's devices draw the in-flight reply of their agent turn from these
/// frames: `parts` from index `base` replace the previous frame's tail, and a
/// `keyframe` (base 0) carries the whole message. A patch's `extend` appends
/// text to the kept part at `base` (ADR-0253 G15). `settled` is the final
/// frame, and may name `afterRevision`, the transcript revision persisted
/// before it; `reset` (no parts) tells devices to drop the live reply and read
/// the persisted transcript. The frame is rebuilt from these keys only, and a
/// frame that is malformed, inconsistent or over the size ceiling is refused.
fn transcript_live_envelope(event: &Value) -> Option<Value> {
    let id = |key: &str| {
        event
            .get(key)
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty() && id.encode_utf16().count() <= TRANSCRIPT_LIVE_MAX_ID)
            .map(str::to_string)
    };
    // Match JavaScript's Number.isSafeInteger, including JSON numbers like 1.0.
    let count = |key: &str, minimum: u64| {
        event.get(key).and_then(Value::as_f64).filter(|value| {
            *value >= minimum as f64 && *value <= 9_007_199_254_740_991_f64 && value.fract() == 0.0
        })
    };
    let (session_id, message_id, reply_to) = (id("sessionId")?, id("messageId")?, id("replyTo")?);
    let seq = count("seq", 1)? as u64;
    let base = count("base", 0)? as u64;
    let keyframe = event.get("keyframe").and_then(Value::as_bool)?;
    let state = event
        .get("state")
        .and_then(Value::as_str)
        .filter(|state| matches!(*state, "streaming" | "settled" | "reset"))?;
    let parts = event.get("parts").and_then(Value::as_array)?;
    let after_revision = match event.get("afterRevision") {
        None => None,
        Some(_) if state == "settled" => Some(count("afterRevision", 0)? as u64),
        Some(_) => return None,
    };
    let extend = match event.get("extend") {
        None => None,
        Some(_) if keyframe || state == "reset" => return None,
        Some(text) => Some(text.as_str().filter(|text| !text.is_empty())?.to_string()),
    };
    if parts.iter().any(|part| !part.is_object())
        || (keyframe && base != 0)
        || (state == "reset" && !parts.is_empty())
        || serde_json::to_vec(event).ok()?.len() > TRANSCRIPT_LIVE_MAX_BYTES
    {
        return None;
    }
    let mut envelope = serde_json::json!({
        "sessionId": session_id, "messageId": message_id, "replyTo": reply_to,
        "seq": seq, "base": base, "keyframe": keyframe, "state": state, "parts": parts,
    });
    if let Some(revision) = after_revision {
        envelope["afterRevision"] = Value::from(revision);
    }
    if let Some(text) = extend {
        envelope["extend"] = Value::from(text);
    }
    Some(envelope)
}

/// Streaming frames closer together than this, per person and session, are
/// dropped: the brain paces itself at 100 ms, so only a runaway brain hits it.
/// A dropped patch only leaves the device waiting for the next keyframe.
const TRANSCRIPT_LIVE_MIN_INTERVAL_MS: i64 = 50;

#[derive(Default)]
struct TranscriptLivePace(parking_lot::Mutex<HashMap<(String, String), i64>>);

impl TranscriptLivePace {
    /// Whether to deliver `frame` now. `settled` and `reset` always pass: they
    /// end the live reply, and dropping one would leave a device showing it.
    fn admit(&self, local_account_id: &str, frame: &Value, now_ms: i64) -> bool {
        if frame.get("state").and_then(Value::as_str) != Some("streaming") { return true; }
        let Some(session) = frame.get("sessionId").and_then(Value::as_str) else { return false; };
        let mut last = self.0.lock();
        if last.len() > 1024 { last.retain(|_, at| now_ms - *at < 60_000); }
        let key = (local_account_id.to_string(), session.to_string());
        match last.get(&key) {
            Some(at) if now_ms - *at < TRANSCRIPT_LIVE_MIN_INTERVAL_MS => false,
            _ => { last.insert(key, now_ms); true }
        }
    }
}

static TRANSCRIPT_LIVE_PACE: Lazy<TranscriptLivePace> = Lazy::new(TranscriptLivePace::default);

fn live_now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Test support (shared with sibling modules' tests)
// ---------------------------------------------------------------------------

#[cfg(any(test, feature = "test-support"))]
pub mod test_support {
    use super::*;

    pub struct TestBridgeReceiver {
        rx: mpsc::Receiver<QueuedBridgeMessage>,
    }

    impl TestBridgeReceiver {
        pub async fn recv(&mut self) -> Option<Message> {
            self.rx.recv().await.map(|queued| queued.message)
        }

        pub fn try_recv(&mut self) -> Result<Message, mpsc::error::TryRecvError> {
            self.rx.try_recv().map(|queued| queued.message)
        }
    }

    /// The socket-bridge slot is process-global; every test (in ANY module)
    /// that installs, clears, or asserts on it must hold this lock so
    /// parallel test threads don't steal each other's slot. tokio's `Mutex`
    /// (not std/parking_lot) because guards are held across await points for
    /// whole test bodies.
    pub static GLOBAL_SLOT_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    pub async fn lock_slot() -> tokio::sync::MutexGuard<'static, ()> {
        GLOBAL_SLOT_LOCK.lock().await
    }

    /// Install a fake connected brain into the process-global slot without a
    /// real WebSocket. Returns the receiver of the outgoing frame queue so
    /// the test can assert on emitted frames. Hold the slot lock first.
    pub fn install_socket_for_testing(state: &SharedState) -> TestBridgeReceiver {
        install_socket_with_capabilities_for_testing(state, &[])
    }

    /// [`install_socket_for_testing`] for a brain that announced
    /// `capabilities` in its hello. Hold the slot lock first.
    pub fn install_socket_with_capabilities_for_testing(
        state: &SharedState,
        capabilities: &[&str],
    ) -> TestBridgeReceiver {
        let (tx, rx) = mpsc::channel::<QueuedBridgeMessage>(MAX_BRIDGE_QUEUE_FRAMES);
        let conn_id = CONN_COUNTER.fetch_add(1, Ordering::SeqCst);
        let transport = SocketBridgeTransport::new(tx, conn_id);
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        install_socket_bridge(
            transport,
            shutdown_tx,
            BrainHello {
                brain_version: "0.0.0-test".to_string(),
                local_account_id: "local_acct_a".to_string(),
                capabilities: capabilities.iter().map(|c| (*c).to_string()).collect(),
                execution_hash: crate::command_manifest::headless_contract()
                    .expect("embedded contract")
                    .execution_hash()
                    .to_string(),
                contract_version: crate::command_manifest::headless_contract()
                    .expect("embedded contract")
                    .schema_version(),
            },
            Some(Arc::as_ptr(state) as usize),
            false,
        );
        TestBridgeReceiver { rx }
    }

    pub fn install_person_socket_for_testing(state: &SharedState, local_account_id: &str) -> TestBridgeReceiver {
        install_person_socket_with_capabilities_for_testing(state, local_account_id, &[])
    }

    pub fn install_person_socket_with_capabilities_for_testing(
        state: &SharedState, local_account_id: &str, capabilities: &[&str],
    ) -> TestBridgeReceiver {
        let (tx, rx) = mpsc::channel(MAX_BRIDGE_QUEUE_FRAMES);
        let transport = SocketBridgeTransport::new(tx, CONN_COUNTER.fetch_add(1, Ordering::SeqCst));
        let (shutdown, _) = watch::channel(false);
        install_socket_bridge(transport, shutdown, BrainHello { brain_version: "test".into(), local_account_id: local_account_id.into(), capabilities: capabilities.iter().map(|s| (*s).into()).collect(), execution_hash: String::new(), contract_version: 0 }, Some(Arc::as_ptr(state) as usize), true);
        TestBridgeReceiver { rx }
    }

    /// Clear the slot regardless of owner. Hold the slot lock first.
    pub fn clear_refusal_for_testing() {
        BRAIN_REFUSAL.write().take();
    }

    /// Record runtimes as if the connected brain had reported them failed.
    pub fn report_runtime_health_for_testing(health: BrainRuntimeHealth) {
        *BRAIN_RUNTIME_HEALTH.lock() = health;
    }

    pub fn report_failed_runtimes_for_testing(names: &[&str]) {
        record_runtime_health(
            &mut BRAIN_RUNTIME_HEALTH.lock(),
            names.iter().map(|name| (*name).to_string()).collect(),
            None,
            vec![],
            vec![],
        );
    }

    /// Signal the supervisor as if the account's brain had left three heartbeats
    /// unanswered.
    pub fn report_unresponsive_for_testing(local_account_id: &str) {
        record_unresponsive(local_account_id);
    }

    /// Record a refusal as if a brain had just been refused.
    pub fn refuse_for_testing(reason: &str) {
        let identity = |version: &str, contract_version: u32| BridgeIdentity {
            version: version.to_string(),
            protocol: BRIDGE_PROTOCOL_VERSION,
            contract_version,
            execution_hash: format!("hash-{contract_version}"),
        };
        record_refusal(BrainRefusal {
            reason: reason.to_string(),
            at_ms: now_ms(),
            brain: identity("brain-test", 2),
            server: identity("server-test", 3),
        });
    }

    pub fn clear_socket_for_testing() {
        SOCKET_BRIDGE.write().clear();
        let _ = READY.0.send(false);
        super::reset_brain_gauges(None);
    }

    /// Pretend the brain reported `runs` active runs just now.
    pub fn report_activity_for_testing(runs: Option<u32>) {
        match runs {
            Some(runs) => {
                super::BRAIN_ACTIVE_RUNS.store(i64::from(runs), Ordering::SeqCst);
                super::BRAIN_ACTIVITY_AT.store(super::now_ms(), Ordering::SeqCst);
            }
            None => super::reset_brain_gauges(None),
        }
    }

    /// Pretend the connected brain of `local_account_id` reported `runs` at `at_ms`.
    pub fn report_account_activity_for_testing(local_account_id: &str, runs: u32, at_ms: i64) {
        if let Some(slot) = SOCKET_BRIDGE.write().get_mut(local_account_id) {
            slot.activity = Some(super::BrainActivity { active_runs: runs, reported_at_ms: at_ms });
        }
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::test_support::lock_slot;
    use super::*;
    use crate::{
        deny_list::DenyList,
        event_bus::EventBus,
        idempotency::IdempotencyCache,
        jwt::{issue_scoped_jwt_for_test, issue_service_jwt},
        middleware, push, rate_limit,
        sync_bridge::SyncBridge,
        sync_registry::SyncTableRegistry,
        CompanionState,
    };
    use futures_util::{SinkExt, StreamExt};
    use serde_json::json;
    use std::net::SocketAddr;
    use tokio_tungstenite::tungstenite::{
        client::IntoClientRequest, http::Request, Message as WsMessage,
    };

    const SECRET: &[u8] = b"test-secret-32-bytes-exactly____";
    const ACCOUNT_ID: &str = "local_acct_a";

    #[tokio::test]
    async fn accepted_generation_survives_coalesced_hello_and_disconnect() {
        let _guard = lock_slot().await;
        test_support::clear_socket_for_testing();
        let before = accepted_brain_generation();
        let _socket = test_support::install_socket_for_testing(&test_state());
        test_support::clear_socket_for_testing();
        assert!(!bridge_ready());
        assert_eq!(accepted_brain_generation(), before + 1);
    }

    fn test_state() -> SharedState {
        Arc::new(CompanionState {
            secret: parking_lot::RwLock::new(SECRET.to_vec()),
            deny_list: Arc::new(DenyList::new()),
            renderer: None,
            runtime: crate::runtime::unwired(),
            idempotency: Arc::new(IdempotencyCache::new()),
            event_bus: EventBus::new(),
            sync_bridge: SyncBridge::new(),
            desktop_messages_bridge: crate::desktop_messages_bridge::DesktopMessagesBridge::new(),
            desktop_writes_bridge: crate::desktop_writes_bridge::DesktopWritesBridge::new(),
            sync_registry: SyncTableRegistry::with_defaults(),
            rate_limiter: rate_limit::RateLimiter::with_defaults(),
            push_tokens: push::PushTokenRegistry::new(),
        })
    }

    #[test]
    fn person_invalidations_and_revisions_publish_one_replayable_partition_frame() {
        let _guard = crate::security_store::test_guard();
        let person =
            crate::person_partition::PersonPartition::new("org".into(), "bridge-burst".into());
        let (_installed, _) =
            crate::person_partition::person_test_support::Installed::new(vec![person.clone()]);
        let state = test_state();
        let bridges = PersonBridges {
            writes: crate::desktop_writes_bridge::DesktopWritesBridge::new(),
            messages: crate::desktop_messages_bridge::DesktopMessagesBridge::new(),
            sync: SyncBridge::new(),
        };
        let super::super::event_bus::SubscribeResult::Ok { mut receiver, .. } =
            state.event_bus.subscribe(None, 0)
        else {
            panic!("subscribe");
        };
        for (topic, event, expected) in [
            (
                "sync://invalidate",
                json!({"table":"messages"}),
                json!({"table":"messages"}),
            ),
            (
                TRANSCRIPT_REVISION_TOPIC,
                json!({"sessionId":"revision-session","revision":4,"parts":["private"]}),
                json!({"sessionId":"revision-session","revision":4}),
            ),
        ] {
            route_person_respond(
                &state,
                &person.local_account_id,
                &bridges,
                "companion_event_publish",
                json!({"topic":topic,"event":event}),
            );
            let frame = receiver.try_recv().expect("one partition frame");
            assert_eq!(frame.event_type, topic);
            assert_eq!(frame.payload, expected);
            assert_eq!(
                frame.partition_account_id.as_deref(),
                Some(person.local_account_id.as_str())
            );
            assert!(frame.target_device_id.is_none());
            assert!(receiver.try_recv().is_err(), "no per-device copies");
            assert!(crate::person_chat::person_connection_visible(
                &frame,
                &format!("brain-{}", person.local_account_id),
                Some(&person.local_account_id)
            ));
            assert!(!crate::person_chat::person_connection_visible(
                &frame,
                "__service__",
                Some("operator")
            ));
            assert!(!crate::person_chat::person_connection_visible(
                &frame,
                "brain-other",
                Some("other")
            ));
        }
        let super::super::event_bus::SubscribeResult::Ok { replay, .. } =
            state.event_bus.subscribe(Some(0), 0)
        else {
            panic!("replay");
        };
        assert_eq!(replay.len(), 2);
    }

    /// Bind the bridge route on an ephemeral loopback port. Uses
    /// `into_make_service_with_connect_info` so the middleware sees the peer
    /// address (service tokens are loopback-gated).
    async fn serve_bridge(state: SharedState) -> SocketAddr {
        let router = axum::Router::new()
            .route(
                "/internal/bridge",
                axum::routing::any(super::ws_bridge_handler),
            )
            .layer(axum::middleware::from_fn_with_state(
                Arc::clone(&state),
                middleware::require_service_jwt,
            ))
            .with_state(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind ephemeral port");
        let addr = listener.local_addr().expect("local addr");
        tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });
        addr
    }

    fn service_token() -> String {
        let (token, _exp) = issue_service_jwt(SECRET, ACCOUNT_ID).expect("issue service jwt");
        token
    }

    type WsClient = tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >;

    fn authorized_request(addr: SocketAddr, token: &str) -> Request<()> {
        let request = format!("ws://{addr}/internal/bridge?token={token}")
            .into_client_request()
            .expect("valid bridge URL");
        request
    }

    async fn connect(addr: SocketAddr, token: &str) -> WsClient {
        let (ws, _resp) = tokio_tungstenite::connect_async(authorized_request(addr, token))
            .await
            .expect("ws connect");
        ws
    }

    fn hello_frame() -> String {
        let contract = crate::command_manifest::headless_contract().expect("embedded contract");
        serde_json::to_string(&json!({
            "v": BRIDGE_PROTOCOL_VERSION, "type": "hello", "role": "brain", "brainVersion": "0.0.0-test",
            "protocol": BRIDGE_PROTOCOL_VERSION, "accountId": ACCOUNT_ID,
            "capabilities": ["sync", "messages", "writes"],
            "executionHash": contract.execution_hash(),
            "contractVersion": contract.schema_version()
        }))
        .unwrap()
    }

    /// Send hello, read frames until hello_ack (skipping pings).
    async fn handshake(ws: &mut WsClient) -> Value {
        ws.send(WsMessage::Text(hello_frame().into()))
            .await
            .expect("send hello");
        loop {
            let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await
                .expect("hello_ack timeout")
                .expect("socket closed before hello_ack")
                .expect("ws frame err");
            if let WsMessage::Text(text) = msg {
                let v: Value = serde_json::from_str(text.as_str()).expect("parse frame");
                if v["type"] == "hello_ack" {
                    return v;
                }
            }
        }
    }

    /// Wait until the global slot reports connected (the handler installs it
    /// right after sending hello_ack, so one ack read is almost enough — poll
    /// to be robust).
    async fn wait_connected() {
        for _ in 0..100 {
            if bridge_connected() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("bridge never reported connected");
    }

    async fn wait_disconnected() {
        for _ in 0..100 {
            if !bridge_connected() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("bridge never reported disconnected");
    }

    // ── Golden fixtures — the cross-language wire contract ────────────────────

    #[test]
    fn p5_legacy_bridge_wire_fixtures_stay_identical() {
        golden_fixtures_roundtrip_through_the_frame_enum();
        golden_respond_payloads_parse_into_the_bridge_response_structs();
    }

    #[tokio::test]
    async fn p5_stale_child_hello_cannot_displace_the_live_account_slot() {
        let _guard = lock_slot().await; test_support::clear_socket_for_testing();
        let state = test_state();
        let account = "pb_aaaaaaaaaaaaaaaaaaaaaaaa";
        let authority = crate::person_partition::PersonBrainAuthority::new(account.into());
        let first = authority.begin_child().unwrap();
        let stale = authority.current().unwrap();
        drop(first);
        let _current = authority.begin_child().unwrap();
        let current = authority.current().unwrap();
        let _socket = test_support::install_person_socket_for_testing(&state, account);
        let conn = SOCKET_BRIDGE.read().get(account).unwrap().transport.conn_id;
        let hello = SOCKET_BRIDGE.read().get(account).unwrap().hello.clone();
        let (tx, _rx) = mpsc::channel(MAX_BRIDGE_QUEUE_FRAMES);
        let replacement = SocketBridgeTransport::new(tx, CONN_COUNTER.fetch_add(1, Ordering::SeqCst));
        let replacement_id = replacement.conn_id;
        let (shutdown, _) = watch::channel(false);
        assert!(!authority.admit(&stale, || install_socket_bridge(replacement.clone(), shutdown.clone(), hello.clone(), None, true)));
        assert_eq!(SOCKET_BRIDGE.read().get(account).unwrap().transport.conn_id, conn);
        assert!(authority.admit(&current, || install_socket_bridge(replacement, shutdown, hello, None, true)));
        assert_eq!(SOCKET_BRIDGE.read().get(account).unwrap().transport.conn_id, replacement_id);
        authority.stop();
        assert!(!account_connected(account));
    }

    #[tokio::test]
    async fn p5_two_person_bridges_reject_cross_slot_responses_and_never_fallback() {
        let _guard = lock_slot().await;
        test_support::clear_socket_for_testing();
        let state = test_state();
        let mut operator = test_support::install_socket_for_testing(&state);
        let a = crate::person_partition::PersonPartition::new("org".into(), "a".into());
        let b = crate::person_partition::PersonPartition::new("org".into(), "b".into());
        let mut a_socket = test_support::install_person_socket_for_testing(&state, &a.local_account_id);
        let mut b_socket = test_support::install_person_socket_for_testing(&state, &b.local_account_id);
        let transport_a = SOCKET_BRIDGE.read().get(&a.local_account_id).unwrap().transport.clone();
        let transport_b = SOCKET_BRIDGE.read().get(&b.local_account_id).unwrap().transport.clone();
        assert_eq!(current_brain_account_id().as_deref(), Some("local_acct_a"));
        for kind in ["writes", "messages", "sync"] {
            let state_copy = state.clone(); let a_copy = a.clone();
            let request = tokio::spawn(crate::person_partition::scope(Some(a.clone()), async move {
                let transport = resolve_bridge_transport(&state_copy).unwrap();
                match kind {
                    "writes" => writes_bridge(&state_copy).dispatch(transport.as_ref(), "pet_get", json!({}), Duration::from_secs(2)).await,
                    "messages" => messages_bridge(&state_copy).list_sessions(transport.as_ref(), 20, 0, None, Duration::from_secs(2)).await,
                    _ => sync_bridge(&state_copy).pull(transport.as_ref(), "messages".into(), 0, a_copy.local_account_id, None, None, Duration::from_secs(2)).await,
                }
            }));
            let outgoing = tokio::time::timeout(Duration::from_secs(1), a_socket.recv()).await.unwrap().unwrap();
            let Message::Text(text) = outgoing else { panic!("expected event"); };
            let event: Value = serde_json::from_str(text.as_str()).unwrap();
            let id = event["payload"]["requestId"].as_str().or_else(|| event["payload"]["request_id"].as_str()).unwrap();
            let command = match kind { "writes" => "companion_desktop_write_response", "messages" => "companion_message_response", _ => "companion_sync_pull_response" };
            let response = json!({"v": BRIDGE_PROTOCOL_VERSION, "type":"respond", "command":command,
                "payload":{"requestId":id, "result":{"owner":"a"}, "delta":{"owner":"a"}, "error":null}}).to_string();
            let forged = response.replace("\"owner\":\"a\"", "\"owner\":\"intruder\"");
            handle_brain_frame(&state, &forged, &transport_b, &b.local_account_id);
            let operator_transport = socket_bridge_transport().unwrap();
            handle_brain_frame(&state, &forged, &operator_transport, "local_acct_a");
            assert!(!request.is_finished(), "cross-slot response must not resolve {kind}");
            handle_brain_frame(&state, &response, &transport_a, &a.local_account_id);
            assert_eq!(request.await.unwrap().unwrap(), json!({"owner":"a"}));
            assert!(b_socket.try_recv().is_err()); assert!(operator.try_recv().is_err());
        }
        disconnect_account(&a.local_account_id);
        crate::person_partition::scope(Some(a), async {
            assert!(resolve_bridge_transport(&state).is_err());
            assert!(crate::data_plane::DataPlane::pick(&state).is_none());
        }).await;
        assert!(bridge_connected(), "operator still connected");
        test_support::clear_socket_for_testing();
    }

    #[test]
    fn golden_fixtures_roundtrip_through_the_frame_enum() {
        let raw = include_str!("../../../cli/src/serve/fixtures/bridge-frames.json");
        let fixture: Value = serde_json::from_str(raw).expect("fixture parses");
        assert_eq!(
            fixture["protocol"], BRIDGE_PROTOCOL_VERSION,
            "fixture protocol matches the server"
        );

        let frames = fixture["frames"].as_object().expect("frames object");
        assert!(!frames.is_empty(), "fixture has frames");
        // The brain's constant is held to the same value by `protocol.test.ts`.
        assert_eq!(
            frames["hello"]["executionHash"],
            crate::command_manifest::headless_contract()
                .expect("embedded contract")
                .execution_hash(),
            "both sides execute the same commands"
        );
        for (name, frame_value) in frames {
            let frame: BridgeFrame = serde_json::from_value(frame_value.clone())
                .unwrap_or_else(|e| panic!("fixture frame {name} must parse: {e}"));
            let reserialized =
                serde_json::to_value(&frame).unwrap_or_else(|e| panic!("reserialize {name}: {e}"));
            assert_eq!(
                &reserialized, frame_value,
                "fixture frame {name} must roundtrip byte-identically"
            );
        }
    }

    #[test]
    fn golden_respond_payloads_parse_into_the_bridge_response_structs() {
        let raw = include_str!("../../../cli/src/serve/fixtures/bridge-frames.json");
        let fixture: Value = serde_json::from_str(raw).expect("fixture parses");
        let frames = &fixture["frames"];

        let sync: crate::sync_bridge::SyncPullResponse =
            serde_json::from_value(frames["respondSyncPull"]["payload"].clone())
                .expect("sync respond payload parses (camelCase requestId alias)");
        assert_eq!(sync.request_id, "11111111-1111-4111-8111-111111111111");

        let msg: crate::desktop_messages_bridge::MessageBridgeResponse =
            serde_json::from_value(frames["respondMessage"]["payload"].clone())
                .expect("message respond payload parses");
        assert_eq!(msg.request_id, "33333333-3333-4333-8333-333333333333");

        let write: crate::desktop_writes_bridge::DesktopWriteResponse =
            serde_json::from_value(frames["respondDesktopWrite"]["payload"].clone())
                .expect("write respond payload parses");
        assert_eq!(write.request_id, "22222222-2222-4222-8222-222222222222");
        assert!(write.error.is_some());

        // The frame that had no arm. `respondSessionMedia` was always emitted
        // by the brain and always dropped here, so every attachment read on a
        // headless host timed out after thirty seconds.
        let media = media_response_from_payload(frames["respondSessionMedia"]["payload"].clone())
            .expect("media respond payload parses");
        assert_eq!(media.request_id, "33333333-3333-4333-8333-333333333333");
        assert_eq!(media.bytes, b"cognia");
        assert_eq!(media.media_type, "image/png");
        assert_eq!(media.etag.as_deref(), Some("\"deadbeef:canonical\""));
        assert!(media.error.is_none());
    }

    /// Every `respond` command the brain can emit must have an arm here.
    ///
    /// This is the gate the media bug got through. `respondSessionMedia` was
    /// emitted by the brain for as long as the feature existed and `route_respond`
    /// never matched it, so the frame hit the `other =>` warning, the oneshot in
    /// `pending_media` was never resolved, and the read timed out. Nothing failed:
    /// not the catalog parity test, not the AsyncAPI frame-set check, because both
    /// describe frame *types* and this is a `command` inside one type.
    ///
    /// The golden fixture is the cross-language list of what the brain sends, so
    /// scanning this file's own `route_respond` for each of its respond commands
    /// closes the loop without a second hand-kept table.
    #[test]
    fn every_respond_command_in_the_golden_fixture_has_a_route_arm() {
        let source = include_str!("ws_bridge.rs");
        let routing = source
            .split_once("fn route_respond(")
            .expect("route_respond exists")
            .1;
        let body = routing
            .split_once("\n}")
            .expect("route_respond has a body")
            .0;

        let raw = include_str!("../../../cli/src/serve/fixtures/bridge-frames.json");
        let fixture: Value = serde_json::from_str(raw).expect("fixture parses");

        let mut unrouted: Vec<String> = Vec::new();
        let mut scanned = 0usize;
        for frame in fixture["frames"]
            .as_object()
            .expect("frames is an object")
            .values()
        {
            if frame["type"].as_str() != Some("respond") {
                continue;
            }
            let command = frame["command"]
                .as_str()
                .expect("respond frames name a command");
            scanned += 1;
            if !body.contains(&format!("\"{command}\"")) {
                unrouted.push(command.to_string());
            }
        }
        // An empty `unrouted` also describes a walk that saw nothing, which is
        // what a renamed fixture key or a changed `route_respond` signature
        // would silently produce.
        assert!(
            scanned >= 4,
            "expected at least the four known respond fixtures, scanned {scanned}"
        );
        assert!(
            unrouted.is_empty(),
            "respond commands the brain sends with no arm in route_respond: {unrouted:?}. \
             A frame with no arm is logged and dropped, so whatever awaits it hangs."
        );
    }

    #[test]
    fn media_payloads_are_refused_before_they_can_allocate_or_mislead() {
        // Oversize is judged on the ENCODED length. Decoding first to measure
        // it would allocate exactly what the cap exists to refuse.
        let huge = "A".repeat(super::super::desktop_messages_bridge::MAX_MEDIA_BYTES * 2);
        let err = media_response_from_payload(serde_json::json!({
            "requestId": "r1",
            "bodyBase64": huge,
        }))
        .expect_err("an oversized body is refused");
        assert!(err.contains("too large"), "{err}");

        let err = media_response_from_payload(serde_json::json!({
            "requestId": "r1",
            "bodyBase64": "not base64!!",
        }))
        .expect_err("a malformed body is refused rather than silently emptied");
        assert!(err.contains("base64"), "{err}");

        // A missing request id cannot resolve anything, so it is an error and
        // not a response addressed to nobody.
        assert!(media_response_from_payload(serde_json::json!({ "bodyBase64": "" })).is_err());

        // An error-only answer keeps its error and carries no bytes.
        let denied = media_response_from_payload(serde_json::json!({
            "requestId": "r1",
            "bodyBase64": "",
            "error": "MEDIA_NOT_FOUND",
        }))
        .expect("an error answer parses");
        assert!(denied.bytes.is_empty());
        assert_eq!(denied.error.as_deref(), Some("MEDIA_NOT_FOUND"));
    }

    // ── Handshake ─────────────────────────────────────────────────────────────

    #[tokio::test]
    async fn device_scope_token_is_rejected_before_upgrade() {
        let _guard = lock_slot().await;
        let state = test_state();
        let addr = serve_bridge(state).await;
        let device = issue_scoped_jwt_for_test(SECRET, "device", "phone-1", ACCOUNT_ID)
            .expect("device-scoped jwt");
        let result = tokio_tungstenite::connect_async(authorized_request(addr, &device)).await;
        assert!(
            result.is_err(),
            "device-scope token must not open the bridge"
        );
    }

    #[tokio::test]
    async fn hello_gets_hello_ack_and_installs_the_slot() {
        let _guard = lock_slot().await;
        let state = test_state();
        let addr = serve_bridge(state).await;
        let mut ws = connect(addr, &service_token()).await;
        // A brain refused earlier stops being reported once one is accepted.
        test_support::refuse_for_testing("contract_mismatch");

        let ack = handshake(&mut ws).await;
        assert_eq!(ack["v"], BRIDGE_PROTOCOL_VERSION);
        assert_eq!(ack["protocol"], BRIDGE_PROTOCOL_VERSION);
        assert_eq!(ack["accountId"], ACCOUNT_ID);
        assert!(ack["serverVersion"].as_str().is_some_and(|s| !s.is_empty()));

        wait_connected().await;
        assert!(socket_bridge_transport().is_some());
        assert!(
            brain_refusal().is_none(),
            "an accepted brain clears the refusal"
        );
        let hello = brain_hello().expect("hello metadata");
        assert_eq!(hello.brain_version, "0.0.0-test");
        assert_eq!(hello.capabilities, vec!["sync", "messages", "writes"]);
        let contract = crate::command_manifest::headless_contract().expect("embedded contract");
        assert_eq!(hello.execution_hash, contract.execution_hash());
        assert_eq!(hello.contract_version, contract.schema_version());
        assert_eq!(serde_json::to_value(&hello).unwrap()["account_id"], ACCOUNT_ID);

        ws.close(None).await.ok();
        wait_disconnected().await;
    }

    /// The server tells a refused brain why in a `hello_refused` frame, then
    /// closes 1002.
    async fn expect_refusal(ws: &mut WsClient, reason: &str) {
        async fn next(ws: &mut WsClient) -> WsMessage {
            tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await
                .expect("frame timeout")
                .expect("stream ended")
                .expect("ws frame err")
        }
        match next(ws).await {
            WsMessage::Text(text) => {
                let frame: BridgeFrame = serde_json::from_str(text.as_str()).expect("frame");
                match frame {
                    BridgeFrame::HelloRefused {
                        reason: got,
                        protocol,
                        ..
                    } => {
                        assert_eq!(got, reason);
                        assert_eq!(protocol, BRIDGE_PROTOCOL_VERSION);
                    }
                    other => panic!("expected hello_refused, got {other:?}"),
                }
            }
            other => panic!("expected hello_refused, got {other:?}"),
        }
        match next(ws).await {
            WsMessage::Close(Some(frame)) => {
                assert_eq!(u16::from(frame.code), CLOSE_PROTOCOL_ERROR);
            }
            other => panic!("expected close frame, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn protocol_mismatch_closes_with_1002() {
        let _guard = lock_slot().await;
        test_support::clear_socket_for_testing();
        let state = test_state();
        let addr = serve_bridge(state).await;
        let mut ws = connect(addr, &service_token()).await;

        let bad_hello = serde_json::to_string(&json!({
            "v": BRIDGE_PROTOCOL_VERSION, "type": "hello", "role": "brain", "brainVersion": "x",
            "protocol": 99, "accountId": ACCOUNT_ID, "capabilities": [],
            "executionHash": "mismatch", "contractVersion": 1
        }))
        .unwrap();
        ws.send(WsMessage::Text(bad_hello.into())).await.unwrap();

        expect_refusal(&mut ws, "protocol_mismatch").await;
        assert!(!bridge_connected(), "mismatched brain must not install");
        let refusal = brain_refusal().expect("the refusal is recorded");
        assert_eq!(refusal.reason, "protocol_mismatch");
        assert_eq!(refusal.brain.version, "x");
        assert_eq!(refusal.server.version, env!("CARGO_PKG_VERSION"));
    }

    /// A brain on this contract version that executes other commands is
    /// refused, and so is one that names no hash at all, or only the hash of
    /// the whole catalog.
    #[tokio::test]
    async fn execution_mismatch_closes_with_1002() {
        let _guard = lock_slot().await;
        test_support::clear_socket_for_testing();
        let addr = serve_bridge(test_state()).await;
        let contract = crate::command_manifest::headless_contract().expect("embedded contract");

        for (identity, reported) in [
            (
                json!({ "executionHash": "stale-commands" }),
                "stale-commands",
            ),
            (json!({ "catalogHash": contract.catalog_hash() }), ""),
        ] {
            test_support::clear_refusal_for_testing();
            let mut hello = json!({
                "v": BRIDGE_PROTOCOL_VERSION, "type": "hello", "role": "brain", "brainVersion": "x",
                "protocol": BRIDGE_PROTOCOL_VERSION, "accountId": ACCOUNT_ID, "capabilities": [],
                "contractVersion": contract.schema_version()
            });
            hello
                .as_object_mut()
                .unwrap()
                .extend(identity.as_object().unwrap().clone());
            let mut ws = connect(addr, &service_token()).await;
            ws.send(WsMessage::Text(hello.to_string().into()))
                .await
                .unwrap();

            expect_refusal(&mut ws, "contract_mismatch").await;
            assert!(!bridge_connected(), "stale brain must not install");
            let refusal = brain_refusal().expect("the refusal is recorded");
            assert_eq!(refusal.reason, "contract_mismatch");
            assert_eq!(refusal.brain.version, "x");
            assert_eq!(refusal.brain.execution_hash, reported);
            assert_eq!(refusal.server.version, env!("CARGO_PKG_VERSION"));
            assert_eq!(refusal.server.execution_hash, contract.execution_hash());
        }
    }

    #[tokio::test]
    async fn missing_hello_times_out_with_1002() {
        let _guard = lock_slot().await;
        let state = test_state();
        let addr = serve_bridge(state).await;
        let mut ws = connect(addr, &service_token()).await;

        // Send nothing; the (test-shortened) hello timeout must close 1002.
        let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("close timeout")
            .expect("stream ended")
            .expect("ws frame err");
        match msg {
            WsMessage::Close(Some(frame)) => {
                assert_eq!(u16::from(frame.code), CLOSE_PROTOCOL_ERROR);
            }
            other => panic!("expected close frame, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn account_mismatch_closes_with_1008() {
        let _guard = lock_slot().await;
        let state = test_state();
        let addr = serve_bridge(state).await;
        let mut ws = connect(addr, &service_token()).await;

        let wrong_account = serde_json::to_string(&json!({
            "v": BRIDGE_PROTOCOL_VERSION, "type": "hello", "role": "brain", "brainVersion": "x",
            "protocol": BRIDGE_PROTOCOL_VERSION, "accountId": "some_other_account", "capabilities": [],
            "executionHash": crate::command_manifest::headless_contract().expect("contract").execution_hash(),
            "contractVersion": crate::command_manifest::headless_contract().expect("contract").schema_version()
        }))
        .unwrap();
        ws.send(WsMessage::Text(wrong_account.into()))
            .await
            .unwrap();

        let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("close timeout")
            .expect("stream ended")
            .expect("ws frame err");
        match msg {
            WsMessage::Close(Some(frame)) => {
                assert_eq!(u16::from(frame.code), CLOSE_POLICY_VIOLATION);
            }
            other => panic!("expected close frame, got {other:?}"),
        }
    }

    // ── Full sync_pull roundtrip through the socket transport ────────────────

    #[tokio::test]
    async fn sync_pull_roundtrips_through_a_connected_fake_brain() {
        let _guard = lock_slot().await;
        let state = test_state();
        let addr = serve_bridge(Arc::clone(&state)).await;
        let mut ws = connect(addr, &service_token()).await;
        handshake(&mut ws).await;
        wait_connected().await;

        // Kick off the pull through the installed socket transport — exactly
        // what the RPC arm will do once R4/R5 rewire `resolve_bridge_transport`.
        let transport = socket_bridge_transport().expect("socket transport installed");
        let bridge = Arc::clone(&state.sync_bridge);
        let pull = tokio::spawn(async move {
            bridge
                .pull(
                    transport.as_ref(),
                    "sessions".into(),
                    7,
                    ACCOUNT_ID.into(),
                    Some(1),
                    Some("resume-position".into()),
                    Duration::from_secs(5),
                )
                .await
        });

        // Fake brain: receive the event frame, assert the snake_case payload,
        // respond with the camelCase Tauri-command args (what the TS
        // installers send verbatim).
        let request_id = loop {
            let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await
                .expect("event timeout")
                .expect("socket closed")
                .expect("ws frame err");
            if let WsMessage::Text(text) = msg {
                let v: Value = serde_json::from_str(text.as_str()).unwrap();
                if v["type"] == "event" {
                    assert_eq!(v["event"], "companion://sync-pull-request");
                    assert_eq!(v["payload"]["table"], "sessions");
                    assert_eq!(v["payload"]["since"], 7);
                    assert_eq!(v["payload"]["account_id"], ACCOUNT_ID);
                    assert_eq!(v["payload"]["cursor"], "resume-position");
                    break v["payload"]["request_id"].as_str().unwrap().to_string();
                }
            }
        };

        let respond = serde_json::to_string(&json!({
            "v": BRIDGE_PROTOCOL_VERSION, "type": "respond", "command": "companion_sync_pull_response",
            "payload": { "requestId": request_id, "delta": { "rows": [1, 2] }, "error": null }
        }))
        .unwrap();
        ws.send(WsMessage::Text(respond.into())).await.unwrap();

        let delta = pull.await.expect("join").expect("pull succeeds");
        assert_eq!(delta, json!({ "rows": [1, 2] }));

        ws.close(None).await.ok();
        wait_disconnected().await;
    }

    // ── Single-connection replacement + disconnect cleanup ───────────────────

    #[tokio::test]
    async fn new_brain_connection_replaces_and_closes_the_old() {
        let _guard = lock_slot().await;
        let state = test_state();
        let addr = serve_bridge(state).await;

        let mut brain_a = connect(addr, &service_token()).await;
        handshake(&mut brain_a).await;
        wait_connected().await;
        let first = socket_bridge_transport().expect("first transport");
        let mut first_request = first
            .reserve_request()
            .expect("first connection accepts requests");

        let mut brain_b = connect(addr, &service_token()).await;
        handshake(&mut brain_b).await;

        // A gets closed by the replacement.
        let mut a_closed = false;
        for _ in 0..50 {
            match tokio::time::timeout(Duration::from_secs(5), brain_a.next()).await {
                Ok(Some(Ok(WsMessage::Close(_)))) | Ok(None) => {
                    a_closed = true;
                    break;
                }
                Ok(Some(Ok(_))) => continue,
                Ok(Some(Err(_))) => {
                    a_closed = true;
                    break;
                }
                Err(_) => break,
            }
        }
        assert!(
            a_closed,
            "old brain connection must be closed on replacement"
        );

        // The slot now belongs to B (different connection id).
        assert!(bridge_connected());
        let second = socket_bridge_transport().expect("second transport");
        assert_ne!(
            first.conn_id, second.conn_id,
            "slot must belong to the new connection"
        );
        tokio::time::timeout(Duration::from_secs(1), first_request.disconnected())
            .await
            .expect("replacement cancels only the old connection's requests");
        let late_request_error = match first.reserve_request() {
            Ok(_) => panic!("replaced transport must reject late requests"),
            Err(error) => error,
        };
        assert!(late_request_error.contains("disconnected"));
        let mut second_request = second
            .reserve_request()
            .expect("replacement connection accepts requests");
        assert!(
            tokio::time::timeout(Duration::from_millis(50), second_request.disconnected())
                .await
                .is_err(),
            "replacement must not cancel the new connection's requests"
        );

        // B disconnecting clears the slot.
        brain_b.close(None).await.ok();
        wait_disconnected().await;
        tokio::time::timeout(Duration::from_secs(1), second_request.disconnected())
            .await
            .expect("disconnect cancels the active connection's requests");
        assert!(socket_bridge_transport().is_none());
    }

    #[tokio::test]
    async fn resetting_a_modern_brain_never_publishes_legacy_ready_health() {
        let _guard = test_support::lock_slot().await;
        reset_brain_gauges(Some(false));
        std::thread::scope(|scope| {
            scope.spawn(|| {
                for _ in 0..10_000 {
                    reset_brain_gauges(Some(false));
                }
            });
            for _ in 0..10_000 {
                assert!(!brain_runtime_health().required_ready());
            }
        });
        reset_brain_gauges(None);
        assert!(brain_runtime_health().required_ready());
    }

    #[test]
    fn three_unanswered_heartbeats_in_a_row_make_the_brain_unresponsive() {
        let mut missed = 0;
        // The first tick has sent nothing yet, so nothing went unanswered.
        assert!(!heartbeat_missed(&mut missed, false, false));
        assert!(!heartbeat_missed(&mut missed, false, true));
        assert!(!heartbeat_missed(&mut missed, false, true));
        // One pong in between starts the count over.
        assert!(!heartbeat_missed(&mut missed, true, true));
        assert_eq!(missed, 0);
        assert!(!heartbeat_missed(&mut missed, false, true));
        assert!(!heartbeat_missed(&mut missed, false, true));
        assert!(heartbeat_missed(&mut missed, false, true));
        assert_eq!(missed, MISSED_PONG_LIMIT);
        assert_eq!(
            u64::from(MISSED_PONG_LIMIT) * HEARTBEAT_SECS,
            75,
            "ADR-0260 §4.4: 75 seconds"
        );
    }

    #[tokio::test]
    async fn a_pong_reports_what_the_start_holds_and_a_disconnect_forgets_it() {
        let _guard = test_support::lock_slot().await;
        let state = test_state();
        let _receiver = test_support::install_socket_for_testing(&state);
        let transport = socket_bridge_transport().unwrap();
        assert_eq!(brain_startup_holds(), None);

        let plain = json!({ "v": BRIDGE_PROTOCOL_VERSION, "type": "pong", "ts": 1 });
        assert!(handle_brain_frame(
            &state,
            &plain.to_string(),
            &transport,
            ACCOUNT_ID
        ));
        assert_eq!(
            brain_startup_holds(),
            None,
            "a brain without a decision reports none"
        );
        assert_eq!(brain_queued_work(), None, "and one that counted nothing yet");

        let held = json!({
            "v": BRIDGE_PROTOCOL_VERSION, "type": "pong", "ts": 2,
            "heldPlugins": 4, "heldReplays": 7, "queuedWork": 3,
        });
        assert!(handle_brain_frame(
            &state,
            &held.to_string(),
            &transport,
            ACCOUNT_ID
        ));
        assert_eq!(
            brain_startup_holds(),
            Some(BrainStartupHolds {
                plugins: 4,
                replays: 7
            })
        );
        assert_eq!(brain_queued_work(), Some(3));
        let ping = json!({ "v": BRIDGE_PROTOCOL_VERSION, "type": "ping", "ts": 3 });
        assert!(!handle_brain_frame(
            &state,
            &ping.to_string(),
            &transport,
            ACCOUNT_ID
        ));
        assert!(!handle_brain_frame(
            &state, "not json", &transport, ACCOUNT_ID
        ));

        test_support::clear_socket_for_testing();
        assert_eq!(brain_startup_holds(), None);
    }

    #[tokio::test]
    async fn person_bootstrap_is_connection_scoped_and_requires_healthy_runtimes() {
        let _guard = test_support::lock_slot().await;
        let state = test_state();
        let account = "pb_bootstrap";
        let install = || test_support::install_person_socket_with_capabilities_for_testing(
            &state, account, &["runtime-health"],
        );
        let _receiver = install();
        let transport = SOCKET_BRIDGE.read().get(account).unwrap().transport.clone();
        let ready = || connected_person_runtime_health(account).unwrap().required_ready();
        let report = |failed: Vec<&str>| {
            let pong = json!({ "v": BRIDGE_PROTOCOL_VERSION, "type": "pong", "ts": 1,
                "bootstrapped": true, "failedRequiredRuntimes": failed });
            handle_brain_frame(&state, &pong.to_string(), &transport, account);
        };
        assert!(!ready());
        report(vec!["desktop-sync-source"]);
        assert!(!ready());
        report(vec![]);
        assert!(ready());
        let _replacement = install();
        report(vec![]);
        assert!(!ready(), "a stale pong unblocked a replacement connection");
        disconnect_account(account);
        assert!(connected_person_runtime_health(account).is_none());
    }

    #[tokio::test]
    async fn bootstrap_health_is_gated_from_hello_and_replacement_resets_it() {
        let _guard = test_support::lock_slot().await;
        let state = test_state();
        let _receiver =
            test_support::install_socket_with_capabilities_for_testing(&state, &["runtime-health"]);
        let transport = socket_bridge_transport().unwrap();
        assert_eq!(brain_runtime_health().bootstrapped, Some(false));
        assert!(!brain_runtime_health().required_ready());
        let report = |extra: Value| {
            let mut pong = json!({ "v": BRIDGE_PROTOCOL_VERSION, "type": "pong", "ts": 1 });
            pong.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            handle_brain_frame(&state, &pong.to_string(), &transport, ACCOUNT_ID);
        };
        report(json!({}));
        assert!(
            !brain_runtime_health().required_ready(),
            "new brains cannot erase their bootstrap gate"
        );
        report(
            json!({ "bootstrapped": true, "failedRequiredRuntimes": ["scheduler", "scheduler", ""], "failedRuntimes": ["backup-scheduler"], "restartingRequiredRuntimes": ["desktop-sync-source"] }),
        );
        assert_eq!(brain_runtime_health().failed_required, vec!["scheduler"]);
        assert_eq!(
            brain_runtime_health().restarting_required,
            vec!["desktop-sync-source"]
        );
        assert!(!brain_runtime_health().required_ready());
        report(json!({ "bootstrapped": true }));
        assert!(brain_runtime_health().required_ready());
        let _replacement =
            test_support::install_socket_with_capabilities_for_testing(&state, &["runtime-health"]);
        assert_eq!(brain_runtime_health().bootstrapped, Some(false));
        report(json!({ "bootstrapped": true }));
        assert_eq!(
            brain_runtime_health().bootstrapped,
            Some(false),
            "replaced socket cannot mark its successor ready"
        );
        let _legacy = test_support::install_socket_for_testing(&state);
        assert_eq!(brain_runtime_health().bootstrapped, None);
        assert!(brain_runtime_health().required_ready());
        test_support::clear_socket_for_testing();
    }

    // ── Pong metrics ──────────────────────────────────────────────────────────

    #[tokio::test]
    async fn pong_updates_the_rss_gauge() {
        let _guard = lock_slot().await;
        let state = test_state();
        let addr = serve_bridge(state).await;
        let mut ws = connect(addr, &service_token()).await;
        handshake(&mut ws).await;
        wait_connected().await;

        assert_eq!(brain_activity(), None, "no report before the first pong");
        let pong = serde_json::to_string(&json!({
            "v": BRIDGE_PROTOCOL_VERSION, "type": "pong", "ts": 123, "rssBytes": 987654321_u64, "lastFlushAt": 456, "activeRuns": 2
        }))
        .unwrap();
        ws.send(WsMessage::Text(pong.into())).await.unwrap();

        let mut seen = false;
        for _ in 0..100 {
            if brain_rss_bytes() == 987654321 {
                seen = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(seen, "pong rssBytes must land in the gauge");
        assert_eq!(brain_activity().map(|a| a.active_runs), Some(2));

        // Disconnect resets the gauges: an absent brain reports nothing.
        ws.close(None).await.ok();
        wait_disconnected().await;
        assert_eq!(brain_rss_bytes(), 0);
        assert_eq!(brain_activity(), None);
    }

    #[tokio::test]
    async fn a_person_brain_pong_records_its_own_runs_not_the_operator_gauge() {
        let _guard = lock_slot().await;
        test_support::clear_socket_for_testing();
        let state = test_state();
        let _person = test_support::install_person_socket_for_testing(&state, "pb_runs");
        assert_eq!(account_activity("pb_runs"), None, "no report before the first pong");
        assert_eq!(person_activities(), vec![None]);
        let transport = SOCKET_BRIDGE.read().get("pb_runs").unwrap().transport.clone();
        let pong = json!({
            "v": BRIDGE_PROTOCOL_VERSION, "type": "pong", "ts": 1, "rssBytes": 5, "lastFlushAt": 0, "activeRuns": 3
        })
        .to_string();
        handle_brain_frame(&state, &pong, &transport, "pb_runs");
        let report = account_activity("pb_runs").expect("reported");
        assert_eq!(report.active_runs, 3);
        assert_eq!(person_activities(), vec![Some(report)]);
        // A member's turns are not the operator brain's runs.
        assert_eq!(brain_activity(), None);
        assert_eq!(account_rss_bytes("pb_runs"), 5);
        test_support::clear_socket_for_testing();
        assert_eq!(account_activity("pb_runs"), None);
    }

    /// H13: a brain that stops reading blocks the write for good. The
    /// heartbeat still ends the connection, frees the slot and reports the
    /// brain to its supervisor, and nobody else's.
    #[tokio::test]
    async fn a_brain_that_stops_reading_is_reported_while_a_write_is_blocked() {
        let _guard = lock_slot().await;
        test_support::clear_socket_for_testing();
        let addr = serve_bridge(test_state()).await;
        let mut brain = connect(addr, &service_token()).await;
        handshake(&mut brain).await;
        wait_connected().await;
        let mut reported = watch_unresponsive(ACCOUNT_ID);
        let mut other = watch_unresponsive("someone-else");
        fill_the_socket(&socket_bridge_transport().unwrap()).await;

        tokio::time::pause();
        tokio::time::timeout(Duration::from_secs(5 * HEARTBEAT_SECS), reported.reported())
            .await
            .expect("the blocked write held up the heartbeat");
        assert!(!bridge_connected());
        let elsewhere = tokio::time::timeout(Duration::from_secs(1), other.reported()).await;
        assert!(elsewhere.is_err());
        drop(brain);
    }

    /// H13: nor does it hold up its replacement's takeover.
    #[tokio::test]
    async fn a_replaced_connection_ends_while_its_write_is_blocked() {
        let _guard = lock_slot().await;
        test_support::clear_socket_for_testing();
        let addr = serve_bridge(test_state()).await;
        let mut old = connect(addr, &service_token()).await;
        handshake(&mut old).await;
        wait_connected().await;
        let blocked = socket_bridge_transport().unwrap();
        fill_the_socket(&blocked).await;

        let mut new = connect(addr, &service_token()).await;
        handshake(&mut new).await;
        // Its pump owns the queue's receiver: closed means the pump is gone.
        tokio::time::timeout(Duration::from_secs(5), blocked.tx.closed())
            .await
            .expect("the old connection's pump is still blocked");
        assert!(bridge_connected(), "the new connection keeps the slot");
        test_support::clear_socket_for_testing();
        drop(old);
    }

    /// Queue more than loopback buffers hold, and let the pump run into it.
    async fn fill_the_socket(transport: &SocketBridgeTransport) {
        for _ in 0..3 {
            transport
                .emit("test://filler", json!("x".repeat(15 * 1024 * 1024)))
                .unwrap();
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(
            transport.queued_bytes.available_permits() < MAX_BRIDGE_QUEUE_BYTES,
            "the write is not blocked"
        );
    }

    #[tokio::test]
    async fn an_activity_request_pings_only_the_named_person_slot() {
        let _guard = lock_slot().await;
        test_support::clear_socket_for_testing();
        let state = test_state();
        let mut operator = test_support::install_socket_for_testing(&state);
        let mut person = test_support::install_person_socket_for_testing(&state, "pb_probe");
        let mut other = test_support::install_person_socket_for_testing(&state, "pb_other");
        assert!(!request_account_activity("missing"));
        assert!(!request_account_activity("local_acct_a"));
        let before = now_ms();
        assert!(request_account_activity("pb_probe"));
        let ping = person.try_recv().expect("queued activity ping");
        let frame: Value = serde_json::from_str(ping.to_text().unwrap()).unwrap();
        assert_eq!(frame["type"], "ping");
        assert_eq!(frame["v"], BRIDGE_PROTOCOL_VERSION);
        assert!(frame["ts"].as_i64().is_some_and(|at| at >= before && at <= now_ms()));
        assert!(operator.try_recv().is_err());
        assert!(other.try_recv().is_err());
        assert_eq!(account_activity("pb_probe"), None, "a ping alone is not a report");
        let transport = SOCKET_BRIDGE.read().get("pb_probe").unwrap().transport.clone();
        let pong = json!({
            "v": BRIDGE_PROTOCOL_VERSION, "type": "pong", "ts": frame["ts"], "rssBytes": 0, "lastFlushAt": 0, "activeRuns": 0
        }).to_string();
        handle_brain_frame(&state, &pong, &transport, "pb_probe");
        let report = account_activity("pb_probe").expect("activity response recorded");
        assert_eq!(report.active_runs, 0);
        assert!(report.reported_at_ms >= before);
        assert_eq!(account_activity("pb_other"), None);
        assert_eq!(brain_activity(), None);
        drop(person);
        assert!(!request_account_activity("pb_probe"), "a closed transport cannot queue a ping");
        disconnect_account("pb_probe");
        assert!(!request_account_activity("pb_probe"));
        test_support::clear_socket_for_testing();
    }

    #[test]
    fn an_activity_report_goes_stale_after_three_heartbeats() {
        let report = BrainActivity { active_runs: 2, reported_at_ms: 1_000 };
        let window = 3 * BRAIN_HEARTBEAT.as_millis() as i64;
        assert_eq!(report.fresh_runs(1_000), Some(2));
        assert_eq!(report.fresh_runs(1_000 + window), Some(2));
        assert_eq!(report.fresh_runs(1_000 + window + 1), None);
    }

    #[tokio::test]
    async fn pong_reports_failed_runtimes_until_one_omits_them_or_the_brain_leaves() {
        let _guard = lock_slot().await;
        let state = test_state();
        let addr = serve_bridge(state).await;
        let mut ws = connect(addr, &service_token()).await;
        handshake(&mut ws).await;
        wait_connected().await;

        let pong = |extra: Value| {
            let mut frame = json!({
                "v": BRIDGE_PROTOCOL_VERSION, "type": "pong", "ts": 1, "rssBytes": 1, "lastFlushAt": 0
            });
            if let (Some(frame), Some(extra)) = (frame.as_object_mut(), extra.as_object()) {
                frame.extend(extra.clone());
            }
            serde_json::to_string(&frame).unwrap()
        };
        let until = |expected: Vec<String>| async move {
            for _ in 0..100 {
                if brain_failed_runtimes() == expected {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            panic!(
                "failed runtimes never became {expected:?}: {:?}",
                brain_failed_runtimes()
            );
        };

        let long = "x".repeat(200);
        ws.send(WsMessage::Text(
            pong(json!({ "failedRuntimes": ["connector-runtime", "", long] })).into(),
        ))
        .await
        .unwrap();
        until(vec![
            "connector-runtime".to_string(),
            "x".repeat(MAX_RUNTIME_NAME),
        ])
        .await;

        // Each pong carries the whole list: one without it means none failed.
        ws.send(WsMessage::Text(pong(json!({})).into()))
            .await
            .unwrap();
        until(Vec::new()).await;

        ws.send(WsMessage::Text(
            pong(json!({ "failedRuntimes": ["room-runner"] })).into(),
        ))
        .await
        .unwrap();
        until(vec!["room-runner".to_string()]).await;
        ws.close(None).await.ok();
        wait_disconnected().await;
        assert!(
            brain_failed_runtimes().is_empty(),
            "an absent brain reports nothing"
        );
    }

    // ── resolve_bridge_transport ordering ─────────────────────────────────────

    #[tokio::test]
    async fn fake_socket_is_visible_only_to_its_owning_state() {
        let _guard = lock_slot().await;
        test_support::clear_socket_for_testing();
        let owner = test_state();
        let unrelated = test_state();

        let _receiver = test_support::install_socket_for_testing(&owner);

        assert!(socket_bridge_transport_for_state(&owner).is_some());
        assert!(socket_bridge_transport_for_state(&unrelated).is_none());
        test_support::clear_socket_for_testing();
    }

    #[tokio::test]
    async fn resolve_bridge_transport_prefers_socket_then_errors_without_webview() {
        let _guard = lock_slot().await;
        test_support::clear_socket_for_testing();
        let state = test_state();

        // No socket, no app_handle → Err.
        assert!(resolve_bridge_transport(&state).is_err());

        let addr = serve_bridge(Arc::clone(&state)).await;
        let mut ws = connect(addr, &service_token()).await;
        handshake(&mut ws).await;
        wait_connected().await;

        let transport = resolve_bridge_transport(&state).expect("socket transport wins");
        assert_eq!(transport.kind(), "socket");

        ws.close(None).await.ok();
        wait_disconnected().await;
        assert!(resolve_bridge_transport(&state).is_err());
    }

    // ── Respond routing edge cases (unit level) ───────────────────────────────

    #[test]
    fn route_respond_ignores_unknown_commands_and_bad_payloads() {
        let state = test_state();
        // Unknown command — no panic.
        route_respond(&state, "companion_unknown_response", json!({}));
        // Known command, malformed payload — no panic.
        route_respond(
            &state,
            "companion_sync_pull_response",
            json!("not-an-object"),
        );
        // Known command, unknown request id — resolver no-ops.
        route_respond(
            &state,
            "companion_sync_pull_response",
            json!({ "requestId": "never-registered", "delta": {}, "error": null }),
        );
        route_respond(
            &state,
            "orchestration_proxy_response",
            json!({ "ok": true }),
        );
        assert_eq!(state.sync_bridge.pending_count(), 0);
    }

    fn live_frame() -> Value {
        json!({ "sessionId": "s1", "messageId": "assistant-a1", "replyTo": "u1", "seq": 3, "base": 1,
            "keyframe": false, "state": "streaming", "parts": [{ "type": "text", "text": "hel" }] })
    }

    /// P6e — a member brain's live reply frame is rebuilt from its own keys
    /// only, and anything inconsistent or over the ceiling is refused.
    #[test]
    fn person_brain_host_state_reaches_its_own_partition_only() {
        // The person fleet is process-wide; hold the same guard as the other
        // fleet-installing tests.
        let _guard = crate::security_store::test_guard();
        let person =
            crate::person_partition::PersonPartition::new("org".into(), "host-state-member".into());
        let (_installed, _) =
            crate::person_partition::person_test_support::Installed::new(vec![person.clone()]);
        let state = test_state();
        let bridges = PersonBridges {
            writes: crate::desktop_writes_bridge::DesktopWritesBridge::new(),
            messages: crate::desktop_messages_bridge::DesktopMessagesBridge::new(),
            sync: SyncBridge::new(),
        };
        let super::super::event_bus::SubscribeResult::Ok { mut receiver, .. } =
            state.event_bus.subscribe(None, 0)
        else {
            panic!("subscribe");
        };
        let event = json!({"channel":"cognia://target/t/sessions/s1","hostSeq":3,
            "mutation":{"kind":"turn.settled","turn":"fatal-error","errorCode":"member_usage_cap_reached","revision":3}});
        route_person_respond(
            &state,
            &person.local_account_id,
            &bridges,
            "companion_host_state_publish",
            json!({"topic":"host-state://action","event":event}),
        );
        let frame = receiver.try_recv().expect("the member's HostState change");
        assert_eq!(frame.event_type, "host-state://action");
        assert_eq!(frame.payload, event);
        assert_eq!(frame.partition_account_id.as_deref(), Some(person.local_account_id.as_str()));
        assert!(!crate::person_chat::person_connection_visible(&frame, "brain-other", Some("other")));
        assert!(!crate::person_chat::person_connection_visible(&frame, "__service__", Some("operator")));
        while receiver.try_recv().is_ok() {}

        // Another topic, or a brain the Host does not run, publishes nothing.
        route_person_respond(&state, &person.local_account_id, &bridges, "companion_host_state_publish",
            json!({"topic":"sync://invalidate","event":{"table":"messages"}}));
        route_person_respond(&state, "pb_not_running", &bridges, "companion_host_state_publish",
            json!({"topic":"host-state://action","event":event}));
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn transcript_live_frame_v1_contract() {
        let contract: Value = serde_json::from_str(include_str!(
            "../../../protocol/transcript-live-frame-v1.json"
        ))
        .unwrap();
        assert_eq!(contract["maxIdLength"], TRANSCRIPT_LIVE_MAX_ID);
        assert_eq!(contract["maxFrameBytes"], TRANSCRIPT_LIVE_MAX_BYTES);
        for (index, frame) in contract["valid"].as_array().unwrap().iter().enumerate() {
            assert!(
                transcript_live_envelope(frame).is_some(),
                "rejected valid frame {index}"
            );
        }
        for case in contract["invalid"].as_array().unwrap() {
            assert!(
                transcript_live_envelope(&case["frame"]).is_none(),
                "accepted {}",
                case["why"]
            );
        }
    }

    #[test]
    fn p6e_live_reply_frames_keep_only_their_keys_and_refuse_bad_shapes() {
        let mut extra = live_frame();
        extra["remoteExecutionContext"] = json!({ "originDeviceId": "elsewhere" });
        extra["leak"] = json!("x");
        let rebuilt = transcript_live_envelope(&extra).expect("accepted");
        assert_eq!(rebuilt, live_frame());
        // ADR-0253 G15: an appending patch keeps its text; a settled patch
        // ends a reply too large for a final keyframe.
        let mut appended = live_frame();
        appended["extend"] = json!("lo");
        assert_eq!(transcript_live_envelope(&appended), Some(appended.clone()));
        let settled_patch = json!({ "sessionId": "s1", "messageId": "m", "replyTo": "u", "seq": 5,
            "base": 1, "keyframe": false, "state": "settled", "parts": [], "extend": "!", "afterRevision": 9 });
        assert_eq!(transcript_live_envelope(&settled_patch), Some(settled_patch.clone()));
        let settled = json!({ "sessionId": "s1", "messageId": "m", "replyTo": "u", "seq": 4, "base": 0,
            "keyframe": true, "state": "settled", "parts": [], "afterRevision": 9 });
        assert_eq!(transcript_live_envelope(&settled), Some(settled.clone()));
        let mut negative = settled.clone();
        negative["afterRevision"] = json!(-1);
        assert!(transcript_live_envelope(&negative).is_none());

        let with = |key: &str, value: Value| { let mut frame = live_frame(); frame[key] = value; frame };
        let without = |key: &str| { let mut frame = live_frame(); frame.as_object_mut().unwrap().remove(key); frame };
        for refused in [
            without("sessionId"), without("replyTo"), without("parts"), without("keyframe"),
            with("sessionId", json!("")), with("messageId", json!("m".repeat(257))),
            with("seq", json!(0)), with("base", json!(-1)), with("state", json!("done")),
            with("parts", json!(["text"])),
            // Only the final frame names the revision it precedes.
            with("afterRevision", json!(4)),
            // A keyframe always carries the whole message.
            json!({ "sessionId": "s1", "messageId": "m", "replyTo": "u", "seq": 1, "base": 2,
                "keyframe": true, "state": "streaming", "parts": [] }),
            // `extend` appends to a kept part: never on a keyframe or a reset.
            with("extend", json!("")),
            with("extend", json!(1)),
            json!({ "sessionId": "s1", "messageId": "m", "replyTo": "u", "seq": 1, "base": 0,
                "keyframe": true, "state": "streaming", "parts": [], "extend": "x" }),
            // `reset` drops the live reply; it carries nothing to draw.
            json!({ "sessionId": "s1", "messageId": "m", "replyTo": "u", "seq": 1, "base": 0,
                "keyframe": true, "state": "reset", "parts": [{ "type": "text", "text": "x" }] }),
            with("parts", json!([{ "type": "text", "text": "x".repeat(TRANSCRIPT_LIVE_MAX_BYTES) }])),
        ] {
            assert!(transcript_live_envelope(&refused).is_none(), "accepted {refused}");
        }
    }

    /// P6e — a runaway brain cannot flood a member's devices; the frames that
    /// end a live reply are never the ones dropped.
    #[test]
    fn p6e_live_reply_pace_drops_only_streaming_frames_that_come_too_fast() {
        let pace = TranscriptLivePace::default();
        let frame = live_frame();
        assert!(pace.admit("pb_a", &frame, 1_000));
        assert!(!pace.admit("pb_a", &frame, 1_049));
        assert!(pace.admit("pb_a", &frame, 1_050));
        // Another person, or another of the same person's sessions, has its own pace.
        assert!(pace.admit("pb_b", &frame, 1_051));
        let mut other_session = live_frame();
        other_session["sessionId"] = json!("s2");
        assert!(pace.admit("pb_a", &other_session, 1_051));
        for state in ["settled", "reset"] {
            let mut last = live_frame();
            last["state"] = json!(state);
            assert!(pace.admit("pb_a", &last, 1_052));
        }
    }

    /// ADR-0131/0136 — the brain publishes host events through the bridge. Only
    /// the explicit host-owned relay topics may pass; anything else is dropped, so a
    /// compromised brain cannot forge e.g. `host-state://action` frames that
    /// clients treat as authoritative.
    #[test]
    fn companion_event_publish_honours_the_topic_allowlist() {
        let state = test_state();
        let seen = |topic: &str| -> bool {
            match state.event_bus.subscribe(Some(0), 0) {
                super::super::event_bus::SubscribeResult::Ok { replay, .. } => {
                    replay.iter().any(|frame| frame.event_type == topic)
                }
                _ => panic!("replay from seq 0 must be available in-test"),
            }
        };

        route_respond(
            &state,
            "companion_event_publish",
            json!({ "topic": "sync://invalidate", "event": { "table": "outboundQueue" } }),
        );
        route_respond(
            &state,
            "companion_event_publish",
            json!({
                "topic": "connector://message-added",
                "event": { "conversationKey": "telegram:tg:1", "messageId": "m1" }
            }),
        );
        assert!(seen("sync://invalidate"));
        assert!(seen("connector://message-added"));

        for topic in [
            "room://turn-settled",
            "workflow://run-status",
            "workflow://run-terminal",
            "workflow://approval-request",
            "workflow://approval-resolved",
            "workflow://approval-pending",
            "workflow://human-input-request",
            "workflow://human-input-resolved",
            "workflow://human-input-pending",
            "workflow://step-execute",
            "workflow://step-pending",
        ] {
            route_respond(
                &state,
                "companion_event_publish",
                json!({ "topic": topic, "event": { "id": "opaque" } }),
            );
            assert!(seen(topic), "expected {topic} to be allowed");
        }

        // A transcript revision is published with its identity fields only.
        route_respond(
            &state,
            "companion_event_publish",
            json!({
                "topic": "transcript://revision",
                "event": { "sessionId": "s1", "revision": 4, "parts": [{ "text": "secret" }] }
            }),
        );
        match state.event_bus.subscribe(Some(0), 0) {
            super::super::event_bus::SubscribeResult::Ok { replay, .. } => {
                let frame = replay
                    .iter()
                    .find(|frame| frame.event_type == "transcript://revision")
                    .expect("transcript revision published");
                assert_eq!(frame.payload, json!({ "sessionId": "s1", "revision": 4 }));
            }
            _ => panic!("replay from seq 0 must be available in-test"),
        }
        // The changed turns' keys ride along; a malformed list is dropped whole.
        for (turn_keys, expected) in [
            (json!(["t1", "turn:m2"]), Some(json!(["t1", "turn:m2"]))),
            (json!(["t1", 7]), None),
            (json!([]), None),
            (
                json!(["x".repeat(TRANSCRIPT_REVISION_TURN_KEY_MAX_BYTES + 1)]),
                None,
            ),
            (
                json!((0..=TRANSCRIPT_REVISION_TURN_KEYS_MAX)
                    .map(|i| format!("t{i}"))
                    .collect::<Vec<_>>()),
                None,
            ),
            (json!("t1"), None),
        ] {
            let payload = transcript_revision_envelope(
                &json!({ "sessionId": "s1", "revision": 5, "turnKeys": turn_keys }),
            )
            .expect("identity fields present");
            assert_eq!(payload.get("turnKeys"), expected.as_ref(), "{turn_keys}");
        }
        route_respond(
            &state,
            "companion_event_publish",
            json!({ "topic": "transcript://revision", "event": { "sessionId": "s2" } }),
        );
        match state.event_bus.subscribe(Some(0), 0) {
            super::super::event_bus::SubscribeResult::Ok { replay, .. } => assert_eq!(
                replay
                    .iter()
                    .filter(|frame| frame.event_type == "transcript://revision")
                    .count(),
                1,
                "a revision frame without a revision is refused"
            ),
            _ => panic!("replay from seq 0 must be available in-test"),
        }

        // Not on the allowlist → dropped, not published.
        route_respond(
            &state,
            "companion_event_publish",
            json!({ "topic": "host-state://action", "event": { "kind": "session.create" } }),
        );
        route_respond(
            &state,
            "companion_event_publish",
            json!({ "topic": "notification://remote", "event": {} }),
        );
        assert!(!seen("host-state://action"));
        assert!(!seen("notification://remote"));

        // Malformed payloads must not panic.
        route_respond(&state, "companion_event_publish", json!({ "topic": 7 }));
        route_respond(
            &state,
            "companion_event_publish",
            json!({ "topic": "sync://invalidate" }),
        );
    }

    #[tokio::test]
    async fn performance_frames_are_targeted_and_never_enter_replay() {
        let state = test_state();
        let mut receiver = match state
            .event_bus
            .subscribe(None, chrono::Utc::now().timestamp_millis())
        {
            crate::event_bus::SubscribeResult::Ok { receiver, .. } => receiver,
            crate::event_bus::SubscribeResult::ResyncRequired => {
                panic!("fresh cursor")
            }
        };
        route_respond(
            &state,
            "companion_perf_frame",
            json!({
                "deviceId": "device-a",
                "event": "perf://frame",
                "frame": { "wireVersion": 1, "sequence": 7 }
            }),
        );
        let frame = receiver.recv().await.expect("ephemeral frame");
        assert_eq!(frame.event_type, "perf://frame");
        assert_eq!(frame.target_device_id.as_deref(), Some("device-a"));
        assert_eq!(frame.payload["sequence"], 7);
        let replay = match state
            .event_bus
            .subscribe(Some(0), chrono::Utc::now().timestamp_millis())
        {
            crate::event_bus::SubscribeResult::Ok { replay, .. } => replay,
            crate::event_bus::SubscribeResult::ResyncRequired => {
                panic!("fresh cursor")
            }
        };
        assert!(replay.is_empty());
    }

    #[tokio::test]
    async fn orchestration_response_routes_to_the_headless_mcp_state() {
        let _guard = lock_slot().await;
        let headless = crate::runtime::test_support::install_fake_headless();

        resolve_orchestration_response(json!({
            "id": "unknown-request",
            "ok": false,
            "error": "cancelled",
        }))
        .expect("unknown reply ids are an idempotent no-op");

        crate::runtime::test_support::clear_headless();
        assert_eq!(
            headless.orchestration_replies.lock().as_slice(),
            ["unknown-request".to_string()],
            "the reply must reach the headless server's MCP state"
        );
    }

    #[tokio::test]
    async fn token_refresh_without_a_brain_errors() {
        let _guard = lock_slot().await;
        // Ensure no slot is installed (tests are serialized on the lock).
        if !bridge_connected() {
            assert!(send_token_refresh("tok".into()).is_err());
        }
    }

    #[test]
    fn socket_transport_emit_formats_an_event_frame() {
        let (tx, mut rx) = mpsc::channel::<QueuedBridgeMessage>(MAX_BRIDGE_QUEUE_FRAMES);
        let transport = SocketBridgeTransport::new(tx, 42);
        transport
            .emit(
                "companion://sync-pull-request",
                json!({ "request_id": "r1" }),
            )
            .expect("emit");
        let Message::Text(text) = rx.try_recv().expect("frame queued").message else {
            panic!("expected text frame");
        };
        let v: Value = serde_json::from_str(text.as_str()).unwrap();
        assert_eq!(v["v"], BRIDGE_PROTOCOL_VERSION);
        assert_eq!(v["type"], "event");
        assert_eq!(v["event"], "companion://sync-pull-request");
        assert_eq!(v["payload"]["request_id"], "r1");
        assert_eq!(transport.kind(), "socket");

        // Receiver dropped → emit fails (disconnect fail-fast).
        drop(rx);
        assert!(transport.emit("companion://x", json!({})).is_err());
    }

    #[test]
    fn socket_transport_bounds_the_outgoing_frame_queue() {
        let (tx, _rx) = mpsc::channel::<QueuedBridgeMessage>(MAX_BRIDGE_QUEUE_FRAMES);
        let transport = SocketBridgeTransport::new(tx, 43);

        for index in 0..MAX_BRIDGE_QUEUE_FRAMES {
            transport
                .emit("companion://x", json!({ "index": index }))
                .expect("within queue budget");
        }
        let error = transport
            .emit("companion://x", json!({ "overflow": true }))
            .expect_err("queue must reject overflow");
        assert!(error.contains("overloaded"));
    }

    #[test]
    fn socket_transport_bounds_queued_bytes_independently_of_frame_count() {
        assert_eq!(MAX_BRIDGE_QUEUE_BYTES, 64 * 1024 * 1024);
        let (tx, _rx) = mpsc::channel::<QueuedBridgeMessage>(MAX_BRIDGE_QUEUE_FRAMES);
        let (disconnected, _) = watch::channel(false);
        let transport = SocketBridgeTransport {
            tx,
            conn_id: 45,
            queued_bytes: Arc::new(Semaphore::new(32)),
            in_flight: Arc::new(Semaphore::new(MAX_BRIDGE_IN_FLIGHT)),
            disconnected,
        };

        let error = transport
            .emit("companion://x", json!({ "payload": "x".repeat(128) }))
            .expect_err("byte budget must reject an otherwise available frame slot");
        assert!(error.contains("overloaded"));
    }

    #[test]
    fn socket_transport_bounds_connection_in_flight_requests() {
        let (tx, _rx) = mpsc::channel::<QueuedBridgeMessage>(MAX_BRIDGE_QUEUE_FRAMES);
        let transport = SocketBridgeTransport::new(tx, 44);
        let mut guards = Vec::new();
        for _ in 0..MAX_BRIDGE_IN_FLIGHT {
            guards.push(
                transport
                    .reserve_request()
                    .expect("within in-flight budget"),
            );
        }
        let error = transport
            .reserve_request()
            .err()
            .expect("in-flight overflow must fail");
        assert!(error.contains("overloaded"));
        drop(guards);
        assert!(transport.reserve_request().is_ok());
    }

    #[tokio::test]
    async fn connection_in_flight_budget_is_shared_across_bridge_types() {
        let (tx, _rx) = mpsc::channel::<QueuedBridgeMessage>(MAX_BRIDGE_QUEUE_FRAMES);
        let transport = SocketBridgeTransport::new(tx, 46);
        let guards = (0..MAX_BRIDGE_IN_FLIGHT)
            .map(|_| transport.reserve_request().expect("within shared budget"))
            .collect::<Vec<_>>();

        let write_error = super::super::desktop_writes_bridge::DesktopWritesBridge::new()
            .dispatch(
                transport.as_ref(),
                "host_feature_manifest",
                json!({}),
                Duration::from_secs(30),
            )
            .await
            .expect_err("desktop-write bridge must share the connection budget");
        assert!(write_error.contains("overloaded"));

        let message_error = super::super::desktop_messages_bridge::DesktopMessagesBridge::new()
            .list_sessions(transport.as_ref(), 10, 0, None, Duration::from_secs(30))
            .await
            .expect_err("desktop-message bridge must share the connection budget");
        assert!(message_error.contains("overloaded"));

        let sync_error = super::super::sync_bridge::SyncBridge::new()
            .pull(
                transport.as_ref(),
                "sessions".into(),
                0,
                "account".into(),
                None,
                None,
                Duration::from_secs(30),
            )
            .await
            .expect_err("sync bridge must share the connection budget");
        assert!(sync_error.contains("overloaded"));
        drop(guards);
    }
}
