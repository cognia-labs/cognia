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
//!   ([`RELAY_MUX_INITIAL_WINDOW_BYTES`]), batching return `Credit` frames at
//!   half-window or 100 ms flush intervals without ever dropping credits;
//! - Hard chunk size ceiling ([`RELAY_MUX_MAX_CHUNK_BYTES`]) so every frame
//!   fits cleanly under the 64 KiB relay envelope limit after base64 + AES-GCM;
//! - Rolling byte-budget enforcement ([`RELAY_MUX_SESSION_BYTE_QUOTA`]);
//! - Smooth byte-rate token-bucket pacing for `cognia.rfb`
//!   ([`RELAY_MUX_RFB_BYTE_BUDGET_PER_MIN`], burst up to
//!   [`RELAY_MUX_RFB_BURST_BYTES`]) so multi-chunk video frames burst without
//!   per-chunk 250 ms stalls while sustained output stays cleanly bounded.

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

/// Largest raw payload chunk in one mux `Data` frame (32 KiB raw -> 32,817 B
/// total binary relay frame, comfortably below the 48 KiB binary lane cap).
pub const RELAY_MUX_MAX_CHUNK_BYTES: usize = 32 * 1024;

/// Initial receive credit window per stream (256 KiB, matching 8x max chunk).
pub const RELAY_MUX_INITIAL_WINDOW_BYTES: u32 = 256 * 1024;

/// Flush batched return credits once buffered bytes sit longer than this.
pub const RELAY_MUX_CREDIT_FLUSH_INTERVAL: Duration = Duration::from_millis(100);

/// Maximum queued inbound frames per stream before closing the stream.
/// Sized generously for bursts of small VNC mouse/key frames inside the 256 KiB window.
pub const RELAY_MUX_INBOUND_QUEUE: usize = 512;

/// Rolling 60-second outbound byte cap across all mux streams on one session.
pub const RELAY_MUX_SESSION_BYTE_QUOTA: u64 = 64 * 1024 * 1024;

/// Legacy pacing knob retained in [`RelayMuxLimits`]: non-zero enables smooth
/// byte-rate pacing for `cognia.rfb` instead of abrupt `QuotaExceeded` cuts.
pub const RELAY_MUX_RFB_MIN_FRAME_INTERVAL_MS: u64 = 250;

/// Rolling 60-second byte budget reserved for degraded `cognia.rfb` fallback.
pub const RELAY_MUX_RFB_BYTE_BUDGET_PER_MIN: u64 = 8 * 1024 * 1024;

/// Maximum single-frame burst capacity for the RFB smooth byte-rate pacer
/// (256 KiB allows an entire ~160 KiB JPEG frame sent as 16 KiB chunks to burst
/// immediately without per-chunk sleeps).
pub const RELAY_MUX_RFB_BURST_BYTES: u64 = 256 * 1024;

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
        /// Legacy JSON-fallback base64url payload. Empty on the zero-Base64 binary
        /// mux fast path when `raw` carries the bytes directly.
        #[serde(default, skip_serializing_if = "String::is_empty")]
        b64: String,
        /// Zero-Base64 raw payload carried directly between `RelayMuxStream` and
        /// `binary_data::{encode,decode}_binary_mux_frame`.
        #[serde(skip)]
        raw: Option<Vec<u8>>,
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

impl RelayMuxFrame {
    /// Construct a zero-Base64 `Data` frame carrying raw bytes directly.
    pub fn data_raw(stream_id: u32, seq: u64, text: bool, bytes: Vec<u8>) -> Self {
        Self::Data {
            stream_id,
            seq,
            text,
            b64: String::new(),
            raw: Some(bytes),
        }
    }

    /// Populate `b64` from `raw` only when serializing through a JSON fallback.
    pub fn ensure_json_b64(&mut self) {
        if let Self::Data { b64, raw, .. } = self {
            if b64.is_empty() {
                if let Some(bytes) = raw.as_deref() {
                    *b64 = URL_SAFE_NO_PAD.encode(bytes);
                }
            }
        }
    }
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
    rfb_pacer_tokens: f64,
    rfb_pacer_last: Instant,
    rfb_pacer_initialized: bool,
}

