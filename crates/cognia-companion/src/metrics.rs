//! Prometheus text exposition for the companion front door (ADR-0059 D9).
//!
//! Same hand-rolled pattern as `services/{signaling,share}-server/src/
//! metrics.rs` — no client-library dependency, atomics + a render function.
//! Served at operator-gated `GET /metrics`; the payload reveals
//! only aggregate counters). Counters are process-global (the usual
//! `TLS_FINGERPRINT` idiom) so the RPC handler / middleware / WS paths can
//! bump them without threading state.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use axum::response::{IntoResponse, Response};
use once_cell::sync::Lazy;

pub mod turns;

static STARTED_AT: Lazy<Instant> = Lazy::new(Instant::now);

static AUTH_FAILURES_TOTAL: AtomicU64 = AtomicU64::new(0);
static DPOP_REJECTIONS_TOTAL: AtomicU64 = AtomicU64::new(0);
static DPOP_REPLAYS_TOTAL: AtomicU64 = AtomicU64::new(0);
static DPOP_CACHE_FULL_TOTAL: AtomicU64 = AtomicU64::new(0);
static DPOP_DEVICE_QUOTA_TOTAL: AtomicU64 = AtomicU64::new(0);
static WS_CLIENTS_ACTIVE: AtomicI64 = AtomicI64::new(0);
static WORKFLOW_APP_REQUESTS_TOTAL: AtomicU64 = AtomicU64::new(0);
static WORKFLOW_APP_ERRORS_TOTAL: AtomicU64 = AtomicU64::new(0);
static WORKFLOW_APP_QUOTA_REJECTIONS_TOTAL: AtomicU64 = AtomicU64::new(0);
static WORKFLOW_APP_SSE_ACTIVE: AtomicI64 = AtomicI64::new(0);
static WORKFLOW_APP_CHALLENGES_ISSUED_TOTAL: AtomicU64 = AtomicU64::new(0);
static WORKFLOW_APP_CHALLENGES_SOLVED_TOTAL: AtomicU64 = AtomicU64::new(0);

/// Extended finite buckets up to 120s so slow RPC tails are not truncated at 10s (F16).
pub const RPC_DURATION_BUCKETS_SECONDS: [f64; 12] = [
    0.01, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0, 120.0,
];

#[derive(Clone, Copy, Debug)]
struct LatencyHistogramSnapshot {
    buckets: [u64; RPC_DURATION_BUCKETS_SECONDS.len() + 1],
    count: u64,
    sum_micros: u64,
    overflow_count: u64,
}

impl Default for LatencyHistogramSnapshot {
    fn default() -> Self {
        Self {
            buckets: [0; RPC_DURATION_BUCKETS_SECONDS.len() + 1],
            count: 0,
            sum_micros: 0,
            overflow_count: 0,
        }
    }
}

impl LatencyHistogramSnapshot {
    fn observe(&mut self, elapsed: Duration) {
        let elapsed_seconds = elapsed.as_secs_f64();
        let micros = elapsed.as_micros().min(u64::MAX as u128) as u64;
        for (index, boundary) in RPC_DURATION_BUCKETS_SECONDS.iter().enumerate() {
            if elapsed_seconds <= *boundary {
                self.buckets[index] += 1;
            }
        }
        if elapsed_seconds > *RPC_DURATION_BUCKETS_SECONDS.last().unwrap() {
            self.overflow_count += 1;
        }
        self.buckets[RPC_DURATION_BUCKETS_SECONDS.len()] += 1;
        self.count += 1;
        self.sum_micros = self.sum_micros.saturating_add(micros);
    }

    fn render(&self, metric_name: &str, labels: &str, out: &mut String) {
        for (index, boundary) in RPC_DURATION_BUCKETS_SECONDS.iter().enumerate() {
            out.push_str(&format!(
                "{metric_name}_bucket{{{labels},le=\"{boundary}\"}} {}\n",
                self.buckets[index]
            ));
        }
        out.push_str(&format!(
            "{metric_name}_bucket{{{labels},le=\"+Inf\"}} {}\n",
            self.buckets[RPC_DURATION_BUCKETS_SECONDS.len()]
        ));
        out.push_str(&format!(
            "{metric_name}_sum{{{labels}}} {:.6}\n",
            self.sum_micros as f64 / 1_000_000.0
        ));
        out.push_str(&format!(
            "{metric_name}_count{{{labels}}} {}\n",
            self.count
        ));
    }
}

/// One latency distribution protected by a single lock so concurrent scrapes
/// always observe monotonic cumulative buckets and `+Inf == _count` (F16).
#[derive(Default)]
struct LatencyHistogram {
    inner: Mutex<LatencyHistogramSnapshot>,
}

impl LatencyHistogram {
    fn record(&self, elapsed: Duration) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.observe(elapsed);
    }

    fn snapshot(&self) -> LatencyHistogramSnapshot {
        *self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// Per plane: one latency distribution per outcome, so a fast 202 or a fast
/// refusal never pulls the completed requests' tail down (audit A10).
#[derive(Default)]
struct RpcPlaneMetrics {
    in_flight: AtomicI64,
    /// Indexed by [`RpcOutcome::index`].
    durations: [LatencyHistogram; RPC_OUTCOME_LABELS.len()],
    /// Indexed by [`RpcRejection::index`].
    rejections: [AtomicU64; RPC_REJECTION_LABELS.len()],
}

static PUBLIC_RPC_METRICS: Lazy<RpcPlaneMetrics> = Lazy::new(RpcPlaneMetrics::default);
static INTERNAL_RPC_METRICS: Lazy<RpcPlaneMetrics> = Lazy::new(RpcPlaneMetrics::default);
static WEBRTC_RPC_METRICS: Lazy<RpcPlaneMetrics> = Lazy::new(RpcPlaneMetrics::default);
static CONTRACT_INPUT_VIOLATIONS_TOTAL: AtomicU64 = AtomicU64::new(0);
static CONTRACT_OUTPUT_VIOLATIONS_TOTAL: AtomicU64 = AtomicU64::new(0);
static CONTRACT_MISMATCHES_TOTAL: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RpcPlane {
    Public,
    Internal,
    WebRtc,
}

impl RpcPlane {
    fn label(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Internal => "internal",
            Self::WebRtc => "webrtc",
        }
    }

    fn metrics(self) -> &'static RpcPlaneMetrics {
        match self {
            Self::Public => &PUBLIC_RPC_METRICS,
            Self::Internal => &INTERNAL_RPC_METRICS,
            Self::WebRtc => &WEBRTC_RPC_METRICS,
        }
    }
}

const RPC_OUTCOME_LABELS: [&str; 4] = ["completed", "accepted", "error", "replayed_error"];
const RPC_REJECTION_LABELS: [&str; 4] = [
    "capacity",
    "rate_limited",
    "quota_exceeded",
    "unavailable",
];

/// Closed allowlist of critical Host RPC methods tracked individually; every
/// other method folds into `_OTHER` so series cardinality remains strictly bounded (F03).
const TRACKED_RPC_METHODS: [&str; 17] = [
    "host_state_submit",
    "host_state_snapshot",
    "host_state_tail",
    "agent_send",
    "claude_send_prompt",
    "claude_session_messages",
    "claude_sessions_list",
    "session_timeline",
    "session_list",
    "message_get_by_session",
    "file_read",
    "file_write",
    "terminal_exec",
    "terminal_create",
    "git_status",
    "git_diff",
    "browser_navigate",
];

pub fn normalize_rpc_method(name: &str) -> &'static str {
    TRACKED_RPC_METHODS
        .iter()
        .copied()
        .find(|candidate| *candidate == name)
        .unwrap_or("_OTHER")
}

