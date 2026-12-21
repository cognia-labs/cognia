// Webhook hook handler — HTTP POST the JSON event payload to a configured URL
// and interpret the response with the SAME decision protocol as command
// handlers (`super::command::parse_zero_exit_output`):
//
//   2xx + JSON body  → permissionDecision / additionalContext drive the outcome
//   2xx + plain text → AllowWithContext (the text becomes additional context)
//   2xx + empty      → Allow
//   non-2xx          → a failure naming the status
//   timeout / error  → a timeout or unreachable-endpoint failure
//
// Whether a failure blocks is the entry's policy (`apply_failure_contract`);
// the texts match the TypeScript kernel's (`hooks/failure-contract-conformance.json`).
//
// Timeouts honour the per-hook `timeout` (seconds) capped at the shared hard
// cap, defaulting to 5s — identical to command handlers.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, SocketAddr};
use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;

use super::types::HookOutcome;

const DEFAULT_TIMEOUT_SECS: u64 = 5;
const HARD_TIMEOUT_CAP_SECS: u64 = 30;
pub const HOOK_PII_BLOCK_REASON: &str = "Hook data blocked by the PII redaction gate";

fn is_valid_env_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Interpolate `$VAR` / `${VAR}` references in HTTP hook headers using ONLY
/// environment variables explicitly named in `allowed_env_vars`. Mirrors
/// `packages/hooks-kernel/src/http.ts:interpolateHookHeaders`.
pub fn interpolate_hook_headers_with<F>(
    headers: &HashMap<String, String>,
    allowed_env_vars: &[String],
    mut lookup_env: F,
) -> Result<HashMap<String, String>, String>
where
    F: FnMut(&str) -> Option<String>,
{
    static ENV_REF: OnceLock<Regex> = OnceLock::new();
    let re = ENV_REF.get_or_init(|| {
        Regex::new(r"\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))")
            .expect("static env ref regex")
    });
    let allowed: HashSet<&str> = allowed_env_vars
        .iter()
        .map(String::as_str)
        .filter(|name| is_valid_env_name(name))
        .collect();
    let mut out = HashMap::with_capacity(headers.len());
    let mut seen_lower = HashSet::with_capacity(headers.len());
    for (key, raw_value) in headers {
        if key.chars().any(|c| matches!(c, '\r' | '\n' | '\0')) {
            return Err(format!("invalid header name \"{key}\""));
        }
        let lower = key.to_ascii_lowercase();
        if !seen_lower.insert(lower) {
            return Err(format!("duplicate header \"{key}\""));
        }
        let value = if allowed.is_empty() {
            raw_value.clone()
        } else {
            re.replace_all(raw_value, |caps: &regex::Captures<'_>| {
                let name = caps
                    .get(1)
                    .or_else(|| caps.get(2))
                    .map(|m| m.as_str())
                    .unwrap_or("");
                if allowed.contains(name) {
                    lookup_env(name).unwrap_or_default()
                } else {
                    caps.get(0).map(|m| m.as_str()).unwrap_or("").to_string()
                }
            })
            .into_owned()
        };
        if value.chars().any(|c| matches!(c, '\r' | '\n' | '\0')) {
            return Err(format!(
                "header \"{key}\" contains forbidden control characters"
            ));
        }
        out.insert(key.clone(), value);
    }
    Ok(out)
}

fn contains_sensitive_data(value: &str) -> bool {
    static SENSITIVE: OnceLock<Regex> = OnceLock::new();
    SENSITIVE
        .get_or_init(|| {
            Regex::new(concat!(
                r"(?i)(?:",
                r"[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}",
                r"|\b\d{3}-\d{2}-\d{4}\b",
                r"|\b\d{17}[0-9x]\b",
                r"|\b(?:sk-(?:ant-|proj-)?[a-z0-9_-]{16,}|gh[ops]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|xox[abprs]-[a-z0-9-]{10,}|akia[a-z0-9]{16})\b",
                r"|\beyj[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+\b",
                r"|-----begin (?:[a-z0-9]+ )*private key-----",
                r#"|\b(?:api[_-]?key|apikey|secret|token|bearer|password)\b\s*[:=]\s*["']?[^\s"']{20,}"#,
                r")"
            ))
            .expect("static hook PII regex")
        })
        .is_match(value)
}