impl Default for QuotaWindow {
    fn default() -> Self {
        let now = Instant::now();
        Self {
            window_start: now,
            session_bytes: 0,
            rfb_bytes: 0,
            rfb_pacer_tokens: 0.0,
            rfb_pacer_last: now,
            rfb_pacer_initialized: false,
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
        smooth_rfb: bool,
    ) -> Result<(), RelayMuxError> {
        let now = Instant::now();
        self.maybe_reset(now);
        if self.session_bytes.saturating_add(bytes) > session_cap {
            return Err(RelayMuxError::QuotaExceeded);
        }
        // When smooth RFB pacing is disabled (`rfb_min_interval_ms == 0`),
        // enforce the hard 60 s window cap immediately with `QuotaExceeded`.
        if channel == RelayMuxChannel::Rfb
            && !smooth_rfb
            && self.rfb_bytes.saturating_add(bytes) > rfb_cap
        {
            return Err(RelayMuxError::QuotaExceeded);
        }
        self.session_bytes = self.session_bytes.saturating_add(bytes);
        if channel == RelayMuxChannel::Rfb {
            self.rfb_bytes = self.rfb_bytes.saturating_add(bytes);
        }
        Ok(())
    }

    /// Reserve `bytes` from the smooth RFB byte-rate pacer (`rfb_cap / 60s`),
    /// returning how long the caller should sleep before transmitting so
    /// multi-chunk frames burst cleanly while sustained throughput never
    /// starves interactive channels or disconnects with `QuotaExceeded`.
    fn rfb_pace_delay(&mut self, bytes: u64, rfb_cap: u64, min_interval_ms: u64) -> Option<Duration> {
        if min_interval_ms == 0 || rfb_cap == 0 || bytes == 0 {
            return None;
        }
        let now = Instant::now();
        let rate_per_sec = (rfb_cap as f64 / 60.0).max(1.0);
        let burst = (rfb_cap / 30).clamp(32 * 1024, RELAY_MUX_RFB_BURST_BYTES).min(rfb_cap) as f64;
        if !self.rfb_pacer_initialized {
            self.rfb_pacer_tokens = burst;
            self.rfb_pacer_last = now;
            self.rfb_pacer_initialized = true;
        } else {
            let elapsed = now.saturating_duration_since(self.rfb_pacer_last).as_secs_f64();
            self.rfb_pacer_tokens = (self.rfb_pacer_tokens + elapsed * rate_per_sec).min(burst);
            self.rfb_pacer_last = now;
        }
        let cost = bytes as f64;
        if self.rfb_pacer_tokens >= cost {
            self.rfb_pacer_tokens -= cost;
            None
        } else {
            let deficit = cost - self.rfb_pacer_tokens;
            let delay = Duration::from_secs_f64(deficit / rate_per_sec);
            // Advance `rfb_pacer_last` to `now + delay` so sleeping for `delay`
            // does NOT get double-credited as fresh refill tokens on wake-up.
            self.rfb_pacer_tokens = 0.0;
            self.rfb_pacer_last = now + delay;
            Some(delay)
        }
    }
}

struct StreamState {
    _channel: RelayMuxChannel,
    inbound_tx: mpsc::Sender<RelayMuxMessage>,
    send_window: AtomicU32,
    effective_max_chunk: usize,
    window_notify: Notify,
    close_notify: Notify,
    next_seq: AtomicU64,
    closed: AtomicBool,
    pending_credit: AtomicU32,
    credit_notify: Notify,
    credit_threshold: u32,
}

impl StreamState {
    fn new(
        channel: RelayMuxChannel,
        inbound_tx: mpsc::Sender<RelayMuxMessage>,
        initial_window: u32,
        credit_threshold: u32,
    ) -> Arc<Self> {
        let effective_max_chunk = RELAY_MUX_MAX_CHUNK_BYTES
            .min(initial_window as usize)
            .max(1);
        Arc::new(Self {
            _channel: channel,
            inbound_tx,
            send_window: AtomicU32::new(initial_window),
            effective_max_chunk,
            window_notify: Notify::new(),
            close_notify: Notify::new(),
            next_seq: AtomicU64::new(0),
            closed: AtomicBool::new(false),
            pending_credit: AtomicU32::new(0),
            credit_notify: Notify::new(),
            credit_threshold: credit_threshold.max(1),
        })
    }

