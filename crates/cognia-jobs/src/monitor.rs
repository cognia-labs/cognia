//! Monitors: "wake me when X happens".
//!
//! One evaluator task per waiting monitor, bounded by
//! [`crate::limits::MAX_MONITORS_GLOBAL`]. Each task settles its monitor
//! exactly once and wakes anyone blocked on it.
//!
//! # Why both blocking and async
//!
//! Short waits ("the dev server is up in 3s") should not cost a full model
//! round-trip, and long waits ("this build takes 40 minutes") must not hold a
//! provider request open. So a monitor is created the same way either way, and
//! the CALLER chooses how long to block on it; past the threshold the sidecar
//! stops blocking and lets the durable watch deliver the result later.
//!
//! # Push vs pull
//!
//! Job and upstream conditions are push: the supervisor's own wakeups drive
//! them, so latency is near-zero and idle cost is nil. Only the shell predicate
//! polls, which is why it is the one variant with an interval, a floor, and
//! exponential backoff — an unbounded version is a spin loop on a core.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tokio::sync::Notify;

use crate::limits::{
    clamp_poll_interval, next_poll_interval, next_save_retry, HISTORY_AGE, HISTORY_ROWS,
    MAX_MONITORS_GLOBAL, MIN_POLL_INTERVAL, MONITOR_ANSWER_TIMEOUT, SAVE_RETRY_MIN,
};
use crate::store::{JobStore, MonitorInsert};
use crate::supervisor::{JobSupervisor, SETTLEMENTS_PER_PAGE};
use crate::types::{
    now_ms, JobError, JobOwner, MonitorCondition, MonitorDelivery, MonitorDeliveryState,
    MonitorRecord, MonitorStatus, Result, SettledAt, StopReceipt,
};

/// Rolling window of job output kept while looking for a pattern. Bounded so a
/// chatty job cannot grow the evaluator's memory without limit.
const MATCH_WINDOW_BYTES: usize = 256 * 1024;

/// Idle ceiling for a job-condition evaluator's wait. Output and exit both wake
/// it sooner; this only bounds how long it sleeps when nothing happens.
const JOB_POLL_CEILING: Duration = Duration::from_secs(1);

/// How long a shell predicate may run before it is treated as a miss.
const PREDICATE_TIMEOUT: Duration = Duration::from_secs(30);

/// How long the end of a predicate's process group is waited for once it was
/// killed.
const PREDICATE_KILL_TIMEOUT: Duration = Duration::from_secs(2);

struct LiveMonitor {
    notify: Arc<Notify>,
    cancel: Arc<Notify>,
    /// For a watch on an upstream: its source and id, and what its evaluator
    /// waits for when the completion could not be stored at once.
    upstream: Option<(String, String, Arc<Notify>)>,
}

/// Fired-monitor listener, used by the Tauri layer to emit `monitor:fired` and
/// to wake the owning chat session.
pub type MonitorListener = Arc<dyn Fn(MonitorRecord) + Send + Sync>;

pub struct MonitorRegistry {
    store: Arc<JobStore>,
    supervisor: Arc<JobSupervisor>,
    live: Mutex<HashMap<String, LiveMonitor>>,
    listeners: Mutex<Vec<MonitorListener>>,
    /// Blocking agent waits in flight per monitor. A monitor that settles
    /// while one is waiting is returned inline by that wait (ADR-0249 §5).
    inline_waiters: Mutex<HashMap<String, usize>>,
    answer_timeout: Duration,
    /// Set by [`Self::shutdown`]: nothing is watched from then on.
    closing: AtomicBool,
    /// Evaluator tasks that have not returned.
    evaluators: tokio::sync::watch::Sender<usize>,
    /// Runs once, after a wait has read its watch and before it waits.
    #[cfg(test)]
    after_look: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

/// Counts one evaluator for as long as its task runs.
struct RunningEvaluator(tokio::sync::watch::Sender<usize>);

impl RunningEvaluator {
    fn new(count: &tokio::sync::watch::Sender<usize>) -> Self {
        count.send_modify(|count| *count += 1);
        Self(count.clone())
    }
}

impl Drop for RunningEvaluator {
    fn drop(&mut self) {
        self.0.send_modify(|count| *count -= 1);
    }
}

/// Counts one blocking agent wait for as long as it is in flight, including
/// when the RPC that awaits it is dropped.
struct InlineWait<'a> {
    registry: &'a MonitorRegistry,
    monitor_id: String,
    /// The caller gets the outcome. If not, a settle that counted on this wait
    /// has to be taken back.
    answered: bool,
}

impl Drop for InlineWait<'_> {
    fn drop(&mut self) {
        {
            let mut waiters = self.registry.inline_waiters.lock();
            if let Some(count) = waiters.get_mut(&self.monitor_id) {
                *count -= 1;
                if *count == 0 {
                    waiters.remove(&self.monitor_id);
                }
            }
        }
        if !self.answered {
            self.registry.withdraw_answer(&self.monitor_id, now_ms());
        }
    }
}

/// The process group of a predicate that runs. Dropping it kills the group.
struct PredicateGroup(Option<u32>);