fn wildcard_matches(pattern: &str, value: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let v: Vec<char> = value.chars().collect();
    let (mut pi, mut vi) = (0usize, 0usize);
    let (mut star_pi, mut star_vi) = (None, 0usize);
    while vi < v.len() {
        if pi < p.len() && p[pi] == v[vi] {
            pi += 1;
            vi += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            pi += 1;
            star_vi = vi;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_vi += 1;
            vi = star_vi;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn hostname_pattern_matches(pattern_host: &str, target_host: &str) -> bool {
    let p = pattern_host.trim_end_matches('.').to_ascii_lowercase();
    let t = target_host.trim_end_matches('.').to_ascii_lowercase();
    if p == t {
        return true;
    }
    if let Some(suffix) = p.strip_prefix('*') {
        if suffix.starts_with('.') {
            return t.ends_with(suffix) && t.len() > suffix.len();
        }
    }
    false
}

/// One `allowedHttpHookUrls` entry split into its origin and path pattern.
struct AllowedHttpHookUrlPattern<'a> {
    /// Lower-case, without `://`.
    scheme: String,
    host: &'a str,
    /// Empty for the scheme's default port.
    port: &'a str,
    path: &'a str,
}

/// Split one `allowedHttpHookUrls` entry, or `None` when it can match nothing.
/// Mirrors `parseAllowedHttpHookUrlPattern` in `packages/hooks-kernel/src/http-url.ts`.
fn parse_allowed_http_hook_url_pattern(raw: &str) -> Option<AllowedHttpHookUrlPattern<'_>> {
    let (scheme_raw, after_scheme) = raw.trim().split_once("://")?;
    if scheme_raw.is_empty() {
        return None;
    }
    let scheme = scheme_raw.to_ascii_lowercase();
    let (authority, path) = match after_scheme.find('/') {
        Some(idx) => (&after_scheme[..idx], &after_scheme[idx..]),
        None => (after_scheme, "*"),
    };
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let (host, port) = if authority.starts_with('[') {
        let close = authority.find(']')?;
        let rest = &authority[close + 1..];
        if rest.is_empty() {
            (&authority[..=close], "")
        } else {
            (&authority[..=close], rest.strip_prefix(':')?)
        }
    } else if let Some((host, port)) = authority.rsplit_once(':') {
        (host, port)
    } else {
        (authority, "")
    };
    if host.contains('*') && !host.starts_with("*.") {
        return None;
    }
    let default_port = if scheme == "https" { "443" } else { "80" };
    let port = if port == default_port { "" } else { port };
    Some(AllowedHttpHookUrlPattern {
        scheme,
        host,
        port,
        path,
    })
}

/// Origin-safe check whether `url` matches any entry in `allowed_http_hook_urls`.
/// Mirrors `matchesAllowedHttpHookUrl` in `packages/hooks-kernel/src/http-url.ts`.
pub fn matches_allowed_http_hook_url(url: &str, patterns: &[String]) -> bool {
    let Ok(target) = reqwest::Url::parse(url) else {
        return false;
    };
    if !target.username().is_empty() || target.password().is_some() {
        return false;
    }
    let Some(target_host) = target.host_str() else {
        return false;
    };
    let target_port = target.port().map(|p| p.to_string()).unwrap_or_default();
    let target_path = match target.query() {
        Some(q) => format!("{}?{q}", target.path()),
        None => target.path().to_string(),
    };
    patterns.iter().any(|raw| {
        parse_allowed_http_hook_url_pattern(raw).is_some_and(|pattern| {
            pattern.scheme == target.scheme()
                && hostname_pattern_matches(pattern.host, target_host)
                && pattern.port == target_port
                && wildcard_matches(pattern.path, &target_path)
        })
    })
}

/// Whether every URL `inner` admits is also admitted by `outer`. Patterns only
/// have `*` wildcards, so `outer` covers `inner` exactly when `outer` matches
/// the text of `inner` with each of `inner`'s `*` taken literally. Mirrors
/// `allowedHttpHookUrlPatternCovers` in `packages/hooks-kernel/src/http-url.ts`.
pub fn allowed_http_hook_url_pattern_covers(outer: &str, inner: &str) -> bool {
    let (Some(outer), Some(inner)) = (
        parse_allowed_http_hook_url_pattern(outer),
        parse_allowed_http_hook_url_pattern(inner),
    ) else {
        return false;
    };
    outer.scheme == inner.scheme
        && outer.port == inner.port
        && hostname_pattern_matches(outer.host, inner.host)
        && wildcard_matches(outer.path, inner.path)
}

/// Narrow an `allowedHttpHookUrls` ceiling by another scope's list: keep each
/// entry of either list that some entry of the other covers, once. A user
/// entry inside a managed wildcard survives; two entries that only partly
/// overlap are dropped, so the result never admits a URL either list refuses.
/// Mirrors `narrowAllowedHttpHookUrls` in `packages/hooks-kernel/src/http-url.ts`.
pub fn narrow_allowed_http_hook_urls(
    current: Option<Vec<String>>,
    next: Vec<String>,
) -> Vec<String> {
    let Some(current) = current else {
        return next;
    };
    let covered_by = |ceilings: &[String], entry: &String| {
        ceilings
            .iter()
            .any(|ceiling| allowed_http_hook_url_pattern_covers(ceiling, entry))
    };
    let mut kept: Vec<String> = Vec::new();
    for entry in next
        .iter()
        .filter(|entry| covered_by(&current, entry))
        .chain(current.iter().filter(|entry| covered_by(&next, entry)))
    {
        if !kept.contains(entry) {
            kept.push(entry.clone());
        }
    }
    kept
}

/// An IP-literal host as `Url::host_str` spells it (IPv6 in brackets).
fn host_ip(host: &str) -> Option<IpAddr> {
    host.strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .unwrap_or(host)
        .parse()
        .ok()
}

/// Whether a resolved (or literal) address is on this machine: 127.0.0.0/8,
/// `::1`, or an IPv4-mapped 127.0.0.0/8 address.
fn is_loopback_ip(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || v6
                    .to_ipv4_mapped()
                    .is_some_and(|mapped| mapped.is_loopback())
        }
    }
}

