//! HTTP CONNECT and SOCKS5 tunneling for outbound WebSocket connections.
//!
//! `tokio-tungstenite` doesn't natively understand the user's proxy
//! settings, so when the user opts in to `proxy_websockets`, we do the
//! transport handshake ourselves and hand the resulting raw stream to
//! tungstenite's `client_async_tls_with_config`.
//!
//! Two paths:
//!   * HTTP / HTTPS proxy → open TCP to the proxy, send a CONNECT request,
//!     verify a 200 response.
//!   * SOCKS5 → use `tokio_socks::tcp::Socks5Stream::connect[_with_password]`.

use std::io::{Error as IoError, ErrorKind};
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

use super::{ProxyConfig, ProxyProtocol};

/// Per-stage connection setup timings (milliseconds) for diagnostics.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentedConnectionTiming {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dns_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tcp_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tls_ms: Option<u64>,
}

/// How long the loaded system roots are reused. Reading them on every tunnel
/// costs a keychain or directory scan; keeping them for good would miss a root
/// an administrator installs while the app runs.
const TLS_ROOTS_TTL: Duration = Duration::from_secs(10 * 60);

/// The TLS configuration for a proxy endpoint and for the timing probe.
fn shared_tls_config() -> Result<Arc<rustls::ClientConfig>, IoError> {
    static CONFIG: Mutex<Option<(Instant, Arc<rustls::ClientConfig>)>> = Mutex::new(None);
    let mut slot = CONFIG
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some((loaded, config)) = slot.as_ref() {
        if loaded.elapsed() < TLS_ROOTS_TTL {
            return Ok(Arc::clone(config));
        }
    }
    // A failed load is not kept: the next tunnel tries again.
    let config = Arc::new(load_tls_config()?);
    *slot = Some((Instant::now(), Arc::clone(&config)));
    Ok(config)
}

fn load_tls_config() -> Result<rustls::ClientConfig, IoError> {
    let mut roots = rustls::RootCertStore::empty();
    // One root rustls cannot read must not take the others with it.
    roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
    if roots.is_empty() {
        return Err(IoError::new(
            ErrorKind::NotFound,
            "no native TLS roots are available",
        ));
    }
    Ok(
        rustls::ClientConfig::builder_with_provider(
            rustls::crypto::ring::default_provider().into(),
        )
        .with_safe_default_protocol_versions()
        .map_err(|error| IoError::new(ErrorKind::InvalidData, error.to_string()))?
        .with_root_certificates(roots)
        .with_no_client_auth(),
    )
}

/// Measure DNS resolution, TCP (or proxy tunnel) setup, and TLS handshake times
/// independently for a target URL. Best-effort: stages that fail or time out
/// are left as `None` so callers always receive partial evidence.
pub async fn probe_connection_timing(
    url: &reqwest::Url,
    proxy_cfg: Option<&ProxyConfig>,
    timeout: Duration,
) -> SegmentedConnectionTiming {
    let mut timing = SegmentedConnectionTiming::default();
    // Each stage is written as it completes, so a deadline that ends a later
    // one keeps the evidence of those before it.
    let _ = tokio::time::timeout(
        timeout,
        time_connection_stages(url, proxy_cfg, timeout, &mut timing),
    )
    .await;
    timing
}

