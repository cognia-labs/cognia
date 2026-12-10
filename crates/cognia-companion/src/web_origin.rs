//! Exact browser-origin policy shared by HTTP preflights and WS upgrades.

use std::collections::BTreeSet;
use std::sync::Arc;

use parking_lot::RwLock;

use axum::{
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};

const ALLOWED_ORIGINS_ENV: &str = "COGNIA_ALLOWED_WEB_ORIGINS";
const ALLOW_PRIVATE_NETWORK_ENV: &str = "COGNIA_ALLOW_PRIVATE_NETWORK";
const ALLOWED_METHODS: &str = "GET, POST, PUT, DELETE, OPTIONS";
/// `traceparent` is the caller's W3C trace context: `remote_execution` parents
/// its span on it (validated there), so a browser client can join the trace.
const ALLOWED_HEADERS: &str =
    "authorization, dpop, content-type, accept, idempotency-key, traceparent";

/// The request headers a cross-origin caller may send, as a preflight answers
/// them. The device token answer lists them too (`allowedRequestHeaders`), so
/// a browser or desktop WebView client learns before it sends one whether
/// this Host's preflight would refuse it: a Host built before a header joined
/// the list does not name it, and the client leaves it off.
pub fn allowed_request_headers() -> Vec<&'static str> {
    ALLOWED_HEADERS.split(", ").collect()
}
const VARY: &str = "Origin, Access-Control-Request-Method, Access-Control-Request-Headers";

#[derive(Clone, Debug, Default)]
pub struct WebOriginPolicy {
    /// `COGNIA_ALLOWED_WEB_ORIGINS`: fixed for the life of the process.
    env_origins: BTreeSet<String>,
    /// `COGNIA_ALLOW_PRIVATE_NETWORK`, or a listener opted into explicitly
    /// (`--browser-listener-port`).
    env_private_network: bool,
    /// The saved browser-access config's half. Shared with every clone of the
    /// policy the router holds, so a save reaches the running listener: a
    /// removed origin is refused on its next request, not after a restart.
    saved: Arc<RwLock<SavedOrigins>>,
}

#[derive(Debug, Default)]
struct SavedOrigins {
    origins: BTreeSet<String>,
    /// The saved config turns the plaintext listener on, which is what carries
    /// the Private Network Access opt-in (see [`WebOriginPolicy::from_env_and_config`]).
    listener_enabled: bool,
}

impl SavedOrigins {
    fn from_config(config: &super::browser_access::BrowserAccessConfig) -> Self {
        Self {
            origins: config.allowed_origins.iter().cloned().collect(),
            listener_enabled: config.listener_enabled(),
        }
    }
}

/// The policy the running browser listener enforces, so a saved change can
/// reach it ([`apply_saved_config`]). `None` while no listener runs.
static LIVE_POLICY: once_cell::sync::Lazy<RwLock<Option<WebOriginPolicy>>> =
    once_cell::sync::Lazy::new(|| RwLock::new(None));

/// Make `policy` the one a saved browser-access change updates. Called with
/// the policy a browser listener is spawned with; `None` when it stops.
pub fn install_live(policy: Option<&WebOriginPolicy>) {
    *LIVE_POLICY.write() = policy.cloned();
}

/// Apply a just-saved browser-access config to the running listener's policy,
/// and answer the origins it no longer allows — the ones whose live
/// connections the caller has to close. An origin the environment still allows
/// is not among them. Empty when no listener runs.
pub fn apply_saved_config(config: &super::browser_access::BrowserAccessConfig) -> Vec<String> {
    match LIVE_POLICY.read().as_ref() {
        Some(policy) => policy.apply_saved(config),
        None => Vec::new(),
    }
}

/// The cross-origin browser `Origin` header on a WebSocket upgrade, if any.
/// Native clients send no `Origin`, and same-origin upgrades are not governed
/// by the Browser Access allowlist.
pub(crate) fn cross_origin_header(headers: &HeaderMap) -> Option<String> {
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())?;
    if request_origin(headers).as_deref() == Some(origin) {
        return None;
    }
    Some(origin.to_owned())
}

/// Whether `origin` is still permitted by the running listener's live origin
/// policy. Returns `true` for native/same-origin sockets (`None`) or when no
/// browser-access policy is installed.
pub(crate) fn allows_live_origin(origin: Option<&str>) -> bool {
    let Some(origin) = origin else { return true };
    LIVE_POLICY
        .read()
        .as_ref()
        .is_none_or(|policy| policy.allows_origin(origin))
}

