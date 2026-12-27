//! Live network measurements for the desktop status bar: how many bytes this
//! machine has moved, and how long one HTTP round trip to a chosen endpoint
//! takes.
//!
//! - [`read_interface_counters`] — cumulative receive / transmit byte counters
//!   summed over the machine's *physical* interfaces. Stateless: the caller
//!   samples twice and divides the delta by the interval, so two windows (or a
//!   window and a test) never share a baseline. Loopback is skipped because it
//!   is not the network, and tunnel / virtual interfaces are skipped because
//!   their traffic is already counted once on the physical link that carries
//!   it — a VPN or a TUN-mode proxy client would otherwise double the figure.
//! - [`LatencyProbe`] — times a `HEAD` against a URL through the live proxy
//!   policy ([`crate::proxy_config::apply_reqwest_policy`]), on a client it
//!   keeps between probes. Reusing the client keeps the connection alive, so a
//!   probe after the first measures one request round trip rather than DNS +
//!   TCP + TLS every time. The client is rebuilt whenever the target origin or
//!   the proxy configuration changes, so it never carries a stale route or
//!   stale credentials (the hazard [`crate::proxy_config::managed_client`]
//!   warns about for clients cached in struct fields).
//!
//! Any HTTP answer counts as a measurement: the probe sends no credentials, so
//! a provider answering 401 / 404 / 405 is exactly as reachable as one
//! answering 200. Only a transport failure is a failure.

use std::net::IpAddr;
use std::sync::{Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use sha2::{Digest, Sha256};
use sysinfo::Networks;
use tokio::sync::Mutex;

use crate::net_system;
use crate::proxy_config::sysproxy::{self, SystemProxySnapshot};
use crate::proxy_config::{self, ProxyRouteSummary};

/// Coarse classification of a network interface for UI labeling (N11).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum InterfaceKind {
    Wifi,
    Ethernet,
    Cellular,
    VpnTun,
    Loopback,
    Virtual,
    Other,
}

/// Active VPN / TUN virtual tunnel detected on the host (N6).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TunnelKind {
    Tun,
    Wireguard,
    Tailscale,
    Vpn,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveTunnel {
    pub name: String,
    pub kind: TunnelKind,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ipv4: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ipv6: Vec<String>,
}

/// One interface's cumulative counters + address metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InterfaceCounters {
    pub name: String,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub kind: InterfaceKind,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ipv4: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ipv6: Vec<String>,
}

/// Cumulative counters over every counted interface, plus the breakdown,
/// active TUN/VPN tunnels, DNS servers, and OS system proxy snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkCounters {
    /// Sum of `interfaces[].rx_bytes`.
    pub rx_bytes: u64,
    /// Sum of `interfaces[].tx_bytes`.
    pub tx_bytes: u64,
    /// Counted interfaces, busiest (by total bytes) first.
    pub interfaces: Vec<InterfaceCounters>,
    /// Wall-clock milliseconds when the counters were read, so the caller's
    /// rate is computed over the real interval rather than its timer's.
    pub at_ms: u64,
    /// Active TUN / WireGuard / Tailscale / VPN tunnels skipped from byte totals
    /// to avoid double counting, exposed so users can see transparent routing (N6).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub active_tunnels: Vec<ActiveTunnel>,
    /// The interface or tunnel the default route leaves through, when the
    /// system names one. An idle Wi-Fi card is not the connection in use.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_interface: Option<String>,
    /// The resolvers in use (cached); absent where the platform does not say.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dns_servers: Option<Vec<String>>,
    /// Operating-system proxy snapshot (best-effort, cached).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system_proxy: Option<SystemProxySnapshot>,
}

/// Short BSD/Linux interface families that are not a physical link of their
/// own: loopback, tunnels, PPP, Apple's peer-to-peer / access-point / 6to4
/// interfaces. Matched only as `<family><digits>` (`lo0`, `utun3`, `ap1`), so
/// a Windows name that merely starts with the letters ("Local Area
/// Connection") still counts.
const SKIPPED_FAMILIES: &[&str] = &[
    "lo", "utun", "tun", "tap", "wg", "ipsec", "ppp", "gif", "stf", "awdl", "llw", "anpi", "ap",
    "bridge", "vmnet", "vboxnet", "virbr", "docker",
];

