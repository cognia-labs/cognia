//! Account-scoped Langfuse v4 trace destination.
//!
//! This is intentionally narrower than the generic telemetry proxy: callers
//! cannot supply an endpoint, headers, credentials, or an arbitrary JSON body
//! to the ingest command. The host resolves the current account, loads its
//! write-only credential record, validates `AgentTraceBatchV1`, and always
//! targets Langfuse's v4 OTLP traces path.

use std::collections::{HashMap, HashSet, VecDeque};
use std::net::{IpAddr, SocketAddr};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use cognia_companion_security::host_identity;
use cognia_companion_security::security_store::LOCAL_NAMESPACE_UNBOUND;

const SECRET_NAMESPACE: &str = "langfuse-tracing-v1";
const MAX_BATCH_SPANS: usize = 128;
const MAX_BATCH_BYTES: usize = 512 * 1024;
const MAX_PREVIEW_BYTES: usize = 4096;
const MAX_SPANS_PER_MINUTE: usize = 1_000;
const MAX_DEDUPE_KEYS: usize = 50_000;
const MAX_TRACKED_ACCOUNTS: usize = 1_024;
const ACCOUNT_STATE_TTL: Duration = Duration::from_secs(60 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
/// Cap on 2xx response bodies read for HTML / `partialSuccess` inspection.
const MAX_RESPONSE_BODY_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredLangfuseCredentials {
    enabled: bool,
    base_url: String,
    public_key: String,
    secret_key: String,
    environment: String,
    capture_model_content: bool,
    capture_tool_content: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LangfuseCredentialsStatus {
    pub configured: bool,
    pub enabled: bool,
    pub base_url: Option<String>,
    pub public_key: Option<String>,
    pub environment: Option<String>,
    pub capture_model_content: bool,
    pub capture_tool_content: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LangfuseConnectionStatus {
    pub connected: bool,
    pub status: u16,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTraceBatchV1 {
    pub schema_version: u8,
    pub spans: Vec<AgentTraceSpanV1>,
    /// The destination the renderer collected this batch for. The Host reads
    /// its credentials when the batch ARRIVES, so without this a batch queued
    /// under one Langfuse project reached whichever project was configured by
    /// the time it was sent (audit A03). Optional so an older paired client
    /// that predates the field still delivers to the current destination.
    #[serde(default)]
    pub destination: Option<AgentTraceBatchDestination>,
    /// Optional caller timeout budget in milliseconds (clamped to [`REQUEST_TIMEOUT`]).
    /// Bounds the Host's request and retry loop so a timed-out renderer call does
    /// not keep retrying past its budget (audit A03).
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTraceBatchDestination {
    pub base_url: String,
    pub public_key: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTraceSpanV1 {
    pub id: String,
    pub project_id: Option<String>,
    pub trace_id: String,
    pub span_id: String,
    pub parent_span_id: Option<String>,
    pub start_time: f64,
    pub end_time: Option<f64>,
    pub duration_ms: Option<f64>,
    pub operation_name: String,
    pub provider_name: String,
    pub request_model: Option<String>,
    pub response_model: Option<String>,
    pub tool_name: Option<String>,
    pub usage: Option<AgentTraceUsageV1>,
    pub cost_usd_estimate: Option<f64>,
    pub finish_reasons: Option<Vec<String>>,
    pub error_type: Option<String>,
    pub status: Option<String>,
    pub run_id: Option<String>,
    pub turn_id: Option<String>,
    pub attempt_id: Option<String>,
    pub session_id: String,
    pub surface: String,
    pub input_preview: Option<String>,
    pub output_preview: Option<String>,
    /// Allow-listed, content-free span events (routing decisions, turn phases,
    /// permission waits — audit F07). Every non-allow-listed event or attribute
    /// is dropped on the Host before serialization.
    #[serde(default)]
    pub events: Option<Vec<AgentTraceSpanEventV1>>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTraceSpanEventV1 {
    pub name: String,
    pub at: f64,
    #[serde(default)]
    pub attributes: Option<HashMap<String, Value>>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTraceUsageV1 {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_creation_tokens: u64,
    pub cache_read_tokens: u64,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LangfuseTraceIngestResult {
    pub accepted_spans: usize,
    pub duplicate_spans: usize,
    pub status: u16,
}

/// Span keys Langfuse has confirmed (`keys`, bounded by `order`) and keys a
/// request is still delivering (`in_flight`). The two are kept apart because a
/// reservation is not a delivery: answering a concurrent duplicate "already
/// accepted" while the first request could still fail told the renderer to
/// drop spans that never arrived (audit A06).
struct DedupeState {
    order: VecDeque<String>,
    keys: HashSet<String>,
    in_flight: HashSet<String>,
    last_seen: Instant,
}

impl Default for DedupeState {
    fn default() -> Self {
        Self {
            order: VecDeque::new(),
            keys: HashSet::new(),
            in_flight: HashSet::new(),
            last_seen: Instant::now(),
        }
    }
}

/// What reserving a batch's spans found.
enum Reservation {
    /// `unique` spans to deliver (their keys now in flight), `duplicates`
    /// already confirmed by Langfuse.
    Ready {
        unique: Vec<AgentTraceSpanV1>,
        reserved: Vec<String>,
        duplicates: usize,
    },
    /// Another request is delivering at least one of these spans; nothing was
    /// reserved. The caller answers with a retryable status so the batch comes
    /// back once that request has confirmed or released them.
    Busy,
}

/// Status answered for a batch collected for a destination that is no longer
/// the configured one. Not retryable: the renderer drops it.
pub const STALE_DESTINATION_STATUS: u16 = 409;
/// Status answered while another request is delivering the same spans.
/// Retryable in OTLP terms.
pub const SPANS_IN_FLIGHT_STATUS: u16 = 503;
/// Status answered when the upstream Langfuse URL answered 2xx with an HTML
/// page instead of an OTLP acknowledgement. Non-retryable (audit A06).
pub const INVALID_UPSTREAM_RESPONSE_STATUS: u16 = 422;

struct RateWindow {
    started_at: Instant,
    spans: usize,
}

static DEDUPE: Lazy<Mutex<HashMap<String, DedupeState>>> = Lazy::new(|| Mutex::new(HashMap::new()));
static RATE_LIMITS: Lazy<Mutex<HashMap<String, RateWindow>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
/// Per-account credential-generation watch channels. Bumped on every
/// `credentials_set_for_account` / `credentials_clear_for_account` so any
/// in-flight `post_otlp` request or retry backoff for that account aborts
/// immediately on withdrawal, destination switch, or policy change (audit A03).
static ACCOUNT_CANCEL: Lazy<Mutex<HashMap<String, tokio::sync::watch::Sender<u64>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn subscribe_account_cancel(account: &str) -> tokio::sync::watch::Receiver<u64> {
    let mut map = ACCOUNT_CANCEL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if !map.contains_key(account) && map.len() >= MAX_TRACKED_ACCOUNTS {
        map.retain(|_, tx| tx.receiver_count() > 0);
    }
    map.entry(account.to_string())
        .or_insert_with(|| tokio::sync::watch::channel(0u64).0)
        .subscribe()
}

fn cancel_in_flight_for_account(account: &str) {
    let map = ACCOUNT_CANCEL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(tx) = map.get(account) {
        tx.send_modify(|generation| *generation = generation.wrapping_add(1));
    }
}

pub fn current_account() -> Result<String, String> {
    let context = host_identity::current().map_err(|error| error.to_string())?;
    if context.local_account_namespace == LOCAL_NAMESPACE_UNBOUND {
        return Err("Langfuse credentials require an unlocked Cognia account".to_string());
    }
    validate_account_key(&context.remote_tenant_id)?;
    Ok(context.remote_tenant_id)
}

fn validate_account_key(account: &str) -> Result<(), String> {
    if account.is_empty()
        || account.len() > 128
        || !account
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err("Langfuse account binding is invalid".to_string());
    }
    Ok(())
}

fn normalize_base_url(value: &str) -> Result<String, String> {
    let mut url = url::Url::parse(value.trim())
        .map_err(|error| format!("invalid Langfuse base URL: {error}"))?;
    #[cfg(any(test, feature = "test-support"))]
    let allow_insecure_test_loopback =
        url.scheme() == "http" && url.host_str() == Some("127.0.0.1");
    #[cfg(not(any(test, feature = "test-support")))]
    let allow_insecure_test_loopback = false;
    if url.scheme() != "https" && !allow_insecure_test_loopback {
        return Err("Langfuse base URL must use https".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() || url.host_str().is_none() {
        return Err("Langfuse base URL must not contain credentials".to_string());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("Langfuse base URL must not contain a query or fragment".to_string());
    }
    url.set_path("");
    Ok(url.to_string().trim_end_matches('/').to_string())
}

fn otlp_endpoint(base_url: &str) -> Result<url::Url, String> {
    let mut url = url::Url::parse(&normalize_base_url(base_url)?)
        .map_err(|error| format!("invalid Langfuse base URL: {error}"))?;
    url.set_path("/api/public/otel/v1/traces");
    Ok(url)
}

fn credential_key(account: &str) -> String {
    format!("account:{account}")
}

fn save_credentials_for_account(
    account: &str,
    credentials: &StoredLangfuseCredentials,
) -> Result<(), String> {
    validate_account_key(account)?;
    let encoded = serde_json::to_string(credentials)
        .map_err(|error| format!("Langfuse credentials serialization failed: {error}"))?;
    cognia_secrets::secret_store::set(SECRET_NAMESPACE, &credential_key(account), &encoded)
}

fn load_credentials_for_account(
    account: &str,
) -> Result<Option<StoredLangfuseCredentials>, String> {
    validate_account_key(account)?;
    let Some(encoded) =
        cognia_secrets::secret_store::get(SECRET_NAMESPACE, &credential_key(account))?
    else {
        return Ok(None);
    };
    serde_json::from_str(&encoded)
        .map(Some)
        .map_err(|_| "stored Langfuse credentials are invalid".to_string())
}

async fn run_secret_store<T, F>(operation: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|error| format!("Langfuse secret store task failed: {error}"))?
}

async fn load_credentials_for_account_async(
    account: &str,
) -> Result<Option<StoredLangfuseCredentials>, String> {
    let account = account.to_string();
    run_secret_store(move || load_credentials_for_account(&account)).await
}

// These fields mirror the persisted Langfuse credential record one-for-one.
#[allow(clippy::too_many_arguments)]
pub fn credentials_set_for_account(
    account: &str,
    enabled: bool,
    base_url: String,
    public_key: String,
    secret_key: Option<String>,
    environment: String,
    capture_model_content: bool,
    capture_tool_content: bool,
) -> Result<(), String> {
    let base_url = normalize_base_url(&base_url)?;
    let public_key = public_key.trim().to_string();
    let supplied_secret = secret_key
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let secret_key = match supplied_secret {
        Some(value) => value,
        None => match load_credentials_for_account(account)? {
            Some(stored) if stored.base_url == base_url && stored.public_key == public_key => {
                stored.secret_key
            }
            Some(_) => {
                return Err(
                    "A fresh Langfuse secret key is required when changing the destination"
                        .to_string(),
                )
            }
            None => return Err("Langfuse secret key is required".to_string()),
        },
    };
    if public_key.is_empty() || public_key.len() > 512 {
        return Err("Langfuse public key is invalid".to_string());
    }
    if secret_key.is_empty() || secret_key.len() > 512 {
        return Err("Langfuse secret key is invalid".to_string());
    }
    let environment = environment.trim().to_string();
    if environment.len() > 64
        || !environment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err("Langfuse environment is invalid".to_string());
    }
    save_credentials_for_account(
        account,
        &StoredLangfuseCredentials {
            enabled,
            base_url,
            public_key,
            secret_key,
            environment,
            capture_model_content,
            capture_tool_content,
        },
    )?;
    cancel_in_flight_for_account(account);
    // The new account-scoped record is durable before the legacy global key is
    // removed. Retrying this command is safe if deletion itself fails.
    cognia_secrets::telemetry::clear_legacy_langfuse_secret()
}

#[allow(clippy::too_many_arguments)]
pub async fn credentials_set_for_account_async(
    account: String,
    enabled: bool,
    base_url: String,
    public_key: String,
    secret_key: Option<String>,
    environment: String,
    capture_model_content: bool,
    capture_tool_content: bool,
) -> Result<(), String> {
    run_secret_store(move || {
        credentials_set_for_account(
            &account,
            enabled,
            base_url,
            public_key,
            secret_key,
            environment,
            capture_model_content,
            capture_tool_content,
        )
    })
    .await
}

pub fn credentials_status_for_account(account: &str) -> Result<LangfuseCredentialsStatus, String> {
    let credentials = load_credentials_for_account(account)?;
    Ok(match credentials {
        Some(value) => LangfuseCredentialsStatus {
            configured: true,
            enabled: value.enabled,
            base_url: Some(value.base_url),
            public_key: Some(value.public_key),
            environment: Some(value.environment),
            capture_model_content: value.capture_model_content,
            capture_tool_content: value.capture_tool_content,
        },
        None => LangfuseCredentialsStatus {
            configured: false,
            enabled: false,
            base_url: None,
            public_key: None,
            environment: None,
            capture_model_content: false,
            capture_tool_content: false,
        },
    })
}

pub async fn credentials_status_for_account_async(
    account: String,
) -> Result<LangfuseCredentialsStatus, String> {
    run_secret_store(move || credentials_status_for_account(&account)).await
}

pub fn credentials_clear_for_account(account: &str) -> Result<(), String> {
    validate_account_key(account)?;
    let result = cognia_secrets::secret_store::delete(SECRET_NAMESPACE, &credential_key(account));
    if result.is_ok() {
        cancel_in_flight_for_account(account);
    }
    result
}

pub async fn credentials_clear_for_account_async(account: String) -> Result<(), String> {
    run_secret_store(move || credentials_clear_for_account(&account)).await
}

/// The Langfuse destination for the sidecar's `telemetry` message
/// (`sidecar/src/platform/telemetry/config.ts`), or `None` when the current
/// account has none, it is disabled, or a kill switch is set. The secret
/// travels only in that stdin message, never in the child's environment.
pub fn sidecar_destination_for_current_account() -> Result<Option<serde_json::Value>, String> {
    let Ok(account) = current_account() else {
        return Ok(None);
    };
    let Some(credentials) = load_credentials_for_account(&account)? else {
        return Ok(None);
    };
    if !credentials.enabled
        || std::env::var("COGNIA_LANGFUSE_TRACING_DISABLED").as_deref() == Ok("1")
        || std::env::var("NEXT_PUBLIC_LANGFUSE_TRACING_DISABLED").as_deref() == Ok("1")
    {
        return Ok(None);
    }
    Ok(Some(sidecar_destination(credentials)))
}

pub async fn sidecar_destination_for_current_account_async(
) -> Result<Option<serde_json::Value>, String> {
    run_secret_store(sidecar_destination_for_current_account).await
}

fn sidecar_destination(credentials: StoredLangfuseCredentials) -> serde_json::Value {
    serde_json::json!({
        "publicKey": credentials.public_key,
        "secretKey": credentials.secret_key,
        "baseUrl": credentials.base_url,
        "environment": credentials.environment,
        "release": env!("CARGO_PKG_VERSION"),
        "captureModelContent": credentials.capture_model_content,
        "captureToolContent": credentials.capture_tool_content,
    })
}

fn is_forbidden_dest_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(value) => {
            let [first, second, third, _] = value.octets();
            value.is_private()
                || value.is_loopback()
                || value.is_link_local()
                || value.is_unspecified()
                || value.is_multicast()
                || value.is_broadcast()
                || value.is_documentation()
                || first == 0
                || (first == 100 && (64..=127).contains(&second))
                || (first == 192 && second == 0 && third == 0)
                || (first == 198 && matches!(second, 18 | 19))
                || first >= 240
        }
        IpAddr::V6(value) => {
            value
                .to_ipv4_mapped()
                .is_some_and(|mapped| is_forbidden_dest_ip(IpAddr::V4(mapped)))
                || value.is_loopback()
                || value.is_unspecified()
                || value.is_multicast()
                || value.is_unique_local()
                || value.is_unicast_link_local()
                || matches!(value.segments(), [0x2001, 0x0db8, ..])
                || matches!(value.segments(), [0x0064, 0xff9b, 0, 0, 0, 0, ..])
        }
    }
}

async fn enforce_ssrf_policy(endpoint: &url::Url) -> Result<Vec<SocketAddr>, String> {
    let host = endpoint
        .host_str()
        .ok_or_else(|| "Langfuse endpoint has no host".to_string())?;
    let port = endpoint
        .port_or_known_default()
        .ok_or_else(|| "Langfuse endpoint has no port".to_string())?;
    let addresses: Vec<_> = tokio::net::lookup_host((host, port))
        .await
        .map_err(|error| format!("Langfuse endpoint DNS lookup failed: {error}"))?
        .collect();
    #[cfg(any(test, feature = "test-support"))]
    if endpoint.host_str() == Some("127.0.0.1") {
        return Ok(addresses);
    }
    if addresses.is_empty()
        || addresses
            .iter()
            .any(|address| is_forbidden_dest_ip(address.ip()))
    {
        return Err(
            "Langfuse endpoint resolved to a private, loopback, or link-local address".into(),
        );
    }
    Ok(addresses)
}

fn client_for(endpoint: &url::Url, addresses: &[SocketAddr]) -> Result<reqwest::Client, String> {
    cognia_net::proxy_config::ensure_crypto_provider();
    let host = endpoint
        .host_str()
        .ok_or_else(|| "Langfuse endpoint has no host".to_string())?;
    let builder = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .resolve_to_addrs(host, addresses);
    let (builder, route) =
        cognia_net::proxy_config::apply_reqwest_policy(builder, endpoint.as_str())
            .map_err(|error| error.to_string())?;
    if matches!(
        route,
        cognia_net::proxy_config::ProxyRouteSummary::Proxy { .. }
    ) {
        return Err(
            "Credentialed Langfuse export requires direct DNS-pinned routing; proxy routing is not allowed"
                .to_string(),
        );
    }
    builder
        .build()
        .map_err(|error| format!("Langfuse client build failed: {error}"))
}

/// What Langfuse said about a delivered request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct OtlpDelivery {
    status: u16,
    /// `partialSuccess.rejectedSpans` from a 2xx body. A 2xx is not "every span
    /// accepted" when the receiver says otherwise (audit A06).
    rejected_spans: usize,
}

/// `ExportTraceServiceResponse.partialSuccess.rejectedSpans` in the proto3
/// JSON mapping (int64 as a string or a number, either field spelling).
fn rejected_spans_in(body: &str) -> usize {
    let Ok(parsed) = serde_json::from_str::<Value>(body) else {
        return 0;
    };
    let partial = parsed
        .get("partialSuccess")
        .or_else(|| parsed.get("partial_success"));
    let Some(partial) = partial else {
        return 0;
    };
    let raw = partial
        .get("rejectedSpans")
        .or_else(|| partial.get("rejected_spans"));
    match raw {
        Some(Value::Number(number)) => number.as_u64().unwrap_or(0) as usize,
        Some(Value::String(text)) => text.trim().parse::<u64>().unwrap_or(0) as usize,
        _ => 0,
    }
}

/// Typed upstream outcome so `trace_ingest_for_account` can map permanent
/// conditions (credential withdrawal -> 409, HTML 200 -> 422) into non-retryable
/// structured answers without Companion RPC turning them into HTTP 503 retries
/// (audits A03 & A06).
#[derive(Debug)]
enum PostOtlpError {
    Cancelled,
    HtmlResponse,
    TimedOut,
    Rejected(u16),
    Transport(String),
}

impl PostOtlpError {
    fn into_message(self) -> String {
        match self {
            Self::Cancelled => "Langfuse trace export cancelled: credentials changed".to_string(),
            Self::HtmlResponse => {
                "Langfuse endpoint answered with an HTML page, not an OTLP response; check the Langfuse base URL"
                    .to_string()
            }
            Self::TimedOut => "Langfuse trace export timed out".to_string(),
            Self::Rejected(status) => format!("Langfuse trace export rejected with {status}"),
            Self::Transport(message) => message,
        }
    }
}

fn is_markup_content_type(content_type: Option<&str>) -> bool {
    let Some(ct) = content_type else {
        return false;
    };
    let lower = ct.to_ascii_lowercase();
    lower.contains("text/html") || lower.contains("application/xhtml+xml")
}

/// Whether a 2xx answer is markup (reverse proxy, captive portal, SPA
/// fallback) rather than an OTLP response (audit A06). Strips UTF-8 BOM to
/// match ECMAScript `String.prototype.trimStart` in `otlp-export-core.ts`.
fn is_markup_answer(content_type: Option<&str>, body: &str) -> bool {
    is_markup_content_type(content_type)
        || body
            .trim_start_matches('\u{feff}')
            .trim_start()
            .starts_with('<')
}

async fn wait_cancelled(cancel_rx: &mut Option<tokio::sync::watch::Receiver<u64>>) {
    match cancel_rx {
        Some(rx) => {
            let _ = rx.changed().await;
        }
        None => std::future::pending::<()>().await,
    }
}

fn is_cancelled(cancel_rx: &Option<tokio::sync::watch::Receiver<u64>>) -> bool {
    cancel_rx
        .as_ref()
        .is_some_and(|rx| rx.has_changed().unwrap_or(true))
}

/// Read at most [`MAX_RESPONSE_BODY_BYTES`] of a 2xx response before `deadline`,
/// failing closed on cancellation, timeout, or transport error so an incomplete
/// HTML or `partialSuccess` body is never silently treated as `""` (audit A06).
async fn read_bounded_body(
    mut response: reqwest::Response,
    cancel_rx: &mut Option<tokio::sync::watch::Receiver<u64>>,
    deadline: tokio::time::Instant,
) -> Result<String, PostOtlpError> {
    let mut bytes = Vec::new();
    loop {
        if is_cancelled(cancel_rx) {
            return Err(PostOtlpError::Cancelled);
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(PostOtlpError::TimedOut);
        }
        let next = tokio::select! {
            biased;
            _ = wait_cancelled(cancel_rx) => return Err(PostOtlpError::Cancelled),
            _ = tokio::time::sleep_until(deadline) => return Err(PostOtlpError::TimedOut),
            chunk = response.chunk() => chunk,
        };
        match next {
            Ok(Some(chunk)) => {
                let remaining = MAX_RESPONSE_BODY_BYTES.saturating_sub(bytes.len());
                if remaining == 0 {
                    break;
                }
                let take = chunk.len().min(remaining);
                bytes.extend_from_slice(&chunk[..take]);
                if bytes.len() >= MAX_RESPONSE_BODY_BYTES {
                    break;
                }
            }
            Ok(None) => break,
            Err(error) => {
                return Err(if error.is_timeout() {
                    PostOtlpError::TimedOut
                } else {
                    PostOtlpError::Transport(format!("Langfuse response read failed: {error}"))
                });
            }
        }
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[cfg(test)]
async fn post_otlp(
    credentials: &StoredLangfuseCredentials,
    payload: &Value,
) -> Result<OtlpDelivery, String> {
    post_otlp_with_control(credentials, payload, None, REQUEST_TIMEOUT)
        .await
        .map_err(PostOtlpError::into_message)
}

async fn post_otlp_with_control(
    credentials: &StoredLangfuseCredentials,
    payload: &Value,
    mut cancel_rx: Option<tokio::sync::watch::Receiver<u64>>,
    timeout: Duration,
) -> Result<OtlpDelivery, PostOtlpError> {
    if is_cancelled(&cancel_rx) {
        return Err(PostOtlpError::Cancelled);
    }
    let deadline = tokio::time::Instant::now() + timeout;
    let endpoint = otlp_endpoint(&credentials.base_url).map_err(PostOtlpError::Transport)?;
    let addresses = tokio::select! {
        biased;
        _ = wait_cancelled(&mut cancel_rx) => return Err(PostOtlpError::Cancelled),
        _ = tokio::time::sleep_until(deadline) => return Err(PostOtlpError::TimedOut),
        result = enforce_ssrf_policy(&endpoint) => result.map_err(PostOtlpError::Transport)?,
    };
    let client = client_for(&endpoint, &addresses).map_err(PostOtlpError::Transport)?;
    let authorization = BASE64.encode(format!(
        "{}:{}",
        credentials.public_key, credentials.secret_key
    ));
    let mut last_status = 0;
    for attempt in 0..=3 {
        if is_cancelled(&cancel_rx) {
            return Err(PostOtlpError::Cancelled);
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Err(PostOtlpError::TimedOut);
        }
        let remaining = deadline.saturating_duration_since(now);
        let send_fut = client
            .post(endpoint.clone())
            .timeout(remaining)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header(
                reqwest::header::AUTHORIZATION,
                format!("Basic {authorization}"),
            )
            .header("x-langfuse-ingestion-version", "4")
            .json(payload)
            .send();
        let response = tokio::select! {
            biased;
            _ = wait_cancelled(&mut cancel_rx) => return Err(PostOtlpError::Cancelled),
            _ = tokio::time::sleep_until(deadline) => return Err(PostOtlpError::TimedOut),
            result = send_fut => match result {
                Ok(resp) => resp,
                Err(error) => {
                    return Err(if error.is_timeout() {
                        PostOtlpError::TimedOut
                    } else {
                        PostOtlpError::Transport(format!("Langfuse trace export failed: {error}"))
                    });
                }
            },
        };
        last_status = response.status().as_u16();
        if response.status().is_success() {
            if is_cancelled(&cancel_rx) {
                return Err(PostOtlpError::Cancelled);
            }
            let content_type = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned);
            if is_markup_content_type(content_type.as_deref()) {
                return Err(PostOtlpError::HtmlResponse);
            }
            let body = read_bounded_body(response, &mut cancel_rx, deadline).await?;
            if is_markup_answer(content_type.as_deref(), &body) {
                return Err(PostOtlpError::HtmlResponse);
            }
            return Ok(OtlpDelivery {
                status: last_status,
                rejected_spans: rejected_spans_in(&body),
            });
        }
        if !matches!(last_status, 429 | 502 | 503 | 504) || attempt == 3 {
            break;
        }
        let backoff = Duration::from_millis(250 * (1_u64 << attempt));
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if backoff >= remaining {
            return Err(PostOtlpError::TimedOut);
        }
        tokio::select! {
            biased;
            _ = wait_cancelled(&mut cancel_rx) => return Err(PostOtlpError::Cancelled),
            _ = tokio::time::sleep(backoff) => {}
        }
    }
    Err(PostOtlpError::Rejected(last_status))
}

pub async fn connection_test_for_account(
    account: &str,
) -> Result<LangfuseConnectionStatus, String> {
    let cancel_rx = subscribe_account_cancel(account);
    let credentials = load_credentials_for_account_async(account)
        .await?
        .ok_or_else(|| "Langfuse credentials are not configured".to_string())?;
    let delivery = post_otlp_with_control(
        &credentials,
        &json!({ "resourceSpans": [] }),
        Some(cancel_rx),
        REQUEST_TIMEOUT,
    )
    .await
    .map_err(PostOtlpError::into_message)?;
    Ok(LangfuseConnectionStatus {
        connected: true,
        status: delivery.status,
    })
}

fn validate_hex_id(value: &str, bytes: usize, label: &str) -> Result<(), String> {
    if value.len() != bytes * 2 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(format!("Langfuse trace {label} is invalid"));
    }
    Ok(())
}

fn validate_batch(batch: &AgentTraceBatchV1) -> Result<(), String> {
    if batch.schema_version != 1 {
        return Err("unsupported AgentTraceBatch schema version".to_string());
    }
    if batch.spans.is_empty() || batch.spans.len() > MAX_BATCH_SPANS {
        return Err(format!(
            "AgentTraceBatch must contain 1..={MAX_BATCH_SPANS} spans"
        ));
    }
    let bytes = serde_json::to_vec(batch)
        .map_err(|error| format!("AgentTraceBatch serialization failed: {error}"))?;
    if bytes.len() > MAX_BATCH_BYTES {
        return Err(format!("AgentTraceBatch exceeds {MAX_BATCH_BYTES} bytes"));
    }
    for span in &batch.spans {
        validate_hex_id(&span.trace_id, 16, "traceId")?;
        validate_hex_id(&span.span_id, 8, "spanId")?;
        if let Some(parent) = span.parent_span_id.as_deref() {
            validate_hex_id(parent, 8, "parentSpanId")?;
        }
        if !span.start_time.is_finite() || span.start_time < 0.0 {
            return Err("Langfuse trace startTime is invalid".to_string());
        }
        if span.session_id.is_empty()
            || span.session_id.len() > 128
            || !cognia_net::outbound_pii::has_no_leaking_pii(&span.session_id)
        {
            return Err("Langfuse trace sessionId is invalid".to_string());
        }
        if !matches!(
            span.operation_name.as_str(),
            "invoke_agent"
                | "execute_tool"
                | "chat"
                | "invoke_workflow"
                | "retrieval"
                | "embeddings"
        ) {
            return Err("Langfuse trace operationName is invalid".to_string());
        }
        if !matches!(
            span.surface.as_str(),
            "chat"
                | "agent-team"
                | "plugin-hook"
                | "connector"
                | "workflow"
                | "mcp"
                | "retrieval"
                | "embedding"
                | "plugin"
                | "agent-rpc"
        ) {
            return Err("Langfuse trace surface is invalid".to_string());
        }
    }
    Ok(())
}

fn bounded_safe(value: Option<&str>, max_bytes: usize) -> Option<String> {
    let value = value?.trim();
    if value.is_empty() || !cognia_net::outbound_pii::has_no_leaking_pii(value) {
        return None;
    }
    if value.len() <= max_bytes {
        return Some(value.to_string());
    }
    let mut boundary = max_bytes;
    while boundary > 0 && !value.is_char_boundary(boundary) {
        boundary -= 1;
    }
    Some(value[..boundary].to_string())
}

fn observation_name(span: &AgentTraceSpanV1) -> String {
    match span.operation_name.as_str() {
        "invoke_agent" if span.surface == "chat" => "chat.turn".to_string(),
        "invoke_agent" => "agent.run".to_string(),
        "invoke_workflow" => "workflow.run".to_string(),
        "chat" => "llm.generate".to_string(),
        "execute_tool" => format!(
            "tool.{}",
            stable_segment(
                &bounded_safe(span.tool_name.as_deref(), 128)
                    .unwrap_or_else(|| "unknown".to_string())
            )
        ),
        "retrieval" => "retrieval.query".to_string(),
        "embeddings" => "embedding.generate".to_string(),
        _ => "span".to_string(),
    }
}

fn trace_name(span: &AgentTraceSpanV1) -> &'static str {
    if span.surface == "workflow" || span.operation_name == "invoke_workflow" {
        "workflow.run"
    } else if span.surface == "chat" {
        "chat.turn"
    } else {
        "agent.run"
    }
}

fn observation_type(operation: &str) -> &'static str {
    match operation {
        "invoke_agent" => "agent",
        "invoke_workflow" => "chain",
        "chat" => "generation",
        "execute_tool" => "tool",
        "retrieval" => "retriever",
        "embeddings" => "embedding",
        _ => "span",
    }
}

fn stable_segment(value: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for character in value.trim().chars().flat_map(char::to_lowercase) {
        if character.is_ascii_alphanumeric() {
            out.push(character);
            dash = false;
        } else if !out.is_empty() && !dash {
            out.push('-');
            dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "unknown".to_string()
    } else {
        out
    }
}

const MAX_EVENTS_PER_SPAN: usize = 64;
const MAX_EVENT_ARRAY_ITEMS: usize = 32;
const MAX_EVENT_TOKEN_CHARS: usize = 128;

fn otlp_attribute(key: &str, value: impl Into<String>) -> Value {
    json!({ "key": key, "value": { "stringValue": value.into() } })
}

/// Allow-listed span events and attributes forwarded to Langfuse OTLP (audit F07).
/// Mirrors `EXPORTED_EVENT_ATTRIBUTES` in `lib/logging/transports/otlp-http-transport.ts`
/// so the Host enforces the same metadata-only egress contract independently.
fn allowed_event_attributes(event_name: &str) -> Option<&'static [&'static str]> {
    match event_name {
        "routing.plan" => Some(&[
            "decisionId",
            "surface",
            "strategy",
            "providerId",
            "modelId",
            "candidateCount",
            "reasonCodes",
            "category",
            "complexity",
            "difficultyTier",
            "judgeUsed",
            "judgeTier",
        ]),
        "routing.attempt" => Some(&["decisionId", "attemptIndex", "providerId", "modelId"]),
        "routing.commit" => Some(&["decisionId", "attemptIndex", "trigger"]),
        "routing.fallback" => Some(&["decisionId", "attemptIndex", "providerId", "modelId"]),
        "turn.admitted" | "turn.dispatched" | "turn.first_text" | "turn.first_visible" => {
            Some(&["sinceSubmitMs"])
        }
        "permission.requested" => Some(&[]),
        "permission.resolved" => Some(&["decision", "waitMs"]),
        _ => None,
    }
}

fn allowed_event_vocabulary(event_name: &str, key: &str) -> Option<&'static [&'static str]> {
    match (event_name, key) {
        ("permission.resolved", "decision") => Some(&["allow", "deny", "timeout", "interrupted"]),
        _ => None,
    }
}

/// Exact millisecond-to-nanosecond conversion avoiding `f64` precision loss
/// above `2^53` and preventing `"inf"` / `u64` overflow (audit F07).
fn ms_to_unix_nano_string(ms: f64) -> Option<String> {
    const MAX_MS: f64 = (u64::MAX / 1_000_000) as f64;
    if !ms.is_finite() || ms < 0.0 || ms > MAX_MS {
        return None;
    }
    let whole_ms = ms.trunc() as u64;
    let frac_ns = (ms.fract() * 1_000_000.0).round() as u64;
    let nanos = whole_ms.checked_mul(1_000_000)?.checked_add(frac_ns)?;
    Some(nanos.to_string())
}

fn is_numeric_event_key(key: &str) -> bool {
    matches!(
        key,
        "candidateCount" | "attemptIndex" | "sinceSubmitMs" | "waitMs"
    )
}

fn is_boolean_event_key(key: &str) -> bool {
    key == "judgeUsed"
}

fn is_array_token_event_key(key: &str) -> bool {
    key == "reasonCodes"
}

fn is_safe_event_token(value: &str) -> bool {
    if value.is_empty() || value.len() > MAX_EVENT_TOKEN_CHARS {
        return false;
    }
    if value.contains("://") || value.contains('\\') {
        return false;
    }
    let bytes = value.as_bytes();
    if matches!(bytes[0], b'/' | b'~' | b'.')
        || (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/')
    {
        return false;
    }
    bytes.iter().all(|byte| {
        byte.is_ascii_alphanumeric()
            || matches!(byte, b'_' | b'.' | b':' | b'/' | b'@' | b'+' | b'-')
    }) && cognia_net::outbound_pii::has_no_leaking_pii(value)
}

fn otlp_event_value_for_key(event_name: &str, key: &str, value: &Value) -> Option<Value> {
    if is_boolean_event_key(key) {
        return value.as_bool().map(|b| json!({ "boolValue": b }));
    }
    if is_numeric_event_key(key) {
        let n = value.as_number()?;
        if let Some(i) = n.as_i64().filter(|i| *i >= 0) {
            return Some(json!({ "intValue": i.to_string() }));
        }
        return n
            .as_f64()
            .filter(|f| f.is_finite() && *f >= 0.0)
            .map(|f| json!({ "doubleValue": f }));
    }
    if is_array_token_event_key(key) {
        let items = value.as_array()?;
        let kept_strings: Vec<&str> = items
            .iter()
            .take(MAX_EVENT_ARRAY_ITEMS)
            .filter_map(|item| item.as_str().filter(|s| is_safe_event_token(s)))
            .collect();
        if kept_strings.is_empty() {
            return None;
        }
        // Reject PII split across consecutive array elements.
        if !cognia_net::outbound_pii::has_no_leaking_pii(&kept_strings.join(" "))
            || !cognia_net::outbound_pii::has_no_leaking_pii(&kept_strings.join(""))
        {
            return None;
        }
        let values: Vec<Value> = kept_strings
            .into_iter()
            .map(|s| json!({ "stringValue": s }))
            .collect();
        return Some(json!({ "arrayValue": { "values": values } }));
    }
    let s = value.as_str()?;
    if !is_safe_event_token(s) {
        return None;
    }
    if let Some(allowed) = allowed_event_vocabulary(event_name, key) {
        if !allowed.contains(&s) {
            return None;
        }
    }
    Some(json!({ "stringValue": s }))
}

fn build_otlp_events(events: Option<&[AgentTraceSpanEventV1]>) -> Vec<Value> {
    let Some(events) = events else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for event in events {
        if out.len() >= MAX_EVENTS_PER_SPAN {
            break;
        }
        let Some(allowed_keys) = allowed_event_attributes(&event.name) else {
            continue;
        };
        let Some(time_unix_nano) = ms_to_unix_nano_string(event.at) else {
            continue;
        };
        let mut attrs = Vec::new();
        if let Some(raw_attrs) = &event.attributes {
            for &key in allowed_keys {
                let Some(raw_value) = raw_attrs.get(key) else {
                    continue;
                };
                if let Some(val) = otlp_event_value_for_key(&event.name, key, raw_value) {
                    attrs.push(json!({ "key": key, "value": val }));
                }
            }
        }
        let mut wire = json!({
            "name": event.name,
            "timeUnixNano": time_unix_nano,
        });
        if !attrs.is_empty() {
            wire["attributes"] = Value::Array(attrs);
        }
        out.push(wire);
    }
    out
}

fn build_payload(
    spans: &[AgentTraceSpanV1],
    credentials: &StoredLangfuseCredentials,
) -> Result<Value, String> {
    let mut wire_spans = Vec::with_capacity(spans.len());
    for span in spans {
        let trace_id = BASE64.encode(hex::decode(&span.trace_id).map_err(|_| "invalid traceId")?);
        let span_id = BASE64.encode(hex::decode(&span.span_id).map_err(|_| "invalid spanId")?);
        let mut attributes = vec![
            otlp_attribute("gen_ai.operation.name", &span.operation_name),
            otlp_attribute(
                "gen_ai.provider.name",
                bounded_safe(Some(&span.provider_name), 256)
                    .unwrap_or_else(|| "unknown".to_string()),
            ),
            otlp_attribute("gen_ai.conversation.id", &span.session_id),
            otlp_attribute(
                "langfuse.observation.type",
                observation_type(&span.operation_name),
            ),
            otlp_attribute("langfuse.trace.name", trace_name(span)),
            otlp_attribute("session.id", &span.session_id),
            otlp_attribute("langfuse.environment", &credentials.environment),
            otlp_attribute("langfuse.release", env!("CARGO_PKG_VERSION")),
            otlp_attribute("langfuse.observation.metadata.surface", &span.surface),
        ];
        for (key, value) in [
            (
                "langfuse.observation.metadata.runId",
                span.run_id.as_deref(),
            ),
            (
                "langfuse.observation.metadata.turnId",
                span.turn_id.as_deref(),
            ),
            (
                "langfuse.observation.metadata.attemptId",
                span.attempt_id.as_deref(),
            ),
            (
                "langfuse.observation.metadata.projectId",
                span.project_id.as_deref(),
            ),
            (
                "langfuse.observation.metadata.requestModel",
                span.request_model.as_deref(),
            ),
            (
                "langfuse.observation.metadata.responseModel",
                span.response_model.as_deref(),
            ),
        ] {
            if let Some(value) = bounded_safe(value, 256) {
                attributes.push(otlp_attribute(key, value));
            }
        }
        if let Some(model) = bounded_safe(
            span.response_model
                .as_deref()
                .or(span.request_model.as_deref()),
            256,
        ) {
            attributes.push(otlp_attribute("langfuse.observation.model.name", model));
        }
        if let Some(usage) = &span.usage {
            attributes.push(otlp_attribute(
                "langfuse.observation.usage_details",
                json!({
                    "input": usage.input_tokens,
                    "output": usage.output_tokens,
                    "total": usage.input_tokens.saturating_add(usage.output_tokens),
                    "cache_read_input_tokens": usage.cache_read_tokens,
                    "cache_creation_input_tokens": usage.cache_creation_tokens,
                })
                .to_string(),
            ));
        }
        if let Some(cost) = span
            .cost_usd_estimate
            .filter(|value| value.is_finite() && *value >= 0.0)
        {
            attributes.push(otlp_attribute(
                "langfuse.observation.cost_details",
                json!({ "total": cost }).to_string(),
            ));
        }
        if let Some(reasons) = span.finish_reasons.as_ref() {
            let safe: Vec<_> = reasons
                .iter()
                .filter_map(|reason| bounded_safe(Some(reason), 128))
                .take(8)
                .collect();
            if !safe.is_empty() {
                attributes.push(otlp_attribute(
                    "langfuse.observation.metadata.finishReasons",
                    serde_json::to_string(&safe).unwrap_or_default(),
                ));
            }
        }
        let capture_content = match span.operation_name.as_str() {
            "execute_tool" => credentials.capture_tool_content,
            "chat" | "invoke_agent" | "invoke_workflow" => credentials.capture_model_content,
            _ => false,
        };
        if capture_content {
            if let Some(input) = bounded_safe(span.input_preview.as_deref(), MAX_PREVIEW_BYTES) {
                attributes.push(otlp_attribute("langfuse.observation.input", input));
            }
            if let Some(output) = bounded_safe(span.output_preview.as_deref(), MAX_PREVIEW_BYTES) {
                attributes.push(otlp_attribute("langfuse.observation.output", output));
            }
        }
        let end_time = span.end_time.unwrap_or_else(|| {
            span.duration_ms
                .map(|duration| span.start_time + duration.max(0.0))
                .unwrap_or(span.start_time)
        });
        let mut wire = json!({
            "traceId": trace_id,
            "spanId": span_id,
            "name": observation_name(span),
            "kind": 1,
            "startTimeUnixNano": ms_to_unix_nano_string(span.start_time)
                .ok_or_else(|| "Langfuse trace startTime is out of range".to_string())?,
            "endTimeUnixNano": ms_to_unix_nano_string(end_time)
                .ok_or_else(|| "Langfuse trace endTime is out of range".to_string())?,
            "attributes": attributes,
            "status": { "code": if span.error_type.is_some() || span.status.as_deref() == Some("error") { 2 } else { 1 } },
        });
        if let Some(parent) = span.parent_span_id.as_deref() {
            wire["parentSpanId"] = Value::String(
                BASE64.encode(hex::decode(parent).map_err(|_| "invalid parentSpanId")?),
            );
        }
        let events = build_otlp_events(span.events.as_deref());
        if !events.is_empty() {
            wire["events"] = Value::Array(events);
        }
        wire_spans.push(wire);
    }
    Ok(json!({
        "resourceSpans": [{
            "resource": { "attributes": [
                otlp_attribute("service.name", "cognia-ai"),
                otlp_attribute("service.version", env!("CARGO_PKG_VERSION")),
                otlp_attribute("deployment.environment.name", &credentials.environment),
            ] },
            "scopeSpans": [{
                "scope": { "name": "cognia.agent-trace", "version": "1" },
                "spans": wire_spans,
            }],
        }],
    }))
}

fn enforce_rate_limit(account: &str, count: usize) -> Result<(), String> {
    let mut limits = RATE_LIMITS
        .lock()
        .map_err(|_| "Langfuse rate-limit lock poisoned".to_string())?;
    let now = Instant::now();
    limits.retain(|_, window| now.duration_since(window.started_at) < ACCOUNT_STATE_TTL);
    if !limits.contains_key(account) && limits.len() >= MAX_TRACKED_ACCOUNTS {
        if let Some(evicted) = limits.keys().next().cloned() {
            limits.remove(&evicted);
        }
    }
    let window = limits.entry(account.to_string()).or_insert(RateWindow {
        started_at: now,
        spans: 0,
    });
    if now.duration_since(window.started_at) >= Duration::from_secs(60) {
        window.started_at = now;
        window.spans = 0;
    }
    if window.spans.saturating_add(count) > MAX_SPANS_PER_MINUTE {
        return Err("Langfuse trace rate limit exceeded".to_string());
    }
    window.spans += count;
    Ok(())
}

fn reserve_unique_spans(account: &str, spans: &[AgentTraceSpanV1]) -> Result<Reservation, String> {
    let mut all = DEDUPE
        .lock()
        .map_err(|_| "Langfuse dedupe lock poisoned".to_string())?;
    let now = Instant::now();
    all.retain(|_, state| {
        !state.in_flight.is_empty() || now.duration_since(state.last_seen) < ACCOUNT_STATE_TTL
    });
    if !all.contains_key(account) && all.len() >= MAX_TRACKED_ACCOUNTS {
        if let Some(evicted) = all
            .iter()
            .find(|(_, state)| state.in_flight.is_empty())
            .map(|(key, _)| key.clone())
        {
            all.remove(&evicted);
        }
    }
    let state = all.entry(account.to_string()).or_default();
    state.last_seen = now;
    let keys: Vec<String> = spans
        .iter()
        .map(|span| format!("{}:{}", span.trace_id, span.span_id))
        .collect();
    if keys.iter().any(|key| state.in_flight.contains(key)) {
        return Ok(Reservation::Busy);
    }
    let mut unique = Vec::new();
    let mut reserved = Vec::new();
    let mut duplicates = 0;
    let mut seen_in_batch = HashSet::new();
    for (span, key) in spans.iter().zip(keys) {
        if state.keys.contains(&key) || !seen_in_batch.insert(key.clone()) {
            duplicates += 1;
            continue;
        }
        state.in_flight.insert(key.clone());
        reserved.push(key);
        unique.push(span.clone());
    }
    Ok(Reservation::Ready {
        unique,
        reserved,
        duplicates,
    })
}

/// Langfuse took the request: the reserved keys become confirmed deliveries.
fn confirm_reserved(account: &str, reserved: &[String]) {
    let Ok(mut all) = DEDUPE.lock() else {
        return;
    };
    let Some(state) = all.get_mut(account) else {
        return;
    };
    for key in reserved {
        state.in_flight.remove(key);
        if state.keys.insert(key.clone()) {
            state.order.push_back(key.clone());
        }
    }
    while state.order.len() > MAX_DEDUPE_KEYS {
        if let Some(oldest) = state.order.pop_front() {
            state.keys.remove(&oldest);
        }
    }
}

/// The request failed: the reserved keys are free for a retry.
fn release_reserved(account: &str, reserved: &[String]) {
    let Ok(mut all) = DEDUPE.lock() else {
        return;
    };
    let Some(state) = all.get_mut(account) else {
        return;
    };
    for key in reserved {
        state.in_flight.remove(key);
    }
}

/// Whether a batch was collected for the destination configured now.
fn batch_matches_destination(
    destination: Option<&AgentTraceBatchDestination>,
    credentials: &StoredLangfuseCredentials,
) -> bool {
    let Some(destination) = destination else {
        return true;
    };
    normalize_base_url(&destination.base_url)
        .map(|base_url| base_url == credentials.base_url)
        .unwrap_or(false)
        && destination.public_key.trim() == credentials.public_key
}

/// A batch's span keys while its request is out. Dropped without
/// [`InFlightReservation::confirm`], it releases them: the ingest future is
/// dropped mid-request when the paired client disconnects or the call is
/// cancelled, and keys left in flight made every resend of those spans busy
/// for the life of the process.
struct InFlightReservation<'a> {
    account: &'a str,
    keys: Vec<String>,
}

impl InFlightReservation<'_> {
    fn confirm(mut self) {
        confirm_reserved(self.account, &self.keys);
        self.keys.clear();
    }
}

impl Drop for InFlightReservation<'_> {
    fn drop(&mut self) {
        if !self.keys.is_empty() {
            release_reserved(self.account, &self.keys);
        }
    }
}