/// Whether a broadcast closure notification requires closing a WebSocket opened
/// from cross-origin `origin` (B08).
pub(crate) fn origin_closure_triggered(
    received: Result<crate::standing::SocketClosure, tokio::sync::broadcast::error::RecvError>,
    origin: Option<&str>,
) -> bool {
    match received {
        Ok(closure) => closure.closes_origin(origin),
        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => !allows_live_origin(origin),
        Err(tokio::sync::broadcast::error::RecvError::Closed) => false,
    }
}

impl WebOriginPolicy {
    pub fn from_env() -> Self {
        Self::from_values(
            std::env::var(ALLOWED_ORIGINS_ENV).ok().as_deref(),
            std::env::var(ALLOW_PRIVATE_NETWORK_ENV).ok().as_deref(),
        )
    }

    /// Union of the environment policy and the desktop's saved browser-access
    /// origins.
    ///
    /// The env vars are how a headless deployment (compose, k8s, `dev:headless`)
    /// is configured; the saved config is how the *desktop app* is, because a
    /// GUI-launched app inherits no shell environment and therefore could never
    /// be configured by env alone. Both feed one allowlist so a Host answers the
    /// same set of origins regardless of which surface named them.
    ///
    /// Loopback is a private-network destination as far as Chrome's PNA check
    /// is concerned, so an explicitly configured browser origin carries the
    /// opt-in with it while the saved config turns the listener on, or the
    /// preflight it triggers would 403.
    pub fn from_env_and_config(config: &super::browser_access::BrowserAccessConfig) -> Self {
        let policy = Self::from_env();
        *policy.saved.write() = SavedOrigins::from_config(config);
        policy
    }

    /// Replace the saved half with `config`, and answer the origins this
    /// policy allowed before and no longer does. Every clone shares the saved
    /// half, so the running router sees the change on its next request.
    pub fn apply_saved(&self, config: &super::browser_access::BrowserAccessConfig) -> Vec<String> {
        let next = SavedOrigins::from_config(config);
        let mut saved = self.saved.write();
        let removed = saved
            .origins
            .iter()
            .filter(|origin| !next.origins.contains(*origin) && !self.env_origins.contains(*origin))
            .cloned()
            .collect();
        *saved = next;
        removed
    }

    /// Turn on Private Network Access for this policy.
    ///
    /// A browser classifies `127.0.0.1` as a *private* destination, so a page
    /// on `http://localhost:3000` sends a PNA preflight before it may reach the
    /// plaintext loopback listener. [`Self::from_env_and_config`] carries it
    /// for the desktop whenever the saved config turns that listener on. The
    /// headless binary has no such config — its listener is opted into by
    /// `--browser-listener-port` — so it carries the same opt-in explicitly.
    /// Without it every cross-origin request to the browser plane dies in its
    /// preflight with `private_network_access_forbidden`.
    pub fn allowing_private_network(mut self) -> Self {
        self.env_private_network = true;
        self
    }

    /// Whether a Private Network Access preflight may be answered.
    pub fn allow_private_network(&self) -> bool {
        self.env_private_network || self.saved.read().listener_enabled
    }

    /// Whether any browser origin is allowed at all.
    ///
    /// A listener bound with an empty allowlist answers `403
    /// web_origin_forbidden` to every request carrying an `Origin` header —
    /// which is every request a browser makes. Callers that bind the browser
    /// plane check this first so the misconfiguration surfaces at startup
    /// instead of as an unexplained failure inside a tab.
    pub fn allows_any_origin(&self) -> bool {
        !self.env_origins.is_empty() || !self.saved.read().origins.is_empty()
    }

    /// Whether `origin` is on this policy's allowlist right now.
    pub fn allows_origin(&self, origin: &str) -> bool {
        self.env_origins.contains(origin) || self.saved.read().origins.contains(origin)
    }

    fn from_values(origins: Option<&str>, allow_private_network: Option<&str>) -> Self {
        let env_origins = origins
            .into_iter()
            .flat_map(|raw| raw.split(','))
            .filter_map(normalize_allowed_origin)
            .collect();
        let env_private_network = allow_private_network.is_some_and(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes"
            )
        });
        Self {
            env_origins,
            env_private_network,
            saved: Arc::default(),
        }
    }

    fn evaluate(&self, headers: &HeaderMap) -> OriginDecision {
        let Some(origin) = headers
            .get(header::ORIGIN)
            .and_then(|value| value.to_str().ok())
        else {
            return OriginDecision::Native;
        };
        if request_origin(headers).as_deref() == Some(origin) {
            return OriginDecision::SameOrigin;
        }
        if self.allows_origin(origin) {
            return OriginDecision::AllowedCrossOrigin(origin.to_string());
        }
        OriginDecision::Denied
    }
}

