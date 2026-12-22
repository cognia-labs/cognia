//! `cognia-server`'s side: a Unix socket with one JSON line in and one out.
//! After an accepted `view`, the connection carries the desktop's bytes.

use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use cognia_host_service::line_message::{read_line, write_line};
use cognia_host_service::local_socket;
use cognia_net::egress::IpCidr;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::BufReader;
use tokio::net::{TcpStream, UnixListener, UnixStream};
use tokio::sync::{Mutex, Semaphore};

use crate::domains::{AllowedDomains, DomainStore};
use crate::ledger::Ledger;
use crate::outbound::Allowance;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const DIAL_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_CONNECTIONS: usize = 256;

/// What the desktop image serves: its computer server and the Selkies stream.
pub const VIEW_PORTS: [u16; 2] = [8000, 8080];

#[derive(Debug, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    /// The allowed domains now.
    Domains {},
    /// Replace the allowed domains. `revision` must be newer than the current.
    SetDomains { revision: u64, domains: Vec<String> },
    /// Recorded decisions after `after`, oldest first.
    Decisions { after: u64, limit: usize },
    /// Connect to a desktop.
    View { address: IpAddr, port: u16 },
}

pub struct Control {
    pub desktops: IpCidr,
    pub allowance: Arc<Allowance>,
    pub ledger: Arc<Ledger>,
    pub store: DomainStore,
    /// One change at a time, so what is stored is what is applied.
    pub changing: Mutex<()>,
}

fn refused(code: &str) -> Value {
    json!({ "ok": false, "error": code })
}

fn described(domains: &AllowedDomains) -> Value {
    json!({ "ok": true, "revision": domains.revision, "domains": domains.domains })
}

impl Control {
    async fn set_domains(&self, revision: u64, domains: &[String]) -> Value {
        let next = match AllowedDomains::checked(revision, domains) {
            Ok(next) => next,
            Err(error) => {
                tracing::warn!(%error, "refused a list of domains");
                return refused("domains_invalid");
            }
        };
        let _turn = self.changing.lock().await;
        let current = self.allowance.current();
        if *current == next {
            return described(&current);
        }
        if revision <= current.revision {
            return refused("domains_revision_stale");
        }
        // Stored first: after a restart the gateway must not allow a domain
        // the organization has already withdrawn.
        if let Err(error) = self.store.save(&next) {
            tracing::error!(%error, "the allowed domains were not saved");
            return refused("domains_not_saved");
        }
        tracing::info!(
            revision,
            count = next.domains.len(),
            "allowed domains changed"
        );
        self.allowance.replace(next.clone());
        described(&next)
    }

    async fn decisions(&self, after: u64, limit: usize) -> Value {
        let ledger = self.ledger.clone();
        match tokio::task::spawn_blocking(move || ledger.after(after, limit)).await {
            Ok(Ok(entries)) => json!({ "ok": true, "decisions": entries }),
            Ok(Err(error)) => {
                tracing::error!(%error, "the decisions cannot be read");
                refused("decisions_unavailable")
            }
            Err(_) => refused("decisions_unavailable"),
        }
    }

    async fn dial(&self, address: IpAddr, port: u16) -> Result<TcpStream, &'static str> {
        if !self.desktops.contains(&address) || !VIEW_PORTS.contains(&port) {
            return Err("desktop_address_refused");
        }
        match tokio::time::timeout(DIAL_TIMEOUT, TcpStream::connect((address, port))).await {
            Ok(Ok(stream)) => Ok(stream),
            _ => Err("desktop_unreachable"),
        }
    }

    async fn serve_one(&self, stream: UnixStream) -> Result<(), String> {
        let mut stream = BufReader::new(stream);
        let message = tokio::time::timeout(REQUEST_TIMEOUT, read_line(&mut stream))
            .await
            .map_err(|_| "no request arrived in time".to_string())??;
        let Some(message) = message else {
            return Ok(());
        };
        let reply = match serde_json::from_value::<Request>(message) {
            Ok(Request::Domains {}) => described(&self.allowance.current()),
            Ok(Request::SetDomains { revision, domains }) => {
                self.set_domains(revision, &domains).await
            }
            Ok(Request::Decisions { after, limit }) => self.decisions(after, limit).await,
            Ok(Request::View { address, port }) => match self.dial(address, port).await {
                Ok(mut desktop) => {
                    write_line(&mut stream, &json!({ "ok": true })).await?;
                    // The reader may already hold the caller's first bytes, so
                    // the copy goes through it.
                    return tokio::io::copy_bidirectional(&mut stream, &mut desktop)
                        .await
                        .map(|_| ())
                        .map_err(|e| e.to_string());
                }
                Err(code) => refused(code),
            },
            Err(error) => {
                tracing::warn!(%error, "not a request");
                refused("request_invalid")
            }
        };
        write_line(&mut stream, &reply).await
    }
}

