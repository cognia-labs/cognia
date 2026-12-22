//! The desktops' way out: `CONNECT` to port 443 of an allowed domain.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use cognia_exec_sandbox::net_proxy::{serve_stream, EgressObserver, ProxyPolicy};
use cognia_net::egress::IpCidr;
use parking_lot::Mutex;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

use crate::domains::AllowedDomains;
use crate::ledger::Ledger;

/// One desktop's share, so a busy or hostile one cannot take every connection.
const MAX_PER_DESKTOP: usize = 128;
const MAX_CONNECTIONS: usize = 1024;

/// The allowed domains as the running proxy sees them.
pub struct Allowance {
    current: watch::Sender<Arc<AllowedDomains>>,
    /// Counts withdrawals. A tunnel that began before one is cut: it may lead
    /// to a domain that is no longer allowed.
    withdrawals: watch::Sender<u64>,
}

impl Allowance {
    pub fn new(domains: AllowedDomains) -> Self {
        Self {
            current: watch::Sender::new(Arc::new(domains)),
            withdrawals: watch::Sender::new(0),
        }
    }

    pub fn current(&self) -> Arc<AllowedDomains> {
        self.current.borrow().clone()
    }

    pub fn replace(&self, next: AllowedDomains) {
        let withdraws = self.current().withdraws(&next);
        self.current.send_replace(Arc::new(next));
        if withdraws {
            self.withdrawals.send_modify(|count| *count += 1);
        }
    }
}

/// A desktop's open connections, released with the connection.
struct Slot {
    counts: Arc<Mutex<HashMap<IpAddr, usize>>>,
    desktop: IpAddr,
}

impl Slot {
    fn take(counts: &Arc<Mutex<HashMap<IpAddr, usize>>>, desktop: IpAddr) -> Option<Self> {
        let mut held = counts.lock();
        if held.values().sum::<usize>() >= MAX_CONNECTIONS {
            return None;
        }
        let count = held.entry(desktop).or_default();
        if *count >= MAX_PER_DESKTOP {
            return None;
        }
        *count += 1;
        Some(Self {
            counts: counts.clone(),
            desktop,
        })
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut held = self.counts.lock();
        if let Some(count) = held.get_mut(&self.desktop) {
            *count -= 1;
            if *count == 0 {
                held.remove(&self.desktop);
            }
        }
    }
}

async fn serve_one(stream: TcpStream, desktop: IpAddr, allowance: &Allowance, ledger: Arc<Ledger>) {
    // Subscribe before reading the list: a withdrawal between the two is then
    // seen here instead of missed.
    let mut withdrawals = allowance.withdrawals.subscribe();
    let policy = ProxyPolicy {
        allowlist: allowance.current().domains.clone(),
        connect_ports: Some(vec![443]),
        observer: Some(EgressObserver::new(move |decision| {
            ledger.record(desktop, &decision)
        })),
        // Pages keep idle WebSockets open longer than a command's download.
        idle_timeout: Duration::from_secs(600),
        ..ProxyPolicy::default()
    };
    tokio::select! {
        result = serve_stream(stream, policy) => {
            if let Err(error) = result {
                tracing::debug!(%desktop, %error, "a connection ended");
            }
        }
        _ = withdrawals.changed() => tracing::debug!(%desktop, "a connection was cut by a policy change"),
    }
}

