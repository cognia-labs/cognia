//! Which ports an instance gets.

use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;
use std::time::Duration;

use cognia_net::held_ports::{held_ports, HeldPort};

use super::types::{Exposure, PortBlock, PortRequest, ProcessReason, ProcessRefusal};

const PROBE: Duration = Duration::from_millis(300);

/// For a directory without a lease. Below the leases (from 41000), and below
/// the ports that systems give to outgoing connections (Linux from 32768,
/// macOS from 49152), which could take one before the process listens on it.
/// A Linux machine can be set to begin lower, which [`Holders`] accounts for.
const WITHOUT_LEASE: Range<u16> = 20_000..32_000;
const TRIES_WITHOUT_LEASE: usize = 64;

/// Ports that other instances have.
#[derive(Debug, Default, Clone)]
pub(super) struct Taken {
    /// Of instances that run.
    pub(super) live: BTreeSet<u16>,
    /// Of ended instances in the same scope. They get their port back, so
    /// theirs are used only when nothing else is left.
    pub(super) reserved: BTreeSet<u16>,
}

/// Assign one port per request: the port of an earlier start, then the
/// preferred one, then the lease from its last port downward. The first leased
/// port stays free for the project's own server, which reads it from `PORT`.
///
/// `lost` holds ports that another program took during this start.
pub(super) async fn assign(
    requests: &[PortRequest],
    exposure: Exposure,
    earlier: &BTreeMap<String, u16>,
    block: Option<PortBlock>,
    taken: &Taken,
    lost: &BTreeSet<u16>,
) -> Result<BTreeMap<String, u16>, ProcessRefusal> {
    let holders = Holders::now(exposure).await;
    let mut assigned = BTreeMap::new();
    let mut used: BTreeSet<u16> = taken.live.union(lost).copied().collect();
    // Fixed ports first: no other request may take one of them.
    for request in requests {
        let Some(port) = request.fixed else { continue };
        if used.contains(&port) || !holders.is_free(port).await {
            return Err(ProcessRefusal::new(
                ProcessReason::PortInUse,
                format!("port {port} ({}) is in use", request.name),
            ));
        }
        used.insert(port);
        assigned.insert(request.name.clone(), port);
    }
    for request in requests.iter().filter(|request| request.fixed.is_none()) {
        let leased: Vec<u16> = block
            .map(|block| {
                (1..block.count)
                    .rev()
                    .filter_map(|index| block.first.checked_add(index))
                    .collect()
            })
            .unwrap_or_default();
        let candidates: Vec<u16> = earlier
            .get(&request.name)
            .copied()
            .into_iter()
            .chain(request.preferred)
            .chain(leased)
            .collect();
        let mut found = None;
        'passes: for allow_reserved in [false, true] {
            for port in &candidates {
                if used.contains(port)
                    || (!allow_reserved && taken.reserved.contains(port))
                    || !holders.is_free(*port).await
                {
                    continue;
                }
                found = Some(*port);
                break 'passes;
            }
        }
        // A directory without a lease (ADR-0229) still gets a port.
        if found.is_none() && block.is_none() {
            found = any_free_port(&used, &holders).await;
        }
        let Some(port) = found else {
            return Err(ProcessRefusal::new(
                ProcessReason::PortsExhausted,
                format!("no free port is left for {}", request.name),
            ));
        };
        used.insert(port);
        assigned.insert(request.name.clone(), port);
    }
    Ok(assigned)
}

/// The sockets that stand in the way of a new process.
struct Holders(BTreeSet<u16>);

impl Holders {
    async fn now(exposure: Exposure) -> Self {
        Self(
            held_ports()
                .await
                .iter()
                .filter(|held| stands_in_the_way(held, exposure))
                .map(|held| held.port)
                .collect(),
        )
    }

    async fn is_free(&self, port: u16) -> bool {
        !self.0.contains(&port) && nobody_answers(port).await
    }
}

/// A process that listens on every address collides with every socket.
fn stands_in_the_way(held: &HeldPort, exposure: Exposure) -> bool {
    exposure == Exposure::Network || held.blocks_loopback()
}

/// The first of `ports` that a socket still holds after the process that was to
/// listen on it has gone.
pub(super) async fn held_by_another(
    ports: impl IntoIterator<Item = u16>,
    exposure: Exposure,
) -> Option<u16> {
    let holders = Holders::now(exposure).await;
    ports.into_iter().find(|port| holders.0.contains(port))
}

/// Asks by connecting, never by binding. A child that another thread forks at
/// that moment keeps a copy of the bound socket until it has become its own
/// program, so the port would look taken, or be taken for the new process.
/// Binding would not see every listener either: with `SO_REUSEADDR`, macOS lets
/// one socket take `127.0.0.1` while another holds every address.
async fn nobody_answers(port: u16) -> bool {
    cognia_net::loopback_http::refuses(port, PROBE).await
}

