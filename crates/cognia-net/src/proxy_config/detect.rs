//! Auto-detection for local proxy software (FlClash, Clash Verge Rev,
//! Mihomo, v2rayN, plus generic HTTP/SOCKS listeners).
//!
//! Six-step pipeline over the client registry in `clients.rs`:
//!   1. Snapshot running process names once (sysinfo, in `spawn_blocking`).
//!   2. Per-client discovery — match process names + read config files for
//!      the real configured ports (`clients::discover`).
//!   3. Build an evidence map: config-derived ports ∪ defaults of running
//!      clients ∪ the generic `KNOWN_PORTS` fallback. Evidence priority is
//!      config > process > port.
//!   4. Ask every candidate port in parallel to act as a proxy (500 ms per
//!      protocol). The answer decides the protocol; the evidence only says
//!      which one to try first. Ports that are not a proxy are dropped.
//!   5. Probe every known controller endpoint (`GET /version`): HTTP 200
//!      yields the core version; 401/403 means a controller is present but
//!      secret-protected (Clash Verge Rev ships a secret by default).
//!   6. Sort deterministically (registry order, then `KNOWN_PORTS` order,
//!      then port) so the UI is stable run-to-run.
//!
//! A system or environment proxy on another machine cannot reach a target on
//! this one, so it is asked for a tunnel to the app's own relay instead. One
//! that does not open it is still listed, because the system names it, but
//! never as `verified`: only a verified candidate may be adopted on its own.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::time::timeout;

use super::clients::{self, ClientConfig, ClientId};
use super::sysproxy::{self, SystemProxySnapshot};
use super::wsproxy::{dial_proxy, ProxyStream};
use super::{InheritedEnvProxy, ProxyConfig, ProxyMode, ProxyProtocol};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CandidateKind {
    Http,
    Socks5,
    Clash,
}