pub async fn serve(
    listener: UnixListener,
    allowed_uids: Vec<u32>,
    control: Arc<Control>,
) -> Result<(), String> {
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        let slot = slots
            .clone()
            .acquire_owned()
            .await
            .map_err(|e| e.to_string())?;
        let (stream, _) = listener
            .accept()
            .await
            .map_err(|e| format!("accept failed: {e}"))?;
        if let Err(reason) = local_socket::check_peer(&stream, &allowed_uids) {
            tracing::warn!(%reason, "rejected a peer");
            continue;
        }
        let control = control.clone();
        tokio::spawn(async move {
            let _slot = slot;
            if let Err(error) = control.serve_one(stream).await {
                tracing::debug!(%error, "a connection ended early");
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn control(dir: &std::path::Path, desktops: &str) -> Arc<Control> {
        let store = DomainStore::new(dir);
        Arc::new(Control {
            desktops: IpCidr::parse(desktops).unwrap(),
            allowance: Arc::new(Allowance::new(store.load().unwrap())),
            ledger: Arc::new(Ledger::open(dir).unwrap()),
            store,
            changing: Mutex::new(()),
        })
    }

    async fn ask(control: &Arc<Control>, request: Value) -> Value {
        let (client, server) = UnixStream::pair().unwrap();
        let control = control.clone();
        let task = tokio::spawn(async move { control.serve_one(server).await });
        let mut client = BufReader::new(client);
        write_line(&mut client, &request).await.unwrap();
        let reply = read_line(&mut client).await.unwrap().unwrap();
        drop(client);
        let _ = task.await.unwrap();
        reply
    }

    #[tokio::test]
    async fn domains_change_only_forward_and_survive_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let gateway = control(dir.path(), "10.213.0.0/16");
        let set = |revision: u64, names: &[&str]| json!({ "op": "set_domains", "revision": revision, "domains": names });
        assert_eq!(
            ask(&gateway, json!({ "op": "domains" })).await,
            json!({ "ok": true, "revision": 0, "domains": [] })
        );
        let applied = json!({ "ok": true, "revision": 2, "domains": ["a.test", "b.test"] });
        assert_eq!(ask(&gateway, set(2, &["b.test", "a.test"])).await, applied);
        // The same message again is the same answer; an older one is not.
        assert_eq!(ask(&gateway, set(2, &["a.test", "b.test"])).await, applied);
        for stale in [set(1, &[]), set(2, &["c.test"])] {
            assert_eq!(
                ask(&gateway, stale).await,
                refused("domains_revision_stale")
            );
        }
        assert_eq!(
            ask(&gateway, set(3, &["10.0.0.1"])).await,
            refused("domains_invalid")
        );
        let restarted = control(dir.path(), "10.213.0.0/16");
        assert_eq!(ask(&restarted, json!({ "op": "domains" })).await, applied);
    }

    #[tokio::test]
    async fn a_request_with_an_unknown_field_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let gateway = control(dir.path(), "10.213.0.0/16");
        for request in [
            json!({ "op": "domains", "all": true }),
            json!({ "op": "view", "address": "10.213.0.2" }),
            json!({ "op": "view", "address": "desktop", "port": 8000 }),
            json!({ "op": "dial", "address": "10.213.0.2", "port": 8000 }),
        ] {
            assert_eq!(ask(&gateway, request).await, refused("request_invalid"));
        }
        assert_eq!(
            ask(
                &gateway,
                json!({ "op": "decisions", "after": 0, "limit": 10 })
            )
            .await,
            json!({ "ok": true, "decisions": [] })
        );
    }

    #[tokio::test]
    async fn a_view_reaches_a_desktops_screen_and_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        let gateway = control(dir.path(), "127.0.0.0/8");
        let view =
            |address: &str, port: u16| json!({ "op": "view", "address": address, "port": port });
        for (address, port) in [("10.0.0.1", 8000), ("8.8.8.8", 8080), ("127.0.0.1", 22)] {
            assert_eq!(
                ask(&gateway, view(address, port)).await,
                refused("desktop_address_refused")
            );
        }
        // A free loopback address, so a developer's own port 8080 is not in the
        // way. Linux answers on all of 127/8; elsewhere only 127.0.0.1 exists.
        let host = if cfg!(target_os = "linux") {
            "127.9.8.7"
        } else {
            "127.0.0.1"
        };
        let Ok(screen) = TcpListener::bind((host, 8080)).await else {
            eprintln!("port 8080 is taken; the byte path is not checked here");
            return;
        };
        let echo = tokio::spawn(async move {
            let (mut stream, _) = screen.accept().await.unwrap();
            let mut bytes = [0; 5];
            stream.read_exact(&mut bytes).await.unwrap();
            stream.write_all(&bytes).await.unwrap();
        });
        let (mut client, server) = UnixStream::pair().unwrap();
        let task = {
            let gateway = gateway.clone();
            tokio::spawn(async move { gateway.serve_one(server).await })
        };
        // The first bytes ride along with the request.
        let request = format!("{}\nhello", view(host, 8080));
        client.write_all(request.as_bytes()).await.unwrap();
        let mut reply = Vec::new();
        client.read_to_end(&mut reply).await.unwrap();
        assert_eq!(reply, b"{\"ok\":true}\nhello");
        drop(client);
        echo.await.unwrap();
        let _ = task.await.unwrap();
    }
}
