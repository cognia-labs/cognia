//! DNS rebinding protection for the buffered and streaming desktop bridges.
//!
//! Direct connections use only the locally checked DNS answers. HTTP/SOCKS
//! proxies may resolve the destination remotely: local resolution is still
//! checked on every hop, but is only best effort on those routes. A proxy must
//! enforce its own destination policy to close that remote-resolution gap.

use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

use reqwest::header::{
    AUTHORIZATION, CONTENT_ENCODING, CONTENT_LANGUAGE, CONTENT_LENGTH, CONTENT_LOCATION,
    CONTENT_TYPE, COOKIE, HOST, LOCATION, PROXY_AUTHORIZATION, REFERER, TRANSFER_ENCODING,
};
use reqwest::{ClientBuilder, Method, Request, RequestBuilder, Response, StatusCode, Url};

use crate::proxy_config::PooledClient;

const PRIVATE_ADDRESS_PREFIX: &str = "refusing to fetch a private/loopback address";
const MAX_REDIRECTS: usize = 10;

pub const MAX_DOWNLOAD_BYTES: usize = 20 * 1024 * 1024;
/// Separate from the 64KiB profile bridge; never configurable by bridge JSON.
pub const MAX_PUBLIC_UPLOAD_BYTES: usize = 200_000_000;

/// Opt-in policy for public binary downloads. Callers own the origin grant;
/// every destination still passes DNS pinning and private-address rejection.
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DownloadPolicy {
    pub allowed_origins: Vec<String>,
    pub max_bytes: usize,
}

impl DownloadPolicy {
    pub fn validate(&self, target: &Url) -> Result<(), String> {
        if self.max_bytes == 0
            || self.max_bytes > MAX_DOWNLOAD_BYTES
            || self.allowed_origins.is_empty()
            || self.allowed_origins.len() > 32
        {
            return Err("download_policy_invalid".into());
        }
        let mut allowed = false;
        for origin in &self.allowed_origins {
            let parsed = Url::parse(origin).map_err(|_| "download_policy_invalid".to_string())?;
            if parsed.scheme() != "https"
                || parsed.host_str().is_none()
                || !parsed.username().is_empty()
                || parsed.password().is_some()
                || parsed.path() != "/"
                || parsed.query().is_some()
                || parsed.fragment().is_some()
            {
                return Err("download_policy_invalid".into());
            }
            allowed |= parsed.origin() == target.origin();
        }
        if target.scheme() != "https"
            || target.host_str().is_none()
            || !target.username().is_empty()
            || target.password().is_some()
            || !allowed
            || host_is_private(target.as_str())
        {
            return Err("download_destination_denied".into());
        }
        Ok(())
    }
}

/// Rust-only policy for an origin that explicitly delegates image delivery.
/// This does not expand the JSON DownloadPolicy used by bridge callers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PublicRedirects {
    None,
    SameOrigin,
    Delegated,
}

/// Which hops of a pinned request may be contacted.
#[derive(Clone, Copy)]
enum HopRule<'a> {
    Public(PublicRedirects),
    /// Only the origins this download was granted, on every hop.
    Download(&'a DownloadPolicy),
}

impl HopRule<'_> {
    fn check(self, target: &Url, initial: &url::Origin) -> Result<(), String> {
        match self {
            Self::Public(redirects) => validate_public_hop(target, initial, redirects),
            Self::Download(policy) => policy.validate(target),
        }
    }
}

fn validate_public_hop(
    target: &Url,
    initial: &url::Origin,
    redirects: PublicRedirects,
) -> Result<(), String> {
    if redirects == PublicRedirects::SameOrigin && target.origin() != *initial {
        return Err("public_redirect_denied".into());
    }
    DownloadPolicy {
        allowed_origins: vec![target.origin().ascii_serialization()],
        max_bytes: MAX_DOWNLOAD_BYTES,
    }
    .validate(target)
}

async fn resolve_public_host(url: Url, timeout: Duration) -> Result<CheckedHost, String> {
    let checked = resolve_before_timeout(&url, timeout, CheckedHost::resolve(&url))
        .await
        .map_err(|_| "public_destination_denied".to_string())?;
    if checked
        .addrs
        .iter()
        .any(|addr| crate::egress::is_forbidden_dest_ip(&addr.ip()))
    {
        return Err("public_destination_denied".into());
    }
    Ok(checked)
}

/// A small buffered request over direct DNS pinning or a checked-IP proxy
/// tunnel. Callers own body limits and a total deadline enclosing body reads.
/// Every hop re-evaluates proxy/bypass policy. Delegated hops discard ALL
/// original headers; same-origin policy is required for token-bearing paths.
pub async fn send_pinned_public<F>(
    request: RequestBuilder,
    redirects: PublicRedirects,
    make_builder: F,
    timeout: Duration,
) -> Result<Response, String>
where
    F: Fn(&str) -> Result<ClientBuilder, String>,
{
    let request = request.build().map_err(|_| "public_request_invalid")?;
    if request
        .body()
        .is_some_and(|body| body.as_bytes().is_none_or(|bytes| bytes.len() > 64 * 1024))
    {
        return Err("public_request_invalid".into());
    }
    tokio::time::timeout(
        timeout,
        send_pinned_with_policy(
            request,
            redirects,
            make_builder,
            |url| resolve_public_host(url, timeout),
            || crate::proxy_config::current().map_err(|_| "public_proxy_policy_failed".into()),
        ),
    )
    .await
    .map_err(|_| "public_request_timed_out".to_string())?
    .map_err(|_| "public_request_failed".to_string())
}

/// URL-free refusals [`send_pinned_public_with_redirect_limit`] reports as
/// themselves. Anything else collapses to `public_request_failed`.
const PUBLIC_POLICY_REFUSALS: [&str; 6] = [
    "public_destination_denied",
    "download_destination_denied",
    "download_policy_invalid",
    "public_redirect_denied",
    "public_redirect_invalid",
    "public_redirect_limit",
];

/// [`send_pinned_public`] for a GET whose redirect chain is capped below the
/// default ten (the value is clamped to that ceiling). Every hop still passes
/// the same HTTPS, DNS-pinning and private-address checks. Policy refusals
/// keep their URL-free codes so a caller can tell "refused" from "failed";
/// every other failure stays `public_request_failed`.
pub async fn send_pinned_public_with_redirect_limit<F>(
    request: RequestBuilder,
    redirects: PublicRedirects,
    max_redirects: usize,
    make_builder: F,
    timeout: Duration,
) -> Result<Response, String>
where
    F: Fn(&str) -> Result<ClientBuilder, String>,
{
    let request = request.build().map_err(|_| "public_request_invalid")?;
    if request.method() != Method::GET || request.body().is_some() {
        return Err("public_request_invalid".into());
    }
    tokio::time::timeout(
        timeout,
        send_pinned_with_redirect_limit(
            request,
            redirects,
            make_builder,
            |url| resolve_public_host(url, timeout),
            || crate::proxy_config::current().map_err(|_| "public_proxy_policy_failed".into()),
            max_redirects,
        ),
    )
    .await
    .map_err(|_| "public_request_timed_out".to_string())?
    .map_err(|error| {
        if PUBLIC_POLICY_REFUSALS.contains(&error.as_str()) {
            error
        } else {
            "public_request_failed".to_string()
        }
    })
}

/// A credential-free presigned PUT. Keeps checked DNS/proxy tunneling while
/// permitting bounded media chunks; redirects and API credentials are denied.
///
/// Takes a built [`Request`], not a `RequestBuilder`: every hop is sent by a
/// client this function builds from `make_builder` and the live policy, so a
/// caller-side client would only exist to carry the request (and would read as
/// an unmanaged `reqwest::Client::new()` to `audit:network-egress`).
pub async fn send_pinned_public_upload<F>(
    request: Request,
    make_builder: F,
    timeout: Duration,
) -> Result<Response, String>
where
    F: Fn(&str) -> Result<ClientBuilder, String>,
{
    validate_public_upload(&request)?;
    tokio::time::timeout(
        timeout,
        send_pinned_with_body_limit(
            request,
            HopRule::Public(PublicRedirects::None),
            make_builder,
            |url| resolve_public_host(url, timeout),
            || crate::proxy_config::current().map_err(|_| "public_proxy_policy_failed".into()),
            MAX_PUBLIC_UPLOAD_BYTES,
            MAX_REDIRECTS,
        ),
    )
    .await
    .map_err(|_| "public_upload_timed_out".to_string())?
    .map_err(|_| "public_upload_failed".to_string())
}

fn validate_public_upload(request: &Request) -> Result<(), String> {
    if request.method() != Method::PUT
        || request.url().scheme() != "https"
        || !request.url().username().is_empty()
        || request.url().password().is_some()
        || request.url().fragment().is_some()
        || [AUTHORIZATION, COOKIE, PROXY_AUTHORIZATION, REFERER]
            .iter()
            .any(|name| request.headers().contains_key(name))
        || request.body().is_none_or(|body| {
            body.as_bytes()
                .is_none_or(|bytes| bytes.is_empty() || bytes.len() > MAX_PUBLIC_UPLOAD_BYTES)
        })
    {
        return Err("public_upload_invalid".into());
    }
    Ok(())
}

async fn send_pinned_with_policy<F, R, Fut, P>(
    request: Request,
    redirects: PublicRedirects,
    make_builder: F,
    resolve: R,
    proxy: P,
) -> Result<Response, String>
where
    F: Fn(&str) -> Result<ClientBuilder, String>,
    R: Fn(Url) -> Fut,
    Fut: Future<Output = Result<CheckedHost, String>>,
    P: Fn() -> Result<crate::proxy_config::ProxyConfig, String>,
{
    send_pinned_with_redirect_limit(
        request,
        redirects,
        make_builder,
        resolve,
        proxy,
        MAX_REDIRECTS,
    )
    .await
}

async fn send_pinned_with_redirect_limit<F, R, Fut, P>(
    request: Request,
    redirects: PublicRedirects,
    make_builder: F,
    resolve: R,
    proxy: P,
    max_redirects: usize,
) -> Result<Response, String>
where
    F: Fn(&str) -> Result<ClientBuilder, String>,
    R: Fn(Url) -> Fut,
    Fut: Future<Output = Result<CheckedHost, String>>,
    P: Fn() -> Result<crate::proxy_config::ProxyConfig, String>,
{
    send_pinned_with_body_limit(
        request,
        HopRule::Public(redirects),
        make_builder,
        resolve,
        proxy,
        64 * 1024,
        max_redirects.min(MAX_REDIRECTS),
    )
    .await
}