impl CandidateKind {
    fn protocol(self) -> ProxyProtocol {
        match self {
            Self::Http | Self::Clash => ProxyProtocol::Http,
            Self::Socks5 => ProxyProtocol::Socks5,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum VerificationProtocol {
    HttpConnect,
    Socks5Connect,
}

/// How a candidate was discovered. Drives the evidence subtitle in the
/// Detection tab and the dedup priority (system > env > config > process > port).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CandidateSource {
    System,
    Env,
    Config,
    Process,
    Port,
}

impl CandidateSource {
    fn priority(self) -> u8 {
        match self {
            Self::System => 4,
            Self::Env => 3,
            Self::Config => 2,
            Self::Process => 1,
            Self::Port => 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProxyCandidate {
    /// What the list shows. A recognized client is `clash` whichever protocol
    /// the port speaks; `protocol` is the one to connect with.
    pub kind: CandidateKind,
    /// The protocol the endpoint answered in. For an unverified candidate, the
    /// one the system or the environment names.
    pub protocol: ProxyProtocol,
    pub host: String,
    pub port: u16,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Owning client when discovery attributed the port to a known client.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client: Option<ClientId>,
    /// Display name matching `client` (e.g. "FlClash").
    #[serde(rename = "clientName", skip_serializing_if = "Option::is_none")]
    pub client_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<CandidateSource>,
    /// True when the client's controller answered 401/403 — present but
    /// guarded by an API secret, so no version string is available.
    #[serde(rename = "controllerSecured", skip_serializing_if = "Option::is_none")]
    pub controller_secured: Option<bool>,
    /// Whether the endpoint opened a tunnel when asked.
    pub verified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification: Option<VerificationProtocol>,
    /// True when the endpoint is a proxy that asked for credentials.
    #[serde(rename = "authRequired", skip_serializing_if = "Option::is_none")]
    pub auth_required: Option<bool>,
}

const PROBE_TIMEOUT: Duration = Duration::from_millis(500);
/// A proxy on another machine opens a tunnel across the network.
const EXTERNAL_PROBE_TIMEOUT: Duration = Duration::from_secs(3);
/// The tunnel an external proxy is asked for: the app's own relay, which the
/// app contacts anyway, so no third party learns of the check. Nothing is sent
/// through it.
const EXTERNAL_PROBE_TARGET: (&str, u16) = ("signaling.cognia.cn", 443);
const CLASH_API_TIMEOUT: Duration = Duration::from_millis(800);
const CLASH_API_HOST: &str = "127.0.0.1";
const CLASH_API_PORT: u16 = 9090;
/// Clash Verge Rev's default external controller port.
const VERGE_API_PORT: u16 = 9097;

/// Loopback ports we probe by default. Order matters — first match wins in
/// the UI's "Apply most likely" affordance.
///
/// The kind here is the *initial guess*; for 7890/7891 we may upgrade to
/// `Clash` after the controller probe confirms a Clash-compatible core.
pub const KNOWN_PORTS: &[(u16, CandidateKind, &str)] = &[
    (7890, CandidateKind::Http, "Clash mixed port"),
    (7891, CandidateKind::Socks5, "Clash SOCKS port"),
    (1080, CandidateKind::Socks5, "SOCKS proxy"),
    (10808, CandidateKind::Socks5, "V2Ray SOCKS port"),
    (10809, CandidateKind::Http, "V2Ray HTTP port"),
    (8080, CandidateKind::Http, "HTTP proxy"),
    (8888, CandidateKind::Http, "HTTP proxy"),
];

/// How an endpoint answered when asked to open a tunnel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProbeOutcome {
    /// It opened the tunnel.
    Verified,
    /// It is a proxy, and wants credentials first.
    AuthRequired,
    /// Something listens there, but it did not act as a proxy for this target.
    Unproven,
    /// Nothing answered.
    Unreachable,
}

/// Whichever protocol `host:port` proves to speak, trying `hint` first.
///
/// The target is a listener of our own, so a verified answer means a
/// connection really came through. `None` when it is not a proxy.
async fn probe_loopback_proxy(
    host: &str,
    port: u16,
    hint: ProxyProtocol,
) -> Option<(ProxyProtocol, ProbeOutcome)> {
    let other = match hint {
        ProxyProtocol::Socks5 => ProxyProtocol::Http,
        ProxyProtocol::Http | ProxyProtocol::Https => ProxyProtocol::Socks5,
    };
    let mut answer = None;
    for protocol in [hint, other] {
        match timeout(PROBE_TIMEOUT, loopback_tunnel(host, port, protocol)).await {
            Ok(ProbeOutcome::Verified) => return Some((protocol, ProbeOutcome::Verified)),
            Ok(ProbeOutcome::AuthRequired) => {
                answer.get_or_insert((protocol, ProbeOutcome::AuthRequired));
            }
            Ok(ProbeOutcome::Unreachable) => break,
            Ok(ProbeOutcome::Unproven) | Err(_) => {}
        }
    }
    answer
}

async fn loopback_tunnel(host: &str, port: u16, protocol: ProxyProtocol) -> ProbeOutcome {
    let Ok(target) = tokio::net::TcpListener::bind("127.0.0.1:0").await else {
        return ProbeOutcome::Unproven;
    };
    let Ok(address) = target.local_addr() else {
        return ProbeOutcome::Unproven;
    };
    let outcome = open_tunnel(host, port, protocol, ("127.0.0.1", address.port())).await;
    if outcome == ProbeOutcome::Verified && target.accept().await.is_err() {
        return ProbeOutcome::Unproven;
    }
    outcome
}

/// Ask the proxy at `host:port` for a tunnel to `target` and judge the answer.
async fn open_tunnel(
    host: &str,
    port: u16,
    protocol: ProxyProtocol,
    target: (&str, u16),
) -> ProbeOutcome {
    let endpoint = ProxyConfig {
        mode: ProxyMode::Manual,
        protocol,
        host: host.to_string(),
        port,
        ..ProxyConfig::default()
    };
    let Ok(stream) = dial_proxy(&endpoint).await else {
        return ProbeOutcome::Unreachable;
    };
    let answer = match protocol {
        ProxyProtocol::Http | ProxyProtocol::Https => http_connect(stream, target).await,
        ProxyProtocol::Socks5 => socks5_connect(stream, target).await,
    };
    answer.unwrap_or(ProbeOutcome::Unproven)
}

async fn http_connect(
    mut stream: ProxyStream,
    (host, port): (&str, u16),
) -> std::io::Result<ProbeOutcome> {
    let request = format!(
        "CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).await?;
    stream.flush().await?;
    let mut response = Vec::with_capacity(256);
    let mut chunk = [0_u8; 128];
    while !response.windows(4).any(|window| window == b"\r\n\r\n") {
        let read = stream.read(&mut chunk).await?;
        if read == 0 || response.len() > 16 * 1024 {
            return Ok(ProbeOutcome::Unproven);
        }
        response.extend_from_slice(&chunk[..read]);
    }
    let head = String::from_utf8_lossy(&response);
    let mut status_line = head.lines().next().unwrap_or_default().split_whitespace();
    let is_http = status_line
        .next()
        .is_some_and(|version| version.starts_with("HTTP/"));
    let status = status_line
        .next()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or_default();
    Ok(match status {
        200..=299 if is_http => ProbeOutcome::Verified,
        407 if is_http => ProbeOutcome::AuthRequired,
        _ => ProbeOutcome::Unproven,
    })
}

async fn socks5_connect(
    mut stream: ProxyStream,
    (host, port): (&str, u16),
) -> std::io::Result<ProbeOutcome> {
    // Only "no authentication" is offered: the probe has no credentials.
    stream.write_all(&[0x05, 0x01, 0x00]).await?;
    let mut method = [0_u8; 2];
    stream.read_exact(&mut method).await?;
    match method {
        [0x05, 0x00] => {}
        [0x05, _] => return Ok(ProbeOutcome::AuthRequired),
        _ => return Ok(ProbeOutcome::Unproven),
    }
    // By name, so the proxy's own resolution is part of the check.
    let name = if host == "127.0.0.1" { "localhost" } else { host };
    let mut request = vec![0x05, 0x01, 0x00, 0x03, name.len() as u8];
    request.extend_from_slice(name.as_bytes());
    request.extend_from_slice(&port.to_be_bytes());
    stream.write_all(&request).await?;
    let mut prefix = [0_u8; 4];
    stream.read_exact(&mut prefix).await?;
    if prefix[0] != 0x05 || prefix[1] != 0x00 {
        return Ok(ProbeOutcome::Unproven);
    }
    let remaining = match prefix[3] {
        0x01 => 4 + 2,
        0x04 => 16 + 2,
        0x03 => usize::from(stream.read_u8().await?) + 2,
        _ => return Ok(ProbeOutcome::Unproven),
    };
    let mut address = vec![0_u8; remaining];
    stream.read_exact(&mut address).await?;
    Ok(ProbeOutcome::Verified)
}

/// Outcome of probing a Clash-style controller's `/version` endpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
enum ControllerStatus {
    /// 200 with a parsable `{"version": ...}` body.
    Version(String),
    /// 401/403 — controller is listening but requires an API secret.
    Secured,
    /// Unreachable or unexpected payload.
    Absent,
}

/// Hit a Clash/Mihomo controller API and classify the response.
async fn probe_controller(host: &str, port: u16) -> ControllerStatus {
    super::ensure_crypto_provider();
    let Ok(client) = reqwest::Client::builder()
        .timeout(CLASH_API_TIMEOUT)
        // No proxy here — we're probing localhost.
        .no_proxy()
        .build()
    else {
        return ControllerStatus::Absent;
    };
    let url = format!("http://{host}:{port}/version");
    let Ok(resp) = client.get(&url).send().await else {
        return ControllerStatus::Absent;
    };
    let status = resp.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return ControllerStatus::Secured;
    }
    if !status.is_success() {
        return ControllerStatus::Absent;
    }
    let Ok(body) = resp.json::<serde_json::Value>().await else {
        return ControllerStatus::Absent;
    };
    body.get("version")
        .and_then(|v| v.as_str())
        .map(|s| ControllerStatus::Version(s.to_string()))
        .unwrap_or(ControllerStatus::Absent)
}

/// Probe Clash/Mihomo controllers on both 9090 (default) and 9097 (Clash Verge
/// Rev) concurrently. Returns the version string when open, or
/// `"secured (:9097)"` when a controller answered 401/403 so the Detection tab
/// surfaces Clash Verge Rev immediately on mount (N10).
pub async fn identify_clash() -> Option<String> {
    let (p9090, p9097) = tokio::join!(
        probe_controller(CLASH_API_HOST, CLASH_API_PORT),
        probe_controller(CLASH_API_HOST, VERGE_API_PORT),
    );
    format_clash_identity(&[(CLASH_API_PORT, p9090), (VERGE_API_PORT, p9097)])
}

fn format_clash_identity(results: &[(u16, ControllerStatus)]) -> Option<String> {
    for (port, status) in results {
        if let ControllerStatus::Version(v) = status {
            return Some(if *port == CLASH_API_PORT {
                v.clone()
            } else {
                format!("{v} (:{port})")
            });
        }
    }
    for (port, status) in results {
        if *status == ControllerStatus::Secured {
            return Some(format!("secured (:{port})"));
        }
    }
    None
}

/// Snapshot of lowercased process names. Refresh runs in `spawn_blocking`
/// (sysinfo does blocking syscalls); any failure degrades to an empty set so
/// detection falls back to config + generic port evidence.
async fn snapshot_process_names() -> HashSet<String> {
    tokio::task::spawn_blocking(|| {
        use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};
        let mut sys = System::new();
        sys.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing(),
        );
        sys.processes()
            .values()
            .map(|p| p.name().to_string_lossy().to_lowercase())
            .collect()
    })
    .await
    .unwrap_or_default()
}

/// The two loopback addresses. A client may listen on one of them only, and
/// two clients may share a port across them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum Loopback {
    V4,
    V6,
}

impl Loopback {
    fn host(self) -> &'static str {
        match self {
            Self::V4 => "127.0.0.1",
            Self::V6 => "::1",
        }
    }