/// Loopback destinations a hook may name: `localhost` or a loopback literal.
/// A hook server on this machine is the ordinary Claude Code setup, so these
/// are allowed over `http` as well as `https` and are always dialled directly,
/// never through the proxy. Mirrors `isLoopbackHookHost`.
fn is_loopback_hook_host(host: &str) -> bool {
    match host_ip(host) {
        Some(ip) => is_loopback_ip(&ip),
        None => host.trim_end_matches('.').eq_ignore_ascii_case("localhost"),
    }
}

/// Private, link-local, metadata and reserved hosts, judged from the URL alone.
/// Names are left to DNS, except the ones that only ever mean a local network.
fn is_private_or_reserved_hook_host(host: &str) -> bool {
    match host_ip(host) {
        Some(ip) => cognia_net::egress::is_forbidden_dest_ip(&ip),
        None => {
            let name = host.trim_end_matches('.').to_ascii_lowercase();
            name.is_empty()
                || name == "localhost"
                || name.ends_with(".localhost")
                || name.ends_with(".local")
        }
    }
}

fn url_refusal(url: &reqwest::Url) -> Option<&'static str> {
    if !url.username().is_empty() || url.password().is_some() {
        return Some("HTTP hook URL must not embed credentials");
    }
    let host = url.host_str().unwrap_or("");
    if !host.is_empty() && is_loopback_hook_host(host) {
        return (!matches!(url.scheme(), "http" | "https"))
            .then_some("HTTP hook URL must use http or https");
    }
    if url.scheme() != "https" {
        return Some("HTTP hook requires HTTPS for an endpoint other than this machine");
    }
    is_private_or_reserved_hook_host(host).then_some("HTTP hook blocked a private or reserved host")
}

/// Why `url` can never be a hook destination, decided from the URL alone, or
/// `None` when only DNS can tell. The handler refuses with this reason before
/// any network I/O, and the settings merge reports it as a diagnostic. Mirrors
/// `hookUrlRefusal` in `packages/hooks-kernel/src/http-url.ts`.
pub fn hook_url_refusal(url: &str) -> Option<&'static str> {
    match reqwest::Url::parse(url) {
        Ok(parsed) => url_refusal(&parsed),
        Err(_) => Some("invalid hook URL"),
    }
}