    fn mark_closed(&self) {
        self.closed.store(true, Ordering::Release);
        self.window_notify.notify_waiters();
        self.close_notify.notify_waiters();
        self.credit_notify.notify_waiters();
    }
}

/// RAII guard that returns reserved `send_window` bytes if `quota.charge` fails
/// or `relay_tx.send(...).await` is cancelled/errors before transmitting.
struct WindowReservation<'a> {
    state: &'a StreamState,
    bytes: u32,
}

impl<'a> WindowReservation<'a> {
    fn disarm(mut self) {
        self.bytes = 0;
    }
}

impl Drop for WindowReservation<'_> {
    fn drop(&mut self) {
        if self.bytes > 0 {
            self.state.send_window.fetch_add(self.bytes, Ordering::AcqRel);
            self.state.window_notify.notify_waiters();
        }
    }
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
    credit_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Drop for RelayMuxStream {
    fn drop(&mut self) {
        let was_closed = self.state.closed.swap(true, Ordering::AcqRel);
        self.state.mark_closed();
        if let Some(handle) = self.credit_task.get_mut().take() {
            handle.abort();
        }
        {
            let mut map = self.hub.streams.lock();
            if map
                .get(&self.stream_id)
                .is_some_and(|existing| Arc::ptr_eq(existing, &self.state))
            {
                map.remove(&self.stream_id);
            }
        }
        if !was_closed {
            let _ = self
                .hub
                .relay_tx
                .try_send(RelayFrame::Mux(RelayMuxFrame::Close {
                    stream_id: self.stream_id,
                    reason: None,
                }));
        }
    }
}

impl RelayMuxStream {
    fn new(
        stream_id: u32,
        channel: RelayMuxChannel,
        hub: Arc<RelayMuxHub>,
        state: Arc<StreamState>,
        inbound_rx: mpsc::Receiver<RelayMuxMessage>,
    ) -> Arc<Self> {
        let task = spawn_credit_flusher(stream_id, Arc::clone(&state), hub.relay_tx.clone());
        Arc::new(Self {
            stream_id,
            channel,
            hub,
            state,
            inbound_rx: tokio::sync::Mutex::new(inbound_rx),
            credit_task: Mutex::new(Some(task)),
        })
    }

    pub fn is_closed(&self) -> bool {
        self.state.closed.load(Ordering::Acquire)
    }

    pub fn send_window(&self) -> u32 {
        self.state.send_window.load(Ordering::Acquire)
    }

    /// Effective maximum chunk size for this stream (clamped to peer window).
    pub fn max_chunk_bytes(&self) -> usize {
        self.state.effective_max_chunk
    }

    /// Receive the next inbound message and accumulate batched peer flow-control
    /// credit (flushed immediately at half-window or within 100 ms, never lost).
    /// Returns `None` promptly once the stream closes and buffered frames drain.
    pub async fn recv(&self) -> Option<RelayMuxMessage> {
        let mut rx = self.inbound_rx.lock().await;
        let msg = if let Ok(msg) = rx.try_recv() {
            msg
        } else {
            loop {
                if self.is_closed() {
                    return rx.try_recv().ok();
                }
                let closed = self.state.close_notify.notified();
                if self.is_closed() {
                    return rx.try_recv().ok();
                }
                tokio::select! {
                    biased;
                    maybe = rx.recv() => match maybe {
                        Some(msg) => break msg,
                        None => return None,
                    },
                    _ = closed => {
                        return rx.try_recv().ok();
                    }
                }
            }
        };
        let credit = u32::try_from(msg.bytes.len()).unwrap_or(u32::MAX);
        if credit > 0 && !self.is_closed() {
            let previous = self.state.pending_credit.fetch_add(credit, Ordering::AcqRel);
            let total = previous.saturating_add(credit);
            if total >= self.state.credit_threshold {
                self.flush_credit_now();
            } else if previous == 0 {
                // Only wake the 100 ms coalescing timer on the 0 -> >0 transition
                // so subsequent small packets batch cleanly instead of flushing early.
                self.state.credit_notify.notify_one();
            }
        }
        Some(msg)
    }

    fn flush_credit_now(&self) {
        if self.is_closed() {
            return;
        }
        let amount = self.state.pending_credit.swap(0, Ordering::AcqRel);
        if amount == 0 {
            return;
        }
        if self
            .hub
            .relay_tx
            .try_send(RelayFrame::Mux(RelayMuxFrame::Credit {
                stream_id: self.stream_id,
                bytes: amount,
            }))
            .is_err()
        {
            // Never silently drop flow-control credit: restore and let the
            // dedicated async flusher deliver it once channel capacity frees.
            self.state.pending_credit.fetch_add(amount, Ordering::AcqRel);
            self.state.credit_notify.notify_one();
        }
    }

