//! Storage bridge for one artifact-app lease, routing requests from the
//! sandboxed shell through Rust to the main window's data handler and back
//! (ADR-0261).
//!
//! - **Deadline.** A request waits at most [`BRIDGE_DEADLINE`] for the main
//!   window, then the shell is answered `timeout`. The record stays: a late
//!   answer is still stored, so a retry of the same request id (the
//!   protocol's "re-query by id") gets the real result.
//! - **In flight.** At most [`BRIDGE_MAX_IN_FLIGHT`] requests wait at once;
//!   another is answered `invalid_request`, as the TS storage host does.
//! - **De-duplication.** The last [`BRIDGE_LEDGER_SIZE`] request ids are
//!   remembered with their answer or their open request. A repeated id joins
//!   the open request or gets the stored answer; it is never forwarded twice
//!   while one is open. An id whose wait ran out with no answer is forwarded
//!   again under a new host request id; the main window's own ledger
//!   (`createAppDataBackend`) de-duplicates the write by the same id.
//! - **Revocation.** When the lease ends every waiting request is answered
//!   `scope_revoked`, and so is anything submitted afterwards.
//!
//! Nothing here spawns a task or holds a lock: the orchestrator calls these
//! methods under its own lock, and the shell's command awaits a [`Waiter`]
//! after that lock is released.

use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::oneshot;

use crate::error::ArtifactAppError;
use crate::ids::HostRequestId;
use crate::limits::{BRIDGE_DEADLINE, BRIDGE_LEDGER_SIZE, BRIDGE_MAX_IN_FLIGHT};
use crate::storage::{StorageErrorCode, StorageRequest, StorageResponse};

enum EntryState {
    InFlight {
        host_request_id: HostRequestId,
        deadline: Instant,
        waiters: Vec<oneshot::Sender<StorageResponse>>,
    },
    /// The wait ran out before an answer; a late one is still recorded.
    Expired {
        host_request_id: HostRequestId,
    },
    Done(StorageResponse),
}

struct Entry {
    request: StorageRequest,
    state: EntryState,
}

/// What to do with a submitted request.
pub enum Submit {
    /// Answer the shell now: a remembered result, or a refusal.
    Answered(StorageResponse),
    /// Forward `request` to the main window under `host_request_id`, then
    /// await `waiter`.
    Dispatch {
        host_request_id: HostRequestId,
        request: Value,
        waiter: Waiter,
    },
    /// The same request id is already on its way; await its answer.
    Wait(Waiter),
}

/// One shell request waiting for its answer.
#[must_use = "a waiter does nothing until it is awaited"]
pub struct Waiter {
    request_id: String,
    host_request_id: HostRequestId,
    deadline: Instant,
    receiver: oneshot::Receiver<StorageResponse>,
}

#[derive(Debug, PartialEq)]
pub enum WaitOutcome {
    Answered(StorageResponse),
    /// The deadline passed. The caller reports it with [`Bridge::expire`]
    /// and answers the shell `timeout`.
    TimedOut {
        request_id: String,
        host_request_id: HostRequestId,
    },
    /// The lease ended while waiting.
    Revoked {
        request_id: String,
    },
}

impl WaitOutcome {
    /// The answer the shell gets.
    pub fn response(&self) -> StorageResponse {
        match self {
            Self::Answered(response) => response.clone(),
            Self::TimedOut { request_id, .. } => {
                StorageResponse::error(request_id, StorageErrorCode::Timeout)
            }
            Self::Revoked { request_id } => {
                StorageResponse::error(request_id, StorageErrorCode::ScopeRevoked)
            }
        }
    }
}

impl Waiter {
    pub fn deadline(&self) -> Instant {
        self.deadline
    }

    pub async fn wait(self) -> WaitOutcome {
        let deadline = tokio::time::Instant::from_std(self.deadline);
        match tokio::time::timeout_at(deadline, self.receiver).await {
            Ok(Ok(response)) => WaitOutcome::Answered(response),
            Ok(Err(_)) => WaitOutcome::Revoked {
                request_id: self.request_id,
            },
            Err(_) => WaitOutcome::TimedOut {
                request_id: self.request_id,
                host_request_id: self.host_request_id,
            },
        }
    }
}

/// What [`Bridge::complete`] did with an answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Completion {
    /// Handed to the waiting shell request(s).
    Delivered,
    /// The shell's wait had already run out; stored for a retry.
    Recorded,
}

