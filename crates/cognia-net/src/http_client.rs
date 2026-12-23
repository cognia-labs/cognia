//! Outbound HTTP client for platform connectors and the plugin runtime's
//! `network:fetch` bridge.
//!
//! Wraps `reqwest::Client` with a 30-second default timeout and a simple
//! per-host token-bucket rate limiter (hand-rolled with `Arc<Mutex<...>>`
//! to avoid pulling in extra tower layers). The `connectors_http_request`
//! Tauri command in `cognia-connectors` wraps [`http_request`]; this module
//! moved here (ADR-0196) so the plugin runtime reaches it without linking the
//! connectors crate and its Matrix E2EE stack.
//!
//! # SSRF trust model
//!
//! `connectors_http_request` is a general-purpose HTTP proxy, but only the
//! FIRST-PARTY renderer (connector adapters in `lib/connectors/`) can invoke
//! connector commands. First-party connectors can reach explicitly configured
//! local services. Plugin requests go through [`http_request_checked`] with a
//! per-plugin policy and a bounded collector. Neither can use the link-local
//! metadata endpoint.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use reqwest::Client;

use reqwest::Method;
use serde::{Deserialize, Serialize};

use crate::proxy_config;

pub const DEFAULT_HTTP_TIMEOUT_MS: u64 = 30_000;
pub const MAX_HTTP_TIMEOUT_MS: u64 = 120_000;
/// Maximum decoded text returned by plugin fetch and upload operations.
pub const MAX_PLUGIN_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

/// A platform HTTP request, as the renderer sends it through
/// `connectors_http_request` or a plugin through `network:fetch`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpRequest {
    pub url: String,
    pub method: String,
    pub headers: Option<HashMap<String, String>>,
    pub body: Option<String>,
    pub timeout_ms: Option<u64>,
    /// Opt-in for user-configured self-hosted endpoints. Defaults to strict
    /// platform trust; callers must never enable this implicitly.
    pub allow_invalid_certificates: Option<bool>,
}

impl HttpRequest {
    pub fn validated_method(&self) -> Result<Method, String> {
        match self.method.trim().to_ascii_uppercase().as_str() {
            "GET" => Ok(Method::GET),
            "POST" => Ok(Method::POST),
            "PUT" => Ok(Method::PUT),
            "PATCH" => Ok(Method::PATCH),
            "DELETE" => Ok(Method::DELETE),
            "HEAD" => Ok(Method::HEAD),
            "OPTIONS" => Ok(Method::OPTIONS),
            "PROPFIND" => Method::from_bytes(b"PROPFIND")
                .map_err(|error| format!("invalid PROPFIND method: {error}")),
            "MKCOL" => Method::from_bytes(b"MKCOL")
                .map_err(|error| format!("invalid MKCOL method: {error}")),
            _ => Err(format!(
                "unsupported HTTP method: {}",
                safe_http_method_label(&self.method)
            )),
        }
    }

    pub fn timeout_duration(&self) -> Duration {
        let timeout_ms = self
            .timeout_ms
            .unwrap_or(DEFAULT_HTTP_TIMEOUT_MS)
            .clamp(1, MAX_HTTP_TIMEOUT_MS);
        Duration::from_millis(timeout_ms)
    }

    pub fn accept_invalid_certificates(&self) -> bool {
        self.allow_invalid_certificates.unwrap_or(false)
    }
}

fn safe_http_method_label(value: &str) -> String {
    let normalized: String = value
        .chars()
        .map(|ch| {
            if ch.is_control() || ch.is_whitespace() {
                ' '
            } else {
                ch
            }
        })
        .collect();
    let collapsed = normalized.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return "<empty>".to_string();
    }
    const MAX_METHOD_LABEL_CHARS: usize = 80;
    if collapsed.chars().count() <= MAX_METHOD_LABEL_CHARS {
        return collapsed;
    }
    let mut bounded: String = collapsed.chars().take(MAX_METHOD_LABEL_CHARS).collect();
    bounded.push_str("...");
    bounded
}

/// The HTTP response handed back to the caller.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: String,
}

// ---------------------------------------------------------------------------
// Simple token-bucket rate limiter (per host)
// ---------------------------------------------------------------------------