/// POST `payload_json` to `url` with the configured `headers` and `timeout`,
/// returning the merged hook outcome.
pub async fn run_webhook_handler(
    url: &str,
    headers: &HashMap<String, String>,
    allowed_env_vars: &[String],
    allowed_http_hook_urls: Option<&[String]>,
    configured_timeout: Option<u64>,
    payload_json: &str,
) -> HookOutcome {
    let parsed = match reqwest::Url::parse(url) {
        Ok(u) => u,
        Err(_) => return HookOutcome::network("invalid hook URL"),
    };
    if let Some(refusal) = url_refusal(&parsed) {
        return HookOutcome::network(refusal);
    }
    if let Some(patterns) = allowed_http_hook_urls {
        if !matches_allowed_http_hook_url(url, patterns) {
            return HookOutcome::network("URL is not permitted by allowedHttpHookUrls");
        }
    }

    // Rust-hosted external-agent hooks must enforce the same fail-closed
    // outbound boundary as the SDK-native sidecar runner. The payload is the
    // complete serialized JSON tree, so scanning it covers every string leaf.
    if contains_sensitive_data(payload_json) {
        return HookOutcome::Block {
            reason: HOOK_PII_BLOCK_REASON.to_string(),
        };
    }

    let resolved_headers = match interpolate_hook_headers_with(headers, allowed_env_vars, |name| {
        std::env::var(name).ok()
    }) {
        Ok(map) => map,
        Err(error) => return HookOutcome::network(error),
    };

    let timeout_secs = configured_timeout
        .unwrap_or(DEFAULT_TIMEOUT_SECS)
        .min(HARD_TIMEOUT_CAP_SECS);

    let timeout = Duration::from_secs(timeout_secs);
    let loopback = parsed.host_str().is_some_and(is_loopback_hook_host);
    let send = async {
        if loopback {
            send_loopback(&parsed, &resolved_headers, payload_json).await
        } else {
            let client = cognia_net::proxy_config::managed_client(reqwest::Client::builder(), url)
                .map_err(|error| error.to_string())?;
            cognia_net::guarded_http::send_pinned_public(
                hook_request(&client, url, &resolved_headers, payload_json),
                cognia_net::guarded_http::PublicRedirects::None,
                |_| Ok(reqwest::Client::builder()),
                timeout,
            )
            .await
        }
    };
    webhook_outcome(send, timeout_secs).await
}

fn hook_request(
    client: &reqwest::Client,
    url: &str,
    headers: &HashMap<String, String>,
    payload_json: &str,
) -> reqwest::RequestBuilder {
    let has_content_type = headers
        .keys()
        .any(|k| k.eq_ignore_ascii_case("content-type"));
    let mut request = client.post(url).body(payload_json.to_owned());
    if !has_content_type {
        request = request.header("content-type", "application/json");
    }
    for (key, value) in headers {
        request = request.header(key, value);
    }
    request
}

/// POST to a hook server on this machine: direct (a proxy would dial the
/// loopback address from its own host), no redirects, and `localhost` pinned
/// to what it resolves to now, only when every address is a loopback one. The
/// caller's deadline covers the whole exchange. Mirrors the TypeScript runner.
async fn send_loopback(
    target: &reqwest::Url,
    headers: &HashMap<String, String>,
    payload_json: &str,
) -> Result<reqwest::Response, String> {
    let host = target.host_str().ok_or("invalid hook URL")?;
    let port = target.port_or_known_default().ok_or("invalid hook URL")?;
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none());
    if host_ip(host).is_none() {
        let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host, port))
            .await
            .map_err(|_| format!("HTTP hook host {host} did not resolve"))?
            .collect();
        if addrs.is_empty() || !addrs.iter().all(|addr| is_loopback_ip(&addr.ip())) {
            return Err(format!(
                "HTTP hook host {host} did not resolve to a loopback address"
            ));
        }
        builder = builder.resolve_to_addrs(host, &addrs);
    }
    cognia_net::proxy_config::ensure_crypto_provider();
    let client = builder
        .build()
        .map_err(|error| format!("HTTP hook client could not be built: {error}"))?;
    hook_request(&client, target.as_str(), headers, payload_json)
        .send()
        .await
        .map_err(|error| error.without_url().to_string())
}

