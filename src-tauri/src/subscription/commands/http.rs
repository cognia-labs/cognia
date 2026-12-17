//! Proxy-aware transport for subscription quota requests.

use super::*;
use futures_util::StreamExt;

/// Perform an authenticated GET request to an arbitrary URL, merging in the
/// caller-supplied headers. Designed for balance/quota queries that the
/// renderer cannot make directly due to CORS.
///
/// Returns the response body as a UTF-8 string on 2xx. On non-2xx, returns
/// `Err("{status}: {body}")` so the renderer can surface the upstream error
/// message verbatim.
/// Build a proxy-aware reqwest client for an authed GET.
///
/// The previous bare `reqwest::Client::builder().build()` ignored the user's
/// proxy, so the free Anthropic usage endpoint (and relay quota GETs) silently
/// failed for anyone who can only reach those hosts via a proxy (CN / corporate
/// firewall) — a primary cause of "Claude 额度刷新无效". This mirrors
/// `proxy_config::proxy_http_request`: honour the configured proxy unless the
/// target is on the bypass list.
fn is_blocked_metadata_ipv4(v4: std::net::Ipv4Addr) -> bool {
    v4.is_link_local() || v4.is_unspecified() || v4 == std::net::Ipv4Addr::new(100, 100, 100, 200)
}

fn is_blocked_metadata_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => is_blocked_metadata_ipv4(v4),
        std::net::IpAddr::V6(v6) => {
            if v6.is_unspecified() {
                return true;
            }
            let segs = v6.segments();
            let is_link_local = (segs[0] & 0xffc0) == 0xfe80;
            let is_aws_imds_v6 = segs == [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254];
            let mapped = v6.to_ipv4_mapped().is_some_and(is_blocked_metadata_ipv4);
            // NAT64 well-known prefix 64:ff9b::/96 embeds an IPv4 in segments[6..8].
            let nat64 = segs[0] == 0x0064
                && segs[1] == 0xff9b
                && segs[2..6] == [0, 0, 0, 0]
                && is_blocked_metadata_ipv4(std::net::Ipv4Addr::new(
                    (segs[6] >> 8) as u8,
                    (segs[6] & 0xff) as u8,
                    (segs[7] >> 8) as u8,
                    (segs[7] & 0xff) as u8,
                ));
            // Deprecated IPv4-compatible IPv6 (::a.b.c.d) other than ::1 loopback.
            let ipv4_compat = !v6.is_loopback()
                && segs[0..6] == [0, 0, 0, 0, 0, 0]
                && is_blocked_metadata_ipv4(std::net::Ipv4Addr::new(
                    (segs[6] >> 8) as u8,
                    (segs[6] & 0xff) as u8,
                    (segs[7] >> 8) as u8,
                    (segs[7] & 0xff) as u8,
                ));
            is_link_local || is_aws_imds_v6 || mapped || nat64 || ipv4_compat
        }
    }
}

pub(crate) fn validate_authed_url(raw_url: &str) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(raw_url).map_err(|e| format!("invalid request URL: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        other => {
            return Err(format!(
                "unsupported URL scheme '{other}'; only http and https are allowed"
            ))
        }
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("embedded URL credentials are not allowed".into());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "request URL is missing a host".to_string())?;
    let host_lower = host.trim_end_matches('.').to_ascii_lowercase();
    if matches!(
        host_lower.as_str(),
        "metadata"
            | "metadata.google.internal"
            | "metadata.goog"
            | "metadata.azure.internal"
            | "metadata.tencentyun.com"
            | "instance-data"
    ) {
        return Err(format!(
            "requests to cloud metadata host '{host}' are not allowed"
        ));
    }
    if let Ok(ip) = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .parse::<std::net::IpAddr>()
    {
        if is_blocked_metadata_ip(ip) {
            return Err(format!(
                "requests to link-local or metadata IP '{ip}' are not allowed"
            ));
        }
    }
    Ok(parsed)
}

fn build_authed_client_for_parsed(
    parsed: &reqwest::Url,
    pinned_addrs: Option<&[std::net::SocketAddr]>,
) -> Result<reqwest::Client, String> {
    crate::proxy_config::ensure_crypto_provider();
    let mut builder = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none());
    if let (Some(host), Some(addrs)) = (parsed.host_str(), pinned_addrs) {
        builder = builder.resolve_to_addrs(host, addrs);
    }
    let (builder, _) = crate::proxy_config::apply_reqwest_policy(builder, parsed.as_str())
        .map_err(|error| error.to_string())?;
    builder
        .build()
        .map_err(|e| format!("http client build failed: {e}"))
}