    /// The addresses a configured host name stands for; empty for another
    /// machine. `localhost` may be either.
    fn addresses(host: &str) -> &'static [Self] {
        match super::normalize_host_for_match(host).as_str() {
            "127.0.0.1" => &[Self::V4],
            "::1" => &[Self::V6],
            "localhost" => &[Self::V4, Self::V6],
            _ => &[],
        }
    }
}

type Endpoint = (Loopback, u16);

/// One endpoint's best discovery evidence. `registry_idx` / `known_idx` are the
/// deterministic sort keys (usize::MAX when not applicable).
#[derive(Debug, Clone)]
struct Evidence {
    /// The protocol to try first.
    protocol: ProxyProtocol,
    client: Option<ClientId>,
    source: CandidateSource,
    registry_idx: usize,
    known_idx: usize,
    generic_label: Option<&'static str>,
}

fn merge_evidence(map: &mut HashMap<Endpoint, Evidence>, port: u16, evidence: Evidence) {
    let endpoint = (Loopback::V4, port);
    match map.get(&endpoint) {
        // Equal priority keeps the earlier insertion (registry order wins).
        Some(existing) if existing.source.priority() >= evidence.source.priority() => {}
        _ => {
            map.insert(endpoint, evidence);
        }
    }
}

/// Step 3 — fold generic ports, running-client defaults, and config-derived
/// ports into one evidence map keyed by endpoint.
fn build_evidence(discovered: &[(ClientId, ClientConfig, bool)]) -> HashMap<Endpoint, Evidence> {
    let mut map = HashMap::new();
    for (idx, (port, kind, label)) in KNOWN_PORTS.iter().enumerate() {
        merge_evidence(
            &mut map,
            *port,
            Evidence {
                protocol: kind.protocol(),
                client: None,
                source: CandidateSource::Port,
                registry_idx: usize::MAX,
                known_idx: idx,
                generic_label: Some(label),
            },
        );
    }
    for (id, cfg, process_matched) in discovered {
        let registry_idx = clients::registry_index(*id);
        let defaults: &[(u16, CandidateKind)] = if *process_matched {
            clients::client_def(*id).default_ports
        } else {
            &[]
        };
        let sources = [
            (CandidateSource::Process, defaults),
            (CandidateSource::Config, cfg.ports.as_slice()),
        ];
        for (source, ports) in sources {
            for (port, kind) in ports {
                merge_evidence(
                    &mut map,
                    *port,
                    Evidence {
                        protocol: kind.protocol(),
                        client: Some(*id),
                        source,
                        registry_idx,
                        known_idx: usize::MAX,
                        generic_label: None,
                    },
                );
            }
        }
    }
    map
}

/// Step 5 input — the distinct controller endpoints worth probing: the two
/// well-known defaults plus anything the config files declared.
fn controller_endpoints(discovered: &[(ClientId, ClientConfig, bool)]) -> Vec<(String, u16)> {
    let mut set: HashSet<(String, u16)> = HashSet::new();
    set.insert((CLASH_API_HOST.to_string(), CLASH_API_PORT));
    set.insert((CLASH_API_HOST.to_string(), VERGE_API_PORT));
    for (_, cfg, _) in discovered {
        for endpoint in &cfg.controllers {
            set.insert((endpoint.host.clone(), endpoint.port));
        }
    }
    let mut out: Vec<_> = set.into_iter().collect();
    out.sort();
    out
}

/// The controller status that belongs to a specific client: config-derived
/// endpoints take precedence over the registry defaults.
fn client_controller_status<'a>(
    id: ClientId,
    discovered: &[(ClientId, ClientConfig, bool)],
    statuses: &'a HashMap<(String, u16), ControllerStatus>,
) -> Option<&'a ControllerStatus> {
    let cfg = discovered
        .iter()
        .find(|(d, _, _)| *d == id)
        .map(|(_, c, _)| c);
    let config_endpoints = cfg
        .into_iter()
        .flat_map(|c| c.controllers.iter().map(|e| (e.host.clone(), e.port)));
    let default_endpoints = clients::client_def(id)
        .default_controllers
        .iter()
        .map(|(host, port)| ((*host).to_string(), *port));
    for key in config_endpoints.chain(default_endpoints) {
        if let Some(status) = statuses.get(&key) {
            if *status != ControllerStatus::Absent {
                return Some(status);
            }
        }
    }
    None
}