async fn send_pinned_with_body_limit<F, R, Fut, P>(
    mut request: Request,
    rule: HopRule<'_>,
    make_builder: F,
    resolve: R,
    proxy: P,
    max_body_bytes: usize,
    max_redirects: usize,
) -> Result<Response, String>
where
    F: Fn(&str) -> Result<ClientBuilder, String>,
    R: Fn(Url) -> Fut,
    Fut: Future<Output = Result<CheckedHost, String>>,
    P: Fn() -> Result<crate::proxy_config::ProxyConfig, String>,
{
    let initial = request.url().origin();
    for hop in 0..=max_redirects {
        rule.check(request.url(), &initial)?;
        // A signed path/query is a credential too. Never synthesize Referer.
        request.headers_mut().remove(REFERER);
        request.headers_mut().remove(HOST);
        request.headers_mut().remove(PROXY_AUTHORIZATION);
        let checked = resolve(request.url().clone()).await?;
        let policy = proxy()?;
        let route = policy
            .route_for(request.url().as_str())
            .map_err(|_| "public_proxy_policy_failed")?;
        let mut next = request.try_clone().ok_or("public_request_not_replayable")?;
        let response = match route {
            crate::proxy_config::ProxyRouteSummary::Proxy { .. } => {
                if max_body_bytes == 64 * 1024 {
                    crate::pinned_http::execute(request, &policy, &checked).await?
                } else {
                    crate::pinned_http::execute_with_body_limit(
                        request,
                        &policy,
                        &checked,
                        max_body_bytes,
                    )
                    .await?
                }
            }
            crate::proxy_config::ProxyRouteSummary::Direct { .. } => {
                // Preserve this hop's policy snapshot even if another window
                // rotates proxy settings while a client is being constructed.
                let builder = make_builder(request.url().as_str())?
                    .redirect(reqwest::redirect::Policy::none());
                let (builder, _) = policy
                    .apply_reqwest_policy(builder, request.url().as_str())
                    .map_err(|_| "public_proxy_policy_failed")?;
                checked
                    .pin(builder)
                    .build()
                    .map_err(|_| "public_client_failed")?
                    .execute(request)
                    .await
                    .map_err(|_| "public_request_failed")?
            }
        };
        if !is_redirect(response.status()) {
            return Ok(response);
        }
        if matches!(rule, HopRule::Public(PublicRedirects::None)) {
            return Err("public_redirect_denied".into());
        }
        if hop == max_redirects {
            return Err("public_redirect_limit".into());
        }
        let target = response
            .headers()
            .get(LOCATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| response.url().join(value).ok())
            .ok_or("public_redirect_invalid")?;
        // Authorize and validate before resolving or contacting the next host.
        rule.check(&target, &initial)?;
        let cross_origin = next.url().origin() != target.origin();
        prepare_redirect(&mut next, response.status(), target);
        if cross_origin && matches!(rule, HopRule::Public(_)) {
            next.headers_mut().clear();
        }
        next.headers_mut().remove(REFERER);
        request = next;
    }
    unreachable!("redirect limit returns before the loop ends")
}

/// A bounded GET that only ever reaches the origins it was granted.
///
/// Each hop is resolved and checked here, then dialled at that address: over
/// the host's proxy when the policy routes the hop through one, directly
/// otherwise. A proxy never gets to resolve the name again, and a proxy that
/// refuses the tunnel fails the download. Errors never expose URLs.
pub async fn send_download<F>(
    mut request: Request,
    policy: &DownloadPolicy,
    make_builder: F,
    dns_timeout: Duration,
) -> Result<Response, String>
where
    F: Fn(&str) -> Result<ClientBuilder, String>,
{
    if request.method() != Method::GET || request.body().is_some() {
        return Err("download_request_invalid".into());
    }
    request.headers_mut().remove(HOST);
    send_pinned_with_body_limit(
        request,
        HopRule::Download(policy),
        make_builder,
        |url| resolve_public_host(url, dns_timeout),
        || crate::proxy_config::current().map_err(|_| "public_proxy_policy_failed".into()),
        64 * 1024,
        MAX_REDIRECTS,
    )
    .await
    .map_err(|error| {
        match error.as_str() {
            "download_policy_invalid" | "download_destination_denied" => return error,
            "public_destination_denied" => "download_destination_denied",
            "public_proxy_policy_failed" => "download_proxy_policy_failed",
            _ => "download_failed",
        }
        .to_string()
    })
}

fn refused(url: &Url, reason: &str) -> String {
    format!("{PRIVATE_ADDRESS_PREFIX}: {url} ({reason})")
}

/// The bridge's existing literal-host guard; names need [`CheckedHost::resolve`]
/// before any connection. Kept here with the resolved-address range checks.
pub fn host_is_private(url: &str) -> bool {
    let Ok(parsed) = Url::parse(url) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return true;
    };
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    if h == "localhost" || h.ends_with(".localhost") {
        return true;
    }
    let bare = h.trim_start_matches('[').trim_end_matches(']');
    bare.parse::<IpAddr>().is_ok_and(ip_is_private)
}

fn ip_is_private(ip: IpAddr) -> bool {
    crate::egress::is_forbidden_dest_ip(&ip)
}

/// A DNS override that can only be constructed after checking every answer.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct CheckedHost {
    host: String,
    addrs: Vec<SocketAddr>,
}

impl CheckedHost {
    pub(crate) fn addresses(&self) -> &[SocketAddr] {
        &self.addrs
    }
    async fn resolve(url: &Url) -> Result<Self, String> {
        Self::resolve_with(url, |host, port| async move {
            tokio::net::lookup_host((host.as_str(), port))
                .await
                .map(|addrs| addrs.collect())
        })
        .await
    }

    async fn resolve_with<F, Fut>(url: &Url, resolve: F) -> Result<Self, String>
    where
        F: FnOnce(String, u16) -> Fut,
        Fut: Future<Output = std::io::Result<Vec<SocketAddr>>>,
    {
        if host_is_private(url.as_str()) {
            return Err(refused(url, "blocked host"));
        }
        let host = url.host_str().ok_or_else(|| refused(url, "missing host"))?;
        let port = url
            .port_or_known_default()
            .ok_or_else(|| refused(url, "missing port"))?;
        let bare = host.trim_start_matches('[').trim_end_matches(']');
        let addrs = match bare.parse::<IpAddr>() {
            Ok(ip) => vec![SocketAddr::new(ip, port)],
            Err(_) => resolve(host.to_string(), port)
                .await
                .map_err(|_| refused(url, "DNS resolution failed"))?,
        };
        if addrs.is_empty() || addrs.iter().any(|addr| ip_is_private(addr.ip())) {
            return Err(refused(url, "DNS returned no public-only address set"));
        }
        Ok(Self {
            host: host.to_string(),
            addrs,
        })
    }

    fn pin(&self, builder: ClientBuilder) -> ClientBuilder {
        builder.resolve_to_addrs(&self.host, &self.addrs)
    }
}

pub fn redirect_policy(mode: Option<&str>) -> Result<reqwest::redirect::Policy, String> {
    Ok(match mode.unwrap_or("follow") {
        "follow" => reqwest::redirect::Policy::limited(MAX_REDIRECTS),
        "manual" => reqwest::redirect::Policy::none(),
        "error" => reqwest::redirect::Policy::custom(|attempt| attempt.error("redirect blocked")),
        value => return Err(format!("invalid redirect mode: {value}")),
    })
}

/// Send one request, following redirects by hand.
///
/// Unguarded requests use the shared [`crate::proxy_config::pooled_client`],
/// and [`connection_of`] names the one that carried the final hop.
/// Guarded requests (`block_private`) get a fresh, checked DNS override per
/// hop, including same-host redirects; `make_builder` reapplies the proxy
/// policy (including bypass rules) for the actual hop URL.
///
/// `head_timeout` bounds everything up to the response head: DNS, connecting,
/// every redirect and waiting for the final status. The body is the caller's.
pub async fn send<F>(
    request: Request,
    block_private: Option<bool>,
    redirect: Option<&str>,
    make_builder: F,
    head_timeout: Option<Duration>,
) -> Result<Response, String>
where
    F: Fn(&str) -> Result<ClientBuilder, String>,
{
    let guarded = block_private == Some(true);
    // The pooled client the current hop is waiting on.
    let waiting_on = std::sync::Mutex::new(None);
    let sent = async {
        if guarded {
            send_checked(request, redirect, make_builder, |url| async move {
                CheckedHost::resolve(&url).await
            })
            .await
        } else {
            send_pooled(request, redirect, &waiting_on).await
        }
    };
    let Some(limit) = head_timeout else {
        return sent.await;
    };
    let outcome = tokio::time::timeout(limit, sent).await;
    outcome.unwrap_or_else(|_| {
        let silent = waiting_on
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(connection) = silent {
            connection.retire();
        }
        Err("request failed: operation timed out waiting for the response".into())
    })
}

/// The pooled client `response` arrived on. A caller whose body read goes silent
/// calls [`PooledClient::retire`] on it. `None` for a guarded request, which
/// shares nothing.
pub fn connection_of(response: &Response) -> Option<PooledClient> {
    response.extensions().get::<PooledClient>().cloned()
}

async fn send_pooled(
    mut request: Request,
    redirect: Option<&str>,
    waiting_on: &std::sync::Mutex<Option<PooledClient>>,
) -> Result<Response, String> {
    let mode = redirect.unwrap_or("follow");
    // The same modes as the guarded path.
    redirect_policy(Some(mode))?;
    for hop in 0..=MAX_REDIRECTS {
        let connection = crate::proxy_config::pooled_client(request.url())
            .map_err(|error| serde_json::to_string(&error).unwrap_or_else(|_| error.to_string()))?;
        *waiting_on
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(connection.clone());
        // Bridge bodies are buffered bytes, so replaying a 307/308 is safe.
        let next = request.try_clone();
        // A connection that reports an error leaves the pool by itself. Only a
        // silent one has to be retired, and only a deadline can tell.
        let mut response = connection
            .client()
            .execute(request)
            .await
            .map_err(request_failed)?;
        response.extensions_mut().insert(connection);
        if mode == "manual" {
            return Ok(response);
        }
        let Some(target) = redirect_target(&response, hop)? else {
            return Ok(response);
        };
        if mode == "error" {
            return Err("request failed: redirect blocked".into());
        }
        let mut next = next.ok_or_else(|| "request body cannot be replayed".to_string())?;
        prepare_redirect(&mut next, response.status(), target);
        request = next;
    }
    unreachable!("redirect limit returns before the loop ends")
}

/// Where a followed `response` leads, or `None` when it is the final one.
fn redirect_target(response: &Response, hop: usize) -> Result<Option<Url>, String> {
    if !is_redirect(response.status()) {
        return Ok(None);
    }
    let Some(target) = response
        .headers()
        .get(LOCATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| response.url().join(value).ok())
    else {
        return Ok(None);
    };
    if hop == MAX_REDIRECTS {
        return Err("request failed: too many redirects".into());
    }
    if !matches!(target.scheme(), "http" | "https") {
        return Err("request failed: redirect to a non-HTTP(S) URL".into());
    }
    Ok(Some(target))
}