/// Cross-carrier execution metrics keyed by `(rpc_method, transport, outcome)` (F03).
#[derive(Default)]
struct RpcMethodMetrics {
    series: Mutex<BTreeMap<(&'static str, &'static str, &'static str), LatencyHistogramSnapshot>>,
}

static RPC_METHOD_METRICS: Lazy<RpcMethodMetrics> = Lazy::new(RpcMethodMetrics::default);

pub fn record_rpc_method_execution(
    method_name: &str,
    transport: &'static str,
    outcome: &'static str,
    elapsed: Duration,
) {
    // Exclude Host turn metric self-reporting from business RPC distributions (F07).
    if method_name == "host_turn_observe" {
        return;
    }
    let method = normalize_rpc_method(method_name);
    let mut map = RPC_METHOD_METRICS
        .series
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    map.entry((method, transport, outcome))
        .or_default()
        .observe(elapsed);
}

/// Outer HTTP RPC ingress metrics covering pre-handler admission, auth, body
/// parsing and response construction (F03).
#[derive(Default)]
struct HttpIngressMetrics {
    series: Mutex<BTreeMap<(&'static str, &'static str), LatencyHistogramSnapshot>>,
}

static HTTP_RPC_INGRESS_METRICS: Lazy<HttpIngressMetrics> = Lazy::new(HttpIngressMetrics::default);

fn status_class(status: axum::http::StatusCode) -> &'static str {
    match status.as_u16() {
        202 => "202",
        200..=299 => "2xx",
        401 => "401",
        403 => "403",
        413 => "413",
        429 => "429",
        400..=499 => "4xx",
        500..=599 => "5xx",
        _ => "other",
    }
}

pub fn record_http_rpc_ingress(
    plane: RpcPlane,
    status: axum::http::StatusCode,
    elapsed: Duration,
) {
    let mut map = HTTP_RPC_INGRESS_METRICS
        .series
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    map.entry((plane.label(), status_class(status)))
        .or_default()
        .observe(elapsed);
}

/// How a request ended. `Accepted` is the 202 a caller gets while the same
/// idempotent request is still running elsewhere: an acknowledgement, not the
/// work, so it keeps its own latency distribution.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RpcOutcome {
    Completed,
    Accepted,
    Error { rejection: Option<RpcRejection> },
    /// Replayed persisted failure receipt (F19): distinct from a fresh error
    /// and never counted as a new rejection.
    ReplayedError,
}

impl RpcOutcome {
    fn index(self) -> usize {
        match self {
            Self::Completed => 0,
            Self::Accepted => 1,
            Self::Error { .. } => 2,
            Self::ReplayedError => 3,
        }
    }
}

/// Why a request was refused before it could run (audit A10). Only
/// `Capacity` means this Host is saturated; a device over its quota or a
/// dependency that is down is not load this Host failed to carry.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RpcRejection {
    /// The brain bridge's in-flight, queue or byte budget was full.
    Capacity,
    /// The device outran its own request-rate bucket (429).
    RateLimited,
    /// A resource or concurrency quota (such as browser session limit) was reached (429, F20).
    QuotaExceeded,
    /// Anything else answered 503: the contract catalog, the security store
    /// or the brain is unavailable, or the command is not served here.
    Unavailable,
}

impl RpcRejection {
    fn index(self) -> usize {
        match self {
            Self::Capacity => 0,
            Self::RateLimited => 1,
            Self::QuotaExceeded => 2,
            Self::Unavailable => 3,
        }
    }

    /// Classify a rejection using both HTTP status and stable Problem code (F20).
    pub fn classify_problem(
        status: axum::http::StatusCode,
        code: Option<&str>,
        detail: &str,
    ) -> Option<Self> {
        match status {
            axum::http::StatusCode::TOO_MANY_REQUESTS => {
                if let Some(code) = code {
                    if matches!(
                        code,
                        "browser_session_quota_exceeded"
                            | "quota_exceeded"
                            | "session_limit_exceeded"
                            | "concurrency_limit_exceeded"
                    ) || code.ends_with("_quota_exceeded")
                    {
                        return Some(Self::QuotaExceeded);
                    }
                }
                Some(Self::RateLimited)
            }
            axum::http::StatusCode::SERVICE_UNAVAILABLE
                if detail.starts_with(super::rpc_error::BRAIN_BRIDGE_OVERLOADED) =>
            {
                Some(Self::Capacity)
            }
            axum::http::StatusCode::SERVICE_UNAVAILABLE => Some(Self::Unavailable),
            _ => None,
        }
    }

    /// Backward-compatible wrapper when no Problem code is available.
    pub fn classify(status: axum::http::StatusCode, detail: &str) -> Option<Self> {
        Self::classify_problem(status, None, detail)
    }
}

pub struct RpcObservation {
    plane: RpcPlane,
    started_at: Instant,
    finished: bool,
}

impl RpcObservation {
    pub fn start(plane: RpcPlane) -> Self {
        plane.metrics().in_flight.fetch_add(1, Ordering::Relaxed);
        Self {
            plane,
            started_at: Instant::now(),
            finished: false,
        }
    }

    pub fn finish(mut self, outcome: RpcOutcome) {
        self.record(outcome);
        self.finished = true;
    }

    fn record(&self, outcome: RpcOutcome) {
        let metrics = self.plane.metrics();
        metrics.in_flight.fetch_sub(1, Ordering::Relaxed);
        metrics.record(outcome, self.started_at.elapsed());
    }
}

struct RpcPlaneSnapshot {
    label: &'static str,
    in_flight: i64,
    durations: [LatencyHistogramSnapshot; RPC_OUTCOME_LABELS.len()],
    rejections: [u64; RPC_REJECTION_LABELS.len()],
}

impl RpcPlaneMetrics {
    fn record(&self, outcome: RpcOutcome, elapsed: std::time::Duration) {
        if let RpcOutcome::Error {
            rejection: Some(rejection),
        } = outcome
        {
            self.rejections[rejection.index()].fetch_add(1, Ordering::Relaxed);
        }
        self.durations[outcome.index()].record(elapsed);
    }

    fn snapshot(&self, label: &'static str) -> RpcPlaneSnapshot {
        RpcPlaneSnapshot {
            label,
            in_flight: self.in_flight.load(Ordering::Relaxed).max(0),
            durations: std::array::from_fn(|i| self.durations[i].snapshot()),
            rejections: std::array::from_fn(|i| self.rejections[i].load(Ordering::Relaxed)),
        }
    }

    #[cfg(test)]
    fn render(&self, label: &'static str, out: &mut String) {
        render_rpc_plane_snapshots(&[self.snapshot(label)], out);
    }
}

