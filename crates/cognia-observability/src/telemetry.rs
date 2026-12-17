//! OpenTelemetry (OTLP) and observability export runtime.
//!
//! Resolves OTLP trace endpoints and headers, loads stored telemetry
//! credentials (Langfuse, Grafana Cloud, and custom headers), and exports
//! trace/metric payloads with bounded response reads and request cancellation.

use std::collections::HashMap;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use std::sync::RwLock;

use cognia_secrets::telemetry::{LANGFUSE_SECRET_KEY, TELEMETRY_SECRET_NAMESPACE};
const GRAFANA_API_TOKEN_KEY: &str = "grafana-cloud-api-token";
const EXPORT_TIMEOUT: Duration = Duration::from_secs(15);
/// The receiver's answer is only read for `partialSuccess` and diagnostics,
/// so a misbehaving endpoint cannot make the Host buffer an arbitrary body.
const MAX_RESPONSE_BODY_BYTES: usize = 64 * 1024;
/// A sane `Retry-After` is a few digits or an HTTP date.
const MAX_RETRY_AFTER_CHARS: usize = 64;
static TELEMETRY_EXPORT_CANCELLATIONS: Lazy<
    cognia_net::request_cancellation::RequestCancellationRegistry,
> = Lazy::new(Default::default);

fn resolve_otlp_trace_endpoint(specific: Option<&str>, base: Option<&str>) -> Option<String> {
    specific
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            base.map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|value| format!("{}/v1/traces", value.trim_end_matches('/')))
        })
}

fn parse_otlp_headers(value: &str) -> Result<HashMap<String, String>, String> {
    let mut headers = HashMap::new();
    for entry in value
        .split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
    {
        let (name, encoded_value) = entry
            .split_once('=')
            .ok_or_else(|| "OTEL_EXPORTER_OTLP_HEADERS entries must use name=value".to_string())?;
        let name = name.trim().to_ascii_lowercase();
        if name.is_empty()
            || !name.bytes().all(|byte| {
                byte.is_ascii_alphanumeric()
                    || matches!(
                        byte,
                        b'!' | b'#'
                            | b'$'
                            | b'%'
                            | b'&'
                            | b'\''
                            | b'*'
                            | b'+'
                            | b'-'
                            | b'.'
                            | b'^'
                            | b'_'
                            | b'`'
                            | b'|'
                            | b'~'
                    )
            })
        {
            return Err("invalid OTLP header name".to_string());
        }
        let form = format!("value={}", encoded_value.trim());
        let decoded = url::form_urlencoded::parse(form.as_bytes())
            .find_map(|(key, value)| (key == "value").then(|| value.into_owned()))
            .unwrap_or_default();
        if decoded.contains(['\r', '\n']) {
            return Err("invalid OTLP header value".to_string());
        }
        headers.insert(name, decoded);
    }
    Ok(headers)
}

// ADR-0196: the traceparent helpers the companion's remote-execution path uses
// live in the tauri-free `trace_context` module; re-exported at their old path.
pub use crate::trace_context::{set_parent, validate_traceparent};

/// Credential variant used to authenticate outbound telemetry exports.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "kind"
)]
pub enum TelemetryCredential {
    None,
    GrafanaCloud { instance_id: String },
    Posthog { project_token: String },
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PostHogDestinationConfig {
    id: String,
    host: String,
    project_token: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SidecarTelemetryConfig {
    otlp_enabled: bool,
    endpoint: String,
    /// The native exporter's metrics endpoint, kept so a credential change can
    /// rebuild the exporters this configuration describes.
    metrics_endpoint: Option<String>,
    headers: HashMap<String, String>,
    service_name: String,
    environment: String,
    credential: TelemetryCredential,
    posthog_destinations: Vec<PostHogDestinationConfig>,
    installation_id: String,
}

/// Who decides where the sidecar's telemetry goes.
#[derive(Debug, Clone, PartialEq, Eq)]
enum SidecarTelemetryAuthority {
    /// No client has configured telemetry in this process (a headless Host
    /// never does): the process's standard `OTEL_EXPORTER_OTLP_*` variables
    /// apply.
    Inherit,
    /// A client configured it. From then on its choice is the whole truth for
    /// this process, "everything off" included: an explicit disable used to be
    /// stored as "nothing configured" and so fell back to whatever collector
    /// the Host's environment named (audit A04).
    Configured(SidecarTelemetryConfig),
}

static SIDECAR_CONFIG: Lazy<RwLock<SidecarTelemetryAuthority>> =
    Lazy::new(|| RwLock::new(SidecarTelemetryAuthority::Inherit));

/// Called after [`telemetry_configure_sidecar`] stored a changed config. The
/// desktop shell registers one that pushes the new config to the running
/// sidecar (`cognia_sidecar::supervisor::push_telemetry`); this crate cannot
/// name the shell's sidecar host, so it is handed in rather than looked up.
type SidecarTelemetryListener = Box<dyn Fn() + Send + Sync>;
/// Held while a configuration or a stored credential is applied: the exporter
/// is (re)built and the configuration stored as one step. Without it a token
/// change that read the previous configuration could rebuild the exporter
/// after a concurrent configure had built the new one, leaving the old
/// endpoint live. Never held across an `.await`; both holders are synchronous
/// while they hold it.
static TELEMETRY_APPLY: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn telemetry_apply_guard() -> std::sync::MutexGuard<'static, ()> {
    TELEMETRY_APPLY
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

static SIDECAR_TELEMETRY_LISTENER: std::sync::OnceLock<SidecarTelemetryListener> =
    std::sync::OnceLock::new();

/// Register the one change listener. A second registration is refused.
pub fn set_sidecar_telemetry_listener(
    listener: impl Fn() + Send + Sync + 'static,
) -> Result<(), String> {
    SIDECAR_TELEMETRY_LISTENER
        .set(Box::new(listener))
        .map_err(|_| "sidecar telemetry listener is already registered".to_string())
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TelemetrySecretKind {
    GrafanaCloudApiToken,
    LangfuseSecretKey,
}

impl TelemetrySecretKind {
    fn key(self) -> &'static str {
        match self {
            Self::GrafanaCloudApiToken => GRAFANA_API_TOKEN_KEY,
            Self::LangfuseSecretKey => LANGFUSE_SECRET_KEY,
        }
    }
}

/// What the receiver answered, as the renderer's OTLP exporters need it: the
/// status, the body (where OTLP puts `partialSuccess`) and `Retry-After`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryExportResult {
    pub status: u16,
    pub accepted: bool,
    /// UTF-8 (lossy) response body, cut at [`MAX_RESPONSE_BODY_BYTES`].
    pub body: String,
    pub body_truncated: bool,
    /// The `Retry-After` header when it is present and printable.
    pub retry_after: Option<String>,
}

/// Read at most `limit` bytes of the body; the rest is left unread.
async fn read_truncated_body(
    response: &mut reqwest::Response,
    limit: usize,
) -> Result<(Vec<u8>, bool), reqwest::Error> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        let room = limit.saturating_sub(body.len());
        if chunk.len() > room {
            body.extend_from_slice(&chunk[..room]);
            return Ok((body, true));
        }
        body.extend_from_slice(&chunk);
    }
    Ok((body, false))
}

fn retry_after_header(headers: &reqwest::header::HeaderMap) -> Option<String> {
    headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| {
            !value.is_empty()
                && value.len() <= MAX_RETRY_AFTER_CHARS
                && value.bytes().all(|byte| (0x20..0x7f).contains(&byte))
        })
        .map(str::to_owned)
}

fn validate_endpoint(endpoint: &str) -> Result<url::Url, String> {
    let parsed =
        url::Url::parse(endpoint).map_err(|e| format!("invalid telemetry endpoint: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("telemetry endpoint must use http or https".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("telemetry endpoint must not embed credentials".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("telemetry endpoint must not include a query or fragment".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("telemetry endpoint must include a host".to_string());
    }
    Ok(parsed)
}

/// The OTLP signal an endpoint carries. A credential is bound to the path of
/// the signal it is used for: one validator for every endpoint refused a
/// legitimate Grafana `/otlp/v1/metrics` endpoint, because only the trace and
/// log paths were on its list (audit A04).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OtlpSignal {
    Traces,
    Logs,
    Metrics,
}

impl OtlpSignal {
    fn grafana_path(self) -> &'static str {
        match self {
            Self::Traces => "/otlp/v1/traces",
            Self::Logs => "/otlp/v1/logs",
            Self::Metrics => "/otlp/v1/metrics",
        }
    }
}

/// `signals` are the signals the endpoint may carry: the renderer's export
/// command sends traces or logs, the sidecar's trace endpoint only traces,
/// the native metrics endpoint only metrics.
fn validate_credential_destination(
    endpoint: &url::Url,
    credential: &TelemetryCredential,
    signals: &[OtlpSignal],
) -> Result<(), String> {
    if matches!(credential, TelemetryCredential::GrafanaCloud { .. }) {
        let host = endpoint.host_str().unwrap_or_default().to_ascii_lowercase();
        let path = endpoint.path().trim_end_matches('/');
        if endpoint.scheme() != "https"
            || !host.ends_with(".grafana.net")
            || !signals.iter().any(|signal| signal.grafana_path() == path)
        {
            return Err(
                "Grafana Cloud credentials require an approved grafana.net OTLP endpoint"
                    .to_string(),
            );
        }
    }
    Ok(())
}

fn is_sensitive_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "authorization" | "proxy-authorization" | "cookie" | "set-cookie" | "x-api-key"
    )
}