pub struct Bridge {
    order: VecDeque<String>,
    entries: HashMap<String, Entry>,
    by_host: HashMap<HostRequestId, String>,
    max_in_flight: usize,
    ledger_size: usize,
    deadline: Duration,
    revoked: bool,
}

impl Default for Bridge {
    fn default() -> Self {
        Self::new()
    }
}

impl Bridge {
    /// A bridge with decision D7's limits.
    pub fn new() -> Self {
        Self::with_limits(BRIDGE_MAX_IN_FLIGHT, BRIDGE_LEDGER_SIZE, BRIDGE_DEADLINE)
    }

    pub fn with_limits(max_in_flight: usize, ledger_size: usize, deadline: Duration) -> Self {
        Self {
            order: VecDeque::new(),
            entries: HashMap::new(),
            by_host: HashMap::new(),
            max_in_flight,
            ledger_size: ledger_size.max(max_in_flight),
            deadline,
            revoked: false,
        }
    }

    /// Requests waiting for the main window right now.
    pub fn in_flight(&self, now: Instant) -> usize {
        self.entries
            .values()
            .filter(|entry| matches!(&entry.state, EntryState::InFlight { deadline, .. } if *deadline > now))
            .count()
    }

    /// Request ids remembered.
    pub fn remembered(&self) -> usize {
        self.entries.len()
    }

    pub fn is_revoked(&self) -> bool {
        self.revoked
    }

    /// Whether `host_request_id` is one of this bridge's open requests.
    pub fn owns(&self, host_request_id: &HostRequestId) -> bool {
        self.by_host.contains_key(host_request_id)
    }

    pub fn submit(&mut self, request: StorageRequest, now: Instant) -> Submit {
        if self.revoked {
            return Submit::Answered(StorageResponse::error(
                request.request_id(),
                StorageErrorCode::ScopeRevoked,
            ));
        }
        self.sweep(now);
        let request_id = request.request_id().to_owned();
        enum Found {
            Done(StorageResponse),
            Join(HostRequestId, Instant),
            Expired(HostRequestId),
            New,
        }
        let found = match self.entries.get(&request_id).map(|entry| &entry.state) {
            Some(EntryState::Done(response)) => Found::Done(response.clone()),
            Some(EntryState::InFlight {
                host_request_id,
                deadline,
                ..
            }) => Found::Join(host_request_id.clone(), *deadline),
            Some(EntryState::Expired { host_request_id }) => {
                Found::Expired(host_request_id.clone())
            }
            None => Found::New,
        };
        match found {
            Found::Done(response) => Submit::Answered(response),
            Found::Join(host_request_id, deadline) => {
                let (sender, receiver) = oneshot::channel();
                if let Some(Entry {
                    state: EntryState::InFlight { waiters, .. },
                    ..
                }) = self.entries.get_mut(&request_id)
                {
                    waiters.push(sender);
                }
                Submit::Wait(Waiter {
                    request_id,
                    host_request_id,
                    deadline,
                    receiver,
                })
            }
            Found::Expired(old) => {
                if self.in_flight(now) >= self.max_in_flight {
                    return Submit::Answered(StorageResponse::error(
                        &request_id,
                        StorageErrorCode::InvalidRequest,
                    ));
                }
                self.by_host.remove(&old);
                self.order.retain(|id| id != &request_id);
                self.entries.remove(&request_id);
                self.dispatch(request, now)
            }
            Found::New => {
                if self.in_flight(now) >= self.max_in_flight {
                    return Submit::Answered(StorageResponse::error(
                        &request_id,
                        StorageErrorCode::InvalidRequest,
                    ));
                }
                self.dispatch(request, now)
            }
        }
    }

    fn dispatch(&mut self, request: StorageRequest, now: Instant) -> Submit {
        let request_id = request.request_id().to_owned();
        let host_request_id = HostRequestId::generate();
        let deadline = now + self.deadline;
        let (sender, receiver) = oneshot::channel();
        let forwarded = request.to_json();
        self.entries.insert(
            request_id.clone(),
            Entry {
                request,
                state: EntryState::InFlight {
                    host_request_id: host_request_id.clone(),
                    deadline,
                    waiters: vec![sender],
                },
            },
        );
        self.by_host
            .insert(host_request_id.clone(), request_id.clone());
        self.order.push_back(request_id.clone());
        self.evict();
        Submit::Dispatch {
            host_request_id: host_request_id.clone(),
            request: forwarded,
            waiter: Waiter {
                request_id,
                host_request_id,
                deadline,
                receiver,
            },
        }
    }

