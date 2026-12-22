//! Cancellation of one in-flight plugin call, named by its caller.
//!
//! A cancellable command takes an [`Execution`]: the call carries a fresh id,
//! and a second invocation of the same command with that id and
//! `cancel: true` ends it. The key also binds the plugin and its generation,
//! so a cancel never reaches another call or a replacement runtime.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::time::Duration;

use tokio::time::Instant;

use crate::wasm::capabilities::process::ProcessCancellation;

#[derive(Debug, Clone, serde::Deserialize)]
pub struct Execution {
    pub id: String,
    #[serde(default)]
    pub cancel: bool,
}

type ExecutionKey = (String, String, String);

/// How long a cancel waits for a call that has not registered yet. The two
/// are separate invocations, so nothing orders their arrival.
const EARLY_CANCEL_TTL: Duration = Duration::from_secs(30);
/// Most cancels remembered at once; the oldest goes first.
const MAX_EARLY_CANCELS: usize = 256;

#[derive(Default)]
struct Calls {
    running: HashMap<ExecutionKey, ProcessCancellation>,
    /// Cancels that found no running call, oldest first. One that came after
    /// its call finished matches nothing and expires here.
    early_cancels: VecDeque<(ExecutionKey, Instant)>,
}

impl Calls {
    fn remember_cancel(&mut self, key: ExecutionKey) {
        self.forget_expired_cancels();
        if self.early_cancels.len() >= MAX_EARLY_CANCELS {
            self.early_cancels.pop_front();
        }
        self.early_cancels.push_back((key, Instant::now()));
    }

    fn take_cancel(&mut self, key: &ExecutionKey) -> bool {
        self.forget_expired_cancels();
        let found = self
            .early_cancels
            .iter()
            .position(|(early, _)| early == key);
        found.is_some_and(|index| self.early_cancels.remove(index).is_some())
    }

    fn forget_expired_cancels(&mut self) {
        while let Some((_, at)) = self.early_cancels.front() {
            if at.elapsed() < EARLY_CANCEL_TTL {
                break;
            }
            self.early_cancels.pop_front();
        }
    }
}

#[derive(Default)]
pub struct Executions(parking_lot::Mutex<Calls>);

/// How an [`Executions::run`] invocation ended.
#[derive(Debug, PartialEq, Eq)]
pub enum ExecutionOutcome<T> {
    Finished(T),
    /// Another invocation cancelled this call.
    Cancelled,
    /// This invocation was the cancel. Reported whether or not the call was
    /// running: a cancel that arrives late is not an error, and one that
    /// arrives early ends the call when it registers.
    CancelDelivered,
    /// The id already names a running call.
    Duplicate,
}

struct Registration<'a> {
    calls: &'a Executions,
    key: ExecutionKey,
}

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        self.calls.0.lock().running.remove(&self.key);
    }
}

impl Executions {
    /// Run `call`, or deliver a cancel to the running call `execution` names.
    /// Cancelling drops `call`; what that stops is up to the call.
    pub async fn run<T>(
        &self,
        plugin_id: &str,
        generation: &str,
        execution: Option<Execution>,
        call: impl Future<Output = T>,
    ) -> ExecutionOutcome<T> {
        let Some(Execution { id, cancel }) = execution else {
            return ExecutionOutcome::Finished(call.await);
        };
        let key = (plugin_id.to_owned(), generation.to_owned(), id);
        let token = {
            let mut calls = self.0.lock();
            if cancel {
                match calls.running.get(&key) {
                    Some(token) => token.cancel(),
                    None => calls.remember_cancel(key),
                }
                return ExecutionOutcome::CancelDelivered;
            }
            if calls.running.contains_key(&key) {
                return ExecutionOutcome::Duplicate;
            }
            if calls.take_cancel(&key) {
                return ExecutionOutcome::Cancelled;
            }
            let token = ProcessCancellation::default();
            calls.running.insert(key.clone(), token.clone());
            token
        };
        let _registration = Registration { calls: self, key };
        tokio::select! {
            biased;
            _ = token.cancelled() => ExecutionOutcome::Cancelled,
            result = call => ExecutionOutcome::Finished(result),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn execution(id: &str, cancel: bool) -> Option<Execution> {
        Some(Execution {
            id: id.into(),
            cancel,
        })
    }

    #[tokio::test]
    async fn a_cancel_is_scoped_to_the_execution_and_generation() {
        let calls = Executions::default();
        let never = std::future::pending::<()>;
        let mut running = std::pin::pin!(calls.run("demo", "a", execution("1", false), never()));
        assert!(futures_util::poll!(running.as_mut()).is_pending());

        for (plugin, generation, id) in [("demo", "b", "1"), ("demo", "a", "2"), ("x", "a", "1")] {
            assert_eq!(
                calls
                    .run(plugin, generation, execution(id, true), never())
                    .await,
                ExecutionOutcome::CancelDelivered
            );
        }
        assert!(futures_util::poll!(running.as_mut()).is_pending());
        assert_eq!(
            calls.run("demo", "a", execution("1", false), never()).await,
            ExecutionOutcome::Duplicate
        );

        calls.run("demo", "a", execution("1", true), never()).await;
        assert_eq!(running.await, ExecutionOutcome::Cancelled);
        assert!(calls.0.lock().running.is_empty());
    }

    /// The cancel is its own invocation and can overtake the call it names.
    #[tokio::test]
    async fn a_cancel_before_its_call_registers_still_ends_it() {
        let calls = Executions::default();
        let never = std::future::pending::<()>;
        assert_eq!(
            calls.run("demo", "a", execution("1", true), never()).await,
            ExecutionOutcome::CancelDelivered
        );
        // Bound to its key: another generation's call runs.
        assert_eq!(
            calls
                .run("demo", "b", execution("1", false), async { 7 })
                .await,
            ExecutionOutcome::Finished(7)
        );
        let started = std::cell::Cell::new(false);
        let call = async { started.set(true) };
        assert_eq!(
            calls.run("demo", "a", execution("1", false), call).await,
            ExecutionOutcome::Cancelled
        );
        assert!(!started.get(), "a cancelled call must not start");
        // Spent with the call it ended.
        assert!(calls.0.lock().early_cancels.is_empty());
    }

    #[tokio::test]
    async fn early_cancels_are_bounded_and_expire() {
        let calls = Executions::default();
        for id in 0..=MAX_EARLY_CANCELS {
            let cancel = execution(&id.to_string(), true);
            calls.run("demo", "a", cancel, async {}).await;
        }
        assert_eq!(calls.0.lock().early_cancels.len(), MAX_EARLY_CANCELS);
        assert_eq!(
            calls
                .run("demo", "a", execution("0", false), async { 7 })
                .await,
            ExecutionOutcome::Finished(7),
            "the oldest made room"
        );
        for (_, at) in calls.0.lock().early_cancels.iter_mut() {
            *at -= EARLY_CANCEL_TTL;
        }
        assert_eq!(
            calls
                .run("demo", "a", execution("1", false), async { 7 })
                .await,
            ExecutionOutcome::Finished(7)
        );
        assert!(calls.0.lock().early_cancels.is_empty());
    }

    #[tokio::test]
    async fn a_finished_call_leaves_nothing_registered() {
        let calls = Executions::default();
        assert_eq!(
            calls
                .run("demo", "a", execution("1", false), async { 7 })
                .await,
            ExecutionOutcome::Finished(7)
        );
        assert_eq!(
            calls.run("demo", "a", None, async { 8 }).await,
            ExecutionOutcome::Finished(8)
        );
        assert!(calls.0.lock().running.is_empty());
    }
}