fn render_rpc_plane_snapshots(planes: &[RpcPlaneSnapshot], out: &mut String) {
    out.push_str("# HELP cognia_rpc_requests_total Canonical RPC requests by plane and outcome.\n");
    out.push_str("# TYPE cognia_rpc_requests_total counter\n");
    for plane in planes {
        for (outcome, snap) in RPC_OUTCOME_LABELS.iter().zip(&plane.durations) {
            out.push_str(&format!(
                "cognia_rpc_requests_total{{plane=\"{}\",outcome=\"{outcome}\"}} {}\n",
                plane.label, snap.count
            ));
        }
    }

    out.push_str(
        "# HELP cognia_rpc_rejections_total RPC requests refused before running, by reason: \
         capacity (the brain bridge's in-flight or queue limit; the saturation signal), \
         rate_limited (a device over its request-rate bucket), \
         quota_exceeded (a resource or session quota such as browser session limit), \
         unavailable (a dependency is down or the command is not served here).\n",
    );
    out.push_str("# TYPE cognia_rpc_rejections_total counter\n");
    for plane in planes {
        for (reason, count) in RPC_REJECTION_LABELS.iter().zip(&plane.rejections) {
            out.push_str(&format!(
                "cognia_rpc_rejections_total{{plane=\"{}\",reason=\"{reason}\"}} {count}\n",
                plane.label
            ));
        }
    }

    out.push_str("# HELP cognia_rpc_in_flight RPC requests currently executing.\n");
    out.push_str("# TYPE cognia_rpc_in_flight gauge\n");
    for plane in planes {
        out.push_str(&format!(
            "cognia_rpc_in_flight{{plane=\"{}\"}} {}\n",
            plane.label, plane.in_flight
        ));
    }

    out.push_str(
        "# HELP cognia_rpc_duration_seconds Canonical RPC request latency by outcome: \
         completed work, the 202 acknowledging a request already running, fresh errors, and replayed error receipts.\n",
    );
    out.push_str("# TYPE cognia_rpc_duration_seconds histogram\n");
    for plane in planes {
        for (outcome, snap) in RPC_OUTCOME_LABELS.iter().zip(&plane.durations) {
            let series = format!("plane=\"{}\",outcome=\"{outcome}\"", plane.label);
            snap.render("cognia_rpc_duration_seconds", &series, out);
        }
    }

    out.push_str(
        "# HELP cognia_rpc_duration_overflow_total RPC observations exceeding the highest finite duration bucket (120s).\n",
    );
    out.push_str("# TYPE cognia_rpc_duration_overflow_total counter\n");
    for plane in planes {
        for (outcome, snap) in RPC_OUTCOME_LABELS.iter().zip(&plane.durations) {
            out.push_str(&format!(
                "cognia_rpc_duration_overflow_total{{plane=\"{}\",outcome=\"{outcome}\"}} {}\n",
                plane.label, snap.overflow_count
            ));
        }
    }
}

impl Drop for RpcObservation {
    fn drop(&mut self) {
        if !self.finished {
            self.record(RpcOutcome::Error { rejection: None });
            self.finished = true;
        }
    }
}

// The durable-operation counters live beside the operation document, so the
// security store that owns the ledger can count an interrupted operation
// without depending on the metrics renderer.
pub use super::operations::{record_operation, OperationOutcome};

pub fn record_contract_violation(direction: cognia_headless_contract::ContractDirection) {
    let counter = match direction {
        cognia_headless_contract::ContractDirection::Input => &CONTRACT_INPUT_VIOLATIONS_TOTAL,
        cognia_headless_contract::ContractDirection::Output => &CONTRACT_OUTPUT_VIOLATIONS_TOTAL,
    };
    counter.fetch_add(1, Ordering::Relaxed);
}

pub fn record_contract_mismatch() {
    CONTRACT_MISMATCHES_TOTAL.fetch_add(1, Ordering::Relaxed);
}

// ── Lark dual-entry counters (plan 2026-07-24 P6.2) ─────────────────────────
// Bumped by the `/integrations/lark/*` handlers directly and by the brain via
// the `lark_metrics_record` RPC arm (hardcoded name allowlist below — the
// brain cannot mint arbitrary series).
static LARK_SSO_LOGINS_TOTAL: AtomicU64 = AtomicU64::new(0);
static LARK_SSO_FAILURES_TOTAL: AtomicU64 = AtomicU64::new(0);
static LARK_ENTRY_RESOLVE_OK_TOTAL: AtomicU64 = AtomicU64::new(0);
static LARK_ENTRY_RESOLVE_DENIED_TOTAL: AtomicU64 = AtomicU64::new(0);
static LARK_PRINCIPAL_UNBOUND_TOTAL: AtomicU64 = AtomicU64::new(0);
static LARK_CALLBACK_AUTH_DENIED_TOTAL: AtomicU64 = AtomicU64::new(0);
static LARK_CHAT_TAB_SYNC_FAILURES_TOTAL: AtomicU64 = AtomicU64::new(0);
static LARK_NATIVE_SLASH_TOTAL: AtomicU64 = AtomicU64::new(0);
static LARK_MESSAGE_IMPORTS_TOTAL: AtomicU64 = AtomicU64::new(0);
static LARK_MESSAGE_IMPORT_DENIED_TOTAL: AtomicU64 = AtomicU64::new(0);
static LARK_GROUP_MENU_SYNC_FAILURES_TOTAL: AtomicU64 = AtomicU64::new(0);
static LARK_PLUS_CREATE_TOTAL: AtomicU64 = AtomicU64::new(0);
static LARK_PLUS_CREATE_DENIED_TOTAL: AtomicU64 = AtomicU64::new(0);
static LARK_CALLBACK_AUTH_WOULD_DENY_TOTAL: AtomicU64 = AtomicU64::new(0);
static LARK_INBOUND_RATE_LIMITED_TOTAL: AtomicU64 = AtomicU64::new(0);

/// Bump one Lark counter by its exposition name (without the `cognia_`
/// prefix). Returns `false` for unknown names so the RPC arm can reject them.
pub fn record_lark_counter(name: &str) -> bool {
    let counter = match name {
        "lark_sso_logins_total" => &LARK_SSO_LOGINS_TOTAL,
        "lark_sso_failures_total" => &LARK_SSO_FAILURES_TOTAL,
        "lark_entry_resolve_ok_total" => &LARK_ENTRY_RESOLVE_OK_TOTAL,
        "lark_entry_resolve_denied_total" => &LARK_ENTRY_RESOLVE_DENIED_TOTAL,
        "lark_principal_unbound_total" => &LARK_PRINCIPAL_UNBOUND_TOTAL,
        "lark_callback_auth_denied_total" => &LARK_CALLBACK_AUTH_DENIED_TOTAL,
        "lark_chat_tab_sync_failures_total" => &LARK_CHAT_TAB_SYNC_FAILURES_TOTAL,
        "lark_native_slash_total" => &LARK_NATIVE_SLASH_TOTAL,
        "lark_message_imports_total" => &LARK_MESSAGE_IMPORTS_TOTAL,
        "lark_message_import_denied_total" => &LARK_MESSAGE_IMPORT_DENIED_TOTAL,
        "lark_group_menu_sync_failures_total" => &LARK_GROUP_MENU_SYNC_FAILURES_TOTAL,
        "lark_plus_create_total" => &LARK_PLUS_CREATE_TOTAL,
        "lark_plus_create_denied_total" => &LARK_PLUS_CREATE_DENIED_TOTAL,
        "lark_callback_auth_would_deny_total" => &LARK_CALLBACK_AUTH_WOULD_DENY_TOTAL,
        "lark_inbound_rate_limited_total" => &LARK_INBOUND_RATE_LIMITED_TOTAL,
        _ => return false,
    };
    counter.fetch_add(1, Ordering::Relaxed);
    true
}

// ── Sandbox previews and snapshots (ADR-0231 phase 2) ───────────────────────
// Closed label sets: callers pass a fixed event name, unknown names are
// dropped rather than minting a new series.
const PREVIEW_EVENTS: [&str; 7] = [
    "created",
    "created_paired",
    "opened",
    "redeemed",
    "revoked",
    "device_request",
    "device_denied",
];
static PREVIEW_EVENTS_TOTAL: [AtomicU64; 7] = [const { AtomicU64::new(0) }; 7];
const SNAPSHOT_OPERATIONS: [&str; 5] = ["create", "delete", "pin", "fork", "restore"];
static SNAPSHOT_OPERATIONS_TOTAL: [[AtomicU64; 2]; 5] =
    [const { [const { AtomicU64::new(0) }; 2] }; 5];