/// Wait until nothing is left of a predicate's group that was killed.
#[cfg(unix)]
async fn predicate_ended(pid: u32) {
    let deadline = Instant::now() + PREDICATE_KILL_TIMEOUT;
    // SAFETY: signal 0 only asks whether the group exists.
    while unsafe { libc::kill(-(pid as i32), 0) } == 0 && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

impl Drop for PredicateGroup {
    fn drop(&mut self) {
        if let Some(pid) = self.0 {
            #[cfg(unix)]
            // SAFETY: predicates are spawned in a dedicated process group.
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
            #[cfg(windows)]
            cognia_core::process_probe::terminate_windows_process_tree(pid);
        }
    }
}

impl MonitorRegistry {
    pub fn new(store: Arc<JobStore>, supervisor: Arc<JobSupervisor>) -> Self {
        Self {
            store,
            supervisor,
            live: Mutex::new(HashMap::new()),
            listeners: Mutex::new(Vec::new()),
            inline_waiters: Mutex::new(HashMap::new()),
            answer_timeout: MONITOR_ANSWER_TIMEOUT,
            closing: AtomicBool::new(false),
            evaluators: tokio::sync::watch::Sender::new(0),
            #[cfg(test)]
            after_look: Mutex::new(None),
        }
    }

    /// Stop watching, together with the commands that predicates run, and wait
    /// for their end. The watches stay `waiting`: the next host goes on with
    /// them.
    pub async fn shutdown(&self) {
        self.closing.store(true, Ordering::SeqCst);
        for (_, monitor) in self.live.lock().drain() {
            monitor.cancel.notify_one();
            monitor.notify.notify_waiters();
        }
        let ended = async {
            // The sender lives in `self`, so this cannot fail.
            let _ = self.evaluators.subscribe().wait_for(|n| *n == 0).await;
        };
        if tokio::time::timeout(PREDICATE_KILL_TIMEOUT * 2, ended)
            .await
            .is_err()
        {
            log::warn!("monitors: a watch did not stop in time");
        }
    }

    /// Recreate evaluator tasks for durable watches left waiting by the
    /// previous process. Deadlines that elapsed while the host was offline are
    /// settled immediately; every other watch resumes in place with the same
    /// stable id and owner.
    pub fn reconcile_on_boot(self: &Arc<Self>) -> Result<Vec<String>> {
        // Consumers read what they are owed when they start, and find these.
        if let Err(error) = self.store.withdraw_monitor_answers() {
            log::warn!("monitors: unconfirmed answers stay undecided: {error}");
        }
        let waiting = self.store.list_waiting_monitors()?;
        let mut resumed = Vec::with_capacity(waiting.len());
        for record in waiting {
            if record
                .expires_at_ms
                .is_some_and(|deadline| deadline <= now_ms())
            {
                let expired = self.settle(
                    &record.id,
                    MonitorStatus::Expired,
                    "deadline passed while the host was offline",
                );
                if let Err(error) = expired {
                    // Its evaluator finds the deadline passed and tries again.
                    log::warn!("monitors: {} could not expire yet: {error}", record.id);
                    self.start_evaluator(record);
                }
                continue;
            }
            resumed.push(record.id.clone());
            self.start_evaluator(record);
        }
        Ok(resumed)
    }

    pub fn on_fired(&self, listener: MonitorListener) {
        self.listeners.lock().push(listener);
    }

    /// Register a monitor and start its evaluator.
    pub fn register(
        self: &Arc<Self>,
        condition: MonitorCondition,
        owner: JobOwner,
        expires_at_ms: Option<i64>,
        label: Option<String>,
    ) -> Result<MonitorRecord> {
        self.register_delivered(condition, owner, expires_at_ms, label, None)
    }

    /// Register a monitor an agent asked for: its outcome reports into
    /// `delivery`'s session when it settles (ADR-0249).
    pub fn register_delivered(
        self: &Arc<Self>,
        condition: MonitorCondition,
        owner: JobOwner,
        expires_at_ms: Option<i64>,
        label: Option<String>,
        delivery: Option<MonitorDelivery>,
    ) -> Result<MonitorRecord> {
        self.register_keyed(condition, owner, expires_at_ms, label, delivery, None)
    }

    /// Register a monitor, or return the one that `owner` registered with
    /// `start_key` before. See [`crate::SpawnJobRequest::start_key`].
    pub(crate) fn register_keyed(
        self: &Arc<Self>,
        condition: MonitorCondition,
        owner: JobOwner,
        expires_at_ms: Option<i64>,
        label: Option<String>,
        delivery: Option<MonitorDelivery>,
        start_key: Option<String>,
    ) -> Result<MonitorRecord> {
        if self.closing.load(Ordering::SeqCst) {
            return Err(JobError::Store("the host is shutting down".into()));
        }
        let record = MonitorRecord {
            id: uuid::Uuid::new_v4().to_string(),
            condition,
            owner,
            status: MonitorStatus::Waiting,
            created_at_ms: now_ms(),
            settled_at_ms: None,
            expires_at_ms,
            detail: None,
            label,
            delivery: delivery.map(|delivery| MonitorDelivery {
                state: MonitorDeliveryState::Pending,
                claimed_by: None,
                ..delivery
            }),
        };
        match self.store.insert_monitor_within(
            &record,
            MAX_MONITORS_GLOBAL,
            start_key.as_deref(),
        )? {
            MonitorInsert::Inserted => {}
            MonitorInsert::Known(known) => return Ok(*known),
            MonitorInsert::Full => {
                return Err(JobError::LimitReached(format!(
                    "at most {MAX_MONITORS_GLOBAL} monitors may wait at once; \
                     cancel one before starting another"
                )))
            }
        }
        self.start_evaluator(record.clone());
        Ok(record)
    }

    fn start_evaluator(self: &Arc<Self>, record: MonitorRecord) {
        let notify = Arc::new(Notify::new());
        let cancel = Arc::new(Notify::new());
        let completed = Arc::new(Notify::new());
        let upstream = match &record.condition {
            MonitorCondition::Upstream { source, id } => {
                Some((source.clone(), id.clone(), Arc::clone(&completed)))
            }
            _ => None,
        };
        let running = RunningEvaluator::new(&self.evaluators);
        {
            let mut live = self.live.lock();
            // Under the lock: a shutdown either sees this watch or stops it here.
            if self.closing.load(Ordering::SeqCst) {
                return;
            }
            live.insert(
                record.id.clone(),
                LiveMonitor {
                    notify: Arc::clone(&notify),
                    cancel: Arc::clone(&cancel),
                    upstream,
                },
            );
        }

        let this = Arc::clone(self);
        tokio::spawn(async move {
            this.run_evaluator(record, cancel, completed).await;
            drop(running);
        });
    }

    /// Block until the monitor settles or `wait` elapses. Returns the current
    /// record either way — a still-`waiting` record means the caller should
    /// stop blocking and let the async watch deliver later.
    pub async fn wait(&self, monitor_id: &str, wait: Duration) -> Result<MonitorRecord> {
        let deadline = Instant::now() + wait;
        loop {
            // Listen BEFORE reading: `notify_waiters` wakes only who listens
            // already, so a settle between the read and the wait would be
            // missed and the whole wait would pass.
            let notify = self
                .live
                .lock()
                .get(monitor_id)
                .map(|monitor| Arc::clone(&monitor.notify));
            let settled = notify.as_ref().map(|notify| notify.notified());
            let record = self
                .store
                .get_monitor(monitor_id)?
                .ok_or_else(|| JobError::NotFound(monitor_id.to_string()))?;
            if record.status.is_terminal() {
                return Ok(record);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(record);
            }
            #[cfg(test)]
            if let Some(hook) = self.after_look.lock().take() {
                hook();
            }
            match settled {
                Some(settled) => {
                    let _ = tokio::time::timeout(remaining, settled).await;
                }
                // Nothing evaluates it here: the host shuts down, or another
                // host has it. Nothing would wake this wait.
                None => return Ok(record),
            }
        }
    }

    /// The agent's blocking `Monitor` wait. Whatever this returns settled is
    /// the agent's inline result, and no consumer delivers it, as long as the
    /// agent process confirms the answer ([`Self::confirm_answer`]). Without
    /// that it is delivered like any other. So is one that settled just as the
    /// wait gave up and returned "still waiting".
    pub async fn wait_inline(
        self: &Arc<Self>,
        monitor_id: &str,
        wait: Duration,
    ) -> Result<MonitorRecord> {
        let mut inline = {
            *self
                .inline_waiters
                .lock()
                .entry(monitor_id.to_string())
                .or_insert(0) += 1;
            InlineWait {
                registry: self,
                monitor_id: monitor_id.to_string(),
                answered: false,
            }
        };
        let mut record = self.wait(monitor_id, wait).await?;
        // Also when the settle marked it already: only now it is sent.
        if record.status.is_terminal() && self.store.mark_monitor_answered(monitor_id, now_ms())? {
            inline.answered = true;
            if let Some(delivery) = record.delivery.as_mut() {
                delivery.state = MonitorDeliveryState::Sent;
            }
            self.await_confirmation(monitor_id.to_string());
        }
        Ok(record)
    }

    /// The agent process says that it got the outcome a wait was answered with.
    /// Told to the listeners: one of them may have recorded that outcome as
    /// owed when the monitor settled between two waits.
    pub fn confirm_answer(&self, monitor_id: &str) -> Result<()> {
        if self.store.confirm_monitor_answer(monitor_id)? {
            self.tell(monitor_id);
        }
        Ok(())
    }

    /// Deliver the outcome after all if the answer sent now is not confirmed in
    /// time. The agent process may have ended before it could read it.
    fn await_confirmation(self: &Arc<Self>, monitor_id: String) {
        let sent_by_ms = now_ms();
        let this = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(this.answer_timeout).await;
            this.withdraw_answer(&monitor_id, sent_by_ms);
        });
    }

    fn withdraw_answer(&self, monitor_id: &str, sent_by_ms: i64) {
        match self.store.withdraw_monitor_answer(monitor_id, sent_by_ms) {
            Ok(true) => {
                log::info!("monitors: the answer with {monitor_id} did not arrive; delivering it");
                self.tell(monitor_id);
            }
            Ok(false) => {}
            // The next start of the host withdraws it.
            Err(error) => log::warn!("monitors: {monitor_id} stays undecided: {error}"),
        }
    }

    /// Tell the listeners how a settled monitor stands.
    fn tell(&self, monitor_id: &str) {
        if let Ok(Some(record)) = self.store.get_monitor(monitor_id) {
            let listeners = self.listeners.lock().clone();
            for listener in listeners {
                listener(record.clone());
            }
        }
    }

    /// Drop the settled monitors that history no longer keeps.
    pub(crate) fn prune_history(&self, now_ms: i64) -> Result<usize> {
        let cutoff = now_ms - HISTORY_AGE.as_millis() as i64;
        self.store.prune_monitors(cutoff, HISTORY_ROWS)
    }

    /// Take the delivery of a settled monitor's outcome for `consumer`
    /// (ADR-0249 §7). Only the first consumer to claim it delivers.
    pub fn claim_delivery(&self, monitor_id: &str, consumer: &str) -> Result<bool> {
        self.store
            .claim_monitor_delivery(monitor_id, consumer, now_ms())
    }

    /// Outcomes that conversations are still owed, for a consumer reconciling
    /// what its events missed (ADR-0249 §7), in the pages of
    /// [`JobSupervisor::settlements`].
    pub(crate) fn settlements(&self, after: Option<&SettledAt>) -> Result<Vec<MonitorRecord>> {
        self.store.owed_monitors(after, SETTLEMENTS_PER_PAGE)
    }

    /// Cancel a waiting monitor. Idempotent; scoped like job kills.
    pub fn cancel(&self, monitor_id: &str, requester: Option<&JobOwner>) -> Result<MonitorRecord> {
        self.cancel_with_receipt(monitor_id, requester)
            .map(|receipt| receipt.record)
    }

    pub(crate) fn cancel_with_receipt(
        &self,
        monitor_id: &str,
        requester: Option<&JobOwner>,
    ) -> Result<StopReceipt<MonitorRecord>> {
        let record = self
            .store
            .get_monitor(monitor_id)?
            .ok_or_else(|| JobError::NotFound(monitor_id.to_string()))?;
        if let Some(req) = requester {
            if req != &record.owner {
                return Err(JobError::Forbidden(monitor_id.to_string()));
            }
        }
        let stop_initiated =
            self.settle(monitor_id, MonitorStatus::Cancelled, "cancelled by request")?;
        let record = self
            .store
            .get_monitor(monitor_id)?
            .ok_or_else(|| JobError::NotFound(monitor_id.to_string()))?;
        Ok(StopReceipt {
            record,
            stop_initiated,
        })
    }

    pub fn get(&self, monitor_id: &str) -> Result<Option<MonitorRecord>> {
        self.store.get_monitor(monitor_id)
    }

    pub fn list(&self, owner: Option<&JobOwner>) -> Result<Vec<MonitorRecord>> {
        self.store.list_monitors(owner)
    }

    /// Report an upstream completion. Fires every waiting monitor watching
    /// `(source, id)`; returns how many fired.
    ///
    /// This is the scheduler-linkage entry point: the renderer calls it when a
    /// background subagent settles or a scheduled task's run finishes. It says
    /// so once, so a watch whose outcome cannot be stored now keeps it and
    /// stores it later.
    pub fn signal_upstream(&self, source: &str, id: &str) -> usize {
        let waiting: Vec<(String, Arc<Notify>)> = self
            .live
            .lock()
            .iter()
            .filter_map(|(monitor_id, monitor)| match &monitor.upstream {
                Some((s, i, completed)) if s == source && i == id => {
                    Some((monitor_id.clone(), Arc::clone(completed)))
                }
                _ => None,
            })
            .collect();
        let mut fired = 0;
        for (monitor_id, completed) in waiting {
            match self.settle(
                &monitor_id,
                MonitorStatus::Fired,
                &upstream_completed(source, id),
            ) {
                Ok(true) => fired += 1,
                Ok(false) => {}
                Err(error) => {
                    log::warn!("monitors: {monitor_id} fired, stored later: {error}");
                    completed.notify_one();
                    fired += 1;
                }
            }
        }
        fired
    }

    /// Write the terminal verdict, wake waiters, stop the evaluator, and
    /// notify listeners. Returns whether THIS call was the one that settled it.
    fn settle(&self, monitor_id: &str, status: MonitorStatus, detail: &str) -> Result<bool> {
        let won = {
            // Held across the verdict so a blocking wait's count cannot change
            // between the settle and the inline mark.
            let waiters = self.inline_waiters.lock();
            let won = self
                .store
                .settle_monitor(monitor_id, status, Some(detail), now_ms())?;
            if won && waiters.get(monitor_id).is_some_and(|count| *count > 0) {
                let _ = self.store.mark_monitor_answered(monitor_id, now_ms());
            }
            won
        };
        self.retire_evaluator(monitor_id);
        if won {
            self.tell(monitor_id);
        }
        Ok(won)
    }

    fn retire_evaluator(&self, monitor_id: &str) {
        // Wake blocked callers even when we lost the race, so nobody is left
        // hanging on an already-settled monitor. Signalling `cancel` is what
        // actually STOPS the evaluator task: without it a cancelled shell
        // predicate would keep spawning its command every few seconds forever,
        // and an `Upstream` evaluator (which awaits `pending()`) would never
        // be reclaimed at all.
        if let Some(m) = self.live.lock().remove(monitor_id) {
            m.notify.notify_waiters();
            // `notify_one`, not `notify_waiters`: a cancel that lands before
            // the evaluator has parked on its `select!` must still stop it.
            // `notify_waiters` only wakes ALREADY-registered waiters, so the
            // signal would be dropped and the task would run forever.
            m.cancel.notify_one();
        }
    }

    async fn run_evaluator(
        self: Arc<Self>,
        record: MonitorRecord,
        cancel: Arc<Notify>,
        completed: Arc<Notify>,
    ) {
        let id = record.id.clone();
        // The predicate that runs now, or ran last.
        let predicate = Mutex::new(None);
        let deadline = record
            .expires_at_ms
            .map(|ms| Duration::from_millis((ms - now_ms()).max(0) as u64));

        let evaluate = async {
            match &record.condition {
                MonitorCondition::JobExit { job_id } => self.watch_job_exit(job_id).await,
                MonitorCondition::JobOutput { job_id, pattern } => {
                    self.watch_job_output(job_id, pattern).await
                }
                MonitorCondition::ShellPredicate {
                    program,
                    args,
                    cwd,
                    env,
                    interval_ms,
                    ..
                } => {
                    self.watch_shell_predicate(program, args, cwd, env, *interval_ms, &predicate)
                        .await
                }
                // Fired externally by `signal_upstream`, which comes here only
                // when it could not store the outcome itself.
                MonitorCondition::Upstream { source, id } => {
                    completed.notified().await;
                    (MonitorStatus::Fired, upstream_completed(source, id))
                }
            }
        };

        let outcome = match deadline {
            Some(d) => tokio::select! {
                // A deadline that passed while the host was offline counts
                // before anything is looked at.
                biased;
                _ = cancel.notified() => None,
                _ = tokio::time::sleep(d) => Some((
                    MonitorStatus::Expired,
                    "deadline passed before the condition held".to_string(),
                )),
                out = evaluate => Some(out),
            },
            None => tokio::select! {
                out = evaluate => Some(out),
                _ = cancel.notified() => None,
            },
        };

        // Whatever ended the watch dropped the command that it ran.
        let stopped = predicate.lock().take();
        #[cfg(unix)]
        if let Some(pid) = stopped {
            predicate_ended(pid).await;
        }
        #[cfg(not(unix))]
        let _ = stopped;

        // An outcome that is not stored is not told either, so it is kept until
        // it is. Cancelling settles the watch as well and ends this.
        let Some((status, detail)) = outcome else {
            return;
        };
        let mut pause = SAVE_RETRY_MIN;
        while let Err(error) = self.settle(&id, status, &detail) {
            log::error!(
                "monitors: the outcome of {id} is not stored, trying again in {pause:?}: {error}"
            );
            tokio::select! {
                _ = cancel.notified() => return,
                _ = tokio::time::sleep(pause) => {}
            }
            pause = next_save_retry(pause);
        }
    }

    /// Wait until something about `job_id` may have changed. A job that this
    /// host does not run reports nothing, so it is looked at ever less often.
    async fn job_changed(&self, job_id: &str, offset: u64, idle: &mut Duration) {
        if self.supervisor.is_followed(job_id) {
            *idle = MIN_POLL_INTERVAL;
            // Output and the end both wake it; the ceiling only bounds idle.
            let waited = self
                .supervisor
                .wait_for_output(job_id, offset, 1, JOB_POLL_CEILING)
                .await;
            if waited.is_ok() {
                return;
            }
        }
        tokio::time::sleep(*idle).await;
        *idle = next_poll_interval(*idle);
    }

    async fn watch_job_exit(&self, job_id: &str) -> (MonitorStatus, String) {
        let mut idle = MIN_POLL_INTERVAL;
        loop {
            match self.supervisor.get(job_id) {
                Ok(Some(rec)) if rec.status.is_terminal() => {
                    let code = rec
                        .exit_code
                        .map(|c| format!(" with exit code {c}"))
                        .unwrap_or_default();
                    return (
                        MonitorStatus::Fired,
                        format!("job {job_id} {}{code}", rec.status.as_str()),
                    );
                }
                Ok(Some(_)) => {}
                Ok(None) => {
                    return (
                        MonitorStatus::Unsatisfiable,
                        format!("job {job_id} no longer exists"),
                    )
                }
                // Not known now. That says nothing about the job.
                Err(error) => log::warn!("monitors: {job_id} could not be read: {error}"),
            }
            self.job_changed(job_id, u64::MAX, &mut idle).await;
        }
    }

    async fn watch_job_output(&self, job_id: &str, pattern: &str) -> (MonitorStatus, String) {
        let re = match regex::Regex::new(pattern) {
            Ok(re) => re,
            Err(e) => {
                return (
                    MonitorStatus::Unsatisfiable,
                    format!("invalid pattern /{pattern}/: {e}"),
                )
            }
        };
        let mut offset = 0u64;
        let mut window = String::new();
        let mut idle = MIN_POLL_INTERVAL;
        loop {
            let slice = match self.supervisor.read(job_id, offset, MATCH_WINDOW_BYTES) {
                Ok(s) => s,
                Err(e @ JobError::NotFound(_)) => {
                    return (MonitorStatus::Unsatisfiable, e.to_string())
                }
                Err(error) => {
                    log::warn!("monitors: {job_id} could not be read: {error}");
                    self.job_changed(job_id, offset, &mut idle).await;
                    continue;
                }
            };
            offset = slice.next_offset;
            if !slice.data.is_empty() {
                window.push_str(&slice.data);
                if window.len() > MATCH_WINDOW_BYTES {
                    // Keep the tail. A pattern spanning the discarded boundary
                    // is the acceptable cost of a bounded window.
                    let cut = window.len() - MATCH_WINDOW_BYTES;
                    window = window
                        .char_indices()
                        .find(|(i, _)| *i >= cut)
                        .map(|(i, _)| window[i..].to_string())
                        .unwrap_or_default();
                }
                if re.is_match(&window) {
                    return (
                        MonitorStatus::Fired,
                        format!("job {job_id} output matched /{pattern}/"),
                    );
                }
            }
            // The job ended without ever matching — say so plainly rather than
            // waiting forever for output that can no longer arrive.
            if slice.status.is_terminal() && !slice.has_more {
                return (
                    MonitorStatus::Unsatisfiable,
                    format!("job {job_id} ended without matching /{pattern}/"),
                );
            }
            self.job_changed(job_id, offset, &mut idle).await;
        }
    }

    async fn watch_shell_predicate(
        &self,
        program: &str,
        args: &[String],
        cwd: &std::path::Path,
        env: &std::collections::BTreeMap<String, String>,
        interval_ms: Option<u64>,
        running: &Mutex<Option<u32>>,
    ) -> (MonitorStatus, String) {
        let mut interval = clamp_poll_interval(
            interval_ms
                .map(Duration::from_millis)
                .unwrap_or(crate::limits::MIN_POLL_INTERVAL),
        );
        let mut attempts: u32 = 0;
        loop {
            attempts += 1;
            let mut cmd = tokio::process::Command::from(
                cognia_core::process_probe::background_command(program),
            );
            cmd.args(args)
                .current_dir(cwd)
                .env_clear()
                // Same proxy env the supervisor gives the job itself: a
                // readiness predicate that probes an HTTP endpoint has to take
                // the same route as the thing it is checking.
                .envs(cognia_net::proxy_config::child_network_env())
                .envs(env)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            #[cfg(unix)]
            cmd.process_group(0);
            let run = async {
                let mut child = cmd.spawn()?;
                let _cleanup = PredicateGroup(child.id());
                *running.lock() = child.id();
                let status = child.wait().await;
                // Reaped: the number may soon name another group.
                *running.lock() = None;
                status
            };
            let status = match tokio::time::timeout(PREDICATE_TIMEOUT, run).await {
                Ok(Ok(s)) => Some(s),
                // A predicate that cannot even spawn will never succeed —
                // failing fast beats retrying a typo every 2s forever.
                Ok(Err(e)) => {
                    return (
                        MonitorStatus::Unsatisfiable,
                        format!("could not run the predicate `{program}`: {e}"),
                    )
                }
                Err(_) => None, // timed out — treat as a miss and back off
            };
            if status.map(|s| s.success()).unwrap_or(false) {
                return (
                    MonitorStatus::Fired,
                    format!("predicate succeeded after {attempts} attempt(s)"),
                );
            }
            tokio::time::sleep(interval).await;
            interval = next_poll_interval(interval);
        }
    }
}