#[derive(Debug, Eq, PartialEq)]
enum OriginDecision {
    Native,
    SameOrigin,
    AllowedCrossOrigin(String),
    Denied,
}

pub async fn enforce(
    State(policy): State<WebOriginPolicy>,
    request: Request,
    next: Next,
) -> Response {
    let workflow_embed_token = request.uri().path().starts_with("/api/apps/")
        && request.uri().path().ends_with("/embed-token");
    let decision = if workflow_embed_token {
        // This branch does not consult the allowlist: an embed is admitted on
        // the shape of the origin it presents, and *which* embed origins a
        // release accepts is the release policy's answer, not this layer's.
        // Which is exactly why it takes the web-only rule and not the browser
        // plane's union — the union would hand `/api/apps/*/embed-token` to
        // every extension the user happens to have installed.
        request
            .headers()
            .get(header::ORIGIN)
            .and_then(|value| value.to_str().ok())
            .and_then(super::extension_origin::normalize_web_origin)
            .map(OriginDecision::AllowedCrossOrigin)
            .unwrap_or(OriginDecision::Denied)
    } else {
        policy.evaluate(request.headers())
    };
    if decision == OriginDecision::Denied {
        return super::api::public_error_response(
            StatusCode::FORBIDDEN,
            "web_origin_forbidden",
            "the browser Origin is not allowed for this Host",
            false,
            serde_json::json!({}),
        );
    }

    let is_preflight = request.method() == Method::OPTIONS
        && request
            .headers()
            .contains_key("access-control-request-method");
    if is_preflight {
        if !preflight_is_valid(request.headers()) {
            return super::api::public_error_response(
                StatusCode::FORBIDDEN,
                "cors_preflight_forbidden",
                "the requested browser method or headers are not allowed",
                false,
                serde_json::json!({}),
            );
        }
        let asks_private_network = request
            .headers()
            .get("access-control-request-private-network")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.eq_ignore_ascii_case("true"));
        if asks_private_network
            && (!policy.allow_private_network()
                || !matches!(decision, OriginDecision::AllowedCrossOrigin(_)))
        {
            return super::api::public_error_response(
                StatusCode::FORBIDDEN,
                "private_network_access_forbidden",
                "Private Network Access is not enabled for this Origin",
                false,
                serde_json::json!({}),
            );
        }
        let mut response = StatusCode::NO_CONTENT.into_response();
        apply_cors_headers(response.headers_mut(), &decision);
        response.headers_mut().insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static(ALLOWED_METHODS),
        );
        response.headers_mut().insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static(ALLOWED_HEADERS),
        );
        response.headers_mut().insert(
            header::ACCESS_CONTROL_MAX_AGE,
            HeaderValue::from_static("600"),
        );
        if asks_private_network {
            response.headers_mut().insert(
                "access-control-allow-private-network",
                HeaderValue::from_static("true"),
            );
        }
        return response;
    }

    let mut response = next.run(request).await;
    apply_cors_headers(response.headers_mut(), &decision);
    response
}

/// `https://…`, or `http://` on a loopback host. The transport predicate every
/// operator-supplied base URL in the companion is held to: a plaintext origin
/// is only ever acceptable when the bytes never leave the machine.
///
/// Shared with `lark_entry`'s `COGNIA_LARK_*` base validation so the two cannot
/// drift on what counts as loopback (`localhost`, `127.0.0.0/8`, `::1`).
pub(crate) fn is_secure_or_loopback(url: &url::Url) -> bool {
    if url.scheme() == "https" {
        return true;
    }
    if url.scheme() != "http" {
        return false;
    }
    match url.host() {
        Some(url::Host::Domain(host)) => host == "localhost",
        Some(url::Host::Ipv4(address)) => address.is_loopback(),
        Some(url::Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    }
}

/// Normalize one allowlist entry, or `None` when it cannot be an origin.
///
/// Shares `extension_origin`'s rule with the saved config's own normalizer so
/// `COGNIA_ALLOWED_WEB_ORIGINS` and Settings admit exactly the same set.
fn normalize_allowed_origin(raw: &str) -> Option<String> {
    super::extension_origin::normalize_browser_plane_origin(raw)
}

/// The origin this request was addressed to, canonicalized the way an
/// allowlist entry is.
///
/// `evaluate` compares this to the `Origin` header by string equality, so
/// formatting `{scheme}://{host}` by hand walks into the trap the entry
/// canonicalization exists to close: a proxy sending `Host: brain.example:443`,
/// a mixed-case `Host`, or an IDN host in its unicode form each produce a
/// string no browser will ever send. The request is then not recognized as
/// same-origin and answers 403 unless the operator happened to allowlist it
/// too.
///
/// A host the transport predicate does not admit (plaintext off loopback) keeps
/// its raw form rather than being dropped: this function reports what the
/// request was addressed to, and narrowing which deployments are allowed is
/// `WebOriginPolicy`'s decision, not a side effect of a comparison.
fn request_origin(headers: &HeaderMap) -> Option<String> {
    let scheme = headers
        .get("x-forwarded-proto")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("https");
    let host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(header::HOST))?
        .to_str()
        .ok()?;
    let raw = format!("{scheme}://{host}");
    Some(super::extension_origin::normalize_web_origin(&raw).unwrap_or(raw))
}