async fn resolve_before_timeout(
    url: &Url,
    timeout: Duration,
    resolution: impl Future<Output = Result<CheckedHost, String>>,
) -> Result<CheckedHost, String> {
    tokio::time::timeout(timeout, resolution)
        .await
        .map_err(|_| refused(url, "DNS resolution timed out"))?
}

fn request_failed(error: reqwest::Error) -> String {
    format!("request failed: {}", error.without_url())
}

async fn send_checked<F, R, Fut>(
    mut request: Request,
    redirect: Option<&str>,
    make_builder: F,
    resolve: R,
) -> Result<Response, String>
where
    F: Fn(&str) -> Result<ClientBuilder, String>,
    R: Fn(Url) -> Fut,
    Fut: Future<Output = Result<CheckedHost, String>>,
{
    let follow = redirect.unwrap_or("follow") == "follow";
    for hop in 0..=MAX_REDIRECTS {
        // Never rely on a proxy's DNS override support. Even a remote-DNS
        // HTTP/SOCKS route must pass this local check before it is sent.
        let checked = resolve(request.url().clone()).await?;
        let mut builder = make_builder(request.url().as_str())?;
        if follow {
            builder = builder.redirect(reqwest::redirect::Policy::none());
        }
        let client = checked
            .pin(builder)
            .build()
            .map_err(|error| format!("client build failed: {error}"))?;
        // Bridge bodies are buffered bytes, so replaying a 307/308 is safe.
        let mut next = request
            .try_clone()
            .ok_or_else(|| "request body cannot be replayed".to_string())?;
        let response = client.execute(request).await.map_err(request_failed)?;
        if !follow {
            return Ok(response);
        }
        let Some(target) = redirect_target(&response, hop)? else {
            return Ok(response);
        };
        prepare_redirect(&mut next, response.status(), target);
        request = next;
    }
    unreachable!("redirect limit returns before the loop ends")
}

fn is_redirect(status: StatusCode) -> bool {
    matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308)
}

/// Header names that carry credentials. reqwest's own cross-host cleanup only
/// covers `Authorization`, `Cookie`, `Proxy-Authorization` and
/// `WWW-Authenticate`; API-key style headers (`x-api-key`, `access-token`,
/// vendor `X-…-Token` variants) would otherwise follow a redirect to any host.
const CREDENTIAL_HEADER_NAMES: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "cookie",
    "cookie2",
    "www-authenticate",
    "x-api-key",
    "api-key",
    "apikey",
    "api_key",
    "access-token",
    "access_token",
    "private-token",
];
const CREDENTIAL_HEADER_MARKERS: &[&str] = &[
    "auth",
    "token",
    "secret",
    "key",
    "session",
    "cookie",
    "password",
    "signature",
    "credential",
];

/// True for a header name that may carry a credential: the explicit list above
/// plus any name containing a credential marker (`X-Goog-Api-Key`,
/// `X-Auth-Token`, `X-Amz-Security-Token`, …). Over-matching only drops a
/// header on a cross-origin hop, which is the safe direction.
pub fn is_credential_header(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    CREDENTIAL_HEADER_NAMES.contains(&name.as_str())
        || CREDENTIAL_HEADER_MARKERS
            .iter()
            .any(|marker| name.contains(marker))
}

/// Remove every credential header (see [`is_credential_header`]).
pub fn strip_credential_headers(headers: &mut reqwest::header::HeaderMap) {
    let names: Vec<_> = headers
        .keys()
        .filter(|name| is_credential_header(name.as_str()))
        .cloned()
        .collect();
    for name in names {
        headers.remove(name);
    }
}

// The desktop bridge's resolver errors include the destination URL. The
// plugin boundary must discard those details, including on timeout.
async fn resolve_plugin_destination(
    timeout: Duration,
    resolution: impl Future<Output = Result<CheckedHost, String>>,
) -> Result<CheckedHost, String> {
    tokio::time::timeout(timeout, resolution)
        .await
        .map_err(|_| "request failed: DNS resolution timed out")?
        .map_err(|_| "request failed: destination denied".to_string())
}

/// Send `request`, following redirects by hand so every hop is checked.
///
/// For each redirect: the target must be HTTP(S); a cross-origin hop loses all
/// credential headers and the `Referer` (the previous URL may carry a
/// credential in its query); `authorize_hop` sees the next request (method,
/// URL, remaining headers) before anything is sent to it, so callers re-apply
/// their own egress policy per hop. `make_builder` is called per hop so proxy
/// routing follows the hop's URL; the client is always built with automatic
/// redirects off. A body that cannot be replayed (a streamed multipart upload)
/// is refused on a 307/308, which would have to resend it. Error text never
/// includes a URL.
pub async fn send_with_checked_redirects<F, A>(
    mut request: Request,
    make_builder: F,
    explicit_local: impl Fn(&Url) -> bool,
    authorize_hop: A,
) -> Result<Response, String>
where
    F: Fn(&str) -> Result<ClientBuilder, String>,
    A: Fn(&Request) -> Result<(), String>,
{
    for hop in 0..=MAX_REDIRECTS {
        let replay = request.try_clone();
        let (method, url, headers) = (
            request.method().clone(),
            request.url().clone(),
            request.headers().clone(),
        );
        let builder =
            make_builder(request.url().as_str())?.redirect(reqwest::redirect::Policy::none());
        // Fix the route before any lookup. A blocked policy must not trigger
        // DNS, and changes to the active policy apply only to the next hop.
        crate::proxy_config::ensure_crypto_provider();
        let (builder, _) = crate::proxy_config::apply_reqwest_policy(builder, url.as_str())
            .map_err(|error| format!("client build failed: {:?}", error.code))?;
        // An allowlist entry naming a local destination is distinct from a
        // public domain or wildcard. As in send_checked, even
        // proxies with remote DNS require a locally approved destination.
        let builder = if explicit_local(&url) {
            builder
        } else {
            resolve_plugin_destination(Duration::from_secs(10), CheckedHost::resolve(&url))
                .await?
                .pin(builder)
        };
        let client = builder
            .build()
            .map_err(|_| "client build failed: ProxyInvalidConfig")?;
        let response = client.execute(request).await.map_err(request_failed)?;
        let Some(target) = redirect_target(&response, hop)? else {
            return Ok(response);
        };
        let status = response.status();
        let mut next = match replay {
            Some(next) => next,
            None if !rewrites_redirect_to_get(status, &method) => {
                return Err(
                    "request failed: redirect would resend a body that cannot be replayed".into(),
                );
            }
            // This redirect status + method rewrites to a bodyless GET in prepare_redirect.
            None => {
                let mut next = Request::new(method, url);
                *next.headers_mut() = headers;
                next
            }
        };
        let cross_origin = next.url().origin() != target.origin();
        prepare_redirect(&mut next, status, target);
        if cross_origin {
            strip_credential_headers(next.headers_mut());
            next.headers_mut().remove(REFERER);
        }
        authorize_hop(&next)?;
        request = next;
    }
    unreachable!("redirect limit returns before the loop ends")
}

/// Fetch Standard §4.4 (HTTP-redirect fetch):
/// - 301 / 302 rewrite POST → GET (HEAD and other methods stay unchanged)
/// - 303 rewrites any method other than GET / HEAD → GET
/// - 307 / 308 preserve method and body
fn rewrites_redirect_to_get(status: StatusCode, method: &Method) -> bool {
    (status == StatusCode::SEE_OTHER && *method != Method::GET && *method != Method::HEAD)
        || (matches!(status.as_u16(), 301 | 302) && *method == Method::POST)
}