pub async fn serve(
    listener: TcpListener,
    desktops: IpCidr,
    allowance: Arc<Allowance>,
    ledger: Arc<Ledger>,
) -> Result<(), String> {
    let counts = Arc::new(Mutex::new(HashMap::new()));
    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(accepted) => accepted,
            // One failed connection, or no file descriptor to spare for now.
            Err(error) => {
                tracing::warn!(%error, "accept failed");
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
        };
        let desktop = peer.ip();
        // The gateway's own way out is a network too, and its other members
        // are not desktops.
        if !desktops.contains(&desktop) {
            tracing::warn!(peer = %desktop, "refused a client that is not a desktop");
            continue;
        }
        let Some(slot) = Slot::take(&counts, desktop) else {
            tracing::warn!(%desktop, "too many connections");
            continue;
        };
        let (allowance, ledger) = (allowance.clone(), ledger.clone());
        tokio::spawn(async move {
            let _slot = slot;
            serve_one(stream, desktop, &allowance, ledger).await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ledger::Outcome;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn list(names: &[&str]) -> AllowedDomains {
        let names: Vec<_> = names.iter().map(|name| name.to_string()).collect();
        AllowedDomains::checked(1, &names).unwrap()
    }

    /// `serve` with loopback standing in for the desktop networks.
    async fn gateway(
        desktops: &str,
        allowed: &[&str],
    ) -> (
        tempfile::TempDir,
        Arc<Allowance>,
        Arc<Ledger>,
        std::net::SocketAddr,
    ) {
        let dir = tempfile::tempdir().unwrap();
        let ledger = Arc::new(Ledger::open(dir.path()).unwrap());
        let allowance = Arc::new(Allowance::new(list(allowed)));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(serve(
            listener,
            IpCidr::parse(desktops).unwrap(),
            allowance.clone(),
            ledger.clone(),
        ));
        (dir, allowance, ledger, address)
    }

    async fn ask(address: std::net::SocketAddr, request: &str) -> String {
        let mut stream = TcpStream::connect(address).await.unwrap();
        // A refused client may be gone before it writes.
        let _ = stream.write_all(request.as_bytes()).await;
        let mut reply = Vec::new();
        let _ = stream.read_to_end(&mut reply).await;
        String::from_utf8(reply).unwrap()
    }

    #[tokio::test]
    async fn only_https_to_an_allowed_domain_leaves_and_the_rest_is_recorded() {
        let (_dir, _, ledger, address) = gateway("127.0.0.0/8", &["allowed.test"]).await;
        for request in [
            "CONNECT other.test:443 HTTP/1.1\r\n\r\n",
            "CONNECT allowed.test:22 HTTP/1.1\r\n\r\n",
            "CONNECT 169.254.169.254:443 HTTP/1.1\r\n\r\n",
            "GET http://allowed.test/ HTTP/1.1\r\nHost: allowed.test\r\n\r\n",
        ] {
            assert!(
                ask(address, request).await.starts_with("HTTP/1.1 403"),
                "{request}"
            );
        }
        let entries = ledger.after(0, 10).unwrap();
        let seen: Vec<_> = entries.iter().map(|e| (e.host.as_str(), e.port)).collect();
        assert_eq!(
            seen,
            [
                ("other.test", 443),
                ("allowed.test", 22),
                ("169.254.169.254", 443),
                ("allowed.test", 80)
            ]
        );
        assert!(entries.iter().all(|e| e.outcome == Outcome::NotAllowed));
    }

    #[tokio::test]
    async fn an_allowed_name_with_a_private_address_is_refused() {
        // `localhost` can never be configured; it is the one name every machine
        // resolves to a private address without a network.
        let (_dir, allowance, ledger, address) = gateway("127.0.0.0/8", &[]).await;
        allowance.replace(AllowedDomains {
            revision: 2,
            domains: vec!["localhost".into()],
        });
        let reply = ask(address, "CONNECT localhost:443 HTTP/1.1\r\n\r\n").await;
        assert!(reply.starts_with("HTTP/1.1 403"), "{reply}");
        assert_eq!(
            ledger.after(0, 10).unwrap()[0].outcome,
            Outcome::PrivateAddress
        );
    }

    #[tokio::test]
    async fn a_client_outside_the_desktop_range_gets_nothing() {
        let (_dir, _, ledger, address) = gateway("10.213.0.0/16", &["allowed.test"]).await;
        let reply = ask(address, "CONNECT other.test:443 HTTP/1.1\r\n\r\n").await;
        assert_eq!(reply, "");
        assert!(ledger.after(0, 10).unwrap().is_empty());
    }

    #[tokio::test]
    async fn withdrawing_a_domain_cuts_open_connections_and_adding_one_does_not() {
        let (_dir, allowance, _, address) = gateway("127.0.0.0/8", &["a.test", "b.test"]).await;
        let mut stream = TcpStream::connect(address).await.unwrap();
        stream.write_all(b"CONNECT ").await.unwrap();
        // The connection is being served once its slot shows up as progress.
        while allowance.withdrawals.receiver_count() == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        allowance.replace(list(&["a.test", "b.test", "c.test"]));
        let mut byte = [0; 1];
        let waited = tokio::time::timeout(Duration::from_millis(100), stream.read(&mut byte)).await;
        assert!(waited.is_err(), "an added domain leaves connections alone");
        allowance.replace(list(&["a.test"]));
        let closed = tokio::time::timeout(Duration::from_secs(2), stream.read(&mut byte)).await;
        assert!(matches!(closed, Ok(Ok(0) | Err(_))));
    }

    #[test]
    fn one_desktop_cannot_take_every_connection() {
        let counts = Arc::new(Mutex::new(HashMap::new()));
        let (a, b) = (IpAddr::from([10, 0, 0, 1]), IpAddr::from([10, 0, 0, 2]));
        let mut held: Vec<_> = (0..MAX_PER_DESKTOP)
            .map(|_| Slot::take(&counts, a).unwrap())
            .collect();
        assert!(Slot::take(&counts, a).is_none());
        assert!(Slot::take(&counts, b).is_some());
        held.pop();
        assert!(Slot::take(&counts, a).is_some());
        held.clear();
        assert!(counts.lock().is_empty());
    }
}