/// Count one sandbox preview lifecycle event. Returns `false` for a name
/// outside the closed set.
pub fn record_preview_event(event: &str) -> bool {
    let Some(index) = PREVIEW_EVENTS.iter().position(|known| *known == event) else {
        return false;
    };
    PREVIEW_EVENTS_TOTAL[index].fetch_add(1, Ordering::Relaxed);
    true
}

/// Count one snapshot operation outcome. Returns `false` for an unknown
/// operation.
pub fn record_snapshot_operation(operation: &str, success: bool) -> bool {
    let Some(index) = SNAPSHOT_OPERATIONS
        .iter()
        .position(|known| *known == operation)
    else {
        return false;
    };
    SNAPSHOT_OPERATIONS_TOTAL[index][usize::from(!success)].fetch_add(1, Ordering::Relaxed);
    true
}

fn push_sandbox_metrics(out: &mut String) {
    out.push_str(
        "# HELP cognia_sandbox_preview_events_total Sandbox preview grant lifecycle events.\n",
    );
    out.push_str("# TYPE cognia_sandbox_preview_events_total counter\n");
    for (event, counter) in PREVIEW_EVENTS.iter().zip(&PREVIEW_EVENTS_TOTAL) {
        out.push_str(&format!(
            "cognia_sandbox_preview_events_total{{event=\"{event}\"}} {}\n",
            counter.load(Ordering::Relaxed)
        ));
    }
    out.push_str(
        "# HELP cognia_sandbox_snapshot_operations_total Sandbox snapshot operations by outcome.\n",
    );
    out.push_str("# TYPE cognia_sandbox_snapshot_operations_total counter\n");
    for (operation, counters) in SNAPSHOT_OPERATIONS.iter().zip(&SNAPSHOT_OPERATIONS_TOTAL) {
        for (outcome, counter) in ["ok", "error"].iter().zip(counters) {
            out.push_str(&format!(
                "cognia_sandbox_snapshot_operations_total{{operation=\"{operation}\",outcome=\"{outcome}\"}} {}\n",
                counter.load(Ordering::Relaxed)
            ));
        }
    }
}

/// Force `STARTED_AT` early so uptime measures boot, not first scrape.
pub fn init() {
    Lazy::force(&STARTED_AT);
}

pub fn record_auth_failure() {
    AUTH_FAILURES_TOTAL.fetch_add(1, Ordering::Relaxed);
}

pub fn record_dpop_replay() {
    DPOP_REPLAYS_TOTAL.fetch_add(1, Ordering::Relaxed);
}

pub fn record_dpop_cache_full() {
    DPOP_CACHE_FULL_TOTAL.fetch_add(1, Ordering::Relaxed);
}

pub fn record_dpop_device_quota() {
    DPOP_DEVICE_QUOTA_TOTAL.fetch_add(1, Ordering::Relaxed);
}

pub fn record_dpop_rejection() {
    DPOP_REJECTIONS_TOTAL.fetch_add(1, Ordering::Relaxed);
}

pub fn ws_client_connected() {
    WS_CLIENTS_ACTIVE.fetch_add(1, Ordering::Relaxed);
}

pub fn ws_client_disconnected() {
    WS_CLIENTS_ACTIVE.fetch_sub(1, Ordering::Relaxed);
}

pub fn record_workflow_app_request(success: bool, quota_rejected: bool) {
    WORKFLOW_APP_REQUESTS_TOTAL.fetch_add(1, Ordering::Relaxed);
    if !success {
        WORKFLOW_APP_ERRORS_TOTAL.fetch_add(1, Ordering::Relaxed);
    }
    if quota_rejected {
        WORKFLOW_APP_QUOTA_REJECTIONS_TOTAL.fetch_add(1, Ordering::Relaxed);
    }
}

pub fn record_workflow_app_challenge(solved: bool) {
    if solved {
        WORKFLOW_APP_CHALLENGES_SOLVED_TOTAL.fetch_add(1, Ordering::Relaxed);
    } else {
        WORKFLOW_APP_CHALLENGES_ISSUED_TOTAL.fetch_add(1, Ordering::Relaxed);
    }
}

pub struct WorkflowAppSseGuard;

impl WorkflowAppSseGuard {
    pub fn connect() -> Self {
        WORKFLOW_APP_SSE_ACTIVE.fetch_add(1, Ordering::Relaxed);
        Self
    }
}

impl Drop for WorkflowAppSseGuard {
    fn drop(&mut self) {
        WORKFLOW_APP_SSE_ACTIVE.fetch_sub(1, Ordering::Relaxed);
    }
}

fn push_metric(
    out: &mut String,
    name: &str,
    kind: &str,
    help: &str,
    value: impl std::fmt::Display,
) {
    out.push_str(&format!("# HELP {name} {help}\n"));
    out.push_str(&format!("# TYPE {name} {kind}\n"));
    out.push_str(&format!("{name} {value}\n"));
}

