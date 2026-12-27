//! Which TCP ports the sockets of this machine hold, whoever owns them.
//!
//! A port can be in use without anybody listening on it: an outgoing connection
//! holds its local port, and a program that wants to listen there fails. Linux
//! gives ports from 32768 upward to such connections, but servers are often set
//! to begin far lower. A listener of another user is missing from what `lsof`
//! shows, too. The kernel's own table has all of them.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// A local address that a socket of a running program holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HeldPort {
    pub address: IpAddr,
    pub port: u16,
}

impl HeldPort {
    /// Whether it stands in the way of a program that listens on loopback.
    pub fn blocks_loopback(&self) -> bool {
        self.address.is_loopback() || self.address.is_unspecified()
    }
}

/// Connection states in which no program holds the socket any more, or is about
/// to let it go: FIN_WAIT1, FIN_WAIT2, TIME_WAIT, CLOSE, LAST_ACK and CLOSING.
/// A server that was just stopped leaves them behind, and its next start can
/// take the port again.
const ENDING: [&str; 6] = ["04", "05", "06", "07", "09", "0B"];

/// Parse `/proc/net/tcp` or `/proc/net/tcp6`.
pub fn parse_proc_net_tcp(table: &str) -> Vec<HeldPort> {
    table
        .lines()
        .skip(1)
        .filter_map(|line| {
            let mut columns = line.split_whitespace().skip(1);
            let (address, port) = columns.next()?.split_once(':')?;
            let state = columns.nth(1)?;
            if ENDING.contains(&state) {
                return None;
            }
            Some(HeldPort {
                address: parse_address(address)?,
                port: u16::from_str_radix(port, 16).ok()?,
            })
        })
        .collect()
}

/// An address as the kernel prints it: words of 32 bits, each in the byte order
/// of the machine.
fn parse_address(hex: &str) -> Option<IpAddr> {
    let mut bytes = Vec::with_capacity(16);
    for at in (0..hex.len()).step_by(8) {
        let word = u32::from_str_radix(hex.get(at..at + 8)?, 16).ok()?;
        bytes.extend_from_slice(&word.to_ne_bytes());
    }
    if let Ok(v4) = <[u8; 4]>::try_from(bytes.as_slice()) {
        return Some(Ipv4Addr::from(v4).into());
    }
    let v6 = Ipv6Addr::from(<[u8; 16]>::try_from(bytes.as_slice()).ok()?);
    Some(v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4))
}

/// The ports held now. Empty where the system has no such table: macOS and
/// Windows hand out ports from 49152 to outgoing connections.
pub async fn held_ports() -> Vec<HeldPort> {
    if !cfg!(target_os = "linux") {
        return Vec::new();
    }
    let mut held = Vec::new();
    for path in ["/proc/net/tcp", "/proc/net/tcp6"] {
        if let Ok(table) = tokio::fs::read_to_string(path).await {
            held.extend(parse_proc_net_tcp(&table));
        }
    }
    held
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_endian = "little")]
    #[test]
    fn a_socket_holds_its_port_until_it_is_ending() {
        let table = "\
  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid
   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000
   1: 0A0200C0:5DC0 016433C6:01BB 01 00000000:00000000 00:00000000 00000000  1000
   2: 0100007F:1F91 0100007F:9C40 06 00000000:00000000 00:00000000 00000000     0
   3: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0
";
        let held = parse_proc_net_tcp(table);
        let shown: Vec<_> = held
            .iter()
            .map(|held| (held.address.to_string(), held.port, held.blocks_loopback()))
            .collect();
        assert_eq!(
            shown,
            [
                ("127.0.0.1".to_string(), 8080, true),
                ("192.0.2.10".to_string(), 24_000, false),
                ("0.0.0.0".to_string(), 22, true),
            ]
        );
    }

    #[cfg(target_endian = "little")]
    #[test]
    fn addresses_of_version_six_are_read_too() {
        let table = "header
   0: 00000000000000000000000001000000:0050 00000000000000000000000000000000:0000 0A 0
   1: 0000000000000000FFFF00000100007F:0051 00000000000000000000000000000000:0000 0A 0
   2: B80D0120000000000000000001000000:0052 00000000000000000000000000000000:0000 01 0
broken
";
        let held = parse_proc_net_tcp(table);
        let shown: Vec<_> = held.iter().map(|held| held.address.to_string()).collect();
        assert_eq!(shown, ["::1", "127.0.0.1", "2001:db8::1"]);
        assert!(held[0].blocks_loopback() && held[1].blocks_loopback());
        assert!(!held[2].blocks_loopback());
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn an_outgoing_connection_holds_its_port() {
        let server = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let client = std::net::TcpStream::connect(server.local_addr().unwrap()).unwrap();
        let port = client.local_addr().unwrap().port();
        assert!(held_ports()
            .await
            .iter()
            .any(|held| held.port == port && held.blocks_loopback()));
    }
}