    /// Forget the oldest settled ids past the ledger size. Open requests are
    /// never forgotten (there are at most `max_in_flight` of them).
    fn evict(&mut self) {
        while self.entries.len() > self.ledger_size {
            let Some(position) = self.order.iter().position(|id| {
                !matches!(
                    self.entries.get(id).map(|entry| &entry.state),
                    Some(EntryState::InFlight { .. })
                )
            }) else {
                break;
            };
            if let Some(id) = self.order.remove(position) {
                if let Some(Entry {
                    state: EntryState::Expired { host_request_id },
                    ..
                }) = self.entries.remove(&id)
                {
                    self.by_host.remove(&host_request_id);
                }
            }
        }
    }

    /// Turn every open request past its deadline into `Expired`, answering
    /// any waiter that has not noticed yet with `timeout`.
    fn sweep(&mut self, now: Instant) {
        for entry in self.entries.values_mut() {
            if let EntryState::InFlight {
                host_request_id,
                deadline,
                waiters,
            } = &mut entry.state
            {
                if *deadline <= now {
                    let timeout = StorageResponse::error(
                        entry.request.request_id(),
                        StorageErrorCode::Timeout,
                    );
                    for waiter in waiters.drain(..) {
                        let _ = waiter.send(timeout.clone());
                    }
                    entry.state = EntryState::Expired {
                        host_request_id: host_request_id.clone(),
                    };
                }
            }
        }
    }

    /// A waiter's deadline passed: mark its request expired, once, and answer
    /// any other waiter of the same request `timeout` (they share the
    /// deadline). A request answered or re-sent meanwhile is left alone.
    pub fn expire(&mut self, request_id: &str, host_request_id: &HostRequestId) {
        let Some(entry) = self.entries.get_mut(request_id) else {
            return;
        };
        let EntryState::InFlight {
            host_request_id: open,
            waiters,
            ..
        } = &mut entry.state
        else {
            return;
        };
        if open != host_request_id {
            return;
        }
        let timeout = StorageResponse::error(request_id, StorageErrorCode::Timeout);
        for waiter in waiters.drain(..) {
            let _ = waiter.send(timeout.clone());
        }
        entry.state = EntryState::Expired {
            host_request_id: host_request_id.clone(),
        };
    }

    /// The main window answered `host_request_id`.
    pub fn complete(
        &mut self,
        host_request_id: &HostRequestId,
        raw: Value,
    ) -> Result<Completion, ArtifactAppError> {
        let request_id = self
            .by_host
            .get(host_request_id)
            .cloned()
            .ok_or(ArtifactAppError::UnknownHostRequest)?;
        let entry = self
            .entries
            .get_mut(&request_id)
            .ok_or(ArtifactAppError::UnknownHostRequest)?;
        let response = StorageResponse::parse_for(raw, &entry.request)?;
        let completion =
            match std::mem::replace(&mut entry.state, EntryState::Done(response.clone())) {
                EntryState::InFlight { waiters, .. } => {
                    for waiter in waiters {
                        let _ = waiter.send(response.clone());
                    }
                    Completion::Delivered
                }
                EntryState::Expired { .. } => Completion::Recorded,
                EntryState::Done(previous) => {
                    // `by_host` never points at a settled entry; keep the first answer.
                    entry.state = EntryState::Done(previous);
                    return Err(ArtifactAppError::UnknownHostRequest);
                }
            };
        self.by_host.remove(host_request_id);
        Ok(completion)
    }