/// Prefixes that name a virtual interface whatever follows them: container
/// veth pairs, Docker networks, overlay VPNs, Windows tunnel adapters.
const SKIPPED_PREFIXES: &[&str] = &[
    "veth",
    "br-",
    "zt",
    "tailscale",
    "isatap",
    "teredo",
    "vethernet",
];

/// Substrings that mark a virtual interface on Windows, where names are
/// descriptive ("Loopback Pseudo-Interface 1", "VirtualBox Host-Only").
const SKIPPED_SUBSTRINGS: &[&str] = &["loopback", "pseudo-interface", "virtual", "vpn"];

fn is_family_member(name: &str, family: &str) -> bool {
    name.strip_prefix(family)
        .is_some_and(|rest| rest.chars().all(|c| c.is_ascii_digit()))
}

/// What an interface is, decided once so that a tunnel can neither be listed and
/// counted as a physical link at the same time nor be neither.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct InterfaceClass {
    kind: InterfaceKind,
    tunnel: Option<TunnelKind>,
}

impl InterfaceClass {
    /// Whether its bytes reach the network and are not already counted on
    /// another interface.
    fn is_counted(self) -> bool {
        matches!(
            self.kind,
            InterfaceKind::Wifi
                | InterfaceKind::Ethernet
                | InterfaceKind::Cellular
                | InterfaceKind::Other
        )
    }
}

/// Classify an interface by its name, and by `wireless` where the system knows
/// whether the link is Wi-Fi.
fn classify_interface(name: &str, wireless: Option<bool>) -> InterfaceClass {
    let lower = name.trim().to_ascii_lowercase();
    if let Some(tunnel) = classify_tunnel_kind(&lower) {
        return InterfaceClass {
            kind: InterfaceKind::VpnTun,
            tunnel: Some(tunnel),
        };
    }
    let kind = if is_family_member(&lower, "lo") || lower.contains("loopback") {
        InterfaceKind::Loopback
    } else if lower.is_empty()
        || SKIPPED_FAMILIES
            .iter()
            .any(|family| is_family_member(&lower, family))
        || SKIPPED_PREFIXES
            .iter()
            .any(|prefix| lower.starts_with(prefix))
        || SKIPPED_SUBSTRINGS
            .iter()
            .any(|needle| lower.contains(needle))
    {
        InterfaceKind::Virtual
    } else if wireless == Some(true)
        || lower.starts_with("wl")
        || ["wi-fi", "wifi", "wlan", "wireless"]
            .iter()
            .any(|needle| lower.contains(needle))
    {
        InterfaceKind::Wifi
    } else if lower.starts_with("wwan") || lower.starts_with("pdp_ip") || lower.contains("cellular")
    {
        InterfaceKind::Cellular
    } else if ["eth", "enp", "eno", "ens", "enx"]
        .iter()
        .any(|prefix| lower.starts_with(prefix))
        || lower.contains("ethernet")
        || lower.contains("local area connection")
        // Every Apple network port is an `en<n>`, Wi-Fi included.
        || (is_family_member(&lower, "en") && wireless == Some(false))
    {
        InterfaceKind::Ethernet
    } else {
        InterfaceKind::Other
    };
    InterfaceClass { kind, tunnel: None }
}

/// The user-facing VPN/TUN kind of an interface, if it is one.
fn classify_tunnel_kind(lower: &str) -> Option<TunnelKind> {
    if lower.starts_with("tailscale") {
        return Some(TunnelKind::Tailscale);
    }
    if is_family_member(lower, "wg") || lower.contains("wireguard") {
        return Some(TunnelKind::Wireguard);
    }
    if is_family_member(lower, "utun")
        || is_family_member(lower, "tun")
        || is_family_member(lower, "tap")
        || lower.starts_with("zt")
    {
        return Some(TunnelKind::Tun);
    }
    if is_family_member(lower, "ipsec") || is_family_member(lower, "ppp") || lower.contains("vpn") {
        return Some(TunnelKind::Vpn);
    }
    None
}