    /// Send a binary or text payload, chunking to [`RELAY_MUX_MAX_CHUNK_BYTES`],
    /// applying window backpressure, session byte quota, and smooth RFB pacing.
    pub async fn send(
        &self,
        bytes: &[u8],
        is_text: bool,
        wait_budget: Duration,
    ) -> Result<(), RelayMuxError> {
        if self.is_closed() {
            return Err(RelayMuxError::Closed);
        }
        let smooth_rfb = self.hub.limits.rfb_min_interval_ms > 0;
        if self.channel == RelayMuxChannel::Rfb && !is_text && smooth_rfb {
            let delay = self.hub.quota.lock().rfb_pace_delay(
                bytes.len() as u64,
                self.hub.limits.rfb_byte_budget,
                self.hub.limits.rfb_min_interval_ms,
            );
            if let Some(d) = delay {
                let capped = d.min(wait_budget);
                let closed = self.state.close_notify.notified();
                if self.is_closed() {
                    return Err(RelayMuxError::Closed);
                }
                tokio::select! {
                    _ = tokio::time::sleep(capped) => {}
                    _ = closed => return Err(RelayMuxError::Closed),
                }
                if self.is_closed() {
                    return Err(RelayMuxError::Closed);
                }
            }
        }
        if bytes.is_empty() {
            let seq = self.state.next_seq.fetch_add(1, Ordering::Relaxed);
            return self
                .hub
                .relay_tx
                .send(RelayFrame::Mux(RelayMuxFrame::data_raw(
                    self.stream_id,
                    seq,
                    is_text,
                    Vec::new(),
                )))
                .await
                .map_err(|_| RelayMuxError::Closed);
        }

        let max_chunk = self.state.effective_max_chunk;
        for chunk in bytes.chunks(max_chunk) {
            if self.is_closed() {
                return Err(RelayMuxError::Closed);
            }
            let chunk_len = chunk.len() as u32;
            let reservation = self.wait_for_window(chunk_len, wait_budget).await?;
            {
                let mut quota = self.hub.quota.lock();
                quota.charge(
                    self.channel,
                    u64::from(chunk_len),
                    self.hub.limits.session_byte_quota,
                    self.hub.limits.rfb_byte_budget,
                    smooth_rfb,
                )?;
            }
            let seq = self.state.next_seq.fetch_add(1, Ordering::Relaxed);
            let frame = RelayMuxFrame::data_raw(self.stream_id, seq, is_text, chunk.to_vec());
            self.hub
                .relay_tx
                .send(RelayFrame::Mux(frame))
                .await
                .map_err(|_| RelayMuxError::Closed)?;
            reservation.disarm();
        }
        Ok(())
    }

    async fn wait_for_window(
        &self,
        needed: u32,
        wait_budget: Duration,
    ) -> Result<WindowReservation<'_>, RelayMuxError> {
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
                    return Ok(WindowReservation {
                        state: &self.state,
                        bytes: needed,
                    });
                }
                continue;
            }
            let notified = self.state.window_notify.notified();
            // Re-check both close and window after registering waiter so neither
            // a Credit nor mark_closed wakeup can be missed.
            if self.is_closed() {
                return Err(RelayMuxError::Closed);
            }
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
        self.state.mark_closed();
        if let Some(handle) = self.credit_task.lock().take() {
            handle.abort();
        }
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