async fn any_free_port(used: &BTreeSet<u16>, holders: &Holders) -> Option<u16> {
    for _ in 0..TRIES_WITHOUT_LEASE {
        let random = uuid::Uuid::new_v4().as_u128() % WITHOUT_LEASE.len() as u128;
        let port = WITHOUT_LEASE.start + random as u16;
        if !used.contains(&port) && holders.is_free(port).await {
            return Some(port);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use std::net::{Ipv4Addr, TcpListener};

    use super::*;

    fn request(name: &str) -> PortRequest {
        PortRequest {
            name: name.into(),
            preferred: None,
            fixed: None,
        }
    }

    /// Consecutive ports that are free now, apart from those that other tests
    /// get without a lease, and different for every test.
    async fn free_block(count: u16) -> PortBlock {
        static NEXT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);
        let holders = Holders::now(Exposure::Network).await;
        'blocks: for _ in 0..200 {
            let step = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let start = (std::process::id() % 1000) as u16;
            let first = 10_000 + ((start + step) % 1000) * 10;
            for port in first..first + count {
                if !holders.is_free(port).await {
                    continue 'blocks;
                }
            }
            return PortBlock { first, count };
        }
        panic!("no block of free ports");
    }

    #[tokio::test]
    async fn the_lease_is_used_from_its_end_and_keeps_its_first_port() {
        let block = free_block(3).await;
        let requests = [request("a"), request("b"), request("c")];
        let none = (Taken::default(), BTreeSet::new());
        let ports = assign(
            &requests[..2],
            Exposure::Loopback,
            &BTreeMap::new(),
            Some(block),
            &none.0,
            &none.1,
        )
        .await
        .unwrap();
        assert_eq!(ports["a"], block.first + 2);
        assert_eq!(ports["b"], block.first + 1);
        let error = assign(
            &requests,
            Exposure::Loopback,
            &BTreeMap::new(),
            Some(block),
            &none.0,
            &none.1,
        )
        .await
        .unwrap_err();
        assert_eq!(error.reason, ProcessReason::PortsExhausted);
    }

    #[tokio::test]
    async fn an_earlier_port_wins_then_the_preferred_one() {
        let block = free_block(4).await;
        let mut wanted = request("a");
        wanted.preferred = Some(block.first + 1);
        let taken = Taken::default();
        let earlier = BTreeMap::from([("a".to_string(), block.first + 2)]);
        let wanted = [wanted];
        let ports = assign(
            &wanted,
            Exposure::Loopback,
            &earlier,
            Some(block),
            &taken,
            &BTreeSet::new(),
        )
        .await
        .unwrap();
        assert_eq!(ports["a"], block.first + 2);
        // Lost during this start: the next candidate.
        let lost = BTreeSet::from([block.first + 2]);
        let ports = assign(
            &wanted,
            Exposure::Loopback,
            &earlier,
            Some(block),
            &taken,
            &lost,
        )
        .await
        .unwrap();
        assert_eq!(ports["a"], block.first + 1);
    }

    #[tokio::test]
    async fn a_port_kept_for_an_ended_instance_is_the_last_resort() {
        let block = free_block(3).await;
        let taken = Taken {
            live: BTreeSet::new(),
            reserved: BTreeSet::from([block.first + 2]),
        };
        let first = [request("a")];
        let none = BTreeSet::new();
        let ports = assign(
            &first,
            Exposure::Loopback,
            &BTreeMap::new(),
            Some(block),
            &taken,
            &none,
        )
        .await
        .unwrap();
        assert_eq!(ports["a"], block.first + 1);
        let taken = Taken {
            live: BTreeSet::from([block.first + 1]),
            ..taken
        };
        let ports = assign(
            &first,
            Exposure::Loopback,
            &BTreeMap::new(),
            Some(block),
            &taken,
            &none,
        )
        .await
        .unwrap();
        assert_eq!(ports["a"], block.first + 2);
    }

    #[tokio::test]
    async fn a_busy_fixed_port_is_never_replaced() {
        // Held on every address, which a bind to loopback alone does not show.
        let holder = TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0)).unwrap();
        let port = holder.local_addr().unwrap().port();
        let mut wanted = request("a");
        wanted.fixed = Some(port);
        let error = assign(
            &[wanted],
            Exposure::Loopback,
            &BTreeMap::new(),
            Some(free_block(3).await),
            &Taken::default(),
            &BTreeSet::new(),
        )
        .await
        .unwrap_err();
        assert_eq!(error.reason, ProcessReason::PortInUse);
    }

    #[tokio::test]
    async fn a_directory_without_a_lease_still_gets_a_port() {
        let ports = assign(
            &[request("a"), request("b")],
            Exposure::Loopback,
            &BTreeMap::new(),
            None,
            &Taken::default(),
            &BTreeSet::new(),
        )
        .await
        .unwrap();
        assert_ne!(ports["a"], ports["b"]);
        assert!(ports.values().all(|port| WITHOUT_LEASE.contains(port)));
    }

    /// Linux only: elsewhere no table tells of connections.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn an_outgoing_connection_takes_its_port_as_well() {
        let server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let client = std::net::TcpStream::connect(server.local_addr().unwrap()).unwrap();
        let port = client.local_addr().unwrap().port();
        assert!(nobody_answers(port).await);
        assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_err());
        let mut wanted = request("a");
        wanted.fixed = Some(port);
        let error = assign(
            &[wanted],
            Exposure::Loopback,
            &BTreeMap::new(),
            None,
            &Taken::default(),
            &BTreeSet::new(),
        )
        .await
        .unwrap_err();
        assert_eq!(error.reason, ProcessReason::PortInUse);
        assert_eq!(
            held_by_another([port], Exposure::Loopback).await,
            Some(port)
        );
    }

    #[test]
    fn only_a_process_for_the_network_minds_sockets_of_other_addresses() {
        let held = HeldPort {
            address: Ipv4Addr::new(192, 0, 2, 10).into(),
            port: 24_000,
        };
        assert!(stands_in_the_way(&held, Exposure::Network));
        assert!(!stands_in_the_way(&held, Exposure::Loopback));
    }
}