/// The last read value and when it was read.
type TimedCache<T> = OnceLock<StdMutex<Option<(Instant, T)>>>;

fn read_dns_servers_cached() -> Option<Vec<String>> {
    const TTL: Duration = Duration::from_secs(30);
    static CACHE: TimedCache<Option<Vec<String>>> = OnceLock::new();
    let lock = CACHE.get_or_init(|| StdMutex::new(None));
    if let Ok(mut guard) = lock.lock() {
        if let Some((at, ref servers)) = *guard {
            if at.elapsed() < TTL {
                return servers.clone();
            }
        }
        let servers = net_system::dns_servers();
        *guard = Some((Instant::now(), servers.clone()));
        return servers;
    }
    None
}

fn read_system_proxy_cached() -> Option<SystemProxySnapshot> {
    const TTL: Duration = Duration::from_secs(15);
    static CACHE: TimedCache<Option<SystemProxySnapshot>> = OnceLock::new();
    let lock = CACHE.get_or_init(|| StdMutex::new(None));
    if let Ok(mut guard) = lock.lock() {
        if let Some((at, ref cached)) = *guard {
            if at.elapsed() < TTL {
                return cached.clone();
            }
        }
        let snap = sysproxy::read_system_proxy();
        let val = (snap.source != sysproxy::SystemProxySource::None).then_some(snap);
        *guard = Some((Instant::now(), val.clone()));
        return val;
    }
    None
}

/// One interface as the system reports it.
#[derive(Debug, Clone, Default)]
struct RawInterface {
    name: String,
    rx_bytes: u64,
    tx_bytes: u64,
    addresses: Vec<IpAddr>,
    wireless: Option<bool>,
}

/// Whether an address can carry traffic beyond its own link. macOS keeps a few
/// `utun` devices up that hold nothing but an IPv6 link-local address.
fn is_routable(address: &IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => !v4.is_loopback() && !v4.is_link_local(),
        IpAddr::V6(v6) => !v6.is_loopback() && v6.segments()[0] & 0xffc0 != 0xfe80,
    }
}

fn address_strings(addresses: &[IpAddr], keep: impl Fn(&IpAddr) -> bool) -> Vec<String> {
    let mut out: Vec<String> = addresses
        .iter()
        .filter(|address| !address.is_loopback() && keep(address))
        .map(ToString::to_string)
        .collect();
    out.sort();
    out.dedup();
    out
}