fn sanitize_renderer_headers(
    headers: HashMap<String, String>,
) -> Result<HashMap<String, String>, String> {
    for (name, value) in headers {
        if !name.eq_ignore_ascii_case("content-type")
            || !value.eq_ignore_ascii_case("application/json")
        {
            return Err(format!(
                "renderer-supplied telemetry header is not allowed: {name}"
            ));
        }
    }
    // The Host sets Content-Type itself. All authentication is injected below
    // from a credential reference resolved inside the native secret store.
    Ok(HashMap::new())
}

/// OTLP/JSON encodes trace and span ids as hex (not proto3's Base64), and a
/// standard receiver rejects the whole request for any other spelling.
fn is_valid_otlp_id(value: &str, hex_length: usize) -> bool {
    value.len() == hex_length
        && value.bytes().all(|byte| byte.is_ascii_hexdigit())
        && value.bytes().any(|byte| byte != b'0')
}

fn telemetry_payload_has_no_leaking_pii(value: &serde_json::Value, field: &str) -> bool {
    match value {
        serde_json::Value::String(text) => {
            match field {
                "traceId" => return is_valid_otlp_id(text, 32),
                "spanId" | "parentSpanId" => return is_valid_otlp_id(text, 16),
                "timeUnixNano"
                | "observedTimeUnixNano"
                | "startTimeUnixNano"
                | "endTimeUnixNano"
                | "intValue" => {
                    return text.parse::<i128>().is_ok();
                }
                _ => {}
            }
            if field == "api_key"
                && text.starts_with("phc_")
                && text.len() <= 512
                && text
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
            {
                return true;
            }
            cognia_net::outbound_pii::has_no_leaking_pii(&format!("{field}: {text}"))
        }
        serde_json::Value::Array(items) => items
            .iter()
            .all(|item| telemetry_payload_has_no_leaking_pii(item, field)),
        serde_json::Value::Object(items) => items.iter().all(|(key, item)| {
            cognia_net::outbound_pii::has_no_leaking_pii(key)
                && telemetry_payload_has_no_leaking_pii(item, key)
        }),
        _ => true,
    }
}

fn build_headers(
    headers: HashMap<String, String>,
    credential: TelemetryCredential,
) -> Result<HashMap<String, String>, String> {
    let secret = match &credential {
        TelemetryCredential::None => None,
        TelemetryCredential::GrafanaCloud { .. } => {
            cognia_secrets::secret_store::get(TELEMETRY_SECRET_NAMESPACE, GRAFANA_API_TOKEN_KEY)?
        }
        TelemetryCredential::Posthog { .. } => None,
    };
    build_headers_with_secret(headers, credential, secret.as_deref())
}

fn build_headers_with_secret(
    headers: HashMap<String, String>,
    credential: TelemetryCredential,
    secret: Option<&str>,
) -> Result<HashMap<String, String>, String> {
    let mut out = HashMap::with_capacity(headers.len() + 1);
    for (name, value) in headers {
        if is_sensitive_header(&name) {
            return Err(format!(
                "renderer-supplied sensitive header is not allowed: {name}"
            ));
        }
        let normalized = name.trim().to_ascii_lowercase();
        if normalized.is_empty() || value.contains(['\r', '\n']) {
            return Err("invalid telemetry header".to_string());
        }
        out.insert(normalized, value);
    }

    match credential {
        TelemetryCredential::None => {}
        TelemetryCredential::GrafanaCloud { instance_id } => {
            let token = secret.filter(|value| !value.is_empty()).ok_or_else(|| {
                "Grafana Cloud API token is not available in the secret store".to_string()
            })?;
            if instance_id.trim().is_empty() {
                return Err("Grafana Cloud instance ID is required".to_string());
            }
            let encoded = BASE64.encode(format!("{}:{token}", instance_id.trim()));
            out.insert("authorization".to_string(), format!("Basic {encoded}"));
        }
        TelemetryCredential::Posthog { project_token } => {
            let project_token = project_token.trim();
            if !project_token.starts_with("phc_") || project_token.len() > 512 {
                return Err("PostHog project token is invalid".to_string());
            }
            out.insert(
                "authorization".to_string(),
                format!("Bearer {project_token}"),
            );
        }
    }
    Ok(out)
}

#[cfg_attr(feature = "desktop-host", tauri::command)]
pub async fn telemetry_secret_set(kind: TelemetrySecretKind, value: String) -> Result<(), String> {
    if value.is_empty() {
        return Err("telemetry secret must not be empty".to_string());
    }
    cognia_secrets::secret_store::set(TELEMETRY_SECRET_NAMESPACE, kind.key(), &value)?;
    apply_secret_change(kind)
}

#[cfg_attr(feature = "desktop-host", tauri::command)]
pub async fn telemetry_secret_has(kind: TelemetrySecretKind) -> Result<bool, String> {
    Ok(cognia_secrets::secret_store::get(TELEMETRY_SECRET_NAMESPACE, kind.key())?.is_some())
}

#[cfg_attr(feature = "desktop-host", tauri::command)]
pub async fn telemetry_secret_clear(kind: TelemetrySecretKind) -> Result<(), String> {
    cognia_secrets::secret_store::delete(TELEMETRY_SECRET_NAMESPACE, kind.key())?;
    apply_secret_change(kind)
}

/// A stored credential changed under a live configuration. The exporters
/// still carry the auth they were built with, and the configuration itself
/// did not change, so [`telemetry_configure_sidecar`]'s change check never
/// fires: a rotated Grafana token kept the old one in use, and a cleared one
/// kept sending with it (audit A04). Rebuild what the current configuration
/// describes from the secret store as it is now, and tell the sidecar.
///
/// Only the Grafana token is read from here; the Langfuse key belongs to the
/// account-scoped Host destination (`cognia_sidecar::langfuse`).
fn apply_secret_change(kind: TelemetrySecretKind) -> Result<(), String> {
    if !matches!(kind, TelemetrySecretKind::GrafanaCloudApiToken) {
        return Ok(());
    }
    let apply = telemetry_apply_guard();
    let config = match &*SIDECAR_CONFIG
        .read()
        .map_err(|_| "telemetry sidecar config lock poisoned".to_string())?
    {
        SidecarTelemetryAuthority::Configured(config)
            if config.otlp_enabled
                && matches!(config.credential, TelemetryCredential::GrafanaCloud { .. }) =>
        {
            config.clone()
        }
        _ => return Ok(()),
    };
    let resolved = build_headers(config.headers.clone(), config.credential.clone());
    #[cfg(feature = "otel-export")]
    match &resolved {
        Ok(headers) => configure_exporter(
            &config.endpoint,
            config.metrics_endpoint.as_deref(),
            headers.clone(),
        )?,
        // No usable token: nothing may keep sending with the old one.
        Err(_) => disable_exporter()?,
    }
    #[cfg(not(feature = "otel-export"))]
    let _ = &resolved;
    drop(apply);
    notify_sidecar_telemetry_listener();
    Ok(())
}

fn notify_sidecar_telemetry_listener() {
    if let Some(listener) = SIDECAR_TELEMETRY_LISTENER.get() {
        listener();
    }
}

/// Read the pre-v4 Langfuse secret only for the account-scoped Host migration.
/// It is never exposed through a command or serialized back to the renderer.
pub fn legacy_langfuse_secret() -> Result<Option<String>, String> {
    cognia_secrets::telemetry::legacy_langfuse_secret()
}

/// Remove the pre-v4 secret after it has been committed to the account store.
pub fn clear_legacy_langfuse_secret() -> Result<(), String> {
    cognia_secrets::telemetry::clear_legacy_langfuse_secret()
}

#[cfg_attr(feature = "desktop-host", tauri::command)]
pub async fn telemetry_otlp_export(
    request_id: String,
    endpoint: String,
    body: String,
    headers: HashMap<String, String>,
    credential: TelemetryCredential,
    traceparent: Option<String>,
) -> Result<TelemetryExportResult, String> {
    if request_id.is_empty()
        || request_id.len() > 128
        || !request_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err("telemetry request id is invalid".to_string());
    }
    let traceparent = match traceparent {
        Some(value) => Some(
            validate_traceparent(&value)
                .ok_or_else(|| "telemetry traceparent is invalid".to_string())?,
        ),
        None => None,
    };
    let payload = serde_json::from_str::<serde_json::Value>(&body)
        .map_err(|error| format!("telemetry payload must be valid JSON: {error}"))?;
    if !telemetry_payload_has_no_leaking_pii(&payload, "payload") {
        return Err("telemetry payload rejected by outbound PII gate".to_string());
    }
    let endpoint = validate_endpoint(&endpoint)?;
    validate_credential_destination(
        &endpoint,
        &credential,
        &[OtlpSignal::Traces, OtlpSignal::Logs],
    )?;
    if matches!(&credential, TelemetryCredential::Posthog { .. })
        && endpoint.path().trim_end_matches('/') != "/i/v0/ai/otel"
    {
        return Err("PostHog telemetry must use the /i/v0/ai/otel endpoint".to_string());
    }
    let headers = build_headers(sanitize_renderer_headers(headers)?, credential)?;
    let builder = reqwest::Client::builder().timeout(EXPORT_TIMEOUT);
    let client = cognia_net::proxy_config::managed_client(builder, endpoint.as_str())
        .map_err(|error| error.to_string())?;
    let mut request = client
        .post(endpoint)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body);
    for (name, value) in headers {
        request = request.header(name, value);
    }
    if let Some(value) = traceparent {
        request = request.header("traceparent", value);
    }
    let (generation, cancelled) = TELEMETRY_EXPORT_CANCELLATIONS.register(&request_id);
    // Sending and reading the (capped) answer run in one task, so a cancel
    // also stops a receiver that is slow to finish its body.
    let request_task = cognia_core::rt::spawn(async move {
        let mut response = request.send().await?;
        let status = response.status();
        let retry_after = retry_after_header(response.headers());
        let (body, body_truncated) =
            read_truncated_body(&mut response, MAX_RESPONSE_BODY_BYTES).await?;
        Ok::<_, reqwest::Error>((status, retry_after, body, body_truncated))
    });
    let abort_handle = request_task.abort_handle();
    let cancellation_task = cognia_core::rt::spawn(async move {
        if cancelled.await.is_ok() {
            abort_handle.abort();
        }
    });
    let response = request_task.await;
    TELEMETRY_EXPORT_CANCELLATIONS.finish(&request_id, generation);
    cancellation_task.abort();
    let (status, retry_after, body, body_truncated) = response
        .map_err(|_| "telemetry export cancelled".to_string())?
        .map_err(|e| format!("telemetry export failed: {e}"))?;
    Ok(TelemetryExportResult {
        status: status.as_u16(),
        accepted: status.is_success(),
        body: String::from_utf8_lossy(&body).into_owned(),
        body_truncated,
        retry_after,
    })
}