fn preflight_is_valid(headers: &HeaderMap) -> bool {
    let method = headers
        .get("access-control-request-method")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_ascii_uppercase();
    if !matches!(method.as_str(), "GET" | "POST" | "PUT" | "DELETE") {
        return false;
    }
    let allowed = ALLOWED_HEADERS.split(", ").collect::<BTreeSet<_>>();
    headers
        .get("access-control-request-headers")
        .and_then(|value| value.to_str().ok())
        .map(|raw| {
            raw.split(',')
                .map(|value| value.trim().to_ascii_lowercase())
                .all(|value| allowed.contains(value.as_str()))
        })
        .unwrap_or(true)
}

fn apply_cors_headers(headers: &mut HeaderMap, decision: &OriginDecision) {
    headers.insert(header::VARY, HeaderValue::from_static(VARY));
    if let OriginDecision::AllowedCrossOrigin(origin) = decision {
        if let Ok(value) = HeaderValue::from_str(origin) {
            headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, value);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, routing::get, Router};
    use tower::ServiceExt as _;

    fn headers(origin: Option<&str>, host: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_str(host).unwrap());
        if let Some(origin) = origin {
            headers.insert(header::ORIGIN, HeaderValue::from_str(origin).unwrap());
        }
        headers
    }

    #[test]
    fn defaults_allow_same_origin_and_native_but_deny_cross_origin() {
        let policy = WebOriginPolicy::default();
        assert_eq!(
            policy.evaluate(&headers(None, "brain.example")),
            OriginDecision::Native
        );
        assert_eq!(
            policy.evaluate(&headers(Some("https://brain.example"), "brain.example")),
            OriginDecision::SameOrigin
        );
        assert_eq!(
            policy.evaluate(&headers(Some("https://web.example"), "brain.example")),
            OriginDecision::Denied
        );
    }

    #[test]
    fn same_origin_survives_a_host_header_the_browser_spells_differently() {
        // `evaluate` compares the Host-derived origin to `Origin` by string
        // equality, so the Host side has to be canonicalized too. Each of these
        // is the same origin the browser is on; each used to miss the
        // same-origin path and 403 on a policy with no allowlist.
        let policy = WebOriginPolicy::default();
        for host in ["brain.example:443", "Brain.Example", "BRAIN.EXAMPLE:443"] {
            assert_eq!(
                policy.evaluate(&headers(Some("https://brain.example"), host)),
                OriginDecision::SameOrigin,
                "Host: {host} should still read as same-origin"
            );
        }
        // A non-default port is part of the origin and must still have to match.
        assert_eq!(
            policy.evaluate(&headers(
                Some("https://brain.example"),
                "brain.example:8443"
            )),
            OriginDecision::Denied
        );
    }

    #[test]
    fn allowlist_accepts_only_exact_https_origins() {
        let policy = WebOriginPolicy::from_values(
            Some("https://web.example, http://insecure.example, https://bad.example/path"),
            None,
        );
        assert_eq!(
            policy.evaluate(&headers(Some("https://web.example"), "brain.example")),
            OriginDecision::AllowedCrossOrigin("https://web.example".into())
        );
        assert_eq!(
            policy.evaluate(&headers(Some("https://web.example.evil"), "brain.example")),
            OriginDecision::Denied
        );
    }

    #[test]
    fn secure_or_loopback_admits_https_and_only_loopback_http() {
        for secure in [
            "https://web.example",
            "https://web.example:8443",
            "http://localhost:3000",
            "http://127.0.0.1:27890",
            "http://[::1]:27890",
        ] {
            assert!(
                is_secure_or_loopback(&url::Url::parse(secure).unwrap()),
                "{secure} should be accepted"
            );
        }
        for insecure in [
            "http://web.example",
            // `localhost.evil.example` must not pass as loopback by suffix.
            "http://localhost.evil.example",
            "http://10.0.0.1",
            "ftp://web.example",
            "file:///etc/passwd",
        ] {
            assert!(
                !is_secure_or_loopback(&url::Url::parse(insecure).unwrap()),
                "{insecure} should be rejected"
            );
        }
    }

    #[test]
    fn config_origins_join_the_env_allowlist_and_carry_pna() {
        use super::super::browser_access::BrowserAccessConfig;
        std::env::set_var(ALLOWED_ORIGINS_ENV, "https://web.example");
        let policy = WebOriginPolicy::from_env_and_config(
            &BrowserAccessConfig {
                enabled: true,
                allowed_origins: vec!["http://localhost:3000".into()],
                port: 27891,
            }
            .sanitized()
            .unwrap(),
        );
        std::env::remove_var(ALLOWED_ORIGINS_ENV);
        assert_eq!(
            policy.evaluate(&headers(Some("http://localhost:3000"), "127.0.0.1:27891")),
            OriginDecision::AllowedCrossOrigin("http://localhost:3000".into())
        );
        assert_eq!(
            policy.evaluate(&headers(Some("https://web.example"), "127.0.0.1:27891")),
            OriginDecision::AllowedCrossOrigin("https://web.example".into())
        );
        assert!(policy.allow_private_network());
    }

    #[test]
    fn the_headless_browser_listener_opt_in_carries_pna_without_a_saved_config() {
        // `cognia-server --browser-listener-port` has no BrowserAccessConfig to
        // read, so it must reach the same policy the desktop derives from one:
        // env origins plus Private Network Access.
        let policy = WebOriginPolicy::from_values(Some("http://localhost:3000"), None)
            .allowing_private_network();
        assert!(policy.allow_private_network());
        assert_eq!(
            policy.evaluate(&headers(Some("http://localhost:3000"), "127.0.0.1:27891")),
            OriginDecision::AllowedCrossOrigin("http://localhost:3000".into())
        );
    }

    #[test]
    fn an_empty_allowlist_is_visible_to_the_caller_that_would_bind_the_listener() {
        // The listener would still bind and still answer — with 403
        // web_origin_forbidden to every request a browser makes. Callers check
        // this so the misconfiguration surfaces at startup, not in a tab.
        assert!(!WebOriginPolicy::from_values(None, None).allows_any_origin());
        assert!(!WebOriginPolicy::from_values(Some("   "), None).allows_any_origin());
        assert!(
            WebOriginPolicy::from_values(Some("http://localhost:3000"), None).allows_any_origin()
        );
    }

    #[test]
    fn a_disabled_browser_access_config_grants_nothing() {
        use super::super::browser_access::BrowserAccessConfig;
        let policy = WebOriginPolicy::from_env_and_config(
            &BrowserAccessConfig {
                enabled: false,
                allowed_origins: vec!["http://localhost:3000".into()],
                port: 27891,
            }
            .sanitized()
            .unwrap(),
        );
        // The origin is remembered for the next enable, so it is still allowed
        // on the HTTPS plane — but nothing turns PNA on behind the user's back.
        assert!(!policy.allow_private_network());
    }

    /// B08: a save reaches the policy the running router holds. A removed
    /// origin is refused on its next request and reported for its live
    /// connections to be closed; one the environment still allows is neither.
    #[test]
    fn a_saved_origin_removal_reaches_the_running_policy() {
        use super::super::browser_access::BrowserAccessConfig;
        let config = |origins: &[&str]| {
            BrowserAccessConfig {
                enabled: true,
                allowed_origins: origins.iter().map(|origin| origin.to_string()).collect(),
                port: 27891,
            }
            .sanitized()
            .unwrap()
        };
        let policy = WebOriginPolicy::from_values(Some("https://web.example"), None);
        *policy.saved.write() = SavedOrigins::from_config(&config(&[
            "http://localhost:3000",
            "http://127.0.0.1:3000",
            "https://web.example",
        ]));
        // What the router holds: a clone taken before the save.
        let router = policy.clone();
        let request = |origin: &str| router.evaluate(&headers(Some(origin), "127.0.0.1:27891"));
        assert_eq!(
            request("http://localhost:3000"),
            OriginDecision::AllowedCrossOrigin("http://localhost:3000".into())
        );

        let removed = policy.apply_saved(&config(&["http://127.0.0.1:3000"]));
        assert_eq!(removed, vec!["http://localhost:3000".to_string()]);
        assert_eq!(request("http://localhost:3000"), OriginDecision::Denied);
        assert_eq!(
            request("http://127.0.0.1:3000"),
            OriginDecision::AllowedCrossOrigin("http://127.0.0.1:3000".into())
        );
        // Still on the environment's list: allowed, and not reported.
        assert_eq!(
            request("https://web.example"),
            OriginDecision::AllowedCrossOrigin("https://web.example".into())
        );
        assert!(router.allow_private_network());

        // Switching browser access off withdraws the listener's PNA opt-in.
        let off = BrowserAccessConfig {
            enabled: false,
            allowed_origins: vec!["http://127.0.0.1:3000".into()],
            port: 27891,
        }
        .sanitized()
        .unwrap();
        assert!(policy.apply_saved(&off).is_empty());
        assert!(!router.allow_private_network());
    }

    #[test]
    fn pna_is_disabled_unless_explicitly_enabled() {
        assert!(
            !WebOriginPolicy::from_values(Some("https://web.example"), None).allow_private_network()
        );
        assert!(
            WebOriginPolicy::from_values(Some("https://web.example"), Some("true"))
                .allow_private_network()
        );
    }

    #[test]
    fn the_advertised_headers_are_the_ones_a_preflight_allows() {
        let advertised = allowed_request_headers();
        assert!(advertised.contains(&"traceparent"));
        let mut preflight = HeaderMap::new();
        preflight.insert(
            "access-control-request-method",
            HeaderValue::from_static("POST"),
        );
        let requested = advertised.join(", ");
        preflight.insert(
            "access-control-request-headers",
            HeaderValue::from_str(&requested).unwrap(),
        );
        assert!(preflight_is_valid(&preflight));
        for header in &advertised {
            assert_eq!(header.to_ascii_lowercase(), *header);
            assert_eq!(header.trim(), *header);
        }
    }

    #[test]
    fn preflight_rejects_unlisted_methods_and_headers() {
        let mut valid = HeaderMap::new();
        valid.insert(
            "access-control-request-method",
            HeaderValue::from_static("POST"),
        );
        valid.insert(
            "access-control-request-headers",
            HeaderValue::from_static("content-type, dpop, authorization"),
        );
        assert!(preflight_is_valid(&valid));
        // The trace context a browser client sends with an RPC (F06).
        valid.insert(
            "access-control-request-headers",
            HeaderValue::from_static("content-type, idempotency-key, traceparent"),
        );
        assert!(preflight_is_valid(&valid));
        valid.insert(
            "access-control-request-headers",
            HeaderValue::from_static("x-unsafe"),
        );
        assert!(!preflight_is_valid(&valid));
    }

    fn test_router(policy: WebOriginPolicy) -> Router {
        Router::new()
            .route(
                "/ws/events",
                get(|| async { StatusCode::SWITCHING_PROTOCOLS }),
            )
            .route(
                "/api/apps/review/embed-token",
                get(|| async { StatusCode::OK }),
            )
            .layer(axum::middleware::from_fn_with_state(policy, enforce))
    }

    #[tokio::test]
    async fn embed_token_defers_an_exact_secure_origin_to_the_release_policy() {
        let response = test_router(WebOriginPolicy::default())
            .oneshot(
                Request::builder()
                    .uri("/api/apps/review/embed-token")
                    .header(header::HOST, "brain.example")
                    .header(header::ORIGIN, "https://embed.example")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
            "https://embed.example"
        );

        let insecure = test_router(WebOriginPolicy::default())
            .oneshot(
                Request::builder()
                    .uri("/api/apps/review/embed-token")
                    .header(header::HOST, "brain.example")
                    .header(header::ORIGIN, "http://embed.example")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(insecure.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn embed_token_refuses_an_extension_origin() {
        // The embed-token branch admits whatever the request presents, without
        // an allowlist. It therefore takes the web-only rule: the browser
        // plane's union would hand this route to every extension installed in
        // the user's browser, which no release policy ever asked for.
        let response = test_router(WebOriginPolicy::default())
            .oneshot(
                Request::builder()
                    .uri("/api/apps/review/embed-token")
                    .header(header::HOST, "brain.example")
                    .header(
                        header::ORIGIN,
                        "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn an_allowlisted_extension_origin_still_reaches_the_browser_plane() {
        // The narrowing above is scoped to the embed-token branch: the
        // allowlist path is still the union, or the Browser Companion could
        // not talk to the Host at all.
        let policy = WebOriginPolicy::from_values(
            Some("chrome-extension://abcdefghijklmnopabcdefghijklmnop"),
            None,
        );
        let response = test_router(policy)
            .oneshot(
                Request::builder()
                    .uri("/ws/events")
                    .header(header::HOST, "brain.example")
                    .header(
                        header::ORIGIN,
                        "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
                    )
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::SWITCHING_PROTOCOLS);
        assert_eq!(
            response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
            "chrome-extension://abcdefghijklmnopabcdefghijklmnop"
        );
    }

    #[tokio::test]
    async fn preflight_echoes_only_the_exact_allowed_origin_without_credentials() {
        let response = test_router(WebOriginPolicy::from_values(
            Some("https://web.example"),
            Some("false"),
        ))
        .oneshot(
            Request::builder()
                .method(Method::OPTIONS)
                .uri("/ws/events")
                .header(header::HOST, "brain.example")
                .header(header::ORIGIN, "https://web.example")
                .header("access-control-request-method", "GET")
                .header("access-control-request-headers", "authorization, dpop")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        assert_eq!(
            response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
            "https://web.example"
        );
        assert!(!response
            .headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_CREDENTIALS));
        assert_eq!(response.headers()[header::VARY], VARY);
    }

    #[tokio::test]
    async fn preflight_accepts_explicit_loopback_http_origins() {
        for origin in [
            "http://localhost:3000",
            "http://127.0.0.1:3000",
            "http://[::1]:3000",
        ] {
            let response = test_router(WebOriginPolicy::from_values(Some(origin), Some("false")))
                .oneshot(
                    Request::builder()
                        .method(Method::OPTIONS)
                        .uri("/ws/events")
                        .header(header::HOST, "127.0.0.1:27890")
                        .header(header::ORIGIN, origin)
                        .header("access-control-request-method", "GET")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();

            assert_eq!(response.status(), StatusCode::NO_CONTENT, "{origin}");
            assert_eq!(
                response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
                origin,
                "{origin}"
            );
        }
    }

    #[tokio::test]
    async fn preflight_rejects_an_explicit_non_loopback_http_origin() {
        let response = test_router(WebOriginPolicy::from_values(
            Some("http://web.example"),
            Some("false"),
        ))
        .oneshot(
            Request::builder()
                .method(Method::OPTIONS)
                .uri("/ws/events")
                .header(header::HOST, "127.0.0.1:27890")
                .header(header::ORIGIN, "http://web.example")
                .header("access-control-request-method", "GET")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(!response
            .headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
    }

    #[tokio::test]
    async fn browser_ws_origin_is_checked_but_originless_native_is_allowed() {
        let router = test_router(WebOriginPolicy::default());
        let denied = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/ws/events")
                    .header(header::HOST, "brain.example")
                    .header(header::ORIGIN, "https://evil.example")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);
        let native = router
            .oneshot(
                Request::builder()
                    .uri("/ws/events")
                    .header(header::HOST, "brain.example")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(native.status(), StatusCode::SWITCHING_PROTOCOLS);
    }

    #[tokio::test]
    async fn pna_requires_both_an_allowlisted_origin_and_explicit_opt_in() {
        for (enabled, expected) in [
            ("false", StatusCode::FORBIDDEN),
            ("true", StatusCode::NO_CONTENT),
        ] {
            let response = test_router(WebOriginPolicy::from_values(
                Some("https://web.example"),
                Some(enabled),
            ))
            .oneshot(
                Request::builder()
                    .method(Method::OPTIONS)
                    .uri("/ws/events")
                    .header(header::HOST, "192.168.1.20")
                    .header(header::ORIGIN, "https://web.example")
                    .header("access-control-request-method", "GET")
                    .header("access-control-request-private-network", "true")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
            assert_eq!(response.status(), expected);
            assert_eq!(
                response
                    .headers()
                    .get("access-control-allow-private-network")
                    .is_some(),
                enabled == "true"
            );
        }
    }

    static LIVE_POLICY_TEST_LOCK: once_cell::sync::Lazy<parking_lot::Mutex<()>> =
        once_cell::sync::Lazy::new(|| parking_lot::Mutex::new(()));

    struct LivePolicyTestGuard<'a> {
        _lock: parking_lot::MutexGuard<'a, ()>,
    }

    impl<'a> LivePolicyTestGuard<'a> {
        fn lock() -> Self {
            let guard = LIVE_POLICY_TEST_LOCK.lock();
            install_live(None);
            Self { _lock: guard }
        }
    }

    impl Drop for LivePolicyTestGuard<'_> {
        fn drop(&mut self) {
            install_live(None);
        }
    }

    #[test]
    fn cross_origin_header_and_closure_match_removed_origins() {
        let _policy_guard = LivePolicyTestGuard::lock();
        let mut cross = HeaderMap::new();
        cross.insert(header::HOST, HeaderValue::from_static("127.0.0.1:4319"));
        cross.insert(header::ORIGIN, HeaderValue::from_static("http://localhost:3000"));
        assert_eq!(
            cross_origin_header(&cross).as_deref(),
            Some("http://localhost:3000")
        );

        let mut same = HeaderMap::new();
        same.insert(header::HOST, HeaderValue::from_static("app.example.com"));
        same.insert(header::ORIGIN, HeaderValue::from_static("https://app.example.com"));
        assert_eq!(cross_origin_header(&same), None);

        let mut same_http = HeaderMap::new();
        same_http.insert(header::HOST, HeaderValue::from_static("localhost:3000"));
        same_http.insert("x-forwarded-proto", HeaderValue::from_static("http"));
        same_http.insert(header::ORIGIN, HeaderValue::from_static("http://localhost:3000"));
        assert_eq!(cross_origin_header(&same_http), None);

        let native = HeaderMap::new();
        assert_eq!(cross_origin_header(&native), None);

        assert!(origin_closure_triggered(
            Ok(crate::standing::SocketClosure::Origin(
                "http://localhost:3000".into()
            )),
            Some("http://localhost:3000")
        ));
        assert!(!origin_closure_triggered(
            Ok(crate::standing::SocketClosure::Origin(
                "http://localhost:3000".into()
            )),
            Some("http://localhost:3001")
        ));
        assert!(!origin_closure_triggered(
            Ok(crate::standing::SocketClosure::Origin(
                "http://localhost:3000".into()
            )),
            None
        ));

        let policy = WebOriginPolicy::from_env_and_config(
            &crate::browser_access::BrowserAccessConfig {
                enabled: true,
                port: 4319,
                allowed_origins: vec!["http://localhost:3000".into()],
            },
        );
        install_live(Some(&policy));
        assert!(allows_live_origin(Some("http://localhost:3000")));
        let removed = apply_saved_config(&crate::browser_access::BrowserAccessConfig {
            enabled: true,
            port: 4319,
            allowed_origins: vec!["http://localhost:3001".into()],
        });
        assert_eq!(removed, vec!["http://localhost:3000".to_string()]);
        assert!(!allows_live_origin(Some("http://localhost:3000")));
        assert!(origin_closure_triggered(
            Err(tokio::sync::broadcast::error::RecvError::Lagged(4)),
            Some("http://localhost:3000")
        ));
        assert!(!origin_closure_triggered(
            Err(tokio::sync::broadcast::error::RecvError::Lagged(4)),
            Some("http://localhost:3001")
        ));
        install_live(None);
    }

    #[tokio::test]
    async fn f15_preflight_and_cross_origin_post_allow_traceparent_header() {
        let policy = WebOriginPolicy::from_env_and_config(
            &crate::browser_access::BrowserAccessConfig {
                enabled: true,
                port: 4319,
                allowed_origins: vec!["http://localhost:3000".into()],
            },
        );
        let app = Router::new()
            .route(
                "/api/_rpc/session_list",
                axum::routing::post(|| async { StatusCode::OK }),
            )
            .layer(axum::middleware::from_fn_with_state(policy, enforce));

        let preflight = Request::builder()
            .method(Method::OPTIONS)
            .uri("/api/_rpc/session_list")
            .header(header::ORIGIN, "http://localhost:3000")
            .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
            .header(
                header::ACCESS_CONTROL_REQUEST_HEADERS,
                "authorization, dpop, idempotency-key, traceparent",
            )
            .body(Body::empty())
            .unwrap();
        let preflight_res = app.clone().oneshot(preflight).await.unwrap();
        assert_eq!(preflight_res.status(), StatusCode::NO_CONTENT);
        let allow_headers = preflight_res
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_HEADERS)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        assert!(
            allow_headers.contains("traceparent"),
            "expected traceparent in allow-headers: {allow_headers}"
        );

        let actual = Request::builder()
            .method(Method::POST)
            .uri("/api/_rpc/session_list")
            .header(header::ORIGIN, "http://localhost:3000")
            .header(
                "traceparent",
                "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
            )
            .body(Body::empty())
            .unwrap();
        let actual_res = app.oneshot(actual).await.unwrap();
        assert_eq!(actual_res.status(), StatusCode::OK);
    }
}