/// `None` as soon as a stage fails; `timing` holds what completed.
async fn time_connection_stages(
    url: &reqwest::Url,
    proxy_cfg: Option<&ProxyConfig>,
    timeout: Duration,
    timing: &mut SegmentedConnectionTiming,
) -> Option<()> {
    let port = url.port_or_known_default()?;
    let host = super::normalize_host_for_match(url.host_str()?);
    let elapsed_ms = |started: Instant| started.elapsed().as_millis() as u64;

    let stream: ProxyStream = if let Some(cfg) = proxy_cfg.filter(|cfg| cfg.is_active()) {
        let proxy_host = super::normalize_host_for_match(&cfg.host);
        let started = Instant::now();
        let _ = tokio::net::lookup_host((proxy_host.as_str(), cfg.port))
            .await
            .ok()?;
        timing.dns_ms = Some(elapsed_ms(started));

        let started = Instant::now();
        let tunnel = connect_via_proxy(cfg, &host, port).await.ok()?;
        timing.tcp_ms = Some(elapsed_ms(started));
        tunnel
    } else {
        let started = Instant::now();
        let mut addresses: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), port))
            .await
            .ok()?
            .collect();
        if addresses.is_empty() {
            return None;
        }
        timing.dns_ms = Some(elapsed_ms(started));
        // Prefer IPv4 first and fall back through resolved addresses so a
        // blackholed IPv6 route never stalls the timing probe.
        addresses.sort_by_key(|address| u8::from(!address.is_ipv4()));

        let per_address = (timeout / 2).max(Duration::from_millis(400));
        let started = Instant::now();
        let mut connected = None;
        for address in addresses.into_iter().take(4) {
            if let Ok(Ok(stream)) =
                tokio::time::timeout(per_address, TcpStream::connect(address)).await
            {
                connected = Some(stream);
                break;
            }
        }
        let tcp = connected?;
        timing.tcp_ms = Some(elapsed_ms(started));
        Box::new(tcp)
    };

    if url.scheme().eq_ignore_ascii_case("https") {
        let config = shared_tls_config().ok()?;
        let server_name = rustls::pki_types::ServerName::try_from(host).ok()?;
        let started = Instant::now();
        tokio_rustls::TlsConnector::from(config)
            .connect(server_name, stream)
            .await
            .ok()?;
        timing.tls_ms = Some(elapsed_ms(started));
    }
    Some(())
}

/// Box-erased AsyncRead+AsyncWrite stream so the caller doesn't have to
/// branch on which proxy variant produced it.
pub type ProxyStream = Box<dyn AsyncReadWrite + Unpin + Send>;

pub trait AsyncReadWrite: AsyncRead + AsyncWrite {}
impl<T: AsyncRead + AsyncWrite + ?Sized> AsyncReadWrite for T {}

/// Open a TCP/SOCKS5 stream to `target_host:target_port` via the configured
/// proxy. Caller is responsible for layering TLS on top for `wss://`.
///
/// Errors are returned as `String` so they slot into the existing Tauri
/// command error pattern.
pub async fn connect_via_proxy(
    cfg: &ProxyConfig,
    target_host: &str,
    target_port: u16,
) -> Result<ProxyStream, String> {
    if !cfg.is_active() {
        return Err("proxy is not active".to_string());
    }
    // A URL parser hands an IPv6 literal over in brackets. SOCKS5 would send
    // that as a name to look up.
    let target_host = super::strip_brackets(target_host);
    match cfg.protocol {
        ProxyProtocol::Http => connect_http_tunnel(cfg, target_host, target_port)
            .await
            .map_err(|e| format!("HTTP CONNECT tunnel failed: {e}")),
        ProxyProtocol::Https => connect_http_tunnel(cfg, target_host, target_port)
            .await
            .map_err(|e| format!("HTTPS CONNECT tunnel failed: {e}")),
        ProxyProtocol::Socks5 => connect_socks5(cfg, (target_host, target_port))
            .await
            .map_err(|e| format!("SOCKS5 tunnel failed: {e}")),
    }
}

/// Open a tunnel to an already-resolved address without delegating target DNS
/// to the proxy. HTTP(S) CONNECT uses an IP authority and SOCKS5 uses its binary
/// IP address form. A refusal is final: no hostname retry or direct fallback.
/// The caller owns destination policy checks and the overall dial timeout.
pub async fn connect_via_proxy_resolved(
    cfg: &ProxyConfig,
    target: SocketAddr,
) -> Result<ProxyStream, String> {
    if !cfg.is_active() {
        return Err("proxy is not active".to_string());
    }
    if cfg.protocol == ProxyProtocol::Socks5 {
        return connect_socks5(cfg, target)
            .await
            .map_err(|e| format!("SOCKS5 tunnel failed: {e}"));
    }
    connect_via_proxy(cfg, &target.ip().to_string(), target.port()).await
}

async fn connect_http_tunnel(
    cfg: &ProxyConfig,
    target_host: &str,
    target_port: u16,
) -> Result<ProxyStream, IoError> {
    let mut stream = BufReader::new(dial_proxy(cfg).await?);
    establish_connect_tunnel(&mut stream, cfg, target_host, target_port).await?;
    Ok(Box::new(stream))
}

/// Connect to the proxy itself: TCP, and TLS for an `https` proxy endpoint.
pub(super) async fn dial_proxy(cfg: &ProxyConfig) -> Result<ProxyStream, IoError> {
    if cfg.protocol == ProxyProtocol::Https {
        return dial_https_proxy(cfg, shared_tls_config()?).await;
    }
    let stream = TcpStream::connect(super::authority(&cfg.host, cfg.port)).await?;
    Ok(Box::new(stream))
}