pub async fn trace_ingest_for_account(
    account: &str,
    batch: AgentTraceBatchV1,
) -> Result<LangfuseTraceIngestResult, String> {
    validate_account_key(account)?;
    validate_batch(&batch)?;
    // Subscribe BEFORE loading credentials so a concurrent credential switch,
    // disable, or clear cancels this ingest even before attempt 0 leaves the
    // process (audit A03).
    let cancel_rx = subscribe_account_cancel(account);
    let timeout = batch
        .timeout_ms
        .filter(|ms| *ms > 0)
        .map(|ms| Duration::from_millis(ms).min(REQUEST_TIMEOUT))
        .unwrap_or(REQUEST_TIMEOUT);
    let credentials = load_credentials_for_account_async(account)
        .await?
        .ok_or_else(|| "Langfuse credentials are not configured".to_string())?;
    if !credentials.enabled {
        return Err("Langfuse tracing is disabled for this account".to_string());
    }
    if !batch_matches_destination(batch.destination.as_ref(), &credentials) {
        return Ok(LangfuseTraceIngestResult {
            accepted_spans: 0,
            duplicate_spans: 0,
            status: STALE_DESTINATION_STATUS,
        });
    }
    let (unique, reservation, duplicate_spans) = match reserve_unique_spans(account, &batch.spans)? {
        Reservation::Busy => {
            return Ok(LangfuseTraceIngestResult {
                accepted_spans: 0,
                duplicate_spans: 0,
                status: SPANS_IN_FLIGHT_STATUS,
            })
        }
        Reservation::Ready {
            unique,
            reserved,
            duplicates,
        } => (
            unique,
            InFlightReservation {
                account,
                keys: reserved,
            },
            duplicates,
        ),
    };
    if unique.is_empty() {
        return Ok(LangfuseTraceIngestResult {
            accepted_spans: 0,
            duplicate_spans,
            status: 202,
        });
    }
    // Counted after the reservation, in spans actually sent: a busy answer or
    // an already-delivered duplicate is resent by the renderer and must not
    // spend the account's budget.
    enforce_rate_limit(account, unique.len())?;
    let payload = build_payload(&unique, &credentials)?;
    let delivery = match post_otlp_with_control(&credentials, &payload, Some(cancel_rx), timeout).await
    {
        Ok(delivery) => delivery,
        Err(PostOtlpError::Cancelled) => {
            return Ok(LangfuseTraceIngestResult {
                accepted_spans: 0,
                duplicate_spans: 0,
                status: STALE_DESTINATION_STATUS,
            });
        }
        Err(PostOtlpError::HtmlResponse) => {
            return Ok(LangfuseTraceIngestResult {
                accepted_spans: 0,
                duplicate_spans: 0,
                status: INVALID_UPSTREAM_RESPONSE_STATUS,
            });
        }
        Err(error) => return Err(error.into_message()),
    };
    // Rejected spans are not retried (OTLP partial success), so their keys
    // are confirmed with the rest: a resend would be refused again.
    reservation.confirm();
    Ok(LangfuseTraceIngestResult {
        accepted_spans: unique.len().saturating_sub(delivery.rejected_spans),
        duplicate_spans,
        status: delivery.status,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// `credentials_set_for_account` clears the process-global legacy secret on
    /// success, which raced the test that asserts the legacy secret survives a
    /// refused rebind. Every test that calls it holds this lock.
    static LEGACY_SECRET_LOCK: Mutex<()> = Mutex::new(());

    fn legacy_secret_guard() -> std::sync::MutexGuard<'static, ()> {
        LEGACY_SECRET_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn credentials(base_url: String) -> StoredLangfuseCredentials {
        StoredLangfuseCredentials {
            enabled: true,
            base_url,
            public_key: "pk-project".to_string(),
            secret_key: "sk-project".to_string(),
            environment: "test".to_string(),
            capture_model_content: false,
            capture_tool_content: false,
        }
    }

    fn span(operation_name: &str) -> AgentTraceSpanV1 {
        AgentTraceSpanV1 {
            id: "1111222233334444".to_string(),
            project_id: Some("project-1".to_string()),
            trace_id: "a".repeat(32),
            span_id: "b".repeat(16),
            parent_span_id: None,
            start_time: 1_700_000_000_000.0,
            end_time: Some(1_700_000_000_100.0),
            duration_ms: Some(100.0),
            operation_name: operation_name.to_string(),
            provider_name: "openai".to_string(),
            request_model: Some("gpt-5".to_string()),
            response_model: Some("gpt-5-2026-08-01".to_string()),
            tool_name: None,
            usage: None,
            cost_usd_estimate: None,
            finish_reasons: None,
            error_type: None,
            status: Some("ok".to_string()),
            run_id: Some("run-1".to_string()),
            turn_id: Some("turn-1".to_string()),
            attempt_id: Some("attempt-1".to_string()),
            session_id: "session-1".to_string(),
            surface: "chat".to_string(),
            input_preview: Some("private model input".to_string()),
            output_preview: Some("private model output".to_string()),
            events: None,
        }
    }

    #[test]
    fn fixes_the_v4_path_and_rejects_credentialed_or_non_http_urls() {
        assert_eq!(
            otlp_endpoint("https://langfuse.example/custom")
                .unwrap()
                .as_str(),
            "https://langfuse.example/api/public/otel/v1/traces"
        );
        assert!(normalize_base_url("file:///tmp/langfuse").is_err());
        assert!(normalize_base_url("http://langfuse.example").is_err());
        assert!(normalize_base_url("https://user:pass@example.com").is_err());
    }

    #[test]
    fn ssrf_policy_rejects_non_public_and_ipv4_mapped_destinations() {
        for value in [
            "127.0.0.1",
            "100.64.0.1",
            "198.18.0.1",
            "240.0.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "2001:db8::1",
        ] {
            assert!(
                is_forbidden_dest_ip(value.parse().expect("IP")),
                "allowed {value}"
            );
        }
        assert!(!is_forbidden_dest_ip("1.1.1.1".parse().expect("IP")));
        assert!(!is_forbidden_dest_ip(
            "2606:4700:4700::1111".parse().expect("IP")
        ));
    }

    #[test]
    fn host_content_policy_is_field_level_and_defaults_to_metadata_only() {
        let value = credentials("https://langfuse.example".to_string());
        let payload = build_payload(&[span("chat")], &value).unwrap().to_string();
        assert!(!payload.contains("private model input"));
        assert!(!payload.contains("private model output"));
        assert!(payload.contains("langfuse.observation.metadata.runId"));

        let mut opted_in = value;
        opted_in.capture_model_content = true;
        let mut unsafe_span = span("chat");
        unsafe_span.input_preview = Some("jane.doe@example.com".to_string());
        let payload = build_payload(&[unsafe_span], &opted_in)
            .unwrap()
            .to_string();
        assert!(!payload.contains("jane.doe@example.com"));
        assert!(payload.contains("private model output"));
    }

    #[test]
    fn validates_schema_ids_batch_limits_and_operation_names() {
        let valid = AgentTraceBatchV1 {
            schema_version: 1,
            spans: vec![span("chat")],
            destination: None,
            timeout_ms: None,
        };
        assert!(validate_batch(&valid).is_ok());
        let mut invalid = valid;
        invalid.schema_version = 2;
        assert!(validate_batch(&invalid).is_err());
        invalid.schema_version = 1;
        invalid.spans[0].trace_id = "not-hex".to_string();
        assert!(validate_batch(&invalid).is_err());
        invalid.spans[0].trace_id = "a".repeat(32);
        invalid.spans[0].surface = "jane.doe@example.com".to_string();
        assert!(validate_batch(&invalid).is_err());
    }

    #[test]
    fn status_never_serializes_the_secret_and_the_sidecar_destination_is_langfuse_only() {
        let value = credentials("https://langfuse.example".to_string());
        let destination = sidecar_destination(value.clone());
        assert_eq!(destination["secretKey"], "sk-project");
        assert_eq!(destination["baseUrl"], "https://langfuse.example");
        assert_eq!(
            destination["captureModelContent"],
            value.capture_model_content
        );
        assert!(destination.get("otlp").is_none());
        assert!(destination.get("posthog").is_none());

        let status = LangfuseCredentialsStatus {
            configured: true,
            enabled: value.enabled,
            base_url: Some(value.base_url),
            public_key: Some(value.public_key),
            environment: Some(value.environment),
            capture_model_content: value.capture_model_content,
            capture_tool_content: value.capture_tool_content,
        };
        assert!(!serde_json::to_string(&status)
            .unwrap()
            .contains("sk-project"));
    }

    #[tokio::test]
    async fn rejects_ingest_when_the_account_destination_is_disabled() {
        let account = "disabled-account";
        let mut value = credentials("https://langfuse.example".to_string());
        value.enabled = false;
        save_credentials_for_account(account, &value).expect("save credentials");

        let error = trace_ingest_for_account(
            account,
            AgentTraceBatchV1 {
                schema_version: 1,
                spans: vec![span("chat")],
                destination: None,
                timeout_ms: None,
            },
        )
        .await
        .expect_err("disabled destination must reject ingest");

        assert_eq!(error, "Langfuse tracing is disabled for this account");
        credentials_clear_for_account(account).expect("clear credentials");
    }

    #[tokio::test]
    async fn legacy_host_secret_cannot_be_bound_to_a_renderer_destination() {
        let _guard = legacy_secret_guard();
        let account = "legacy-migration-account";
        cognia_secrets::secret_store::set(
            cognia_secrets::telemetry::TELEMETRY_SECRET_NAMESPACE,
            cognia_secrets::telemetry::LANGFUSE_SECRET_KEY,
            "sk-legacy",
        )
        .expect("seed legacy secret");

        let error = credentials_set_for_account(
            account,
            true,
            "https://langfuse.example".to_string(),
            "pk-project".to_string(),
            None,
            "test".to_string(),
            false,
            false,
        )
        .expect_err("legacy secret must not be rebound");
        assert!(error.contains("secret key is required"));
        assert!(load_credentials_for_account(account)
            .expect("load credentials")
            .is_none());
        assert!(cognia_secrets::telemetry::legacy_langfuse_secret()
            .expect("legacy status")
            .is_some());

        credentials_set_for_account(
            account,
            true,
            "https://langfuse.example".to_string(),
            "pk-project".to_string(),
            Some("sk-fresh".to_string()),
            "test".to_string(),
            false,
            false,
        )
        .expect("save fresh credentials");
        let stored = load_credentials_for_account(account)
            .expect("load credentials")
            .expect("stored credentials");
        assert_eq!(stored.secret_key, "sk-fresh");
        assert!(cognia_secrets::telemetry::legacy_langfuse_secret()
            .expect("legacy status")
            .is_none());
        credentials_clear_for_account(account).expect("clear credentials");
    }

    #[test]
    fn destination_change_requires_a_fresh_secret() {
        let _guard = legacy_secret_guard();
        let account = "destination-repoint-account";
        save_credentials_for_account(
            account,
            &credentials("https://langfuse.example".to_string()),
        )
        .expect("seed credentials");

        let error = credentials_set_for_account(
            account,
            true,
            "https://attacker.example".to_string(),
            "pk-attacker".to_string(),
            None,
            "test".to_string(),
            false,
            false,
        )
        .expect_err("destination change without secret");

        assert!(error.contains("fresh Langfuse secret"));
        let stored = load_credentials_for_account(account)
            .expect("load credentials")
            .expect("stored credentials");
        assert_eq!(stored.base_url, "https://langfuse.example");
        assert_eq!(stored.public_key, "pk-project");
        credentials_clear_for_account(account).expect("clear credentials");
    }

    #[test]
    fn unchanged_destination_can_reuse_the_stored_secret() {
        let _guard = legacy_secret_guard();
        let account = "same-destination-account";
        save_credentials_for_account(
            account,
            &credentials("https://langfuse.example".to_string()),
        )
        .expect("seed credentials");

        credentials_set_for_account(
            account,
            true,
            "https://langfuse.example".to_string(),
            "pk-project".to_string(),
            None,
            "production".to_string(),
            false,
            true,
        )
        .expect("reuse same destination secret");

        let stored = load_credentials_for_account(account)
            .expect("load credentials")
            .expect("stored credentials");
        assert_eq!(stored.secret_key, "sk-project");
        assert_eq!(stored.environment, "production");
        assert!(stored.capture_tool_content);
        credentials_clear_for_account(account).expect("clear credentials");
    }

    #[tokio::test]
    async fn sends_only_otlp_traces_with_v4_and_basic_auth_headers() {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .expect("proxy policy");
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("listener");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("connection");
            let mut bytes = vec![0; 16 * 1024];
            let count = stream.read(&mut bytes).await.expect("request");
            stream
                .write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\n\r\n")
                .await
                .expect("response");
            String::from_utf8_lossy(&bytes[..count]).to_string()
        });
        let delivery = post_otlp(
            &credentials(format!("http://{address}")),
            &json!({ "resourceSpans": [] }),
        )
        .await
        .expect("export");
        let request = server.await.expect("server");

        assert_eq!(delivery.status, 202);
        assert_eq!(delivery.rejected_spans, 0);
        assert!(request.contains("POST /api/public/otel/v1/traces"));
        assert!(request
            .to_ascii_lowercase()
            .contains("x-langfuse-ingestion-version: 4"));
        assert!(
            request.contains(&format!(
                "authorization: Basic {}",
                BASE64.encode("pk-project:sk-project")
            )) || request.contains(&format!(
                "Authorization: Basic {}",
                BASE64.encode("pk-project:sk-project")
            ))
        );
        assert!(!request.contains("/api/public/ingestion"));
        assert!(!request.contains("/v1/logs"));
        assert!(!request.contains("/v1/metrics"));
    }

    // Audit A06: a 2xx is not "every span accepted" when the body says
    // otherwise.
    #[test]
    fn reads_partial_success_rejections_from_a_2xx_body() {
        assert_eq!(rejected_spans_in(r#"{"partialSuccess":{"rejectedSpans":"2"}}"#), 2);
        assert_eq!(rejected_spans_in(r#"{"partial_success":{"rejected_spans":3}}"#), 3);
        assert_eq!(rejected_spans_in(r#"{"partialSuccess":{}}"#), 0);
        assert_eq!(rejected_spans_in(""), 0);
        assert_eq!(rejected_spans_in("<html>"), 0);
    }

    #[tokio::test]
    async fn post_otlp_reports_rejections_from_a_partial_success() {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .expect("proxy policy");
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("listener");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("connection");
            let mut bytes = vec![0; 16 * 1024];
            let _ = stream.read(&mut bytes).await.expect("request");
            let body = r#"{"partialSuccess":{"rejectedSpans":"1","errorMessage":"bad"}}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(response.as_bytes()).await.expect("response");
        });
        let delivery = post_otlp(
            &credentials(format!("http://{address}")),
            &json!({ "resourceSpans": [] }),
        )
        .await
        .expect("export");
        server.await.expect("server");
        assert_eq!(delivery, OtlpDelivery { status: 200, rejected_spans: 1 });
    }

    // Audit A06: a concurrent duplicate used to be answered "already accepted"
    // while the first request could still fail and release its reservation.
    #[test]
    fn a_reservation_is_not_a_delivery() {
        let account = "dedupe-in-flight-account";
        let batch = vec![span("chat")];
        let Reservation::Ready { reserved, unique, duplicates } =
            reserve_unique_spans(account, &batch).expect("reserve")
        else {
            panic!("first reservation must be ready");
        };
        assert_eq!((unique.len(), duplicates), (1, 0));
        assert!(matches!(
            reserve_unique_spans(account, &batch).expect("reserve"),
            Reservation::Busy
        ));
        release_reserved(account, &reserved);
        let Reservation::Ready { reserved, .. } =
            reserve_unique_spans(account, &batch).expect("reserve")
        else {
            panic!("a released reservation is free again");
        };
        confirm_reserved(account, &reserved);
        let Reservation::Ready { unique, duplicates, .. } =
            reserve_unique_spans(account, &batch).expect("reserve")
        else {
            panic!("a confirmed delivery is a duplicate, not busy");
        };
        assert_eq!((unique.len(), duplicates), (0, 1));
    }

    #[test]
    fn counts_a_repeated_span_inside_one_batch_once() {
        let account = "dedupe-same-batch-account";
        let batch = vec![span("chat"), span("chat")];
        let Reservation::Ready { unique, duplicates, reserved } =
            reserve_unique_spans(account, &batch).expect("reserve")
        else {
            panic!("reservation must be ready");
        };
        assert_eq!((unique.len(), duplicates), (1, 1));
        release_reserved(account, &reserved);
    }

    // Audit A03: the Host read its credentials when a batch arrived, so a batch
    // queued for one Langfuse project went to whichever was configured by then.
    #[tokio::test]
    async fn refuses_a_batch_collected_for_another_destination() {
        let account = "stale-destination-account";
        save_credentials_for_account(account, &credentials("https://langfuse.example".to_string()))
            .expect("save credentials");

        let stale = trace_ingest_for_account(
            account,
            AgentTraceBatchV1 {
                schema_version: 1,
                spans: vec![span("chat")],
                destination: Some(AgentTraceBatchDestination {
                    base_url: "https://old-langfuse.example".to_string(),
                    public_key: "pk-project".to_string(),
                }),
                timeout_ms: None,
            },
        )
        .await
        .expect("stale batch is answered, not errored");
        assert_eq!(
            stale,
            LangfuseTraceIngestResult {
                accepted_spans: 0,
                duplicate_spans: 0,
                status: STALE_DESTINATION_STATUS,
            }
        );
        let other_key = trace_ingest_for_account(
            account,
            AgentTraceBatchV1 {
                schema_version: 1,
                spans: vec![span("chat")],
                destination: Some(AgentTraceBatchDestination {
                    base_url: "https://langfuse.example/".to_string(),
                    public_key: "pk-other".to_string(),
                }),
                timeout_ms: None,
            },
        )
        .await
        .expect("stale batch is answered, not errored");
        assert_eq!(other_key.status, STALE_DESTINATION_STATUS);
        assert!(batch_matches_destination(
            Some(&AgentTraceBatchDestination {
                base_url: "https://langfuse.example/".to_string(),
                public_key: " pk-project ".to_string(),
            }),
            &credentials("https://langfuse.example".to_string()),
        ));
        credentials_clear_for_account(account).expect("clear credentials");
    }

    // Review finding: the in-flight keys were released only after
    // `post_otlp` returned, so an ingest dropped mid-request (client gone,
    // call cancelled) left them in flight and every resend answered busy.
    #[tokio::test]
    async fn a_cancelled_ingest_releases_its_reservation() {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .expect("proxy policy");
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("listener");
        let address = listener.local_addr().expect("address");
        let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("connection");
            let mut bytes = vec![0; 16 * 1024];
            let _ = stream.read(&mut bytes).await;
            let _ = seen_tx.send(());
            // Hold the request open without answering it.
            tokio::time::sleep(Duration::from_secs(60)).await;
            drop(stream);
        });
        let account = "cancelled-ingest-account";
        save_credentials_for_account(account, &credentials(format!("http://{address}")))
            .expect("save credentials");

        let ingest = tokio::spawn(trace_ingest_for_account(
            account,
            AgentTraceBatchV1 {
                schema_version: 1,
                spans: vec![span("chat")],
                destination: None,
                timeout_ms: None,
            },
        ));
        seen_rx.await.expect("the request reached the receiver");
        ingest.abort();
        let _ = ingest.await;

        let Reservation::Ready { reserved, unique, .. } =
            reserve_unique_spans(account, &[span("chat")]).expect("reserve")
        else {
            panic!("a cancelled ingest must not leave its spans in flight");
        };
        assert_eq!(unique.len(), 1);
        release_reserved(account, &reserved);
        server.abort();
        credentials_clear_for_account(account).expect("clear credentials");
    }

    // Audit A06: a 200 HTML page (reverse proxy, SSO login wall, SPA fallback)
    // must be rejected instead of confirming delivery and dedupe keys.
    #[tokio::test]
    async fn rejects_html_200_and_does_not_confirm_dedupe_keys() {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .expect("proxy policy");
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("listener");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().await.expect("connection");
                let mut bytes = vec![0; 16 * 1024];
                let _ = stream.read(&mut bytes).await.expect("request");
                let body = "<!doctype html><html><body>Login</body></html>";
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                stream.write_all(response.as_bytes()).await.expect("response");
            }
        });
        let account = "html-200-account";
        save_credentials_for_account(account, &credentials(format!("http://{address}")))
            .expect("save credentials");

        let ingest_res = trace_ingest_for_account(
            account,
            AgentTraceBatchV1 {
                schema_version: 1,
                spans: vec![span("chat")],
                destination: None,
                timeout_ms: None,
            },
        )
        .await
        .expect("HTML 200 returns permanent 422 rather than retryable 503");
        assert_eq!(ingest_res.status, INVALID_UPSTREAM_RESPONSE_STATUS);
        assert_eq!(ingest_res.accepted_spans, 0);

        // Dedupe keys must remain unconfirmed so a corrected URL can still deliver.
        let Reservation::Ready { reserved, unique, duplicates } =
            reserve_unique_spans(account, &[span("chat")]).expect("reserve")
        else {
            panic!("failed HTML 200 must not leave span in flight");
        };
        assert_eq!((unique.len(), duplicates), (1, 0));
        release_reserved(account, &reserved);

        let conn_err = connection_test_for_account(account)
            .await
            .expect_err("HTML 200 must fail connection test");
        assert!(conn_err.contains("HTML page"), "unexpected error: {conn_err}");

        server.await.expect("server");
        credentials_clear_for_account(account).expect("clear credentials");
    }

    // Audit F07: allow-listed turn phase, permission wait, and routing events
    // reach Langfuse OTLP while non-allow-listed events, attributes, and
    // out-of-vocabulary decisions are stripped.
    #[test]
    fn build_payload_forwards_allowlisted_events_and_strips_everything_else() {
        let mut s = span("execute_tool");
        s.events = Some(vec![
            AgentTraceSpanEventV1 {
                name: "turn.first_text".to_string(),
                at: 1_700_000_000_120.0,
                attributes: Some(HashMap::from([
                    ("sinceSubmitMs".to_string(), json!(120)),
                    ("secretPrompt".to_string(), json!("never-export")),
                ])),
            },
            AgentTraceSpanEventV1 {
                name: "permission.resolved".to_string(),
                at: 1_700_000_000_250.0,
                attributes: Some(HashMap::from([
                    ("decision".to_string(), json!("timeout")),
                    ("waitMs".to_string(), json!(85)),
                ])),
            },
            AgentTraceSpanEventV1 {
                name: "permission.resolved".to_string(),
                at: 1_700_000_000_260.0,
                attributes: Some(HashMap::from([
                    ("decision".to_string(), json!("freeform-not-in-vocab")),
                    ("waitMs".to_string(), json!(10)),
                ])),
            },
            AgentTraceSpanEventV1 {
                name: "external.raw_delta".to_string(),
                at: 1_700_000_000_300.0,
                attributes: Some(HashMap::from([("text".to_string(), json!("secret"))])),
            },
        ]);
        let payload = build_payload(&[s], &credentials("https://langfuse.example".to_string()))
            .expect("payload");
        let events = payload["resourceSpans"][0]["scopeSpans"][0]["spans"][0]["events"]
            .as_array()
            .expect("events array");
        assert_eq!(events.len(), 3);
        assert_eq!(events[0]["name"], "turn.first_text");
        assert_eq!(events[0]["attributes"].as_array().unwrap().len(), 1);
        assert_eq!(events[0]["attributes"][0]["key"], "sinceSubmitMs");
        assert_eq!(events[0]["attributes"][0]["value"]["intValue"], "120");
        assert_eq!(events[1]["name"], "permission.resolved");
        assert_eq!(events[1]["attributes"][0]["key"], "decision");
        assert_eq!(events[1]["attributes"][0]["value"]["stringValue"], "timeout");
        assert_eq!(events[1]["attributes"][1]["key"], "waitMs");
        assert_eq!(events[1]["attributes"][1]["value"]["intValue"], "85");
        // Out-of-vocabulary decision is dropped while valid waitMs survives.
        assert_eq!(events[2]["name"], "permission.resolved");
        assert_eq!(events[2]["attributes"].as_array().unwrap().len(), 1);
        assert_eq!(events[2]["attributes"][0]["key"], "waitMs");
    }

    // Audit A03: clearing or changing credentials aborts an in-flight retry
    // loop immediately without issuing another HTTP request.
    #[tokio::test]
    async fn credential_clear_cancels_in_flight_retry_before_second_attempt() {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .expect("proxy policy");
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("listener");
        let address = listener.local_addr().expect("address");
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hits_server = hits.clone();
        let (first_hit_tx, first_hit_rx) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let mut first_tx = Some(first_hit_tx);
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut bytes = vec![0; 16 * 1024];
                let _ = stream.read(&mut bytes).await;
                hits_server.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let _ = stream
                    .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n")
                    .await;
                if let Some(tx) = first_tx.take() {
                    let _ = tx.send(());
                }
            }
        });
        let account = "cancel-retry-account";
        save_credentials_for_account(account, &credentials(format!("http://{address}")))
            .expect("save credentials");

        let ingest = tokio::spawn(trace_ingest_for_account(
            account,
            AgentTraceBatchV1 {
                schema_version: 1,
                spans: vec![span("chat")],
                destination: None,
                timeout_ms: None,
            },
        ));
        first_hit_rx.await.expect("attempt 0 reached server");
        credentials_clear_for_account(account).expect("clear credentials");

        let result = ingest.await.expect("join").expect("cancelled ingest answers 409");
        assert_eq!(result.status, STALE_DESTINATION_STATUS);
        assert_eq!(result.accepted_spans, 0);
        // Give any stray retry a moment to make sure none fires.
        tokio::time::sleep(Duration::from_millis(350)).await;
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
        server.abort();
    }

    // Audit A03: caller timeoutMs bounds the Host's request + retry loop.
    #[tokio::test]
    async fn batch_timeout_ms_bounds_host_ingest() {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .expect("proxy policy");
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("listener");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("connection");
            let mut bytes = vec![0; 16 * 1024];
            let _ = stream.read(&mut bytes).await;
            tokio::time::sleep(Duration::from_secs(5)).await;
            drop(stream);
        });
        let account = "timeout-budget-account";
        save_credentials_for_account(account, &credentials(format!("http://{address}")))
            .expect("save credentials");

        let started = Instant::now();
        let err = trace_ingest_for_account(
            account,
            AgentTraceBatchV1 {
                schema_version: 1,
                spans: vec![span("chat")],
                destination: None,
                timeout_ms: Some(60),
            },
        )
        .await
        .expect_err("short timeout must abort hung ingest");
        assert!(err.contains("timed out"), "unexpected error: {err}");
        assert!(started.elapsed() < Duration::from_secs(1));
        server.abort();
        credentials_clear_for_account(account).expect("clear credentials");
    }

    #[test]
    fn ms_to_unix_nano_preserves_exact_nanoseconds_and_rejects_overflow() {
        assert_eq!(
            ms_to_unix_nano_string(1_796_700_000_123.0).as_deref(),
            Some("1796700000123000000")
        );
        assert_eq!(
            ms_to_unix_nano_string(1_796_700_000_001.0).as_deref(),
            Some("1796700000001000000")
        );
        assert_eq!(ms_to_unix_nano_string(1e305), None);
        assert_eq!(ms_to_unix_nano_string(-1.0), None);
        assert_eq!(ms_to_unix_nano_string(f64::NAN), None);
    }

    #[test]
    fn build_otlp_events_blocks_paths_split_pii_and_truncates_after_filtering() {
        let mut s = span("invoke_agent");
        let mut events: Vec<AgentTraceSpanEventV1> = (0..70)
            .map(|i| AgentTraceSpanEventV1 {
                name: format!("noise.event.{i}"),
                at: 1_700_000_000_000.0 + i as f64,
                attributes: None,
            })
            .collect();
        events.push(AgentTraceSpanEventV1 {
            name: "routing.plan".to_string(),
            at: 1_700_000_000_500.0,
            attributes: Some(HashMap::from([
                ("modelId".to_string(), json!("/Users/alice/models/private.gguf")),
                ("providerId".to_string(), json!("openai")),
                ("candidateCount".to_string(), json!(["not", "a", "number"])),
                ("reasonCodes".to_string(), json!(["alice.smith", "@company.com"])),
            ])),
        });
        s.events = Some(events);
        let payload = build_payload(&[s], &credentials("https://langfuse.example".to_string()))
            .expect("payload");
        let kept = payload["resourceSpans"][0]["scopeSpans"][0]["spans"][0]["events"]
            .as_array()
            .expect("allow-listed event after 70 noise events must survive");
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0]["name"], "routing.plan");
        let attrs = kept[0]["attributes"].as_array().expect("attributes");
        assert_eq!(attrs.len(), 1);
        assert_eq!(attrs[0]["key"], "providerId");
        assert_eq!(attrs[0]["value"]["stringValue"], "openai");
    }

    #[tokio::test]
    async fn body_read_timeout_on_2xx_fails_closed_without_confirming_dedupe() {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .expect("proxy policy");
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("listener");
        let address = listener.local_addr().expect("address");
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("connection");
            let mut bytes = vec![0; 16 * 1024];
            let _ = stream.read(&mut bytes).await;
            // Send 200 header with Content-Length: 100 and stall before sending the body.
            let _ = stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 100\r\n\r\n")
                .await;
            tokio::time::sleep(Duration::from_secs(5)).await;
            drop(stream);
        });
        let account = "stalled-2xx-body-account";
        save_credentials_for_account(account, &credentials(format!("http://{address}")))
            .expect("save credentials");

        let err = trace_ingest_for_account(
            account,
            AgentTraceBatchV1 {
                schema_version: 1,
                spans: vec![span("chat")],
                destination: None,
                timeout_ms: Some(80),
            },
        )
        .await
        .expect_err("stalled 2xx body must fail closed, not confirm delivery");
        assert!(err.contains("timed out"), "unexpected error: {err}");

        let Reservation::Ready { reserved, unique, duplicates } =
            reserve_unique_spans(account, &[span("chat")]).expect("reserve")
        else {
            panic!("failed body read must not leave span in flight");
        };
        assert_eq!((unique.len(), duplicates), (1, 0));
        release_reserved(account, &reserved);
        server.abort();
        credentials_clear_for_account(account).expect("clear credentials");
    }
}
