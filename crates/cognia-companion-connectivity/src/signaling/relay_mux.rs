//! Bounded byte-stream multiplexing over the Signaling Relay data lane (D2.1).
//!
//! When WebRTC ICE fails (symmetric NAT / restrictive corporate firewall) and
//! no hosted TURN server is deployed, JSON RPCs already travel over the
//! Signaling Relay's E2EE `data` lane (`EnvelopeKind::Data`). Without stream
//! multiplexing, binary byte-stream channels (`cognia.terminal`, Execution
//! Worker frames, and `cognia.rfb`) stayed unavailable in Relay-only mode.
//!
//! This module multiplexes up to [`RELAY_MUX_MAX_STREAMS`] independent ordered
//! byte streams inside the existing E2EE `data` envelope with:
//! - Explicit per-stream credit-based flow control / backpressure
//!   ([`RELAY_MUX_INITIAL_WINDOW_BYTES`]);
//! - Hard chunk size ceiling ([`RELAY_MUX_MAX_CHUNK_BYTES`]) so every frame
//!   fits cleanly under the 64 KiB relay envelope limit after base64 + AES-GCM;
//! - Rolling byte-budget enforcement ([`RELAY_MUX_SESSION_BYTE_QUOTA`]);
//! - Dedicated degraded-FPS pacing + soft budget for `cognia.rfb`
//!   ([`RELAY_MUX_RFB_MIN_FRAME_INTERVAL_MS`], [`RELAY_MUX_RFB_BYTE_BUDGET_PER_MIN`])
//!   so Remote Desktop stays usable as an emergency fallback without starving
//!   interactive terminal or RPC traffic, and prompts users to upgrade to
//!   Cloudflared / Dev Tunnels / Tailscale for full framerate.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, Notify};

use super::carrier::RelayFrame;

/// Maximum concurrent multiplexed byte streams per peer relay session.
pub const RELAY_MUX_MAX_STREAMS: usize = 16;

/// Largest raw payload chunk in one mux `Data` frame (16 KiB raw -> ~22 KiB
/// base64url, comfortably below the relay's 64 KiB envelope ceiling).
pub const RELAY_MUX_MAX_CHUNK_BYTES: usize = 16 * 1024;

/// Initial receive credit window per stream (128 KiB).
pub const RELAY_MUX_INITIAL_WINDOW_BYTES: u32 = 128 * 1024;

/// Maximum queued inbound frames per stream before closing the stream.
pub const RELAY_MUX_INBOUND_QUEUE: usize = 64;

/// Rolling 60-second outbound byte cap across all mux streams on one session.
pub const RELAY_MUX_SESSION_BYTE_QUOTA: u64 = 64 * 1024 * 1024;

/// Minimum interval between outbound `cognia.rfb` bursts (~4 FPS degraded cap).
pub const RELAY_MUX_RFB_MIN_FRAME_INTERVAL_MS: u64 = 250;

/// Rolling 60-second byte budget reserved for degraded `cognia.rfb` fallback.
pub const RELAY_MUX_RFB_BYTE_BUDGET_PER_MIN: u64 = 8 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum RelayMuxChannel {
    #[serde(rename = "cognia.terminal")]
    Terminal,
    #[serde(rename = "cognia.worker")]
    Worker,
    #[serde(rename = "cognia.rfb")]
    Rfb,
}

