//! A wait owns one bounded registration. Sleeping and waking happen outside
//! the native worker. Dropping the caller also invalidates its queued probe.
use super::{
    background::{denied, WindowScope},
    types::Result,
};
use parking_lot::Mutex;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU8, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tokio::sync::Notify;

#[derive(PartialEq, Eq, Hash, Clone)]
struct Key(WindowScope, String, String);

#[derive(Default)]
struct State {
    active: HashMap<Key, Arc<Probe>>,
    early: HashMap<Key, Instant>,
}

#[derive(Clone, Default)]
pub(crate) struct Registry(Arc<Mutex<State>>);

const ACTIVE: u8 = 0;
const CANCELLED: u8 = 1;
const COMMITTED: u8 = 2;

pub(crate) struct Probe {
    state: AtomicU8,
    wake: Notify,
    deadline: Instant,
}

impl Probe {
    fn cancel(&self) {
        if self
            .state
            .compare_exchange(ACTIVE, CANCELLED, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            self.wake.notify_one();
        }
    }
    pub fn cancelled(&self) -> bool {
        self.state.load(Ordering::Acquire) == CANCELLED
    }
    pub fn expired(&self) -> bool {
        Instant::now() >= self.deadline
    }
    pub fn check(&self) -> Result<()> {
        if self.expired() || self.state.load(Ordering::Acquire) != ACTIVE {
            return Err(denied());
        }
        Ok(())
    }
    pub fn commit(&self) -> Result<()> {
        self.check()?;
        self.state
            .compare_exchange(ACTIVE, COMMITTED, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| denied())?;
        Ok(())
    }
    pub async fn pause(&self) {
        let delay = self
            .deadline
            .saturating_duration_since(Instant::now())
            .min(Duration::from_millis(150));
        let _ = tokio::time::timeout(delay, self.wake.notified()).await;
    }
}

pub(crate) struct Ticket {
    registry: Registry,
    key: Key,
    pub probe: Arc<Probe>,
}
impl Drop for Ticket {
    fn drop(&mut self) {
        self.probe.cancel();
        self.registry.0.lock().active.remove(&self.key);
    }
}

impl Registry {
    pub fn start(&self, scope: &WindowScope, reference: &str, id: &str, ms: u64) -> Result<Ticket> {
        let mut state = self.0.lock();
        let key = Key(scope.clone(), reference.into(), id.into());
        if !(1..=30000).contains(&ms)
            || state.active.len() >= 64
            || state.active.keys().any(|k| k.1 == reference)
        {
            return Err(denied());
        }
        let now = Instant::now();
        state.early.retain(|_, end| *end > now);
        let probe = Arc::new(Probe {
            state: AtomicU8::new(ACTIVE),
            wake: Notify::new(),
            deadline: now + Duration::from_millis(ms),
        });
        if state.early.remove(&key).is_some() {
            probe.cancel()
        }
        state.active.insert(key.clone(), probe.clone());
        Ok(Ticket {
            registry: self.clone(),
            key,
            probe,
        })
    }

    pub fn cancel(&self, scope: &WindowScope, reference: &str, id: &str) {
        let mut state = self.0.lock();
        let key = Key(scope.clone(), reference.into(), id.into());
        if let Some(probe) = state.active.get(&key) {
            probe.cancel();
            return;
        }
        let now = Instant::now();
        state.early.retain(|_, end| *end > now);
        if state.early.len() < 256 {
            state.early.insert(key, now + Duration::from_secs(60));
        }
    }
    pub fn release(&self, scope: &WindowScope, reference: Option<&str>) {
        for (key, probe) in &self.0.lock().active {
            if key.0.selection() == scope.selection() && reference.is_none_or(|r| r == key.1) {
                probe.cancel()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_window_wait_cancel_has_one_winner_and_one_owner() {
        let r = Registry::default();
        let scope = WindowScope {
            source: "chat".into(),
            session_id: "s".into(),
            turn_id: Some("t".into()),
            slot: 1,
            owner: "owner".into(),
        };
        r.cancel(&scope, "w", "early");
        let early = r.start(&scope, "w", "early", 1000).unwrap();
        assert!(early.probe.cancelled());
        assert!(early.probe.commit().is_err());
        drop(early);
        let live = r.start(&scope, "w", "live", 1000).unwrap();
        assert!(r.start(&scope, "w", "second", 1000).is_err());
        r.cancel(&scope.selection(), "w", "live");
        let sibling = WindowScope {
            slot: 2,
            ..scope.clone()
        };
        let other = r.start(&sibling, "w2", "live", 1000).unwrap();
        r.cancel(&sibling, "w", "live");
        r.release(&sibling, None);
        assert!(other.probe.cancelled());
        assert!(!live.probe.cancelled());
        live.probe.commit().unwrap();
        r.cancel(&scope, "w", "live");
        assert!(!live.probe.cancelled());
        assert!(live.probe.commit().is_err());
        drop(live);
        let late = r.start(&scope, "w", "third", 1000).unwrap().probe.clone();
        assert!(late.cancelled());
    }
}