const DEFAULT_MAX_TOKENS: u32 = 30;
/// Sustained per-host request rate. 1 token/s starved chatty adapters
/// (Discord REST easily sustains >1 rps across channels); 5/s stays well
/// under every platform's own limits while preventing runaway loops.
const REFILL_TOKENS_PER_SEC: u32 = 5;

struct TokenBucket {
    tokens: u32,
    max_tokens: u32,
    last_refill: Instant,
}

impl TokenBucket {
    fn new(max_tokens: u32) -> Self {
        Self {
            tokens: max_tokens,
            max_tokens,
            last_refill: Instant::now(),
        }
    }

    fn is_full(&self) -> bool {
        let refilled = self.last_refill.elapsed().as_secs_f64() * f64::from(REFILL_TOKENS_PER_SEC);
        f64::from(self.tokens) + refilled >= f64::from(self.max_tokens)
    }

    /// Take one token, refilling at [`REFILL_TOKENS_PER_SEC`] first. On
    /// exhaustion returns `Err(retry_after)` — the time until the next token
    /// becomes available.
    fn try_acquire(&mut self) -> Result<(), Duration> {
        let elapsed = self.last_refill.elapsed();
        let refills = (elapsed.as_secs_f64() * f64::from(REFILL_TOKENS_PER_SEC)) as u32;
        if refills > 0 {
            self.tokens = (self.tokens + refills).min(self.max_tokens);
            // Advance only by the time the granted tokens account for, so the
            // fractional remainder keeps accumulating toward the next token.
            self.last_refill +=
                Duration::from_secs_f64(f64::from(refills) / f64::from(REFILL_TOKENS_PER_SEC));
        }
        if self.tokens > 0 {
            self.tokens -= 1;
            Ok(())
        } else {
            let since_refill = self.last_refill.elapsed();
            let per_token = Duration::from_secs_f64(1.0 / f64::from(REFILL_TOKENS_PER_SEC));
            Err(per_token.saturating_sub(since_refill))
        }
    }
}

/// Per-host rate-limit buckets.
static RATE_LIMITS: std::sync::OnceLock<Arc<Mutex<HashMap<String, TokenBucket>>>> =
    std::sync::OnceLock::new();

fn rate_limits() -> &'static Arc<Mutex<HashMap<String, TokenBucket>>> {
    RATE_LIMITS.get_or_init(|| Arc::new(Mutex::new(HashMap::new())))
}

/// Mock-server suites in dependent crates all target one loopback host, so a
/// whole test process shares a single per-host budget; they refill it here.
#[cfg(any(test, feature = "test-support"))]
pub fn reset_rate_limits_for_tests() {
    rate_limits()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clear();
}

/// Hosts tracked before a new one evicts the idle ones. Plugins and feeds can
/// name any number of hosts over the life of the process.
const IDLE_BUCKET_SWEEP: usize = 256;

fn check_rate_limit(host: &str) -> Result<(), Duration> {
    let mut map = rate_limits()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if map.len() >= IDLE_BUCKET_SWEEP && !map.contains_key(host) {
        // A bucket that refilled completely grants exactly what a new one
        // would, so forgetting it never loosens a host's limit.
        map.retain(|_, bucket| !bucket.is_full());
    }
    let bucket = map
        .entry(host.to_string())
        .or_insert_with(|| TokenBucket::new(DEFAULT_MAX_TOKENS));
    bucket.try_acquire()
}

// ---------------------------------------------------------------------------
// Public function
// ---------------------------------------------------------------------------

/// Execute a platform HTTP request. Returns a structured response or a string
/// error that the TS side can inspect.
pub async fn http_request(req: HttpRequest) -> Result<HttpResponse, String> {
    http_request_with_limit(req, None).await
}

/// Existing connector transport with an opt-in collector budget. Callers use
/// an explicit command so older hosts cannot silently ignore the budget.
pub async fn http_request_with_limit(
    req: HttpRequest,
    max_bytes: Option<usize>,
) -> Result<HttpResponse, String> {
    if max_bytes.is_some_and(|limit| limit == 0 || limit > 20 * 1024 * 1024) {
        return Err("invalid_response_byte_limit".into());
    }
    let parsed = url::Url::parse(&req.url).map_err(|e| format!("invalid URL: {e}"))?;
    admit_host(&parsed)?;

    let timeout = req.timeout_duration();
    let builder = Client::builder()
        .timeout(timeout)
        .danger_accept_invalid_certs(req.accept_invalid_certificates());
    let client =
        proxy_config::managed_client(builder, &req.url).map_err(|error| error.to_string())?;

    let method = req.validated_method()?;

    let mut builder = client.request(method, &req.url);

    if let Some(headers) = &req.headers {
        for (k, v) in headers {
            builder = builder.header(k.as_str(), v.as_str());
        }
    }

    if let Some(body) = req.body {
        builder = builder.body(body);
    }

    let resp = builder
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    read_response(resp, max_bytes).await
}