fn prepare_redirect(request: &mut Request, status: StatusCode, target: Url) {
    if rewrites_redirect_to_get(status, request.method()) {
        *request.method_mut() = Method::GET;
        *request.body_mut() = None;
        for name in [
            CONTENT_LENGTH,
            CONTENT_TYPE,
            CONTENT_ENCODING,
            CONTENT_LANGUAGE,
            CONTENT_LOCATION,
            TRANSFER_ENCODING,
        ] {
            request.headers_mut().remove(name);
        }
    }
    let cross_origin = request.url().origin() != target.origin();
    if cross_origin {
        // Strip every credential header (including API-key / custom token variants),
        // Host, and Referer so cross-origin redirects never leak credentials or
        // query-string tokens from the previous hop.
        strip_credential_headers(request.headers_mut());
        request.headers_mut().remove(HOST);
        request.headers_mut().remove(REFERER);
    } else if request.url().scheme() == "https" && target.scheme() == "http" {
        request.headers_mut().remove(REFERER);
    } else {
        let mut referer = request.url().clone();
        let _ = referer.set_username("");
        let _ = referer.set_password(None);
        referer.set_fragment(None);
        if let Ok(value) = referer.as_str().parse() {
            request.headers_mut().insert(REFERER, value);
        }
    }
    *request.url_mut() = target;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audit_restricts_translated_and_reserved_addresses() {
        for address in ["0.1.2.3", "240.0.0.1", "[64:ff9b::1]", "[2002::1]"] {
            assert!(host_is_private(&format!("https://{address}/")));
        }
    }
    use reqwest::header::WWW_AUTHENTICATE;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use wiremock::{matchers::path, Mock, MockServer, ResponseTemplate};

    #[tokio::test]
    async fn upload_bridge_is_separate_bounded_put_and_never_accepts_credentials() {
        crate::proxy_config::ensure_crypto_provider();
        let client = reqwest::Client::new();
        let bytes = vec![0x80; 128 * 1024];
        let req = client
            .put("https://public.example/upload?sign=SECRET")
            .body(bytes.clone())
            .build()
            .unwrap();
        assert!(validate_public_upload(&req).is_ok());
        let error = send_pinned_public(
            client
                .put("https://public.example/upload")
                .body(bytes.clone()),
            PublicRedirects::None,
            |_| Ok(reqwest::Client::builder()),
            Duration::from_secs(1),
        )
        .await
        .unwrap_err();
        assert_eq!(error, "public_request_invalid");
        for header in ["Authorization", "Cookie", "Proxy-Authorization", "Referer"] {
            let req = client
                .put("https://public.example/upload")
                .header(header, "SECRET")
                .body(bytes.clone())
                .build()
                .unwrap();
            let error = validate_public_upload(&req).unwrap_err();
            assert!(!error.contains("SECRET"));
        }
        for url in [
            "http://public.example/upload",
            "https://user:SECRET@public.example/upload",
            "https://public.example/upload#fragment",
        ] {
            assert!(
                validate_public_upload(&client.put(url).body(bytes.clone()).build().unwrap())
                    .is_err()
            );
        }
        assert!(validate_public_upload(
            &client
                .post("https://public.example/upload")
                .body(bytes.clone())
                .build()
                .unwrap()
        )
        .is_err());
        let error = send_pinned_public_upload(
            client
                .put("https://127.0.0.1/upload?sign=SECRET")
                .body(bytes)
                .build()
                .unwrap(),
            |_| Ok(reqwest::Client::builder()),
            Duration::from_secs(1),
        )
        .await
        .unwrap_err();
        assert!(!error.contains("SECRET"));
    }

    #[test]
    fn public_redirects_are_https_only_and_scope_token_paths() {
        let initial = Url::parse("https://api.telegram.org/file/botSECRET/photo")
            .unwrap()
            .origin();
        assert!(validate_public_hop(
            &Url::parse("https://api.telegram.org/file/new").unwrap(),
            &initial,
            PublicRedirects::SameOrigin
        )
        .is_ok());
        assert!(validate_public_hop(
            &Url::parse("https://cdn.example/photo").unwrap(),
            &initial,
            PublicRedirects::SameOrigin
        )
        .is_err());
        assert!(validate_public_hop(
            &Url::parse("https://cdn.example/photo").unwrap(),
            &initial,
            PublicRedirects::Delegated
        )
        .is_ok());
        for target in [
            "http://cdn.example/image",
            "https://127.0.0.1/image",
            "https://user:SECRET@cdn.example/image",
        ] {
            let error = validate_public_hop(
                &Url::parse(target).unwrap(),
                &initial,
                PublicRedirects::Delegated,
            )
            .unwrap_err();
            assert!(!error.contains("SECRET"));
        }
    }

    #[tokio::test]
    async fn delegated_public_images_clear_all_headers_before_the_cdn_hop() {
        let (second, second_cert, second_task) = tls_response(
            b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nDATA".to_vec(),
        )
        .await;
        let redirect = format!(
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: https://public.test:{}/image\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            second.port()
        );
        let (first, first_cert, first_task) = tls_response(redirect.into_bytes()).await;
        let builder = |_: &str| {
            Ok(reqwest::Client::builder()
                .no_proxy()
                .add_root_certificate(first_cert.clone())
                .add_root_certificate(second_cert.clone()))
        };
        let request = builder("")
            .unwrap()
            .build()
            .unwrap()
            .get(format!("https://public.test:{}/media", first.port()))
            .header(AUTHORIZATION, "Bearer secret")
            .header(COOKIE, "cookie=secret")
            .header("x-private-token", "secret")
            .header(REFERER, "https://source.test/token")
            .build()
            .unwrap();
        let response = send_pinned_with_policy(
            request,
            PublicRedirects::Delegated,
            builder,
            |url| async move {
                Ok(CheckedHost {
                    host: "public.test".into(),
                    addrs: vec![SocketAddr::from(([127, 0, 0, 1], url.port().unwrap()))],
                })
            },
            || Ok(crate::proxy_config::ProxyConfig::default()),
        )
        .await
        .unwrap();
        assert_eq!(
            crate::http_download::read_bounded_response(response, 4)
                .await
                .unwrap(),
            b"DATA"
        );
        let first_request = String::from_utf8(first_task.await.unwrap())
            .unwrap()
            .to_lowercase();
        assert!(first_request.contains("authorization: bearer secret"));
        assert!(!first_request.contains("referer:"));
        let second_request = String::from_utf8(second_task.await.unwrap())
            .unwrap()
            .to_lowercase();
        for header in ["authorization:", "cookie:", "x-private-token:", "referer:"] {
            assert!(!second_request.contains(header));
        }
    }

    #[tokio::test]
    async fn token_path_redirect_is_refused_before_resolving_the_other_origin() {
        let (first, cert, task) = tls_response(b"HTTP/1.1 302 Found\r\nLocation: https://other.test/leak\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()).await;
        let builder = |_: &str| {
            Ok(reqwest::Client::builder()
                .no_proxy()
                .add_root_certificate(cert.clone()))
        };
        let request = builder("")
            .unwrap()
            .build()
            .unwrap()
            .get(format!(
                "https://public.test:{}/botSECRET/photo",
                first.port()
            ))
            .build()
            .unwrap();
        let resolutions = AtomicUsize::new(0);
        let error = send_pinned_with_policy(
            request,
            PublicRedirects::SameOrigin,
            builder,
            |url| {
                resolutions.fetch_add(1, Ordering::SeqCst);
                async move {
                    Ok(CheckedHost {
                        host: url.host_str().unwrap().into(),
                        addrs: vec![first],
                    })
                }
            },
            || Ok(crate::proxy_config::ProxyConfig::default()),
        )
        .await
        .unwrap_err();
        assert_eq!(error, "public_redirect_denied");
        assert_eq!(resolutions.load(Ordering::SeqCst), 1);
        assert!(!error.contains("SECRET"));
        task.await.unwrap();
    }

    #[tokio::test]
    async fn pinned_public_redirect_limit_stops_before_resolving_the_next_hop() {
        let (second, second_cert, second_task) = tls_response(
            b"HTTP/1.1 302 Found\r\nLocation: https://third.test/next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
        )
        .await;
        let redirect = format!(
            "HTTP/1.1 302 Found\r\nLocation: https://public.test:{}/again\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            second.port()
        );
        let (first, first_cert, first_task) = tls_response(redirect.into_bytes()).await;
        let builder = |_: &str| {
            Ok(reqwest::Client::builder()
                .no_proxy()
                .add_root_certificate(first_cert.clone())
                .add_root_certificate(second_cert.clone()))
        };
        let request = builder("")
            .unwrap()
            .build()
            .unwrap()
            .get(format!("https://public.test:{}/media", first.port()))
            .build()
            .unwrap();
        let resolutions = AtomicUsize::new(0);
        let error = send_pinned_with_redirect_limit(
            request,
            PublicRedirects::Delegated,
            builder,
            |url| {
                resolutions.fetch_add(1, Ordering::SeqCst);
                async move {
                    Ok(CheckedHost {
                        host: url.host_str().unwrap().into(),
                        addrs: vec![SocketAddr::from(([127, 0, 0, 1], url.port().unwrap()))],
                    })
                }
            },
            || Ok(crate::proxy_config::ProxyConfig::default()),
            1,
        )
        .await
        .unwrap_err();
        assert_eq!(error, "public_redirect_limit");
        // The first hop and the one permitted redirect; third.test is never resolved.
        assert_eq!(resolutions.load(Ordering::SeqCst), 2);
        first_task.await.unwrap();
        second_task.await.unwrap();
    }

    #[tokio::test]
    async fn redirect_limited_public_get_keeps_policy_refusals_and_rejects_bodies() {
        crate::proxy_config::ensure_crypto_provider();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let builder = |_: &str| Ok(reqwest::Client::builder().no_proxy());
        let refused = send_pinned_public_with_redirect_limit(
            client.get("https://127.0.0.1/media.png"),
            PublicRedirects::Delegated,
            3,
            builder,
            Duration::from_secs(5),
        )
        .await
        .unwrap_err();
        assert_eq!(refused, "download_destination_denied");
        let posted = send_pinned_public_with_redirect_limit(
            client.post("https://public.test/media.png").body("x"),
            PublicRedirects::Delegated,
            3,
            builder,
            Duration::from_secs(5),
        )
        .await
        .unwrap_err();
        assert_eq!(posted, "public_request_invalid");
    }

    #[tokio::test]
    async fn pinned_public_redirect_checks_dns_again_before_a_same_host_retry() {
        let (first, cert, task) = tls_response(b"HTTP/1.1 308 Permanent Redirect\r\nLocation: /next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()).await;
        let builder = |_: &str| {
            Ok(reqwest::Client::builder()
                .no_proxy()
                .add_root_certificate(cert.clone()))
        };
        let request = builder("")
            .unwrap()
            .build()
            .unwrap()
            .get(format!("https://public.test:{}/first", first.port()))
            .build()
            .unwrap();
        let resolutions = AtomicUsize::new(0);
        let error = send_pinned_with_policy(
            request,
            PublicRedirects::Delegated,
            builder,
            |url| {
                let attempt = resolutions.fetch_add(1, Ordering::SeqCst);
                async move {
                    if attempt > 0 {
                        return Err("public_destination_denied".into());
                    }
                    Ok(CheckedHost {
                        host: url.host_str().unwrap().into(),
                        addrs: vec![first],
                    })
                }
            },
            || Ok(crate::proxy_config::ProxyConfig::default()),
        )
        .await
        .unwrap_err();
        assert_eq!(error, "public_destination_denied");
        assert_eq!(resolutions.load(Ordering::SeqCst), 2);
        task.await.unwrap();
    }

    #[tokio::test]
    async fn a_readonly_post_cannot_follow_307_to_another_same_origin_endpoint() {
        let (first,cert,task)=tls_response(b"HTTP/1.1 307 Temporary Redirect\r\nLocation: /write-endpoint\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()).await;
        let builder = |_: &str| {
            Ok(reqwest::Client::builder()
                .no_proxy()
                .add_root_certificate(cert.clone()))
        };
        let request = builder("")
            .unwrap()
            .build()
            .unwrap()
            .post(format!(
                "https://public.test:{}/read-endpoint",
                first.port()
            ))
            .body(r#"{"userid":"staff"}"#)
            .build()
            .unwrap();
        let resolutions = AtomicUsize::new(0);
        let error = send_pinned_with_policy(
            request,
            PublicRedirects::None,
            builder,
            |url| {
                resolutions.fetch_add(1, Ordering::SeqCst);
                async move {
                    Ok(CheckedHost {
                        host: url.host_str().unwrap().into(),
                        addrs: vec![first],
                    })
                }
            },
            || Ok(crate::proxy_config::ProxyConfig::default()),
        )
        .await
        .unwrap_err();
        assert_eq!(error, "public_redirect_denied");
        assert_eq!(resolutions.load(Ordering::SeqCst), 1);
        task.await.unwrap();
    }

    #[test]
    fn download_policy_rejects_ungranted_insecure_and_credentialed_urls() {
        let policy = DownloadPolicy {
            allowed_origins: vec!["https://public.test".into()],
            max_bytes: 4,
        };
        assert!(policy
            .validate(&Url::parse("https://public.test/signed?token=secret").unwrap())
            .is_ok());
        for url in [
            "http://public.test/",
            "https://other.test/",
            "https://user:secret@public.test/",
            "https://127.0.0.1/",
            "https://public.test:8443/",
        ] {
            let error = policy.validate(&Url::parse(url).unwrap()).unwrap_err();
            assert_eq!(error, "download_destination_denied");
            assert!(!error.contains("secret"));
        }
        for max_bytes in [0, MAX_DOWNLOAD_BYTES + 1] {
            assert_eq!(
                DownloadPolicy {
                    max_bytes,
                    ..policy.clone()
                }
                .validate(&Url::parse("https://public.test/").unwrap())
                .unwrap_err(),
                "download_policy_invalid"
            );
        }
    }

    async fn tls_response(
        response: Vec<u8>,
    ) -> (
        SocketAddr,
        reqwest::Certificate,
        tokio::task::JoinHandle<Vec<u8>>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        crate::proxy_config::ensure_crypto_provider();
        let certified = rcgen::generate_simple_self_signed(vec!["public.test".into()]).unwrap();
        let certificate = certified.cert.der().clone();
        let root = reqwest::Certificate::from_der(certificate.as_ref()).unwrap();
        let key =
            rustls::pki_types::PrivatePkcs8KeyDer::from(certified.signing_key.serialize_der());
        let config = rustls::ServerConfig::builder_with_provider(
            rustls::crypto::ring::default_provider().into(),
        )
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![certificate], key.into())
        .unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut stream = tokio_rustls::TlsAcceptor::from(std::sync::Arc::new(config))
                .accept(tcp)
                .await
                .unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 1024];
            while !request.windows(4).any(|v| v == b"\r\n\r\n") {
                let n = stream.read(&mut chunk).await.unwrap();
                if n == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..n]);
            }
            stream.write_all(&response).await.unwrap();
            stream.shutdown().await.unwrap();
            request
        });
        (addr, root, task)
    }

    #[tokio::test]
    async fn strict_tls_redirect_preserves_bytes_without_forwarding_credentials_or_referer() {
        let body = vec![0, 255, 128, b'P', b'K', 3, 4];
        let mut wire = format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .into_bytes();
        wire.extend_from_slice(&body);
        let (second, second_cert, second_task) = tls_response(wire).await;
        let redirect = format!(
            "HTTP/1.1 302 Found\r\nLocation: https://public.test:{}/end\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            second.port()
        );
        let (first, first_cert, first_task) = tls_response(redirect.into_bytes()).await;
        let first_origin = format!("https://public.test:{}", first.port());
        let policy = DownloadPolicy {
            allowed_origins: vec![
                first_origin.clone(),
                format!("https://public.test:{}", second.port()),
            ],
            max_bytes: body.len(),
        };
        let builder = |_: &str| {
            Ok(reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(3))
                .redirect(reqwest::redirect::Policy::none())
                .add_root_certificate(first_cert.clone())
                .add_root_certificate(second_cert.clone()))
        };
        let request = builder("")
            .unwrap()
            .build()
            .unwrap()
            .get(format!("{first_origin}/secret-path?token=secret"))
            .header(AUTHORIZATION, "Bearer secret")
            .header(COOKIE, "token=secret")
            .header(REFERER, "https://secret.test/path?secret")
            .build()
            .unwrap();
        let response = send_pinned_with_body_limit(
            request,
            HopRule::Download(&policy),
            builder,
            |url| {
                let addr = if url.port() == Some(first.port()) {
                    first
                } else {
                    second
                };
                local_origin(url, addr)
            },
            || Ok(crate::proxy_config::ProxyConfig::default()),
            64 * 1024,
            MAX_REDIRECTS,
        )
        .await
        .unwrap();
        assert_eq!(
            crate::http_download::read_bounded_response(response, policy.max_bytes)
                .await
                .unwrap(),
            body
        );
        assert!(String::from_utf8_lossy(&first_task.await.unwrap()).contains("Bearer secret"));
        let second_request = String::from_utf8(second_task.await.unwrap())
            .unwrap()
            .to_lowercase();
        assert!(!second_request.contains("authorization:"));
        assert!(!second_request.contains("cookie:"));
        assert!(!second_request.contains("referer:"));
        assert!(!second_request.contains("secret"));
    }

    #[tokio::test]
    async fn strict_tls_redirect_checks_policy_before_next_connection() {
        for target in [
            "http://public.test/end",
            "https://other.test/secret?token=secret",
            "https://user:secret@public.test/end",
            "https://127.0.0.1/end",
        ] {
            let response = format!(
                "HTTP/1.1 302 Found\r\nLocation: {target}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let (addr, certificate, task) = tls_response(response.into_bytes()).await;
            let origin = format!("https://public.test:{}", addr.port());
            let policy = DownloadPolicy {
                allowed_origins: vec![origin.clone()],
                max_bytes: 4,
            };
            let builder = |_: &str| {
                Ok(reqwest::Client::builder()
                    .no_proxy()
                    .timeout(Duration::from_secs(3))
                    .redirect(reqwest::redirect::Policy::none())
                    .add_root_certificate(certificate.clone()))
            };
            let request = builder("")
                .unwrap()
                .build()
                .unwrap()
                .get(format!("{origin}/start"))
                .build()
                .unwrap();
            let calls = AtomicUsize::new(0);
            let error = send_pinned_with_body_limit(
                request,
                HopRule::Download(&policy),
                builder,
                |url| {
                    calls.fetch_add(1, Ordering::SeqCst);
                    local_origin(url, addr)
                },
                || Ok(crate::proxy_config::ProxyConfig::default()),
                64 * 1024,
                MAX_REDIRECTS,
            )
            .await
            .unwrap_err();
            assert_eq!(error, "download_destination_denied");
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            task.await.unwrap();
        }
    }

    #[tokio::test]
    async fn a_download_behind_a_proxy_is_tunnelled_to_the_checked_address() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        crate::proxy_config::ensure_crypto_provider();
        let origin = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin_addr = origin.local_addr().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = listener.local_addr().unwrap();
        let connect = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                head.push(stream.read_u8().await.unwrap());
            }
            stream
                .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
                .await
                .unwrap();
            String::from_utf8(head).unwrap()
        });
        let origin_url = format!("https://public.test:{}", origin_addr.port());
        let policy = DownloadPolicy {
            allowed_origins: vec![origin_url.clone()],
            max_bytes: 4,
        };
        let request = reqwest::Client::new()
            .get(format!("{origin_url}/photo?token=secret"))
            .build()
            .unwrap();
        let error = send_pinned_with_body_limit(
            request,
            HopRule::Download(&policy),
            |_| panic!("a proxied hop must not build a direct client"),
            |url| local_origin(url, origin_addr),
            || {
                Ok(crate::proxy_config::ProxyConfig {
                    mode: crate::proxy_config::ProxyMode::Manual,
                    protocol: crate::proxy_config::ProxyProtocol::Http,
                    host: proxy_addr.ip().to_string(),
                    port: proxy_addr.port(),
                    bypass: vec![],
                    ..Default::default()
                })
            },
            64 * 1024,
            MAX_REDIRECTS,
        )
        .await
        .unwrap_err();
        assert_eq!(error, "pinned_proxy_connect_failed");
        let connect = connect.await.unwrap();
        assert!(connect.starts_with(&format!("CONNECT {origin_addr} HTTP/1.1")));
        assert!(!connect.contains("public.test") && !connect.contains("secret"));
        // The refusal ends the download; nothing went around the proxy.
        assert!(
            tokio::time::timeout(Duration::from_millis(50), origin.accept())
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn stalled_dns_is_bounded_by_the_connection_timeout() {
        let url = Url::parse("https://public.test/").unwrap();
        let error = resolve_before_timeout(&url, Duration::from_millis(1), std::future::pending())
            .await
            .unwrap_err();
        assert!(error.starts_with(PRIVATE_ADDRESS_PREFIX));
        assert!(error.contains("DNS resolution timed out"));
    }

    struct UnexpectedDns;

    impl reqwest::dns::Resolve for UnexpectedDns {
        fn resolve(&self, _: reqwest::dns::Name) -> reqwest::dns::Resolving {
            panic!("the checked override must prevent a second DNS resolution")
        }
    }

    #[tokio::test]
    async fn the_client_connects_to_the_pin_without_resolving_again() {
        crate::proxy_config::ensure_crypto_provider();
        let server = MockServer::start().await;
        Mock::given(path("/"))
            .respond_with(ResponseTemplate::new(200).set_body_string("pinned"))
            .mount(&server)
            .await;
        let addr = *server.address();
        let builder = |_: &str| {
            Ok(reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(3))
                .dns_resolver(std::sync::Arc::new(UnexpectedDns)))
        };
        let request = reqwest::Client::new()
            .get(format!("http://public.test:{}/", addr.port()))
            .build()
            .unwrap();
        let response = send_checked(request, None, builder, |url| local_origin(url, addr))
            .await
            .unwrap();
        assert_eq!(response.text().await.unwrap(), "pinned");
    }

    #[tokio::test]
    async fn refuses_any_private_answer_empty_answers_and_resolution_errors() {
        let url = Url::parse("https://public.test:8443/").unwrap();
        for addresses in [
            vec!["127.0.0.1:8443"],
            vec!["8.8.8.8:8443", "10.0.0.1:8443"],
            vec!["169.254.169.254:8443"],
            vec!["[::1]:8443"],
            vec!["[::ffff:127.0.0.1]:8443"],
            vec![],
        ] {
            let result = CheckedHost::resolve_with(&url, |host, port| async move {
                assert_eq!(host, "public.test");
                assert_eq!(port, 8443);
                Ok(addresses.iter().map(|addr| addr.parse().unwrap()).collect())
            })
            .await;
            assert!(result.unwrap_err().starts_with(PRIVATE_ADDRESS_PREFIX));
        }
        let error = CheckedHost::resolve_with(&url, |_, _| async {
            Err(std::io::Error::other("resolver failed"))
        })
        .await
        .unwrap_err();
        assert!(error.starts_with(PRIVATE_ADDRESS_PREFIX));
    }

    #[tokio::test]
    async fn pins_exactly_the_checked_addresses_with_the_urls_port() {
        for (url, port) in [
            ("https://public.test/", 443),
            ("http://public.test:8080/", 8080),
        ] {
            let url = Url::parse(url).unwrap();
            let expected = vec![
                SocketAddr::new("8.8.8.8".parse().unwrap(), port),
                SocketAddr::new("2606:4700::1111".parse().unwrap(), port),
            ];
            let checked = CheckedHost::resolve_with(&url, |_, actual_port| {
                assert_eq!(actual_port, port);
                std::future::ready(Ok(expected.clone()))
            })
            .await
            .unwrap();
            assert_eq!(checked.host, "public.test");
            assert_eq!(checked.addrs, expected);
        }
    }

    #[tokio::test]
    async fn literals_keep_the_existing_ranges_without_resolving() {
        for target in ["http://8.8.8.8/", "https://[2606:4700::1111]/"] {
            let url = Url::parse(target).unwrap();
            let checked = CheckedHost::resolve_with(&url, |_, _| async {
                panic!("IP literals must not use DNS")
            })
            .await
            .unwrap();
            assert_eq!(checked.addrs.len(), 1);
        }
        for target in [
            "http://localhost/",
            "http://app.localhost./",
            "http://127.0.0.1/",
            "http://10.1.2.3/",
            "http://172.16.0.1/",
            "http://192.168.1.1/",
            "http://169.254.169.254/",
            "http://100.64.0.1/",
            "http://240.0.0.1/",
            "http://[::1]/",
            "http://[fe80::1]/",
            "http://[fc00::1]/",
            "http://[::ffff:127.0.0.1]/",
        ] {
            assert!(
                CheckedHost::resolve(&Url::parse(target).unwrap())
                    .await
                    .is_err(),
                "{target}"
            );
        }
    }

    fn local_builder(addr: SocketAddr, redirect: Option<&str>) -> ClientBuilder {
        crate::proxy_config::ensure_crypto_provider();
        reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .redirect(redirect_policy(redirect).unwrap())
            .resolve_to_addrs("public.test", &[addr])
    }

    // Stand in for an allowed public origin with an in-process server. Only
    // public.test gets this test override; later hosts use real guard checks.
    async fn local_origin(url: Url, addr: SocketAddr) -> Result<CheckedHost, String> {
        if url.host_str() == Some("public.test") {
            Ok(CheckedHost {
                host: "public.test".into(),
                addrs: vec![addr],
            })
        } else {
            CheckedHost::resolve_with(&url, |_, port| async move {
                Ok(vec![SocketAddr::new("127.0.0.1".parse().unwrap(), port)])
            })
            .await
        }
    }

    #[tokio::test]
    async fn redirects_to_private_literals_and_rebound_names_are_refused() {
        for target in ["http://127.0.0.1/private", "http://rebound.test/private"] {
            let server = MockServer::start().await;
            Mock::given(path("/start"))
                .respond_with(ResponseTemplate::new(302).insert_header("Location", target))
                .mount(&server)
                .await;
            let addr = *server.address();
            let request = local_builder(addr, None)
                .build()
                .unwrap()
                .get(format!("http://public.test:{}/start", addr.port()))
                .build()
                .unwrap();
            let error = send_checked(
                request,
                None,
                |_| Ok(local_builder(addr, None)),
                |url| local_origin(url, addr),
            )
            .await
            .unwrap_err();
            assert!(error.starts_with(PRIVATE_ADDRESS_PREFIX), "{error}");
            assert_eq!(server.received_requests().await.unwrap().len(), 1);
        }
    }

    #[tokio::test]
    async fn same_host_redirects_cannot_rebind_to_a_private_address() {
        let server = MockServer::start().await;
        Mock::given(path("/start"))
            .respond_with(ResponseTemplate::new(302).insert_header("Location", "/end"))
            .mount(&server)
            .await;
        let addr = *server.address();
        let calls = AtomicUsize::new(0);
        let request = local_builder(addr, None)
            .build()
            .unwrap()
            .get(format!("http://public.test:{}/start", addr.port()))
            .build()
            .unwrap();
        let error = send_checked(
            request,
            None,
            |_| Ok(local_builder(addr, None)),
            |url| {
                let first = calls.fetch_add(1, Ordering::SeqCst) == 0;
                async move {
                    if first {
                        local_origin(url, addr).await
                    } else {
                        CheckedHost::resolve_with(&url, |_, port| async move {
                            Ok(vec![SocketAddr::new("127.0.0.1".parse().unwrap(), port)])
                        })
                        .await
                    }
                }
            },
        )
        .await
        .unwrap_err();
        assert!(error.starts_with(PRIVATE_ADDRESS_PREFIX));
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(server.received_requests().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn followed_cross_origin_post_redirect_sends_get_without_credentials_or_body() {
        let first = MockServer::start().await;
        let second = MockServer::start().await;
        Mock::given(path("/start"))
            .respond_with(ResponseTemplate::new(303).insert_header(
                "Location",
                format!("http://public.test:{}/end", second.address().port()),
            ))
            .mount(&first)
            .await;
        Mock::given(path("/end"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&second)
            .await;
        let first_addr = *first.address();
        let second_addr = *second.address();
        let routes = std::sync::Mutex::new(Vec::new());
        let request = local_builder(first_addr, None)
            .build()
            .unwrap()
            .post(format!("http://public.test:{}/start", first_addr.port()))
            .header(AUTHORIZATION, "Bearer secret")
            .header(COOKIE, "secret=true")
            .body("payload")
            .build()
            .unwrap();
        let response = send_checked(
            request,
            None,
            |url| {
                routes.lock().unwrap().push(url.to_string());
                Ok(local_builder(first_addr, None))
            },
            |url| {
                let addr = if url.port() == Some(first_addr.port()) {
                    first_addr
                } else {
                    second_addr
                };
                local_origin(url, addr)
            },
        )
        .await
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(routes.lock().unwrap().len(), 2);
        let received = second.received_requests().await.unwrap();
        assert_eq!(received.len(), 1);
        assert_eq!(received[0].method, Method::GET);
        assert!(received[0].body.is_empty());
        assert!(!received[0].headers.contains_key(AUTHORIZATION));
        assert!(!received[0].headers.contains_key(COOKIE));
    }

    fn get(url: String) -> Request {
        Request::new(Method::GET, Url::parse(&url).unwrap())
    }

    fn no_builder(_: &str) -> Result<ClientBuilder, String> {
        panic!("an unguarded request must use the pooled client")
    }

    #[tokio::test]
    async fn unguarded_requests_follow_redirects_and_keep_response_bytes() {
        let _guard = crate::proxy_config::NETWORK_ENV_TEST.lock().await;
        crate::proxy_config::apply_current(Default::default()).unwrap();
        let server = MockServer::start().await;
        Mock::given(path("/start"))
            .respond_with(ResponseTemplate::new(302).insert_header("Location", "/end"))
            .mount(&server)
            .await;
        Mock::given(path("/end"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(vec![0, 255, 42]))
            .mount(&server)
            .await;
        Mock::given(path("/loop"))
            .respond_with(ResponseTemplate::new(302).insert_header("Location", "/loop"))
            .mount(&server)
            .await;
        let start = format!("{}/start", server.uri());
        for block_private in [None, Some(false)] {
            let response = send(get(start.clone()), block_private, None, no_builder, None)
                .await
                .unwrap();
            assert_eq!(response.url().path(), "/end");
            assert_eq!(response.bytes().await.unwrap().as_ref(), &[0, 255, 42]);
        }
        let manual = send(get(start.clone()), None, Some("manual"), no_builder, None).await;
        assert_eq!(manual.unwrap().status(), StatusCode::FOUND);
        let refused = send(get(start), None, Some("error"), no_builder, None).await;
        assert_eq!(refused.unwrap_err(), "request failed: redirect blocked");
        let looping = get(format!("{}/loop", server.uri()));
        assert!(send(looping, None, None, no_builder, None)
            .await
            .unwrap_err()
            .contains("too many redirects"));
        crate::proxy_config::reset_uninitialized();
    }

    /// A bypassed first host must not give the redirect target its direct
    /// route, and a proxied first host must not proxy a bypassed target.
    #[tokio::test]
    async fn each_redirect_hop_uses_the_route_of_its_own_host() {
        use crate::proxy_config::{apply_current, ProxyConfig, ProxyMode, NETWORK_ENV_TEST};
        let _guard = NETWORK_ENV_TEST.lock().await;
        let direct = MockServer::start().await;
        let proxy = MockServer::start().await;
        Mock::given(path("/to-proxied"))
            .respond_with(
                ResponseTemplate::new(302).insert_header("Location", "http://proxied.test/end"),
            )
            .mount(&direct)
            .await;
        Mock::given(path("/end"))
            .respond_with(ResponseTemplate::new(200).set_body_string("direct"))
            .mount(&direct)
            .await;
        Mock::given(path("/end"))
            .respond_with(ResponseTemplate::new(200).set_body_string("proxy"))
            .mount(&proxy)
            .await;
        Mock::given(path("/to-direct"))
            .respond_with(
                ResponseTemplate::new(302)
                    .insert_header("Location", format!("{}/end", direct.uri())),
            )
            .mount(&proxy)
            .await;
        apply_current(ProxyConfig {
            mode: ProxyMode::Manual,
            host: "localhost".into(),
            port: proxy.address().port(),
            bypass: vec!["127.0.0.1".into()],
            ..ProxyConfig::default()
        })
        .unwrap();

        for (start, expected) in [
            (format!("{}/to-proxied", direct.uri()), "proxy"),
            ("http://proxied.test/to-direct".to_string(), "direct"),
        ] {
            let mut request = get(start.clone());
            request
                .headers_mut()
                .insert("x-api-key", "SECRET".parse().unwrap());
            let response = send(request, None, None, no_builder, None).await.unwrap();
            assert_eq!(response.text().await.unwrap(), expected, "from {start}");
            // The same rule for clients that let reqwest follow redirects.
            let client =
                crate::proxy_config::managed_client(reqwest::Client::builder(), &start).unwrap();
            let body = client.get(&start).send().await.unwrap().text().await;
            assert_eq!(body.unwrap(), expected, "managed client from {start}");
        }
        for server in [&direct, &proxy] {
            for request in server.received_requests().await.unwrap() {
                if request.url.path() == "/end" {
                    assert!(!request.headers.contains_key("x-api-key"));
                }
            }
        }
        crate::proxy_config::reset_uninitialized();
    }

    /// Answers every request on a connection, counting the connections.
    async fn keep_alive_origin(head_delay: Duration) -> (String, std::sync::Arc<AtomicUsize>) {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let connections = std::sync::Arc::new(AtomicUsize::new(0));
        let counter = connections.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                counter.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut request = [0_u8; 2048];
                    while matches!(socket.read(&mut request).await, Ok(read) if read > 0) {
                        tokio::time::sleep(head_delay).await;
                        let head = b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok";
                        if socket.write_all(head).await.is_err() {
                            break;
                        }
                    }
                });
            }
        });
        (url, connections)
    }

    #[tokio::test]
    async fn unguarded_requests_share_connections_until_the_policy_changes() {
        use crate::proxy_config::{apply_current, ProxyConfig, NETWORK_ENV_TEST};
        let _guard = NETWORK_ENV_TEST.lock().await;
        apply_current(ProxyConfig::default()).unwrap();
        crate::proxy_config::reset_connection_pool();
        let (url, connections) = keep_alive_origin(Duration::ZERO).await;
        let fetch = || async {
            let response = send(get(url.clone()), None, None, no_builder, None).await;
            assert_eq!(response.unwrap().text().await.unwrap(), "ok");
        };
        for _ in 0..5 {
            fetch().await;
        }
        assert_eq!(connections.load(Ordering::SeqCst), 1);
        apply_current(ProxyConfig {
            bypass: vec!["changed.test".into()],
            ..ProxyConfig::default()
        })
        .unwrap();
        fetch().await;
        assert_eq!(connections.load(Ordering::SeqCst), 2);
        crate::proxy_config::reset_uninitialized();
    }

    #[tokio::test]
    async fn one_failing_endpoint_leaves_the_connections_of_the_others_alone() {
        use crate::proxy_config::{apply_current, NETWORK_ENV_TEST};
        let _guard = NETWORK_ENV_TEST.lock().await;
        apply_current(Default::default()).unwrap();
        crate::proxy_config::reset_connection_pool();
        let (healthy, connections) = keep_alive_origin(Duration::ZERO).await;
        let (silent, _) = keep_alive_origin(Duration::from_secs(30)).await;
        let closed = {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            format!("http://{}/", listener.local_addr().unwrap())
        };
        for _ in 0..5 {
            assert!(send(get(closed.clone()), None, None, no_builder, None)
                .await
                .is_err());
            let limit = Some(Duration::from_millis(30));
            assert!(send(get(silent.clone()), None, None, no_builder, limit)
                .await
                .is_err());
            let response = send(get(healthy.clone()), None, None, no_builder, None).await;
            assert_eq!(response.unwrap().text().await.unwrap(), "ok");
        }
        assert_eq!(connections.load(Ordering::SeqCst), 1);
        crate::proxy_config::reset_uninitialized();
    }

    #[tokio::test]
    async fn a_late_report_does_not_retire_the_client_that_replaced_the_silent_one() {
        use crate::proxy_config::{apply_current, NETWORK_ENV_TEST};
        let _guard = NETWORK_ENV_TEST.lock().await;
        apply_current(Default::default()).unwrap();
        crate::proxy_config::reset_connection_pool();
        let (url, connections) = keep_alive_origin(Duration::ZERO).await;
        let fetch = || async {
            let response = send(get(url.clone()), None, None, no_builder, None)
                .await
                .unwrap();
            let connection = connection_of(&response).unwrap();
            assert_eq!(response.text().await.unwrap(), "ok");
            connection
        };
        let first = fetch().await;
        first.retire();
        fetch().await;
        assert_eq!(connections.load(Ordering::SeqCst), 2);
        first.retire();
        fetch().await;
        assert_eq!(connections.load(Ordering::SeqCst), 2);
        crate::proxy_config::reset_uninitialized();
    }

    #[tokio::test]
    async fn the_head_timeout_covers_a_server_that_accepts_and_stays_silent() {
        use crate::proxy_config::{apply_current, NETWORK_ENV_TEST};
        let _guard = NETWORK_ENV_TEST.lock().await;
        apply_current(Default::default()).unwrap();
        let (url, connections) = keep_alive_origin(Duration::from_secs(30)).await;
        for attempt in 1..=2 {
            let limit = Some(Duration::from_millis(50));
            let error = send(get(url.clone()), None, None, no_builder, limit)
                .await
                .unwrap_err();
            assert!(error.contains("timed out"), "{error}");
            // The silent connection is not offered to the next request.
            assert_eq!(connections.load(Ordering::SeqCst), attempt);
        }
        crate::proxy_config::reset_uninitialized();
    }

    #[tokio::test]
    async fn guarded_manual_and_error_modes_keep_their_redirect_behavior() {
        for mode in ["manual", "error"] {
            let server = MockServer::start().await;
            Mock::given(path("/"))
                .respond_with(
                    ResponseTemplate::new(302)
                        .insert_header("Location", "http://127.0.0.1/private"),
                )
                .mount(&server)
                .await;
            let addr = *server.address();
            let request = local_builder(addr, Some(mode))
                .build()
                .unwrap()
                .get(format!("http://public.test:{}/", addr.port()))
                .build()
                .unwrap();
            let result = send_checked(
                request,
                Some(mode),
                |_| Ok(local_builder(addr, Some(mode))),
                |url| local_origin(url, addr),
            )
            .await;
            if mode == "manual" {
                assert_eq!(result.unwrap().status(), StatusCode::FOUND);
            } else {
                assert!(result.unwrap_err().starts_with("request failed:"));
            }
            assert_eq!(server.received_requests().await.unwrap().len(), 1);
        }
    }

    #[tokio::test]
    async fn each_hop_is_resolved_and_the_ten_redirect_limit_is_enforced() {
        let server = MockServer::start().await;
        Mock::given(path("/loop"))
            .respond_with(ResponseTemplate::new(302).insert_header("Location", "/loop"))
            .mount(&server)
            .await;
        let addr = *server.address();
        let calls = AtomicUsize::new(0);
        let request = local_builder(addr, None)
            .build()
            .unwrap()
            .get(format!("http://public.test:{}/loop", addr.port()))
            .build()
            .unwrap();
        let error = send_checked(
            request,
            None,
            |_| Ok(local_builder(addr, None)),
            |url| {
                calls.fetch_add(1, Ordering::SeqCst);
                local_origin(url, addr)
            },
        )
        .await
        .unwrap_err();
        assert!(error.contains("too many redirects"));
        assert_eq!(calls.load(Ordering::SeqCst), MAX_REDIRECTS + 1);
        assert_eq!(
            server.received_requests().await.unwrap().len(),
            MAX_REDIRECTS + 1
        );
    }

    #[test]
    fn redirects_rewrite_methods_and_bodies_and_strip_cross_origin_credentials() {
        crate::proxy_config::ensure_crypto_provider();
        for status in [301, 302, 303, 307, 308] {
            let client = reqwest::Client::new();
            let mut request = client
                .post("https://public.test/start")
                .header(AUTHORIZATION, "Bearer secret")
                .header(COOKIE, "session=secret")
                .header("cookie2", "session=legacy-secret")
                .header("x-api-key", "api-secret")
                .header(WWW_AUTHENTICATE, "Basic secret")
                .header(CONTENT_TYPE, "text/plain")
                .header(CONTENT_LENGTH, "7")
                .header(CONTENT_LANGUAGE, "en")
                .header(CONTENT_LOCATION, "/start")
                .body("payload")
                .build()
                .unwrap();
            prepare_redirect(
                &mut request,
                StatusCode::from_u16(status).unwrap(),
                Url::parse("https://other.test/end").unwrap(),
            );
            assert!(!request.headers().contains_key(AUTHORIZATION));
            assert!(!request.headers().contains_key(COOKIE));
            assert!(!request.headers().contains_key("cookie2"));
            assert!(!request.headers().contains_key("x-api-key"));
            assert!(!request.headers().contains_key(WWW_AUTHENTICATE));
            assert!(!request.headers().contains_key(REFERER));
            if status <= 303 {
                assert_eq!(request.method(), Method::GET);
                assert!(request.body().is_none());
                assert!(!request.headers().contains_key(CONTENT_TYPE));
                assert!(!request.headers().contains_key(CONTENT_LENGTH));
                assert!(!request.headers().contains_key(CONTENT_LANGUAGE));
                assert!(!request.headers().contains_key(CONTENT_LOCATION));
            } else {
                assert_eq!(request.method(), Method::POST);
                assert_eq!(request.body().unwrap().as_bytes().unwrap(), b"payload");
            }
        }
        let mut request = reqwest::Client::new()
            .get("https://public.test/start")
            .header(AUTHORIZATION, "Bearer secret")
            .header(COOKIE, "session=secret")
            .build()
            .unwrap();
        prepare_redirect(
            &mut request,
            StatusCode::FOUND,
            Url::parse("https://public.test/end").unwrap(),
        );
        assert!(request.headers().contains_key(AUTHORIZATION));
        assert!(request.headers().contains_key(COOKIE));
        prepare_redirect(
            &mut request,
            StatusCode::FOUND,
            Url::parse("http://public.test/end").unwrap(),
        );
        assert!(!request.headers().contains_key(AUTHORIZATION));
        assert!(!request.headers().contains_key(COOKIE));
        assert!(!request.headers().contains_key(REFERER));

        // Fetch Standard §4.4: HEAD stays HEAD across every redirect status,
        // and non-POST methods (e.g. PUT) are preserved on 301/302/307/308
        // while 303 rewrites them to a bodyless GET.
        for status in [301, 302, 303, 307, 308] {
            let mut head = reqwest::Client::new()
                .head("https://public.test/meta")
                .build()
                .unwrap();
            prepare_redirect(
                &mut head,
                StatusCode::from_u16(status).unwrap(),
                Url::parse("https://public.test/meta2").unwrap(),
            );
            assert_eq!(head.method(), Method::HEAD, "HEAD must survive {status}");

            let mut put = reqwest::Client::new()
                .put("https://public.test/item")
                .header(CONTENT_TYPE, "text/plain")
                .body("updated")
                .build()
                .unwrap();
            prepare_redirect(
                &mut put,
                StatusCode::from_u16(status).unwrap(),
                Url::parse("https://public.test/item2").unwrap(),
            );
            if status == 303 {
                assert_eq!(put.method(), Method::GET);
                assert!(put.body().is_none());
                assert!(!put.headers().contains_key(CONTENT_TYPE));
            } else {
                assert_eq!(put.method(), Method::PUT, "PUT must survive {status}");
                assert_eq!(put.body().unwrap().as_bytes().unwrap(), b"updated");
            }
        }
    }

    #[tokio::test]
    async fn active_http_proxy_still_checks_local_dns_before_sending() {
        crate::proxy_config::ensure_crypto_provider();
        use crate::proxy_config::{ProxyConfig, ProxyMode, ProxyProtocol};
        let proxy = MockServer::start().await;
        Mock::given(path("/"))
            .respond_with(ResponseTemplate::new(200).set_body_string("proxy resolves remotely"))
            .mount(&proxy)
            .await;
        let config = ProxyConfig {
            mode: ProxyMode::Manual,
            protocol: ProxyProtocol::Http,
            host: "127.0.0.1".into(),
            port: proxy.address().port(),
            username: None,
            password: None,
            bypass: vec![],
            proxy_websockets: true,
        };
        let make_builder = |url: &str| {
            config
                .apply_reqwest_policy(
                    reqwest::Client::builder().timeout(Duration::from_secs(3)),
                    url,
                )
                .map(|(builder, _)| builder)
                .map_err(|error| error.to_string())
        };
        for private in [false, true] {
            let request = make_builder("http://public.test/")
                .unwrap()
                .build()
                .unwrap()
                .get("http://public.test/")
                .build()
                .unwrap();
            let result = send_checked(request, None, make_builder, |url| async move {
                CheckedHost::resolve_with(&url, |_, port| async move {
                    Ok(vec![SocketAddr::new(
                        if private { "127.0.0.1" } else { "8.8.8.8" }
                            .parse()
                            .unwrap(),
                        port,
                    )])
                })
                .await
            })
            .await;
            if private {
                assert!(result.unwrap_err().starts_with(PRIVATE_ADDRESS_PREFIX));
            } else {
                // The public address is checked/pinned, but the local proxy
                // still receives the hostname and owns remote resolution.
                assert_eq!(
                    result.unwrap().text().await.unwrap(),
                    "proxy resolves remotely"
                );
            }
        }
        assert_eq!(proxy.received_requests().await.unwrap().len(), 1);
    }

    async fn redirect_pair(status: u16) -> (MockServer, MockServer) {
        let first = MockServer::start().await;
        let second = MockServer::start().await;
        Mock::given(path("/start"))
            .respond_with(
                ResponseTemplate::new(status)
                    .insert_header("Location", format!("{}/end", second.uri())),
            )
            .mount(&first)
            .await;
        Mock::given(path("/same"))
            .respond_with(
                ResponseTemplate::new(status)
                    .insert_header("Location", format!("{}/end", first.uri())),
            )
            .mount(&first)
            .await;
        for server in [&first, &second] {
            Mock::given(path("/end"))
                .respond_with(ResponseTemplate::new(200).set_body_string("done"))
                .mount(server)
                .await;
        }
        (first, second)
    }

    fn credential_request(url: String) -> Request {
        crate::proxy_config::ensure_crypto_provider();
        reqwest::Client::new()
            .get(url)
            .header("Authorization", "Bearer secret-token")
            .header("X-Api-Key", "secret-key")
            .header("Api-Key", "secret-key")
            .header("Access-Token", "secret-token")
            .header("access_token", "secret-token")
            .header("X-Goog-Api-Key", "secret-key")
            .header("X-Auth-Token", "secret-token")
            .header("Cookie", "sid=secret")
            .header("Accept", "application/json")
            .header("X-Trace-Id", "trace-1")
            .build()
            .unwrap()
    }

    #[test]
    fn credential_header_names_cover_api_key_and_token_variants() {
        for name in [
            "Authorization",
            "proxy-authorization",
            "Cookie",
            "x-api-key",
            "API-KEY",
            "apikey",
            "api_key",
            "access-token",
            "access_token",
            "Private-Token",
            "X-Goog-Api-Key",
            "X-Auth-Token",
            "X-Amz-Security-Token",
            "X-Client-Secret",
            "X-Session-Id",
            "X-Signature",
        ] {
            assert!(is_credential_header(name), "{name} must be stripped");
        }
        for name in [
            "Accept",
            "Content-Type",
            "User-Agent",
            "X-Trace-Id",
            "Keep-Alive",
        ] {
            assert!(!is_credential_header(name), "{name} must be kept");
        }
    }

    #[tokio::test]
    async fn plugin_dns_errors_keep_timeouts_distinct_without_the_destination() {
        let timeout = Duration::from_millis(1);
        let stalled = resolve_plugin_destination(timeout, std::future::pending()).await;
        assert_eq!(
            stalled.unwrap_err(),
            "request failed: DNS resolution timed out"
        );
        let url = Url::parse("https://public.test/api?key=synthetic-query-value").unwrap();
        let failed = CheckedHost::resolve_with(&url, |_, _| async {
            Err(std::io::Error::other("DNS unavailable"))
        });
        assert_eq!(
            resolve_plugin_destination(timeout, failed)
                .await
                .unwrap_err(),
            "request failed: destination denied"
        );
    }

    #[tokio::test]
    async fn plugin_hop_uses_one_proxy_snapshot_and_keeps_literal_checks() {
        use crate::proxy_config::{apply_current, ProxyConfig, ProxyMode, NETWORK_ENV_TEST};
        let _guard = NETWORK_ENV_TEST.lock().await;
        let proxy = MockServer::start().await;
        let origin = MockServer::start().await;
        Mock::given(path("/file"))
            .respond_with(ResponseTemplate::new(200).set_body_string("through-proxy"))
            .mount(&proxy)
            .await;
        let endpoint = format!("{}/file?key=synthetic-query-value", origin.uri());
        apply_current(ProxyConfig {
            mode: ProxyMode::Manual,
            host: "127.0.0.1".into(),
            port: proxy.address().port(),
            bypass: vec![],
            ..ProxyConfig::default()
        })
        .unwrap();
        let refused = send_with_checked_redirects(
            credential_request(endpoint.clone()),
            |_| Ok(reqwest::Client::builder()),
            |_| false,
            |_| Ok(()),
        )
        .await
        .unwrap_err();
        assert!(proxy.received_requests().await.unwrap().is_empty());
        let result = send_with_checked_redirects(
            credential_request(endpoint),
            |_| Ok(reqwest::Client::builder()),
            |_| {
                // A concurrent policy change applies to the next hop only.
                apply_current(ProxyConfig::default()).unwrap();
                true
            },
            |_| Ok(()),
        )
        .await
        .unwrap();
        assert_eq!(result.text().await.unwrap(), "through-proxy");
        assert!(origin.received_requests().await.unwrap().is_empty());
        assert_eq!(refused, "request failed: destination denied");
    }

    #[tokio::test]
    async fn cross_origin_redirects_drop_every_credential_header_and_the_referer() {
        let _guard = crate::proxy_config::NETWORK_ENV_TEST.lock().await;
        crate::proxy_config::apply_current(crate::proxy_config::ProxyConfig::default()).unwrap();
        let (first, second) = redirect_pair(302).await;
        let authorized = std::sync::Mutex::new(Vec::new());
        let response = send_with_checked_redirects(
            credential_request(format!("{}/start", first.uri())),
            |_| Ok(reqwest::Client::builder()),
            |url| host_is_private(url.as_str()),
            |next| {
                authorized
                    .lock()
                    .unwrap()
                    .push((next.method().clone(), next.url().to_string()));
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            *authorized.lock().unwrap(),
            vec![(Method::GET, format!("{}/end", second.uri()))]
        );
        let received = second.received_requests().await.unwrap();
        assert_eq!(received.len(), 1);
        for name in [
            "authorization",
            "x-api-key",
            "api-key",
            "access-token",
            "access_token",
            "x-goog-api-key",
            "x-auth-token",
            "cookie",
            "referer",
        ] {
            assert!(!received[0].headers.contains_key(name), "{name} leaked");
        }
        assert_eq!(received[0].headers["accept"], "application/json");
        assert_eq!(received[0].headers["x-trace-id"], "trace-1");
        // The first hop still carried them.
        assert_eq!(
            first.received_requests().await.unwrap()[0].headers["x-api-key"],
            "secret-key"
        );
        crate::proxy_config::reset_uninitialized();
    }

    #[tokio::test]
    async fn same_origin_redirects_keep_credential_headers() {
        let _guard = crate::proxy_config::NETWORK_ENV_TEST.lock().await;
        crate::proxy_config::apply_current(crate::proxy_config::ProxyConfig::default()).unwrap();
        let (first, _second) = redirect_pair(307).await;
        let response = send_with_checked_redirects(
            credential_request(format!("{}/same", first.uri())),
            |_| Ok(reqwest::Client::builder()),
            |url| host_is_private(url.as_str()),
            |_| Ok(()),
        )
        .await
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let received = first.received_requests().await.unwrap();
        assert_eq!(received.len(), 2);
        assert_eq!(received[1].headers["x-api-key"], "secret-key");
        assert_eq!(received[1].headers["authorization"], "Bearer secret-token");
        crate::proxy_config::reset_uninitialized();
    }

    #[tokio::test]
    async fn a_refused_hop_is_never_contacted() {
        let _guard = crate::proxy_config::NETWORK_ENV_TEST.lock().await;
        crate::proxy_config::apply_current(crate::proxy_config::ProxyConfig::default()).unwrap();
        let (first, second) = redirect_pair(302).await;
        let error = send_with_checked_redirects(
            credential_request(format!("{}/start", first.uri())),
            |_| Ok(reqwest::Client::builder()),
            |url| host_is_private(url.as_str()),
            |_| Err("hop denied".into()),
        )
        .await
        .unwrap_err();
        assert_eq!(error, "hop denied");
        assert!(second.received_requests().await.unwrap().is_empty());
        crate::proxy_config::reset_uninitialized();
    }

    #[tokio::test]
    async fn non_http_redirects_and_unreplayable_307_bodies_are_refused() {
        let _guard = crate::proxy_config::NETWORK_ENV_TEST.lock().await;
        crate::proxy_config::apply_current(crate::proxy_config::ProxyConfig::default()).unwrap();
        let server = MockServer::start().await;
        Mock::given(path("/file"))
            .respond_with(
                ResponseTemplate::new(302).insert_header("Location", "file:///etc/passwd"),
            )
            .mount(&server)
            .await;
        Mock::given(path("/upload"))
            .respond_with(ResponseTemplate::new(307).insert_header("Location", "/end"))
            .mount(&server)
            .await;
        Mock::given(path("/see-other"))
            .respond_with(ResponseTemplate::new(303).insert_header("Location", "/end"))
            .mount(&server)
            .await;
        Mock::given(path("/end"))
            .respond_with(ResponseTemplate::new(200))
            .mount(&server)
            .await;
        let error = send_with_checked_redirects(
            reqwest::Client::new()
                .get(format!("{}/file", server.uri()))
                .build()
                .unwrap(),
            |_| Ok(reqwest::Client::builder()),
            |url| host_is_private(url.as_str()),
            |_| Ok(()),
        )
        .await
        .unwrap_err();
        assert!(error.contains("non-HTTP(S)"));

        let streamed = |url: String| {
            let chunks: Vec<Result<Vec<u8>, std::io::Error>> = vec![Ok(b"payload".to_vec())];
            reqwest::Client::new()
                .post(url)
                .body(reqwest::Body::wrap_stream(futures_util::stream::iter(
                    chunks,
                )))
                .build()
                .unwrap()
        };
        let error = send_with_checked_redirects(
            streamed(format!("{}/upload", server.uri())),
            |_| Ok(reqwest::Client::builder()),
            |url| host_is_private(url.as_str()),
            |_| Ok(()),
        )
        .await
        .unwrap_err();
        assert!(error.contains("cannot be replayed"));

        // 303 turns the unreplayable POST into a bodyless GET, which is fine.
        let response = send_with_checked_redirects(
            streamed(format!("{}/see-other", server.uri())),
            |_| Ok(reqwest::Client::builder()),
            |url| host_is_private(url.as_str()),
            |next| {
                assert_eq!(next.method(), Method::GET);
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        crate::proxy_config::reset_uninitialized();
    }
}