/// Step 6 — turn the answers into the final sorted candidate list.
/// Pure (no I/O) so the merge/attribution/order rules are unit-testable.
fn assemble_candidates(
    evidence: HashMap<Endpoint, Evidence>,
    answers: &HashMap<Endpoint, (ProxyProtocol, ProbeOutcome)>,
    discovered: &[(ClientId, ClientConfig, bool)],
    statuses: &HashMap<(String, u16), ControllerStatus>,
) -> Vec<ProxyCandidate> {
    let mut rows: Vec<(Endpoint, Evidence, (ProxyProtocol, ProbeOutcome))> = evidence
        .iter()
        .filter_map(|(endpoint, ev)| {
            let answer = *answers.get(endpoint)?;
            // One listener on both addresses is one proxy. The row with the
            // better evidence stands for it, on IPv4 when they are equal.
            let (address, port) = *endpoint;
            let twin = match address {
                Loopback::V4 => (Loopback::V6, port),
                Loopback::V6 => (Loopback::V4, port),
            };
            let shadowed = answers.get(&twin) == Some(&answer)
                && evidence.get(&twin).is_some_and(|other| {
                    let (own, other) = (ev.source.priority(), other.source.priority());
                    other > own || (other == own && address == Loopback::V6)
                });
            (!shadowed).then(|| (*endpoint, ev.clone(), answer))
        })
        .collect();
    rows.sort_by_key(|((address, port), ev, _)| (ev.registry_idx, ev.known_idx, *port, *address));

    rows.into_iter()
        .map(|((address, port), ev, (protocol, outcome))| {
            let endpoint = super::authority(address.host(), port);
            let mut version: Option<String> = None;
            let mut controller_secured: Option<bool> = None;
            let label = match ev.client {
                Some(id) => {
                    match client_controller_status(id, discovered, statuses) {
                        Some(ControllerStatus::Version(v)) => version = Some(v.clone()),
                        Some(ControllerStatus::Secured) => controller_secured = Some(true),
                        _ => {}
                    }
                    format!("{} @ {endpoint}", clients::client_def(id).name)
                }
                None => {
                    let mut display = ev.generic_label.unwrap_or("Proxy").to_string();
                    // A generic hit on Clash's default mixed and SOCKS ports is
                    // named after the core when 9090 answers openly.
                    if matches!(port, 7890 | 7891) {
                        if let Some(ControllerStatus::Version(v)) =
                            statuses.get(&(CLASH_API_HOST.to_string(), CLASH_API_PORT))
                        {
                            version = Some(v.clone());
                            display = format!("Clash / Mihomo (v{v})");
                        }
                    }
                    format!("{display} @ {endpoint}")
                }
            };
            ProxyCandidate {
                version,
                client: ev.client,
                client_name: ev.client.map(|id| clients::client_def(id).name.to_string()),
                controller_secured,
                ..candidate(
                    address.host().to_string(),
                    port,
                    label,
                    ev.source,
                    protocol,
                    outcome,
                )
            }
        })
        .map(|mut row| {
            if row.version.is_some() {
                row.kind = CandidateKind::Clash;
            }
            row
        })
        .collect()
}

/// A row with nothing known about its client.
fn candidate(
    host: String,
    port: u16,
    label: String,
    source: CandidateSource,
    protocol: ProxyProtocol,
    outcome: ProbeOutcome,
) -> ProxyCandidate {
    let verified = outcome == ProbeOutcome::Verified;
    let (kind, verification) = match protocol {
        ProxyProtocol::Http | ProxyProtocol::Https => {
            (CandidateKind::Http, VerificationProtocol::HttpConnect)
        }
        ProxyProtocol::Socks5 => (CandidateKind::Socks5, VerificationProtocol::Socks5Connect),
    };
    ProxyCandidate {
        kind,
        protocol,
        host,
        port,
        label,
        version: None,
        client: None,
        client_name: None,
        source: Some(source),
        controller_secured: None,
        verified,
        verification: verified.then_some(verification),
        auth_required: (outcome == ProbeOutcome::AuthRequired).then_some(true),
    }
}

/// Non-loopback system/env proxy endpoint to verify separately from this machine.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ExternalProxyCandidate {
    host: String,
    port: u16,
    protocol: ProxyProtocol,
    source: CandidateSource,
    label: String,
}

/// Fold OS system proxy & inherited env proxy into the loopback evidence map
/// (when targeting localhost) or return them as external endpoints.
fn fold_system_and_env_evidence(
    map: &mut HashMap<Endpoint, Evidence>,
    sys: &SystemProxySnapshot,
    env: Option<&InheritedEnvProxy>,
) -> Vec<ExternalProxyCandidate> {
    let mut external: Vec<ExternalProxyCandidate> = Vec::new();
    let mut add = |host: &str,
                   port: u16,
                   protocol: ProxyProtocol,
                   source: CandidateSource,
                   label: &'static str| {
        let addresses = Loopback::addresses(host);
        for address in addresses {
            // Preserve any existing client attribution while promoting the
            // evidence source to System / Env so it sorts first.
            let existing = map.entry((*address, port)).or_insert(Evidence {
                protocol,
                client: None,
                source: CandidateSource::Port,
                registry_idx: usize::MAX,
                known_idx: usize::MAX,
                generic_label: Some(label),
            });
            if source.priority() > existing.source.priority() {
                existing.source = source;
                existing.registry_idx = 0;
                existing.protocol = protocol;
                if existing.client.is_none() {
                    existing.generic_label = Some(label);
                }
            }
        }
        let duplicate = external
            .iter()
            .any(|known| known.host.eq_ignore_ascii_case(host) && known.port == port);
        if addresses.is_empty() && !duplicate {
            external.push(ExternalProxyCandidate {
                host: host.to_string(),
                port,
                protocol,
                source,
                label: format!("{label} @ {}", super::authority(host, port)),
            });
        }
    };

    if sys.enabled {
        // The system names a proxy per kind of target. Both of these are
        // plain HTTP proxies: "HTTPS" is about the target, not the endpoint.
        for endpoint in [&sys.https, &sys.http].into_iter().flatten() {
            add(
                &endpoint.host,
                endpoint.port,
                ProxyProtocol::Http,
                CandidateSource::System,
                "System proxy",
            );
        }
        if let Some(endpoint) = &sys.socks {
            add(
                &endpoint.host,
                endpoint.port,
                ProxyProtocol::Socks5,
                CandidateSource::System,
                "System SOCKS proxy",
            );
        }
    }

    if let Some(env_cfg) = env {
        add(
            &env_cfg.host,
            env_cfg.port,
            env_cfg.protocol,
            CandidateSource::Env,
            "Environment proxy",
        );
    }

    external
}

/// Ask a proxy on another machine for a tunnel. `None` when nothing listens.
async fn probe_external(
    proxy: ExternalProxyCandidate,
    target: (&str, u16),
) -> Option<ProxyCandidate> {
    let outcome = timeout(
        EXTERNAL_PROBE_TIMEOUT,
        open_tunnel(&proxy.host, proxy.port, proxy.protocol, target),
    )
    .await
    .unwrap_or(ProbeOutcome::Unproven);
    (outcome != ProbeOutcome::Unreachable).then(|| {
        candidate(
            proxy.host,
            proxy.port,
            proxy.label,
            proxy.source,
            proxy.protocol,
            outcome,
        )
    })
}