#[cfg_attr(feature = "desktop-host", tauri::command)]
pub fn telemetry_otlp_cancel(request_id: String) -> bool {
    TELEMETRY_EXPORT_CANCELLATIONS.cancel(&request_id)
}

/// Whether this binary exports its own (native Rust) traces and metrics over
/// OTLP: the IPC behind the settings card's native-export row.
///
/// INERT in desktop release builds. They are built without `otel-export`
/// (ADR-0074: the OpenTelemetry graph is opt-in), so `built` is `false`, the
/// card shows the native exporter as "not built", and the `metricsEndpoint`
/// handed to [`telemetry_configure_sidecar`] is stored but never used (only
/// the native exporter sends metrics). `cognia-server --features otel-export`
/// and a desktop build with `--features otel-export` report `built: true`.
/// Pinned by `the_native_export_status_matches_the_build`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeOtlpExportStatus {
    pub built: bool,
}

#[cfg_attr(feature = "desktop-host", tauri::command)]
pub fn telemetry_native_export_status() -> NativeOtlpExportStatus {
    NativeOtlpExportStatus {
        built: cfg!(feature = "otel-export"),
    }
}

/// The metrics endpoint a process environment names, per the OTel spec: the
/// signal-specific variable as given, else the base endpoint plus `/v1/metrics`.
fn resolve_otlp_metrics_endpoint(specific: Option<&str>, base: Option<&str>) -> Option<String> {
    specific
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            base.map(str::trim)
                .filter(|value| !value.is_empty())
                .map(|value| format!("{}/v1/metrics", value.trim_end_matches('/')))
        })
}

#[cfg(feature = "otel-export")]
mod native_otel {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex, OnceLock, RwLock};
    use std::time::Duration;

    use once_cell::sync::Lazy;
    use opentelemetry::metrics::{Counter, Histogram, MeterProvider as _};
    use opentelemetry::trace::TracerProvider as _;
    use opentelemetry::{global, KeyValue, Value};
    use opentelemetry_http::{Bytes, HttpClient, HttpError, Request, Response};
    use opentelemetry_otlp::{WithExportConfig, WithHttpConfig};
    use opentelemetry_sdk::metrics::SdkMeterProvider;
    use opentelemetry_sdk::propagation::TraceContextPropagator;
    use opentelemetry_sdk::trace::{SdkTracer, SdkTracerProvider};

    /// The SDK's batch-span and periodic-metric workers run on threads of
    /// their own and drive each export with a plain executor, so an async
    /// HTTP client created there has no Tokio reactor: with the stock
    /// `reqwest-client` every export failed ("there is no reactor running")
    /// and the receiver saw nothing. This client runs each request on
    /// the Host's runtime (`cognia_core::rt`, which also covers a worker
    /// thread outside any runtime) and builds it from the live proxy policy
    /// for its target, like every other outbound Rust call.
    ///
    /// One gate is shared by both exporters of a configuration. Closing it
    /// (a switch or a disable) makes every later export a no-op, so what the
    /// old exporters still held is dropped rather than sent after consent
    /// was withdrawn or the destination changed.
    #[derive(Debug, Clone)]
    pub(super) struct RuntimeHttpClient {
        open: Arc<AtomicBool>,
    }

    impl RuntimeHttpClient {
        pub(super) fn new() -> Self {
            Self {
                open: Arc::new(AtomicBool::new(true)),
            }
        }

        pub(super) fn close(&self) {
            self.open.store(false, Ordering::SeqCst);
        }
    }

    #[async_trait::async_trait]
    impl HttpClient for RuntimeHttpClient {
        async fn send_bytes(&self, request: Request<Bytes>) -> Result<Response<Bytes>, HttpError> {
            if !self.open.load(Ordering::SeqCst) {
                // Acknowledge without sending: the SDK has nothing to retry.
                return Ok(Response::builder().status(204).body(Bytes::new())?);
            }
            cognia_core::rt::spawn(send_on_runtime(request))
                .await
                .map_err(|error| -> HttpError { Box::new(error) })?
        }
    }

    async fn send_on_runtime(request: Request<Bytes>) -> Result<Response<Bytes>, HttpError> {
        let url = request.uri().to_string();
        let builder = reqwest::Client::builder().timeout(super::EXPORT_TIMEOUT);
        let client = cognia_net::proxy_config::managed_client(builder, &url)?;
        let (parts, body) = request.into_parts();
        let mut response = client
            .request(parts.method, url)
            .headers(parts.headers)
            .body(body)
            .send()
            .await?;
        let status = response.status();
        let headers = response.headers().clone();
        let (body, truncated) =
            super::read_truncated_body(&mut response, super::MAX_RESPONSE_BODY_BYTES).await?;
        if truncated {
            return Err(Box::new(opentelemetry_http::ResponseBodyTooLarge::new()));
        }
        let mut answer = Response::builder().status(status).body(Bytes::from(body))?;
        *answer.headers_mut() = headers;
        Ok(answer)
    }

    struct NativeMetrics {
        histogram: Histogram<f64>,
        errors: Counter<u64>,
    }

    /// The live exporters of one configuration and the gate in front of them.
    pub(super) struct NativeProviders {
        /// The destinations these exporters were built for.
        pub(super) destinations: (Option<OtlpSignalDestination>, Option<OtlpSignalDestination>),
        pub(super) tracer: Option<SdkTracerProvider>,
        pub(super) meter: Option<SdkMeterProvider>,
        pub(super) gate: RuntimeHttpClient,
    }

    impl NativeProviders {
        /// Close the gate, then shut the workers down off the caller's thread:
        /// shutdown waits for their last export, which must never block an
        /// async worker (the server's runtime is single-threaded).
        pub(super) fn retire(self) {
            self.gate.close();
            let _ = std::thread::Builder::new()
                .name("cognia-otlp-retire".into())
                .spawn(move || {
                    if let Some(tracer) = self.tracer {
                        let _ = tracer.shutdown();
                    }
                    if let Some(meter) = self.meter {
                        let _ = meter.shutdown();
                    }
                });
        }
    }

    /// Where one signal goes and with which headers.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct OtlpSignalDestination {
        pub endpoint: String,
        pub headers: HashMap<String, String>,
    }

    static METRICS: Lazy<RwLock<Option<NativeMetrics>>> = Lazy::new(|| RwLock::new(None));
    static PROVIDERS: Lazy<Mutex<Option<NativeProviders>>> = Lazy::new(|| Mutex::new(None));
    static OBSERVER_INSTALLED: OnceLock<()> = OnceLock::new();

    /// Build the exporters for `traces` and `metrics` (either may be absent).
    pub(super) fn build_providers(
        traces: Option<&OtlpSignalDestination>,
        metrics: Option<&OtlpSignalDestination>,
    ) -> Result<NativeProviders, String> {
        let gate = RuntimeHttpClient::new();
        let tracer = match traces {
            Some(destination) => {
                let exporter = opentelemetry_otlp::SpanExporter::builder()
                    .with_http()
                    .with_http_client(gate.clone())
                    .with_endpoint(destination.endpoint.as_str())
                    .with_headers(destination.headers.clone())
                    .with_timeout(super::EXPORT_TIMEOUT)
                    .build()
                    .map_err(|error| format!("OTLP span exporter build failed: {error}"))?;
                Some(
                    SdkTracerProvider::builder()
                        .with_batch_exporter(exporter)
                        .build(),
                )
            }
            None => None,
        };
        let meter = match metrics {
            Some(destination) => {
                let exporter = opentelemetry_otlp::MetricExporter::builder()
                    .with_http()
                    .with_http_client(gate.clone())
                    .with_endpoint(destination.endpoint.as_str())
                    .with_headers(destination.headers.clone())
                    .with_timeout(super::EXPORT_TIMEOUT)
                    .build()
                    .map_err(|error| format!("OTLP metric exporter build failed: {error}"))?;
                Some(
                    SdkMeterProvider::builder()
                        .with_periodic_exporter(exporter)
                        .build(),
                )
            }
            None => None,
        };
        Ok(NativeProviders {
            destinations: (traces.cloned(), metrics.cloned()),
            tracer,
            meter,
            gate,
        })
    }

    /// Replace the native exporters. Both absent turns native export off.
    /// Unchanged destinations keep the running exporters and their queue:
    /// the renderer re-sends its configuration on every settings apply.
    pub fn configure_native(
        traces: Option<OtlpSignalDestination>,
        metrics: Option<OtlpSignalDestination>,
    ) -> Result<(), String> {
        let unchanged = {
            let active = PROVIDERS
                .lock()
                .map_err(|_| "native exporter lock poisoned".to_string())?;
            match active.as_ref() {
                Some(active) => active.destinations == (traces.clone(), metrics.clone()),
                None => traces.is_none() && metrics.is_none(),
            }
        };
        if unchanged {
            return Ok(());
        }
        let next = if traces.is_none() && metrics.is_none() {
            None
        } else {
            Some(build_providers(traces.as_ref(), metrics.as_ref())?)
        };
        let tracer: Option<SdkTracer> = next
            .as_ref()
            .and_then(|providers| providers.tracer.as_ref())
            .map(|provider| provider.tracer("cognia-native"));
        let instruments = next
            .as_ref()
            .and_then(|providers| providers.meter.as_ref())
            .map(|provider| {
                let meter = provider.meter("cognia.native.metrics");
                NativeMetrics {
                    histogram: meter
                        .f64_histogram("cognia.operation.duration")
                        .with_unit("ms")
                        .build(),
                    errors: meter.u64_counter("cognia.operation.errors").build(),
                }
            });
        if tracer.is_some() {
            global::set_text_map_propagator(TraceContextPropagator::new());
        }
        if let Err(error) = crate::logging::tracing_setup::configure_otel_tracer(tracer) {
            if let Some(next) = next {
                next.retire();
            }
            return Err(error);
        }
        *METRICS
            .write()
            .map_err(|_| "native metrics lock poisoned".to_string())? = instruments;
        if OBSERVER_INSTALLED.set(()).is_ok() {
            let _ = cognia_instrument::registry::set_metrics_observer(observe_metric);
        }
        let previous = std::mem::replace(
            &mut *PROVIDERS
                .lock()
                .map_err(|_| "native exporter lock poisoned".to_string())?,
            next,
        );
        if let Some(previous) = previous {
            previous.retire();
        }
        Ok(())
    }

    /// The renderer's configuration: traces at `traces_endpoint`, metrics at
    /// `metrics_endpoint` when one is given (it is never derived from the
    /// trace URL), both with the Host-resolved `headers`.
    pub fn configure_exporter(
        traces_endpoint: &str,
        metrics_endpoint: Option<&str>,
        headers: HashMap<String, String>,
    ) -> Result<(), String> {
        configure_native(
            Some(OtlpSignalDestination {
                endpoint: traces_endpoint.to_string(),
                headers: headers.clone(),
            }),
            metrics_endpoint.map(|endpoint| OtlpSignalDestination {
                endpoint: endpoint.to_string(),
                headers,
            }),
        )
    }

    /// Configure from this process's standard `OTEL_EXPORTER_OTLP_*`
    /// variables (a headless Host). Returns whether anything was configured.
    pub fn configure_exporter_from_env() -> Result<bool, String> {
        let env = |name: &str| std::env::var(name).ok();
        let base = env("OTEL_EXPORTER_OTLP_ENDPOINT");
        let generic_headers = env("OTEL_EXPORTER_OTLP_HEADERS");
        let signal = |endpoint: Option<String>, specific_headers: &str| {
            endpoint
                .map(|endpoint| {
                    let raw = env(specific_headers)
                        .or_else(|| generic_headers.clone())
                        .unwrap_or_default();
                    super::parse_otlp_headers(&raw)
                        .map(|headers| OtlpSignalDestination { endpoint, headers })
                })
                .transpose()
        };
        let traces = signal(
            super::resolve_otlp_trace_endpoint(
                env("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT").as_deref(),
                base.as_deref(),
            ),
            "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
        )?;
        let metrics = signal(
            super::resolve_otlp_metrics_endpoint(
                env("OTEL_EXPORTER_OTLP_METRICS_ENDPOINT").as_deref(),
                base.as_deref(),
            ),
            "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
        )?;
        let configured = traces.is_some() || metrics.is_some();
        configure_native(traces, metrics)?;
        Ok(configured)
    }

    pub fn disable_exporter() -> Result<(), String> {
        configure_native(None, None)
    }

    fn observe_metric(name: &'static str, elapsed: Duration, ok: bool) {
        let Ok(metrics) = METRICS.read() else {
            return;
        };
        let Some(metrics) = metrics.as_ref() else {
            return;
        };
        let attrs = [KeyValue::new("operation", Value::from(name))];
        metrics
            .histogram
            .record(elapsed.as_secs_f64() * 1000.0, &attrs);
        if !ok {
            metrics.errors.add(1, &attrs);
        }
    }
}