async fn dial_https_proxy(
    cfg: &ProxyConfig,
    tls_config: Arc<rustls::ClientConfig>,
) -> Result<ProxyStream, IoError> {
    let tcp = TcpStream::connect(super::authority(&cfg.host, cfg.port)).await?;
    // The bare host, not the authority: `ServerName` takes a name or an IP,
    // never a bracketed one, and never a port.
    let server_name =
        rustls::pki_types::ServerName::try_from(super::normalize_host_for_match(&cfg.host))
            .map_err(|_| IoError::new(ErrorKind::InvalidInput, "invalid HTTPS proxy hostname"))?;
    let stream = tokio_rustls::TlsConnector::from(tls_config)
        .connect(server_name, tcp)
        .await
        .map_err(|error| IoError::new(ErrorKind::ConnectionAborted, error.to_string()))?;
    Ok(Box::new(stream))
}

async fn establish_connect_tunnel<S>(
    stream: &mut S,
    cfg: &ProxyConfig,
    target_host: &str,
    target_port: u16,
) -> Result<(), IoError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    // Bracketed authority: an IPv6 target written bare would make
    // `CONNECT ::1:443` — which a proxy reads as host `::1:443` with no port,
    // or rejects outright.
    let target = super::authority(target_host, target_port);
    let mut request =
        format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\nProxy-Connection: keep-alive\r\n");
    if let Some(auth) = cfg.basic_auth_header() {
        request.push_str(&format!("Proxy-Authorization: {auth}\r\n"));
    }
    request.push_str("\r\n");
    stream.write_all(request.as_bytes()).await?;
    stream.flush().await?;

    // The caller's BufReader retains any first tunnel bytes alongside the
    // response. Consume exactly the header, with a limit even if the final
    // read also contains its delimiter.
    let mut buf = Vec::with_capacity(512);
    loop {
        if buf.len() == 16 * 1024 {
            return Err(IoError::new(
                ErrorKind::InvalidData,
                "proxy response too large",
            ));
        }
        buf.push(stream.read_u8().await?);
        if buf.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    let header = String::from_utf8_lossy(&buf);
    let status_line = header.lines().next().unwrap_or("");
    let parts: Vec<&str> = status_line.split_whitespace().collect();
    let status: u16 = parts.get(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    if !(200..300).contains(&status) {
        return Err(IoError::new(
            ErrorKind::PermissionDenied,
            format!("proxy returned status {status}: {status_line}"),
        ));
    }
    Ok(())
}

async fn connect_socks5<'a>(
    cfg: &ProxyConfig,
    target: impl tokio_socks::IntoTargetAddr<'a>,
) -> Result<ProxyStream, IoError> {
    let proxy_addr = super::authority(&cfg.host, cfg.port);
    let stream = match (cfg.username.as_deref(), cfg.password.as_deref()) {
        (Some(u), Some(p)) if !u.is_empty() && !p.is_empty() => {
            tokio_socks::tcp::Socks5Stream::connect_with_password(proxy_addr.as_str(), target, u, p)
                .await
                .map_err(|e| IoError::other(e.to_string()))?
        }
        _ => tokio_socks::tcp::Socks5Stream::connect(proxy_addr.as_str(), target)
            .await
            .map_err(|e| IoError::other(e.to_string()))?,
    };
    Ok(Box::new(stream))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proxy_config::{ProxyConfig, ProxyMode, ProxyProtocol};
    use std::net::{Ipv4Addr, SocketAddrV4};
    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn resolved_proxy_api_rejects_inactive_config() {
        assert!(connect_via_proxy_resolved(
            &ProxyConfig::default(),
            "93.184.216.34:443".parse().unwrap()
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn connect_response_read_ahead_is_retained() {
        let (client, mut proxy) = tokio::io::duplex(32768);
        let server = tokio::spawn(async move {
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(proxy.read_u8().await.unwrap());
            }
            assert!(request.starts_with(b"CONNECT 93.184.216.34:443 HTTP/1.1\r\n"));
            proxy
                .write_all(b"HTTP/1.1 200 OK\r\n\r\nfirst tunnel bytes")
                .await
                .unwrap();
        });
        let mut client = BufReader::new(client);
        establish_connect_tunnel(&mut client, &ProxyConfig::default(), "93.184.216.34", 443)
            .await
            .unwrap();
        let mut tail = Vec::new();
        client.read_to_end(&mut tail).await.unwrap();
        assert_eq!(tail, b"first tunnel bytes");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn oversized_connect_response_is_rejected_with_delimiter() {
        let (mut client, mut proxy) = tokio::io::duplex(32768);
        let server = tokio::spawn(async move {
            proxy
                .write_all(
                    format!("HTTP/1.1 200 OK\r\nX: {}\r\n\r\n", "a".repeat(16384)).as_bytes(),
                )
                .await
                .unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(proxy.read_u8().await.unwrap());
            }
        });
        let error =
            establish_connect_tunnel(&mut client, &ProxyConfig::default(), "93.184.216.34", 443)
                .await
                .unwrap_err();
        assert_eq!(error.kind(), ErrorKind::InvalidData);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn resolved_http_proxy_receives_ip_authority_and_refusal_is_final() {
        for target in ["93.184.216.34:443", "[2606:4700:4700::1111]:443"] {
            for status in [200, 403] {
                let target: SocketAddr = target.parse().unwrap();
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let cfg = ProxyConfig {
                    mode: ProxyMode::Manual,
                    protocol: ProxyProtocol::Http,
                    host: "127.0.0.1".into(),
                    port: listener.local_addr().unwrap().port(),
                    ..ProxyConfig::default()
                };
                let proxy = tokio::spawn(async move {
                    let (mut stream, _) = listener.accept().await.unwrap();
                    let mut request = Vec::new();
                    while !request.ends_with(b"\r\n\r\n") {
                        request.push(stream.read_u8().await.unwrap());
                    }
                    let request = String::from_utf8(request).unwrap();
                    assert!(request
                        .starts_with(&format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n")));
                    stream
                        .write_all(format!("HTTP/1.1 {status} Test\r\n\r\n").as_bytes())
                        .await
                        .unwrap();
                    assert!(
                        tokio::time::timeout(
                            std::time::Duration::from_millis(50),
                            listener.accept()
                        )
                        .await
                        .is_err(),
                        "must not retry rejected IP CONNECT"
                    );
                });
                let result = connect_via_proxy_resolved(&cfg, target).await;
                assert_eq!(result.is_ok(), status == 200);
                drop(result);
                proxy.await.unwrap();
            }
        }
    }

    #[tokio::test]
    async fn resolved_socks_proxy_receives_binary_ip_not_dns_name() {
        for target in ["93.184.216.34:443", "[2606:4700:4700::1111]:443"] {
            let target: SocketAddr = target.parse().unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let cfg = ProxyConfig {
                mode: ProxyMode::Manual,
                protocol: ProxyProtocol::Socks5,
                host: "127.0.0.1".into(),
                port: listener.local_addr().unwrap().port(),
                ..ProxyConfig::default()
            };
            let proxy = tokio::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                assert_eq!(stream.read_u8().await.unwrap(), 5);
                let methods = stream.read_u8().await.unwrap();
                let mut auth = vec![0; methods as usize];
                stream.read_exact(&mut auth).await.unwrap();
                stream.write_all(&[5, 0]).await.unwrap();
                let mut head = [0; 4];
                stream.read_exact(&mut head).await.unwrap();
                let ip = match target.ip() {
                    std::net::IpAddr::V4(ip) => {
                        assert_eq!(head, [5, 1, 0, 1]);
                        ip.octets().to_vec()
                    }
                    std::net::IpAddr::V6(ip) => {
                        assert_eq!(head, [5, 1, 0, 4]);
                        ip.octets().to_vec()
                    }
                };
                let mut received = vec![0; ip.len()];
                stream.read_exact(&mut received).await.unwrap();
                assert_eq!(received, ip);
                assert_eq!(stream.read_u16().await.unwrap(), target.port());
                stream
                    .write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 80])
                    .await
                    .unwrap();
            });
            connect_via_proxy_resolved(&cfg, target).await.unwrap();
            proxy.await.unwrap();
        }
    }

    #[tokio::test]
    async fn connect_via_proxy_rejects_inactive_config() {
        let cfg = ProxyConfig::default();
        let err = match connect_via_proxy(&cfg, "example.com", 443).await {
            Ok(_) => panic!("expected an error for inactive proxy"),
            Err(e) => e,
        };
        assert!(err.contains("not active"));
    }

    #[tokio::test]
    async fn http_tunnel_completes_on_200_response() {
        // Spin a tiny mock proxy that accepts a CONNECT and replies 200.
        let listener = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();

        tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = vec![0u8; 1024];
                let mut total = 0;
                loop {
                    let n = stream.read(&mut buf[total..]).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    total += n;
                    if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                let _ = stream
                    .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    .await;
                // Hold the stream open briefly so the test reader sees no EOF.
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        });

        let cfg = ProxyConfig {
            mode: ProxyMode::Manual,
            protocol: ProxyProtocol::Http,
            host: "127.0.0.1".to_string(),
            port,
            ..ProxyConfig::default()
        };
        match connect_via_proxy(&cfg, "example.com", 443).await {
            Ok(_) => {}
            Err(e) => panic!("tunnel should succeed: {e}"),
        }
    }

    #[tokio::test]
    async fn http_tunnel_rejects_407_response() {
        let listener = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();

        tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                let mut buf = vec![0u8; 1024];
                let _ = stream.read(&mut buf).await;
                let _ = stream
                    .write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
                    .await;
            }
        });

        let cfg = ProxyConfig {
            mode: ProxyMode::Manual,
            protocol: ProxyProtocol::Http,
            host: "127.0.0.1".to_string(),
            port,
            ..ProxyConfig::default()
        };
        let err = match connect_via_proxy(&cfg, "example.com", 443).await {
            Ok(_) => panic!("expected 407 error"),
            Err(e) => e,
        };
        assert!(err.contains("407"));
    }

    #[tokio::test]
    async fn https_proxy_layers_tls_before_connect() {
        use rustls::pki_types::PrivatePkcs8KeyDer;

        let certified = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
        let certificate = certified.cert.der().clone();
        let key = PrivatePkcs8KeyDer::from(certified.signing_key.serialize_der());
        let server_config = rustls::ServerConfig::builder_with_provider(
            rustls::crypto::ring::default_provider().into(),
        )
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![certificate.clone()], key.into())
        .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(server_config));
            let mut tls = acceptor.accept(tcp).await.unwrap();
            let mut request = Vec::new();
            let mut chunk = [0_u8; 128];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let read = tls.read(&mut chunk).await.unwrap();
                if read == 0 {
                    return;
                }
                request.extend_from_slice(&chunk[..read]);
            }
            assert!(String::from_utf8_lossy(&request).starts_with("CONNECT example.com:443"));
            tls.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .await
                .unwrap();
        });

        let mut roots = rustls::RootCertStore::empty();
        roots.add(certificate).unwrap();
        let client_config = rustls::ClientConfig::builder_with_provider(
            rustls::crypto::ring::default_provider().into(),
        )
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
        let cfg = ProxyConfig {
            mode: ProxyMode::Manual,
            protocol: ProxyProtocol::Https,
            host: "localhost".into(),
            port,
            ..ProxyConfig::default()
        };
        let mut stream = BufReader::new(
            dial_https_proxy(&cfg, Arc::new(client_config))
                .await
                .unwrap(),
        );
        establish_connect_tunnel(&mut stream, &cfg, "example.com", 443)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn a_bracketed_ipv6_target_reaches_a_socks_proxy_as_an_address() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut greeting = [0_u8; 3];
            socket.read_exact(&mut greeting).await.unwrap();
            socket.write_all(&[5, 0]).await.unwrap();
            let mut head = [0_u8; 4];
            socket.read_exact(&mut head).await.unwrap();
            let mut address = [0_u8; 18];
            socket.read_exact(&mut address).await.unwrap();
            socket
                .write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();
            head[3]
        });
        let cfg = ProxyConfig {
            mode: ProxyMode::Manual,
            protocol: ProxyProtocol::Socks5,
            host: "127.0.0.1".into(),
            port,
            ..ProxyConfig::default()
        };
        assert!(connect_via_proxy(&cfg, "[2001:db8::1]", 443).await.is_ok());
        assert_eq!(seen.await.unwrap(), 4, "address type IPv6, not a name");
    }

    #[tokio::test]
    async fn a_deadline_keeps_the_stages_that_finished_before_it() {
        // Accepts, and never answers the TLS hello.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("https://{}/", listener.local_addr().unwrap());
        let timing = probe_connection_timing(
            &reqwest::Url::parse(&url).unwrap(),
            None,
            Duration::from_millis(500),
        )
        .await;
        assert!(timing.dns_ms.is_some(), "{timing:?}");
        assert!(timing.tcp_ms.is_some(), "{timing:?}");
        assert_eq!(timing.tls_ms, None);
    }
}