/// Like [`http_request`], but redirects are followed by hand: every hop passes
/// the link-local deny-list, the per-host rate limit and `authorize_hop`
/// (target URL and the method the hop will use) before it is contacted, and a
/// cross-origin hop drops every credential header and the `Referer` (see
/// [`crate::guarded_http::send_with_checked_redirects`]). For callers that hand
/// a caller-supplied credential header to a per-caller egress allowlist, such
/// as plugin `network:fetch`; [`http_request`] keeps reqwest's own redirects.
pub async fn http_request_checked<A>(
    req: HttpRequest,
    explicit_local: impl Fn(&url::Url) -> bool,
    authorize_hop: A,
) -> Result<HttpResponse, String>
where
    A: Fn(&url::Url, &str) -> Result<(), String>,
{
    let parsed = url::Url::parse(&req.url).map_err(|e| format!("invalid URL: {e}"))?;
    admit_host(&parsed)?;
    let timeout = req.timeout_duration();
    let accept_invalid = req.accept_invalid_certificates();
    let method = req.validated_method()?;

    proxy_config::ensure_crypto_provider();
    let mut builder = Client::new().request(method, parsed);
    if let Some(headers) = &req.headers {
        for (k, v) in headers {
            builder = builder.header(k.as_str(), v.as_str());
        }
    }
    if let Some(body) = req.body {
        builder = builder.body(body);
    }
    let request = builder
        .build()
        .map_err(|e| format!("request failed: {}", e.without_url()))?;

    let resp = crate::guarded_http::send_with_checked_redirects(
        request,
        |_| {
            Ok(Client::builder()
                .timeout(timeout)
                .danger_accept_invalid_certs(accept_invalid))
        },
        explicit_local,
        |next| {
            admit_host(next.url())?;
            authorize_hop(next.url(), next.method().as_str())
        },
    )
    .await?;
    read_response(resp, Some(MAX_PLUGIN_RESPONSE_BYTES)).await
}

/// Why [`admit_host`] refused a request.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub(crate) enum HostRefusal {
    #[error("requests to the link-local metadata endpoint (169.254.169.254) are not allowed")]
    MetadataEndpoint,
    #[error("rate limit exceeded for host: {host}; retry after ~{}ms", .retry_after.as_millis().max(1))]
    RateLimited { host: String, retry_after: Duration },
}

impl From<HostRefusal> for String {
    fn from(refusal: HostRefusal) -> Self {
        refusal.to_string()
    }
}

/// Cheap SSRF deny-list and per-host rate limit, applied to every host this
/// module contacts (the first URL and, in [`http_request_checked`], each hop).
/// See the module header for the trust model. Only the link-local metadata
/// endpoint is blocked; localhost must stay reachable (OneBot forward-WS, local
/// dev flows).
pub(crate) fn admit_host(url: &url::Url) -> Result<(), HostRefusal> {
    let host = url.host_str().unwrap_or("");
    if host == "169.254.169.254" {
        return Err(HostRefusal::MetadataEndpoint);
    }
    check_rate_limit(host).map_err(|retry_after| HostRefusal::RateLimited {
        host: host.to_string(),
        retry_after,
    })
}