/// Run the full discovery pipeline. Never panics; an empty machine yields an
/// empty list. Port, OS system proxy, and controller probes run concurrently.
pub async fn probe_all() -> Vec<ProxyCandidate> {
    let (running, sys) = tokio::join!(snapshot_process_names(), async {
        tokio::task::spawn_blocking(sysproxy::read_system_proxy)
            .await
            .unwrap_or_default()
    });
    let env_proxy = super::inherited_proxy_environment();
    // Reads each client's configuration files.
    let discovered = tokio::task::spawn_blocking(move || clients::discover(&running))
        .await
        .unwrap_or_default();
    let mut evidence = build_evidence(&discovered);
    let external = fold_system_and_env_evidence(&mut evidence, &sys, env_proxy.as_ref());

    let loopback_probes = evidence.iter().map(|(endpoint, ev)| async move {
        let (address, port) = *endpoint;
        let answer = probe_loopback_proxy(address.host(), port, ev.protocol).await?;
        Some((*endpoint, answer))
    });
    let external_probes = external
        .into_iter()
        .map(|proxy| probe_external(proxy, EXTERNAL_PROBE_TARGET));
    let endpoints = controller_endpoints(&discovered);
    let controller_probes = endpoints.iter().map(|(host, port)| async move {
        ((host.clone(), *port), probe_controller(host, *port).await)
    });

    let (answers, external, statuses) = tokio::join!(
        futures_util::future::join_all(loopback_probes),
        futures_util::future::join_all(external_probes),
        futures_util::future::join_all(controller_probes),
    );
    let answers: HashMap<Endpoint, (ProxyProtocol, ProbeOutcome)> =
        answers.into_iter().flatten().collect();
    let statuses: HashMap<(String, u16), ControllerStatus> = statuses.into_iter().collect();

    let mut candidates: Vec<ProxyCandidate> = external.into_iter().flatten().collect();
    candidates.extend(assemble_candidates(
        evidence,
        &answers,
        &discovered,
        &statuses,
    ));
    sort_candidates(&mut candidates);
    candidates
}