async fn webhook_outcome(
    send: impl std::future::Future<Output = Result<reqwest::Response, String>>,
    timeout_secs: u64,
) -> HookOutcome {
    let deadline = Duration::from_secs(timeout_secs);
    tokio::time::timeout(deadline, async {
        let resp = match send.await {
            Ok(resp) => resp,
            Err(err) if err == "public_request_timed_out" => {
                return HookOutcome::timeout(timeout_secs * 1000)
            }
            Err(err) => return HookOutcome::network(err),
        };
        parse_webhook_response(resp).await
    })
    .await
    .unwrap_or_else(|_| HookOutcome::timeout(timeout_secs * 1000))
}

async fn parse_webhook_response(resp: reqwest::Response) -> HookOutcome {
    let status = resp.status();
    if !status.is_success() {
        return HookOutcome::http_status(status.as_u16());
    }
    let body = match cognia_net::http_download::read_bounded_response(resp, 1024 * 1024).await {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(e) => return HookOutcome::network(e),
    };

    // Reuse the command-handler body parser so JSON `permissionDecision` /
    // `additionalContext` semantics are identical across handler types.
    super::command::parse_zero_exit_output(&body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn successful_status_requires_a_complete_body_before_the_deadline() {
        use crate::{apply_failure_contract, policy_for_entry, HookFailureKind, HookSource};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let _policy = POLICY.lock().await;
        cognia_net::proxy_config::ensure_crypto_provider();
        cognia_net::proxy_config::apply_current(Default::default()).unwrap();
        for (length, stall, expected) in [
            (0, false, None),
            (10, false, Some(HookFailureKind::Network)),
            (1024 * 1024 + 1, true, Some(HookFailureKind::Network)),
            (10, true, Some(HookFailureKind::Timeout)),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let server = tokio::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n{}") {
                    assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
                }
                let response = format!("HTTP/1.1 200 OK\r\nContent-Length: {length}\r\n\r\n");
                stream.write_all(response.as_bytes()).await.unwrap();
                if stall {
                    // Keep the body open until the client times out.
                    let _ = stream.read_u8().await;
                }
            });
            // Exercise response handling independently of the public-destination guard.
            let client =
                cognia_net::proxy_config::managed_client(reqwest::Client::builder(), &url).unwrap();
            let outcome = webhook_outcome(
                async {
                    client
                        .post(&url)
                        .body("{}")
                        .send()
                        .await
                        .map_err(|e| e.to_string())
                },
                1,
            )
            .await;
            tokio::time::timeout(Duration::from_secs(2), server)
                .await
                .unwrap()
                .unwrap();
            let Some(expected) = expected else {
                assert_eq!(outcome, HookOutcome::Allow);
                continue;
            };
            assert!(
                matches!(outcome, HookOutcome::Failed { kind, .. } if kind == expected),
                "{outcome:?}"
            );
            for (source, closed) in [
                (HookSource::User, false),
                (HookSource::User, true),
                (HookSource::Managed, false),
            ] {
                let applied =
                    apply_failure_contract(policy_for_entry(Some(source), closed), outcome.clone());
                assert_eq!(
                    matches!(applied, HookOutcome::FailedClosed { .. }),
                    closed || source == HookSource::Managed
                );
            }
        }
    }

    /// Tests that replace the process-wide proxy policy run one at a time.
    static POLICY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    fn network_detail(outcome: &HookOutcome) -> String {
        match outcome {
            HookOutcome::Failed {
                kind: crate::HookFailureKind::Network,
                ..
            } => format!("{outcome:?}"),
            other => panic!("expected a network failure, got {other:?}"),
        }
    }

    #[test]
    fn hook_url_refusal_matches_the_typescript_kernel() {
        for (url, expected) in [
            ("https://hooks.example/stop", None),
            ("http://localhost:9000/stop", None),
            ("https://localhost./stop", None),
            ("http://127.0.0.1/stop", None),
            ("http://127.9.8.7/stop", None),
            ("http://[::1]:9000/stop", None),
            ("http://[::ffff:127.0.0.1]/stop", None),
            ("https://0x7f000001/stop", None),
            ("not a url", Some("invalid hook URL")),
            (
                "https://u:p@hooks.example/stop",
                Some("HTTP hook URL must not embed credentials"),
            ),
            (
                "http://u@localhost/stop",
                Some("HTTP hook URL must not embed credentials"),
            ),
            (
                "ws://localhost/stop",
                Some("HTTP hook URL must use http or https"),
            ),
            (
                "http://hooks.example/stop",
                Some("HTTP hook requires HTTPS for an endpoint other than this machine"),
            ),
            (
                "http://192.168.1.2/stop",
                Some("HTTP hook requires HTTPS for an endpoint other than this machine"),
            ),
            (
                "https://192.168.1.2/stop",
                Some("HTTP hook blocked a private or reserved host"),
            ),
            (
                "https://169.254.169.254/latest",
                Some("HTTP hook blocked a private or reserved host"),
            ),
            (
                "https://printer.local/stop",
                Some("HTTP hook blocked a private or reserved host"),
            ),
            (
                "https://app.localhost/stop",
                Some("HTTP hook blocked a private or reserved host"),
            ),
        ] {
            assert_eq!(hook_url_refusal(url), expected, "{url}");
        }
    }

    #[tokio::test]
    async fn webhook_refuses_plain_http_and_private_hosts_off_this_machine() {
        for url in ["http://hooks.example/stop", "https://10.0.0.5/stop"] {
            let outcome = run_webhook_handler(url, &HashMap::new(), &[], None, Some(1), "{}").await;
            assert!(
                network_detail(&outcome).contains(hook_url_refusal(url).unwrap()),
                "{outcome:?}"
            );
        }
    }

    #[tokio::test]
    async fn webhook_reaches_a_hook_server_on_this_machine_directly() {
        use cognia_net::proxy_config::{ProxyConfig, ProxyMode, ProxyProtocol};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let _policy = POLICY.lock().await;
        // A proxy that answers nothing: a request routed through it times out.
        let decoy = TcpListener::bind("127.0.0.1:0").await.unwrap();
        cognia_net::proxy_config::apply_current(ProxyConfig {
            mode: ProxyMode::Manual,
            protocol: ProxyProtocol::Http,
            host: "127.0.0.1".into(),
            port: decoy.local_addr().unwrap().port(),
            bypass: Vec::new(),
            ..Default::default()
        })
        .unwrap();

        for host in ["127.0.0.1", "localhost"] {
            let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{host}:{}/stop", server.local_addr().unwrap().port());
            let origin = tokio::spawn(async move {
                let (mut stream, _) = server.accept().await.unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n{}") {
                    assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
                }
                stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nlocal ctx")
                    .await
                    .unwrap();
                String::from_utf8(request).unwrap()
            });
            let outcome =
                run_webhook_handler(&url, &HashMap::new(), &[], None, Some(2), "{}").await;
            assert_eq!(
                outcome,
                HookOutcome::AllowWithContext {
                    additional_context: "local ctx".into()
                },
                "{url}"
            );
            let request = tokio::time::timeout(Duration::from_secs(2), origin)
                .await
                .unwrap()
                .unwrap();
            assert!(request.starts_with("POST /stop HTTP/1.1\r\n"), "{request}");
        }
        assert!(
            tokio::time::timeout(Duration::from_millis(50), decoy.accept())
                .await
                .is_err(),
            "a loopback hook must never reach the proxy"
        );
        cognia_net::proxy_config::apply_current(Default::default()).unwrap();
    }

    #[test]
    fn narrows_url_allowlists_by_pattern_cover() {
        let list = |items: &[&str]| items.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        for (outer, inner, expected) in [
            ("https://*.corp.com/*", "https://hooks.corp.com/*", true),
            ("https://*.corp.com/*", "https://*.eu.corp.com/a/*", true),
            ("https://*.corp.com/*", "https://corp.com/*", false),
            ("https://hooks.corp.com/*", "https://*.corp.com/*", false),
            (
                "https://hooks.corp.com",
                "https://hooks.corp.com/any/path",
                true,
            ),
            (
                "https://hooks.corp.com:443/*",
                "https://hooks.corp.com/x",
                true,
            ),
            (
                "https://hooks.corp.com/*",
                "https://hooks.corp.com:8443/x",
                false,
            ),
            ("https://hooks.corp.com/*", "http://hooks.corp.com/x", false),
            (
                "https://u@hooks.corp.com/*",
                "https://hooks.corp.com/x",
                false,
            ),
        ] {
            assert_eq!(
                allowed_http_hook_url_pattern_covers(outer, inner),
                expected,
                "{outer} covers {inner}"
            );
        }
        assert_eq!(
            narrow_allowed_http_hook_urls(None, list(&["https://a.test/*"])),
            list(&["https://a.test/*"])
        );
        assert_eq!(
            narrow_allowed_http_hook_urls(
                Some(list(&["https://*.corp.com/*", "https://b.test/*"])),
                list(&[
                    "https://hooks.corp.com/stop",
                    "https://b.test/*",
                    "https://evil.example/*"
                ]),
            ),
            list(&["https://hooks.corp.com/stop", "https://b.test/*"])
        );
        assert_eq!(
            narrow_allowed_http_hook_urls(
                Some(list(&["https://hooks.corp.com/a*"])),
                list(&["https://hooks.corp.com/*b"]),
            ),
            Vec::<String>::new()
        );
    }

    #[test]
    fn body_parser_reuse_blocks_on_deny() {
        let outcome = super::super::command::parse_zero_exit_output(
            r#"{"permissionDecision":"deny","decisionReason":"nope"}"#,
        );
        assert!(matches!(outcome, HookOutcome::Block { .. }));
    }

    #[test]
    fn body_parser_reuse_plain_text_is_context() {
        let outcome = super::super::command::parse_zero_exit_output("extra ctx");
        match outcome {
            HookOutcome::AllowWithContext { additional_context } => {
                assert_eq!(additional_context, "extra ctx");
            }
            _ => panic!("expected AllowWithContext"),
        }
    }

    #[test]
    fn blocks_sensitive_payload_before_network_io() {
        assert!(contains_sensitive_data(
            r#"{"prompt":"contact alice@example.com"}"#
        ));
        assert!(contains_sensitive_data(
            r#"{"token":"sk-proj-abcdefghijklmnop"}"#
        ));
        assert!(!contains_sensitive_data(
            r#"{"prompt":"summarize the local design"}"#
        ));
    }

    #[test]
    fn interpolates_only_allowlisted_env_vars_in_headers_and_rejects_crlf() {
        let headers = HashMap::from([
            (
                "Authorization".into(),
                "Bearer $HOOK_TOKEN ${OTHER_SECRET}".into(),
            ),
            ("X-Tenant".into(), "${TENANT_ID}".into()),
        ]);
        let allowed = vec!["HOOK_TOKEN".into(), "TENANT_ID".into()];
        let out = interpolate_hook_headers_with(&headers, &allowed, |k| match k {
            "HOOK_TOKEN" => Some("tok-123".into()),
            "OTHER_SECRET" => Some("leaked".into()),
            "TENANT_ID" => Some("acme".into()),
            _ => None,
        })
        .unwrap();
        assert_eq!(out["Authorization"], "Bearer tok-123 ${OTHER_SECRET}");
        assert_eq!(out["X-Tenant"], "acme");

        let injected = interpolate_hook_headers_with(&headers, &allowed, |k| match k {
            "HOOK_TOKEN" => Some("bad\r\nX-Injected: yes".into()),
            _ => None,
        });
        assert!(injected.is_err());
    }

    #[test]
    fn allowed_http_hook_urls_enforces_origin_and_path_boundaries() {
        let patterns = vec![
            "https://hooks.acme.com/v1/*".to_string(),
            "https://*.trusted.example/hook".to_string(),
        ];
        assert!(matches_allowed_http_hook_url(
            "https://hooks.acme.com/v1/pre",
            &patterns
        ));
        assert!(matches_allowed_http_hook_url(
            "https://sub.trusted.example/hook",
            &patterns
        ));
        assert!(!matches_allowed_http_hook_url(
            "https://hooks.acme.com.evil.com/v1/pre",
            &patterns
        ));
        assert!(!matches_allowed_http_hook_url(
            "https://hooks.acme.com@evil.com/v1/pre",
            &patterns
        ));
        assert!(!matches_allowed_http_hook_url(
            "https://trusted.example/hook",
            &patterns
        ));
    }
}
