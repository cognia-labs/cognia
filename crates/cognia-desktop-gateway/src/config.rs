//! The operator's configuration, from the environment Compose sets.

use std::net::SocketAddr;
use std::path::PathBuf;

use cognia_net::egress::{classify_dest, DestClass, IpCidr};

/// Where the desktops reach the proxy.
pub const LISTEN_ENV: &str = "COGNIA_DESKTOP_GATEWAY_LISTEN";
/// Where `cognia-server` connects.
pub const SOCKET_ENV: &str = "COGNIA_DESKTOP_GATEWAY_SOCKET";
/// The uids allowed to connect there.
pub const ALLOWED_UIDS_ENV: &str = "COGNIA_DESKTOP_GATEWAY_ALLOWED_UIDS";
/// Allowed domains and recorded decisions.
pub const STATE_DIR_ENV: &str = "COGNIA_DESKTOP_GATEWAY_STATE_DIR";
/// The range every desktop network is cut from. A client outside it is not a
/// desktop, and an address outside it is not a screen.
pub const SUBNET_ENV: &str = "COGNIA_DESKTOP_SUBNET";

/// Where Linux says whether this network namespace forwards packets.
pub const IP_FORWARD: &str = "/proc/sys/net/ipv4/ip_forward";

/// Docker turns forwarding on inside a container. This one stands on every
/// desktop's network and on the way out, so with it on, a desktop could route
/// around the proxy.
pub fn refuse_forwarding(ip_forward: Option<&str>) -> Result<(), String> {
    match ip_forward.map(str::trim) {
        None | Some("0") => Ok(()),
        Some(_) => Err(
            "this container forwards packets; start it with --sysctl net.ipv4.ip_forward=0".into(),
        ),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub listen: SocketAddr,
    pub socket: PathBuf,
    pub allowed_uids: Vec<u32>,
    pub state_dir: PathBuf,
    pub desktops: IpCidr,
}

impl Config {
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let set = |key: &str| {
            lookup(key)
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        };
        let or = |key: &str, default: &str| set(key).unwrap_or_else(|| default.to_string());
        let listen = or(LISTEN_ENV, "0.0.0.0:3128");
        let subnet = set(SUBNET_ENV).ok_or_else(|| {
            format!("{SUBNET_ENV} is required: name the range of desktop networks")
        })?;
        let desktops = IpCidr::parse(&subnet)
            .filter(|cidr| {
                cidr.prefix() >= 8 && classify_dest(&cidr.network()) == DestClass::Private
            })
            .ok_or_else(|| format!("{SUBNET_ENV}={subnet:?} is not a private network range"))?;
        let uids = set(ALLOWED_UIDS_ENV)
            .ok_or_else(|| format!("{ALLOWED_UIDS_ENV} is required: name cognia-server's uid"))?;
        Ok(Self {
            listen: listen
                .parse()
                .map_err(|e| format!("{LISTEN_ENV}={listen:?}: {e}"))?,
            socket: or(SOCKET_ENV, "/run/cognia-desktop-gateway/control.sock").into(),
            allowed_uids: parse_uids(&uids)?,
            state_dir: or(STATE_DIR_ENV, "/var/lib/cognia-desktop-gateway").into(),
            desktops,
        })
    }
}

#[cfg(unix)]
fn parse_uids(raw: &str) -> Result<Vec<u32>, String> {
    cognia_host_service::local_socket::parse_uids(raw)
        .map_err(|e| format!("{ALLOWED_UIDS_ENV}: {e}"))
}

#[cfg(not(unix))]
fn parse_uids(_raw: &str) -> Result<Vec<u32>, String> {
    Err("the desktop gateway needs Unix sockets".into())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn read(subnet: Option<&str>, uids: Option<&str>) -> Result<Config, String> {
        Config::from_lookup(|key| match key {
            SUBNET_ENV => subnet.map(Into::into),
            ALLOWED_UIDS_ENV => uids.map(Into::into),
            _ => None,
        })
    }

    #[test]
    fn the_desktops_and_the_caller_have_to_be_named() {
        let config = read(Some("10.213.0.0/16"), Some("10001")).unwrap();
        assert!(config.desktops.contains(&"10.213.4.2".parse().unwrap()));
        assert_eq!(config.listen.port(), 3128);
        assert!(read(None, Some("1")).unwrap_err().contains(SUBNET_ENV));
        assert!(read(Some("10.213.0.0/16"), None)
            .unwrap_err()
            .contains(ALLOWED_UIDS_ENV));
    }

    #[test]
    fn a_router_does_not_start() {
        assert!(refuse_forwarding(Some("1\n")).is_err());
        assert!(refuse_forwarding(Some("0\n")).is_ok());
        assert!(refuse_forwarding(None).is_ok());
    }

    #[test]
    fn a_public_or_unbounded_range_is_refused() {
        for range in [
            "8.8.8.0/24",
            "0.0.0.0/0",
            "10.0.0.0/7",
            "169.254.0.0/16",
            "nope",
        ] {
            assert!(read(Some(range), Some("1")).is_err(), "{range}");
        }
    }
}