async fn read_response(
    resp: reqwest::Response,
    max_bytes: Option<usize>,
) -> Result<HttpResponse, String> {
    let status = resp.status().as_u16();
    let headers: HashMap<String, String> = resp
        .headers()
        .iter()
        .filter_map(|(k, v)| {
            let key = k.as_str().to_string();
            let val = v.to_str().ok()?.to_string();
            Some((key, val))
        })
        .collect();

    let body = if let Some(limit) = max_bytes {
        let bytes = crate::http_download::read_bounded_response(resp, limit).await?;
        String::from_utf8_lossy(&bytes)
            .trim_start_matches('\u{feff}')
            .to_string()
    } else {
        resp.text()
            .await
            .map_err(|e| format!("failed to read response body: {e}"))?
    };

    Ok(HttpResponse {
        status,
        headers,
        body,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn checked_requests_authorize_each_hop_and_refuse_the_metadata_endpoint() {
        let _guard = crate::proxy_config::NETWORK_ENV_TEST.lock().await;
        crate::proxy_config::apply_current(crate::proxy_config::ProxyConfig::default()).unwrap();
        let server = wiremock::MockServer::start().await;
        wiremock::Mock::given(wiremock::matchers::path("/moved"))
            .respond_with(wiremock::ResponseTemplate::new(303).insert_header("Location", "/done"))
            .mount(&server)
            .await;
        wiremock::Mock::given(wiremock::matchers::path("/metadata"))
            .respond_with(
                wiremock::ResponseTemplate::new(302)
                    .insert_header("Location", "http://169.254.169.254/latest/meta-data"),
            )
            .mount(&server)
            .await;
        wiremock::Mock::given(wiremock::matchers::path("/done"))
            .respond_with(wiremock::ResponseTemplate::new(200).set_body_string("ok"))
            .mount(&server)
            .await;
        let request = |path: &str| HttpRequest {
            url: format!("{}{path}", server.uri()),
            method: "POST".into(),
            headers: Some(HashMap::from([("x-api-key".into(), "secret".into())])),
            body: Some("{}".into()),
            timeout_ms: None,
            allow_invalid_certificates: None,
        };
        let hops = std::sync::Mutex::new(Vec::new());
        let response = http_request_checked(
            request("/moved"),
            |url| crate::guarded_http::host_is_private(url.as_str()),
            |url, method| {
                hops.lock()
                    .unwrap()
                    .push((url.path().to_string(), method.to_string()));
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!((response.status, response.body.as_str()), (200, "ok"));
        assert_eq!(
            *hops.lock().unwrap(),
            vec![("/done".to_string(), "GET".to_string())]
        );

        let error = http_request_checked(
            request("/metadata"),
            |url| crate::guarded_http::host_is_private(url.as_str()),
            |_, _| panic!("the metadata hop must be refused before authorization"),
        )
        .await
        .unwrap_err();
        assert!(error.contains("169.254.169.254"));
        crate::proxy_config::reset_uninitialized();
    }

    #[tokio::test]
    async fn bounded_connector_body_preserves_utf8_and_rejects_declared_overflow() {
        let _guard = crate::proxy_config::NETWORK_ENV_TEST.lock().await;
        crate::proxy_config::apply_current(crate::proxy_config::ProxyConfig::default()).unwrap();
        let server = wiremock::MockServer::start().await;
        wiremock::Mock::given(wiremock::matchers::method("POST"))
            .respond_with(wiremock::ResponseTemplate::new(200).set_body_string("中文"))
            .mount(&server)
            .await;
        let req = HttpRequest {
            url: server.uri(),
            method: "POST".into(),
            headers: None,
            body: Some("{}".into()),
            timeout_ms: None,
            allow_invalid_certificates: None,
        };
        assert_eq!(
            http_request_with_limit(req.clone(), Some(6))
                .await
                .unwrap()
                .body,
            "中文"
        );
        assert_eq!(
            http_request_with_limit(req, Some(5)).await.unwrap_err(),
            "download_body_too_large"
        );
        crate::proxy_config::reset_uninitialized();
    }

    #[tokio::test]
    async fn bounded_connector_body_rejects_chunked_overflow_without_content_length() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let _guard = crate::proxy_config::NETWORK_ENV_TEST.lock().await;
        crate::proxy_config::apply_current(crate::proxy_config::ProxyConfig::default()).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            // A GET has no body: consume the whole request head, however the
            // client splits it across reads, before answering.
            let mut request = Vec::new();
            let mut chunk = [0_u8; 1024];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let read = stream.read(&mut chunk).await.unwrap();
                assert!(read > 0, "client closed before sending the request head");
                request.extend_from_slice(&chunk[..read]);
            }
            stream.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n7\r\npayload\r\n0\r\n\r\n").await.unwrap();
        });
        let req = HttpRequest {
            url: format!("http://{address}/"),
            method: "GET".into(),
            headers: None,
            body: None,
            timeout_ms: Some(2000),
            allow_invalid_certificates: None,
        };
        assert_eq!(
            http_request_with_limit(req, Some(4)).await.unwrap_err(),
            "download_body_too_large"
        );
        server.await.unwrap();
        crate::proxy_config::reset_uninitialized();
    }
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[test]
    fn bucket_starts_full_and_drains_to_exhaustion() {
        let mut bucket = TokenBucket::new(DEFAULT_MAX_TOKENS);
        for _ in 0..DEFAULT_MAX_TOKENS {
            assert!(bucket.try_acquire().is_ok());
        }
        // 31st acquire fails with a retry-after hint no larger than one
        // token period (200ms at 5 tokens/sec).
        let retry_after = bucket.try_acquire().unwrap_err();
        assert!(
            retry_after <= Duration::from_millis(200),
            "got {retry_after:?}"
        );
    }

    #[test]
    fn bucket_refills_five_tokens_per_second() {
        let mut bucket = TokenBucket::new(DEFAULT_MAX_TOKENS);
        for _ in 0..DEFAULT_MAX_TOKENS {
            bucket.try_acquire().unwrap();
        }
        assert!(bucket.try_acquire().is_err());

        // Simulate 1 second elapsed → exactly 5 tokens refill.
        bucket.last_refill -= Duration::from_secs(1);
        for _ in 0..5 {
            assert!(bucket.try_acquire().is_ok());
        }
        assert!(bucket.try_acquire().is_err(), "6th token must not exist");
    }

    #[test]
    fn idle_hosts_are_forgotten_and_limited_ones_are_kept() {
        let _guard = crate::proxy_config::NETWORK_ENV_TEST.blocking_lock();
        reset_rate_limits_for_tests();
        for _ in 0..DEFAULT_MAX_TOKENS {
            check_rate_limit("busy.example").unwrap();
        }
        assert!(check_rate_limit("busy.example").is_err());
        let idle_since = Instant::now() - Duration::from_secs(60);
        for index in 0..IDLE_BUCKET_SWEEP {
            check_rate_limit(&format!("idle-{index}.example")).unwrap();
        }
        for (host, bucket) in rate_limits().lock().unwrap().iter_mut() {
            if host.starts_with("idle-") {
                bucket.last_refill = idle_since;
            }
        }
        check_rate_limit("new.example").unwrap();
        assert!(rate_limits().lock().unwrap().len() <= 2);
        assert!(check_rate_limit("busy.example").is_err());
        reset_rate_limits_for_tests();
    }

    #[test]
    fn bucket_refill_caps_at_max() {
        let mut bucket = TokenBucket::new(DEFAULT_MAX_TOKENS);
        // A long idle period must not overfill past max_tokens.
        bucket.last_refill -= Duration::from_secs(3600);
        for _ in 0..DEFAULT_MAX_TOKENS {
            assert!(bucket.try_acquire().is_ok());
        }
        assert!(bucket.try_acquire().is_err());
    }

    #[test]
    fn bucket_preserves_fractional_refill_progress() {
        let mut bucket = TokenBucket::new(DEFAULT_MAX_TOKENS);
        for _ in 0..DEFAULT_MAX_TOKENS {
            bucket.try_acquire().unwrap();
        }
        // 300ms at 5 tokens/sec = 1.5 tokens → grant 1, keep the 0.5-token
        // (100ms) remainder: last_refill advances by only 200ms.
        let before = bucket.last_refill;
        bucket.last_refill -= Duration::from_millis(300);
        assert!(bucket.try_acquire().is_ok());
        let advanced = bucket.last_refill - (before - Duration::from_millis(300));
        assert_eq!(advanced, Duration::from_millis(200));
    }

    #[tokio::test]
    async fn metadata_endpoint_is_denied() {
        let err = http_request(HttpRequest {
            url: "http://169.254.169.254/latest/meta-data/".to_string(),
            method: "GET".to_string(),
            headers: None,
            body: None,
            timeout_ms: None,
            allow_invalid_certificates: None,
        })
        .await
        .unwrap_err();
        assert!(err.contains("169.254.169.254"), "got: {err}");
        assert!(err.contains("not allowed"), "got: {err}");
    }

    #[tokio::test]
    async fn get_request_returns_correct_body() {
        let _guard = crate::proxy_config::NETWORK_ENV_TEST.lock().await;
        crate::proxy_config::apply_current(crate::proxy_config::ProxyConfig::default()).unwrap();
        let mock_server = MockServer::start().await;

        Mock::given(method("GET"))
            .and(path("/ping"))
            .respond_with(ResponseTemplate::new(200).set_body_string("pong"))
            .mount(&mock_server)
            .await;

        let req = HttpRequest {
            url: format!("{}/ping", mock_server.uri()),
            method: "GET".to_string(),
            headers: None,
            body: None,
            timeout_ms: None,
            allow_invalid_certificates: None,
        };

        let resp = http_request(req).await.unwrap();
        assert_eq!(resp.status, 200);
        assert_eq!(resp.body, "pong");
        crate::proxy_config::reset_uninitialized();
    }

    #[tokio::test]
    async fn post_request_with_body() {
        let _guard = crate::proxy_config::NETWORK_ENV_TEST.lock().await;
        crate::proxy_config::apply_current(crate::proxy_config::ProxyConfig::default()).unwrap();
        let mock_server = MockServer::start().await;

        Mock::given(method("POST"))
            .and(path("/echo"))
            .respond_with(ResponseTemplate::new(201).set_body_string("created"))
            .mount(&mock_server)
            .await;

        let req = HttpRequest {
            url: format!("{}/echo", mock_server.uri()),
            method: "POST".to_string(),
            headers: None,
            body: Some(r#"{"key":"value"}"#.to_string()),
            timeout_ms: None,
            allow_invalid_certificates: None,
        };

        let resp = http_request(req).await.unwrap();
        assert_eq!(resp.status, 201);
        assert_eq!(resp.body, "created");
        crate::proxy_config::reset_uninitialized();
    }

    use reqwest::Method;

    fn request(method: &str, timeout_ms: Option<u64>) -> HttpRequest {
        HttpRequest {
            url: "https://example.com".to_string(),
            method: method.to_string(),
            headers: None,
            body: None,
            timeout_ms,
            allow_invalid_certificates: None,
        }
    }

    #[test]
    fn validated_method_accepts_contract_methods_case_insensitively() {
        assert_eq!(
            request("get", None).validated_method().unwrap(),
            Method::GET
        );
        assert_eq!(
            request("POST", None).validated_method().unwrap(),
            Method::POST
        );
        assert_eq!(
            request(" patch ", None).validated_method().unwrap(),
            Method::PATCH
        );
        assert_eq!(
            request("DELETE", None).validated_method().unwrap(),
            Method::DELETE
        );
    }

    #[test]
    fn validated_method_accepts_webdav_contract_methods() {
        assert_eq!(
            request("PROPFIND", None).validated_method().unwrap(),
            Method::from_bytes(b"PROPFIND").unwrap()
        );
        assert_eq!(
            request("mkcol", None).validated_method().unwrap(),
            Method::from_bytes(b"MKCOL").unwrap()
        );
        assert_eq!(
            request("HEAD", None).validated_method().unwrap(),
            Method::HEAD
        );
        assert_eq!(
            request("OPTIONS", None).validated_method().unwrap(),
            Method::OPTIONS
        );
    }

    #[test]
    fn validated_method_rejects_methods_outside_frontend_contract() {
        let err = request("TRACE\r\nX-Injected: 1", None)
            .validated_method()
            .unwrap_err();

        assert_eq!(err, "unsupported HTTP method: TRACE X-Injected: 1");
        assert!(!err.contains('\r'));
        assert!(!err.contains('\n'));
    }

    #[test]
    fn timeout_duration_defaults_and_bounds_untrusted_values() {
        assert_eq!(
            request("GET", None).timeout_duration(),
            Duration::from_millis(DEFAULT_HTTP_TIMEOUT_MS)
        );
        assert_eq!(
            request("GET", Some(0)).timeout_duration(),
            Duration::from_millis(1)
        );
        assert_eq!(
            request("GET", Some(MAX_HTTP_TIMEOUT_MS + 1)).timeout_duration(),
            Duration::from_millis(MAX_HTTP_TIMEOUT_MS)
        );
    }

    #[test]
    fn invalid_certificate_acceptance_is_explicit_and_defaults_off() {
        assert!(!request("GET", None).accept_invalid_certificates());

        let enabled: HttpRequest = serde_json::from_value(serde_json::json!({
            "url": "https://nas.example",
            "method": "GET",
            "allowInvalidCertificates": true
        }))
        .unwrap();
        assert!(enabled.accept_invalid_certificates());
    }
}