/// Fold the system's interfaces into [`NetworkCounters`]. Pure, so the
/// classification and the sums are testable without the host's own.
fn summarize_interfaces(
    raw: Vec<RawInterface>,
    primary_address: Option<IpAddr>,
    at_ms: u64,
) -> NetworkCounters {
    let mut counters = NetworkCounters {
        rx_bytes: 0,
        tx_bytes: 0,
        interfaces: Vec::new(),
        at_ms,
        active_tunnels: Vec::new(),
        primary_interface: primary_address.and_then(|address| {
            raw.iter()
                .find(|iface| iface.addresses.contains(&address))
                .map(|iface| iface.name.clone())
        }),
        dns_servers: None,
        system_proxy: None,
    };
    for iface in raw {
        let class = classify_interface(&iface.name, iface.wireless);
        let ipv4 = address_strings(&iface.addresses, IpAddr::is_ipv4);
        let ipv6 = address_strings(&iface.addresses, IpAddr::is_ipv6);
        if class.is_counted() {
            counters.rx_bytes = counters.rx_bytes.saturating_add(iface.rx_bytes);
            counters.tx_bytes = counters.tx_bytes.saturating_add(iface.tx_bytes);
            counters.interfaces.push(InterfaceCounters {
                name: iface.name,
                rx_bytes: iface.rx_bytes,
                tx_bytes: iface.tx_bytes,
                kind: class.kind,
                ipv4,
                ipv6,
            });
        } else if let Some(kind) = class
            .tunnel
            .filter(|_| iface.addresses.iter().any(is_routable))
        {
            counters.active_tunnels.push(ActiveTunnel {
                name: iface.name,
                kind,
                ipv4,
                ipv6,
            });
        }
    }
    counters.interfaces.sort_by(|a, b| {
        (b.rx_bytes.saturating_add(b.tx_bytes))
            .cmp(&a.rx_bytes.saturating_add(a.tx_bytes))
            .then_with(|| a.name.cmp(&b.name))
    });
    counters.active_tunnels.sort_by(|a, b| a.name.cmp(&b.name));
    counters
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Read the machine's cumulative interface counters, active VPN/TUN tunnels,
/// DNS servers, and OS system proxy right now.
pub fn read_interface_counters() -> NetworkCounters {
    let links = net_system::LinkTypes::read();
    let raw = Networks::new_with_refreshed_list()
        .iter()
        .map(|(name, data)| RawInterface {
            name: name.clone(),
            rx_bytes: data.total_received(),
            tx_bytes: data.total_transmitted(),
            addresses: data.ip_networks().iter().map(|net| net.addr).collect(),
            wireless: links.wireless(name),
        })
        .collect();
    NetworkCounters {
        dns_servers: read_dns_servers_cached(),
        system_proxy: read_system_proxy_cached(),
        ..summarize_interfaces(raw, net_system::primary_address(), now_ms())
    }
}

/// Upper bound on one probe. A slower answer is reported as a timeout: on a
/// status bar a number past this is no more useful than "unreachable".
pub const DEFAULT_PROBE_TIMEOUT: Duration = Duration::from_secs(8);

/// One latency measurement.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LatencySample {
    /// `true` when an HTTP answer arrived (any status).
    pub ok: bool,
    /// Round trip of the measured request, in milliseconds. On a reused
    /// connection this is one request; on a fresh one it is the warm request
    /// that follows the connection setup, or the setup itself (equal to
    /// `connect_ms`) when the connection did not last for a second request.
    pub latency_ms: Option<u64>,
    /// Total time of the request that opened a new connection (DNS + TCP +
    /// TLS + request), when this probe had to open one.
    pub connect_ms: Option<u64>,
    /// HTTP status of the measured answer.
    pub status: Option<u16>,
    /// Host the probe went to, for the UI's "to api.example.com" line.
    pub host: String,
    /// Direct or through which proxy.
    pub route: Option<ProxyRouteSummary>,
    /// Short transport error, when `ok` is false.
    pub error: Option<String>,
    pub at_ms: u64,
    /// How long the stages of a separate connection to the same target took,
    /// timed when this probe opened a new one. They describe the route, not
    /// parts of `latency_ms` or `connect_ms`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dns_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tcp_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tls_ms: Option<u64>,
}

struct CachedClient {
    key: String,
    client: reqwest::Client,
}

/// A latency prober that keeps its connection between probes.
#[derive(Default)]
pub struct LatencyProbe {
    cached: Mutex<Option<CachedClient>>,
}

/// The process-wide prober the desktop commands share.
pub fn shared_latency_probe() -> &'static LatencyProbe {
    static PROBE: std::sync::OnceLock<LatencyProbe> = std::sync::OnceLock::new();
    PROBE.get_or_init(LatencyProbe::default)
}

/// Origin of `url` (`scheme://host:port`), or `None` for a URL with no host.
fn origin_of(url: &reqwest::Url) -> Option<String> {
    let host = url.host_str()?;
    Some(match url.port() {
        Some(port) => format!("{}://{}:{}", url.scheme(), host, port),
        None => format!("{}://{}", url.scheme(), host),
    })
}

/// Cache key: the target origin plus a digest of the live proxy config, so a
/// changed route *or* changed credentials both force a fresh client without
/// keeping the credentials themselves in the key.
fn client_key(origin: &str, config_json: &str) -> String {
    let digest = Sha256::digest(config_json.as_bytes());
    format!("{origin}#{}", hex::encode(digest))
}

fn elapsed_ms(started: Instant) -> u64 {
    started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64
}