pub(crate) fn build_authed_get_client(url: &str) -> Result<reqwest::Client, String> {
    let parsed = validate_authed_url(url)?;
    build_authed_client_for_parsed(&parsed, None)
}

fn validate_authed_headers(headers: &[AuthedGetHeader]) -> Result<(), String> {
    if headers.len() > AUTHED_REQUEST_MAX_HEADERS {
        return Err(format!(
            "too many request headers (maximum {AUTHED_REQUEST_MAX_HEADERS})"
        ));
    }
    for header in headers {
        if header.name.len() > AUTHED_REQUEST_MAX_HEADER_NAME_BYTES
            || header.value.len() > AUTHED_REQUEST_MAX_HEADER_VALUE_BYTES
        {
            return Err("request header exceeds size limit".into());
        }
        reqwest::header::HeaderName::from_bytes(header.name.as_bytes())
            .map_err(|_| format!("invalid request header name: {}", header.name))?;
        reqwest::header::HeaderValue::from_str(&header.value)
            .map_err(|_| format!("invalid request header value: {}", header.name))?;
    }
    Ok(())
}

pub(super) async fn send_authed_request(
    request: AuthedHttpRequest,
) -> Result<AuthedHttpResponse, String> {
    validate_authed_headers(&request.headers)?;
    let method = match request.method.to_ascii_uppercase().as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        _ => return Err("authenticated request method must be GET or POST".into()),
    };
    let timeout_ms = request.timeout_ms.clamp(1, 30_000);
    let max_body_bytes = request
        .max_body_bytes
        .clamp(1, AUTHED_REQUEST_MAX_BODY_BYTES);
    let parsed_url = validate_authed_url(&request.url)?;
    let route = crate::proxy_config::current()
        .and_then(|cfg| cfg.route_for(parsed_url.as_str()))
        .map_err(|error| error.to_string())?;
    let pinned_addrs = if matches!(route, crate::proxy_config::ProxyRouteSummary::Direct { .. }) {
        let host = parsed_url
            .host_str()
            .ok_or_else(|| "request URL is missing a host".to_string())?;
        let port = parsed_url
            .port_or_known_default()
            .ok_or_else(|| "request URL is missing a port".to_string())?;
        let raw_host = host.trim_start_matches('[').trim_end_matches(']');
        if raw_host.parse::<std::net::IpAddr>().is_ok() {
            None
        } else {
            let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((raw_host, port))
                .await
                .map_err(|error| format!("DNS resolution failed for '{raw_host}': {error}"))?
                .collect();
            if let Some(bad) = addrs.iter().find(|addr| is_blocked_metadata_ip(addr.ip())) {
                return Err(format!(
                    "host '{raw_host}' resolved to blocked metadata IP '{}'",
                    bad.ip()
                ));
            }
            (!addrs.is_empty()).then_some(addrs)
        }
    } else {
        None
    };
    let client = build_authed_client_for_parsed(&parsed_url, pinned_addrs.as_deref())?;
    let mut builder = client
        .request(method, parsed_url)
        .timeout(std::time::Duration::from_millis(timeout_ms));
    for header in &request.headers {
        builder = builder.header(header.name.as_str(), header.value.as_str());
    }
    if let Some(body) = request.body {
        if body.len() > AUTHED_REQUEST_MAX_BODY_BYTES {
            return Err("request body exceeds 1 MiB limit".into());
        }
        builder = builder.body(body);
    }

    let response = builder
        .send()
        .await
        .map_err(|error| format!("request failed: {error}"))?;
    let status = response.status().as_u16();
    if matches!(status, 301 | 302 | 303 | 307 | 308) {
        return Err(format!(
            "redirects are not followed for authenticated subscription requests (HTTP {status})"
        ));
    }
    let mut headers = Vec::with_capacity(response.headers().len().min(AUTHED_REQUEST_MAX_HEADERS));
    for (name, value) in response.headers().iter().take(AUTHED_REQUEST_MAX_HEADERS) {
        let value = value.to_str().unwrap_or_default();
        headers.push(AuthedHttpHeader {
            name: name.as_str().to_string(),
            value: value
                .chars()
                .take(AUTHED_REQUEST_MAX_HEADER_VALUE_BYTES)
                .collect(),
        });
    }

    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| format!("response read failed: {error}"))?;
        if bytes.len().saturating_add(chunk.len()) > max_body_bytes {
            return Err(format!("response body exceeds {max_body_bytes} byte limit"));
        }
        bytes.extend_from_slice(&chunk);
    }
    let body =
        String::from_utf8(bytes).map_err(|_| "response body is not valid UTF-8".to_string())?;

    Ok(AuthedHttpResponse {
        status,
        headers,
        body,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authed_get_client_builds_for_normal_and_bypass_urls() {
        crate::proxy_config::apply_current(crate::proxy_config::ProxyConfig::default()).unwrap();
        // The proxy-aware client must build for both a public host (proxy branch
        // consulted) and a loopback host (bypass branch). We don't make a real
        // network call; proxy attachment mirrors the tested `proxy_http_request`.
        assert!(
            build_authed_get_client("https://api.anthropic.com/api/oauth/usage").is_ok(),
            "client must build for a public URL"
        );
        assert!(
            build_authed_get_client("http://127.0.0.1:65535/x").is_ok(),
            "client must build for a bypassed loopback URL"
        );
    }

    #[test]
    fn authenticated_request_rejects_unsupported_methods_and_oversized_headers() {
        let headers = (0..=AUTHED_REQUEST_MAX_HEADERS)
            .map(|index| AuthedGetHeader {
                name: format!("x-test-{index}"),
                value: "ok".into(),
            })
            .collect::<Vec<_>>();
        assert!(validate_authed_headers(&headers).is_err());

        let request = AuthedHttpRequest {
            url: "https://example.com".into(),
            method: "DELETE".into(),
            headers: Vec::new(),
            body: None,
            timeout_ms: 1_000,
            max_body_bytes: 1_024,
        };
        let error = tokio::runtime::Runtime::new()
            .unwrap()
            .block_on(send_authed_request(request))
            .unwrap_err();
        assert!(error.contains("GET or POST"));
    }

    #[test]
    fn authed_request_blocks_unsafe_schemes_credentials_and_metadata_hosts() {
        for bad in [
            "file:///etc/passwd",
            "ftp://example.com/quota",
            "https://user:pass@api.example.com/quota",
            "http://169.254.169.254/latest/meta-data/",
            "http://[::ffff:169.254.169.254]/latest/meta-data/",
            "http://[fe80::1]/quota",
            "http://metadata.google.internal/computeMetadata/v1/",
            "http://metadata/",
            "http://metadata.tencentyun.com/latest/meta-data/",
            "http://[fd00:ec2::254]/latest/meta-data/",
            "http://100.100.100.200/latest/meta-data/",
            "http://[64:ff9b::169.254.169.254]/",
            "http://[::169.254.169.254]/",
            "http://0.0.0.0/",
            "http://[::]/",
        ] {
            assert!(
                build_authed_get_client(bad).is_err(),
                "expected URL to be rejected: {bad}"
            );
        }
    }

    #[tokio::test]
    async fn authed_request_refuses_http_redirects_instead_of_following_them() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        crate::proxy_config::apply_current(crate::proxy_config::ProxyConfig::default()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = socket.read(&mut buf).await;
            let _ = socket
                .write_all(
                    b"HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data/\r\nContent-Length: 0\r\n\r\n",
                )
                .await;
        });

        let request = AuthedHttpRequest {
            url: format!("http://{addr}/quota"),
            method: "GET".into(),
            headers: vec![AuthedGetHeader {
                name: "Authorization".into(),
                value: "Bearer secret-token".into(),
            }],
            body: None,
            timeout_ms: 5_000,
            max_body_bytes: 1_024,
        };
        let err = send_authed_request(request)
            .await
            .expect_err("302 redirect must be rejected");
        assert!(err.contains("redirects are not followed"), "got: {err}");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn authed_request_allows_304_not_modified_without_treating_it_as_redirect() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        crate::proxy_config::apply_current(crate::proxy_config::ProxyConfig::default()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = socket.read(&mut buf).await;
            let _ = socket
                .write_all(b"HTTP/1.1 304 Not Modified\r\nETag: \"v1\"\r\n\r\n")
                .await;
        });

        let response = send_authed_request(AuthedHttpRequest {
            url: format!("http://{addr}/quota"),
            method: "GET".into(),
            headers: vec![AuthedGetHeader {
                name: "If-None-Match".into(),
                value: "\"v1\"".into(),
            }],
            body: None,
            timeout_ms: 5_000,
            max_body_bytes: 1_024,
        })
        .await
        .expect("304 Not Modified should succeed");
        assert_eq!(response.status, 304);
        server.await.unwrap();
    }
}
