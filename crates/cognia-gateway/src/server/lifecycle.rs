//! What a listener owes before it may go away.
//!
//! A stop ends the listener, not the work: a stream still runs, and after it
//! the usage it reported is still on its way to the brain and to the disk.
//! Every admitted request, stream and late settlement therefore holds a
//! [`Work`], and a stop waits until the last one is gone.

use std::sync::Arc;
use std::time::Duration;

use parking_lot::RwLock;
use tokio::sync::watch;
use tokio::time::Instant;

use crate::api_keys::{self, GatewayApiKey};
use crate::route_ticket::RouteTicketRegistry;

/// How long the settlements of cut-off work may take once the drain deadline
/// has passed.
const SETTLE_GRACE: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd)]
pub(crate) enum Phase {
    Serving,
    /// New requests are refused; admitted ones may finish.
    Draining,
    /// Whatever is left is cut off and settles as it stands.
    Ended,
}

/// Held by everything a stop has to wait for.
pub(crate) type Work = watch::Receiver<()>;

#[derive(Clone)]
pub(crate) struct Lifecycle(Arc<Inner>);

struct Inner {
    phase: watch::Sender<Phase>,
    work: watch::Sender<()>,
    connections: watch::Sender<()>,
}

impl Default for Lifecycle {
    fn default() -> Self {
        Self(Arc::new(Inner {
            phase: watch::channel(Phase::Serving).0,
            work: watch::channel(()).0,
            connections: watch::channel(()).0,
        }))
    }
}

impl Lifecycle {
    /// Admit one request, or refuse it because a stop has begun. The phase is
    /// read-locked while the work is counted, so a stop never misses a request
    /// it did not refuse.
    pub(crate) fn admit(&self) -> Option<Work> {
        let phase = self.0.phase.borrow();
        (*phase == Phase::Serving).then(|| self.0.work.subscribe())
    }

    /// More work for a request that was admitted.
    pub(crate) fn hold(&self) -> Work {
        self.0.work.subscribe()
    }

    /// Held by the task that serves connections, for as long as any is open.
    pub(crate) fn connections(&self) -> Work {
        self.0.connections.subscribe()
    }

    pub(crate) async fn reached(&self, phase: Phase) {
        let _ = self.0.phase.subscribe().wait_for(|now| *now >= phase).await;
    }

    fn advance(&self, to: Phase) {
        self.0.phase.send_if_modified(|now| {
            let later = *now < to;
            if later {
                *now = to;
            }
            later
        });
    }

    /// Stop accepting connections and refuse new requests. Returns at once.
    pub(crate) fn drain(&self) {
        self.advance(Phase::Draining);
    }

    /// Resolves once every request, settlement and connection is done.
    pub(crate) async fn idle(&self) {
        self.0.work.closed().await;
        self.0.connections.closed().await;
    }

    pub(crate) fn is_idle(&self) -> bool {
        self.0.work.is_closed() && self.0.connections.is_closed()
    }

    /// Drain until `deadline`, then cut off what is left and let it settle.
    /// `false` when something had to be cut off.
    pub(crate) async fn finish(&self, deadline: Instant) -> bool {
        self.drain();
        if tokio::time::timeout_at(deadline, self.idle()).await.is_ok() {
            return true;
        }
        self.advance(Phase::Ended);
        if tokio::time::timeout(SETTLE_GRACE, self.0.work.closed()).await.is_err() {
            log::error!("gateway stop: some usage was still being settled when the stop ran out of time");
        }
        false
    }
}

/// The counters requests change in memory and that are written behind them.
#[derive(Clone)]
pub(crate) struct Books {
    pub(crate) keys: Arc<RwLock<Vec<GatewayApiKey>>>,
    pub(crate) tickets: Arc<RouteTicketRegistry>,
    pub(crate) persist_keys: bool,
}

impl Books {
    /// Write what changed on a blocking thread: the store syncs the disk, and
    /// the headless Host serves every request on one runtime thread.
    pub(crate) async fn save(&self) -> bool {
        let books = self.clone();
        tokio::task::spawn_blocking(move || books.save_now())
            .await
            .unwrap_or(false)
    }

    /// `false` when something could not be written. It stays in memory and is
    /// tried again at the next save.
    fn save_now(&self) -> bool {
        self.tickets.sweep_expired(chrono::Utc::now().timestamp_millis());
        let keys = if self.persist_keys {
            api_keys::save_current(&self.keys)
        } else {
            Ok(())
        };
        let tickets = self.tickets.flush().map_err(|error| error.to_string());
        let mut saved = true;
        for (what, result) in [("API key", keys), ("ticket", tickets)] {
            if let Err(error) = result {
                log::error!("gateway {what} usage was not saved and is kept in memory: {error}");
                saved = false;
            }
        }
        crate::metrics::record_usage_save(saved);
        saved
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::route_ticket::{InMemoryTicketMetaStore, RouteTicket, TicketMetaStore};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    #[derive(Default)]
    struct Disk {
        full: AtomicBool,
        writes: AtomicUsize,
    }

    impl TicketMetaStore for Disk {
        fn load(&self) -> Result<Vec<RouteTicket>, String> {
            Ok(Vec::new())
        }

        fn save(&self, _: &[RouteTicket]) -> Result<(), String> {
            if self.full.load(Ordering::SeqCst) {
                return Err("disk full".into());
            }
            self.writes.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }

    fn failures_reported() -> u64 {
        let mut metrics = String::new();
        crate::metrics::render_prometheus(&mut metrics);
        metrics
            .lines()
            .find_map(|line| line.strip_prefix("cognia_gateway_usage_save_failures_total "))
            .unwrap()
            .parse()
            .unwrap()
    }

    #[tokio::test]
    async fn usage_that_cannot_be_written_is_reported_and_written_later() {
        let disk = Arc::new(Disk::default());
        disk.full.store(true, Ordering::SeqCst);
        let tickets = Arc::new(RouteTicketRegistry::new(Arc::new(InMemoryTicketMetaStore::default())));
        tickets.attach_store(disk.clone());
        let books = Books { keys: Default::default(), tickets, persist_keys: false };

        let before = failures_reported();
        assert!(!books.save().await);
        assert!(failures_reported() > before);

        disk.full.store(false, Ordering::SeqCst);
        assert!(books.save().await);
        assert_eq!(disk.writes.load(Ordering::SeqCst), 1);
        // Nothing changed since, so nothing is written.
        assert!(books.save().await);
        assert_eq!(disk.writes.load(Ordering::SeqCst), 1);
    }
}