/// Render the exposition. Pure over the atomics + the live supervision
/// globals — unit-tested without a server.
pub fn render_prometheus() -> String {
    let mut out = String::with_capacity(2048);
    push_metric(
        &mut out,
        "cognia_uptime_seconds",
        "gauge",
        "Seconds since the front door booted.",
        STARTED_AT.elapsed().as_secs(),
    );
    push_metric(
        &mut out,
        "cognia_auth_failures_total",
        "counter",
        "JWT middleware rejections (bad/expired/missing tokens).",
        AUTH_FAILURES_TOTAL.load(Ordering::Relaxed),
    );
    push_metric(
        &mut out,
        "cognia_dpop_rejections_total",
        "counter",
        "Rejected DPoP proofs with invalid signatures, expiry, or request bindings.",
        DPOP_REJECTIONS_TOTAL.load(Ordering::Relaxed),
    );
    push_metric(
        &mut out,
        "cognia_dpop_replays_total",
        "counter",
        "Rejected DPoP proofs whose jti was already consumed.",
        DPOP_REPLAYS_TOTAL.load(Ordering::Relaxed),
    );
    push_metric(
        &mut out,
        "cognia_dpop_cache_full_total",
        "counter",
        "Unseen DPoP proofs refused because the replay cache had no room.",
        DPOP_CACHE_FULL_TOTAL.load(Ordering::Relaxed),
    );
    push_metric(
        &mut out,
        "cognia_dpop_device_quota_total",
        "counter",
        "Unseen DPoP proofs refused because their device had used its replay-cache quota.",
        DPOP_DEVICE_QUOTA_TOTAL.load(Ordering::Relaxed),
    );
    push_metric(
        &mut out,
        "cognia_ws_clients_active",
        "gauge",
        "Open /ws/events client connections.",
        WS_CLIENTS_ACTIVE.load(Ordering::Relaxed).max(0),
    );
    push_metric(
        &mut out,
        "cognia_workflow_app_requests_total",
        "counter",
        "Public Workflow App bridge requests.",
        WORKFLOW_APP_REQUESTS_TOTAL.load(Ordering::Relaxed),
    );
    push_metric(
        &mut out,
        "cognia_workflow_app_errors_total",
        "counter",
        "Public Workflow App bridge requests that returned errors.",
        WORKFLOW_APP_ERRORS_TOTAL.load(Ordering::Relaxed),
    );
    push_metric(
        &mut out,
        "cognia_workflow_app_quota_rejections_total",
        "counter",
        "Public Workflow App requests rejected by deployment quotas.",
        WORKFLOW_APP_QUOTA_REJECTIONS_TOTAL.load(Ordering::Relaxed),
    );
    push_metric(
        &mut out,
        "cognia_workflow_app_sse_active",
        "gauge",
        "Open Workflow App SSE streams.",
        WORKFLOW_APP_SSE_ACTIVE.load(Ordering::Relaxed).max(0),
    );
    push_metric(
        &mut out,
        "cognia_workflow_app_challenges_issued_total",
        "counter",
        "Adaptive anonymous Workflow App challenges issued.",
        WORKFLOW_APP_CHALLENGES_ISSUED_TOTAL.load(Ordering::Relaxed),
    );
    push_metric(
        &mut out,
        "cognia_workflow_app_challenges_solved_total",
        "counter",
        "Adaptive anonymous Workflow App challenges solved.",
        WORKFLOW_APP_CHALLENGES_SOLVED_TOTAL.load(Ordering::Relaxed),
    );

    let plane_snapshots = [
        RpcPlane::Public.metrics().snapshot(RpcPlane::Public.label()),
        RpcPlane::Internal.metrics().snapshot(RpcPlane::Internal.label()),
        RpcPlane::WebRtc.metrics().snapshot(RpcPlane::WebRtc.label()),
    ];
    render_rpc_plane_snapshots(&plane_snapshots, &mut out);
    // Cross-carrier allowlisted per-method execution metrics (F03).
    {
        let methods = RPC_METHOD_METRICS
            .series
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        out.push_str(
            "# HELP cognia_rpc_method_duration_seconds Cross-carrier RPC execution latency by allowlisted method (_OTHER for remaining), transport, and outcome.\n",
        );
        out.push_str("# TYPE cognia_rpc_method_duration_seconds histogram\n");
        for ((method, transport, outcome), snap) in &methods {
            let labels = format!(
                "rpc_method=\"{method}\",transport=\"{transport}\",outcome=\"{outcome}\""
            );
            snap.render("cognia_rpc_method_duration_seconds", &labels, &mut out);
        }
        out.push_str(
            "# HELP cognia_rpc_method_duration_overflow_total Per-method RPC observations exceeding the highest finite duration bucket (120s).\n",
        );
        out.push_str("# TYPE cognia_rpc_method_duration_overflow_total counter\n");
        for ((method, transport, outcome), snap) in &methods {
            out.push_str(&format!(
                "cognia_rpc_method_duration_overflow_total{{rpc_method=\"{method}\",transport=\"{transport}\",outcome=\"{outcome}\"}} {}\n",
                snap.overflow_count
            ));
        }
    }
    // Outer HTTP RPC ingress metrics covering pre-handler admission, auth, and response construction (F03).
    {
        let ingress = HTTP_RPC_INGRESS_METRICS
            .series
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        out.push_str(
            "# HELP cognia_http_rpc_ingress_duration_seconds End-to-end HTTP RPC duration from ingress before auth/admission through response construction.\n",
        );
        out.push_str("# TYPE cognia_http_rpc_ingress_duration_seconds histogram\n");
        for ((plane, status), snap) in &ingress {
            let labels = format!("plane=\"{plane}\",status_class=\"{status}\"");
            snap.render("cognia_http_rpc_ingress_duration_seconds", &labels, &mut out);
        }
        out.push_str(
            "# HELP cognia_http_rpc_ingress_duration_overflow_total HTTP RPC ingress observations exceeding the highest finite duration bucket (120s).\n",
        );
        out.push_str("# TYPE cognia_http_rpc_ingress_duration_overflow_total counter\n");
        for ((plane, status), snap) in &ingress {
            out.push_str(&format!(
                "cognia_http_rpc_ingress_duration_overflow_total{{plane=\"{plane}\",status_class=\"{status}\"}} {}\n",
                snap.overflow_count
            ));
        }
    }
    out.push_str("# HELP cognia_rpc_operations_total Durable operation lifecycle outcomes.\n");
    out.push_str("# TYPE cognia_rpc_operations_total counter\n");
    for (outcome, count) in super::operations::operation_counts() {
        out.push_str(&format!(
            "cognia_rpc_operations_total{{outcome=\"{outcome}\"}} {count}\n"
        ));
    }
    out.push_str(
        "# HELP cognia_headless_contract_violations_total Rejected values by contract direction.\n",
    );
    out.push_str("# TYPE cognia_headless_contract_violations_total counter\n");
    for (direction, counter) in [
        ("input", &CONTRACT_INPUT_VIOLATIONS_TOTAL),
        ("output", &CONTRACT_OUTPUT_VIOLATIONS_TOTAL),
    ] {
        out.push_str(&format!(
            "cognia_headless_contract_violations_total{{direction=\"{direction}\"}} {}\n",
            counter.load(Ordering::Relaxed)
        ));
    }
    push_metric(
        &mut out,
        "cognia_headless_contract_mismatches_total",
        "counter",
        "Brain bridge handshakes rejected for a catalog or contract-version mismatch.",
        CONTRACT_MISMATCHES_TOTAL.load(Ordering::Relaxed),
    );

    // Lark dual-entry counters (plan 2026-07-24 P6.2).
    let lark_series: &[(&str, &AtomicU64, &str)] = &[
        (
            "cognia_lark_sso_logins_total",
            &LARK_SSO_LOGINS_TOTAL,
            "Successful Lark web SSO callbacks (session issued).",
        ),
        (
            "cognia_lark_sso_failures_total",
            &LARK_SSO_FAILURES_TOTAL,
            "Lark web SSO failures (invalid state, exchange errors).",
        ),
        (
            "cognia_lark_entry_resolve_ok_total",
            &LARK_ENTRY_RESOLVE_OK_TOTAL,
            "Entry-context tokens resolved successfully.",
        ),
        (
            "cognia_lark_entry_resolve_denied_total",
            &LARK_ENTRY_RESOLVE_DENIED_TOTAL,
            "Entry-context resolutions denied (expired/replayed/forbidden).",
        ),
        (
            "cognia_lark_principal_unbound_total",
            &LARK_PRINCIPAL_UNBOUND_TOTAL,
            "Inbound Lark events rejected because the sender is unbound.",
        ),
        (
            "cognia_lark_callback_auth_denied_total",
            &LARK_CALLBACK_AUTH_DENIED_TOTAL,
            "Connector callbacks denied by the authorization guard.",
        ),
        (
            "cognia_lark_chat_tab_sync_failures_total",
            &LARK_CHAT_TAB_SYNC_FAILURES_TOTAL,
            "Chat Tab reconcile attempts that ended in error.",
        ),
        (
            "cognia_lark_native_slash_total",
            &LARK_NATIVE_SLASH_TOTAL,
            "Native Lark slash-command events dispatched.",
        ),
        (
            "cognia_lark_message_imports_total",
            &LARK_MESSAGE_IMPORTS_TOTAL,
            "Message-shortcut imports completed.",
        ),
        (
            "cognia_lark_message_import_denied_total",
            &LARK_MESSAGE_IMPORT_DENIED_TOTAL,
            "Message-shortcut imports denied (permission/limit).",
        ),
        (
            "cognia_lark_group_menu_sync_failures_total",
            &LARK_GROUP_MENU_SYNC_FAILURES_TOTAL,
            "Group-menu reconcile attempts that ended in error.",
        ),
        (
            "cognia_lark_plus_create_total",
            &LARK_PLUS_CREATE_TOTAL,
            "Sessions created from the chat input-box `+` menu.",
        ),
        (
            "cognia_lark_plus_create_denied_total",
            &LARK_PLUS_CREATE_DENIED_TOTAL,
            "`+`-menu create intents denied (flag/principal/membership).",
        ),
        (
            "cognia_lark_callback_auth_would_deny_total",
            &LARK_CALLBACK_AUTH_WOULD_DENY_TOTAL,
            "Callbacks the guard WOULD deny in audit mode (gray-release signal).",
        ),
        (
            "cognia_lark_inbound_rate_limited_total",
            &LARK_INBOUND_RATE_LIMITED_TOTAL,
            "Inbound events dropped by a user/channel/tenant rate-limit bucket.",
        ),
    ];
    for (name, counter, help) in lark_series {
        push_metric(
            &mut out,
            name,
            "counter",
            help,
            counter.load(Ordering::Relaxed),
        );
    }

    // Supervision blocks (headless installs only; 0/absent on desktop).
    if let Some(status) = super::runtime::brain_status() {
        push_metric(
            &mut out,
            "cognia_brain_ready",
            "gauge",
            "1 when the brain completed the bridge hello.",
            u8::from(status.ready),
        );
        push_metric(
            &mut out,
            "cognia_brain_restarts_total",
            "counter",
            "Brain child spawns since boot.",
            status.restart_count,
        );
        push_metric(
            &mut out,
            "cognia_brain_rss_bytes",
            "gauge",
            "Brain RSS from its bridge pong frames (0 = unknown).",
            status.rss_bytes,
        );
        push_runtime_metrics(&mut out, &super::ws_bridge::brain_runtime_health());
        push_metric(
            &mut out,
            "cognia_brain_parked",
            "gauge",
            "1 when the supervisor stopped respawning the brain (refused, or unhealthy in safe boot too).",
            u8::from(status.parked),
        );
        if let Some(decision) = &status.startup {
            push_safe_boot_metric(&mut out, decision);
        }
    }
    if let Some(services) = super::runtime::headless() {
        push_metric(
            &mut out,
            "cognia_sidecar_restarts_total",
            "counter",
            "Sidecar spawns since boot.",
            services.sidecar_restart_count(),
        );
    }
    if let Some(fleet) = super::person_partition::fleet() {
        let statuses = fleet.statuses();
        out.push_str(&format!(
            "cognia_person_brains_running {}\n",
            statuses.iter().filter(|person| person.running).count()
        ));
        for person in statuses {
            out.push_str(&format!(
                "cognia_person_brain_running{{account=\"{}\"}} {}\n",
                person.account_id,
                u8::from(person.running)
            ));
            out.push_str(&format!(
                "cognia_person_brain_ready{{account=\"{}\"}} {}\n",
                person.account_id,
                u8::from(person.ready)
            ));
            out.push_str(&format!(
                "cognia_person_brain_in_flight{{account=\"{}\"}} {}\n",
                person.account_id, person.in_flight
            ));
            out.push_str(&format!(
                "cognia_person_brain_rss_bytes{{account=\"{}\"}} {}\n",
                person.account_id, person.rss_bytes
            ));
        }
    }
    turns::render(&mut out);
    cognia_gateway::metrics::render_prometheus(&mut out);
    push_sandbox_metrics(&mut out);
    out
}

