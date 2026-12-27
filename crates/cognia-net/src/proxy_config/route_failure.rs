//! Where a request that got no answer stopped.
//!
//! reqwest reports a refused tunnel, a dead proxy, an unknown name and a bad
//! certificate as one "error sending request". A connectivity test has to tell
//! them apart, because each is fixed somewhere else.

use std::error::Error as StdError;

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum RouteFailure {
    /// The budget ran out. The timed stages show how far it came.
    TimedOut,
    /// No connection to the proxy itself.
    ProxyUnreachable,
    /// The proxy wants credentials, or rejected the ones it got.
    ProxyAuthRequired,
    /// The proxy took the connection and opened no tunnel to the target.
    ProxyRefused,
    /// The target's name did not resolve on this machine.
    NameNotResolved,
    /// No direct connection to the target.
    TargetUnreachable,
    /// Connected, but the TLS handshake with the target failed.
    TlsFailed,
}

impl RouteFailure {
    /// Whether the proxy, rather than the target, is what needs attention.
    pub fn blames_the_proxy(self) -> bool {
        matches!(
            self,
            Self::ProxyUnreachable | Self::ProxyAuthRequired | Self::ProxyRefused
        )
    }
}

/// The step at which `error` stopped a request, or `None` when it had already
/// connected and failed for another reason.
pub fn classify_route_failure(
    error: &reqwest::Error,
    through_proxy: bool,
) -> Option<RouteFailure> {
    // hyper-util does not export its tunnel and SOCKS errors, so their text is
    // all there is to go by; the tests below pin it against real proxies.
    let mut messages = Vec::new();
    let mut tls = false;
    let mut source: Option<&(dyn StdError + 'static)> = Some(error);
    while let Some(current) = source {
        messages.push(current.to_string());
        tls |= is_tls_error(current);
        source = current.source();
    }
    let mentions = |needles: &[&str]| {
        messages
            .iter()
            .any(|message| needles.iter().any(|needle| message.contains(needle)))
    };

    if error.is_timeout() {
        return Some(RouteFailure::TimedOut);
    }
    if through_proxy {
        if mentions(&[
            "proxy authorization required",
            "credentials not accepted",
            "server does not support user/pass authentication",
            "server implements authentication incorrectly",
        ]) {
            return Some(RouteFailure::ProxyAuthRequired);
        }
        if mentions(&["failed to create underlying connection"]) {
            return Some(RouteFailure::ProxyUnreachable);
        }
        if mentions(&["tunnel error", "SOCKS error", "error connecting to socks proxy"]) {
            return Some(RouteFailure::ProxyRefused);
        }
    }
    if tls {
        return Some(RouteFailure::TlsFailed);
    }
    match (error.is_connect(), through_proxy) {
        (true, true) => Some(RouteFailure::ProxyUnreachable),
        (true, false) if error.is_dns() => Some(RouteFailure::NameNotResolved),
        (true, false) => Some(RouteFailure::TargetUnreachable),
        (false, _) => None,
    }
}

/// `source()` of an I/O error skips the error it wraps, and rustls failures
/// arrive wrapped more than once.
fn is_tls_error(error: &(dyn StdError + 'static)) -> bool {
    let wrapped = error
        .downcast_ref::<std::io::Error>()
        .and_then(std::io::Error::get_ref);
    error.is::<rustls::Error>() || wrapped.is_some_and(|inner| is_tls_error(inner))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proxy_config::{ProxyConfig, ProxyMode, ProxyProtocol};
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// Answers every connection with `answers`, one per read, then stays silent.
    async fn scripted(answers: &'static [&'static [u8]]) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut buffer = [0_u8; 2048];
                    for answer in answers {
                        if !matches!(socket.read(&mut buffer).await, Ok(read) if read > 0) {
                            return;
                        }
                        let _ = socket.write_all(answer).await;
                    }
                    // Nothing more to say, and no hanging up either.
                    while matches!(socket.read(&mut buffer).await, Ok(read) if read > 0) {}
                });
            }
        });
        port
    }

    async fn failure(
        proxy: Option<(ProxyProtocol, u16)>,
        url: &str,
        limit: Duration,
    ) -> Option<RouteFailure> {
        let policy = match proxy {
            Some((protocol, port)) => ProxyConfig {
                mode: ProxyMode::Manual,
                protocol,
                host: "127.0.0.1".into(),
                port,
                bypass: Vec::new(),
                ..ProxyConfig::default()
            },
            None => ProxyConfig::default(),
        };
        crate::proxy_config::ensure_crypto_provider();
        let client = policy
            .bind_reqwest(reqwest::Client::builder().timeout(limit))
            .unwrap()
            .build()
            .unwrap();
        let error = client.get(url).send().await.unwrap_err();
        classify_route_failure(&error, proxy.is_some())
    }

    #[tokio::test]
    async fn each_kind_of_proxy_failure_has_its_own_name() {
        const SECOND: Duration = Duration::from_secs(5);
        let https = "https://target.test/";
        let locked = scripted(&[b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n"]).await;
        let refusing = scripted(&[b"HTTP/1.1 502 Bad Gateway\r\n\r\n"]).await;
        let socks_locked = scripted(&[&[0x05, 0xff]]).await;
        let socks_refusing =
            scripted(&[&[0x05, 0x00], &[0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]]).await;
        let silent = scripted(&[]).await;
        let garbled = scripted(&[
            b"HTTP/1.1 200 Connection Established\r\n\r\n",
            b"this is not a TLS record, not even close",
        ])
        .await;
        use ProxyProtocol::{Http, Socks5};
        use RouteFailure::*;
        for (proxy, url, expected) in [
            ((Http, locked), https, ProxyAuthRequired),
            ((Http, refusing), https, ProxyRefused),
            ((Socks5, socks_locked), https, ProxyAuthRequired),
            ((Socks5, socks_refusing), https, ProxyRefused),
            // Nothing listens on port 1.
            ((Http, 1), https, ProxyUnreachable),
            ((Socks5, 1), https, ProxyUnreachable),
            ((Http, 1), "http://target.test/", ProxyUnreachable),
            ((Http, garbled), https, TlsFailed),
        ] {
            assert_eq!(
                failure(Some(proxy), url, SECOND).await,
                Some(expected),
                "{proxy:?} {url}"
            );
        }
        assert_eq!(
            failure(Some((Http, silent)), https, Duration::from_millis(100)).await,
            Some(TimedOut)
        );
    }

    #[tokio::test]
    async fn a_direct_failure_never_blames_a_proxy() {
        const SECOND: Duration = Duration::from_secs(5);
        assert_eq!(
            failure(None, "http://127.0.0.1:1/", SECOND).await,
            Some(RouteFailure::TargetUnreachable)
        );
        assert_eq!(
            failure(None, "http://no-such-host.invalid/", SECOND).await,
            Some(RouteFailure::NameNotResolved)
        );
        let plain = scripted(&[b"HTTP/1.1 400 Bad Request\r\n\r\n"]).await;
        assert_eq!(
            failure(None, &format!("https://127.0.0.1:{plain}/"), SECOND).await,
            Some(RouteFailure::TlsFailed)
        );
        // Connected and answered with something else: no step of the route failed.
        let garbled = scripted(&[b"not HTTP at all, not even close\r\n\r\n"]).await;
        assert_eq!(
            failure(None, &format!("http://127.0.0.1:{garbled}/"), SECOND).await,
            None
        );
    }
}