    /// The lease ended: answer every waiter `scope_revoked` and refuse
    /// everything after.
    pub fn revoke(&mut self) {
        self.revoked = true;
        for entry in self.entries.values_mut() {
            if let EntryState::InFlight { waiters, .. } = &mut entry.state {
                let revoked = StorageResponse::error(
                    entry.request.request_id(),
                    StorageErrorCode::ScopeRevoked,
                );
                for waiter in waiters.drain(..) {
                    let _ = waiter.send(revoked.clone());
                }
            }
        }
        self.by_host.clear();
        self.entries.clear();
        self.order.clear();
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::storage::parse_request;

    fn set(id: &str) -> StorageRequest {
        parse_request(&json!({ "requestId": id, "method": "storage.set", "params": { "key": "k", "value": 1 } }))
            .unwrap()
    }

    fn written(id: &str) -> Value {
        json!({ "requestId": id, "ok": true, "result": null })
    }

    fn dispatched(submit: Submit) -> (HostRequestId, Value, Waiter) {
        match submit {
            Submit::Dispatch {
                host_request_id,
                request,
                waiter,
            } => (host_request_id, request, waiter),
            Submit::Answered(response) => panic!("answered {response:?}"),
            Submit::Wait(_) => panic!("joined"),
        }
    }

    fn answered(submit: Submit) -> StorageResponse {
        match submit {
            Submit::Answered(response) => response,
            _ => panic!("expected an immediate answer"),
        }
    }

    #[tokio::test]
    async fn relays_a_request_and_its_answer() {
        let now = Instant::now();
        let mut bridge = Bridge::new();
        let (host, forwarded, waiter) = dispatched(bridge.submit(set("a"), now));
        assert_eq!(forwarded["requestId"], "a");
        assert_eq!(waiter.deadline(), now + Duration::from_secs(5));
        assert!(bridge.owns(&host));
        assert_eq!(bridge.in_flight(now), 1);
        assert_eq!(
            bridge.complete(&host, written("a")).unwrap(),
            Completion::Delivered
        );
        assert_eq!(waiter.wait().await.response().as_json(), &written("a"));
        assert!(!bridge.owns(&host));
        assert_eq!(bridge.in_flight(now), 0);
    }

    #[tokio::test]
    async fn a_repeated_id_joins_the_open_request_and_then_reuses_its_answer() {
        let now = Instant::now();
        let mut bridge = Bridge::new();
        let (host, _, first) = dispatched(bridge.submit(set("a"), now));
        let Submit::Wait(second) = bridge.submit(set("a"), now) else {
            panic!("a repeat while open must join, not forward again");
        };
        assert_eq!(bridge.in_flight(now), 1);
        bridge.complete(&host, written("a")).unwrap();
        assert_eq!(first.wait().await.response().as_json(), &written("a"));
        assert_eq!(second.wait().await.response().as_json(), &written("a"));
        // Settled: the same id is answered from the ledger, never forwarded.
        assert_eq!(
            answered(bridge.submit(set("a"), now)).as_json(),
            &written("a")
        );
    }

    #[test]
    fn holds_at_most_eight_requests_in_flight() {
        let now = Instant::now();
        let mut bridge = Bridge::new();
        let mut hosts = Vec::new();
        for n in 0..8 {
            let (host, _, waiter) = dispatched(bridge.submit(set(&format!("r{n}")), now));
            drop(waiter);
            hosts.push(host);
        }
        assert_eq!(bridge.in_flight(now), 8);
        let refused = answered(bridge.submit(set("r8"), now));
        assert_eq!(refused.error_code(), Some(StorageErrorCode::InvalidRequest));
        // The refusal is not remembered: the id can be sent again later.
        bridge.complete(&hosts[0], written("r0")).unwrap();
        let (_, _, _waiter) = dispatched(bridge.submit(set("r8"), now));
        assert_eq!(bridge.in_flight(now), 8);
        // Requests past their deadline no longer count.
        assert_eq!(bridge.in_flight(now + Duration::from_secs(5)), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_request_times_out_after_five_seconds_and_a_late_answer_is_kept_for_a_retry() {
        let start = Instant::now();
        let mut bridge = Bridge::new();
        let (host, _, waiter) = dispatched(bridge.submit(set("a"), start));
        let outcome = waiter.wait().await;
        assert_eq!(
            outcome,
            WaitOutcome::TimedOut {
                request_id: "a".into(),
                host_request_id: host.clone()
            }
        );
        assert_eq!(
            outcome.response().error_code(),
            Some(StorageErrorCode::Timeout)
        );
        let later = start + Duration::from_secs(5);
        bridge.expire("a", &host);
        assert_eq!(bridge.in_flight(later), 0);
        // The main window answers late: recorded, and the retry reads it.
        assert_eq!(
            bridge.complete(&host, written("a")).unwrap(),
            Completion::Recorded
        );
        assert_eq!(
            answered(bridge.submit(set("a"), later)).as_json(),
            &written("a")
        );
    }

    #[test]
    fn a_retry_after_an_unanswered_timeout_is_forwarded_again_under_a_new_host_id() {
        let start = Instant::now();
        let mut bridge = Bridge::new();
        let (old, _, _waiter) = dispatched(bridge.submit(set("a"), start));
        let later = start + Duration::from_secs(6);
        let (new, forwarded, _waiter) = dispatched(bridge.submit(set("a"), later));
        assert_ne!(old, new);
        assert_eq!(forwarded["requestId"], "a");
        assert!(!bridge.owns(&old));
        assert_eq!(
            bridge.complete(&old, written("a")).unwrap_err().code(),
            "artifact_app_unknown_host_request"
        );
        assert_eq!(
            bridge.complete(&new, written("a")).unwrap(),
            Completion::Delivered
        );
    }

    #[tokio::test]
    async fn joined_waiters_of_an_expired_request_are_answered_timeout_not_revoked() {
        let start = Instant::now();
        let mut bridge = Bridge::new();
        let (host, _, first) = dispatched(bridge.submit(set("a"), start));
        let Submit::Wait(second) = bridge.submit(set("a"), start) else {
            panic!("expected to join");
        };
        bridge.expire("a", &host);
        for waiter in [first, second] {
            let response = waiter.wait().await.response();
            assert_eq!(response.error_code(), Some(StorageErrorCode::Timeout));
        }
    }

    #[test]
    fn remembers_the_last_128_ids() {
        let now = Instant::now();
        let mut bridge = Bridge::new();
        for n in 0..129 {
            let id = format!("r{n}");
            let (host, _, _waiter) = dispatched(bridge.submit(set(&id), now));
            bridge.complete(&host, written(&id)).unwrap();
        }
        assert_eq!(bridge.remembered(), 128);
        // r0 was forgotten, so it is forwarded again; r1 is still answered.
        assert!(matches!(bridge.submit(set("r1"), now), Submit::Answered(_)));
        assert!(matches!(
            bridge.submit(set("r0"), now),
            Submit::Dispatch { .. }
        ));
    }

    #[test]
    fn open_requests_are_never_forgotten() {
        let now = Instant::now();
        let mut bridge = Bridge::with_limits(2, 2, Duration::from_secs(5));
        let (open, _, _w) = dispatched(bridge.submit(set("open"), now));
        let (host, _, _w2) = dispatched(bridge.submit(set("done"), now));
        bridge.complete(&host, written("done")).unwrap();
        let (_, _, _w3) = dispatched(bridge.submit(set("next"), now));
        assert_eq!(bridge.remembered(), 2);
        assert!(bridge.owns(&open), "the open request survives eviction");
    }

    #[tokio::test]
    async fn revocation_answers_waiters_and_refuses_what_follows() {
        let now = Instant::now();
        let mut bridge = Bridge::new();
        let (host, _, waiter) = dispatched(bridge.submit(set("a"), now));
        bridge.revoke();
        assert!(bridge.is_revoked());
        assert_eq!(
            waiter.wait().await.response().error_code(),
            Some(StorageErrorCode::ScopeRevoked)
        );
        assert!(bridge.complete(&host, written("a")).is_err());
        assert_eq!(
            answered(bridge.submit(set("b"), now)).error_code(),
            Some(StorageErrorCode::ScopeRevoked)
        );
    }

    #[tokio::test]
    async fn a_dropped_sender_reads_as_revoked() {
        let (sender, receiver) = oneshot::channel();
        drop(sender);
        let waiter = Waiter {
            request_id: "a".into(),
            host_request_id: HostRequestId::generate(),
            deadline: Instant::now() + Duration::from_secs(5),
            receiver,
        };
        assert_eq!(
            waiter.wait().await,
            WaitOutcome::Revoked {
                request_id: "a".into()
            }
        );
    }

    #[test]
    fn a_malformed_answer_is_refused_and_the_request_stays_open() {
        let now = Instant::now();
        let mut bridge = Bridge::new();
        let (host, _, _waiter) = dispatched(bridge.submit(set("a"), now));
        let error = bridge
            .complete(
                &host,
                json!({ "requestId": "b", "ok": true, "result": null }),
            )
            .unwrap_err();
        assert_eq!(error.code(), "artifact_app_invalid_response");
        assert!(bridge.owns(&host));
        assert_eq!(
            bridge.complete(&host, written("a")).unwrap(),
            Completion::Delivered
        );
    }
}