/// `GET /metrics` — Prometheus text format v0.0.4.
pub async fn metrics_handler() -> Response {
    (
        [(
            axum::http::header::CONTENT_TYPE,
            "text/plain; version=0.0.4",
        )],
        render_prometheus(),
    )
        .into_response()
}

/// `cognia_host_safe_boot{mode,reason_class}`: 1 while the operator brain's
/// start holds plugins or interrupted work (ADR-0260 §6). Both labels come from
/// closed sets, so the series count stays fixed.
fn push_safe_boot_metric(
    out: &mut String,
    decision: &cognia_observability::startup_policy::StartupDecision,
) {
    let class = decision.reason_class();
    let held = class != cognia_observability::startup_policy::HoldReasonClass::None;
    out.push_str(
        "# HELP cognia_host_safe_boot 1 while this start holds plugins or interrupted work; labels name the mode and why.\n",
    );
    out.push_str("# TYPE cognia_host_safe_boot gauge\n");
    out.push_str(&format!(
        "cognia_host_safe_boot{{mode=\"{}\",reason_class=\"{}\"}} {}\n",
        decision.mode.as_str(),
        class.as_str(),
        u8::from(held)
    ));
}

fn push_runtime_metrics(out: &mut String, health: &super::ws_bridge::BrainRuntimeHealth) {
    for (name, help, value) in [
        ("cognia_brain_failed_runtimes", "Headless runtimes the brain reported failed to start.", health.failed.len()),
        ("cognia_brain_failed_required_runtimes", "Required runtimes the brain reported failed to start.", health.failed_required.len()),
        ("cognia_brain_restarting_required_runtimes", "Required runtimes restarting now.", health.restarting_required.len()),
        ("cognia_brain_required_runtimes_ready", "1 when bootstrap completed and required runtimes are running; legacy brains retain readiness.", usize::from(health.required_ready())),
    ] { push_metric(out, name, "gauge", help, value); }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_safe_boot_gauge_names_the_mode_and_why_with_closed_labels() {
        use cognia_observability::startup_policy::{
            LaunchOverrides, PolicyActor, SafeBootReason, StartupPolicy,
        };
        let mut policy = StartupPolicy::default();
        let mut out = String::new();
        push_safe_boot_metric(&mut out, &policy.decision("b", &LaunchOverrides::default()));
        assert!(out.contains("cognia_host_safe_boot{mode=\"normal\",reason_class=\"none\"} 0\n"));

        policy.enter_safe_boot(&PolicyActor::automatic(1), SafeBootReason::RestartBudget);
        let mut out = String::new();
        push_safe_boot_metric(&mut out, &policy.decision("b", &LaunchOverrides::default()));
        assert!(out.contains("# TYPE cognia_host_safe_boot gauge\n"));
        assert!(out.contains(
            "cognia_host_safe_boot{mode=\"safe\",reason_class=\"restartBudget\"} 1\n"
        ));
    }

    #[test]
    fn runtime_metrics_distinguish_required_failures_and_restarts() {
        let health = crate::ws_bridge::BrainRuntimeHealth {
            bootstrapped: Some(true),
            failed: vec!["scheduler".into(), "backup-scheduler".into()],
            failed_required: vec!["scheduler".into()],
            restarting_required: vec!["desktop-sync-source".into()],
        };
        let mut out = String::new();
        push_runtime_metrics(&mut out, &health);
        for expected in [
            "cognia_brain_failed_runtimes 2",
            "cognia_brain_failed_required_runtimes 1",
            "cognia_brain_restarting_required_runtimes 1",
            "cognia_brain_required_runtimes_ready 0",
        ] {
            assert!(out.contains(expected), "{out}");
        }
        let mut recovered = String::new();
        push_runtime_metrics(&mut recovered, &Default::default());
        assert!(recovered.contains("cognia_brain_required_runtimes_ready 1"));
    }

    #[test]
    fn exposition_carries_the_core_series_and_reacts_to_counters() {
        init();
        let before = render_prometheus();
        assert!(before.contains("cognia_uptime_seconds"));
        // The legacy dispatch counters are gone (audit A16): the canonical
        // series below count every request once, by how it ended.
        assert!(!before.contains("cognia_rpc_calls_total"));
        assert!(!before.contains("cognia_rpc_errors_total"));
        assert!(!before.contains("cognia_rpc_saturated_total"));
        assert!(before.contains("# TYPE cognia_rpc_rejections_total counter"));
        assert!(before.contains("cognia_auth_failures_total"));
        assert!(before.contains("cognia_dpop_replays_total"));
        assert!(before.contains("cognia_dpop_cache_full_total"));
        assert!(before.contains("cognia_dpop_device_quota_total"));
        assert!(before.contains("cognia_dpop_rejections_total"));
        assert!(before.contains("cognia_ws_clients_active"));
        assert!(before.contains("cognia_workflow_app_requests_total"));
        assert!(before.contains("cognia_workflow_app_quota_rejections_total"));
        assert!(before.contains("cognia_workflow_app_sse_active"));
        assert!(before.contains("cognia_workflow_app_challenges_issued_total"));
        assert!(before.contains("cognia_workflow_app_challenges_solved_total"));

        record_auth_failure();
        record_dpop_replay();
        record_dpop_cache_full();
        record_dpop_device_quota();
        record_dpop_rejection();
        ws_client_connected();
        let after = render_prometheus();

        let value = |text: &str, name: &str| -> u64 {
            text.lines()
                .find(|l| l.starts_with(name) && !l.starts_with('#'))
                .and_then(|l| l.split_whitespace().nth(1))
                .and_then(|v| v.parse().ok())
                .unwrap_or(0)
        };
        assert!(value(&after, "cognia_auth_failures_total") >= 1);
        assert!(value(&after, "cognia_dpop_replays_total") >= 1);
        assert!(value(&after, "cognia_dpop_cache_full_total") >= 1);
        assert!(value(&after, "cognia_dpop_device_quota_total") >= 1);
        assert!(value(&after, "cognia_dpop_rejections_total") >= 1);
        ws_client_disconnected();
    }

    #[test]
    fn sandbox_metrics_use_closed_label_sets() {
        assert!(record_preview_event("created_paired"));
        assert!(!record_preview_event("made_up"));
        assert!(record_snapshot_operation("fork", false));
        assert!(!record_snapshot_operation("explode", true));
        let rendered = render_prometheus();
        let value = |series: &str| {
            rendered
                .lines()
                .find_map(|line| line.strip_prefix(series))
                .and_then(|rest| rest.trim().parse::<u64>().ok())
                .unwrap_or(0)
        };
        assert!(value("cognia_sandbox_preview_events_total{event=\"created_paired\"}") >= 1);
        assert!(
            value("cognia_sandbox_snapshot_operations_total{operation=\"fork\",outcome=\"error\"}")
                >= 1
        );
        assert!(!rendered.contains("made_up"));
        assert!(!rendered.contains("explode"));
    }

    #[test]
    fn workflow_app_metrics_track_quota_rejections_and_live_sse_streams() {
        let before = render_prometheus();
        record_workflow_app_request(false, true);
        let guard = WorkflowAppSseGuard::connect();
        let active = render_prometheus();
        assert!(active.contains("cognia_workflow_app_sse_active 1"));
        assert_ne!(before, active);
        drop(guard);
        let after = render_prometheus();
        assert!(after.contains("cognia_workflow_app_sse_active 0"));
    }

    #[test]
    fn rpc_observations_publish_bounded_plane_outcome_and_latency_metrics() {
        let before = render_prometheus();
        RpcObservation::start(RpcPlane::Internal).finish(RpcOutcome::Completed);
        RpcObservation::start(RpcPlane::Public).finish(RpcOutcome::Error {
            rejection: Some(RpcRejection::Capacity),
        });
        let after = render_prometheus();

        assert!(
            after.contains("cognia_rpc_requests_total{plane=\"internal\",outcome=\"completed\"}")
        );
        assert!(after.contains("cognia_rpc_requests_total{plane=\"public\",outcome=\"error\"}"));
        assert!(after.contains("cognia_rpc_rejections_total{plane=\"public\",reason=\"capacity\"}"));
        assert!(after.contains(
            "cognia_rpc_duration_seconds_bucket{plane=\"internal\",outcome=\"completed\",le=\"+Inf\"}"
        ));
        assert!(after.contains("cognia_rpc_in_flight{plane=\"internal\"} 0"));
        assert!(!after.contains("command="));
        assert_ne!(before, after);
    }

    #[test]
    fn only_a_full_brain_bridge_counts_as_capacity() {
        use axum::http::StatusCode;
        assert_eq!(
            RpcRejection::classify(
                StatusCode::SERVICE_UNAVAILABLE,
                "brain bridge overloaded: in-flight request limit reached"
            ),
            Some(RpcRejection::Capacity)
        );
        for detail in [
            "the security database could not complete the request",
            "the Headless contract catalog is unavailable",
            "brain bridge disconnected",
        ] {
            assert_eq!(
                RpcRejection::classify(StatusCode::SERVICE_UNAVAILABLE, detail),
                Some(RpcRejection::Unavailable),
                "{detail}"
            );
        }
        assert_eq!(
            RpcRejection::classify(StatusCode::TOO_MANY_REQUESTS, "retry_after_seconds=3"),
            Some(RpcRejection::RateLimited)
        );
        assert_eq!(
            RpcRejection::classify(StatusCode::INTERNAL_SERVER_ERROR, "boom"),
            None
        );
    }

    /// A 202 and a fast refusal used to share the completed requests'
    /// histogram, so the more requests failed fast the better the p95 looked
    /// (audit A10). Each outcome now keeps its own distribution.
    #[test]
    fn each_outcome_keeps_its_own_latency_and_dependency_outages_are_not_saturation() {
        use std::time::Duration;
        let metrics = RpcPlaneMetrics::default();
        metrics.record(RpcOutcome::Completed, Duration::from_secs(2));
        metrics.record(RpcOutcome::Accepted, Duration::from_millis(1));
        metrics.record(
            RpcOutcome::Error {
                rejection: Some(RpcRejection::Unavailable),
            },
            Duration::from_millis(1),
        );
        metrics.record(
            RpcOutcome::Error { rejection: None },
            Duration::from_millis(1),
        );
        let mut out = String::new();
        metrics.render("public", &mut out);
        for expected in [
            "cognia_rpc_requests_total{plane=\"public\",outcome=\"completed\"} 1",
            "cognia_rpc_requests_total{plane=\"public\",outcome=\"accepted\"} 1",
            "cognia_rpc_requests_total{plane=\"public\",outcome=\"error\"} 2",
            "cognia_rpc_rejections_total{plane=\"public\",reason=\"capacity\"} 0",
            "cognia_rpc_rejections_total{plane=\"public\",reason=\"rate_limited\"} 0",
            "cognia_rpc_rejections_total{plane=\"public\",reason=\"unavailable\"} 1",
            "cognia_rpc_duration_seconds_bucket{plane=\"public\",outcome=\"completed\",le=\"1\"} 0",
            "cognia_rpc_duration_seconds_bucket{plane=\"public\",outcome=\"completed\",le=\"2.5\"} 1",
            "cognia_rpc_duration_seconds_bucket{plane=\"public\",outcome=\"accepted\",le=\"0.01\"} 1",
            "cognia_rpc_duration_seconds_count{plane=\"public\",outcome=\"completed\"} 1",
            "cognia_rpc_duration_seconds_count{plane=\"public\",outcome=\"error\"} 2",
        ] {
            assert!(out.lines().any(|line| line == expected), "{expected}\n{out}");
        }
    }

    #[test]
    fn durable_operation_metrics_distinguish_accept_complete_and_replay() {
        let before = render_prometheus();
        record_operation(OperationOutcome::Accepted);
        record_operation(OperationOutcome::Completed);
        record_operation(OperationOutcome::Replayed);
        let after = render_prometheus();

        for outcome in ["accepted", "completed", "replayed", "interrupted"] {
            assert!(after.contains(&format!(
                "cognia_rpc_operations_total{{outcome=\"{outcome}\"}}"
            )));
        }
        assert_ne!(before, after);
    }

    #[test]
    fn headless_contract_metrics_use_bounded_labels() {
        record_contract_violation(cognia_headless_contract::ContractDirection::Input);
        record_contract_violation(cognia_headless_contract::ContractDirection::Output);
        record_contract_mismatch();
        let text = render_prometheus();
        assert!(text.contains("cognia_headless_contract_violations_total{direction=\"input\"}"));
        assert!(text.contains("cognia_headless_contract_violations_total{direction=\"output\"}"));
        assert!(text.contains("cognia_headless_contract_mismatches_total"));
        assert!(!text.contains("command=\""));
    }

    #[test]
    fn lark_counters_are_allowlisted_and_exposed() {
        // Unknown names are rejected — the brain cannot mint new series.
        assert!(!record_lark_counter("lark_made_up_total"));
        assert!(!record_lark_counter("rpc_calls_total"));

        assert!(record_lark_counter("lark_sso_logins_total"));
        assert!(record_lark_counter("lark_entry_resolve_denied_total"));
        let text = render_prometheus();
        for name in [
            "cognia_lark_sso_logins_total",
            "cognia_lark_sso_failures_total",
            "cognia_lark_entry_resolve_ok_total",
            "cognia_lark_entry_resolve_denied_total",
            "cognia_lark_principal_unbound_total",
            "cognia_lark_callback_auth_denied_total",
            "cognia_lark_chat_tab_sync_failures_total",
            "cognia_lark_native_slash_total",
            "cognia_lark_message_imports_total",
            "cognia_lark_message_import_denied_total",
        ] {
            assert!(text.contains(name), "missing series {name}");
        }
    }

    #[test]
    fn f20_quota_exceeded_429_is_distinct_from_rate_limited() {
        use axum::http::StatusCode;
        assert_eq!(
            RpcRejection::classify_problem(
                StatusCode::TOO_MANY_REQUESTS,
                Some("browser_session_quota_exceeded"),
                "workspace browser session limit reached"
            ),
            Some(RpcRejection::QuotaExceeded)
        );
        assert_eq!(
            RpcRejection::classify_problem(
                StatusCode::TOO_MANY_REQUESTS,
                Some("rate_limited"),
                "retry_after_seconds=2"
            ),
            Some(RpcRejection::RateLimited)
        );
    }

    #[test]
    fn f16_rpc_histogram_preserves_slow_tail_and_snapshot_consistency() {
        use std::sync::Arc;
        use std::time::Duration;

        let hist = Arc::new(LatencyHistogram::default());
        hist.record(Duration::from_secs(20));
        hist.record(Duration::from_secs(60));
        hist.record(Duration::from_secs(180));
        let snap = hist.snapshot();
        // 20s falls in <=30s, 60s falls in <=60s, 180s overflows 120s.
        let idx_10 = RPC_DURATION_BUCKETS_SECONDS
            .iter()
            .position(|b| *b == 10.0)
            .unwrap();
        let idx_30 = RPC_DURATION_BUCKETS_SECONDS
            .iter()
            .position(|b| *b == 30.0)
            .unwrap();
        let idx_60 = RPC_DURATION_BUCKETS_SECONDS
            .iter()
            .position(|b| *b == 60.0)
            .unwrap();
        assert_eq!(snap.buckets[idx_10], 0);
        assert_eq!(snap.buckets[idx_30], 1);
        assert_eq!(snap.buckets[idx_60], 2);
        assert_eq!(snap.buckets[RPC_DURATION_BUCKETS_SECONDS.len()], 3);
        assert_eq!(snap.count, 3);
        assert_eq!(snap.overflow_count, 1);

        // Concurrent recording and snapshotting must never tear bucket monotonicity or +Inf == count.
        let writer_hist = Arc::clone(&hist);
        let writer = std::thread::spawn(move || {
            for i in 0..500u64 {
                writer_hist.record(Duration::from_millis((i % 200) * 100));
            }
        });
        for _ in 0..200 {
            let s = hist.snapshot();
            for pair in s.buckets.windows(2) {
                assert!(pair[0] <= pair[1], "non-monotonic buckets: {:?}", s.buckets);
            }
            assert_eq!(s.buckets[RPC_DURATION_BUCKETS_SECONDS.len()], s.count);
        }
        writer.join().unwrap();
    }

    #[test]
    fn f03_and_f07_and_f19_method_ingress_webrtc_and_failed_operation_metrics() {
        use axum::http::StatusCode;
        use std::time::Duration;

        record_rpc_method_execution("host_state_submit", "webrtc", "completed", Duration::from_millis(45));
        record_rpc_method_execution("unlisted_custom_cmd", "http", "error", Duration::from_millis(12));
        record_rpc_method_execution("host_turn_observe", "internal", "completed", Duration::from_millis(5));
        record_http_rpc_ingress(RpcPlane::Public, StatusCode::UNAUTHORIZED, Duration::from_millis(3));
        RpcObservation::start(RpcPlane::WebRtc).finish(RpcOutcome::Completed);
        record_operation(OperationOutcome::Failed);

        let text = render_prometheus();
        assert!(text.contains("cognia_rpc_method_duration_seconds_count{rpc_method=\"host_state_submit\",transport=\"webrtc\",outcome=\"completed\"}"));
        assert!(text.contains("cognia_rpc_method_duration_seconds_count{rpc_method=\"_OTHER\",transport=\"http\",outcome=\"error\"}"));
        assert!(!text.contains("rpc_method=\"host_turn_observe\""));
        assert!(text.contains("cognia_http_rpc_ingress_duration_seconds_count{plane=\"public\",status_class=\"401\"}"));
        assert!(text.contains("cognia_rpc_requests_total{plane=\"webrtc\",outcome=\"completed\"}"));
        assert!(text.contains("cognia_rpc_operations_total{outcome=\"failed\"}"));
        assert!(text.contains("cognia_rpc_method_duration_overflow_total{rpc_method=\"host_state_submit\",transport=\"webrtc\",outcome=\"completed\"}"));
        assert!(text.contains("cognia_http_rpc_ingress_duration_overflow_total{plane=\"public\",status_class=\"401\"}"));
        assert!(text.contains("quota_exceeded"));
    }

    #[test]
    fn prometheus_exposition_groups_each_metric_family_contiguously_and_separates_replayed_errors() {
        let metrics = RpcPlaneMetrics::default();
        metrics.record(RpcOutcome::ReplayedError, Duration::from_millis(4));
        let mut plane_text = String::new();
        metrics.render("public", &mut plane_text);
        assert!(plane_text.contains("cognia_rpc_requests_total{plane=\"public\",outcome=\"replayed_error\"} 1"));
        assert!(plane_text.contains("cognia_rpc_requests_total{plane=\"public\",outcome=\"error\"} 0"));
        for reason in RPC_REJECTION_LABELS {
            assert!(
                plane_text.contains(&format!(
                    "cognia_rpc_rejections_total{{plane=\"public\",reason=\"{reason}\"}} 0"
                )),
                "replayed_error must not bump rejections: {plane_text}"
            );
        }

        // Verify Prometheus 0.0.4: once a metric family ends, it must never be re-entered later.
        let full = render_prometheus();
        let mut seen_families = std::collections::HashSet::new();
        let mut active_family: Option<String> = None;
        for line in full.lines() {
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let raw_name = line.split(['{', ' ']).next().unwrap_or("");
            let family = raw_name
                .strip_suffix("_bucket")
                .or_else(|| raw_name.strip_suffix("_sum"))
                .or_else(|| raw_name.strip_suffix("_count"))
                .unwrap_or(raw_name)
                .to_string();
            if active_family.as_deref() != Some(family.as_str()) {
                assert!(
                    seen_families.insert(family.clone()),
                    "metric family `{family}` was interleaved/re-entered in Prometheus exposition"
                );
                active_family = Some(family);
            }
        }
    }
}
