//! Local dev-server discovery for the browser's empty state (ADR-0201).
//!
//! Takes the TCP listeners of this machine (`cognia_net::listeners`), keeps the
//! ones reachable over loopback (bound to a loopback or the any-address),
//! probes each with a short plain-HTTP `GET /`, and returns the ones that
//! answer HTTP with the page `<title>` when there is one.

use std::collections::BTreeMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

use cognia_net::listeners::{is_local_bind, list_listeners, Listener, ListenerError};
use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const CONNECT_TIMEOUT: Duration = Duration::from_millis(400);
const PROBE_TIMEOUT: Duration = Duration::from_millis(1500);
const MAX_PROBE_BYTES: usize = 64 * 1024;
const MAX_TITLE_CHARS: usize = 200;
/// Upper bound on distinct ports probed in one detection.
pub const DEFAULT_MAX_PROBES: usize = 64;

/// One reachable local HTTP server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevServer {
    pub url: String,
    pub port: u16,
    pub pid: Option<u32>,
    pub process: Option<String>,
    pub title: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct DetectOptions {
    /// Processes whose listeners are skipped (Cognia itself, its runtime).
    pub exclude_pids: Vec<u32>,
    /// Ports skipped (e.g. Cognia's own local-file server).
    pub exclude_ports: Vec<u16>,
    /// Cap on probed ports; `0` means [`DEFAULT_MAX_PROBES`].
    pub max_probes: usize,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum DevServerError {
    #[error("dev_servers_unavailable: no listener tool could be run ({0})")]
    ToolUnavailable(String),
}

impl From<ListenerError> for DevServerError {
    fn from(error: ListenerError) -> Self {
        match error {
            ListenerError::ToolUnavailable(tools) => Self::ToolUnavailable(tools),
        }
    }
}

/// Keep loopback-reachable listeners, drop excluded pids/ports, and merge the
/// IPv4/IPv6 twins of one port (preferring the entry that knows its process).
pub fn select_listeners(listeners: Vec<Listener>, options: &DetectOptions) -> Vec<Listener> {
    let mut by_port: BTreeMap<u16, Listener> = BTreeMap::new();
    for listener in listeners {
        if !is_local_bind(&listener.host)
            || options.exclude_ports.contains(&listener.port)
            || listener
                .pid
                .is_some_and(|pid| options.exclude_pids.contains(&pid))
        {
            continue;
        }
        by_port
            .entry(listener.port)
            .and_modify(|existing| {
                if existing.pid.is_none() {
                    existing.pid = listener.pid;
                }
                if existing.process.is_none() {
                    existing.process = listener.process.clone();
                }
                // An IPv4-reachable bind is the better probe target.
                if !existing.host.contains(':') {
                    return;
                }
                if !listener.host.contains(':') {
                    existing.host = listener.host.clone();
                }
            })
            .or_insert(listener);
    }
    let cap = if options.max_probes == 0 {
        DEFAULT_MAX_PROBES
    } else {
        options.max_probes
    };
    by_port.into_values().take(cap).collect()
}

fn decode_entities(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        let tail = &rest[at..];
        let Some(end) = tail.find(';').filter(|end| *end <= 10) else {
            out.push('&');
            rest = &tail[1..];
            continue;
        };
        let entity = &tail[1..end];
        let decoded = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" | "#39" => Some('\''),
            "nbsp" => Some(' '),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                u32::from_str_radix(&entity[2..], 16)
                    .ok()
                    .and_then(char::from_u32)
            }
            _ if entity.starts_with('#') => entity[1..].parse().ok().and_then(char::from_u32),
            _ => None,
        };
        match decoded {
            Some(ch) => {
                out.push(ch);
                rest = &tail[end + 1..];
            }
            None => {
                out.push('&');
                rest = &tail[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// The document `<title>` of an HTML body, entity-decoded and
/// whitespace-collapsed; `None` when absent or empty.
pub fn extract_title(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let mut search = 0;
    let open_end = loop {
        let at = search + lower[search..].find("<title")?;
        let after = lower[at + 6..].chars().next()?;
        if after == '>' || after.is_whitespace() {
            break at + lower[at..].find('>')? + 1;
        }
        search = at + 6;
    };
    let close = open_end + lower[open_end..].find("</title")?;
    let raw = html.get(open_end..close)?;
    let text = decode_entities(raw)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if text.is_empty() {
        return None;
    }
    Some(text.chars().take(MAX_TITLE_CHARS).collect())
}

/// Extract the numeric HTTP status code from a raw HTTP response status line.
pub fn http_status_code(raw: &[u8]) -> Option<u16> {
    if !raw.starts_with(b"HTTP/") {
        return None;
    }
    let line_end = raw
        .iter()
        .position(|&byte| byte == b'\r' || byte == b'\n')
        .unwrap_or(raw.len());
    let status_line = std::str::from_utf8(&raw[..line_end]).ok()?;
    status_line.split_whitespace().nth(1)?.parse::<u16>().ok()
}

/// Whether a raw response is HTTP, and its body (after the header block).
pub fn split_http_response(raw: &[u8]) -> Option<&[u8]> {
    if !raw.starts_with(b"HTTP/") {
        return None;
    }
    match raw.windows(4).position(|window| window == b"\r\n\r\n") {
        Some(at) => Some(&raw[at + 4..]),
        None => Some(&[]),
    }
}

// ---------------------------------------------------------------------------
// OS access
// ---------------------------------------------------------------------------

fn probe_address(listener: &Listener) -> SocketAddr {
    let ip = match listener.host.parse::<IpAddr>() {
        Ok(IpAddr::V6(v6)) if v6.is_loopback() => IpAddr::V6(Ipv6Addr::LOCALHOST),
        Ok(IpAddr::V6(v6)) if v6.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
        _ => IpAddr::V4(Ipv4Addr::LOCALHOST),
    };
    SocketAddr::new(ip, listener.port)
}

async fn probe_once(address: SocketAddr) -> Option<Vec<u8>> {
    let mut stream = tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::TcpStream::connect(address))
        .await
        .ok()?
        .ok()?;
    let request = format!(
        "GET / HTTP/1.1\r\nHost: localhost:{}\r\nUser-Agent: Cognia-DevServer-Probe\r\nAccept: text/html,*/*\r\nConnection: close\r\n\r\n",
        address.port()
    );
    let deadline = tokio::time::Instant::now() + PROBE_TIMEOUT;
    tokio::time::timeout_at(deadline, stream.write_all(request.as_bytes()))
        .await
        .ok()?
        .ok()?;
    let mut raw = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        // A slow body keeps whatever arrived before the deadline.
        match tokio::time::timeout_at(deadline, stream.read(&mut buf)).await {
            Ok(Ok(0)) | Ok(Err(_)) | Err(_) => break,
            Ok(Ok(n)) => {
                raw.extend_from_slice(&buf[..n]);
                if raw.len() >= MAX_PROBE_BYTES
                    || raw.windows(8).any(|w| w.eq_ignore_ascii_case(b"</title>"))
                {
                    break;
                }
            }
        }
    }
    Some(raw)
}

/// Probe one listener; `None` when it does not speak HTTP.
pub async fn probe(listener: Listener) -> Option<DevServer> {
    let primary = probe_address(&listener);
    let mut raw = probe_once(primary).await;
    if raw.as_deref().and_then(split_http_response).is_none() && is_any_address(&listener.host) {
        // A `*`/`::` bind can be IPv6-only; retry over ::1.
        raw = probe_once(SocketAddr::new(
            IpAddr::V6(Ipv6Addr::LOCALHOST),
            listener.port,
        ))
        .await;
    }
    let raw = raw?;
    // Reject HTTP 401 endpoints so authenticated local sidecars/runtimes (e.g.
    // Cognia's workspace-runtime) are not misclassified as user dev servers.
    if http_status_code(&raw) == Some(401) {
        return None;
    }
    let body = split_http_response(&raw)?;
    let title = extract_title(&String::from_utf8_lossy(body));
    Some(DevServer {
        url: format!("http://localhost:{}/", listener.port),
        port: listener.port,
        pid: listener.pid,
        process: listener.process,
        title,
    })
}

fn is_any_address(host: &str) -> bool {
    host == "*" || host == "0.0.0.0" || host == "::"
}

/// List local HTTP servers, sorted by port.
pub async fn detect(options: DetectOptions) -> Result<Vec<DevServer>, DevServerError> {
    let listeners = select_listeners(list_listeners().await?, &options);
    let mut set = tokio::task::JoinSet::new();
    for listener in listeners {
        set.spawn(probe(listener));
    }
    let mut servers = Vec::new();
    while let Some(result) = set.join_next().await {
        if let Ok(Some(server)) = result {
            servers.push(server);
        }
    }
    servers.sort_by_key(|server| server.port);
    Ok(servers)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listener(host: &str, port: u16, pid: u32, process: &str) -> Listener {
        Listener {
            host: host.into(),
            port,
            pid: Some(pid),
            process: Some(process.into()),
        }
    }

    #[test]
    fn selection_filters_excludes_merges_twins_and_caps() {
        let listeners = vec![
            listener("127.0.0.1", 49152, 812, "rapportd"),
            listener("127.0.0.1", 3000, 4321, "node"),
            listener("::1", 3000, 4321, "node"),
            listener("*", 5173, 4400, "vite dev"),
            listener("192.168.1.20", 5432, 555, "postgres"),
        ];
        let options = DetectOptions {
            exclude_pids: vec![812],
            exclude_ports: vec![],
            max_probes: 0,
        };
        let selected = select_listeners(listeners.clone(), &options);
        let ports: Vec<u16> = selected.iter().map(|l| l.port).collect();
        assert_eq!(ports, vec![3000, 5173]);
        assert_eq!(selected[0].host, "127.0.0.1");

        let options = DetectOptions {
            exclude_pids: vec![],
            exclude_ports: vec![3000],
            max_probes: 1,
        };
        let selected = select_listeners(listeners, &options);
        assert_eq!(selected.len(), 1);
        assert_eq!(selected[0].port, 5173);

        // An IPv6 twin seen first is replaced by the IPv4 bind and keeps pid.
        let merged = select_listeners(
            vec![
                Listener {
                    host: "::1".into(),
                    port: 8000,
                    pid: Some(7),
                    process: None,
                },
                Listener {
                    host: "127.0.0.1".into(),
                    port: 8000,
                    pid: None,
                    process: Some("python".into()),
                },
            ],
            &DetectOptions::default(),
        );
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].host, "127.0.0.1");
        assert_eq!(merged[0].pid, Some(7));
        assert_eq!(merged[0].process.as_deref(), Some("python"));
    }

    #[test]
    fn titles_are_extracted_and_decoded() {
        assert_eq!(
            extract_title("<html><head><TITLE>\n  Vite &amp; React  </TITLE></head>"),
            Some("Vite & React".into())
        );
        assert_eq!(
            extract_title("<title data-x=\"1\">A&#39;b &#x4e2d;</title>"),
            Some("A'b 中".into())
        );
        assert_eq!(
            extract_title("<titles>no</titles><title>yes</title>"),
            Some("yes".into())
        );
        assert_eq!(extract_title("<title>   </title>"), None);
        assert_eq!(extract_title("<p>no title</p>"), None);
        assert_eq!(extract_title("<title>unterminated"), None);
        assert_eq!(extract_title("<title>a & b</title>"), Some("a & b".into()));
        let long = format!("<title>{}</title>", "x".repeat(500));
        assert_eq!(extract_title(&long).unwrap().len(), MAX_TITLE_CHARS);
    }

    #[test]
    fn http_responses_are_recognised() {
        assert_eq!(
            split_http_response(b"HTTP/1.1 200 OK\r\nA: b\r\n\r\n<p>x"),
            Some(&b"<p>x"[..])
        );
        assert_eq!(split_http_response(b"HTTP/1.0 301 Moved"), Some(&b""[..]));
        assert_eq!(split_http_response(b"SSH-2.0-OpenSSH"), None);
        assert_eq!(split_http_response(b""), None);
        assert_eq!(
            http_status_code(b"HTTP/1.1 401 Unauthorized\r\n\r\n"),
            Some(401)
        );
        assert_eq!(http_status_code(b"HTTP/1.1 200 OK\r\n"), Some(200));
        assert_eq!(http_status_code(b"SSH-2.0-OpenSSH"), None);
    }

    #[tokio::test]
    async fn probe_rejects_authenticated_401_sidecars() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = socket.read(&mut buf).await;
                let _ = socket
                    .write_all(
                        b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\n\r\n{\"code\":\"unauthorized\"}",
                    )
                    .await;
            }
        });
        assert!(probe(Listener {
            host: "127.0.0.1".into(),
            port,
            pid: Some(99),
            process: Some("node".into()),
        })
        .await
        .is_none());
    }

    #[tokio::test]
    async fn probe_reads_title_and_rejects_non_http() {
        let http = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let http_port = http.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut socket, _)) = http.accept().await {
                let mut buf = [0u8; 1024];
                let _ = socket.read(&mut buf).await;
                let _ = socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<title>My App</title>",
                    )
                    .await;
            }
        });
        let server = probe(Listener {
            host: "127.0.0.1".into(),
            port: http_port,
            pid: Some(1),
            process: Some("node".into()),
        })
        .await
        .unwrap();
        assert_eq!(server.url, format!("http://localhost:{http_port}/"));
        assert_eq!(server.title.as_deref(), Some("My App"));
        assert_eq!(server.process.as_deref(), Some("node"));

        let raw = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let raw_port = raw.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut socket, _)) = raw.accept().await {
                let _ = socket.write_all(b"SSH-2.0-OpenSSH_9.0\r\n").await;
            }
        });
        assert!(probe(Listener {
            host: "127.0.0.1".into(),
            port: raw_port,
            pid: None,
            process: None,
        })
        .await
        .is_none());
    }
}