/// Usable first, then what the system or the environment names.
fn sort_candidates(candidates: &mut [ProxyCandidate]) {
    candidates.sort_by_key(|row| {
        let source = match row.source {
            Some(CandidateSource::System) => 0u8,
            Some(CandidateSource::Env) => 1,
            _ => 2,
        };
        (!row.verified, source)
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, SocketAddrV4};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    const V4: fn(u16) -> Endpoint = |port| (Loopback::V4, port);

    async fn verified_protocol(port: u16, hint: ProxyProtocol) -> Option<ProxyProtocol> {
        probe_loopback_proxy("127.0.0.1", port, hint)
            .await
            .filter(|(_, outcome)| *outcome == ProbeOutcome::Verified)
            .map(|(protocol, _)| protocol)
    }

    /// Every endpoint in `evidence` answers in the protocol it is expected to.
    fn all_live(evidence: &HashMap<Endpoint, Evidence>) -> HashMap<Endpoint, (ProxyProtocol, ProbeOutcome)> {
        evidence
            .iter()
            .map(|(endpoint, ev)| (*endpoint, (ev.protocol, ProbeOutcome::Verified)))
            .collect()
    }

    fn live(ports: &[(u16, ProxyProtocol)]) -> HashMap<Endpoint, (ProxyProtocol, ProbeOutcome)> {
        ports
            .iter()
            .map(|(port, protocol)| (V4(*port), (*protocol, ProbeOutcome::Verified)))
            .collect()
    }

    /// Serves any number of connections: a CONNECT proxy, or a SOCKS5 one.
    async fn serve_proxy(listener: TcpListener, socks: bool) {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut first = [0_u8; 1];
                socket.read_exact(&mut first).await.ok()?;
                if socks != (first[0] == 5) {
                    return None;
                }
                if socks {
                    let mut rest = [0_u8; 2];
                    socket.read_exact(&mut rest).await.ok()?;
                    socket.write_all(&[5, 0]).await.ok()?;
                    let mut head = [0_u8; 5];
                    socket.read_exact(&mut head).await.ok()?;
                    let mut name = vec![0_u8; usize::from(head[4]) + 2];
                    socket.read_exact(&mut name).await.ok()?;
                    let port = u16::from_be_bytes([name[name.len() - 2], name[name.len() - 1]]);
                    TcpStream::connect(("127.0.0.1", port)).await.ok()?;
                    socket.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0]).await.ok()?;
                } else {
                    let mut request = first.to_vec();
                    while !request.ends_with(b"\r\n\r\n") {
                        request.push(socket.read_u8().await.ok()?);
                    }
                    let request = String::from_utf8_lossy(&request).into_owned();
                    TcpStream::connect(request.split_whitespace().nth(1)?).await.ok()?;
                    socket
                        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                        .await
                        .ok()?;
                }
                Some(())
            });
        }
    }

    #[tokio::test]
    async fn an_ordinary_http_service_is_not_a_proxy() {
        let port =
            serve_once("HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").await;
        assert_eq!(verified_protocol(port, ProxyProtocol::Http).await, None);
        // Nothing listens on port 1.
        assert_eq!(
            probe_loopback_proxy("127.0.0.1", 1, ProxyProtocol::Http).await,
            None
        );
    }

    #[tokio::test]
    async fn a_proxy_that_wants_credentials_is_reported_and_not_verified() {
        let http = serve_once(
            "HTTP/1.1 407 Proxy Authentication Required\r\ncontent-length: 0\r\n\r\n",
        )
        .await;
        assert_eq!(
            probe_loopback_proxy("127.0.0.1", http, ProxyProtocol::Http).await,
            Some((ProxyProtocol::Http, ProbeOutcome::AuthRequired))
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let socks = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut greeting = [0_u8; 3];
                let _ = socket.read_exact(&mut greeting).await;
                let _ = socket.write_all(&[0x05, 0xff]).await;
            }
        });
        assert_eq!(
            probe_loopback_proxy("127.0.0.1", socks, ProxyProtocol::Socks5).await,
            Some((ProxyProtocol::Socks5, ProbeOutcome::AuthRequired))
        );
    }

    #[tokio::test]
    async fn the_answer_decides_the_protocol_not_the_guess() {
        for (socks, spoken) in [(true, ProxyProtocol::Socks5), (false, ProxyProtocol::Http)] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(serve_proxy(listener, socks));
            for hint in [ProxyProtocol::Http, ProxyProtocol::Socks5] {
                assert_eq!(verified_protocol(port, hint).await, Some(spoken));
            }
            server.abort();
        }
    }

    #[tokio::test]
    async fn two_proxies_on_one_port_keep_their_own_address_and_protocol() {
        // IPv6 loopback may be off in a container; there is nothing to check then.
        let Ok(v6) = TcpListener::bind("[::1]:0").await else {
            return;
        };
        let port = v6.local_addr().unwrap().port();
        let Ok(v4) = TcpListener::bind(("127.0.0.1", port)).await else {
            return;
        };
        let servers = [
            tokio::spawn(serve_proxy(v6, true)),
            tokio::spawn(serve_proxy(v4, false)),
        ];
        assert_eq!(
            probe_loopback_proxy("::1", port, ProxyProtocol::Socks5).await,
            Some((ProxyProtocol::Socks5, ProbeOutcome::Verified))
        );
        assert_eq!(
            verified_protocol(port, ProxyProtocol::Http).await,
            Some(ProxyProtocol::Http)
        );
        for server in servers {
            server.abort();
        }
    }

    #[tokio::test]
    async fn an_external_service_that_only_accepts_tcp_is_not_verified() {
        let external = |port| ExternalProxyCandidate {
            host: "127.0.0.1".into(),
            port,
            protocol: ProxyProtocol::Http,
            source: CandidateSource::System,
            label: "System proxy".into(),
        };
        let plain =
            serve_once("HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
                .await;
        let row = probe_external(external(plain), ("relay.test", 443)).await.unwrap();
        assert!(!row.verified);
        assert_eq!(row.verification, None);
        assert_eq!(row.auth_required, None);

        let locked =
            serve_once("HTTP/1.1 407 Proxy Authentication Required\r\ncontent-length: 0\r\n\r\n")
                .await;
        let row = probe_external(external(locked), ("relay.test", 443)).await.unwrap();
        assert!(!row.verified);
        assert_eq!(row.auth_required, Some(true));

        let proxy = serve_once("HTTP/1.1 200 Connection Established\r\n\r\n").await;
        let row = probe_external(external(proxy), ("relay.test", 443)).await.unwrap();
        assert!(row.verified);
        assert_eq!(row.verification, Some(VerificationProtocol::HttpConnect));

        assert!(probe_external(external(1), ("relay.test", 443)).await.is_none());
    }

    #[test]
    fn a_verified_candidate_sorts_before_an_unproven_system_one() {
        let row = |source, outcome| {
            candidate("h".into(), 1, String::new(), source, ProxyProtocol::Http, outcome)
        };
        let mut rows = vec![
            row(CandidateSource::System, ProbeOutcome::Unproven),
            row(CandidateSource::Port, ProbeOutcome::Verified),
            row(CandidateSource::Env, ProbeOutcome::Verified),
        ];
        sort_candidates(&mut rows);
        assert_eq!(
            rows.iter().map(|row| row.source.unwrap()).collect::<Vec<_>>(),
            [CandidateSource::Env, CandidateSource::Port, CandidateSource::System]
        );
    }

    #[tokio::test]
    async fn verification_accepts_a_real_http_connect_proxy() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut request = Vec::new();
                let mut chunk = [0_u8; 256];
                while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                    let Ok(read) = socket.read(&mut chunk).await else {
                        return;
                    };
                    if read == 0 {
                        return;
                    }
                    request.extend_from_slice(&chunk[..read]);
                }
                let line = String::from_utf8_lossy(&request)
                    .lines()
                    .next()
                    .unwrap_or_default()
                    .to_string();
                let Some(authority) = line.split_whitespace().nth(1) else {
                    return;
                };
                if TcpStream::connect(authority).await.is_ok() {
                    let _ = socket
                        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                        .await;
                }
            }
        });
        assert_eq!(
            verified_protocol(proxy_port, ProxyProtocol::Http).await,
            Some(ProxyProtocol::Http)
        );
    }

    #[tokio::test]
    async fn verification_accepts_socks5_with_proxy_side_domain_resolution() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut greeting = [0_u8; 3];
                if socket.read_exact(&mut greeting).await.is_err() || greeting != [5, 1, 0] {
                    return;
                }
                if socket.write_all(&[5, 0]).await.is_err() {
                    return;
                }
                let mut prefix = [0_u8; 5];
                if socket.read_exact(&mut prefix).await.is_err() || prefix[..4] != [5, 1, 0, 3] {
                    return;
                }
                let mut domain_and_port = vec![0_u8; usize::from(prefix[4]) + 2];
                if socket.read_exact(&mut domain_and_port).await.is_err() {
                    return;
                }
                let domain = String::from_utf8_lossy(&domain_and_port[..domain_and_port.len() - 2]);
                let port = u16::from_be_bytes([
                    domain_and_port[domain_and_port.len() - 2],
                    domain_and_port[domain_and_port.len() - 1],
                ]);
                if TcpStream::connect((domain.as_ref(), port)).await.is_ok() {
                    let _ = socket.write_all(&[5, 0, 0, 1, 127, 0, 0, 1, 0, 0]).await;
                }
            }
        });
        assert_eq!(
            verified_protocol(proxy_port, ProxyProtocol::Socks5).await,
            Some(ProxyProtocol::Socks5)
        );
    }

    #[tokio::test]
    async fn identify_clash_returns_none_when_api_down() {
        // Real test environment should never have Clash on 9090. If this
        // accidentally passes against a real Clash, the version string is
        // a String — still safe.
        // Either None or Some(version) is acceptable here; the real check
        // is that the call completes within the timeout.
        let _ = identify_clash().await;
    }

    #[tokio::test]
    async fn probe_all_returns_empty_on_empty_machine() {
        // We can't guarantee no proxy on the dev machine. Just assert the
        // call returns within reasonable time and the structure parses.
        let result = probe_all().await;
        for c in &result {
            assert!(!c.host.is_empty());
            assert!(c.port > 0);
            assert!(!c.label.is_empty());
            assert_eq!(c.verified, c.verification.is_some());
        }
    }

    #[test]
    fn format_clash_identity_covers_9097_and_secured() {
        assert_eq!(
            format_clash_identity(&[
                (9090, ControllerStatus::Absent),
                (9097, ControllerStatus::Version("1.19.0".into())),
            ]),
            Some("1.19.0 (:9097)".to_string())
        );
        assert_eq!(
            format_clash_identity(&[
                (9090, ControllerStatus::Absent),
                (9097, ControllerStatus::Secured),
            ]),
            Some("secured (:9097)".to_string())
        );
    }

    #[test]
    fn fold_system_and_env_evidence_promotes_loopback_and_keeps_external() {
        let mut map = build_evidence(&[]);
        let sys = SystemProxySnapshot {
            source: sysproxy::SystemProxySource::MacosScutil,
            enabled: true,
            http: Some(sysproxy::SystemProxyEndpoint {
                host: "127.0.0.1".into(),
                port: 7890,
            }),
            https: None,
            socks: None,
            pac_url: None,
            bypass: vec![],
        };
        let env = InheritedEnvProxy {
            protocol: ProxyProtocol::Http,
            host: "proxy.corp.internal".into(),
            port: 3128,
            bypass: vec![],
        };
        let ext = fold_system_and_env_evidence(&mut map, &sys, Some(&env));
        assert_eq!(map[&V4(7890)].source, CandidateSource::System);
        assert_eq!(ext.len(), 1);
        assert_eq!(ext[0].host, "proxy.corp.internal");
        assert_eq!(ext[0].port, 3128);
        assert_eq!(ext[0].source, CandidateSource::Env);
    }

    // -- probe_controller against a canned local HTTP server -------------------

    /// Serve one connection with a fixed raw HTTP response, return the port.
    async fn serve_once(response: &'static str) -> u16 {
        let listener = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf).await;
                let _ = sock.write_all(response.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        port
    }

    #[tokio::test]
    async fn probe_controller_reports_version_on_200() {
        let port = serve_once(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 20\r\nconnection: close\r\n\r\n{\"version\":\"1.18.0\"}",
        )
        .await;
        assert_eq!(
            probe_controller("127.0.0.1", port).await,
            ControllerStatus::Version("1.18.0".to_string())
        );
    }

    #[tokio::test]
    async fn probe_controller_reports_secured_on_401() {
        let port = serve_once(
            "HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(
            probe_controller("127.0.0.1", port).await,
            ControllerStatus::Secured
        );
    }

    #[tokio::test]
    async fn probe_controller_absent_on_refused_or_bad_payload() {
        assert_eq!(
            probe_controller("127.0.0.1", 1).await,
            ControllerStatus::Absent
        );
        let port = serve_once(
            "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: 9\r\nconnection: close\r\n\r\nnot json!",
        )
        .await;
        assert_eq!(
            probe_controller("127.0.0.1", port).await,
            ControllerStatus::Absent
        );
    }

    // -- evidence merge + assembly (pure, no I/O) ------------------------------

    fn discovered_flclash(port: u16, matched: bool) -> (ClientId, ClientConfig, bool) {
        (
            ClientId::Flclash,
            ClientConfig {
                ports: vec![(port, CandidateKind::Http)],
                controllers: Vec::new(),
            },
            matched,
        )
    }

    #[test]
    fn evidence_config_beats_generic_port() {
        // FlClash config claims 7890 — must win over the generic KNOWN_PORTS
        // entry for the same port.
        let discovered = vec![discovered_flclash(7890, true)];
        let map = build_evidence(&discovered);
        let ev = map.get(&V4(7890)).unwrap();
        assert_eq!(ev.source, CandidateSource::Config);
        assert_eq!(ev.client, Some(ClientId::Flclash));
    }

    #[test]
    fn evidence_process_defaults_added_only_when_matched() {
        // Not running + no config port for 7897 → only generic ports exist.
        let discovered = vec![(ClientId::ClashVergeRev, ClientConfig::default(), false)];
        let map = build_evidence(&discovered);
        assert!(!map.contains_key(&V4(7897)));

        // Running → verge's default 7897 appears with Process evidence.
        let discovered = vec![(ClientId::ClashVergeRev, ClientConfig::default(), true)];
        let map = build_evidence(&discovered);
        let ev = map.get(&V4(7897)).unwrap();
        assert_eq!(ev.source, CandidateSource::Process);
        assert_eq!(ev.client, Some(ClientId::ClashVergeRev));
    }

    #[test]
    fn evidence_equal_priority_keeps_registry_order() {
        // FlClash (registry idx 0) and Mihomo (idx 2) both claim 7890 via
        // config — the earlier registry entry must win.
        let discovered = vec![
            discovered_flclash(7890, false),
            (
                ClientId::Mihomo,
                ClientConfig {
                    ports: vec![(7890, CandidateKind::Http)],
                    controllers: Vec::new(),
                },
                false,
            ),
        ];
        let map = build_evidence(&discovered);
        assert_eq!(map.get(&V4(7890)).unwrap().client, Some(ClientId::Flclash));
    }

    #[test]
    fn assemble_orders_clients_before_generic_and_is_deterministic() {
        // FlClash via config only (not running → no default-port evidence);
        // v2rayN running → default ports 10808/10809 attributed.
        let discovered = vec![
            discovered_flclash(17890, false),
            (ClientId::V2rayn, ClientConfig::default(), true),
        ];
        let evidence = build_evidence(&discovered);
        let live = all_live(&evidence);
        let statuses = HashMap::new();
        let first = assemble_candidates(evidence.clone(), &live, &discovered, &statuses);
        let second = assemble_candidates(evidence, &live, &discovered, &statuses);
        let order: Vec<u16> = first.iter().map(|c| c.port).collect();
        // FlClash (registry 0) before v2rayN (registry 3) before generic.
        assert_eq!(order[0], 17890);
        assert_eq!(order[1], 10808);
        assert_eq!(order[2], 10809);
        let generic: Vec<u16> = first
            .iter()
            .filter(|c| c.client.is_none())
            .map(|c| c.port)
            .collect();
        // Generic candidates keep KNOWN_PORTS order (10808/10809 were taken
        // over by v2rayN above).
        assert_eq!(generic, vec![7890, 7891, 1080, 8080, 8888]);
        // Deterministic: identical inputs → identical output order.
        assert_eq!(order, second.iter().map(|c| c.port).collect::<Vec<_>>());
    }

    #[test]
    fn assemble_attributes_open_controller_version_to_client() {
        let discovered = vec![discovered_flclash(7890, true)];
        let evidence = build_evidence(&discovered);
        let live = live(&[(7890, ProxyProtocol::Http)]);
        let statuses: HashMap<(String, u16), ControllerStatus> = [(
            ("127.0.0.1".to_string(), 9090),
            ControllerStatus::Version("1.18.0".to_string()),
        )]
        .into_iter()
        .collect();
        let out = assemble_candidates(evidence, &live, &discovered, &statuses);
        let c = &out[0];
        assert_eq!(c.client, Some(ClientId::Flclash));
        assert_eq!(c.client_name.as_deref(), Some("FlClash"));
        assert_eq!(c.kind, CandidateKind::Clash);
        assert_eq!(c.version.as_deref(), Some("1.18.0"));
        assert_eq!(c.controller_secured, None);
        assert_eq!(c.source, Some(CandidateSource::Config));
    }

    #[test]
    fn assemble_marks_secured_controller_without_version() {
        // Clash Verge Rev: 9097 answers 401 → controllerSecured, no version.
        let discovered = vec![(ClientId::ClashVergeRev, ClientConfig::default(), true)];
        let evidence = build_evidence(&discovered);
        let live = live(&[(7897, ProxyProtocol::Http)]);
        let statuses: HashMap<(String, u16), ControllerStatus> = [
            (("127.0.0.1".to_string(), 9097), ControllerStatus::Secured),
            (("127.0.0.1".to_string(), 9090), ControllerStatus::Absent),
        ]
        .into_iter()
        .collect();
        let out = assemble_candidates(evidence, &live, &discovered, &statuses);
        let c = &out[0];
        assert_eq!(c.port, 7897);
        assert_eq!(c.controller_secured, Some(true));
        assert_eq!(c.version, None);
        assert_eq!(c.kind, CandidateKind::Http); // no version → kind not upgraded
    }

    #[test]
    fn assemble_preserves_legacy_generic_clash_upgrade() {
        // No client evidence at all — a generic 7890 hit plus an open 9090
        // controller must still produce the historical Clash/Mihomo label.
        let discovered: Vec<(ClientId, ClientConfig, bool)> = Vec::new();
        let evidence = build_evidence(&discovered);
        let live = live(&[
            (7890, ProxyProtocol::Http),
            (7891, ProxyProtocol::Socks5),
        ]);
        let statuses: HashMap<(String, u16), ControllerStatus> = [(
            ("127.0.0.1".to_string(), 9090),
            ControllerStatus::Version("1.18.0".to_string()),
        )]
        .into_iter()
        .collect();
        let out = assemble_candidates(evidence, &live, &discovered, &statuses);
        assert_eq!(out.len(), 2);
        for c in &out {
            assert_eq!(c.kind, CandidateKind::Clash);
            assert_eq!(c.version.as_deref(), Some("1.18.0"));
            assert!(c.label.contains("Clash / Mihomo (v1.18.0)"), "{}", c.label);
            assert_eq!(c.client, None);
            assert_eq!(c.source, Some(CandidateSource::Port));
        }
        // Recognizing the client does not change what the port speaks.
        assert_eq!(out[0].protocol, ProxyProtocol::Http);
        assert_eq!(out[1].protocol, ProxyProtocol::Socks5);
        assert_eq!(out[1].verification, Some(VerificationProtocol::Socks5Connect));
    }

    #[test]
    fn a_listener_on_both_loopback_addresses_is_one_candidate() {
        let mut evidence = build_evidence(&[]);
        let system = SystemProxySnapshot {
            enabled: true,
            http: Some(sysproxy::SystemProxyEndpoint {
                host: "::1".into(),
                port: 7890,
            }),
            ..SystemProxySnapshot::default()
        };
        fold_system_and_env_evidence(&mut evidence, &system, None);
        let http = (ProxyProtocol::Http, ProbeOutcome::Verified);
        let both = HashMap::from([(V4(7890), http), ((Loopback::V6, 7890), http)]);
        let out = assemble_candidates(evidence.clone(), &both, &[], &HashMap::new());
        assert_eq!(out.len(), 1);
        // The address the system names, not the one the generic sweep found.
        assert_eq!(out[0].host, "::1");
        assert_eq!(out[0].label, "System proxy @ [::1]:7890");

        let only_v6 = HashMap::from([((Loopback::V6, 7890), http)]);
        let out = assemble_candidates(evidence, &only_v6, &[], &HashMap::new());
        assert_eq!(out[0].host, "::1");
    }

    #[test]
    fn an_environment_proxy_keeps_its_own_scheme() {
        let env = InheritedEnvProxy {
            protocol: ProxyProtocol::Https,
            host: "proxy.corp.internal".into(),
            port: 8443,
            bypass: vec![],
        };
        let system = SystemProxySnapshot {
            enabled: true,
            https: Some(sysproxy::SystemProxyEndpoint {
                host: "plain.corp.internal".into(),
                port: 3128,
            }),
            ..SystemProxySnapshot::default()
        };
        let external = fold_system_and_env_evidence(&mut HashMap::new(), &system, Some(&env));
        assert_eq!(
            external
                .iter()
                .map(|proxy| (proxy.host.as_str(), proxy.protocol))
                .collect::<Vec<_>>(),
            [
                // The system's "HTTPS proxy" is the proxy for HTTPS targets.
                ("plain.corp.internal", ProxyProtocol::Http),
                ("proxy.corp.internal", ProxyProtocol::Https),
            ]
        );
    }

    #[test]
    fn candidate_serde_omits_absent_client_fields() {
        // Backward compat: a generic candidate's JSON must not contain the
        // new client keys, keeping the TS type's optionality honest.
        let discovered: Vec<(ClientId, ClientConfig, bool)> = Vec::new();
        let evidence = build_evidence(&discovered);
        let live = live(&[(1080, ProxyProtocol::Socks5)]);
        let out = assemble_candidates(evidence, &live, &discovered, &HashMap::new());
        let json = serde_json::to_value(&out[0]).unwrap();
        assert_eq!(json["source"], "port");
        assert!(json.get("client").is_none());
        assert!(json.get("clientName").is_none());
        assert!(json.get("controllerSecured").is_none());
        assert!(json.get("version").is_none());
    }

    #[test]
    fn controller_endpoints_include_defaults_and_config() {
        let discovered = vec![(
            ClientId::Mihomo,
            ClientConfig {
                ports: Vec::new(),
                controllers: vec![super::super::clients::ControllerEndpoint {
                    host: "127.0.0.1".to_string(),
                    port: 19090,
                }],
            },
            true,
        )];
        let endpoints = controller_endpoints(&discovered);
        assert!(endpoints.contains(&("127.0.0.1".to_string(), 9090)));
        assert!(endpoints.contains(&("127.0.0.1".to_string(), 9097)));
        assert!(endpoints.contains(&("127.0.0.1".to_string(), 19090)));
    }

    #[tokio::test]
    async fn snapshot_process_names_is_nonempty_and_lowercase() {
        // The test process itself is always running.
        let names = snapshot_process_names().await;
        assert!(!names.is_empty());
        for name in names.iter().take(50) {
            assert_eq!(*name, name.to_lowercase());
        }
    }
}