#[cfg(feature = "otel-export")]
pub use native_otel::{
    configure_exporter, configure_exporter_from_env, configure_native, disable_exporter,
    OtlpSignalDestination,
};

// The argument list is the IPC contract: the renderer invokes this command
// with these exact named keys, so collapsing them into a struct would change
// the payload shape rather than simplify anything.
#[allow(clippy::too_many_arguments)]
#[cfg_attr(feature = "desktop-host", tauri::command)]
pub async fn telemetry_configure_sidecar(
    enabled: bool,
    endpoint: String,
    headers: HashMap<String, String>,
    service_name: String,
    environment: String,
    credential: TelemetryCredential,
    posthog_destinations: Option<Vec<PostHogDestinationConfig>>,
    installation_id: Option<String>,
    metrics_endpoint: Option<String>,
) -> Result<bool, String> {
    // Only the native exporter sends metrics; an empty field means none.
    let metrics_endpoint = metrics_endpoint
        .map(|endpoint| endpoint.trim().to_string())
        .filter(|endpoint| enabled && !endpoint.is_empty());
    let headers = if enabled {
        sanitize_renderer_headers(headers)?
    } else {
        // Disabling must always be possible, even when persisted legacy state
        // still contains renderer-owned headers that are no longer accepted.
        HashMap::new()
    };
    let posthog_destinations = posthog_destinations.unwrap_or_default();
    for (index, destination) in posthog_destinations.iter().enumerate() {
        validate_endpoint(&destination.host)?;
        if destination.id != "managed" && destination.id != "byo" {
            return Err("PostHog destination id must be managed or byo".to_string());
        }
        // One destination per id: a repeated entry made the sidecar build two
        // exporters and send every span twice (audit A07).
        if posthog_destinations[..index]
            .iter()
            .any(|earlier| earlier.id == destination.id)
        {
            return Err(format!("PostHog destination {} is listed twice", destination.id));
        }
        if !destination.project_token.trim().starts_with("phc_")
            || destination.project_token.len() > 512
        {
            return Err("PostHog project token is invalid".to_string());
        }
    }
    // A credential the store cannot resolve (a Grafana token not saved yet,
    // or just cleared) is not a reason to keep the previous destination: the
    // configuration is taken, nothing is sent until the credential exists,
    // and the caller hears why. `telemetry_secret_set` brings it live.
    let mut credential_error = None;
    let apply = telemetry_apply_guard();
    if enabled {
        let parsed_endpoint = validate_endpoint(&endpoint)?;
        validate_credential_destination(&parsed_endpoint, &credential, &[OtlpSignal::Traces])?;
        if let Some(metrics_endpoint) = metrics_endpoint.as_deref() {
            validate_credential_destination(
                &validate_endpoint(metrics_endpoint)?,
                &credential,
                &[OtlpSignal::Metrics],
            )?;
        }
        match build_headers(headers.clone(), credential.clone()) {
            Ok(resolved_headers) => {
                #[cfg(feature = "otel-export")]
                configure_exporter(&endpoint, metrics_endpoint.as_deref(), resolved_headers)?;
                #[cfg(not(feature = "otel-export"))]
                let _ = resolved_headers;
            }
            Err(error) => {
                #[cfg(feature = "otel-export")]
                disable_exporter()?;
                credential_error = Some(error);
            }
        }
    } else {
        #[cfg(feature = "otel-export")]
        disable_exporter()?;
    }
    // Always `Configured`, "everything off" included: see
    // `SidecarTelemetryAuthority`.
    let next = SidecarTelemetryAuthority::Configured(SidecarTelemetryConfig {
        otlp_enabled: enabled,
        endpoint,
        metrics_endpoint,
        headers,
        service_name,
        environment,
        credential,
        posthog_destinations,
        installation_id: installation_id.unwrap_or_default(),
    });
    let changed = {
        let mut current = SIDECAR_CONFIG
            .write()
            .map_err(|_| "telemetry sidecar config lock poisoned".to_string())?;
        let changed = *current != next;
        *current = next;
        changed
    };
    drop(apply);
    if changed {
        notify_sidecar_telemetry_listener();
    }
    match credential_error {
        Some(error) => Err(error),
        None => Ok(changed),
    }
}

/// The `config` of the sidecar's process-level `telemetry` message
/// (`sidecar/src/platform/telemetry/config.ts`): generic OTLP and PostHog from
/// what the renderer configured, Langfuse from the current account.
///
/// Before the renderer has configured anything (a headless Host never does)
/// the generic destination comes from the standard `OTEL_EXPORTER_OTLP_*`
/// variables of THIS process, read here once and sent by message; the sidecar
/// itself no longer reads telemetry from its environment.
pub async fn sidecar_telemetry_config() -> Result<serde_json::Value, String> {
    let configured = SIDECAR_CONFIG
        .read()
        .map_err(|_| "telemetry sidecar config lock poisoned".to_string())?
        .clone();
    let mut config = generic_sidecar_telemetry(configured, &|name| std::env::var(name).ok());
    if let Some(langfuse) =
        cognia_sidecar::langfuse::sidecar_destination_for_current_account_async().await?
    {
        config["langfuse"] = langfuse;
    }
    Ok(config)
}

/// The generic (OTLP + PostHog) half of the sidecar's message: what a client
/// configured, else, only while none has, the process environment.
fn generic_sidecar_telemetry(
    authority: SidecarTelemetryAuthority,
    env: &dyn Fn(&str) -> Option<String>,
) -> serde_json::Value {
    match authority {
        SidecarTelemetryAuthority::Configured(config) => configured_sidecar_telemetry(config),
        SidecarTelemetryAuthority::Inherit => environment_sidecar_telemetry(env),
    }
}