impl LatencyProbe {
    /// Time one `HEAD` against `url` through the live proxy policy.
    ///
    /// `timeout` bounds the whole call, the second request included.
    pub async fn probe(&self, url: &str, timeout: Duration) -> LatencySample {
        let at_ms = now_ms();
        let deadline = Instant::now() + timeout;
        let failure =
            |host: String, route: Option<ProxyRouteSummary>, error: String| LatencySample {
                ok: false,
                latency_ms: None,
                connect_ms: None,
                status: None,
                host,
                route,
                error: Some(error),
                at_ms,
                dns_ms: None,
                tcp_ms: None,
                tls_ms: None,
            };

        let parsed = match reqwest::Url::parse(url) {
            Ok(parsed) if matches!(parsed.scheme(), "http" | "https") => parsed,
            Ok(_) => return failure(String::new(), None, "unsupported URL scheme".into()),
            Err(error) => return failure(String::new(), None, format!("invalid URL: {error}")),
        };
        let host = parsed.host_str().unwrap_or_default().to_string();
        let Some(origin) = origin_of(&parsed) else {
            return failure(host, None, "URL has no host".into());
        };
        let config = match proxy_config::current() {
            Ok(config) => config,
            Err(error) => return failure(host, None, error.to_string()),
        };
        let config_json = serde_json::to_string(&config).unwrap_or_default();
        let key = client_key(&origin, &config_json);

        let mut cached = self.cached.lock().await;
        let mut route = None;
        let fresh = cached.as_ref().map(|c| c.key != key).unwrap_or(true);
        if fresh {
            proxy_config::ensure_crypto_provider();
            // No timeout here: the client outlives this call and its budget.
            let builder = reqwest::Client::builder()
                .pool_idle_timeout(Duration::from_secs(120))
                .pool_max_idle_per_host(1);
            let (builder, summary) = match proxy_config::apply_reqwest_policy(builder, url) {
                Ok(applied) => applied,
                Err(error) => return failure(host, None, error.to_string()),
            };
            let client = match builder.build() {
                Ok(client) => client,
                Err(error) => {
                    return failure(host, Some(summary), format!("client build failed: {error}"))
                }
            };
            route = Some(summary);
            *cached = Some(CachedClient {
                key: key.clone(),
                client,
            });
        } else if let Ok((_, summary)) =
            proxy_config::apply_reqwest_policy(reqwest::Client::builder(), url)
        {
            route = Some(summary);
        }
        let client = cached
            .as_ref()
            .map(|c| c.client.clone())
            .expect("client cached above");
        drop(cached);

        let send = |client: reqwest::Client| {
            let url = parsed.clone();
            async move {
                let started = Instant::now();
                let budget = deadline.saturating_duration_since(started);
                let result = client.head(url).timeout(budget).send().await;
                (elapsed_ms(started), result)
            }
        };

        let (first_ms, first) = send(client.clone()).await;
        let first = match first {
            Ok(response) => response,
            Err(error) => {
                // A dead pooled connection or a changed network: drop the
                // client so the next probe starts clean, unless another probe
                // has replaced it meanwhile.
                let mut cached = self.cached.lock().await;
                if cached.as_ref().is_some_and(|cached| cached.key == key) {
                    *cached = None;
                }
                return LatencySample {
                    latency_ms: None,
                    ..failure(host, route, error.without_url().to_string())
                };
            }
        };
        if !fresh {
            return LatencySample {
                ok: true,
                latency_ms: Some(first_ms),
                connect_ms: None,
                status: Some(first.status().as_u16()),
                host,
                route,
                error: None,
                at_ms,
                dns_ms: None,
                tcp_ms: None,
                tls_ms: None,
            };
        }

        // The first request on a new client paid for the connection. Measure
        // once more on the now-open connection for the round trip itself, and
        // capture segmented DNS/TCP/TLS breakdown concurrently (N8).
        let status = first.status().as_u16();
        drop(first);
        let timing_proxy = match route.as_ref() {
            Some(ProxyRouteSummary::Proxy { .. }) => Some(&config),
            _ => None,
        };
        let timing_timeout = deadline
            .saturating_duration_since(Instant::now())
            .min(Duration::from_secs(2));
        let ((warm_ms, warm), seg) = tokio::join!(
            send(client),
            proxy_config::wsproxy::probe_connection_timing(&parsed, timing_proxy, timing_timeout),
        );
        match warm {
            Ok(response) => LatencySample {
                ok: true,
                latency_ms: Some(warm_ms),
                connect_ms: Some(first_ms),
                status: Some(response.status().as_u16()),
                host,
                route,
                error: None,
                at_ms,
                dns_ms: seg.dns_ms,
                tcp_ms: seg.tcp_ms,
                tls_ms: seg.tls_ms,
            },
            // The setup request answered, so the endpoint is reachable; report
            // what was measured rather than a failure.
            Err(_) => LatencySample {
                ok: true,
                latency_ms: Some(first_ms),
                connect_ms: Some(first_ms),
                status: Some(status),
                host,
                route,
                error: None,
                at_ms,
                dns_ms: seg.dns_ms,
                tcp_ms: seg.tcp_ms,
                tls_ms: seg.tls_ms,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(name: &str, rx_bytes: u64, tx_bytes: u64, addresses: &[&str]) -> RawInterface {
        RawInterface {
            name: name.into(),
            rx_bytes,
            tx_bytes,
            addresses: addresses.iter().map(|a| a.parse().unwrap()).collect(),
            wireless: None,
        }
    }

    #[test]
    fn counts_physical_interfaces_only() {
        for name in [
            "en0",
            "en1",
            "eth0",
            "wlan0",
            "wlp2s0",
            "Wi-Fi",
            "Ethernet",
            "enp3s0",
            // Starts with "lo" / "ap" letters but is a real adapter.
            "Local Area Connection",
            "apple-wifi",
        ] {
            assert!(
                classify_interface(name, None).is_counted(),
                "{name} should count"
            );
        }
        for name in [
            "lo",
            "lo0",
            "utun3",
            "tun0",
            "wg0",
            "awdl0",
            "llw0",
            "bridge0",
            "docker0",
            "veth12ab",
            "br-1a2b",
            "vmnet8",
            "tailscale0",
            "Loopback Pseudo-Interface 1",
            "vEthernet (WSL)",
            "VirtualBox Host-Only Network",
            // Descriptive tunnel names: their bytes are on the physical link too.
            "WireGuard Tunnel",
            "office-wireguard",
            "OpenVPN Wintun",
            "",
        ] {
            assert!(
                !classify_interface(name, None).is_counted(),
                "{name:?} should be skipped"
            );
        }
    }

    #[test]
    fn names_wifi_only_where_the_link_is_known_to_be() {
        let kind = |name, wireless| classify_interface(name, wireless).kind;
        // The same name on a MacBook and on a wired Mac Studio.
        assert_eq!(kind("en0", Some(true)), InterfaceKind::Wifi);
        assert_eq!(kind("en0", Some(false)), InterfaceKind::Ethernet);
        assert_eq!(kind("en0", None), InterfaceKind::Other);
        assert_eq!(kind("wlan0", None), InterfaceKind::Wifi);
        assert_eq!(kind("eth0", None), InterfaceKind::Ethernet);
        assert_eq!(kind("wwan0", None), InterfaceKind::Cellular);
        assert_eq!(kind("lo0", None), InterfaceKind::Loopback);
        assert_eq!(kind("docker0", None), InterfaceKind::Virtual);
        assert_eq!(kind("utun4", None), InterfaceKind::VpnTun);
    }

    #[test]
    fn sums_counted_interfaces_and_orders_busiest_first() {
        let counters = summarize_interfaces(
            vec![
                raw("lo0", 9_000, 9_000, &["127.0.0.1"]),
                raw("en1", 10, 5, &[]),
                raw("en0", 1_000, 200, &["192.168.1.7", "fe80::1"]),
                raw("utun2", 800, 100, &["10.8.0.2"]),
            ],
            None,
            42,
        );
        assert_eq!(counters.rx_bytes, 1_010);
        assert_eq!(counters.tx_bytes, 205);
        assert_eq!(counters.at_ms, 42);
        let names: Vec<_> = counters
            .interfaces
            .iter()
            .map(|i| i.name.as_str())
            .collect();
        assert_eq!(names, ["en0", "en1"]);
        assert_eq!(counters.interfaces[0].ipv4, ["192.168.1.7"]);
        assert_eq!(counters.interfaces[0].ipv6, ["fe80::1"]);
    }

    #[test]
    fn lists_every_tunnel_that_carries_traffic_and_no_other() {
        let counters = summarize_interfaces(
            vec![
                raw("wg0", 1, 1, &["10.0.0.2"]),
                raw("office-wireguard", 1, 1, &["10.0.1.2"]),
                // IPv6 only.
                raw("utun5", 1, 1, &["fd7a:115c:a1e0::1"]),
                // The idle devices macOS keeps around.
                raw("utun0", 1, 1, &["fe80::ce81:b1c:bd2c:69e"]),
                raw("utun1", 0, 0, &[]),
            ],
            None,
            0,
        );
        let tunnels: Vec<_> = counters
            .active_tunnels
            .iter()
            .map(|t| (t.name.as_str(), t.kind))
            .collect();
        assert_eq!(
            tunnels,
            [
                ("office-wireguard", TunnelKind::Wireguard),
                ("utun5", TunnelKind::Tun),
                ("wg0", TunnelKind::Wireguard),
            ]
        );
        assert_eq!(counters.active_tunnels[1].ipv6, ["fd7a:115c:a1e0::1"]);
        assert_eq!((counters.rx_bytes, counters.interfaces.len()), (0, 0));
    }

    #[test]
    fn names_the_interface_the_default_route_uses() {
        let interfaces = || {
            vec![
                // An idle Wi-Fi card beside the wired link in use.
                raw("wlan0", 0, 0, &[]),
                raw("eth0", 5, 5, &["192.168.1.9"]),
                raw("tun0", 5, 5, &["10.8.0.2"]),
            ]
        };
        let primary = |address: Option<&str>| {
            summarize_interfaces(interfaces(), address.map(|a| a.parse().unwrap()), 0)
                .primary_interface
        };
        assert_eq!(primary(Some("192.168.1.9")).as_deref(), Some("eth0"));
        assert_eq!(primary(Some("10.8.0.2")).as_deref(), Some("tun0"));
        assert_eq!(primary(Some("203.0.113.1")), None);
        assert_eq!(primary(None), None);
    }

    #[test]
    fn saturates_instead_of_overflowing() {
        let counters = summarize_interfaces(
            vec![raw("en0", u64::MAX, 1, &[]), raw("en1", 5, u64::MAX, &[])],
            None,
            0,
        );
        assert_eq!(counters.rx_bytes, u64::MAX);
        assert_eq!(counters.tx_bytes, u64::MAX);
    }

    #[test]
    fn reads_the_hosts_counters_without_panicking() {
        let counters = read_interface_counters();
        assert!(counters.at_ms > 0);
        assert!(counters
            .interfaces
            .iter()
            .all(|i| classify_interface(&i.name, Some(true)).is_counted()));
    }

    #[test]
    fn cache_key_changes_with_origin_and_config_but_hides_the_config() {
        let a = client_key("https://api.example.com", r#"{"password":"hunter2"}"#);
        let b = client_key("https://api.example.com", r#"{"password":"other"}"#);
        let c = client_key("https://api.other.com", r#"{"password":"hunter2"}"#);
        assert_ne!(a, b);
        assert_ne!(a, c);
        assert!(!a.contains("hunter2"));
        assert_eq!(
            a,
            client_key("https://api.example.com", r#"{"password":"hunter2"}"#)
        );
    }

    #[test]
    fn origin_keeps_explicit_ports() {
        let url = reqwest::Url::parse("http://localhost:11434/v1").unwrap();
        assert_eq!(origin_of(&url).as_deref(), Some("http://localhost:11434"));
        let url = reqwest::Url::parse("https://api.example.com/v1").unwrap();
        assert_eq!(origin_of(&url).as_deref(), Some("https://api.example.com"));
    }

    #[tokio::test]
    async fn rejects_non_http_urls_without_touching_the_network() {
        let probe = LatencyProbe::default();
        let sample = probe
            .probe("ftp://example.com", Duration::from_secs(1))
            .await;
        assert!(!sample.ok);
        assert_eq!(sample.error.as_deref(), Some("unsupported URL scheme"));
        let sample = probe.probe("not a url", Duration::from_secs(1)).await;
        assert!(!sample.ok);
        assert!(sample.error.unwrap().starts_with("invalid URL"));
    }

    #[tokio::test]
    async fn measures_a_warm_round_trip_and_reuses_the_connection() {
        use wiremock::matchers::method;
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let _guard = proxy_config::NETWORK_ENV_TEST.lock().await;
        proxy_config::apply_current(proxy_config::ProxyConfig::default())
            .expect("direct policy applies");
        let server = MockServer::start().await;
        Mock::given(method("HEAD"))
            .respond_with(ResponseTemplate::new(404))
            .mount(&server)
            .await;
        let probe = LatencyProbe::default();
        let url = format!("{}/v1", server.uri());

        let first = probe.probe(&url, Duration::from_secs(5)).await;
        assert!(first.ok, "{first:?}");
        // Any answer is a measurement — the probe carries no credentials.
        assert_eq!(first.status, Some(404));
        assert!(first.latency_ms.is_some());
        assert!(
            first.connect_ms.is_some(),
            "a fresh client reports its setup"
        );
        assert_eq!(first.host, "127.0.0.1");

        let second = probe.probe(&url, Duration::from_secs(5)).await;
        assert!(second.ok);
        assert!(
            second.connect_ms.is_none(),
            "the pooled connection is reused"
        );
        assert_eq!(server.received_requests().await.unwrap().len(), 3);
    }

    #[tokio::test]
    async fn every_call_has_its_own_deadline_on_a_reused_connection() {
        use wiremock::matchers::method;
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let _guard = proxy_config::NETWORK_ENV_TEST.lock().await;
        proxy_config::apply_current(proxy_config::ProxyConfig::default()).unwrap();
        let server = MockServer::start().await;
        Mock::given(method("HEAD"))
            .respond_with(ResponseTemplate::new(200).set_delay(Duration::from_millis(300)))
            .mount(&server)
            .await;
        let probe = LatencyProbe::default();

        // The budget covers both requests of a fresh client. The first took
        // most of it, so the second is given up and the first is reported.
        let started = Instant::now();
        let first = probe.probe(&server.uri(), Duration::from_millis(450)).await;
        assert!(first.ok, "{first:?}");
        assert_eq!(first.latency_ms, first.connect_ms);
        assert!(started.elapsed() < Duration::from_millis(590));

        // Long, then short: the short budget holds on the client that is kept.
        let warm = probe.probe(&server.uri(), Duration::from_secs(5)).await;
        assert!(warm.ok && warm.connect_ms.is_none(), "{warm:?}");
        let started = Instant::now();
        let short = probe.probe(&server.uri(), Duration::from_millis(20)).await;
        assert!(!short.ok, "{short:?}");
        assert!(started.elapsed() < Duration::from_millis(250));

        // And short, then long.
        assert!(probe.probe(&server.uri(), Duration::from_secs(5)).await.ok);
    }

    #[tokio::test]
    async fn reports_an_unreachable_endpoint_as_a_failure() {
        let _guard = proxy_config::NETWORK_ENV_TEST.lock().await;
        proxy_config::apply_current(proxy_config::ProxyConfig::default())
            .expect("direct policy applies");
        let probe = LatencyProbe::default();
        // Port 9 (discard) on loopback: nothing listens there.
        let sample = probe
            .probe("http://127.0.0.1:9/", Duration::from_secs(2))
            .await;
        assert!(!sample.ok);
        assert!(sample.latency_ms.is_none());
        assert!(sample.error.is_some());
    }
}