fn spawn_credit_flusher(
    stream_id: u32,
    state: Arc<StreamState>,
    relay_tx: mpsc::Sender<RelayFrame>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            if state.closed.load(Ordering::Acquire) {
                break;
            }
            let pending = state.pending_credit.load(Ordering::Acquire);
            if pending == 0 {
                let notified = state.credit_notify.notified();
                if state.closed.load(Ordering::Acquire) {
                    break;
                }
                if state.pending_credit.load(Ordering::Acquire) == 0 {
                    notified.await;
                }
                continue;
            }
            if pending < state.credit_threshold {
                let deadline = tokio::time::Instant::now() + RELAY_MUX_CREDIT_FLUSH_INTERVAL;
                loop {
                    if state.closed.load(Ordering::Acquire) {
                        return;
                    }
                    let cur = state.pending_credit.load(Ordering::Acquire);
                    if cur == 0 || cur >= state.credit_threshold {
                        break;
                    }
                    let notified = state.credit_notify.notified();
                    if state.closed.load(Ordering::Acquire) {
                        return;
                    }
                    let cur2 = state.pending_credit.load(Ordering::Acquire);
                    if cur2 == 0 || cur2 >= state.credit_threshold {
                        break;
                    }
                    if tokio::time::timeout_at(deadline, notified).await.is_err() {
                        break;
                    }
                }
                if state.closed.load(Ordering::Acquire) {
                    break;
                }
            }
            let amount = state.pending_credit.swap(0, Ordering::AcqRel);
            if amount == 0 {
                continue;
            }
            if relay_tx
                .send(RelayFrame::Mux(RelayMuxFrame::Credit {
                    stream_id,
                    bytes: amount,
                }))
                .await
                .is_err()
            {
                break;
            }
        }
    })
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
        let (inbound_tx, inbound_rx) = mpsc::channel(RELAY_MUX_INBOUND_QUEUE);
        let credit_threshold = (self.limits.initial_window_bytes / 2).max(1);
        let state = StreamState::new(
            channel,
            inbound_tx,
            self.limits.initial_window_bytes,
            credit_threshold,
        );
        let stream_id = {
            let mut map = self.streams.lock();
            if map.len() >= self.limits.max_streams {
                return Err(RelayMuxError::TooManyStreams);
            }
            let mut candidate = self.next_local_id.fetch_add(2, Ordering::Relaxed);
            while map.contains_key(&candidate) {
                candidate = self.next_local_id.fetch_add(2, Ordering::Relaxed);
            }
            map.insert(candidate, Arc::clone(&state));
            candidate
        };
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
            state.mark_closed();
            self.streams.lock().remove(&stream_id);
            return Err(RelayMuxError::Closed);
        }
        Ok(RelayMuxStream::new(
            stream_id,
            channel,
            Arc::clone(self),
            state,
            inbound_rx,
        ))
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
                if window == Some(0) {
                    let _ = self.relay_tx.try_send(RelayFrame::Mux(RelayMuxFrame::Close {
                        stream_id,
                        reason: Some("invalid_window".into()),
                    }));
                    return Err(RelayMuxError::Protocol("mux window must be positive".into()));
                }
                let (inbound_tx, inbound_rx) = mpsc::channel(RELAY_MUX_INBOUND_QUEUE);
                // Enforce a 32 KiB minimum window floor under production limits so
                // a remote peer cannot trigger 1-byte chunk amplification DoS or
                // sub-32 KiB TerminalFrame truncation (tests using narrowed limits
                // may still exercise smaller windows safely via `effective_max_chunk`).
                let min_window = if self.limits.initial_window_bytes >= RELAY_MUX_MAX_CHUNK_BYTES as u32
                {
                    RELAY_MUX_MAX_CHUNK_BYTES as u32
                } else {
                    1
                };
                let max_window = self.limits.initial_window_bytes.saturating_mul(2).max(min_window);
                let initial_window = window
                    .unwrap_or(self.limits.initial_window_bytes)
                    .clamp(min_window, max_window);
                let credit_threshold = (initial_window / 2).max(1);
                let state = StreamState::new(channel, inbound_tx, initial_window, credit_threshold);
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
                    stream: RelayMuxStream::new(
                        stream_id,
                        channel,
                        Arc::clone(self),
                        state,
                        inbound_rx,
                    ),
                }))
            }
            RelayMuxFrame::Data {
                stream_id,
                text,
                b64,
                raw,
                ..
            } => {
                let bytes = match raw {
                    Some(bytes) => bytes,
                    None => URL_SAFE_NO_PAD
                        .decode(b64.as_bytes())
                        .map_err(|e| RelayMuxError::Protocol(format!("invalid mux b64: {e}")))?,
                };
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
                        state.mark_closed();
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
                    state.mark_closed();
                }
                Ok(None)
            }
        }
    }

    pub fn close_all(&self) {
        let drained: Vec<_> = self.streams.lock().drain().collect();
        for (_, state) in drained {
            state.mark_closed();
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

        assert!(matches!(
            rx.recv().await,
            Some(RelayFrame::Mux(RelayMuxFrame::Open {
                channel: RelayMuxChannel::Worker,
                ..
            }))
        ));

        term.send(&vec![b'a'; 512], false, Duration::from_secs(1))
            .await
            .unwrap();
        assert_eq!(term.send_window(), 0);
        assert!(matches!(
            term.send(b"blocked", false, Duration::from_millis(30)).await,
            Err(RelayMuxError::BackpressureTimeout)
        ));

        hub.handle_inbound(RelayMuxFrame::Credit {
            stream_id: 1,
            bytes: 256,
        })
        .unwrap();
        term.send(b"resumed", false, Duration::from_secs(1))
            .await
            .unwrap();

        hub.handle_inbound(RelayMuxFrame::Data {
            stream_id: worker.stream_id,
            seq: 0,
            text: false,
            b64: URL_SAFE_NO_PAD.encode(b"worker-frame"),
            raw: None,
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
        assert!(matches!(
            rfb.send(&vec![2u8; 100], false, Duration::from_secs(1)).await,
            Err(RelayMuxError::QuotaExceeded)
        ));
    }

    #[tokio::test]
    async fn smooth_rfb_pacer_bursts_multi_chunk_frame_without_per_chunk_250ms_stalls() {
        let (tx, mut rx) = mpsc::channel(64);
        let hub = RelayMuxHub::with_limits(
            tx,
            RelayMuxLimits {
                max_streams: 4,
                initial_window_bytes: 256 * 1024,
                session_byte_quota: 64 * 1024 * 1024,
                rfb_byte_budget: RELAY_MUX_RFB_BYTE_BUDGET_PER_MIN,
                rfb_min_interval_ms: RELAY_MUX_RFB_MIN_FRAME_INTERVAL_MS,
            },
        );
        let rfb = hub.open_stream(RelayMuxChannel::Rfb).await.unwrap();
        let _ = rx.recv().await; // Open

        // Sending a 160 KiB JPEG frame as ten 16 KiB calls used to stall for
        // 10 * 250 ms = 2.5 s (~0.4 FPS). With the smooth byte-rate pacer the
        // whole frame bursts within the 256 KiB bucket immediately.
        let started = Instant::now();
        let chunk = vec![0x7fu8; 16 * 1024];
        for _ in 0..10 {
            rfb.send(&chunk, false, Duration::from_secs(1))
                .await
                .unwrap();
        }
        assert!(
            started.elapsed() < Duration::from_millis(200),
            "160 KiB multi-chunk RFB frame should burst without 250 ms per-chunk sleeps (took {:?})",
            started.elapsed()
        );
        rfb.close(None).await;
    }

    #[tokio::test]
    async fn batches_credits_at_half_window_and_flushes_trailing_bytes_without_loss() {
        let (tx, mut rx) = mpsc::channel(64);
        let hub = RelayMuxHub::with_limits(
            tx,
            RelayMuxLimits {
                max_streams: 4,
                initial_window_bytes: 1024,
                session_byte_quota: 64 * 1024,
                rfb_byte_budget: 64 * 1024,
                rfb_min_interval_ms: 0,
            },
        );
        let term = hub
            .handle_inbound(RelayMuxFrame::Open {
                stream_id: 1,
                channel: RelayMuxChannel::Terminal,
                window: Some(1024),
            })
            .unwrap()
            .unwrap()
            .stream;

        // Three 200-byte chunks = 600 bytes (>= 512 half-window threshold) ->
        // emits ONE coalesced 600-byte Credit instead of three separate frames.
        for seq in 0..3 {
            hub.handle_inbound(RelayMuxFrame::data_raw(1, seq, false, vec![b'x'; 200]))
            .unwrap();
            let _ = term.recv().await.unwrap();
        }
        let first_credit = tokio::time::timeout(Duration::from_millis(50), rx.recv())
            .await
            .expect("half-window credit flushes immediately")
            .expect("credit frame");
        assert_eq!(
            first_credit,
            RelayFrame::Mux(RelayMuxFrame::Credit {
                stream_id: 1,
                bytes: 600,
            })
        );
        assert!(rx.try_recv().is_err(), "only one coalesced credit emitted");

        // A small 50-byte tail flushes automatically via the 100 ms timer.
        hub.handle_inbound(RelayMuxFrame::data_raw(1, 3, false, vec![b'y'; 50]))
        .unwrap();
        let _ = term.recv().await.unwrap();
        let tail_credit = tokio::time::timeout(Duration::from_millis(300), rx.recv())
            .await
            .expect("trailing credit flushes via timer")
            .expect("tail frame");
        assert_eq!(
            tail_credit,
            RelayFrame::Mux(RelayMuxFrame::Credit {
                stream_id: 1,
                bytes: 50,
            })
        );
        term.close(None).await;
    }

    #[tokio::test]
    async fn recv_unblocks_on_remote_close_and_drop_frees_stream_slot() {
        let (tx, _rx) = mpsc::channel(64);
        let hub = RelayMuxHub::new(tx);

        // Remote Open with window=0 is rejected; small window under default limits clamps to 32 KiB.
        assert!(hub
            .handle_inbound(RelayMuxFrame::Open {
                stream_id: 1,
                channel: RelayMuxChannel::Terminal,
                window: Some(0),
            })
            .is_err());
        let stream = hub
            .handle_inbound(RelayMuxFrame::Open {
                stream_id: 3,
                channel: RelayMuxChannel::Terminal,
                window: Some(128),
            })
            .unwrap()
            .unwrap()
            .stream;
        assert_eq!(stream.send_window(), RELAY_MUX_MAX_CHUNK_BYTES as u32);
        assert_eq!(stream.max_chunk_bytes(), RELAY_MUX_MAX_CHUNK_BYTES);

        // Remote Close must unblock recv() promptly with None instead of hanging forever.
        let recv_task = {
            let s = Arc::clone(&stream);
            tokio::spawn(async move { s.recv().await })
        };
        tokio::task::yield_now().await;
        hub.handle_inbound(RelayMuxFrame::Close {
            stream_id: 3,
            reason: Some("bye".into()),
        })
        .unwrap();
        let res = tokio::time::timeout(Duration::from_millis(200), recv_task)
            .await
            .expect("recv must not hang on remote Close")
            .unwrap();
        assert!(res.is_none());

        // Dropping an unclosed stream frees its hub slot automatically.
        {
            let worker = hub
                .handle_inbound(RelayMuxFrame::Open {
                    stream_id: 5,
                    channel: RelayMuxChannel::Worker,
                    window: None,
                })
                .unwrap()
                .unwrap()
                .stream;
            assert_eq!(hub.active_streams(), 1);
            drop(worker);
        }
        assert_eq!(hub.active_streams(), 0);
    }

    #[tokio::test]
    async fn quota_exceeded_does_not_leak_send_window_and_rfb_pacer_does_not_double_credit() {
        let (tx, _rx) = mpsc::channel(64);
        let hub = RelayMuxHub::with_limits(
            tx,
            RelayMuxLimits {
                max_streams: 4,
                initial_window_bytes: 1024,
                session_byte_quota: 256,
                rfb_byte_budget: 256,
                rfb_min_interval_ms: 0,
            },
        );
        let stream = hub.open_stream(RelayMuxChannel::Terminal).await.unwrap();
        stream
            .send(&vec![1u8; 256], false, Duration::from_secs(1))
            .await
            .unwrap();
        assert_eq!(stream.send_window(), 768);
        // Exceeding quota must NOT leak `send_window`.
        assert!(matches!(
            stream
                .send(&vec![2u8; 256], false, Duration::from_secs(1))
                .await,
            Err(RelayMuxError::QuotaExceeded)
        ));
        assert_eq!(stream.send_window(), 768);
        stream.close(None).await;

        // Verify rfb_pace_delay advances `rfb_pacer_last` by `delay` (no 2x double-credit).
        let mut qw = QuotaWindow::default();
        let cap = 60 * 1024u64; // 1 KiB/s sustained, burst = 32 KiB
        assert!(qw.rfb_pace_delay(32 * 1024, cap, 250).is_none()); // drain burst
        let d1 = qw.rfb_pace_delay(2048, cap, 250).expect("must pace");
        assert!(d1 >= Duration::from_millis(1900));
        // Second call immediately after must ALSO pace (because rfb_pacer_last is in the future).
        let d2 = qw.rfb_pace_delay(2048, cap, 250).expect("must pace again");
        assert!(d2 >= Duration::from_millis(1900));
    }
}