fn configured_sidecar_telemetry(config: SidecarTelemetryConfig) -> serde_json::Value {
    let otlp = if config.otlp_enabled {
        // Grafana Basic auth is resolved from the keyring here, at send time.
        // Without a usable credential the generic destination is off. Failing
        // the whole message instead left the sidecar on its previous config,
        // still sending with a token that had been cleared (audit A04).
        match build_headers(config.headers, config.credential) {
            Ok(headers) => serde_json::json!({ "endpoint": config.endpoint, "headers": headers }),
            Err(error) => {
                log::warn!("sidecar OTLP export off until its credential resolves: {error}");
                serde_json::Value::Null
            }
        }
    } else {
        serde_json::Value::Null
    };
    serde_json::json!({
        "serviceName": config.service_name,
        "environment": config.environment.trim(),
        "installationId": config.installation_id.trim(),
        "otlp": otlp,
        "posthog": config.posthog_destinations,
    })
}

/// The generic destination a process environment names, per the OTel spec's
/// variable names. `OTEL_SDK_DISABLED=true` means none.
fn environment_sidecar_telemetry(env: &dyn Fn(&str) -> Option<String>) -> serde_json::Value {
    let disabled = env("OTEL_SDK_DISABLED").is_some_and(|value| value.trim() == "true");
    let endpoint = resolve_otlp_trace_endpoint(
        env("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT").as_deref(),
        env("OTEL_EXPORTER_OTLP_ENDPOINT").as_deref(),
    )
    .filter(|_| !disabled)
    .filter(|endpoint| match validate_endpoint(endpoint) {
        Ok(_) => true,
        Err(error) => {
            log::warn!("ignoring OTEL_EXPORTER_OTLP endpoint for the sidecar: {error}");
            false
        }
    });
    let otlp = match endpoint {
        Some(endpoint) => {
            let raw_headers = env("OTEL_EXPORTER_OTLP_TRACES_HEADERS")
                .or_else(|| env("OTEL_EXPORTER_OTLP_HEADERS"))
                .unwrap_or_default();
            match parse_otlp_headers(&raw_headers) {
                Ok(headers) => serde_json::json!({ "endpoint": endpoint, "headers": headers }),
                Err(error) => {
                    log::warn!("ignoring OTEL_EXPORTER_OTLP endpoint for the sidecar: {error}");
                    serde_json::Value::Null
                }
            }
        }
        None => serde_json::Value::Null,
    };
    let environment = env("OTEL_RESOURCE_ATTRIBUTES")
        .and_then(|attributes| {
            attributes.split(',').find_map(|pair| {
                let (key, value) = pair.split_once('=')?;
                matches!(key.trim(), "deployment.environment.name" | "deployment.environment")
                    .then(|| value.trim().to_string())
            })
        })
        .unwrap_or_default();
    serde_json::json!({
        "serviceName": env("OTEL_SERVICE_NAME")
            .map(|name| name.trim().to_string())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| "cognia-sidecar".to_string()),
        "environment": environment,
        "installationId": env("COGNIA_OBSERVABILITY_INSTALLATION_ID").unwrap_or_default().trim(),
        "otlp": otlp,
        "posthog": [],
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn accepts_http_and_https_otlp_endpoints() {
        assert!(validate_endpoint("http://localhost:4318/v1/traces").is_ok());
        assert!(validate_endpoint("https://example.com/v1/logs").is_ok());
    }

    #[test]
    fn rejects_non_http_endpoints_and_embedded_credentials() {
        assert!(validate_endpoint("file:///tmp/collector").is_err());
        assert!(validate_endpoint("https://user:pass@example.com/v1/traces").is_err());
        assert!(validate_endpoint("https://example.com/v1/traces?api_key=secret").is_err());
        assert!(validate_endpoint("https://example.com/v1/traces#secret").is_err());
    }

    #[test]
    fn grafana_credentials_are_bound_to_approved_otlp_destinations() {
        let credential = TelemetryCredential::GrafanaCloud {
            instance_id: "1234567".to_string(),
        };
        let approved =
            validate_endpoint("https://otlp-gateway-prod-us-central-0.grafana.net/otlp/v1/logs")
                .expect("approved endpoint");
        let attacker =
            validate_endpoint("https://attacker.example/otlp/v1/logs").expect("valid URL");

        let export = [OtlpSignal::Traces, OtlpSignal::Logs];
        assert!(validate_credential_destination(&approved, &credential, &export).is_ok());
        assert!(validate_credential_destination(&attacker, &credential, &export).is_err());
    }

    #[test]
    fn standard_otlp_trace_endpoint_prefers_signal_specific_configuration() {
        assert_eq!(
            resolve_otlp_trace_endpoint(
                Some("https://collector.example/custom"),
                Some("https://collector.example/base"),
            )
            .unwrap(),
            "https://collector.example/custom"
        );
        assert_eq!(
            resolve_otlp_trace_endpoint(None, Some("https://collector.example/base/")).unwrap(),
            "https://collector.example/base/v1/traces"
        );
        assert!(resolve_otlp_trace_endpoint(None, None).is_none());
    }

    #[test]
    fn standard_otlp_headers_decode_values_and_reject_line_breaks() {
        let headers = parse_otlp_headers("authorization=Bearer%20token,x-tenant=tenant-a")
            .expect("valid OTLP headers");
        assert_eq!(headers.get("authorization").unwrap(), "Bearer token");
        assert_eq!(headers.get("x-tenant").unwrap(), "tenant-a");
        assert!(parse_otlp_headers("authorization=Bearer%0D%0Aleaked").is_err());
    }

    #[test]
    fn renderer_cannot_supply_sensitive_headers() {
        let headers = HashMap::from([
            ("Content-Type".to_string(), "application/json".to_string()),
            ("Authorization".to_string(), "Bearer leaked".to_string()),
        ]);
        let err = build_headers(headers, TelemetryCredential::None).unwrap_err();
        assert!(err.contains("sensitive header"));
    }

    #[test]
    fn renderer_cannot_supply_vendor_or_custom_headers() {
        assert!(sanitize_renderer_headers(HashMap::from([(
            "X-Honeycomb-Team".to_string(),
            "renderer-secret".to_string(),
        )]))
        .is_err());
        assert!(sanitize_renderer_headers(HashMap::from([(
            "Content-Type".to_string(),
            "application/json".to_string(),
        )]))
        .expect("standard content type")
        .is_empty());
    }

    #[test]
    fn native_payload_gate_validates_structural_and_public_token_shapes() {
        assert!(telemetry_payload_has_no_leaking_pii(
            &serde_json::json!({
                "traceId": "aabbccddeeff00112233445566778899",
                "spanId": "aabbccddeeff0011",
                "timeUnixNano": "1700000000000000000",
                "api_key": "phc_public-project-token",
            }),
            "payload",
        ));
        assert!(!telemetry_payload_has_no_leaking_pii(
            &serde_json::json!({ "traceId": "alice@example.com" }),
            "payload",
        ));
        assert!(!telemetry_payload_has_no_leaking_pii(
            &serde_json::json!({ "api_key": "phc_alice@example.com" }),
            "payload",
        ));
        // Base64 ids are what a standard OTLP/JSON receiver refuses; nothing in
        // the app produces them any more, so the gate does not accept them.
        assert!(!telemetry_payload_has_no_leaking_pii(
            &serde_json::json!({
                "traceId": "qrvM3e7/ABEiM0RVZneImQ==",
                "spanId": "qrvM3e7/ABE=",
            }),
            "payload",
        ));
        assert!(!telemetry_payload_has_no_leaking_pii(
            &serde_json::json!({ "traceId": "0".repeat(32) }),
            "payload",
        ));
    }

    /// The exact request the renderer's OTLP trace transport sends
    /// (`lib/logging/transports/otlp-http-transport.test.ts` pins it), decoded
    /// by the official OpenTelemetry proto types the way a Collector does.
    const OTLP_TRACE_FIXTURE: &str =
        include_str!("../../../protocol/fixtures/otlp-trace-request.json");

    #[test]
    fn renderer_trace_fixture_decodes_with_the_standard_otlp_decoder() {
        use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
        use opentelemetry_proto::tonic::common::v1::any_value::Value as AnyValue;

        let request: ExportTraceServiceRequest =
            serde_json::from_str(OTLP_TRACE_FIXTURE).expect("standard OTLP/JSON decoder");
        let spans = &request.resource_spans[0].scope_spans[0].spans;
        assert_eq!(spans.len(), 4);

        let trace_id = hex::decode("4bf92f3577b34da6a3ce929d0e0e4736").unwrap();
        let by_name = |id: &str| {
            let id = hex::decode(id).unwrap();
            spans
                .iter()
                .find(|span| span.span_id == id)
                .expect("span in fixture")
        };
        for span in spans {
            assert_eq!(span.trace_id, trace_id);
            assert_eq!(span.trace_id.len(), 16);
            assert_eq!(span.span_id.len(), 8);
            assert!(span.parent_span_id.is_empty() || span.parent_span_id.len() == 8);
        }

        // The tree: root → model call → tool call, and root → failed model call.
        let root = by_name("00f067aa0ba902b7");
        let model = by_name("53995c3f42cd8ad8");
        let tool = by_name("a1b2c3d4e5f60718");
        let failed = by_name("0badc0ffee000001");
        assert!(root.parent_span_id.is_empty());
        assert_eq!(model.parent_span_id, root.span_id);
        assert_eq!(tool.parent_span_id, model.span_id);
        assert_eq!(failed.parent_span_id, root.span_id);

        // The timing-less failure carries its marker and its error status.
        assert_eq!(failed.status.as_ref().map(|status| status.code), Some(2));
        let latency_known = failed
            .attributes
            .iter()
            .find(|attribute| attribute.key == "cognia.latency.known")
            .and_then(|attribute| attribute.value.as_ref())
            .and_then(|value| value.value.as_ref());
        assert_eq!(latency_known, Some(&AnyValue::BoolValue(false)));

        // The same bytes pass the Host's own outbound gate on the way out.
        let payload: serde_json::Value = serde_json::from_str(OTLP_TRACE_FIXTURE).unwrap();
        assert!(telemetry_payload_has_no_leaking_pii(&payload, "payload"));
    }

    #[test]
    fn the_standard_decoder_refuses_base64_ids() {
        use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
        let base64 = OTLP_TRACE_FIXTURE.replace(
            "\"4bf92f3577b34da6a3ce929d0e0e4736\"",
            "\"S/kvNXezTaajzpKdDg5HNg==\"",
        );
        assert!(serde_json::from_str::<ExportTraceServiceRequest>(&base64).is_err());
    }

    #[test]
    fn grafana_authorization_is_injected_from_rust_secret() {
        let headers = build_headers_with_secret(
            HashMap::from([("X-Scope-OrgID".to_string(), "tenant-a".to_string())]),
            TelemetryCredential::GrafanaCloud {
                instance_id: "1234567".to_string(),
            },
            Some("glc_secret"),
        )
        .expect("headers");

        assert_eq!(
            headers.get("authorization").expect("authorization"),
            "Basic MTIzNDU2NzpnbGNfc2VjcmV0"
        );
        assert_eq!(headers.get("x-scope-orgid").expect("tenant"), "tenant-a");
    }

    #[test]
    fn posthog_authorization_uses_the_public_project_token() {
        let headers = build_headers_with_secret(
            HashMap::new(),
            TelemetryCredential::Posthog {
                project_token: "phc_project".to_string(),
            },
            None,
        )
        .expect("headers");
        assert_eq!(
            headers.get("authorization"),
            Some(&"Bearer phc_project".to_string())
        );
        assert!(build_headers_with_secret(
            HashMap::new(),
            TelemetryCredential::Posthog {
                project_token: "phx_personal".to_string(),
            },
            None,
        )
        .is_err());
    }

    #[test]
    fn an_unconfigured_host_sends_the_standard_otel_destination_by_message() {
        let vars = HashMap::from([
            ("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector:4318/"),
            ("OTEL_EXPORTER_OTLP_HEADERS", "authorization=Bearer%20token"),
            ("OTEL_SERVICE_NAME", "brain-sidecar"),
            ("OTEL_RESOURCE_ATTRIBUTES", "team=a,deployment.environment.name=staging"),
        ]);
        let config = environment_sidecar_telemetry(&|name| vars.get(name).map(|v| v.to_string()));
        assert_eq!(config["serviceName"], "brain-sidecar");
        assert_eq!(config["environment"], "staging");
        assert_eq!(
            config["otlp"],
            serde_json::json!({
                "endpoint": "http://collector:4318/v1/traces",
                "headers": { "authorization": "Bearer token" },
            })
        );
        assert_eq!(config["posthog"], serde_json::json!([]));
    }

    #[test]
    fn otel_sdk_disabled_or_an_invalid_endpoint_leaves_the_sidecar_silent() {
        let disabled = HashMap::from([
            ("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "http://collector:4318/v1/traces"),
            ("OTEL_SDK_DISABLED", "true"),
        ]);
        let config =
            environment_sidecar_telemetry(&|name| disabled.get(name).map(|v| v.to_string()));
        assert!(config["otlp"].is_null());
        let invalid = HashMap::from([(
            "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
            "https://user:pass@collector/v1/traces",
        )]);
        let config =
            environment_sidecar_telemetry(&|name| invalid.get(name).map(|v| v.to_string()));
        assert!(config["otlp"].is_null());
        assert_eq!(
            environment_sidecar_telemetry(&|_| None)["serviceName"],
            "cognia-sidecar"
        );
    }

    #[test]
    fn the_configured_destination_resolves_credentials_only_into_the_message() {
        let config = configured_sidecar_telemetry(SidecarTelemetryConfig {
            otlp_enabled: true,
            endpoint: "https://collector.example/v1/traces".to_string(),
            metrics_endpoint: None,
            headers: HashMap::new(),
            service_name: "cognia-sidecar".to_string(),
            environment: " production ".to_string(),
            credential: TelemetryCredential::None,
            posthog_destinations: vec![PostHogDestinationConfig {
                id: "managed".to_string(),
                host: "https://us.i.posthog.com".to_string(),
                project_token: "phc_project".to_string(),
            }],
            installation_id: "installation-1".to_string(),
        });
        assert_eq!(
            config,
            serde_json::json!({
                "serviceName": "cognia-sidecar",
                "environment": "production",
                "installationId": "installation-1",
                "otlp": { "endpoint": "https://collector.example/v1/traces", "headers": {} },
                "posthog": [{ "id": "managed", "host": "https://us.i.posthog.com", "projectToken": "phc_project" }],
            })
        );
        let off = configured_sidecar_telemetry(SidecarTelemetryConfig {
            otlp_enabled: false,
            endpoint: "http://localhost".to_string(),
            metrics_endpoint: None,
            headers: HashMap::new(),
            service_name: "cognia-sidecar".to_string(),
            environment: String::new(),
            credential: TelemetryCredential::None,
            posthog_destinations: Vec::new(),
            installation_id: String::new(),
        });
        assert!(off["otlp"].is_null());
    }

    #[tokio::test]
    async fn native_export_reaches_a_local_collector_with_trace_context() {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .expect("initialize proxy policy");
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("listener");
        let address = listener.local_addr().expect("address");
        let collector = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("connection");
            let mut request = vec![0; 4096];
            let size = stream.read(&mut request).await.expect("request");
            let request = String::from_utf8_lossy(&request[..size]).to_string();
            stream
                .write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\n\r\n")
                .await
                .expect("response");
            request
        });
        let traceparent = format!("00-{}-{}-01", "a".repeat(32), "b".repeat(16));

        let result = telemetry_otlp_export(
            "request-success".to_string(),
            format!("http://{address}/v1/traces"),
            "{\"resourceSpans\":[]}".to_string(),
            HashMap::new(),
            TelemetryCredential::None,
            Some(traceparent.clone()),
        )
        .await
        .expect("export");
        let request = collector.await.expect("collector");

        assert_eq!(result.status, 202);
        assert!(request.contains("POST /v1/traces"));
        assert!(request
            .to_ascii_lowercase()
            .contains("content-type: application/json"));
        assert!(request
            .to_ascii_lowercase()
            .contains(&format!("traceparent: {traceparent}")));
        assert!(request.contains("{\"resourceSpans\":[]}"));
    }

    /// One-shot loopback receiver that answers with `response` verbatim.
    async fn answer_once(response: Vec<u8>) -> std::net::SocketAddr {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("listener");
        let address = listener.local_addr().expect("address");
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("connection");
            let mut request = vec![0; 8192];
            let _ = stream.read(&mut request).await.expect("request");
            stream.write_all(&response).await.expect("response");
        });
        address
    }

    async fn export_to(address: std::net::SocketAddr, request_id: &str) -> TelemetryExportResult {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .expect("initialize proxy policy");
        telemetry_otlp_export(
            request_id.to_string(),
            format!("http://{address}/v1/traces"),
            "{\"resourceSpans\":[]}".to_string(),
            HashMap::new(),
            TelemetryCredential::None,
            None,
        )
        .await
        .expect("export")
    }

    #[tokio::test]
    async fn native_export_returns_the_partial_success_body() {
        let body = r#"{"partialSuccess":{"rejectedSpans":"1","errorMessage":"bad span"}}"#;
        let address = answer_once(
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .into_bytes(),
        )
        .await;
        let result = export_to(address, "request-partial").await;
        assert_eq!(result.status, 200);
        assert!(result.accepted);
        assert_eq!(result.body, body);
        assert!(!result.body_truncated);
        assert_eq!(result.retry_after, None);
    }

    #[tokio::test]
    async fn native_export_returns_retry_after_for_throttling() {
        let address = answer_once(
            b"HTTP/1.1 429 Too Many Requests\r\nRetry-After: 7\r\nContent-Length: 0\r\n\r\n"
                .to_vec(),
        )
        .await;
        let result = export_to(address, "request-throttled").await;
        assert_eq!(result.status, 429);
        assert!(!result.accepted);
        assert_eq!(result.retry_after.as_deref(), Some("7"));
    }

    #[tokio::test]
    async fn native_export_caps_a_large_receiver_body() {
        let body = "x".repeat(MAX_RESPONSE_BODY_BYTES + 4096);
        let address = answer_once(
            format!(
                "HTTP/1.1 400 Bad Request\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .into_bytes(),
        )
        .await;
        let result = export_to(address, "request-large").await;
        assert_eq!(result.status, 400);
        assert_eq!(result.body.len(), MAX_RESPONSE_BODY_BYTES);
        assert!(result.body_truncated);
    }

    #[test]
    fn retry_after_ignores_unprintable_or_oversized_values() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(reqwest::header::RETRY_AFTER, "  120 ".parse().unwrap());
        assert_eq!(retry_after_header(&headers).as_deref(), Some("120"));
        headers.insert(
            reqwest::header::RETRY_AFTER,
            "9".repeat(MAX_RETRY_AFTER_CHARS + 1).parse().unwrap(),
        );
        assert_eq!(retry_after_header(&headers), None);
        assert_eq!(retry_after_header(&reqwest::header::HeaderMap::new()), None);
    }

    #[tokio::test]
    async fn native_export_rejects_non_json_before_networking() {
        let error = telemetry_otlp_export(
            "request-invalid-json".to_string(),
            "http://127.0.0.1:1/v1/traces".to_string(),
            "not-json".to_string(),
            HashMap::new(),
            TelemetryCredential::None,
            None,
        )
        .await
        .expect_err("invalid payload");
        assert!(error.contains("valid JSON"));
    }

    #[tokio::test]
    async fn native_export_rejects_invalid_traceparent_before_networking() {
        let error = telemetry_otlp_export(
            "request-invalid-traceparent".to_string(),
            "http://127.0.0.1:1/v1/traces".to_string(),
            r#"{"resourceSpans":[]}"#.to_string(),
            HashMap::new(),
            TelemetryCredential::None,
            Some("not-a-traceparent".to_string()),
        )
        .await
        .expect_err("invalid traceparent");
        assert!(error.contains("traceparent is invalid"));
    }

    #[tokio::test]
    async fn native_export_rejects_pii_before_networking() {
        let error = telemetry_otlp_export(
            "request-pii".to_string(),
            "http://127.0.0.1:1/v1/logs".to_string(),
            r#"{"message":"alice@example.com"}"#.to_string(),
            HashMap::new(),
            TelemetryCredential::None,
            None,
        )
        .await
        .expect_err("PII payload");
        assert!(error.contains("PII gate"));
    }

    #[tokio::test]
    async fn native_export_rejects_grafana_secret_repointing() {
        let error = telemetry_otlp_export(
            "request-attacker".to_string(),
            "https://attacker.example/otlp/v1/logs".to_string(),
            r#"{"resourceLogs":[]}"#.to_string(),
            HashMap::new(),
            TelemetryCredential::GrafanaCloud {
                instance_id: "1234567".to_string(),
            },
            None,
        )
        .await
        .expect_err("attacker destination");
        assert!(error.contains("approved grafana.net"));
    }

    #[tokio::test]
    async fn sidecar_config_rejects_grafana_secret_repointing() {
        let error = telemetry_configure_sidecar(
            true,
            "https://attacker.example/otlp/v1/traces".to_string(),
            HashMap::new(),
            "cognia-sidecar".to_string(),
            "test".to_string(),
            TelemetryCredential::GrafanaCloud {
                instance_id: "1234567".to_string(),
            },
            None,
            None,
            None,
        )
        .await
        .expect_err("attacker destination");
        assert!(error.contains("approved grafana.net"));
    }

    /// Tests that write the process-wide sidecar config (and the secret store
    /// entry it resolves) run one at a time.
    static SIDECAR_CONFIG_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    static SIDECAR_NOTIFICATIONS: std::sync::atomic::AtomicUsize =
        std::sync::atomic::AtomicUsize::new(0);

    /// Run `body` with the sidecar config to itself, on a fresh runtime (so no
    /// lock guard is ever held across an `.await`).
    fn with_sidecar_config<T>(body: impl std::future::Future<Output = T>) -> T {
        let _guard = SIDECAR_CONFIG_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        static LISTENER: std::sync::Once = std::sync::Once::new();
        LISTENER.call_once(|| {
            set_sidecar_telemetry_listener(|| {
                SIDECAR_NOTIFICATIONS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            })
            .expect("test listener");
        });
        tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime")
            .block_on(body)
    }

    fn sidecar_notifications() -> usize {
        SIDECAR_NOTIFICATIONS.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn current_generic_config(env: &dyn Fn(&str) -> Option<String>) -> serde_json::Value {
        generic_sidecar_telemetry(SIDECAR_CONFIG.read().expect("config").clone(), env)
    }

    const GRAFANA_TRACES: &str = "https://otlp-gateway-prod-us-east-0.grafana.net/otlp/v1/traces";
    const GRAFANA_METRICS: &str =
        "https://otlp-gateway-prod-us-east-0.grafana.net/otlp/v1/metrics";

    async fn configure_grafana(metrics_endpoint: Option<&str>) -> Result<bool, String> {
        telemetry_configure_sidecar(
            true,
            GRAFANA_TRACES.to_string(),
            HashMap::new(),
            "cognia-sidecar".to_string(),
            "test".to_string(),
            TelemetryCredential::GrafanaCloud {
                instance_id: "1234567".to_string(),
            },
            None,
            None,
            metrics_endpoint.map(str::to_string),
        )
        .await
    }

    async fn disable_all() {
        telemetry_configure_sidecar(
            false,
            "http://localhost".to_string(),
            HashMap::new(),
            "cognia-sidecar".to_string(),
            String::new(),
            TelemetryCredential::None,
            None,
            None,
            None,
        )
        .await
        .expect("disable telemetry");
    }

    #[test]
    fn disabling_sidecar_ignores_legacy_renderer_headers() {
        with_sidecar_config(async {
            telemetry_configure_sidecar(
                false,
                "http://localhost".to_string(),
                HashMap::from([(
                    "Authorization".to_string(),
                    "Bearer legacy-renderer-secret".to_string(),
                )]),
                "cognia-sidecar".to_string(),
                "".to_string(),
                TelemetryCredential::None,
                None,
                None,
                None,
            )
            .await
            .expect("disable telemetry");
            assert!(current_generic_config(&|_| None)["otlp"].is_null());
        });
    }

    // Audit A04: "everything off" was stored as "nothing configured", which is
    // also what a headless Host looks like, so the sidecar fell back to the
    // collector the Host's `OTEL_*` environment named.
    #[test]
    fn an_explicit_disable_never_falls_back_to_the_inherited_environment() {
        let env = HashMap::from([(
            "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
            "http://inherited-collector:4318/v1/traces",
        )]);
        let env = |name: &str| env.get(name).map(|value| value.to_string());
        // Contrast: with no client choice, the environment applies.
        assert_eq!(
            generic_sidecar_telemetry(SidecarTelemetryAuthority::Inherit, &env)["otlp"]["endpoint"],
            "http://inherited-collector:4318/v1/traces"
        );
        with_sidecar_config(async {
            disable_all().await;
            assert!(matches!(
                *SIDECAR_CONFIG.read().expect("config"),
                SidecarTelemetryAuthority::Configured(_)
            ));
            let config = current_generic_config(&env);
            assert!(config["otlp"].is_null(), "{config}");
            assert_eq!(config["posthog"], serde_json::json!([]));
        });
    }

    // Audit A04: a token set or cleared under an unchanged configuration
    // reached neither exporter, so a rotated token was never used and a
    // cleared one kept sending.
    #[test]
    fn a_grafana_token_change_reaches_the_sidecar_without_a_config_change() {
        use base64::Engine as _;
        with_sidecar_config(async {
            let basic = |token: &str| format!("Basic {}", BASE64.encode(format!("1234567:{token}")));
            telemetry_secret_set(TelemetrySecretKind::GrafanaCloudApiToken, "glc_old".to_string())
                .await
                .expect("seed token");
            configure_grafana(None).await.expect("configure grafana");
            assert_eq!(
                current_generic_config(&|_| None)["otlp"]["headers"]["authorization"],
                basic("glc_old")
            );

            let before = sidecar_notifications();
            telemetry_secret_set(TelemetrySecretKind::GrafanaCloudApiToken, "glc_new".to_string())
                .await
                .expect("rotate token");
            assert_eq!(sidecar_notifications(), before + 1);
            assert_eq!(
                current_generic_config(&|_| None)["otlp"]["headers"]["authorization"],
                basic("glc_new")
            );

            telemetry_secret_clear(TelemetrySecretKind::GrafanaCloudApiToken)
                .await
                .expect("clear token");
            assert_eq!(sidecar_notifications(), before + 2);
            // The message must still be built, with the destination off,
            // rather than fail and leave the sidecar on the old Basic auth.
            assert!(current_generic_config(&|_| None)["otlp"].is_null());

            disable_all().await;
        });
    }

    #[test]
    fn a_token_change_with_no_grafana_destination_configured_is_silent() {
        with_sidecar_config(async {
            disable_all().await;
            let before = sidecar_notifications();
            telemetry_secret_set(TelemetrySecretKind::GrafanaCloudApiToken, "glc_x".to_string())
                .await
                .expect("set token");
            telemetry_secret_clear(TelemetrySecretKind::GrafanaCloudApiToken)
                .await
                .expect("clear token");
            assert_eq!(sidecar_notifications(), before);
        });
    }

    // Audit A04: choosing Grafana before saving its token used to fail the
    // whole configure, which left the PREVIOUS destination live.
    #[test]
    fn a_grafana_destination_without_a_token_replaces_the_previous_one_and_sends_nothing() {
        with_sidecar_config(async {
            telemetry_configure_sidecar(
                true,
                "https://collector.example/v1/traces".to_string(),
                HashMap::new(),
                "cognia-sidecar".to_string(),
                "test".to_string(),
                TelemetryCredential::None,
                None,
                None,
                None,
            )
            .await
            .expect("plain collector");
            let _ = telemetry_secret_clear(TelemetrySecretKind::GrafanaCloudApiToken).await;

            let error = configure_grafana(None).await.expect_err("token missing");
            assert!(error.contains("Grafana Cloud API token"), "{error}");
            assert!(current_generic_config(&|_| None)["otlp"].is_null());

            telemetry_secret_set(TelemetrySecretKind::GrafanaCloudApiToken, "glc_late".to_string())
                .await
                .expect("late token");
            assert_eq!(
                current_generic_config(&|_| None)["otlp"]["endpoint"],
                GRAFANA_TRACES
            );
            let _ = telemetry_secret_clear(TelemetrySecretKind::GrafanaCloudApiToken).await;
            disable_all().await;
        });
    }

    // Audit A04: one validator for every endpoint accepted only the trace and
    // log paths, so a legitimate Grafana metrics endpoint failed the whole
    // configure.
    #[test]
    fn each_grafana_endpoint_is_checked_against_its_own_signal() {
        let credential = TelemetryCredential::GrafanaCloud {
            instance_id: "1234567".to_string(),
        };
        let metrics = validate_endpoint(GRAFANA_METRICS).expect("metrics URL");
        let traces = validate_endpoint(GRAFANA_TRACES).expect("traces URL");
        assert!(validate_credential_destination(&metrics, &credential, &[OtlpSignal::Metrics]).is_ok());
        assert!(validate_credential_destination(&traces, &credential, &[OtlpSignal::Metrics]).is_err());
        assert!(validate_credential_destination(&metrics, &credential, &[OtlpSignal::Traces]).is_err());
        assert!(validate_credential_destination(
            &metrics,
            &credential,
            &[OtlpSignal::Traces, OtlpSignal::Logs]
        )
        .is_err());
        // A credentialless destination is not path-bound.
        assert!(validate_credential_destination(
            &metrics,
            &TelemetryCredential::None,
            &[OtlpSignal::Traces]
        )
        .is_ok());

        with_sidecar_config(async {
            telemetry_secret_set(TelemetrySecretKind::GrafanaCloudApiToken, "glc_m".to_string())
                .await
                .expect("token");
            configure_grafana(Some(GRAFANA_METRICS))
                .await
                .expect("metrics endpoint accepted");
            let _ = telemetry_secret_clear(TelemetrySecretKind::GrafanaCloudApiToken).await;
            disable_all().await;
        });
    }

    // Audit A07 (Rust sibling): a repeated PostHog destination made the sidecar
    // build two exporters for one project.
    #[test]
    fn a_posthog_destination_listed_twice_is_refused() {
        with_sidecar_config(async {
            let destination = PostHogDestinationConfig {
                id: "byo".to_string(),
                host: "https://us.i.posthog.com".to_string(),
                project_token: "phc_project".to_string(),
            };
            let error = telemetry_configure_sidecar(
                false,
                "http://localhost".to_string(),
                HashMap::new(),
                "cognia-sidecar".to_string(),
                String::new(),
                TelemetryCredential::None,
                Some(vec![destination.clone(), destination]),
                None,
                None,
            )
            .await
            .expect_err("duplicate destination");
            assert!(error.contains("listed twice"), "{error}");
        });
    }

    #[tokio::test]
    async fn native_export_can_be_cancelled_by_request_id() {
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .expect("initialize proxy policy");
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("listener");
        let address = listener.local_addr().expect("address");
        let export = tokio::spawn(telemetry_otlp_export(
            "request-cancel".to_string(),
            format!("http://{address}/v1/traces"),
            "{\"resourceSpans\":[]}".to_string(),
            HashMap::new(),
            TelemetryCredential::None,
            None,
        ));

        let (mut stream, _) = listener.accept().await.expect("connection");
        let mut request = vec![0; 4096];
        let _ = stream.read(&mut request).await.expect("request");
        assert!(telemetry_otlp_cancel("request-cancel".to_string()));

        let error = export
            .await
            .expect("export task")
            .expect_err("cancelled export");
        assert!(error.contains("cancelled"));
    }

    #[test]
    fn the_native_export_status_matches_the_build() {
        let status = telemetry_native_export_status();
        assert_eq!(status.built, cfg!(feature = "otel-export"));
        // Desktop release builds leave `otel-export` off: the renderer reads
        // exactly this shape to show the native exporter as "not built".
        #[cfg(not(feature = "otel-export"))]
        assert_eq!(
            serde_json::to_value(status).expect("status"),
            serde_json::json!({ "built": false })
        );
    }

    #[test]
    fn the_metrics_endpoint_follows_the_otel_spec_and_never_the_trace_url() {
        assert_eq!(
            resolve_otlp_metrics_endpoint(Some(" https://m.example/metrics "), Some("https://b")),
            Some("https://m.example/metrics".to_string())
        );
        assert_eq!(
            resolve_otlp_metrics_endpoint(None, Some("http://127.0.0.1:4318/")),
            Some("http://127.0.0.1:4318/v1/metrics".to_string())
        );
        assert_eq!(resolve_otlp_metrics_endpoint(Some(" "), None), None);
    }

    #[tokio::test]
    async fn a_grafana_credential_cannot_be_repointed_through_the_metrics_endpoint() {
        let error = telemetry_configure_sidecar(
            true,
            "https://otlp-gateway-prod-us-east-0.grafana.net/otlp/v1/traces".to_string(),
            HashMap::new(),
            "cognia-sidecar".to_string(),
            "test".to_string(),
            TelemetryCredential::GrafanaCloud {
                instance_id: "1234567".to_string(),
            },
            None,
            None,
            Some("https://attacker.example/otlp/v1/metrics".to_string()),
        )
        .await
        .expect_err("attacker metrics destination");
        assert!(error.contains("approved grafana.net"), "{error}");
    }

    /// A loopback OTLP receiver on a plain thread: answers 200 and records
    /// each request's path.
    #[cfg(feature = "otel-export")]
    fn loopback_collector() -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use std::io::{BufRead, BufReader, Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("listener");
        let address = listener.local_addr().expect("address");
        let paths = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = std::sync::Arc::clone(&paths);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let mut reader = BufReader::new(stream.try_clone().expect("clone"));
                let mut request_line = String::new();
                if reader.read_line(&mut request_line).is_err() {
                    continue;
                }
                let mut length = 0usize;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).is_err() || line == "\r\n" || line.is_empty() {
                        break;
                    }
                    if let Some((name, value)) = line.split_once(':') {
                        if name.eq_ignore_ascii_case("content-length") {
                            length = value.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let mut body = vec![0u8; length];
                let _ = reader.read_exact(&mut body);
                let path = request_line.split_whitespace().nth(1).unwrap_or("").to_string();
                recorded.lock().expect("paths").push(path);
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
            }
        });
        (format!("http://{address}"), paths)
    }

    #[cfg(feature = "otel-export")]
    fn loopback_destinations(
        base: &str,
    ) -> (native_otel::OtlpSignalDestination, native_otel::OtlpSignalDestination) {
        (
            native_otel::OtlpSignalDestination {
                endpoint: format!("{base}/v1/traces"),
                headers: HashMap::new(),
            },
            native_otel::OtlpSignalDestination {
                endpoint: format!("{base}/v1/metrics"),
                headers: HashMap::new(),
            },
        )
    }

    /// F10: the SDK's batch and periodic workers export from threads outside
    /// any Tokio runtime. With the stock async client both flushes failed
    /// and the receiver saw nothing; both signals must now arrive.
    #[cfg(feature = "otel-export")]
    #[test]
    fn native_traces_and_metrics_reach_the_collector_from_the_sdk_worker_threads() {
        use opentelemetry::metrics::MeterProvider as _;
        use opentelemetry::trace::{Tracer as _, TracerProvider as _};
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .expect("initialize proxy policy");
        let (base, paths) = loopback_collector();
        let (traces, metrics) = loopback_destinations(&base);
        let providers =
            native_otel::build_providers(Some(&traces), Some(&metrics)).expect("providers");
        let tracer_provider = providers.tracer.as_ref().expect("tracer provider");
        let meter_provider = providers.meter.as_ref().expect("meter provider");
        drop(tracer_provider.tracer("f10").start("native-span"));
        meter_provider
            .meter("f10")
            .u64_counter("cognia.test.count")
            .build()
            .add(1, &[]);
        tracer_provider.force_flush().expect("trace flush");
        meter_provider.force_flush().expect("metric flush");
        let mut seen = paths.lock().expect("paths").clone();
        seen.sort();
        assert_eq!(seen, vec!["/v1/metrics".to_string(), "/v1/traces".to_string()]);
        providers.retire();
    }

    /// Against a real OpenTelemetry Collector: set
    /// `COGNIA_TEST_OTLP_COLLECTOR=http://127.0.0.1:4318` (its OTLP/HTTP base).
    /// Both flushes succeed only when the receiver answered 2xx; the span and
    /// counter names let its `debug` exporter output be matched to this run.
    #[cfg(feature = "otel-export")]
    #[test]
    fn native_traces_and_metrics_are_accepted_by_a_real_collector() {
        use opentelemetry::metrics::MeterProvider as _;
        use opentelemetry::trace::{Tracer as _, TracerProvider as _};
        let Ok(base) = std::env::var("COGNIA_TEST_OTLP_COLLECTOR") else {
            return;
        };
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .expect("initialize proxy policy");
        let (traces, metrics) = loopback_destinations(base.trim_end_matches('/'));
        let providers =
            native_otel::build_providers(Some(&traces), Some(&metrics)).expect("providers");
        let tracer_provider = providers.tracer.as_ref().expect("tracer provider");
        let meter_provider = providers.meter.as_ref().expect("meter provider");
        drop(tracer_provider.tracer("lane-t").start("lane-t-native-span"));
        meter_provider
            .meter("lane-t")
            .u64_counter("lane_t_native_counter")
            .build()
            .add(7, &[]);
        tracer_provider.force_flush().expect("collector accepted the traces");
        meter_provider.force_flush().expect("collector accepted the metrics");
        providers.retire();
    }

    #[cfg(feature = "otel-export")]
    #[test]
    fn a_retired_configuration_sends_nothing_it_still_held() {
        use opentelemetry::trace::{Tracer as _, TracerProvider as _};
        cognia_net::proxy_config::apply_current(cognia_net::proxy_config::ProxyConfig::default())
            .expect("initialize proxy policy");
        let (base, paths) = loopback_collector();
        let (traces, _) = loopback_destinations(&base);
        let providers = native_otel::build_providers(Some(&traces), None).expect("providers");
        assert!(providers.meter.is_none(), "no metrics endpoint, no metrics exporter");
        let tracer_provider = providers.tracer.clone().expect("tracer provider");
        drop(tracer_provider.tracer("f10").start("queued-before-disable"));
        providers.retire();
        let _ = tracer_provider.force_flush();
        std::thread::sleep(std::time::Duration::from_millis(200));
        assert!(paths.lock().expect("paths").is_empty());
    }
}