impl RelayMuxChannel {
    pub fn label(self) -> &'static str {
        match self {
            Self::Terminal => "cognia.terminal",
            Self::Worker => "cognia.worker",
            Self::Rfb => "cognia.rfb",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum RelayMuxFrame {
    Open {
        #[serde(rename = "streamId")]
        stream_id: u32,
        channel: RelayMuxChannel,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        window: Option<u32>,
    },
    Data {
        #[serde(rename = "streamId")]
        stream_id: u32,
        seq: u64,
        /// `true` when carrying UTF-8 text control frames (e.g. RFB JSON control).
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        text: bool,
        b64: String,
    },
    Credit {
        #[serde(rename = "streamId")]
        stream_id: u32,
        bytes: u32,
    },
    Close {
        #[serde(rename = "streamId")]
        stream_id: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelayMuxMessage {
    pub is_text: bool,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RelayMuxError {
    #[error("relay mux stream is closed")]
    Closed,
    #[error("relay mux stream limit ({RELAY_MUX_MAX_STREAMS}) reached")]
    TooManyStreams,
    #[error("relay mux byte quota exceeded")]
    QuotaExceeded,
    #[error("relay mux flow-control window timed out")]
    BackpressureTimeout,
    #[error("invalid relay mux frame: {0}")]
    Protocol(String),
}

struct QuotaWindow {
    window_start: Instant,
    session_bytes: u64,
    rfb_bytes: u64,
    last_rfb_send: Option<Instant>,
}

impl Default for QuotaWindow {
    fn default() -> Self {
        Self {
            window_start: Instant::now(),
            session_bytes: 0,
            rfb_bytes: 0,
            last_rfb_send: None,
        }
    }
}

impl QuotaWindow {
    fn maybe_reset(&mut self, now: Instant) {
        if now.duration_since(self.window_start) >= Duration::from_secs(60) {
            self.window_start = now;
            self.session_bytes = 0;
            self.rfb_bytes = 0;
        }
    }

    fn charge(
        &mut self,
        channel: RelayMuxChannel,
        bytes: u64,
        session_cap: u64,
        rfb_cap: u64,
    ) -> Result<(), RelayMuxError> {
        let now = Instant::now();
        self.maybe_reset(now);
        if self.session_bytes.saturating_add(bytes) > session_cap {
            return Err(RelayMuxError::QuotaExceeded);
        }
        if channel == RelayMuxChannel::Rfb && self.rfb_bytes.saturating_add(bytes) > rfb_cap {
            return Err(RelayMuxError::QuotaExceeded);
        }
        self.session_bytes = self.session_bytes.saturating_add(bytes);
        if channel == RelayMuxChannel::Rfb {
            self.rfb_bytes = self.rfb_bytes.saturating_add(bytes);
            self.last_rfb_send = Some(now);
        }
        Ok(())
    }

    fn rfb_delay_needed(&self, min_interval_ms: u64) -> Option<Duration> {
        if min_interval_ms == 0 {
            return None;
        }
        let last = self.last_rfb_send?;
        let min_gap = Duration::from_millis(min_interval_ms);
        let elapsed = Instant::now().saturating_duration_since(last);
        (elapsed < min_gap).then(|| min_gap - elapsed)
    }
}

struct StreamState {
    _channel: RelayMuxChannel,
    inbound_tx: mpsc::Sender<RelayMuxMessage>,
    send_window: AtomicU32,
    window_notify: Notify,
    next_seq: AtomicU64,
    closed: AtomicBool,
}

/// Configurable budgets (defaults match the module constants; tests can narrow
/// them to verify quota/backpressure deterministically without allocating MiB).
#[derive(Debug, Clone, Copy)]
pub struct RelayMuxLimits {
    pub max_streams: usize,
    pub initial_window_bytes: u32,
    pub session_byte_quota: u64,
    pub rfb_byte_budget: u64,
    pub rfb_min_interval_ms: u64,
}

impl Default for RelayMuxLimits {
    fn default() -> Self {
        Self {
            max_streams: RELAY_MUX_MAX_STREAMS,
            initial_window_bytes: RELAY_MUX_INITIAL_WINDOW_BYTES,
            session_byte_quota: RELAY_MUX_SESSION_BYTE_QUOTA,
            rfb_byte_budget: RELAY_MUX_RFB_BYTE_BUDGET_PER_MIN,
            rfb_min_interval_ms: RELAY_MUX_RFB_MIN_FRAME_INTERVAL_MS,
        }
    }
}

/// Inbound open notification delivered to the Signaling session loop.
pub struct IncomingMuxStream {
    pub stream: Arc<RelayMuxStream>,
}

/// One bidirectional multiplexed byte stream over the Signaling Relay.
pub struct RelayMuxStream {
    pub stream_id: u32,
    pub channel: RelayMuxChannel,
    hub: Arc<RelayMuxHub>,
    state: Arc<StreamState>,
    inbound_rx: tokio::sync::Mutex<mpsc::Receiver<RelayMuxMessage>>,
}

impl RelayMuxStream {
    pub fn is_closed(&self) -> bool {
        self.state.closed.load(Ordering::Acquire)
    }

    pub fn send_window(&self) -> u32 {
        self.state.send_window.load(Ordering::Acquire)
    }

    /// Receive the next inbound message and replenish peer flow-control credit.
    pub async fn recv(&self) -> Option<RelayMuxMessage> {
        let mut rx = self.inbound_rx.lock().await;
        let msg = rx.recv().await?;
        let credit = u32::try_from(msg.bytes.len()).unwrap_or(u32::MAX);
        if credit > 0 && !self.is_closed() {
            let _ = self
                .hub
                .relay_tx
                .try_send(RelayFrame::Mux(RelayMuxFrame::Credit {
                    stream_id: self.stream_id,
                    bytes: credit,
                }));
        }
        Some(msg)
    }

    /// Send a binary or text payload, chunking to [`RELAY_MUX_MAX_CHUNK_BYTES`],
    /// applying window backpressure, session byte quota, and degraded-FPS RFB pacing.
    pub async fn send(
        &self,
        bytes: &[u8],
        is_text: bool,
        wait_budget: Duration,
    ) -> Result<(), RelayMuxError> {
        if self.is_closed() {
            return Err(RelayMuxError::Closed);
        }
        if self.channel == RelayMuxChannel::Rfb && !is_text {
            let delay = self
                .hub
                .quota
                .lock()
                .rfb_delay_needed(self.hub.limits.rfb_min_interval_ms);
            if let Some(d) = delay {
                tokio::time::sleep(d).await;
            }
        }
        if bytes.is_empty() {
            let seq = self.state.next_seq.fetch_add(1, Ordering::Relaxed);
            return self
                .hub
                .relay_tx
                .send(RelayFrame::Mux(RelayMuxFrame::Data {
                    stream_id: self.stream_id,
                    seq,
                    text: is_text,
                    b64: String::new(),
                }))
                .await
                .map_err(|_| RelayMuxError::Closed);
        }

        for chunk in bytes.chunks(RELAY_MUX_MAX_CHUNK_BYTES) {
            if self.is_closed() {
                return Err(RelayMuxError::Closed);
            }
            let chunk_len = chunk.len() as u32;
            self.wait_for_window(chunk_len, wait_budget).await?;
            {
                let mut quota = self.hub.quota.lock();
                quota.charge(
                    self.channel,
                    u64::from(chunk_len),
                    self.hub.limits.session_byte_quota,
                    self.hub.limits.rfb_byte_budget,
                )?;
            }
            let seq = self.state.next_seq.fetch_add(1, Ordering::Relaxed);
            let frame = RelayMuxFrame::Data {
                stream_id: self.stream_id,
                seq,
                text: is_text,
                b64: URL_SAFE_NO_PAD.encode(chunk),
            };
            self.hub
                .relay_tx
                .send(RelayFrame::Mux(frame))
                .await
                .map_err(|_| RelayMuxError::Closed)?;
        }
        Ok(())
    }

    async fn wait_for_window(&self, needed: u32, wait_budget: Duration) -> Result<(), RelayMuxError> {
        let deadline = tokio::time::Instant::now() + wait_budget;
        loop {
            if self.is_closed() {
                return Err(RelayMuxError::Closed);
            }
            let current = self.state.send_window.load(Ordering::Acquire);
            if current >= needed {
                if self
                    .state
                    .send_window
                    .compare_exchange(
                        current,
                        current - needed,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    )
                    .is_ok()
                {
                    return Ok(());
                }
                continue;
            }
            let notified = self.state.window_notify.notified();
            // Re-check after registering waiter so we cannot miss a Credit wakeup.
            if self.state.send_window.load(Ordering::Acquire) >= needed {
                continue;
            }
            if tokio::time::timeout_at(deadline, notified).await.is_err() {
                return Err(RelayMuxError::BackpressureTimeout);
            }
        }
    }

    pub async fn close(&self, reason: Option<String>) {
        if self.state.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        self.state.window_notify.notify_waiters();
        self.hub.streams.lock().remove(&self.stream_id);
        let _ = self
            .hub
            .relay_tx
            .try_send(RelayFrame::Mux(RelayMuxFrame::Close {
                stream_id: self.stream_id,
                reason,
            }));
    }
}

/// Peer-scoped multiplexer owning all active Relay byte streams.
pub struct RelayMuxHub {
    relay_tx: mpsc::Sender<RelayFrame>,
    streams: Mutex<HashMap<u32, Arc<StreamState>>>,
    next_local_id: AtomicU32,
    quota: Mutex<QuotaWindow>,
    limits: RelayMuxLimits,
}

impl RelayMuxHub {
    pub fn new(relay_tx: mpsc::Sender<RelayFrame>) -> Arc<Self> {
        Self::with_limits(relay_tx, RelayMuxLimits::default())
    }

    pub fn with_limits(relay_tx: mpsc::Sender<RelayFrame>, limits: RelayMuxLimits) -> Arc<Self> {
        Arc::new(Self {
            relay_tx,
            streams: Mutex::new(HashMap::new()),
            // Host-initiated streams use even ids; client-initiated streams use odd ids.
            next_local_id: AtomicU32::new(2),
            quota: Mutex::new(QuotaWindow::default()),
            limits,
        })
    }

    pub fn active_streams(&self) -> usize {
        self.streams.lock().len()
    }

    /// Open a new outbound stream toward the remote peer.
    pub async fn open_stream(
        self: &Arc<Self>,
        channel: RelayMuxChannel,
    ) -> Result<Arc<RelayMuxStream>, RelayMuxError> {
        let stream_id = self.next_local_id.fetch_add(2, Ordering::Relaxed);
        let (inbound_tx, inbound_rx) = mpsc::channel(RELAY_MUX_INBOUND_QUEUE);
        let state = Arc::new(StreamState {
            _channel: channel,
            inbound_tx,
            send_window: AtomicU32::new(self.limits.initial_window_bytes),
            window_notify: Notify::new(),
            next_seq: AtomicU64::new(0),
            closed: AtomicBool::new(false),
        });
        {
            let mut map = self.streams.lock();
            if map.len() >= self.limits.max_streams {
                return Err(RelayMuxError::TooManyStreams);
            }
            map.insert(stream_id, Arc::clone(&state));
        }
        if self
            .relay_tx
            .send(RelayFrame::Mux(RelayMuxFrame::Open {
                stream_id,
                channel,
                window: Some(self.limits.initial_window_bytes),
            }))
            .await
            .is_err()
        {
            self.streams.lock().remove(&stream_id);
            return Err(RelayMuxError::Closed);
        }
        Ok(Arc::new(RelayMuxStream {
            stream_id,
            channel,
            hub: Arc::clone(self),
            state,
            inbound_rx: tokio::sync::Mutex::new(inbound_rx),
        }))
    }

    /// Process one inbound [`RelayMuxFrame`] decrypted from `EnvelopeKind::Data`.
    /// Returns `Some(IncomingMuxStream)` when the peer opened a new stream.
    pub fn handle_inbound(
        self: &Arc<Self>,
        frame: RelayMuxFrame,
    ) -> Result<Option<IncomingMuxStream>, RelayMuxError> {
        match frame {
            RelayMuxFrame::Open {
                stream_id,
                channel,
                window,
            } => {
                let (inbound_tx, inbound_rx) = mpsc::channel(RELAY_MUX_INBOUND_QUEUE);
                let initial_window = window
                    .unwrap_or(self.limits.initial_window_bytes)
                    .min(self.limits.initial_window_bytes.saturating_mul(2));
                let state = Arc::new(StreamState {
                    _channel: channel,
                    inbound_tx,
                    send_window: AtomicU32::new(initial_window),
                    window_notify: Notify::new(),
                    next_seq: AtomicU64::new(0),
                    closed: AtomicBool::new(false),
                });
                {
                    let mut map = self.streams.lock();
                    if map.contains_key(&stream_id) {
                        return Err(RelayMuxError::Protocol(format!(
                            "duplicate mux stream id {stream_id}"
                        )));
                    }
                    if map.len() >= self.limits.max_streams {
                        let _ = self.relay_tx.try_send(RelayFrame::Mux(RelayMuxFrame::Close {
                            stream_id,
                            reason: Some("max_streams_exceeded".into()),
                        }));
                        return Err(RelayMuxError::TooManyStreams);
                    }
                    map.insert(stream_id, Arc::clone(&state));
                }
                Ok(Some(IncomingMuxStream {
                    stream: Arc::new(RelayMuxStream {
                        stream_id,
                        channel,
                        hub: Arc::clone(self),
                        state,
                        inbound_rx: tokio::sync::Mutex::new(inbound_rx),
                    }),
                }))
            }
            RelayMuxFrame::Data {
                stream_id,
                text,
                b64,
                ..
            } => {
                let bytes = URL_SAFE_NO_PAD
                    .decode(b64.as_bytes())
                    .map_err(|e| RelayMuxError::Protocol(format!("invalid mux b64: {e}")))?;
                if bytes.len() > RELAY_MUX_MAX_CHUNK_BYTES {
                    return Err(RelayMuxError::Protocol("mux chunk exceeds limit".into()));
                }
                let maybe_stream = self.streams.lock().get(&stream_id).cloned();
                if let Some(state) = maybe_stream {
                    if state
                        .inbound_tx
                        .try_send(RelayMuxMessage {
                            is_text: text,
                            bytes,
                        })
                        .is_err()
                    {
                        state.closed.store(true, Ordering::Release);
                        state.window_notify.notify_waiters();
                        self.streams.lock().remove(&stream_id);
                        let _ = self.relay_tx.try_send(RelayFrame::Mux(RelayMuxFrame::Close {
                            stream_id,
                            reason: Some("inbound_queue_overflow".into()),
                        }));
                    }
                }
                Ok(None)
            }
            RelayMuxFrame::Credit { stream_id, bytes } => {
                if let Some(state) = self.streams.lock().get(&stream_id).cloned() {
                    let cap = self.limits.initial_window_bytes.saturating_mul(2);
                    let _ = state.send_window.try_update(
                        Ordering::AcqRel,
                        Ordering::Acquire,
                        |curr| Some(curr.saturating_add(bytes).min(cap)),
                    );
                    state.window_notify.notify_waiters();
                }
                Ok(None)
            }
            RelayMuxFrame::Close { stream_id, .. } => {
                if let Some(state) = self.streams.lock().remove(&stream_id) {
                    state.closed.store(true, Ordering::Release);
                    state.window_notify.notify_waiters();
                }
                Ok(None)
            }
        }
    }

    pub fn close_all(&self) {
        let drained: Vec<_> = self.streams.lock().drain().collect();
        for (_, state) in drained {
            state.closed.store(true, Ordering::Release);
            state.window_notify.notify_waiters();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn multiplexes_terminal_worker_and_rfb_streams_with_credit_flow_control() {
        let (tx, mut rx) = mpsc::channel(64);
        let hub = RelayMuxHub::with_limits(
            tx,
            RelayMuxLimits {
                max_streams: 4,
                initial_window_bytes: 1024,
                session_byte_quota: 8192,
                rfb_byte_budget: 2048,
                rfb_min_interval_ms: 0,
            },
        );

        let term = hub
            .handle_inbound(RelayMuxFrame::Open {
                stream_id: 1,
                channel: RelayMuxChannel::Terminal,
                window: Some(512),
            })
            .unwrap()
            .expect("opened terminal stream")
            .stream;
        let worker = hub.open_stream(RelayMuxChannel::Worker).await.unwrap();
        assert_eq!(hub.active_streams(), 2);

        // Drain outbound Open for worker.
        assert!(matches!(
            rx.recv().await,
            Some(RelayFrame::Mux(RelayMuxFrame::Open {
                channel: RelayMuxChannel::Worker,
                ..
            }))
        ));

        // Exhaust terminal's 512-byte send window, then ensure next send blocks
        // until Credit arrives.
        term.send(&vec![b'a'; 512], false, Duration::from_secs(1))
            .await
            .unwrap();
        assert_eq!(term.send_window(), 0);
        assert!(matches!(
            term.send(b"blocked", false, Duration::from_millis(30)).await,
            Err(RelayMuxError::BackpressureTimeout)
        ));

        // Peer sends Credit -> send succeeds immediately.
        hub.handle_inbound(RelayMuxFrame::Credit {
            stream_id: 1,
            bytes: 256,
        })
        .unwrap();
        term.send(b"resumed", false, Duration::from_secs(1))
            .await
            .unwrap();

        // Inbound data delivers and automatically returns Credit.
        hub.handle_inbound(RelayMuxFrame::Data {
            stream_id: worker.stream_id,
            seq: 0,
            text: false,
            b64: URL_SAFE_NO_PAD.encode(b"worker-frame"),
        })
        .unwrap();
        let msg = worker.recv().await.expect("worker msg");
        assert_eq!(msg.bytes, b"worker-frame");

        term.close(Some("done".into())).await;
        worker.close(None).await;
        assert_eq!(hub.active_streams(), 0);
    }

    #[tokio::test]
    async fn enforces_rfb_byte_budget_and_max_stream_limit() {
        let (tx, _rx) = mpsc::channel(64);
        let hub = RelayMuxHub::with_limits(
            tx,
            RelayMuxLimits {
                max_streams: 2,
                initial_window_bytes: 4096,
                session_byte_quota: 4096,
                rfb_byte_budget: 200,
                rfb_min_interval_ms: 0,
            },
        );
        let rfb = hub.open_stream(RelayMuxChannel::Rfb).await.unwrap();
        let _t = hub.open_stream(RelayMuxChannel::Terminal).await.unwrap();
        assert!(matches!(
            hub.open_stream(RelayMuxChannel::Worker).await,
            Err(RelayMuxError::TooManyStreams)
        ));

        rfb.send(&vec![1u8; 150], false, Duration::from_secs(1))
            .await
            .unwrap();
        // Exceeding RFB's 200-byte budget fails cleanly with QuotaExceeded.
        assert!(matches!(
            rfb.send(&vec![2u8; 100], false, Duration::from_secs(1)).await,
            Err(RelayMuxError::QuotaExceeded)
        ));
    }
}