fn upstream_completed(source: &str, id: &str) -> String {
    format!("{source} {id} completed")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use tempfile::TempDir;

    fn setup(dir: &TempDir) -> (Arc<JobSupervisor>, Arc<MonitorRegistry>) {
        let store = Arc::new(JobStore::new_in_memory().unwrap());
        let sup = Arc::new(JobSupervisor::new(
            Arc::clone(&store),
            dir.path().join("logs"),
        ));
        let reg = Arc::new(MonitorRegistry::new(store, Arc::clone(&sup)));
        (sup, reg)
    }

    fn session(id: &str) -> JobOwner {
        JobOwner::Session {
            session_id: id.into(),
        }
    }

    #[cfg(unix)]
    fn sh(command: &str, owner: JobOwner) -> crate::types::SpawnJobRequest {
        let mut env = BTreeMap::new();
        if let Ok(path) = std::env::var("PATH") {
            env.insert("PATH".to_string(), path);
        }
        crate::types::SpawnJobRequest {
            command: command.to_string(),
            program: "/bin/sh".to_string(),
            args: vec!["-c".into(), command.into()],
            cwd: std::env::temp_dir(),
            env,
            owner,
            windows_verbatim_arguments: false,
            label: None,
            start_key: None,
            max_runtime_ms: None,
        }
    }

    #[cfg(unix)]
    fn predicate(command: &str) -> MonitorCondition {
        let mut env = BTreeMap::new();
        if let Ok(path) = std::env::var("PATH") {
            env.insert("PATH".to_string(), path);
        }
        MonitorCondition::ShellPredicate {
            command: command.to_string(),
            program: "/bin/sh".into(),
            args: vec!["-c".into(), command.into()],
            cwd: std::env::temp_dir(),
            env,
            interval_ms: None,
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn job_exit_condition_fires_when_the_job_ends() {
        let dir = TempDir::new().unwrap();
        let (sup, reg) = setup(&dir);
        let job = sup
            .spawn(sh("sleep 0.2; exit 5", session("s1")))
            .await
            .unwrap();

        let mon = reg
            .register(
                MonitorCondition::JobExit {
                    job_id: job.id.clone(),
                },
                session("s1"),
                None,
                None,
            )
            .unwrap();

        let settled = reg.wait(&mon.id, Duration::from_secs(10)).await.unwrap();
        assert_eq!(settled.status, MonitorStatus::Fired);
        assert!(
            settled
                .detail
                .as_deref()
                .unwrap_or("")
                .contains("exit code 5"),
            "detail should carry the real exit code, got {:?}",
            settled.detail
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn job_exit_condition_fires_immediately_for_an_already_finished_job() {
        // Registering after the fact must not hang forever waiting for an
        // event that already happened.
        let dir = TempDir::new().unwrap();
        let (sup, reg) = setup(&dir);
        let job = sup.spawn(sh("exit 0", session("s1"))).await.unwrap();
        for _ in 0..200 {
            if sup.get(&job.id).unwrap().unwrap().status.is_terminal() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }

        let mon = reg
            .register(
                MonitorCondition::JobExit { job_id: job.id },
                session("s1"),
                None,
                None,
            )
            .unwrap();
        let settled = reg.wait(&mon.id, Duration::from_secs(5)).await.unwrap();
        assert_eq!(settled.status, MonitorStatus::Fired);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn job_output_condition_fires_on_a_readiness_line() {
        let dir = TempDir::new().unwrap();
        let (sup, reg) = setup(&dir);
        let job = sup
            .spawn(sh(
                "echo booting; sleep 0.2; echo server ready on 3000; sleep 5",
                session("s1"),
            ))
            .await
            .unwrap();

        let mon = reg
            .register(
                MonitorCondition::JobOutput {
                    job_id: job.id.clone(),
                    pattern: "ready on".into(),
                },
                session("s1"),
                None,
                None,
            )
            .unwrap();

        let settled = reg.wait(&mon.id, Duration::from_secs(10)).await.unwrap();
        assert_eq!(settled.status, MonitorStatus::Fired);
        let _ = sup.kill(&job.id, None).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn job_output_condition_reports_unsatisfiable_when_the_job_ends_unmatched() {
        // Waiting forever for output that can never arrive is the failure mode
        // a naive implementation has; say so instead.
        let dir = TempDir::new().unwrap();
        let (sup, reg) = setup(&dir);
        let job = sup
            .spawn(sh("echo nope; exit 1", session("s1")))
            .await
            .unwrap();

        let mon = reg
            .register(
                MonitorCondition::JobOutput {
                    job_id: job.id,
                    pattern: "ready".into(),
                },
                session("s1"),
                None,
                None,
            )
            .unwrap();

        let settled = reg.wait(&mon.id, Duration::from_secs(10)).await.unwrap();
        assert_eq!(settled.status, MonitorStatus::Unsatisfiable);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_invalid_pattern_is_rejected_rather_than_silently_never_matching() {
        let dir = TempDir::new().unwrap();
        let (sup, reg) = setup(&dir);
        let job = sup.spawn(sh("sleep 5", session("s1"))).await.unwrap();

        let mon = reg
            .register(
                MonitorCondition::JobOutput {
                    job_id: job.id.clone(),
                    pattern: "([unclosed".into(),
                },
                session("s1"),
                None,
                None,
            )
            .unwrap();
        let settled = reg.wait(&mon.id, Duration::from_secs(5)).await.unwrap();
        assert_eq!(settled.status, MonitorStatus::Unsatisfiable);
        assert!(settled
            .detail
            .as_deref()
            .unwrap_or("")
            .contains("invalid pattern"));
        let _ = sup.kill(&job.id, None).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shell_predicate_fires_once_the_command_succeeds() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let marker = dir.path().join("ready");
        let cond = predicate(&format!("test -f {}", marker.to_string_lossy()));

        let mon = reg.register(cond, session("s1"), None, None).unwrap();
        // Create the file after the first poll has already missed.
        tokio::time::sleep(Duration::from_millis(150)).await;
        std::fs::write(&marker, b"x").unwrap();

        let settled = reg.wait(&mon.id, Duration::from_secs(15)).await.unwrap();
        assert_eq!(settled.status, MonitorStatus::Fired);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancelling_stops_the_predicate_from_polling() {
        // Without a cancel signal reaching the evaluator, a cancelled shell
        // predicate keeps spawning its command every few seconds forever.
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let tally = dir.path().join("polls");
        // Never succeeds, so it polls until stopped; each run appends a byte.
        let cond = predicate(&format!("printf x >> {} ; false", tally.to_string_lossy()));

        let mon = reg.register(cond, session("s1"), None, None).unwrap();
        // Let it poll at least once.
        for _ in 0..80 {
            if std::fs::metadata(&tally).map(|m| m.len()).unwrap_or(0) > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        reg.cancel(&mon.id, None).unwrap();

        // Let any in-flight poll finish, then take a baseline.
        tokio::time::sleep(Duration::from_millis(500)).await;
        let baseline = std::fs::metadata(&tally).map(|m| m.len()).unwrap_or(0);
        // Longer than the 2s poll floor — a live evaluator would tick again.
        tokio::time::sleep(Duration::from_millis(3_000)).await;
        let after = std::fs::metadata(&tally).map(|m| m.len()).unwrap_or(0);

        assert_eq!(
            after, baseline,
            "evaluator kept polling after cancel ({baseline} → {after})"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_predicate_that_cannot_spawn_fails_fast_instead_of_retrying_forever() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let cond = MonitorCondition::ShellPredicate {
            command: "nope".into(),
            program: "/definitely/not/a/binary".into(),
            args: vec![],
            cwd: PathBuf::from("/tmp"),
            env: BTreeMap::new(),
            interval_ms: None,
        };
        let mon = reg.register(cond, session("s1"), None, None).unwrap();
        let settled = reg.wait(&mon.id, Duration::from_secs(5)).await.unwrap();
        assert_eq!(settled.status, MonitorStatus::Unsatisfiable);
    }

    #[tokio::test]
    async fn upstream_signal_fires_only_the_matching_monitors() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let target = reg
            .register(
                MonitorCondition::Upstream {
                    source: "scheduledTask".into(),
                    id: "nightly".into(),
                },
                session("s1"),
                None,
                None,
            )
            .unwrap();
        let other = reg
            .register(
                MonitorCondition::Upstream {
                    source: "scheduledTask".into(),
                    id: "weekly".into(),
                },
                session("s1"),
                None,
                None,
            )
            .unwrap();

        assert_eq!(reg.signal_upstream("scheduledTask", "nightly"), 1);
        assert_eq!(
            reg.get(&target.id).unwrap().unwrap().status,
            MonitorStatus::Fired
        );
        assert_eq!(
            reg.get(&other.id).unwrap().unwrap().status,
            MonitorStatus::Waiting
        );
    }

    #[tokio::test]
    async fn a_second_upstream_signal_fires_nothing() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        reg.register(
            MonitorCondition::Upstream {
                source: "subagent".into(),
                id: "run-1".into(),
            },
            session("s1"),
            None,
            None,
        )
        .unwrap();
        assert_eq!(reg.signal_upstream("subagent", "run-1"), 1);
        assert_eq!(reg.signal_upstream("subagent", "run-1"), 0);
    }

    #[tokio::test]
    async fn wait_returns_a_still_waiting_record_when_the_budget_runs_out() {
        // This is the blocking→async degradation signal: the caller stops
        // blocking and lets the durable watch deliver later.
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let mon = reg
            .register(
                MonitorCondition::Upstream {
                    source: "never".into(),
                    id: "x".into(),
                },
                session("s1"),
                None,
                None,
            )
            .unwrap();

        let record = reg.wait(&mon.id, Duration::from_millis(120)).await.unwrap();
        assert_eq!(record.status, MonitorStatus::Waiting);
        reg.live.lock().remove(&mon.id);
        let start = Instant::now();
        let missing = reg.wait(&mon.id, Duration::from_secs(2)).await.unwrap();
        assert_eq!(missing.status, MonitorStatus::Waiting);
        assert!(start.elapsed() < Duration::from_secs(1));
    }

    #[tokio::test]
    async fn cancel_settles_a_waiting_monitor_and_is_idempotent() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let mon = reg
            .register(
                MonitorCondition::Upstream {
                    source: "never".into(),
                    id: "x".into(),
                },
                session("s1"),
                None,
                None,
            )
            .unwrap();

        assert_eq!(
            reg.cancel(&mon.id, None).unwrap().status,
            MonitorStatus::Cancelled
        );
        // A second cancel does not error and does not rewrite the verdict.
        assert_eq!(
            reg.cancel(&mon.id, None).unwrap().status,
            MonitorStatus::Cancelled
        );
    }

    #[tokio::test]
    async fn monitor_stop_receipt_distinguishes_the_first_caller() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let mon = reg
            .register(upstream("stop"), session("s1"), None, None)
            .unwrap();
        for first in [true, false] {
            let receipt =
                serde_json::to_value(reg.cancel_with_receipt(&mon.id, None).unwrap()).unwrap();
            assert_eq!(receipt["id"], mon.id);
            assert_eq!(receipt["status"], "cancelled");
            assert_eq!(receipt["stopInitiated"], first);
        }
    }

    #[tokio::test]
    async fn rejected_monitor_stop_keeps_the_evaluator_and_can_be_retried() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let mon = reg
            .register(upstream("retry"), session("s1"), None, None)
            .unwrap();
        reg.store
            .conn
            .lock()
            .execute_batch("PRAGMA query_only = ON")
            .unwrap();
        let refused = reg.cancel(&mon.id, None);
        reg.store
            .conn
            .lock()
            .execute_batch("PRAGMA query_only = OFF")
            .unwrap();
        assert!(refused.is_err());
        assert!(reg.live.lock().contains_key(&mon.id));
        assert_eq!(
            reg.get(&mon.id).unwrap().unwrap().status,
            MonitorStatus::Waiting
        );
        assert_eq!(
            reg.cancel(&mon.id, None).unwrap().status,
            MonitorStatus::Cancelled
        );
        assert!(!reg.live.lock().contains_key(&mon.id));
    }

    fn read_only(reg: &MonitorRegistry, on: bool) {
        let state = if on { "ON" } else { "OFF" };
        reg.store
            .conn
            .lock()
            .execute_batch(&format!("PRAGMA query_only = {state}"))
            .unwrap();
    }

    #[tokio::test]
    async fn an_outcome_that_cannot_be_stored_is_kept_until_it_is() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let told = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&told);
        reg.on_fired(Arc::new(move |record| sink.lock().push(record)));
        let signalled = reg
            .register(upstream("kept"), session("s1"), None, None)
            .unwrap();
        let overdue = reg
            .register(upstream("never"), session("s1"), Some(now_ms() + 100), None)
            .unwrap();
        read_only(&reg, true);
        // The upstream says so once.
        assert_eq!(reg.signal_upstream("test", "kept"), 1);
        tokio::time::sleep(Duration::from_millis(300)).await;
        for monitor in [&signalled, &overdue] {
            assert!(reg.live.lock().contains_key(&monitor.id));
            assert_eq!(
                reg.get(&monitor.id).unwrap().unwrap().status,
                MonitorStatus::Waiting
            );
        }
        assert!(told.lock().is_empty());
        read_only(&reg, false);
        let limit = Duration::from_secs(5);
        assert_eq!(
            reg.wait(&signalled.id, limit).await.unwrap().status,
            MonitorStatus::Fired
        );
        assert_eq!(
            reg.wait(&overdue.id, limit).await.unwrap().status,
            MonitorStatus::Expired
        );
        assert_eq!(told.lock().len(), 2);
        assert!(reg.live.lock().is_empty());
    }

    #[tokio::test]
    async fn an_outcome_that_waits_to_be_stored_can_still_be_cancelled() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let mon = reg
            .register(upstream("kept"), session("s1"), None, None)
            .unwrap();
        read_only(&reg, true);
        assert_eq!(reg.signal_upstream("test", "kept"), 1);
        tokio::time::sleep(Duration::from_millis(50)).await;
        read_only(&reg, false);
        assert_eq!(
            reg.cancel(&mon.id, None).unwrap().status,
            MonitorStatus::Cancelled
        );
        tokio::time::sleep(SAVE_RETRY_MIN * 2).await;
        assert_eq!(*reg.evaluators.borrow(), 0);
        assert_eq!(
            reg.get(&mon.id).unwrap().unwrap().status,
            MonitorStatus::Cancelled
        );
    }

    /// On one thread: a watch that never pauses would keep the test itself from
    /// going on.
    #[tokio::test]
    async fn a_job_that_nobody_here_runs_is_looked_at_with_pauses() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        reg.store
            .insert(&crate::types::JobRecord {
                id: "elsewhere".into(),
                command: "make".into(),
                cwd: "/tmp".into(),
                owner: session("s1"),
                status: crate::types::JobStatus::Running,
                exit_code: None,
                pid: Some(1),
                started_at_ms: 1,
                ended_at_ms: None,
                total_output_bytes: 0,
                dropped_output_bytes: 0,
                label: None,
            })
            .unwrap();
        let job_id = || "elsewhere".to_string();
        let on_exit = MonitorCondition::JobExit { job_id: job_id() };
        let on_output = MonitorCondition::JobOutput {
            job_id: job_id(),
            pattern: "ready".into(),
        };
        let ends = reg
            .register(on_exit.clone(), session("s1"), None, None)
            .unwrap();
        let cancelled = reg.register(on_output, session("s1"), None, None).unwrap();
        let expires = reg
            .register(on_exit, session("s1"), Some(now_ms() + 100), None)
            .unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(
            reg.get(&expires.id).unwrap().unwrap().status,
            MonitorStatus::Expired
        );
        reg.cancel(&cancelled.id, None).unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert_eq!(*reg.evaluators.borrow(), 1);
        // A store that cannot be read says nothing about the job either.
        let rename = |from: &str, to: &str| {
            let sql = format!("ALTER TABLE {from} RENAME TO {to}");
            reg.store.conn.lock().execute_batch(&sql).unwrap();
        };
        rename("jobs", "out_of_reach");
        tokio::time::sleep(MIN_POLL_INTERVAL).await;
        rename("out_of_reach", "jobs");
        reg.store
            .settle("elsewhere", crate::types::JobStatus::Exited, Some(0), 2)
            .unwrap();
        let fired = reg.wait(&ends.id, Duration::from_secs(10)).await.unwrap();
        assert_eq!(fired.status, MonitorStatus::Fired);
    }

    #[tokio::test]
    async fn a_settle_right_after_the_look_at_a_watch_wakes_the_wait() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let mon = reg
            .register(upstream("late"), session("s1"), None, None)
            .unwrap();
        let settles = Arc::downgrade(&reg);
        *reg.after_look.lock() = Some(Box::new(move || {
            settles.upgrade().unwrap().signal_upstream("test", "late");
        }));
        let wait = reg.wait(&mon.id, Duration::from_secs(60));
        let woken = tokio::time::timeout(Duration::from_secs(5), wait)
            .await
            .expect("the wait missed the settle");
        assert_eq!(woken.unwrap().status, MonitorStatus::Fired);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_shutdown_ends_the_predicate_and_keeps_the_watch() {
        let dir = TempDir::new().unwrap();
        let (sup, reg) = setup(&dir);
        let marker = dir.path().join("predicate.pid");
        let mon = reg
            .register(
                predicate(&format!(
                    "echo $$ > '{}'; sleep 60; exit 0",
                    marker.display()
                )),
                session("s1"),
                None,
                None,
            )
            .unwrap();
        let pid = loop {
            let text = std::fs::read_to_string(&marker).unwrap_or_default();
            match text.trim().parse::<i32>() {
                Ok(pid) => break pid,
                Err(_) => tokio::time::sleep(Duration::from_millis(10)).await,
            }
        };
        reg.shutdown().await;
        assert_eq!(
            unsafe { libc::kill(-pid, 0) },
            -1,
            "the predicate's group outlived the shutdown"
        );
        assert_eq!(*reg.evaluators.borrow(), 0);
        assert_eq!(
            reg.get(&mon.id).unwrap().unwrap().status,
            MonitorStatus::Waiting
        );
        assert!(reg
            .register(upstream("late"), session("s1"), None, None)
            .is_err());

        let next = Arc::new(MonitorRegistry::new(Arc::clone(&reg.store), sup));
        assert_eq!(next.reconcile_on_boot().unwrap(), vec![mon.id]);
        next.shutdown().await;
    }

    #[tokio::test]
    async fn an_agent_cannot_cancel_another_sessions_monitor() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let mon = reg
            .register(
                MonitorCondition::Upstream {
                    source: "never".into(),
                    id: "x".into(),
                },
                session("owner"),
                None,
                None,
            )
            .unwrap();

        assert!(matches!(
            reg.cancel(&mon.id, Some(&session("intruder"))),
            Err(JobError::Forbidden(_))
        ));
        assert_eq!(
            reg.get(&mon.id).unwrap().unwrap().status,
            MonitorStatus::Waiting
        );
    }

    #[tokio::test]
    async fn an_expired_monitor_settles_at_its_deadline() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let mon = reg
            .register(
                MonitorCondition::Upstream {
                    source: "never".into(),
                    id: "x".into(),
                },
                session("s1"),
                Some(now_ms() + 150),
                None,
            )
            .unwrap();

        let settled = reg.wait(&mon.id, Duration::from_secs(5)).await.unwrap();
        assert_eq!(settled.status, MonitorStatus::Expired);
    }

    #[tokio::test]
    async fn fired_listeners_run_once_per_monitor() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        reg.on_fired(Arc::new(move |m: MonitorRecord| sink.lock().push(m.id)));

        let mon = reg
            .register(
                MonitorCondition::Upstream {
                    source: "s".into(),
                    id: "1".into(),
                },
                session("s1"),
                None,
                None,
            )
            .unwrap();
        reg.signal_upstream("s", "1");
        reg.signal_upstream("s", "1");

        assert_eq!(seen.lock().as_slice(), &[mon.id]);
    }

    #[tokio::test]
    async fn the_global_monitor_cap_is_enforced() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        for i in 0..MAX_MONITORS_GLOBAL {
            reg.register(
                MonitorCondition::Upstream {
                    source: "s".into(),
                    id: i.to_string(),
                },
                session("s1"),
                None,
                None,
            )
            .unwrap();
        }
        assert!(matches!(
            reg.register(
                MonitorCondition::Upstream {
                    source: "s".into(),
                    id: "overflow".into()
                },
                session("s1"),
                None,
                None,
            ),
            Err(JobError::LimitReached(_))
        ));
    }

    #[tokio::test]
    async fn cancelling_frees_a_slot_against_the_cap() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let mut ids = Vec::new();
        for i in 0..MAX_MONITORS_GLOBAL {
            ids.push(
                reg.register(
                    MonitorCondition::Upstream {
                        source: "s".into(),
                        id: i.to_string(),
                    },
                    session("s1"),
                    None,
                    None,
                )
                .unwrap()
                .id,
            );
        }
        reg.cancel(&ids[0], None).unwrap();
        reg.register(
            MonitorCondition::Upstream {
                source: "s".into(),
                id: "fits-now".into(),
            },
            session("s1"),
            None,
            None,
        )
        .unwrap();
    }

    #[tokio::test]
    async fn boot_reconcile_resumes_a_durable_upstream_watch() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(JobStore::new_in_memory().unwrap());
        store
            .insert_monitor(&MonitorRecord {
                id: "ghost".into(),
                condition: MonitorCondition::Upstream {
                    source: "s".into(),
                    id: "1".into(),
                },
                owner: session("old"),
                status: MonitorStatus::Waiting,
                created_at_ms: 1,
                settled_at_ms: None,
                expires_at_ms: None,
                detail: None,
                label: None,
                delivery: None,
            })
            .unwrap();

        let sup = Arc::new(JobSupervisor::new(
            Arc::clone(&store),
            dir.path().join("logs"),
        ));
        let reg = Arc::new(MonitorRegistry::new(Arc::clone(&store), sup));
        assert_eq!(reg.reconcile_on_boot().unwrap(), vec!["ghost".to_string()]);

        assert_eq!(reg.signal_upstream("s", "1"), 1);
        let row = reg.wait("ghost", Duration::from_secs(1)).await.unwrap();
        assert_eq!(row.status, MonitorStatus::Fired);
        assert!(row.detail.as_deref().unwrap_or("").contains("completed"));
    }

    #[tokio::test]
    async fn boot_reconcile_ignores_terminal_history_and_expires_overdue_watches() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("jobs.sqlite");
        let store = JobStore::new(path.clone()).unwrap();
        for (id, created_at_ms, expires_at_ms) in [("pending", 1, None), ("overdue", 2, Some(1))] {
            store
                .insert_monitor(&MonitorRecord {
                    id: id.into(),
                    condition: MonitorCondition::Upstream {
                        source: "restart".into(),
                        id: id.into(),
                    },
                    owner: session("durable-owner"),
                    status: MonitorStatus::Waiting,
                    created_at_ms,
                    settled_at_ms: None,
                    expires_at_ms,
                    detail: None,
                    label: Some("preserved label".into()),
                    delivery: None,
                })
                .unwrap();
        }
        drop(store);
        // An old terminal condition may no longer decode after schema drift or
        // corruption. It must not prevent unrelated live watches from resuming.
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute("INSERT INTO monitors (id, condition_json, owner_kind, status, created_at_ms) VALUES ('historical', '{broken', 'app', 'fired', 3)", [])
            .unwrap();
        drop(conn);
        let store = Arc::new(JobStore::new(path).unwrap());
        let sup = Arc::new(JobSupervisor::new(
            Arc::clone(&store),
            dir.path().join("logs"),
        ));
        let reg = Arc::new(MonitorRegistry::new(Arc::clone(&store), sup));
        assert_eq!(reg.reconcile_on_boot().unwrap(), vec!["pending"]);
        let pending = reg.get("pending").unwrap().unwrap();
        assert_eq!(pending.owner, session("durable-owner"));
        assert_eq!(pending.label.as_deref(), Some("preserved label"));
        let overdue = reg.get("overdue").unwrap().unwrap();
        assert_eq!(overdue.status, MonitorStatus::Expired);
        assert!(overdue.settled_at_ms.is_some());
        reg.cancel("pending", None).unwrap();
    }

    #[test]
    fn condition_descriptions_name_what_is_being_awaited() {
        assert_eq!(
            MonitorCondition::JobExit { job_id: "j".into() }.describe(),
            "job j exits"
        );
        assert_eq!(
            MonitorCondition::Upstream {
                source: "scheduledTask".into(),
                id: "nightly".into()
            }
            .describe(),
            "scheduledTask nightly completes"
        );
    }

    /// File-backed boot benchmark, excluded from normal tests. Fixture creation,
    /// database open and runtime teardown are outside the measured boot path.
    /// Run with `cargo test -p cognia-jobs --release benchmark_monitor_boot -- --ignored --nocapture`.
    #[test]
    #[ignore = "manual release benchmark with 100,000 historical monitors"]
    fn benchmark_monitor_boot() {
        for historical in [0, 16, 100_000] {
            let dir = TempDir::new().unwrap();
            let path = dir.path().join("jobs.sqlite");
            drop(JobStore::new(path.clone()).unwrap());
            let mut conn = rusqlite::Connection::open(&path).unwrap();
            let transaction = conn.transaction().unwrap();
            let condition = serde_json::to_string(&MonitorCondition::Upstream {
                source: "benchmark".into(),
                id: "completion".into(),
            })
            .unwrap();
            {
                let mut insert = transaction
                    .prepare("INSERT INTO monitors (id, condition_json, owner_kind, status, created_at_ms) VALUES (?1, ?2, 'app', ?3, ?4)")
                    .unwrap();
                for row in 0..historical {
                    insert
                        .execute(rusqlite::params![
                            format!("history-{row}"),
                            condition,
                            "fired",
                            row
                        ])
                        .unwrap();
                }
                let waiting = if historical == 0 { 0 } else { 8 };
                for row in 0..waiting {
                    insert
                        .execute(rusqlite::params![
                            format!("waiting-{row}"),
                            condition,
                            "waiting",
                            historical + row
                        ])
                        .unwrap();
                }
            }
            transaction.commit().unwrap();
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
                .unwrap();
            drop(conn);

            // One warmup plus twelve samples; each sample recreates the process
            // owners and shuts down all evaluator tasks before the next sample.
            for sample in 0..13 {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap();
                let store = Arc::new(JobStore::new(path.clone()).unwrap());
                let supervisor = Arc::new(JobSupervisor::new(
                    Arc::clone(&store),
                    dir.path().join("logs"),
                ));
                let registry = Arc::new(MonitorRegistry::new(store, supervisor));
                let (elapsed, resumed) = runtime.block_on(async {
                    let started = std::time::Instant::now();
                    let resumed = registry.reconcile_on_boot().unwrap();
                    (started.elapsed(), resumed)
                });
                assert_eq!(resumed.len(), if historical == 0 { 0 } else { 8 });
                if sample > 0 {
                    println!(
                        "monitor_boot_csv,{historical},{sample},{}",
                        elapsed.as_nanos()
                    );
                }
                drop(runtime);
            }
        }
    }

    fn upstream(id: &str) -> MonitorCondition {
        MonitorCondition::Upstream {
            source: "test".into(),
            id: id.into(),
        }
    }

    fn agent_delivery(session_id: &str) -> Option<MonitorDelivery> {
        Some(MonitorDelivery {
            session_id: session_id.into(),
            run_id: Some("execution:agent:run".into()),
            state: MonitorDeliveryState::Inline,
            claimed_by: None,
        })
    }

    fn state_of(reg: &MonitorRegistry, id: &str) -> Option<MonitorDeliveryState> {
        reg.get(id)
            .unwrap()
            .and_then(|record| record.delivery)
            .map(|delivery| delivery.state)
    }

    #[tokio::test]
    async fn an_agent_monitor_starts_pending_whatever_the_caller_asked() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let mon = reg
            .register_delivered(
                upstream("a"),
                session("s1"),
                None,
                None,
                agent_delivery("s1"),
            )
            .unwrap();
        assert_eq!(state_of(&reg, &mon.id), Some(MonitorDeliveryState::Pending));
        let listed = reg.list(Some(&session("s1"))).unwrap();
        assert_eq!(
            listed[0]
                .delivery
                .as_ref()
                .map(|delivery| delivery.session_id.as_str()),
            Some("s1")
        );
    }

    /// What the listeners were told of each settled monitor.
    fn told(reg: &MonitorRegistry) -> Arc<Mutex<Vec<Option<MonitorDeliveryState>>>> {
        let told = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&told);
        reg.on_fired(Arc::new(move |record| {
            sink.lock()
                .push(record.delivery.map(|delivery| delivery.state))
        }));
        told
    }

    /// ADR-0249 §5: an outcome that a blocking `Monitor` call returned, and that
    /// the agent process confirmed, is delivered by no consumer.
    #[tokio::test]
    async fn a_monitor_that_settles_during_the_agents_wait_is_delivered_inline() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let mon = reg
            .register_delivered(
                upstream("b"),
                session("s1"),
                None,
                None,
                agent_delivery("s1"),
            )
            .unwrap();
        let told = told(&reg);
        let waiter = {
            let reg = Arc::clone(&reg);
            let id = mon.id.clone();
            tokio::spawn(async move { reg.wait_inline(&id, Duration::from_secs(5)).await })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(reg.signal_upstream("test", "b"), 1);
        let returned = waiter.await.unwrap().unwrap();
        assert_eq!(returned.status, MonitorStatus::Fired);
        assert_eq!(state_of(&reg, &mon.id), Some(MonitorDeliveryState::Sent));
        assert!(reg.settlements(None).unwrap().is_empty());
        // Whether a consumer has to deliver it is not known yet.
        assert!(reg.claim_delivery(&mon.id, "window").is_err());

        reg.confirm_answer(&mon.id).unwrap();
        reg.confirm_answer(&mon.id).unwrap();
        assert_eq!(state_of(&reg, &mon.id), Some(MonitorDeliveryState::Inline));
        assert!(!reg.claim_delivery(&mon.id, "window").unwrap());
        // The events already say so: a consumer never queues it.
        assert_eq!(
            *told.lock(),
            [
                Some(MonitorDeliveryState::Sent),
                Some(MonitorDeliveryState::Inline)
            ]
        );
    }

    #[tokio::test]
    async fn an_outcome_the_agent_process_never_confirmed_is_delivered_after_all() {
        let dir = TempDir::new().unwrap();
        let (_sup, mut reg) = setup(&dir);
        Arc::get_mut(&mut reg).unwrap().answer_timeout = Duration::from_millis(100);
        let mon = reg
            .register_delivered(
                upstream("lost"),
                session("s1"),
                None,
                None,
                agent_delivery("s1"),
            )
            .unwrap();
        let told = told(&reg);
        reg.signal_upstream("test", "lost");
        reg.wait_inline(&mon.id, Duration::from_secs(1))
            .await
            .unwrap();
        assert_eq!(state_of(&reg, &mon.id), Some(MonitorDeliveryState::Sent));

        for _ in 0..200 {
            if told.lock().len() == 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(*told.lock(), [Some(MonitorDeliveryState::Pending); 2]);
        assert_eq!(reg.settlements(None).unwrap().len(), 1);
        assert!(reg.claim_delivery(&mon.id, "window").unwrap());
        // A confirmation that comes too late changes nothing.
        reg.confirm_answer(&mon.id).unwrap();
        assert_eq!(state_of(&reg, &mon.id), Some(MonitorDeliveryState::Pending));
    }

    #[tokio::test]
    async fn a_wait_that_was_dropped_or_outlived_its_host_owes_the_outcome_again() {
        let dir = TempDir::new().unwrap();
        let (sup, reg) = setup(&dir);
        let register = |id: &str| {
            reg.register_delivered(
                upstream(id),
                session("s1"),
                None,
                None,
                agent_delivery("s1"),
            )
            .unwrap()
        };
        let dropped = register("dropped");
        {
            let wait = reg.wait_inline(&dropped.id, Duration::from_secs(5));
            tokio::pin!(wait);
            assert!(poll_once(wait.as_mut()).await.is_none());
            reg.signal_upstream("test", "dropped");
            assert_eq!(
                state_of(&reg, &dropped.id),
                Some(MonitorDeliveryState::Sent)
            );
        }
        assert_eq!(
            state_of(&reg, &dropped.id),
            Some(MonitorDeliveryState::Pending)
        );

        let sent = register("sent");
        reg.signal_upstream("test", "sent");
        reg.wait_inline(&sent.id, Duration::from_secs(1))
            .await
            .unwrap();
        assert_eq!(reg.settlements(None).unwrap().len(), 1);
        let next = Arc::new(MonitorRegistry::new(Arc::clone(&reg.store), sup));
        next.reconcile_on_boot().unwrap();
        assert_eq!(next.settlements(None).unwrap().len(), 2);
    }

    /// Poll `future` once. `None` while it is pending.
    async fn poll_once<F: std::future::Future>(
        mut future: std::pin::Pin<&mut F>,
    ) -> Option<F::Output> {
        std::future::poll_fn(|context| {
            std::task::Poll::Ready(match future.as_mut().poll(context) {
                std::task::Poll::Ready(output) => Some(output),
                std::task::Poll::Pending => None,
            })
        })
        .await
    }

    #[tokio::test]
    async fn two_watches_at_once_cannot_both_take_the_last_place() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let start = Arc::new(std::sync::Barrier::new(MAX_MONITORS_GLOBAL + 8));
        let runtime = tokio::runtime::Handle::current();
        let threads: Vec<_> = (0..MAX_MONITORS_GLOBAL + 8)
            .map(|n| {
                let (reg, start, runtime) = (Arc::clone(&reg), Arc::clone(&start), runtime.clone());
                std::thread::spawn(move || {
                    let _entered = runtime.enter();
                    start.wait();
                    reg.register(upstream(&n.to_string()), session("s1"), None, None)
                        .is_ok()
                })
            })
            .collect();
        let taken = threads
            .into_iter()
            .filter(|_| true)
            .map(|thread| thread.join().unwrap())
            .filter(|taken| *taken)
            .count();
        assert_eq!(taken, MAX_MONITORS_GLOBAL);
    }

    #[tokio::test]
    async fn asking_again_for_the_same_monitor_registers_no_second_one() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let ask = |owner: &str, key: &str| {
            let owner = JobOwner::ScheduledTask {
                task_id: owner.into(),
            };
            reg.register_keyed(upstream("c"), owner, None, None, None, Some(key.into()))
                .unwrap()
        };
        let first = ask("nightly", "slot-1");
        assert_eq!(ask("nightly", "slot-1").id, first.id);
        assert_ne!(ask("nightly", "slot-2").id, first.id);
        assert_ne!(ask("weekly", "slot-1").id, first.id);
        reg.signal_upstream("test", "c");
        let known = ask("nightly", "slot-1");
        assert_eq!((known.id, known.status), (first.id, MonitorStatus::Fired));
        assert_eq!(reg.list(None).unwrap().len(), 3);

        // The keys go with the monitors when the history drops them.
        let later = now_ms() + HISTORY_AGE.as_millis() as i64 + 60_000;
        assert_eq!(reg.prune_history(later).unwrap(), 3);
        assert_eq!(ask("nightly", "slot-1").status, MonitorStatus::Waiting);
    }

    #[tokio::test]
    async fn a_monitor_that_settles_after_the_wait_gave_up_is_delivered_async() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let mon = reg
            .register_delivered(
                upstream("c"),
                session("s1"),
                None,
                None,
                agent_delivery("s1"),
            )
            .unwrap();
        let still = reg
            .wait_inline(&mon.id, Duration::from_millis(20))
            .await
            .unwrap();
        assert_eq!(still.status, MonitorStatus::Waiting);
        reg.signal_upstream("test", "c");
        assert_eq!(state_of(&reg, &mon.id), Some(MonitorDeliveryState::Pending));
        let settled = reg.settlements(None).unwrap();
        assert_eq!(settled.len(), 1);
        assert_eq!(settled[0].id, mon.id);
    }

    /// Settled between two of the agent's waits: the next wait returns it, so
    /// it is that wait's inline result.
    #[tokio::test]
    async fn a_monitor_settled_between_two_waits_is_claimed_by_the_next_one() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let mon = reg
            .register_delivered(
                upstream("d"),
                session("s1"),
                None,
                None,
                agent_delivery("s1"),
            )
            .unwrap();
        reg.signal_upstream("test", "d");
        assert_eq!(state_of(&reg, &mon.id), Some(MonitorDeliveryState::Pending));
        let returned = reg
            .wait_inline(&mon.id, Duration::from_millis(20))
            .await
            .unwrap();
        assert_eq!(returned.status, MonitorStatus::Fired);
        assert_eq!(
            returned.delivery.map(|delivery| delivery.state),
            Some(MonitorDeliveryState::Sent)
        );
        reg.confirm_answer(&mon.id).unwrap();
        assert_eq!(state_of(&reg, &mon.id), Some(MonitorDeliveryState::Inline));
    }

    #[tokio::test]
    async fn a_settled_monitors_delivery_goes_to_one_consumer_and_never_after_inline() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        let watched = reg
            .register_delivered(
                upstream("c"),
                session("s1"),
                None,
                None,
                agent_delivery("s1"),
            )
            .unwrap();
        assert!(
            !reg.claim_delivery(&watched.id, "brain").unwrap(),
            "still waiting"
        );
        reg.signal_upstream("test", "c");
        assert!(reg.claim_delivery(&watched.id, "brain").unwrap());
        assert!(!reg.claim_delivery(&watched.id, "window").unwrap());
        assert!(reg.claim_delivery(&watched.id, "brain").unwrap());
        let delivery = reg.get(&watched.id).unwrap().unwrap().delivery.unwrap();
        assert_eq!(delivery.claimed_by.as_deref(), Some("brain"));
        // A claimed delivery is not taken back by a wait that returns it too.
        let late = reg
            .wait_inline(&watched.id, Duration::from_millis(20))
            .await
            .unwrap();
        assert_eq!(late.status, MonitorStatus::Fired);
        reg.confirm_answer(&watched.id).unwrap();
        assert!(reg.claim_delivery(&watched.id, "brain").unwrap());
        assert_eq!(
            state_of(&reg, &watched.id),
            Some(MonitorDeliveryState::Pending)
        );

        // An outcome the blocking call returned inline is nobody's to deliver.
        let inline = reg
            .register_delivered(
                upstream("d"),
                session("s1"),
                None,
                None,
                agent_delivery("s1"),
            )
            .unwrap();
        reg.signal_upstream("test", "d");
        reg.confirm_answer(&inline.id).unwrap();
        assert!(!reg.claim_delivery(&inline.id, "brain").unwrap());
    }

    #[tokio::test]
    async fn settlements_leave_out_waiting_and_unattributed_monitors() {
        let dir = TempDir::new().unwrap();
        let (_sup, reg) = setup(&dir);
        reg.register_delivered(
            upstream("e"),
            session("s1"),
            None,
            None,
            agent_delivery("s1"),
        )
        .unwrap();
        let plain = reg
            .register(upstream("f"), session("s1"), None, None)
            .unwrap();
        reg.signal_upstream("test", "f");
        assert!(reg.get(&plain.id).unwrap().unwrap().status.is_terminal());
        assert!(reg.settlements(None).unwrap().is_empty());
    }
}
