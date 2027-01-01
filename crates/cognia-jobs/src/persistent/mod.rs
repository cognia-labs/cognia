//! Persistent processes: long-lived local processes that the Host owns
//! (ADR-0277).
//!
//! A layer above [`JobSupervisor`]. The supervisor starts and stops the process
//! group and finds it again after a restart. This layer adds what a server
//! needs: one instance per scope, ports, readiness, health, and the handover to
//! the next app.
//!
//! It knows an opaque owner and a resolved command. What a declaration means,
//! who may start it and what the user agreed to is decided by the caller.
//!
//! # Rules
//!
//! - `ready` is this layer's own finding, never the word of the process or its
//!   owner.
//! - Nothing is restarted. The one exception is a start whose port another
//!   program took in between, which is tried again with another port.
//! - Every change of a record goes through [`PersistentProcesses::apply`], which
//!   raises the revision, stores the record and reports it. A record that could
//!   not be stored says so and is stored later. A start and a handover are only
//!   valid once they are stored: without that the next Host would not know the
//!   process.
//! - A process whose end could not be proven keeps its place, is looked at until
//!   it is gone, and can be stopped again, also after a restart of the Host.
//! - Lock order: the instance's `lock`, then `admission`. No other lock is held
//!   across an await.

mod checks;
#[cfg(unix)]
mod handover;
mod ports;
mod removal;
pub(crate) mod store;
pub mod types;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use cognia_net::listeners::{Listener, ListenerError};
use parking_lot::Mutex;
use tokio::sync::Notify;

use self::checks::{GroupListeners, OutputScan};
use self::ports::Taken;
pub use self::removal::{RootHold, RunningProcess, StillRunning};
pub use self::store::ProcessApproval;
pub use self::types::{
    Exposure, InstanceKey, OutputQuery, OutputStream, PersistentError, PersistentResult, PortBlock,
    PortRequest, ProcessOutput, ProcessReason, ProcessRecord, ProcessRefusal, ProcessRules,
    ProcessScope, ProcessState, ReadyCheck, StartPlan, Stdin, StopSignal, Template,
};
use crate::identity;
use crate::limits::{next_poll_interval, next_save_retry, MAX_LOG_BYTES_PER_JOB};
use crate::pipes::JobPipes;
use crate::store::JobStore;
use crate::supervisor::{self, JobSupervisor, StopPolicy};
use crate::types::{now_ms, JobError, JobOwner, JobRecord, JobStatus, SpawnJobRequest};

/// Instances of one owner that run at once.
pub const MAX_PROCESSES_PER_OWNER: usize = 4;
/// Instances on this host that run at once.
pub const MAX_PROCESSES_GLOBAL: usize = 8;
/// How long a released process waits for the next Host.
pub const HANDOVER_DEADLINE: Duration = Duration::from_secs(10 * 60);
/// Pause between two looks of the watcher that waits with them.
#[cfg(unix)]
const WATCHER_PAUSE: Duration = Duration::from_secs(5);
/// Most output one read returns.
pub const MAX_READ_BYTES: usize = 256 * 1024;
/// Longest time that one read waits for output.
pub const MAX_READ_WAIT: Duration = Duration::from_secs(30);
/// Most input that one write takes.
pub const MAX_WRITE_BYTES: usize = 1024 * 1024;
/// How often a waiting reader looks again. Nothing reports what a process
/// writes into its log itself.
const OUTPUT_POLL: Duration = Duration::from_millis(250);

/// Ports that may be lost to other programs in one start.
const MAX_PORT_LOSSES: usize = 2;
/// Failed checks in a row that make an instance unhealthy.
const FAILURES_UNTIL_UNHEALTHY: u32 = 3;

#[derive(Debug, Clone, Copy)]
struct Timing {
    /// Pause between two looks at a starting process.
    starting: Duration,
    /// Pause between two looks at a process that is up: its end, its log size.
    running: Duration,
    /// Pause between two health checks.
    check: Duration,
    /// Pause between two lookups of its sockets.
    lookup: Duration,
    /// How long one check may take.
    timeout: Duration,
    /// A longer gap than this means the machine slept.
    sleep_gap: Duration,
    /// Size at which the current log segment is cut.
    log_segment: u64,
    /// Output between two looks that stops the process.
    log_flood: u64,
    /// First pause before a record that could not be stored is stored again.
    save_retry: Duration,
    /// First pause between two looks at a process whose stop is unconfirmed.
    leftover: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            starting: Duration::from_millis(500),
            running: Duration::from_secs(1),
            check: Duration::from_secs(10),
            lookup: Duration::from_secs(60),
            timeout: Duration::from_secs(2),
            sleep_gap: Duration::from_secs(30),
            log_segment: MAX_LOG_BYTES_PER_JOB / 2,
            log_flood: MAX_LOG_BYTES_PER_JOB,
            save_retry: crate::limits::SAVE_RETRY_MIN,
            leftover: crate::limits::MIN_POLL_INTERVAL,
        }
    }
}

/// Called with every change of an instance.
pub type ChangeListener = Arc<dyn Fn(ProcessRecord) + Send + Sync>;

/// A process that is given up for the next Host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleasedProcess {
    pub instance_id: String,
    pub job_id: String,
    pub pid: u32,
    /// When the process started, in seconds since the Unix epoch. With the pid
    /// it names one process.
    pub process_started_at: u64,
}

struct Instance {
    /// Start, stop and retry of this instance exclude each other.
    lock: tokio::sync::Mutex<()>,
    record: Mutex<Option<ProcessRecord>>,
    /// Needed to try again with another port. Dropped once the process is up,
    /// because its environment may hold secrets.
    attempt: Mutex<Option<Attempt>>,
    /// Woken when the job ends.
    ended: Notify,
    /// Keeps a reader from seeing the log cut and the offset not yet moved.
    reading: Mutex<()>,
    /// Of the latest start, when the process has an open input.
    pipes: Mutex<Option<Arc<JobPipes>>>,
    /// Given up for the next Host: nothing here touches the process any more.
    released: AtomicBool,
    /// A task tries to store the record again.
    saving: AtomicBool,
    /// A task looks whether a process with an unconfirmed stop is gone.
    following: AtomicBool,
}

#[derive(Clone)]
struct Attempt {
    plan: StartPlan,
    lost: BTreeSet<u16>,
}

impl Instance {
    fn new(record: Option<ProcessRecord>) -> Self {
        Self {
            lock: tokio::sync::Mutex::new(()),
            record: Mutex::new(record),
            attempt: Mutex::new(None),
            ended: Notify::new(),
            reading: Mutex::new(()),
            pipes: Mutex::new(None),
            released: AtomicBool::new(false),
            saving: AtomicBool::new(false),
            following: AtomicBool::new(false),
        }
    }

    fn record(&self) -> Option<ProcessRecord> {
        self.record.lock().clone()
    }

    /// The record while `job_id` still is what this instance runs and nobody is
    /// stopping it.
    fn watched(&self, job_id: &str) -> Option<ProcessRecord> {
        if self.released.load(Ordering::SeqCst) {
            return None;
        }
        self.record()
            .filter(|record| record.state.is_watched() && record.job_id.as_deref() == Some(job_id))
    }
}

/// What a look at a process led to.
enum Step {
    /// Nothing that ends the watch.
    Go,
    /// The process broke a rule or its time is up.
    Fail(ProcessReason, String),
    /// Another program holds this port.
    PortLost(u16, String),
}

/// What one watch remembers between two looks.
struct Watch {
    since: Instant,
    scan: Option<OutputScan>,
    checked: Option<Instant>,
    looked_up: Option<Instant>,
    failures: u32,
    seen_at: SystemTime,
    log_len: u64,
    waiting_for: String,
}

impl Watch {
    fn new() -> Self {
        Self {
            since: Instant::now(),
            scan: None,
            checked: None,
            looked_up: None,
            failures: 0,
            seen_at: SystemTime::now(),
            log_len: 0,
            waiting_for: String::new(),
        }
    }
}

pub struct PersistentProcesses {
    this: std::sync::Weak<Self>,
    jobs: Arc<JobSupervisor>,
    store: Arc<JobStore>,
    instances: Mutex<HashMap<InstanceKey, Arc<Instance>>>,
    /// Counting and port assignment happen for one start at a time.
    admission: tokio::sync::Mutex<()>,
    /// Directories that are about to go away. Nothing starts in or below them.
    held_roots: Mutex<Vec<PathBuf>>,
    listeners: Mutex<Vec<ChangeListener>>,
    /// Set once the records of an earlier Host are up to date. A start waits
    /// for it, or it would find what a crash left behind and call it running.
    reconciled: tokio::sync::watch::Sender<bool>,
    closing: AtomicBool,
    timing: Timing,
}

impl PersistentProcesses {
    /// `jobs` and `store` must belong together. Starts wait until
    /// [`Self::reconcile_on_boot`] has run.
    pub fn new(jobs: Arc<JobSupervisor>, store: Arc<JobStore>) -> crate::types::Result<Arc<Self>> {
        Self::with_timing(jobs, store, Timing::default())
    }

    fn with_timing(
        jobs: Arc<JobSupervisor>,
        store: Arc<JobStore>,
        timing: Timing,
    ) -> crate::types::Result<Arc<Self>> {
        let instances = store
            .list_processes()?
            .into_iter()
            .map(|record| (record.key.clone(), Arc::new(Instance::new(Some(record)))))
            .collect();
        let this = Arc::new_cyclic(|this| Self {
            this: this.clone(),
            jobs: Arc::clone(&jobs),
            store,
            instances: Mutex::new(instances),
            admission: tokio::sync::Mutex::new(()),
            held_roots: Mutex::new(Vec::new()),
            listeners: Mutex::new(Vec::new()),
            reconciled: tokio::sync::watch::Sender::new(false),
            closing: AtomicBool::new(false),
            timing,
        });
        let weak = Arc::downgrade(&this);
        jobs.on_exit(Arc::new(move |exit| {
            if let (Some(this), JobOwner::PersistentProcess { instance_id }) =
                (weak.upgrade(), &exit.owner)
            {
                if let Some(instance) = this.instance(instance_id) {
                    instance.ended.notify_one();
                }
            }
        }));
        Ok(this)
    }

    /// Whether this system can run persistent processes. Without process groups
    /// nobody can tell whose socket a port is.
    pub fn supported() -> bool {
        cfg!(unix)
    }

    pub fn on_change(&self, listener: ChangeListener) {
        self.listeners.lock().push(listener);
    }

    /// The store that also holds the approvals.
    pub fn store(&self) -> &JobStore {
        &self.store
    }

    fn instance(&self, instance_id: &str) -> Option<Arc<Instance>> {
        self.instances
            .lock()
            .values()
            .find(|instance| {
                instance
                    .record
                    .lock()
                    .as_ref()
                    .is_some_and(|record| record.instance_id == instance_id)
            })
            .cloned()
    }

    fn all(&self) -> Vec<Arc<Instance>> {
        self.instances.lock().values().cloned().collect()
    }

    pub fn get(&self, instance_id: &str) -> Option<ProcessRecord> {
        self.instance(instance_id)
            .and_then(|instance| instance.record())
    }

    /// Every instance, the newest start first.
    pub fn list(&self) -> Vec<ProcessRecord> {
        let mut records: Vec<ProcessRecord> = self
            .all()
            .iter()
            .filter_map(|instance| instance.record())
            .collect();
        records.sort_by(|a, b| {
            b.started_at
                .cmp(&a.started_at)
                .then_with(|| a.instance_id.cmp(&b.instance_id))
        });
        records
    }

    /// Change a record, store it and report it.
    fn apply(
        &self,
        instance: &Instance,
        change: impl FnOnce(&mut ProcessRecord),
    ) -> Option<ProcessRecord> {
        let changed = {
            let mut slot = instance.record.lock();
            let record = slot.as_mut()?;
            change(record);
            record.revision += 1;
            record.clone()
        };
        Some(self.report(instance, changed))
    }

    /// As [`Self::apply`], unless the watched process is no longer `job_id`.
    fn apply_watched(
        &self,
        instance: &Instance,
        job_id: &str,
        change: impl FnOnce(&mut ProcessRecord),
    ) -> bool {
        let changed = {
            let mut slot = instance.record.lock();
            match slot.as_mut() {
                Some(record)
                    if record.state.is_watched() && record.job_id.as_deref() == Some(job_id) =>
                {
                    change(record);
                    record.revision += 1;
                    record.clone()
                }
                _ => return false,
            }
        };
        self.report(instance, changed);
        true
    }

    /// Store a change and tell the listeners. Returns the record with what
    /// became of that.
    fn report(&self, instance: &Instance, mut record: ProcessRecord) -> ProcessRecord {
        let saved = self.store.save_process(&record);
        record.unsaved = saved.is_err();
        if let Some(current) = instance.record.lock().as_mut() {
            if current.revision == record.revision {
                current.unsaved = record.unsaved;
            }
        }
        if let Err(error) = saved {
            log::error!(
                "persistent processes: {} could not be stored: {error}",
                record.instance_id
            );
            self.save_later(&record.key);
        }
        self.tell(&record);
        record
    }

    fn tell(&self, record: &ProcessRecord) {
        let listeners = self.listeners.lock().clone();
        for listener in listeners {
            listener(record.clone());
        }
    }

    /// Store the record of `key` until that works.
    fn save_later(&self, key: &InstanceKey) {
        let instance = self.instances.lock().get(key).cloned();
        let (Some(this), Some(instance)) = (self.this.upgrade(), instance) else {
            return;
        };
        if instance.saving.swap(true, Ordering::SeqCst) {
            return;
        }
        tokio::spawn(async move {
            let mut pause = this.timing.save_retry;
            loop {
                tokio::time::sleep(pause).await;
                pause = next_save_retry(pause);
                let stored = {
                    // Held while storing, so that no newer change comes between.
                    let mut slot = instance.record.lock();
                    let Some(record) = slot.as_mut().filter(|record| record.unsaved) else {
                        instance.saving.store(false, Ordering::SeqCst);
                        return;
                    };
                    let mut next = record.clone();
                    next.revision += 1;
                    next.unsaved = false;
                    match this.store.save_process(&next) {
                        Ok(()) => {
                            *record = next.clone();
                            instance.saving.store(false, Ordering::SeqCst);
                            next
                        }
                        Err(_) => continue,
                    }
                };
                this.tell(&stored);
                return;
            }
        });
    }

    // -----------------------------------------------------------------------
    // Start
    // -----------------------------------------------------------------------

    /// Start an instance, or return the one that runs already. Returns once the
    /// process exists: a first build may take minutes, and the caller follows it
    /// through [`Self::on_change`].
    ///
    /// `Err` means that nothing was recorded. A start that failed later returns
    /// a record with the state `failed` and its reason.
    pub async fn start(self: &Arc<Self>, plan: StartPlan) -> PersistentResult<ProcessRecord> {
        if !Self::supported() {
            return Err(ProcessRefusal::new(
                ProcessReason::NotSupported,
                "this system cannot run persistent processes",
            )
            .into());
        }
        // The sender lives in `self`, so this cannot fail.
        let _ = self.reconciled.subscribe().wait_for(|done| *done).await;
        let instance = Arc::clone(
            self.instances
                .lock()
                .entry(plan.key.clone())
                .or_insert_with(|| Arc::new(Instance::new(None))),
        );
        // Waits for a stop that is under way.
        let _guard = instance.lock.lock().await;
        let earlier = instance.record();
        if let Some(record) = &earlier {
            if record.state.is_live() {
                if record.declaration_digest == plan.declaration_digest
                    && record.options_digest == plan.options_digest
                {
                    return Ok(record.clone());
                }
                return Err(ProcessRefusal::new(
                    ProcessReason::RunningWithOtherOptions,
                    format!("{} runs with other options", record.label),
                )
                .into());
            }
            if self.is_leftover(record) {
                return Err(ProcessRefusal::new(
                    ProcessReason::StopUnconfirmed,
                    record.detail.clone().unwrap_or_default(),
                )
                .into());
            }
        }
        let started = self
            .admit(&instance, &plan, earlier.as_ref(), BTreeSet::new())
            .await?;
        if started.state != ProcessState::Starting {
            return Ok(started);
        }
        *instance.attempt.lock() = Some(Attempt {
            plan,
            lost: BTreeSet::new(),
        });
        self.launch(&instance).await
    }

    /// Whether something of this instance runs, or may still run.
    fn occupies(&self, record: &ProcessRecord) -> bool {
        record.state.is_live() || self.is_leftover(record)
    }

    /// An ended instance whose process may still run.
    fn is_leftover(&self, record: &ProcessRecord) -> bool {
        is_unconfirmed(record) && self.leftover_running(record) != Some(false)
    }

    /// Whether anything still runs of a process whose stop is unconfirmed. Holds
    /// its group again if an earlier Host held it. `None` when that cannot be
    /// told.
    fn leftover_running(&self, record: &ProcessRecord) -> Option<bool> {
        let job_id = record.job_id.as_deref()?;
        #[cfg(unix)]
        return self.jobs.regain_group(
            job_id,
            record.pid,
            record.ended_at,
            supervisor::persistent_group(&record.instance_id),
        );
        #[cfg(not(unix))]
        self.jobs.process_group_running(job_id)
    }

    /// Look at a process whose stop is unconfirmed until it is gone.
    fn follow_leftover(&self, key: &InstanceKey) {
        let instance = self.instances.lock().get(key).cloned();
        let (Some(this), Some(instance)) = (self.this.upgrade(), instance) else {
            return;
        };
        if instance.following.swap(true, Ordering::SeqCst) {
            return;
        }
        tokio::spawn(async move {
            let mut pause = this.timing.leftover;
            loop {
                tokio::time::sleep(pause).await;
                pause = next_poll_interval(pause);
                // Waits for a stop or a start that is under way.
                let _guard = instance.lock.lock().await;
                let left = instance.record().filter(is_unconfirmed);
                if left.is_some_and(|record| this.is_leftover(&record)) {
                    continue;
                }
                instance.following.store(false, Ordering::SeqCst);
                this.confirm_ended(&instance).await;
                return;
            }
        });
    }

    /// Clear up an unconfirmed stop whose process turned out to be gone. The
    /// caller holds the instance lock.
    async fn confirm_ended(&self, instance: &Arc<Instance>) {
        if instance
            .record()
            .is_some_and(|record| is_unconfirmed(&record))
        {
            self.set_ended(instance, ProcessState::Stopped, None, None, None)
                .await;
        }
    }

    /// Check the limits, assign the ports and record the start.
    async fn admit(
        &self,
        instance: &Instance,
        plan: &StartPlan,
        earlier: Option<&ProcessRecord>,
        lost: BTreeSet<u16>,
    ) -> PersistentResult<ProcessRecord> {
        let _admission = self.admission.lock().await;
        if self.closing.load(Ordering::SeqCst) {
            return Err(
                ProcessRefusal::new(ProcessReason::Interrupted, "the app is closing").into(),
            );
        }
        let others: Vec<ProcessRecord> = self
            .list()
            .into_iter()
            .filter(|record| record.key != plan.key)
            .collect();
        let live: Vec<&ProcessRecord> = others
            .iter()
            .filter(|record| self.occupies(record))
            .collect();
        let of_owner = live
            .iter()
            .filter(|record| {
                record.key.owner_id == plan.key.owner_id
                    && record.key.account_id == plan.key.account_id
            })
            .count();
        if of_owner >= MAX_PROCESSES_PER_OWNER || live.len() >= MAX_PROCESSES_GLOBAL {
            return Err(ProcessRefusal::new(
                ProcessReason::LimitReached,
                format!(
                    "at most {MAX_PROCESSES_PER_OWNER} processes per plugin and \
                     {MAX_PROCESSES_GLOBAL} in total run at once"
                ),
            )
            .into());
        }
        let taken = Taken {
            live: live
                .iter()
                .flat_map(|record| record.ports.values().copied())
                .collect(),
            reserved: others
                .iter()
                .filter(|record| record.key.root == plan.key.root)
                .flat_map(|record| record.ports.values().copied())
                .collect(),
        };
        let kept = earlier
            .map(|record| record.ports.clone())
            .unwrap_or_default();
        let assigned = ports::assign(
            &plan.ports,
            plan.rules.exposure,
            &kept,
            plan.port_block,
            &taken,
            &lost,
        )
        .await;
        let (state, reason, detail, ports) = match assigned {
            Ok(ports) => (ProcessState::Starting, None, None, ports),
            Err(refusal) => (
                ProcessState::Failed,
                Some(refusal.reason),
                Some(refusal.detail),
                kept,
            ),
        };
        let now = now_ms();
        let record = ProcessRecord {
            instance_id: earlier
                .map(|record| record.instance_id.clone())
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            key: plan.key.clone(),
            label: plan.label.clone(),
            command: command_line(plan, &ports),
            cwd: plan.cwd.to_string_lossy().into_owned(),
            declaration_digest: plan.declaration_digest.clone(),
            options_digest: plan.options_digest.clone(),
            options: plan.options.clone(),
            state,
            reason,
            detail,
            ports,
            rules: plan.rules.clone(),
            job_id: earlier.and_then(|record| record.job_id.clone()),
            pid: None,
            started_at: now,
            ready_at: None,
            ended_at: (state == ProcessState::Failed).then_some(now),
            exit_code: None,
            output_offset: earlier.map_or(0, |record| record.output_offset),
            released_until: None,
            revision: earlier.map_or(1, |record| record.revision + 1),
            unsaved: false,
        };
        {
            let held = self.held_roots.lock();
            Self::refuse_held(&held, &plan.key.root)?;
            // Stored before anything starts, so that a crash in between leaves
            // a process whose instance is known.
            self.store.save_process(&record)?;
            *instance.record.lock() = Some(record.clone());
        }
        self.tell(&record);
        Ok(record)
    }

    /// Start the process that was admitted. The caller holds the instance lock.
    async fn launch(self: &Arc<Self>, instance: &Arc<Instance>) -> PersistentResult<ProcessRecord> {
        let (Some(record), Some(attempt)) = (instance.record(), instance.attempt.lock().clone())
        else {
            return Err(PersistentError::NotFound("unrecorded start".into()));
        };
        let earlier_job = record.job_id.clone();
        let pipes = (record.rules.stdin == Stdin::Open).then(|| Arc::new(JobPipes::new()));
        match self.spawn(&record, &attempt.plan, pipes.clone()).await {
            Ok(job) => {
                let job_id = job.id.clone();
                *instance.pipes.lock() = pipes;
                let started = self
                    .apply(instance, |record| {
                        record.job_id = Some(job.id);
                        record.pid = job.pid;
                        record.started_at = job.started_at_ms;
                        record.output_offset = 0;
                    })
                    .unwrap_or(record);
                if let Some(earlier) = earlier_job {
                    if let Err(error) = self.jobs.forget_direct(&earlier) {
                        log::warn!("persistent processes: old output of {earlier} stays: {error}");
                    }
                }
                if started.unsaved {
                    let detail = "the start could not be stored".to_string();
                    let ended = self
                        .stop_locked(instance, ProcessState::Failed, None, Some(detail.clone()))
                        .await;
                    return match ended.filter(is_unconfirmed) {
                        Some(left) => Ok(left),
                        None => Err(JobError::Store(detail).into()),
                    };
                }
                tokio::spawn(Arc::clone(self).watch(Arc::clone(instance), job_id, Watch::new()));
                Ok(started)
            }
            Err((reason, detail)) => {
                *instance.attempt.lock() = None;
                Ok(self
                    .apply(instance, |record| {
                        record.state = ProcessState::Failed;
                        record.reason = Some(reason);
                        record.detail = Some(detail);
                        record.ended_at = Some(now_ms());
                    })
                    .unwrap_or(record))
            }
        }
    }

    async fn spawn(
        &self,
        record: &ProcessRecord,
        plan: &StartPlan,
        pipes: Option<Arc<JobPipes>>,
    ) -> Result<JobRecord, (ProcessReason, String)> {
        if !Path::new(&plan.program).is_file() {
            return Err((
                ProcessReason::ProgramNotFound,
                format!("{} does not exist", plan.program),
            ));
        }
        let render = |template: &Template| {
            template.render(&record.ports).ok_or_else(|| {
                (
                    ProcessReason::ProgramNotFound,
                    "an argument names a port that is not declared".to_string(),
                )
            })
        };
        let args = plan
            .args
            .iter()
            .map(render)
            .collect::<Result<Vec<_>, _>>()?;
        let mut env = BTreeMap::new();
        for (name, value) in &plan.env {
            env.insert(name.clone(), render(value)?);
        }
        // ADR-0277: `PORT` is this process's own first port, not the first port
        // of the directory's block.
        if let Some(port) = plan
            .ports
            .first()
            .and_then(|request| record.ports.get(&request.name))
        {
            env.insert("PORT".into(), port.to_string());
        }
        let request = SpawnJobRequest {
            command: record.command.clone(),
            program: plan.program.clone(),
            args,
            cwd: plan.cwd.clone(),
            env,
            owner: JobOwner::PersistentProcess {
                instance_id: record.instance_id.clone(),
            },
            windows_verbatim_arguments: false,
            label: Some(record.label.clone()),
            start_key: None,
            max_runtime_ms: None,
        };
        self.jobs
            .spawn_direct(
                request,
                stop_policy(&plan.rules),
                supervisor::persistent_group(&record.instance_id),
                pipes,
            )
            .await
            .map_err(|error| match error {
                JobError::LimitReached(detail) => (ProcessReason::LimitReached, detail),
                error => (ProcessReason::ProgramNotFound, error.to_string()),
            })
    }

    // -----------------------------------------------------------------------
    // Watch
    // -----------------------------------------------------------------------

    /// Look after one process until it ends, is stopped or is given up.
    async fn watch(self: Arc<Self>, instance: Arc<Instance>, job_id: String, mut watch: Watch) {
        loop {
            let Some(record) = instance.watched(&job_id) else {
                return;
            };
            let pause = if record.state == ProcessState::Starting {
                self.timing.starting
            } else {
                self.timing.running
            };
            let _ = tokio::time::timeout(pause, instance.ended.notified()).await;
            let Some(record) = instance.watched(&job_id) else {
                return;
            };
            if self.job_ended(&job_id) {
                self.finish(&instance, &job_id).await;
                return;
            }
            let step = match self.look_at_log(&instance, &job_id, &mut watch).await {
                Step::Go if record.state == ProcessState::Starting => {
                    self.look_at_start(&instance, &record, &job_id, &mut watch)
                        .await
                }
                Step::Go => {
                    self.look_at_health(&instance, &record, &job_id, &mut watch)
                        .await
                }
                step => step,
            };
            // Stopping and trying again start another watch, so this one ends.
            match step {
                Step::Go => {}
                // The process ended during the look. That says more than what
                // the look made of it.
                Step::Fail(..) | Step::PortLost(..) if self.job_ended(&job_id) => {
                    self.finish(&instance, &job_id).await;
                    return;
                }
                Step::Fail(reason, detail) => {
                    let _guard = instance.lock.lock().await;
                    if instance.watched(&job_id).is_some() {
                        self.stop_locked(
                            &instance,
                            ProcessState::Failed,
                            Some(reason),
                            Some(detail),
                        )
                        .await;
                    }
                    return;
                }
                Step::PortLost(port, detail) => {
                    let _guard = instance.lock.lock().await;
                    if instance.watched(&job_id).is_some() {
                        self.try_other_port(&instance, port, detail).await;
                    }
                    return;
                }
            }
        }
    }

    fn job_ended(&self, job_id: &str) -> bool {
        match self.store.get(job_id) {
            Ok(Some(job)) => job.status.is_terminal(),
            Ok(None) => true,
            // Not known now. The next look asks again.
            Err(_) => false,
        }
    }

    /// Keep the log within its budget.
    async fn look_at_log(&self, instance: &Arc<Instance>, job_id: &str, watch: &mut Watch) -> Step {
        let len = self.jobs.direct_log_len(job_id);
        let written = len.saturating_sub(watch.log_len);
        watch.log_len = len;
        if written > self.timing.log_flood {
            return Step::Fail(
                ProcessReason::OutputFlood,
                format!("{} MiB of output between two checks", written >> 20),
            );
        }
        if self.cut_log(instance, job_id).await {
            watch.log_len = 0;
            // Stores the moved offset.
            self.apply_watched(instance, job_id, |_| {});
        }
        Step::Go
    }

    /// Cut the log of `job_id` if it is longer than a segment. Whoever is told
    /// so stores the record, which has the moved offset.
    async fn cut_log(&self, instance: &Arc<Instance>, job_id: &str) -> bool {
        if self.jobs.direct_log_len(job_id) <= self.timing.log_segment {
            return false;
        }
        let jobs = Arc::clone(&self.jobs);
        let instance = Arc::clone(instance);
        let id = job_id.to_string();
        let cut = tokio::task::spawn_blocking(move || {
            let _reading = instance.reading.lock();
            let moved = jobs.cut_direct_log(&id)?;
            if let Some(record) = instance.record.lock().as_mut() {
                record.output_offset += moved;
            }
            Ok::<_, JobError>(())
        })
        .await;
        match cut {
            Ok(Ok(())) => return true,
            Ok(Err(error)) => log::warn!("persistent processes: log of {job_id}: {error}"),
            Err(error) => log::warn!("persistent processes: log of {job_id}: {error}"),
        }
        false
    }

    async fn look_at_start(
        &self,
        instance: &Instance,
        record: &ProcessRecord,
        job_id: &str,
        watch: &mut Watch,
    ) -> Step {
        let step = self.readiness(record, job_id, watch).await;
        if let Some(step) = step {
            return step;
        }
        if watch.waiting_for.is_empty() {
            *instance.attempt.lock() = None;
            watch.failures = 0;
            watch.checked = Some(Instant::now());
            watch.looked_up = Some(Instant::now());
            self.apply_watched(instance, job_id, |record| {
                record.state = ProcessState::Ready;
                record.reason = None;
                record.detail = None;
                record.ready_at = Some(now_ms());
            });
            return Step::Go;
        }
        if watch.since.elapsed() >= Duration::from_millis(record.rules.start_timeout_ms) {
            let mut detail = std::mem::take(&mut watch.waiting_for);
            // The usual cause of a port that never answers is worth naming.
            if let Some(found) = self.other_address(record).await {
                detail = format!("{detail}; the process listens on {found}");
            }
            return Step::Fail(ProcessReason::StartTimeout, detail);
        }
        Step::Go
    }

    /// Whether a starting process is up. `None` with an empty
    /// `watch.waiting_for` says yes, with text it says what is missing.
    async fn readiness(
        &self,
        record: &ProcessRecord,
        job_id: &str,
        watch: &mut Watch,
    ) -> Option<Step> {
        let rules = &record.rules;
        watch.waiting_for.clear();
        match &rules.ready {
            ReadyCheck::Alive { after_ms } => {
                if watch.since.elapsed() < Duration::from_millis(*after_ms) {
                    watch.waiting_for = "the process started a moment ago".into();
                    return None;
                }
            }
            ReadyCheck::Output { pattern } => {
                if watch.scan.is_none() {
                    match OutputScan::new(pattern) {
                        Ok(scan) => watch.scan = Some(scan),
                        Err(detail) => return Some(Step::Fail(ProcessReason::CheckFailed, detail)),
                    }
                }
                let found = watch
                    .scan
                    .as_mut()
                    .is_some_and(|scan| scan.found(&self.jobs, job_id));
                if !found {
                    watch.waiting_for = "the output does not show the expected text yet".into();
                    return None;
                }
                // Found once is enough. Its ports may still be on their way.
                watch.scan = OutputScan::new("").ok();
            }
            ReadyCheck::Http { .. } | ReadyCheck::Listen { .. } => {}
        }
        // A cheap look first: the lookup starts another program.
        let required = checks::required_ports(rules, &record.ports);
        for port in &required {
            if !cognia_net::loopback_http::accepts(*port, self.timing.timeout).await {
                watch.waiting_for = format!("nothing answers on 127.0.0.1:{port}");
                return None;
            }
        }
        match self.sockets(record).await {
            Ok(sockets) => {
                if let Some(step) = exposure(record, &sockets) {
                    return Some(step);
                }
                for port in &required {
                    if sockets.owns(*port) {
                        continue;
                    }
                    let holder = sockets
                        .foreign
                        .iter()
                        .find(|listener| listener.port == *port);
                    let detail = format!(
                        "127.0.0.1:{port} belongs to {}",
                        holder.map_or_else(
                            || "a process that cannot be seen".into(),
                            checks::describe
                        )
                    );
                    return Some(if holder.is_some_and(|holder| left_group(holder, record)) {
                        Step::Fail(ProcessReason::ListenerNotOwned, detail)
                    } else {
                        Step::PortLost(*port, detail)
                    });
                }
            }
            Err(ListenerError::ToolUnavailable(tools)) => {
                if !required.is_empty() {
                    return Some(Step::Fail(
                        ProcessReason::ListenerToolMissing,
                        format!("none of these programs could be run: {tools}"),
                    ));
                }
            }
        }
        if let Err(missing) = checks::answers(rules, &record.ports, self.timing.timeout).await {
            watch.waiting_for = missing;
        }
        None
    }

    async fn look_at_health(
        &self,
        instance: &Instance,
        record: &ProcessRecord,
        job_id: &str,
        watch: &mut Watch,
    ) -> Step {
        let now = SystemTime::now();
        let slept = now
            .duration_since(watch.seen_at)
            .is_ok_and(|gap| gap > self.timing.sleep_gap);
        watch.seen_at = now;
        if slept {
            // After a sleep everything is late once. That is not a failure.
            watch.failures = 0;
            watch.checked = Some(Instant::now());
            watch.looked_up = Some(Instant::now());
            return Step::Go;
        }
        let due =
            |last: Option<Instant>, pause: Duration| last.is_none_or(|at| at.elapsed() >= pause);

        let mut problem = None;
        let looks_up = due(watch.looked_up, self.timing.lookup);
        if looks_up {
            watch.looked_up = Some(Instant::now());
            if let Ok(sockets) = self.sockets(record).await {
                if let Some(step) = exposure(record, &sockets) {
                    return step;
                }
                if let Some(foreign) = sockets.foreign.first() {
                    problem = Some((ProcessReason::ListenerNotOwned, checks::describe(foreign)));
                }
            }
        }
        if !looks_up && !due(watch.checked, self.timing.check) {
            return Step::Go;
        }
        watch.checked = Some(Instant::now());
        if record.ports.is_empty() {
            return Step::Go;
        }
        if problem.is_none() {
            problem = checks::answers(&record.rules, &record.ports, self.timing.timeout)
                .await
                .err()
                .map(|detail| (ProcessReason::CheckFailed, detail));
        }
        match problem {
            None => {
                watch.failures = 0;
                if record.state == ProcessState::Unhealthy {
                    self.apply_watched(instance, job_id, |record| {
                        record.state = ProcessState::Ready;
                        record.reason = None;
                        record.detail = None;
                    });
                }
            }
            Some((reason, detail)) => {
                watch.failures += 1;
                if watch.failures >= FAILURES_UNTIL_UNHEALTHY
                    && record.state != ProcessState::Unhealthy
                {
                    self.apply_watched(instance, job_id, |record| {
                        record.state = ProcessState::Unhealthy;
                        record.reason = Some(reason);
                        record.detail = Some(detail);
                    });
                }
            }
        }
        Step::Go
    }

    async fn sockets(&self, record: &ProcessRecord) -> Result<GroupListeners, ListenerError> {
        GroupListeners::of(
            record.pid.unwrap_or_default(),
            &record.ports.values().copied().collect(),
        )
        .await
    }

    /// Where the process listens instead of on its ports.
    async fn other_address(&self, record: &ProcessRecord) -> Option<String> {
        let sockets = self.sockets(record).await.ok()?;
        let found: Vec<String> = sockets.own.iter().map(checks::describe).collect();
        (!found.is_empty()).then(|| found.join(", "))
    }

    // -----------------------------------------------------------------------
    // End
    // -----------------------------------------------------------------------

    /// The process ended without being asked to.
    async fn finish(self: &Arc<Self>, instance: &Arc<Instance>, job_id: &str) {
        let _guard = instance.lock.lock().await;
        let Some(record) = instance.watched(job_id) else {
            return;
        };
        let job = self.store.get(job_id).ok().flatten();
        let exit_code = job.as_ref().and_then(|job| job.exit_code);
        let starting = record.state == ProcessState::Starting;

        // Who holds its port explains a process that ends right after its start.
        let mut holder = None;
        if starting && !record.ports.is_empty() {
            if let Ok(sockets) = self.sockets(&record).await {
                holder = sockets.foreign.into_iter().next();
            }
        }
        // What it started must end with it.
        if self.jobs.process_group_running(job_id) == Some(true) {
            if let Err(error) = self.jobs.stop_direct(job_id).await {
                self.set_unconfirmed(instance, &error.to_string());
                return;
            }
        }
        if job.is_some_and(|job| job.status == JobStatus::Killed) {
            self.set_ended(instance, ProcessState::Stopped, None, None, None)
                .await;
            return;
        }
        if !starting {
            self.set_ended(instance, ProcessState::Exited, None, None, exit_code)
                .await;
            return;
        }
        if let Some(holder) = holder {
            if !left_group(&holder, &record) {
                self.try_other_port(instance, holder.port, checks::describe(&holder))
                    .await;
                return;
            }
            self.set_ended(
                instance,
                ProcessState::Failed,
                Some(ProcessReason::ListenerNotOwned),
                Some(checks::describe(&holder)),
                exit_code,
            )
            .await;
            return;
        }
        // Nothing of this process is left, so a socket on its port is another
        // program's. The lookup above sees only what listens, and on Linux only
        // what belongs to this user.
        let ports = record.ports.values().copied();
        if let Some(port) = ports::held_by_another(ports, record.rules.exposure).await {
            let detail = format!("another program uses port {port}");
            self.try_other_port(instance, port, detail).await;
            return;
        }
        let detail = exit_code.map(|code| format!("exit code {code}"));
        self.set_ended(
            instance,
            ProcessState::Failed,
            Some(ProcessReason::ExitedBeforeReady),
            detail,
            exit_code,
        )
        .await;
    }

    /// Another program took `port`. Start again with the next one. The caller
    /// holds the instance lock.
    fn try_other_port<'a>(
        self: &'a Arc<Self>,
        instance: &'a Arc<Instance>,
        port: u16,
        detail: String,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        // Boxed: a new start spawns a watch, which can lead here again.
        Box::pin(async move {
            let attempt = instance.attempt.lock().clone();
            let retry = attempt.and_then(|mut attempt| {
                attempt.lost.insert(port);
                let fixed = attempt
                    .plan
                    .ports
                    .iter()
                    .any(|request| request.fixed == Some(port));
                (!fixed && attempt.lost.len() <= MAX_PORT_LOSSES).then_some(attempt)
            });
            let lost = Some(ProcessReason::PortInUse);
            let (Some(attempt), Some(record)) = (retry, instance.record()) else {
                self.stop_locked(instance, ProcessState::Failed, lost, Some(detail))
                    .await;
                return;
            };
            // The instance stays `starting`, because it still is: whoever
            // follows it must not take this for its end.
            if let Err(error) = self.stop_job(&record).await {
                self.set_unconfirmed(instance, &error.to_string());
                return;
            }
            log::info!(
                "persistent processes: {} lost port {port}, trying another one",
                record.instance_id
            );
            match self
                .admit(instance, &attempt.plan, Some(&record), attempt.lost.clone())
                .await
            {
                Ok(record) if record.state == ProcessState::Starting => {
                    *instance.attempt.lock() = Some(attempt);
                    if let Err(error) = self.launch(instance).await {
                        log::warn!("persistent processes: {}: {error}", record.instance_id);
                    }
                }
                Ok(_) => {}
                Err(error) => {
                    log::warn!("persistent processes: {}: {error}", record.instance_id);
                    self.set_ended(instance, ProcessState::Failed, lost, Some(detail), None)
                        .await;
                }
            }
        })
    }

    /// Stop the process and set how it ended. The caller holds the instance lock.
    async fn stop_locked(
        &self,
        instance: &Arc<Instance>,
        state: ProcessState,
        reason: Option<ProcessReason>,
        detail: Option<String>,
    ) -> Option<ProcessRecord> {
        *instance.attempt.lock() = None;
        let before = instance.record()?;
        self.apply(instance, |record| {
            record.state = ProcessState::Stopping;
            record.reason = reason;
            record.detail = detail.clone();
        })?;
        if let Err(error) = self.stop_job(&before).await {
            return self.set_unconfirmed(instance, &error.to_string());
        }
        self.set_ended(instance, state, reason, detail, None).await
    }

    /// Stop what an instance runs, and prove that nothing of it is left.
    async fn stop_job(&self, record: &ProcessRecord) -> crate::types::Result<()> {
        let Some(job_id) = record.job_id.as_deref() else {
            return Ok(());
        };
        let ended = if is_unconfirmed(record) {
            // Not knowing is why it is unconfirmed.
            self.leftover_running(record) == Some(false)
        } else {
            self.job_ended(job_id) && self.jobs.process_group_running(job_id) != Some(true)
        };
        if !ended {
            self.jobs.stop_direct(job_id).await?;
        }
        Ok(())
    }

    /// Nothing writes to the log any more, and nobody looks at its length after
    /// this: what came since the last look is cut now.
    async fn set_ended(
        &self,
        instance: &Arc<Instance>,
        state: ProcessState,
        reason: Option<ProcessReason>,
        detail: Option<String>,
        exit_code: Option<i32>,
    ) -> Option<ProcessRecord> {
        *instance.attempt.lock() = None;
        if let Some(job_id) = instance.record().and_then(|record| record.job_id) {
            self.cut_log(instance, &job_id).await;
        }
        self.apply(instance, |record| {
            record.state = state;
            record.reason = reason;
            record.detail = detail;
            record.exit_code = exit_code;
            record.pid = None;
            record.ended_at = Some(now_ms());
            record.released_until = None;
        })
    }

    /// The process may still run. Its pid stays visible, so that the user can
    /// end it, and its port stays taken.
    fn set_unconfirmed(&self, instance: &Instance, error: &str) -> Option<ProcessRecord> {
        *instance.attempt.lock() = None;
        let left = self.apply(instance, |record| {
            record.state = ProcessState::Failed;
            record.reason = Some(ProcessReason::StopUnconfirmed);
            record.detail = Some(match record.pid {
                Some(pid) => format!("pid {pid}: {error}"),
                None => error.to_string(),
            });
            // The next Host recognises the process by this time, so it must be
            // one at which this Host still held the group.
            let held = record
                .job_id
                .as_deref()
                .is_some_and(|job_id| self.jobs.holds_group(job_id));
            if held || record.ended_at.is_none() {
                record.ended_at = Some(now_ms());
            }
            record.released_until = None;
        })?;
        self.follow_leftover(&left.key);
        Some(left)
    }

    /// Stop an instance. One that has ended is returned as it is, unless its
    /// stop could not be proven: then it is tried again.
    pub async fn stop(
        &self,
        instance_id: &str,
        reason: Option<ProcessReason>,
    ) -> PersistentResult<ProcessRecord> {
        let instance = self
            .instance(instance_id)
            .ok_or_else(|| PersistentError::NotFound(instance_id.into()))?;
        self.stop_instance(&instance, reason)
            .await
            .ok_or_else(|| PersistentError::NotFound(instance_id.into()))
    }

    async fn stop_instance(
        &self,
        instance: &Arc<Instance>,
        reason: Option<ProcessReason>,
    ) -> Option<ProcessRecord> {
        let _guard = instance.lock.lock().await;
        let record = instance.record()?;
        if instance.released.load(Ordering::SeqCst) {
            return Some(record);
        }
        if !record.state.is_live() && !self.is_leftover(&record) {
            self.confirm_ended(instance).await;
            return instance.record();
        }
        self.stop_locked(instance, ProcessState::Stopped, reason, None)
            .await
    }

    /// Stop every instance that `selects` picks, all at the same time. Returns
    /// them as they are afterwards.
    pub async fn stop_where(
        self: &Arc<Self>,
        reason: Option<ProcessReason>,
        selects: impl Fn(&ProcessRecord) -> bool,
    ) -> Vec<ProcessRecord> {
        let mut stops = tokio::task::JoinSet::new();
        for instance in self.all() {
            let picked = instance
                .record()
                .is_some_and(|record| selects(&record) && self.occupies(&record));
            if picked {
                let this = Arc::clone(self);
                stops.spawn(async move { this.stop_instance(&instance, reason).await });
            }
        }
        let mut stopped = Vec::new();
        while let Some(result) = stops.join_next().await {
            stopped.extend(result.ok().flatten());
        }
        stopped
    }

    /// Drop the ended instances that `selects` picks, with their output.
    pub fn forget_where(&self, selects: impl Fn(&ProcessRecord) -> bool) -> Vec<String> {
        let mut forgotten = Vec::new();
        self.instances.lock().retain(|_, instance| {
            // A start or stop that is under way keeps its instance.
            let Ok(_guard) = instance.lock.try_lock() else {
                return true;
            };
            let Some(record) = instance.record() else {
                return true;
            };
            if !selects(&record) || self.occupies(&record) {
                return true;
            }
            // The row of the instance goes last: it names the output.
            let gone = match &record.job_id {
                Some(job_id) => self.jobs.forget_direct(job_id),
                None => Ok(()),
            }
            .and_then(|()| self.store.delete_process(&record.instance_id));
            if let Err(error) = gone {
                log::warn!(
                    "persistent processes: {} stays: {error}",
                    record.instance_id
                );
                return true;
            }
            // Nothing may store it again.
            *instance.record.lock() = None;
            forgotten.push(record.instance_id);
            false
        });
        forgotten
    }

    /// Stop everything that was not released. Called when the app quits, before
    /// [`JobSupervisor::shutdown`].
    pub async fn shutdown(self: &Arc<Self>) -> Vec<ProcessRecord> {
        self.close().await;
        self.stop_where(None, |_| true).await
    }

    /// Read output of an instance. Reading consumes nothing. When there is none
    /// yet, the answer is held back for `query.wait`, or until the process ends.
    pub async fn read_output(
        &self,
        instance_id: &str,
        query: OutputQuery,
    ) -> PersistentResult<ProcessOutput> {
        let missing = || PersistentError::NotFound(instance_id.into());
        let instance = self.instance(instance_id).ok_or_else(missing)?;
        let deadline = Instant::now() + query.wait.min(MAX_READ_WAIT);
        let mut first = None;
        loop {
            // Asked for before the read, so that nothing lands unnoticed in
            // between.
            let pipes = instance.pipes.lock().clone();
            let landed = pipes.as_ref().map(|pipes| pipes.landed.notified());
            let output = self.read_now(&instance, &query)?.ok_or_else(missing)?;
            let started_at = *first.get_or_insert(output.started_at);
            if output.started_at != started_at {
                // What was waited for will never come. The new start has
                // offsets of its own.
                return Ok(ProcessOutput {
                    text: String::new(),
                    from_offset: query.from_offset,
                    next_offset: query.from_offset,
                    has_more: false,
                    ended: true,
                    started_at,
                });
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if !output.text.is_empty() || output.ended || left.is_zero() {
                return Ok(output);
            }
            let pause = left.min(OUTPUT_POLL);
            match landed {
                Some(landed) => {
                    let _ = tokio::time::timeout(pause, landed).await;
                }
                None => tokio::time::sleep(pause).await,
            }
        }
    }

    fn read_now(
        &self,
        instance: &Instance,
        query: &OutputQuery,
    ) -> PersistentResult<Option<ProcessOutput>> {
        let _reading = instance.reading.lock();
        let Some(record) = instance.record() else {
            return Ok(None);
        };
        if query.stream == OutputStream::Stdout && record.rules.stdin == Stdin::Closed {
            return Err(ProcessRefusal::new(
                ProcessReason::InputClosed,
                format!("{} has no standard output of its own", record.label),
            )
            .into());
        }
        let pipes = instance.pipes.lock().clone();
        let max_bytes = query.max_bytes.min(MAX_READ_BYTES);
        // Before the read: what is written after it belongs to the next one.
        let over = match &record.job_id {
            Some(job_id) => {
                self.job_ended(job_id) && pipes.as_ref().is_none_or(|pipes| pipes.is_drained())
            }
            None => !record.state.is_live(),
        };
        let (slice, gone) = match (query.stream, &record.job_id, pipes) {
            (OutputStream::Log, Some(job_id), _) => {
                let gone = record.output_offset;
                let from = query.from_offset.saturating_sub(gone);
                (Some(self.jobs.read(job_id, from, max_bytes)?), gone)
            }
            (OutputStream::Stdout, Some(_), Some(pipes)) => {
                (Some(pipes.read(query.from_offset, max_bytes)), 0)
            }
            // Nothing ran yet, or an earlier Host ran it.
            _ => (None, 0),
        };
        Ok(Some(match slice {
            Some(slice) => ProcessOutput {
                text: slice.data,
                from_offset: slice.from_offset + gone,
                next_offset: slice.next_offset + gone,
                has_more: slice.has_more,
                ended: over && !slice.has_more,
                started_at: record.started_at,
            },
            None => ProcessOutput {
                text: String::new(),
                from_offset: query.from_offset,
                next_offset: query.from_offset,
                has_more: false,
                ended: over,
                started_at: record.started_at,
            },
        }))
    }

    /// Write to the process, and end its input afterwards when `end` is set.
    /// Returns once the process or its pipe has taken all of `text`.
    pub async fn write_input(
        &self,
        instance_id: &str,
        text: &str,
        end: bool,
    ) -> PersistentResult<()> {
        let closed = |detail: String| {
            PersistentError::from(ProcessRefusal::new(ProcessReason::InputClosed, detail))
        };
        let instance = self
            .instance(instance_id)
            .ok_or_else(|| PersistentError::NotFound(instance_id.into()))?;
        let record = instance
            .record()
            .ok_or_else(|| PersistentError::NotFound(instance_id.into()))?;
        if record.rules.stdin == Stdin::Closed {
            return Err(closed(format!("{} declares no open input", record.label)));
        }
        let pipes = instance.pipes.lock().clone();
        let Some(pipes) = pipes.filter(|_| record.state.is_watched()) else {
            return Err(closed(format!("{} does not run", record.label)));
        };
        pipes
            .write(text, end)
            .await
            .map_err(|error| closed(format!("{} takes no more input: {error}", record.label)))
    }

    // -----------------------------------------------------------------------
    // Handover
    // -----------------------------------------------------------------------

    /// The instances that a restart or an update of the app would keep.
    pub fn releasable(&self) -> usize {
        self.list()
            .iter()
            .filter(|record| outlives_host(record))
            .count()
    }

    /// Keep the running processes for the next Host, which has
    /// [`HANDOVER_DEADLINE`] to come. Returns how many go on. Whatever cannot be
    /// kept is stopped, by this call or by [`Self::shutdown`].
    #[cfg(unix)]
    pub async fn hand_over(self: &Arc<Self>) -> usize {
        self.hand_over_within(HANDOVER_DEADLINE, WATCHER_PAUSE)
            .await
    }

    /// Windows has no persistent processes.
    #[cfg(not(unix))]
    pub async fn hand_over(self: &Arc<Self>) -> usize {
        0
    }

    #[cfg(unix)]
    async fn hand_over_within(self: &Arc<Self>, within: Duration, pause: Duration) -> usize {
        self.close().await;
        let guarded: Vec<_> = self
            .all()
            .iter()
            .filter_map(|instance| {
                let record = instance.record()?;
                let stop = stop_policy(&record.rules);
                Some(handover::Guarded {
                    process: self.releasable_process(&record)?,
                    signal: record.rules.stop_signal,
                    grace: stop.grace,
                })
            })
            .collect();
        if guarded.is_empty() {
            return 0;
        }
        let deadline_ms = now_ms() + within.as_millis() as i64;
        let watcher =
            match handover::Watcher::start(self.jobs.log_dir(), &guarded, deadline_ms, pause).await
            {
                Ok(watcher) => watcher,
                Err(error) => {
                    log::warn!("persistent processes: no handover: {error}");
                    return 0;
                }
            };
        let known: Vec<_> = guarded.into_iter().map(|guarded| guarded.process).collect();
        let released = self.release(deadline_ms, &known).await;
        if released.is_empty() {
            watcher.dismiss();
        }
        for process in &released {
            log::info!(
                "persistent processes: {} waits for the next start as pid {}",
                process.instance_id,
                process.pid
            );
        }
        released.len()
    }

    /// No start from here on.
    async fn close(&self) {
        self.closing.store(true, Ordering::SeqCst);
        // A start that was admitted before the flag is in its record by now.
        drop(self.admission.lock().await);
    }

    #[cfg(unix)]
    fn releasable_process(&self, record: &ProcessRecord) -> Option<ReleasedProcess> {
        if !outlives_host(record) {
            return None;
        }
        let job_id = record.job_id.clone()?;
        let process_started_at = self.store.job_process(&job_id).ok().flatten()?.started_at;
        Some(ReleasedProcess {
            instance_id: record.instance_id.clone(),
            job_id,
            pid: record.pid?,
            process_started_at,
        })
    }

    /// Give up the running processes that `guarded` names. This Host can no
    /// longer stop them, so somebody else must be able to. All others are
    /// stopped.
    #[cfg(unix)]
    async fn release(
        self: &Arc<Self>,
        deadline_ms: i64,
        guarded: &[ReleasedProcess],
    ) -> Vec<ReleasedProcess> {
        self.close().await;
        let mut released = Vec::new();
        for instance in self.all() {
            let _guard = instance.lock.lock().await;
            let Some(record) = instance.record().filter(|record| record.state.is_watched()) else {
                continue;
            };
            let process = self
                .releasable_process(&record)
                .filter(|process| guarded.contains(process))
                .filter(|process| {
                    identity::ProcessIdentity {
                        pid: process.pid,
                        started_at: process.process_started_at,
                    }
                    .state()
                        == identity::ProcessState::Running
                });
            match process.filter(|process| self.release_locked(&instance, process, deadline_ms)) {
                Some(process) => released.push(process),
                None => {
                    self.stop_locked(&instance, ProcessState::Stopped, None, None)
                        .await;
                }
            }
        }
        released
    }

    #[cfg(unix)]
    fn release_locked(
        &self,
        instance: &Instance,
        process: &ReleasedProcess,
        deadline_ms: i64,
    ) -> bool {
        // The deadline first: a process without one would be stopped at the
        // next start as the remains of a crash. One that is not stored is the
        // same as none.
        let marked = self.apply(instance, |record| record.released_until = Some(deadline_ms));
        if marked.is_none_or(|record| record.unsaved) {
            return false;
        }
        instance.released.store(true, Ordering::SeqCst);
        if let Err(error) = self.jobs.release_direct(&process.job_id) {
            log::warn!(
                "persistent processes: {} was not released: {error}",
                process.job_id
            );
            instance.released.store(false, Ordering::SeqCst);
            return false;
        }
        true
    }

    /// Bring the records of an earlier Host up to date. Call it once, after
    /// [`JobSupervisor::reconcile_on_boot`].
    ///
    /// - A process that was released goes on and waits for [`Self::confirm`].
    /// - Any other one that still runs is what a crash left behind. It is
    ///   stopped.
    /// - One whose stop was unconfirmed is stopped again.
    /// - A process of another Host that still runs is left to it.
    pub async fn reconcile_on_boot(self: &Arc<Self>) {
        let now = now_ms();
        let mut last_deadline = None;
        let mut left_to_another = false;
        let mut stops = tokio::task::JoinSet::new();
        self.attach_unknown_jobs().await;
        for instance in self.all() {
            let Some(record) = instance.record() else {
                continue;
            };
            if is_unconfirmed(&record) {
                match self.leftover_running(&record) {
                    Some(true) => {
                        let this = Arc::clone(self);
                        stops.spawn(async move { this.stop_instance(&instance, None).await });
                    }
                    Some(false) => {
                        let _guard = instance.lock.lock().await;
                        self.confirm_ended(&instance).await;
                    }
                    None => self.follow_leftover(&record.key),
                }
                continue;
            }
            if !record.state.is_live() {
                continue;
            }
            let running = record
                .job_id
                .clone()
                .filter(|job_id| !self.job_ended(job_id));
            let Some(job_id) = running else {
                let _guard = instance.lock.lock().await;
                self.set_ended(
                    &instance,
                    ProcessState::Exited,
                    Some(ProcessReason::Interrupted),
                    None,
                    None,
                )
                .await;
                continue;
            };
            if !self.jobs.holds_group(&job_id) {
                instance.released.store(true, Ordering::SeqCst);
                left_to_another = true;
                continue;
            }
            self.jobs
                .set_stop_policy(&job_id, stop_policy(&record.rules));
            let deadline = record
                .released_until
                .filter(|until| *until > now && record.state.is_watched());
            if let Some(deadline) = deadline {
                last_deadline = last_deadline.max(Some(deadline));
                tokio::spawn(Arc::clone(self).watch(instance, job_id, Watch::new()));
                continue;
            }
            let reason = if record.released_until.is_some() {
                ProcessReason::HandoverExpired
            } else {
                ProcessReason::Interrupted
            };
            let this = Arc::clone(self);
            stops.spawn(async move { this.stop_instance(&instance, Some(reason)).await });
        }
        while stops.join_next().await.is_some() {}
        #[cfg(unix)]
        if !left_to_another {
            handover::dismiss_all(self.jobs.log_dir());
        }
        self.reconciled.send_replace(true);
        if let Some(deadline) = last_deadline {
            let this = Arc::clone(self);
            tokio::spawn(async move {
                let wait = Duration::from_millis((deadline - now_ms()).max(0) as u64);
                tokio::time::sleep(wait).await;
                this.stop_unconfirmed().await;
            });
        }
    }

    /// Give processes that this Host holds back to their instances. A crash
    /// after the start and before the record named the process leaves one that
    /// no record names.
    async fn attach_unknown_jobs(&self) {
        for (job, instance_id) in self.jobs.held_persistent_jobs() {
            let Some(instance) = self.instance(&instance_id) else {
                log::warn!("persistent processes: {} belongs to no instance", job.id);
                if let Err(error) = self.jobs.stop_direct(&job.id).await {
                    log::error!("persistent processes: {} may still run: {error}", job.id);
                }
                continue;
            };
            let _guard = instance.lock.lock().await;
            let named = instance.record().and_then(|record| record.job_id);
            if named.as_deref() == Some(&job.id) {
                continue;
            }
            if let Some(earlier) = named {
                if let Err(error) = self.jobs.forget_direct(&earlier) {
                    log::warn!("persistent processes: old output of {earlier} stays: {error}");
                }
            }
            self.apply(&instance, |record| {
                record.state = ProcessState::Starting;
                record.reason = None;
                record.job_id = Some(job.id);
                record.pid = job.pid;
                record.started_at = job.started_at_ms;
                record.output_offset = 0;
                record.released_until = None;
            });
        }
    }

    /// Stop the processes of an earlier Host that nobody confirmed in time.
    async fn stop_unconfirmed(self: &Arc<Self>) {
        let now = now_ms();
        self.stop_where(Some(ProcessReason::HandoverExpired), move |record| {
            record.released_until.is_some_and(|until| until <= now)
        })
        .await;
    }

    /// Keep the processes of an earlier Host that `selects` picks.
    pub fn confirm(&self, selects: impl Fn(&ProcessRecord) -> bool) -> Vec<ProcessRecord> {
        self.all()
            .iter()
            .filter(|instance| {
                !instance.released.load(Ordering::SeqCst)
                    && instance
                        .record()
                        .is_some_and(|record| record.released_until.is_some() && selects(&record))
            })
            .filter_map(|instance| self.apply(instance, |record| record.released_until = None))
            .collect()
    }
}

/// Whether the end of this instance's process could not be proven.
fn is_unconfirmed(record: &ProcessRecord) -> bool {
    !record.state.is_live() && record.reason == Some(ProcessReason::StopUnconfirmed)
}

/// Whether the process can go on without this Host. With an open input it
/// cannot: its pipes end here.
fn outlives_host(record: &ProcessRecord) -> bool {
    record.state.is_watched() && record.rules.stdin == Stdin::Closed
}

/// Whether the holder of one of the ports comes from this start and left its
/// process group, where the Host cannot follow it. Any other program took the
/// port in between.
fn left_group(holder: &Listener, record: &ProcessRecord) -> bool {
    match (holder.pid, record.pid) {
        (Some(pid), Some(leader)) => identity::descends_from_start(pid, leader, record.started_at),
        _ => false,
    }
}

fn exposure(record: &ProcessRecord, sockets: &GroupListeners) -> Option<Step> {
    if record.rules.exposure == Exposure::Network {
        return None;
    }
    sockets.exposed().map(|listener| {
        Step::Fail(
            ProcessReason::ExposedWithoutDeclaration,
            checks::describe(listener),
        )
    })
}

fn stop_policy(rules: &ProcessRules) -> StopPolicy {
    StopPolicy {
        signal: match rules.stop_signal {
            StopSignal::Terminate => supervisor::StopSignal::Terminate,
            StopSignal::Interrupt => supervisor::StopSignal::Interrupt,
        },
        grace: Duration::from_millis(rules.stop_timeout_ms),
    }
}

/// The command as the user would type it.
fn command_line(plan: &StartPlan, ports: &BTreeMap<String, u16>) -> String {
    let program = Path::new(&plan.program)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| plan.program.clone());
    std::iter::once(program)
        .chain(plan.args.iter().map(|arg| {
            arg.render(ports).unwrap_or_else(|| match arg {
                Template::Port { name, prefix } => format!("{prefix}<{name}>"),
                Template::Text(text) => text.clone(),
            })
        }))
        .map(|word| quote(&word))
        .collect::<Vec<_>>()
        .join(" ")
}

fn quote(word: &str) -> String {
    let plain = |c: char| c.is_alphanumeric() || "-_=./:,@%+<>".contains(c);
    if !word.is_empty() && word.chars().all(plain) {
        word.to_string()
    } else {
        format!("'{}'", word.replace('\'', "'\\''"))
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{Ipv4Addr, TcpListener, TcpStream};
    use tempfile::TempDir;

    /// Not a test by itself: the processes under test run this binary with only
    /// this test and `PP_HELPER` set, so that nothing has to be installed.
    #[test]
    fn helper_process() {
        let Ok(mode) = std::env::var("PP_HELPER") else {
            return;
        };
        // Whatever happens, no helper stays behind.
        let life = std::env::var("PP_LIFE_SECS")
            .ok()
            .and_then(|secs| secs.parse().ok())
            .unwrap_or(40);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(life));
            std::process::exit(9);
        });
        let port: u16 = std::env::var("PORT")
            .ok()
            .and_then(|port| port.parse().ok())
            .unwrap_or(0);
        match mode.as_str() {
            "serve" => serve(Ipv4Addr::LOCALHOST, port),
            "expose" => serve(Ipv4Addr::UNSPECIFIED, port),
            "serve-late" => {
                std::thread::sleep(Duration::from_millis(700));
                serve(Ipv4Addr::LOCALHOST, port)
            }
            "print" => {
                println!("building");
                std::thread::sleep(Duration::from_millis(100));
                println!("ready in 12 ms");
                std::thread::sleep(Duration::from_secs(60));
            }
            "exit" => std::process::exit(3),
            "detach" => {
                use std::os::unix::process::CommandExt;
                let mut child = std::process::Command::new(std::env::current_exe().unwrap());
                child.args(HELPER_ARGS).env("PP_HELPER", "serve");
                // SAFETY: only calls setsid between fork and exec.
                unsafe {
                    child.pre_exec(|| {
                        libc::setsid();
                        Ok(())
                    });
                }
                child.spawn().unwrap();
                std::thread::sleep(Duration::from_millis(1500));
                std::process::exit(0);
            }
            // Ends on SIGINT only, with a word about it.
            "interrupted" => {
                static SEEN: AtomicBool = AtomicBool::new(false);
                extern "C" fn note(_: libc::c_int) {
                    SEEN.store(true, Ordering::SeqCst);
                }
                // SAFETY: queries one signal of this helper process, and sets a
                // handler that only stores a flag.
                let before = unsafe {
                    libc::signal(libc::SIGTERM, libc::SIG_IGN);
                    libc::signal(libc::SIGINT, note as *const () as libc::sighandler_t)
                };
                println!("inherited {}", before == libc::SIG_DFL);
                while !SEEN.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(20));
                }
                println!("interrupted");
                std::process::exit(0);
            }
            "stubborn" => {
                // SAFETY: ignores one signal of this helper process.
                unsafe { libc::signal(libc::SIGTERM, libc::SIG_IGN) };
                serve(Ipv4Addr::LOCALHOST, port)
            }
            "chatter" => {
                let mut line = 0_u64;
                loop {
                    line += 1;
                    println!("line {line} {}", "x".repeat(200));
                    std::thread::sleep(Duration::from_micros(500));
                }
            }
            // In one write, so that a slow disk does not turn it into a trickle.
            "burst" => {
                std::thread::sleep(Duration::from_millis(100));
                for line in 0..1000 {
                    println!("line {line} {}", "x".repeat(200));
                }
            }
            "flood" => loop {
                println!("{}", "x".repeat(4 * 1024 * 1024));
            },
            "converse" => {
                for line in std::io::stdin().lines() {
                    let line = line.unwrap();
                    eprintln!("got {line}");
                    println!("answer to {line}");
                    if line == "quit" {
                        std::process::exit(4);
                    }
                }
                println!("no more input");
                std::process::exit(0);
            }
            other => panic!("unknown helper mode {other}"),
        }
    }

    const HELPER_ARGS: [&str; 3] = [
        "persistent::tests::helper_process",
        "--exact",
        "--nocapture",
    ];

    fn serve(host: Ipv4Addr, port: u16) {
        let Ok(listener) = TcpListener::bind((host, port)) else {
            std::process::exit(1);
        };
        println!("listening on {port}");
        let mut broken = false;
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let mut request = [0u8; 1024];
            let read = stream.read(&mut request).unwrap_or(0);
            let request = String::from_utf8_lossy(&request[..read]).into_owned();
            let path = request.split_whitespace().nth(1).unwrap_or("/").to_string();
            match path.as_str() {
                "/break" => broken = true,
                "/mend" => broken = false,
                "/exit" => std::process::exit(5),
                _ => {}
            }
            let status = if broken { "500 Broken" } else { "200 OK" };
            let _ = write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Length: 5\r\nConnection: close\r\n\r\nready"
            );
        }
    }

    fn ask(port: u16, path: &str) -> String {
        let Ok(mut stream) = TcpStream::connect((Ipv4Addr::LOCALHOST, port)) else {
            return String::new();
        };
        // In one piece: the helper reads once.
        let _ = stream.write_all(format!("GET {path} HTTP/1.1\r\n\r\n").as_bytes());
        let mut answer = String::new();
        let _ = stream.read_to_string(&mut answer);
        answer
    }

    fn timing() -> Timing {
        Timing {
            starting: Duration::from_millis(50),
            running: Duration::from_millis(50),
            check: Duration::from_millis(100),
            lookup: Duration::from_millis(400),
            timeout: Duration::from_secs(2),
            sleep_gap: Duration::from_secs(30),
            log_segment: 64 * 1024,
            log_flood: 1024 * 1024,
            save_retry: Duration::from_millis(50),
            leftover: Duration::from_millis(50),
        }
    }

    struct Rig {
        dir: TempDir,
        jobs: Arc<JobSupervisor>,
        processes: Arc<PersistentProcesses>,
        changes: Arc<Mutex<Vec<ProcessRecord>>>,
    }

    impl Rig {
        async fn new() -> Self {
            Self::on(TempDir::new().unwrap()).await
        }

        async fn on(dir: TempDir) -> Self {
            let store = Arc::new(JobStore::new(dir.path().join("jobs.sqlite")).unwrap());
            let jobs = Arc::new(JobSupervisor::new(
                Arc::clone(&store),
                dir.path().join("logs"),
            ));
            jobs.reconcile_on_boot().unwrap();
            let processes =
                PersistentProcesses::with_timing(Arc::clone(&jobs), store, timing()).unwrap();
            let changes = Arc::new(Mutex::new(Vec::new()));
            let sink = Arc::clone(&changes);
            processes.on_change(Arc::new(move |record| sink.lock().push(record)));
            processes.reconcile_on_boot().await;
            Self {
                dir,
                jobs,
                processes,
                changes,
            }
        }

        fn plan(&self, mode: &str) -> StartPlan {
            StartPlan {
                key: InstanceKey {
                    account_id: "account".into(),
                    owner_id: "owner".into(),
                    declaration_id: mode.into(),
                    scope: ProcessScope::Workspace,
                    root: self.dir.path().to_string_lossy().into_owned(),
                    key: String::new(),
                },
                label: mode.into(),
                declaration_digest: "declaration".into(),
                options_digest: "options".into(),
                options: None,
                program: std::env::current_exe()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned(),
                args: HELPER_ARGS
                    .iter()
                    .map(|arg| Template::Text(arg.to_string()))
                    .collect(),
                cwd: self.dir.path().to_path_buf(),
                env: BTreeMap::from([("PP_HELPER".to_string(), Template::Text(mode.into()))]),
                ports: vec![PortRequest {
                    name: "http".into(),
                    preferred: None,
                    fixed: None,
                }],
                port_block: None,
                rules: ProcessRules {
                    ready: ReadyCheck::Http {
                        port: "http".into(),
                        path: "/".into(),
                        status: None,
                        body_includes: Some("ready".into()),
                    },
                    exposure: Exposure::Loopback,
                    start_timeout_ms: 15_000,
                    stop_signal: StopSignal::Terminate,
                    stop_timeout_ms: 1_000,
                    stdin: Stdin::Closed,
                },
            }
        }

        async fn until(
            &self,
            instance_id: &str,
            wanted: impl Fn(&ProcessRecord) -> bool,
        ) -> ProcessRecord {
            let deadline = Instant::now() + Duration::from_secs(20);
            loop {
                let record = self.processes.get(instance_id).unwrap();
                if wanted(&record) {
                    return record;
                }
                assert!(Instant::now() < deadline, "still {record:?}");
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }

        async fn settled(&self, plan: StartPlan) -> ProcessRecord {
            let started = self.processes.start(plan).await.unwrap();
            self.until(&started.instance_id, |record| {
                record.state != ProcessState::Starting && record.state != ProcessState::Stopping
            })
            .await
        }

        async fn output(&self, record: &ProcessRecord) -> String {
            self.read(record, OutputStream::Log, 0, 0).await.text
        }

        async fn read(
            &self,
            record: &ProcessRecord,
            stream: OutputStream,
            from_offset: u64,
            wait_ms: u64,
        ) -> ProcessOutput {
            let query = OutputQuery {
                stream,
                from_offset,
                max_bytes: MAX_READ_BYTES,
                wait: Duration::from_millis(wait_ms),
            };
            self.processes
                .read_output(&record.instance_id, query)
                .await
                .unwrap()
        }

        /// Read standard output from `from` on until it contains `wanted`.
        /// Returns the text and where the next read begins.
        async fn answer(&self, record: &ProcessRecord, from: u64, wanted: &str) -> (String, u64) {
            let (mut text, mut from) = (String::new(), from);
            while !text.contains(wanted) {
                let page = self.read(record, OutputStream::Stdout, from, 10_000).await;
                assert!(!page.text.is_empty(), "no {wanted:?} in {text:?}: {page:?}");
                text.push_str(&page.text);
                from = page.next_offset;
            }
            (text, from)
        }
    }

    fn reason_of<T: std::fmt::Debug>(result: PersistentResult<T>) -> ProcessReason {
        match result.unwrap_err() {
            PersistentError::Refused(refusal) => refusal.reason,
            error => panic!("{error}"),
        }
    }

    fn converse(rig: &Rig) -> StartPlan {
        let mut plan = without_port(rig.plan("converse"), ReadyCheck::Alive { after_ms: 1 });
        plan.rules.stdin = Stdin::Open;
        plan
    }

    fn without_port(mut plan: StartPlan, ready: ReadyCheck) -> StartPlan {
        plan.ports.clear();
        plan.rules.ready = ready;
        plan
    }

    fn runs(pid: u32) -> bool {
        // SAFETY: signal 0 only asks whether the process exists.
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_directory_that_goes_away_takes_its_processes_along() {
        let rig = Rig::new().await;
        let alive = ReadyCheck::Alive { after_ms: 1 };
        // A link in the path, as in the temporary directory of macOS.
        let real = rig.dir.path().canonicalize().unwrap();
        let mut inside = without_port(rig.plan("print"), alive);
        inside.key.root = real
            .join("tree/packages/app")
            .to_string_lossy()
            .into_owned();
        let mut beside = inside.clone();
        beside.key.root = real.join("tree-2").to_string_lossy().into_owned();
        let store = rig.processes.store();
        for root in [&inside.key.root, &beside.key.root] {
            store
                .approve_process("account", "owner", "declaration", root, 1)
                .unwrap();
        }
        let inside = rig.settled(inside).await;
        let beside = rig.settled(beside).await;
        let tree = rig.dir.path().join("tree");

        let approved = |record: &ProcessRecord| {
            store
                .process_approved("account", "owner", "declaration", &record.key.root)
                .unwrap()
        };

        // The removal fails, so the user keeps what is known about it.
        drop(rig.processes.hold_root(&tree).await.unwrap());
        let stopped = rig.processes.get(&inside.instance_id).unwrap();
        assert_eq!(stopped.state, ProcessState::Stopped);
        assert_eq!(stopped.reason, Some(ProcessReason::OwnerRemoved));
        assert!(!rig.output(&stopped).await.is_empty());
        assert!(approved(&inside));

        // The directory never existed, like one that is already deleted.
        rig.processes.hold_root(&tree).await.unwrap().forget();
        assert_eq!(rig.processes.get(&inside.instance_id), None);
        assert!(!approved(&inside));
        assert!(approved(&beside));
        assert_eq!(
            rig.processes.get(&beside.instance_id).unwrap().state,
            ProcessState::Ready
        );
        rig.processes.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_server_becomes_ready_and_is_started_once() {
        let rig = Rig::new().await;
        let plan = rig.plan("serve");
        let ready = rig.settled(plan.clone()).await;
        assert_eq!(ready.state, ProcessState::Ready, "{ready:?}");
        assert!(ready.ready_at.is_some());
        let port = ready.ports["http"];
        assert!(ask(port, "/").ends_with("ready"));
        assert!(rig
            .output(&ready)
            .await
            .contains(&format!("listening on {port}")));
        // It is no background work: an update does not wait for it.
        assert_eq!(rig.jobs.running_count(), 0);

        let again = rig.processes.start(plan.clone()).await.unwrap();
        assert_eq!(again.pid, ready.pid);
        let mut other = plan.clone();
        other.options_digest = "other".into();
        match rig.processes.start(other).await.unwrap_err() {
            PersistentError::Refused(refusal) => {
                assert_eq!(refusal.reason, ProcessReason::RunningWithOtherOptions)
            }
            error => panic!("{error}"),
        }

        let stopped = rig.processes.stop(&ready.instance_id, None).await.unwrap();
        assert_eq!(stopped.state, ProcessState::Stopped);
        assert_eq!((stopped.pid, stopped.reason), (None, None));
        assert_eq!(ask(port, "/"), "");

        // The next start is the same instance on the same port, with new output.
        let next = rig.settled(plan).await;
        assert_eq!(next.instance_id, ready.instance_id);
        assert_eq!(next.ports["http"], port);
        assert_ne!(next.job_id, ready.job_id);
        assert_eq!(rig.output(&next).await.matches("listening").count(), 1);
        rig.processes.shutdown().await;

        let changes = rig.changes.lock();
        assert!(changes
            .windows(2)
            .all(|pair| pair[0].revision < pair[1].revision));
        let states: Vec<ProcessState> = changes.iter().map(|record| record.state).collect();
        assert!(states.contains(&ProcessState::Stopping), "{states:?}");
        assert_eq!(states.last(), Some(&ProcessState::Stopped));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_socket_that_others_can_reach_needs_a_declaration() {
        let rig = Rig::new().await;
        let refused = rig.settled(rig.plan("expose")).await;
        assert_eq!(refused.state, ProcessState::Failed);
        assert_eq!(
            refused.reason,
            Some(ProcessReason::ExposedWithoutDeclaration),
            "{refused:?}\n{}",
            rig.output(&refused).await
        );
        assert_eq!(ask(refused.ports["http"], "/"), "");

        let mut plan = rig.plan("expose");
        plan.key.key = "declared".into();
        plan.rules.exposure = Exposure::Network;
        let allowed = rig.settled(plan).await;
        assert_eq!(allowed.state, ProcessState::Ready, "{allowed:?}");
        rig.processes.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_process_without_a_port_is_ready_by_output_or_by_time() {
        let rig = Rig::new().await;
        let pattern = ReadyCheck::Output {
            pattern: r"ready in \d+ ms".into(),
        };
        let printed = rig.settled(without_port(rig.plan("print"), pattern)).await;
        assert_eq!(printed.state, ProcessState::Ready, "{printed:?}");
        assert!(printed.ports.is_empty());

        let mut plan = without_port(rig.plan("print"), ReadyCheck::Alive { after_ms: 200 });
        plan.key.key = "alive".into();
        let alive = rig.settled(plan).await;
        assert_eq!(alive.state, ProcessState::Ready);

        let mut plan = without_port(
            rig.plan("print"),
            ReadyCheck::Output {
                pattern: "never".into(),
            },
        );
        plan.key.key = "late".into();
        plan.rules.start_timeout_ms = 300;
        let late = rig.settled(plan).await;
        assert_eq!(late.reason, Some(ProcessReason::StartTimeout));
        rig.processes.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_start_that_fails_says_why() {
        let rig = Rig::new().await;
        let ended = rig.settled(rig.plan("exit")).await;
        assert_eq!(ended.state, ProcessState::Failed);
        assert_eq!(ended.reason, Some(ProcessReason::ExitedBeforeReady));
        assert_eq!(ended.exit_code, Some(3));

        let mut plan = rig.plan("missing");
        plan.program = "/nonexistent/program".into();
        let missing = rig.processes.start(plan).await.unwrap();
        assert_eq!(missing.reason, Some(ProcessReason::ProgramNotFound));
        assert_eq!(missing.pid, None);

        let detached = rig.settled(rig.plan("detach")).await;
        assert_eq!(
            detached.reason,
            Some(ProcessReason::ListenerNotOwned),
            "{detached:?}"
        );
        // Left alone, because nothing proves whose it is. This one is ours.
        ask(detached.ports["http"], "/exit");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_port_that_is_lost_during_the_start_is_replaced() {
        let rig = Rig::new().await;
        let started = rig.processes.start(rig.plan("serve-late")).await.unwrap();
        let first = started.ports["http"];
        let thief = TcpListener::bind((Ipv4Addr::LOCALHOST, first)).unwrap();
        let ready = rig
            .until(&started.instance_id, |record| {
                record.state == ProcessState::Ready
            })
            .await;
        assert_ne!(ready.ports["http"], first);
        assert_eq!(ready.instance_id, started.instance_id);
        drop(thief);

        let holder = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let mut plan = rig.plan("serve");
        plan.ports[0].fixed = Some(holder.local_addr().unwrap().port());
        let fixed = rig.processes.start(plan).await.unwrap();
        assert_eq!(fixed.state, ProcessState::Failed);
        assert_eq!(fixed.reason, Some(ProcessReason::PortInUse));
        rig.processes.shutdown().await;
    }

    /// Linux only: elsewhere no table tells of connections.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_port_that_a_connection_took_is_replaced_too() {
        let rig = Rig::new().await;
        let started = rig.processes.start(rig.plan("serve-late")).await.unwrap();
        let first = started.ports["http"];
        let server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.bind((Ipv4Addr::LOCALHOST, first).into()).unwrap();
        let _connection = socket.connect(server.local_addr().unwrap()).await.unwrap();
        let ready = rig
            .until(&started.instance_id, |record| {
                record.state == ProcessState::Ready
            })
            .await;
        assert_ne!(ready.ports["http"], first);
        assert_eq!(ready.instance_id, started.instance_id);
        rig.processes.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_unhealthy_process_is_shown_and_left_running() {
        let rig = Rig::new().await;
        let ready = rig.settled(rig.plan("serve")).await;
        let port = ready.ports["http"];
        ask(port, "/break");
        let unhealthy = rig
            .until(&ready.instance_id, |record| {
                record.state == ProcessState::Unhealthy
            })
            .await;
        assert_eq!(unhealthy.reason, Some(ProcessReason::CheckFailed));
        assert_eq!(unhealthy.pid, ready.pid);
        ask(port, "/mend");
        let mended = rig
            .until(&ready.instance_id, |record| {
                record.state == ProcessState::Ready
            })
            .await;
        assert_eq!(mended.reason, None);

        ask(port, "/exit");
        let exited = rig
            .until(&ready.instance_id, |record| !record.state.is_live())
            .await;
        assert_eq!(exited.state, ProcessState::Exited, "{exited:?}");
        assert_eq!(exited.exit_code, Some(5));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_process_with_an_open_input_answers_what_it_is_told() {
        let rig = Rig::new().await;
        let mut plan = converse(&rig);
        plan.options = Some(serde_json::json!({ "params": { "mode": "dev" } }));
        let ready = rig.settled(plan.clone()).await;
        assert_eq!(ready.state, ProcessState::Ready, "{ready:?}");
        assert_eq!(ready.options, plan.options);
        let id = &ready.instance_id;

        rig.processes.write_input(id, "one\n", false).await.unwrap();
        let (text, next) = rig.answer(&ready, 0, "answer to one\n").await;
        // Standard error is for the user. Here it would break the protocol.
        assert!(!text.contains("got one"));
        let log = rig.output(&ready).await;
        assert!(log.contains("answer to one") && log.contains("got one"));

        // The waiting read ends with the answer, not with its time.
        let since = Instant::now();
        let (read, written) = tokio::join!(rig.answer(&ready, next, "two\n"), async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            rig.processes.write_input(id, "two\n", false).await
        });
        written.unwrap();
        assert_eq!(read.0, "answer to two\n");
        assert!(since.elapsed() < Duration::from_secs(5));
        let quiet = rig.read(&ready, OutputStream::Stdout, read.1, 50).await;
        assert_eq!((quiet.text.as_str(), quiet.ended), ("", false));

        // The end of the input is the process's business.
        rig.processes
            .write_input(id, "three\n", true)
            .await
            .unwrap();
        let ended = rig.until(id, |record| !record.state.is_live()).await;
        assert_eq!(
            (ended.state, ended.exit_code),
            (ProcessState::Exited, Some(0)),
            "{ended:?}"
        );
        let (text, next) = rig.answer(&ready, read.1, "no more input").await;
        assert!(text.contains("answer to three"));
        let mut rest = rig.read(&ready, OutputStream::Stdout, next, 5_000).await;
        while !rest.ended {
            rest = rig
                .read(&ready, OutputStream::Stdout, rest.next_offset, 5_000)
                .await;
        }
        let late = rig.processes.write_input(id, "four\n", false).await;
        assert_eq!(reason_of(late), ProcessReason::InputClosed);

        // A new start has new pipes, and offsets of its own.
        let next = rig.settled(plan).await;
        assert_eq!(&next.instance_id, id);
        rig.processes
            .write_input(id, "five\n", false)
            .await
            .unwrap();
        let (text, _) = rig.answer(&next, 0, "answer to five\n").await;
        assert!(!text.contains("answer to one"));
        rig.processes.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_waiting_reader_learns_that_the_process_was_stopped_or_started_again() {
        let rig = Rig::new().await;
        let plan = converse(&rig);
        let ready = rig.settled(plan.clone()).await;
        let from = rig.read(&ready, OutputStream::Stdout, 0, 500).await;
        let since = Instant::now();
        let (page, _) = tokio::join!(
            rig.read(&ready, OutputStream::Stdout, from.next_offset, 20_000),
            async {
                tokio::time::sleep(Duration::from_millis(100)).await;
                rig.processes.stop(&ready.instance_id, None).await.unwrap();
                rig.processes.start(plan).await.unwrap()
            }
        );
        let mut page = page;
        // What was still on its way comes first.
        while !page.ended {
            page = rig
                .read(&ready, OutputStream::Stdout, page.next_offset, 1_000)
                .await;
            assert!(since.elapsed() < Duration::from_secs(10));
            if page.started_at != from.started_at {
                break;
            }
        }
        assert!(since.elapsed() < Duration::from_secs(10));
        rig.processes.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_process_without_an_open_input_has_neither() {
        let rig = Rig::new().await;
        let plan = without_port(rig.plan("converse"), ReadyCheck::Alive { after_ms: 1 });
        let started = rig.processes.start(plan).await.unwrap();
        // It finds the end of its input at once.
        let ended = rig
            .until(&started.instance_id, |record| !record.state.is_live())
            .await;
        assert!(rig.output(&ended).await.contains("no more input"));
        let written = rig.processes.write_input(&ended.instance_id, "a", false);
        assert_eq!(reason_of(written.await), ProcessReason::InputClosed);
        let query = OutputQuery {
            stream: OutputStream::Stdout,
            from_offset: 0,
            max_bytes: 10,
            wait: Duration::ZERO,
        };
        let read = rig.processes.read_output(&ended.instance_id, query).await;
        assert_eq!(reason_of(read), ProcessReason::InputClosed);
        // The log is over as well, and says so without waiting.
        let since = Instant::now();
        let log = rig.read(&ended, OutputStream::Log, u64::MAX, 20_000).await;
        assert!(log.ended && log.text.is_empty());
        assert!(since.elapsed() < Duration::from_secs(5));
    }

    /// Nothing here limits how long a process is talked to. This proves it for
    /// longer than the ten minutes that a shell command may take.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "takes eleven minutes"]
    async fn a_process_still_answers_after_more_than_ten_minutes() {
        let rig = Rig::new().await;
        let mut plan = converse(&rig);
        plan.env
            .insert("PP_LIFE_SECS".into(), Template::Text("900".into()));
        let ready = rig.settled(plan).await;
        let since = Instant::now();
        let mut from = 0;
        for round in 0..=11 {
            let line = format!("round {round}\n");
            rig.processes
                .write_input(&ready.instance_id, &line, false)
                .await
                .unwrap();
            from = rig
                .answer(&ready, from, &format!("answer to {line}"))
                .await
                .1;
            if round < 11 {
                tokio::time::sleep(Duration::from_secs(60)).await;
            }
        }
        assert!(since.elapsed() >= Duration::from_secs(660));
        let same = rig.processes.get(&ready.instance_id).unwrap();
        assert_eq!((same.state, same.pid), (ProcessState::Ready, ready.pid));
        rig.processes.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_declared_signal_reaches_the_process() {
        let rig = Rig::new().await;
        let mut plan = without_port(
            rig.plan("interrupted"),
            ReadyCheck::Output {
                pattern: "inherited true".into(),
            },
        );
        plan.rules.stop_signal = StopSignal::Interrupt;
        plan.rules.stop_timeout_ms = 8_000;
        let ready = rig.settled(plan).await;
        assert_eq!(ready.state, ProcessState::Ready, "{ready:?}");
        let stopped = rig.processes.stop(&ready.instance_id, None).await.unwrap();
        assert_eq!(stopped.state, ProcessState::Stopped);
        assert!(rig.output(&stopped).await.contains("interrupted"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_process_that_ignores_the_signal_is_killed() {
        let rig = Rig::new().await;
        let ready = rig.settled(rig.plan("stubborn")).await;
        let since = Instant::now();
        let stopped = rig.processes.stop(&ready.instance_id, None).await.unwrap();
        assert_eq!(stopped.state, ProcessState::Stopped, "{stopped:?}");
        assert!(since.elapsed() >= Duration::from_millis(1_000));
        assert!(!runs(ready.pid.unwrap()));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn output_is_cut_and_a_flood_is_stopped() {
        let rig = Rig::new().await;
        let alive = ReadyCheck::Alive { after_ms: 50 };
        let ready = rig
            .settled(without_port(rig.plan("chatter"), alive.clone()))
            .await;
        let cut = rig
            .until(&ready.instance_id, |record| {
                record.output_offset >= 64 * 1024
            })
            .await;
        // The oldest output is gone, and the offsets do not start over.
        let page = rig.read(&cut, OutputStream::Log, 0, 0).await;
        assert!(page.from_offset >= cut.output_offset);
        assert!(page.next_offset > page.from_offset);
        assert!(!page.text.contains("line 0 "));

        let flood = rig.settled(without_port(rig.plan("flood"), alive)).await;
        let flood = rig
            .until(&flood.instance_id, |record| !record.state.is_live())
            .await;
        assert_eq!(flood.reason, Some(ProcessReason::OutputFlood), "{flood:?}");
        rig.processes.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn output_right_before_the_end_is_cut_as_well() {
        let rig = Rig::new().await;
        let alive = ReadyCheck::Alive { after_ms: 0 };
        let ready = rig.settled(without_port(rig.plan("burst"), alive)).await;
        let ended = rig
            .until(&ready.instance_id, |record| !record.state.is_live())
            .await;
        assert_eq!(ended.state, ProcessState::Exited, "{ended:?}");
        assert_eq!(rig.jobs.direct_log_len(ended.job_id.as_deref().unwrap()), 0);
        assert!(rig.output(&ended).await.contains("line 999 "));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn one_owner_cannot_run_too_many() {
        let rig = Rig::new().await;
        let alive = ReadyCheck::Alive { after_ms: 0 };
        let keyed = |key: usize| {
            let mut plan = without_port(rig.plan("print"), alive.clone());
            plan.key.key = key.to_string();
            plan
        };
        for key in 0..MAX_PROCESSES_PER_OWNER {
            rig.processes.start(keyed(key)).await.unwrap();
        }
        match rig.processes.start(keyed(99)).await.unwrap_err() {
            PersistentError::Refused(refusal) => {
                assert_eq!(refusal.reason, ProcessReason::LimitReached)
            }
            error => panic!("{error}"),
        }
        let mut other = keyed(99);
        other.key.owner_id = "other".into();
        rig.processes.start(other).await.unwrap();

        let stopped = rig
            .processes
            .stop_where(Some(ProcessReason::OwnerRemoved), |record| {
                record.key.owner_id == "owner"
            })
            .await;
        assert_eq!(stopped.len(), MAX_PROCESSES_PER_OWNER);
        assert!(stopped.iter().all(|record| {
            record.state == ProcessState::Stopped
                && record.reason == Some(ProcessReason::OwnerRemoved)
        }));
        let forgotten = rig.processes.forget_where(|_| true);
        assert_eq!(forgotten.len(), MAX_PROCESSES_PER_OWNER);
        assert_eq!(rig.processes.list().len(), 1);
        rig.processes.shutdown().await;
        assert!(rig.processes.start(keyed(1)).await.is_err());
    }

    /// Give everything up, as a restart of the app does, and start over.
    async fn next_host(rig: Rig, deadline_ms: i64) -> Rig {
        let known: Vec<_> = rig
            .processes
            .list()
            .iter()
            .filter_map(|record| rig.processes.releasable_process(record))
            .collect();
        let released = rig.processes.release(deadline_ms, &known).await;
        assert_eq!(released, known);
        assert!(released.iter().all(|process| runs(process.pid)));
        assert!(rig.jobs.shutdown().await.unwrap().is_empty());
        Rig::on(rig.dir).await
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_released_process_goes_on_under_the_next_host() {
        let rig = Rig::new().await;
        let plan = rig.plan("serve");
        let ready = rig.settled(plan.clone()).await;
        let port = ready.ports["http"];

        let rig = next_host(rig, now_ms() + 60_000).await;
        let kept = rig.processes.get(&ready.instance_id).unwrap();
        assert_eq!((kept.state, kept.pid), (ProcessState::Ready, ready.pid));
        assert!(kept.released_until.is_some());
        assert_eq!(rig.processes.confirm(|_| true).len(), 1);
        assert!(rig.processes.confirm(|_| true).is_empty());
        // A request for the same process finds it.
        assert_eq!(rig.processes.start(plan).await.unwrap().pid, ready.pid);
        // It is still checked, and its output can still be read.
        ask(port, "/break");
        rig.until(&ready.instance_id, |record| {
            record.state == ProcessState::Unhealthy
        })
        .await;
        assert!(rig.output(&ready).await.contains("listening on"));

        let stopped = rig.processes.stop(&ready.instance_id, None).await.unwrap();
        assert_eq!(stopped.state, ProcessState::Stopped, "{stopped:?}");
        assert_eq!(ask(port, "/"), "");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_released_process_that_nobody_confirms_is_stopped() {
        let rig = Rig::new().await;
        let ready = rig.settled(rig.plan("serve")).await;
        let rig = next_host(rig, now_ms() + 1_500).await;
        let expired = rig
            .until(&ready.instance_id, |record| !record.state.is_live())
            .await;
        assert_eq!(expired.reason, Some(ProcessReason::HandoverExpired));
        assert_eq!(ask(ready.ports["http"], "/"), "");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn the_watcher_ends_what_no_host_came_for() {
        let rig = Rig::new().await;
        let ready = rig.settled(rig.plan("serve")).await;
        let pause = Duration::from_secs(1);
        let kept = rig.processes.hand_over_within(Duration::ZERO, pause).await;
        assert_eq!(kept, 1);
        rig.processes.shutdown().await;
        assert!(rig.jobs.shutdown().await.unwrap().is_empty());
        let record = rig.processes.get(&ready.instance_id).unwrap();
        assert_eq!(record.state, ProcessState::Ready);
        let since = Instant::now();
        while !ask(ready.ports["http"], "/").is_empty() {
            assert!(since.elapsed() < Duration::from_secs(8));
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let rig = Rig::on(rig.dir).await;
        let found = rig.processes.get(&ready.instance_id).unwrap();
        assert!(!found.state.is_live(), "{found:?}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_host_that_comes_in_time_sends_the_watcher_away() {
        let rig = Rig::new().await;
        let ready = rig.settled(rig.plan("serve")).await;
        let pause = Duration::from_secs(1);
        let kept = rig
            .processes
            .hand_over_within(Duration::from_secs(3), pause)
            .await;
        assert_eq!(kept, 1);
        let markers = |rig: &Rig| {
            std::fs::read_dir(rig.dir.path().join("logs"))
                .unwrap()
                .flatten()
                .filter(|entry| entry.file_name().to_string_lossy().starts_with("handover-"))
                .count()
        };
        assert_eq!(markers(&rig), 1);
        let rig = Rig::on(rig.dir).await;
        assert_eq!(markers(&rig), 0);
        assert_eq!(rig.processes.confirm(|_| true).len(), 1);
        tokio::time::sleep(Duration::from_secs(5)).await;
        assert!(ask(ready.ports["http"], "/").ends_with("ready"));
        rig.processes.shutdown().await;
        assert_eq!(ask(ready.ports["http"], "/"), "");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_process_with_an_open_input_is_stopped_with_its_host() {
        let rig = Rig::new().await;
        let server = rig.settled(rig.plan("serve")).await;
        let driven = rig.settled(converse(&rig)).await;
        assert_eq!(rig.processes.releasable(), 1);
        let kept = rig
            .processes
            .hand_over_within(Duration::from_secs(3), Duration::from_secs(1))
            .await;
        assert_eq!(kept, 1);
        assert!(runs(server.pid.unwrap()));
        assert!(!runs(driven.pid.unwrap()));

        let rig = Rig::on(rig.dir).await;
        let found = rig.processes.get(&driven.instance_id).unwrap();
        assert_eq!(found.state, ProcessState::Stopped, "{found:?}");
        // Its log is still there. What it said to its owner is not.
        assert!(rig.output(&found).await.contains("running 1 test"));
        let said = rig.read(&found, OutputStream::Stdout, 0, 0).await;
        assert!(said.ended && said.text.is_empty());
        rig.processes.confirm(|_| true);
        rig.processes.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_process_that_the_watcher_does_not_know_is_stopped() {
        let rig = Rig::new().await;
        let ready = rig.settled(rig.plan("serve")).await;
        let known = rig.processes.releasable_process(&ready).unwrap();
        let other = ReleasedProcess {
            process_started_at: known.process_started_at + 60,
            ..known
        };
        assert!(rig
            .processes
            .release(now_ms() + 60_000, &[other])
            .await
            .is_empty());
        let stopped = rig.processes.get(&ready.instance_id).unwrap();
        assert_eq!(stopped.state, ProcessState::Stopped);
        assert_eq!(ask(ready.ports["http"], "/"), "");
        assert_eq!(rig.processes.hand_over().await, 0);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn what_a_crash_leaves_behind_is_stopped() {
        let rig = Rig::new().await;
        let ready = rig.settled(rig.plan("serve")).await;
        // The host lost the process without a word to anybody.
        let instance = rig.processes.instance(&ready.instance_id).unwrap();
        instance.released.store(true, Ordering::SeqCst);
        rig.jobs
            .release_direct(ready.job_id.as_deref().unwrap())
            .unwrap();
        assert!(ask(ready.ports["http"], "/").ends_with("ready"));

        let rig = Rig::on(rig.dir).await;
        let found = rig.processes.get(&ready.instance_id).unwrap();
        assert_eq!(found.state, ProcessState::Stopped, "{found:?}");
        assert_eq!(found.reason, Some(ProcessReason::Interrupted));
        assert_eq!(ask(ready.ports["http"], "/"), "");
    }

    /// Refuse every change of a stored instance, or allow it again. A first
    /// record can still be stored.
    fn refuse_changes(rig: &Rig, on: bool) {
        let sql = if on {
            "CREATE TRIGGER refuse BEFORE UPDATE ON persistent_processes
             BEGIN SELECT RAISE(ABORT, 'refused'); END"
        } else {
            "DROP TRIGGER refuse"
        };
        rig.processes.store.conn.lock().execute_batch(sql).unwrap();
    }

    fn stored(rig: &Rig, instance_id: &str) -> ProcessRecord {
        let rows = rig.processes.store.list_processes().unwrap();
        rows.into_iter()
            .find(|record| record.instance_id == instance_id)
            .unwrap()
    }

    /// Lose the process as a crash does: nothing here touches it any more.
    fn lose(rig: &Rig, record: &ProcessRecord) {
        let instance = rig.processes.instance(&record.instance_id).unwrap();
        instance.released.store(true, Ordering::SeqCst);
        rig.jobs
            .release_direct(record.job_id.as_deref().unwrap())
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_start_that_cannot_be_stored_fails_and_leaves_no_process() {
        let rig = Rig::new().await;
        let query_only = |on: &str| {
            let sql = format!("PRAGMA query_only = {on}");
            rig.processes.store.conn.lock().execute_batch(&sql).unwrap();
        };
        query_only("ON");
        let refused = rig.processes.start(rig.plan("serve")).await;
        assert!(
            matches!(refused, Err(PersistentError::Job(_))),
            "{refused:?}"
        );
        query_only("OFF");
        assert!(rig.processes.list().is_empty(), "nothing was recorded");

        // The process exists already when its record cannot name it.
        refuse_changes(&rig, true);
        let refused = rig.processes.start(rig.plan("serve")).await;
        assert!(
            matches!(refused, Err(PersistentError::Job(_))),
            "{refused:?}"
        );
        let failed = rig.processes.list().remove(0);
        assert_eq!(failed.state, ProcessState::Failed);
        assert!(failed.unsaved);
        assert_eq!(rig.jobs.running_count(), 0);
        assert!(rig.jobs.list_live().unwrap().is_empty());
        refuse_changes(&rig, false);
        let saved = rig
            .until(&failed.instance_id, |record| !record.unsaved)
            .await;
        assert_eq!(stored(&rig, &failed.instance_id), saved);
        assert_eq!(saved.state, ProcessState::Failed);
        assert!(rig.settled(rig.plan("serve")).await.state == ProcessState::Ready);
        rig.processes.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_running_process_goes_on_while_its_changes_cannot_be_stored() {
        let rig = Rig::new().await;
        let ready = rig.settled(rig.plan("serve")).await;
        refuse_changes(&rig, true);
        ask(ready.ports["http"], "/break");
        let shown = rig
            .until(&ready.instance_id, |record| {
                record.state == ProcessState::Unhealthy
            })
            .await;
        assert!(shown.unsaved);
        assert!(runs(ready.pid.unwrap()));
        assert_eq!(stored(&rig, &ready.instance_id).state, ProcessState::Ready);
        refuse_changes(&rig, false);
        rig.until(&ready.instance_id, |record| !record.unsaved)
            .await;
        assert_eq!(
            stored(&rig, &ready.instance_id).state,
            ProcessState::Unhealthy
        );
        // Whoever shows it hears of both, in the order of the revisions.
        let told: Vec<_> = rig
            .changes
            .lock()
            .iter()
            .filter(|record| record.state == ProcessState::Unhealthy)
            .map(|record| (record.revision, record.unsaved))
            .collect();
        assert!(
            told.first().unwrap().1 && !told.last().unwrap().1,
            "{told:?}"
        );
        assert!(told.windows(2).all(|pair| pair[0].0 < pair[1].0));
        rig.processes.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_handover_that_cannot_be_stored_stops_the_process_instead() {
        let rig = Rig::new().await;
        let ready = rig.settled(rig.plan("serve")).await;
        refuse_changes(&rig, true);
        assert_eq!(rig.processes.hand_over().await, 0);
        let stopped = rig.processes.get(&ready.instance_id).unwrap();
        assert_eq!(stopped.state, ProcessState::Stopped);
        assert!(!runs(ready.pid.unwrap()));
        refuse_changes(&rig, false);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_process_that_no_record_names_is_found_after_a_crash() {
        let rig = Rig::new().await;
        let ready = rig.settled(rig.plan("serve")).await;
        lose(&rig, &ready);
        // The crash came after the start and before its record.
        rig.processes
            .store
            .conn
            .lock()
            .execute_batch(
                "UPDATE persistent_processes SET state = 'starting', job_id = NULL, pid = NULL",
            )
            .unwrap();
        let rig = Rig::on(rig.dir).await;
        let found = rig.processes.get(&ready.instance_id).unwrap();
        assert_eq!(found.state, ProcessState::Stopped, "{found:?}");
        assert_eq!(found.reason, Some(ProcessReason::Interrupted));
        assert!(!runs(ready.pid.unwrap()));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn an_unconfirmed_stop_is_tried_again_by_the_next_host() {
        let rig = Rig::new().await;
        let ready = rig.settled(rig.plan("serve")).await;
        let instance = rig.processes.instance(&ready.instance_id).unwrap();
        rig.processes
            .set_unconfirmed(&instance, "no answer")
            .unwrap();
        let second = rig.processes.start(rig.plan("serve")).await;
        assert_eq!(reason_of(second), ProcessReason::StopUnconfirmed);
        lose(&rig, &ready);

        let rig = Rig::on(rig.dir).await;
        let found = rig.processes.get(&ready.instance_id).unwrap();
        assert_eq!((found.state, found.reason), (ProcessState::Stopped, None));
        assert!(!runs(ready.pid.unwrap()));
        assert_eq!(ask(ready.ports["http"], "/"), "");
    }

    /// The leader ends, and a descendant in its group goes on.
    async fn leaves_a_descendant(rig: &Rig) -> (ProcessRecord, u32) {
        let mut plan = without_port(rig.plan("family"), ReadyCheck::Alive { after_ms: 1 });
        plan.program = "/bin/sh".into();
        plan.args = ["-c", "sleep 60 & echo child $!; wait"]
            .map(|arg| Template::Text(arg.into()))
            .to_vec();
        let ready = rig.settled(plan).await;
        let child = loop {
            let said = rig.output(&ready).await;
            if let Some(pid) = said
                .strip_prefix("child ")
                .and_then(|pid| pid.trim().parse().ok())
            {
                break pid;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        lose(rig, &ready);
        // SAFETY: a process that this test started.
        unsafe { libc::kill(ready.pid.unwrap() as libc::pid_t, libc::SIGKILL) };
        (ready, child)
    }

    fn mark_unconfirmed(rig: &Rig, seen_at: i64) {
        rig.processes
            .store
            .conn
            .lock()
            .execute(
                "UPDATE persistent_processes
                    SET state = 'failed', reason = 'stop_unconfirmed', ended_at_ms = ?1",
                [seen_at],
            )
            .unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_descendant_of_an_unconfirmed_stop_is_stopped_after_a_restart() {
        let rig = Rig::new().await;
        let (ready, child) = leaves_a_descendant(&rig).await;
        // Later than the start of the descendant, so it was in the group.
        mark_unconfirmed(&rig, now_ms() + 5_000);
        let rig = Rig::on(rig.dir).await;
        let found = rig.processes.get(&ready.instance_id).unwrap();
        assert_eq!((found.state, found.reason), (ProcessState::Stopped, None));
        assert!(!runs(child));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_group_that_cannot_be_recognised_is_kept_in_the_list_and_not_signalled() {
        let rig = Rig::new().await;
        let (ready, child) = leaves_a_descendant(&rig).await;
        // Everything in the group is younger: it may be another program's.
        mark_unconfirmed(&rig, ready.started_at - 60_000);
        let rig = Rig::on(rig.dir).await;
        let found = rig.processes.get(&ready.instance_id).unwrap();
        assert_eq!(found.reason, Some(ProcessReason::StopUnconfirmed));
        let again = rig.processes.stop(&ready.instance_id, None).await.unwrap();
        assert_eq!(again.reason, Some(ProcessReason::StopUnconfirmed));
        assert_eq!(again.ended_at, found.ended_at);
        assert!(runs(child));
        assert_eq!(rig.processes.shutdown().await.len(), 1);

        // Its end clears it up without anybody asking.
        // SAFETY: a process that this test started.
        unsafe { libc::kill(child as libc::pid_t, libc::SIGKILL) };
        let gone = rig
            .until(&ready.instance_id, |record| record.reason.is_none())
            .await;
        assert_eq!(gone.state, ProcessState::Stopped);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_directory_stays_while_a_process_in_it_may_still_run() {
        let rig = Rig::new().await;
        let (ready, child) = leaves_a_descendant(&rig).await;
        rig.processes
            .store()
            .approve_process("account", "owner", "declaration", &ready.key.root, 1)
            .unwrap();
        // Everything in the group is younger: nobody can prove whose it is.
        mark_unconfirmed(&rig, ready.started_at - 60_000);
        let rig = Rig::on(rig.dir).await;
        let root = PathBuf::from(&ready.key.root);
        let approved = || {
            rig.processes
                .store()
                .process_approved("account", "owner", "declaration", &ready.key.root)
                .unwrap()
        };

        assert_eq!(rig.processes.roots_in_use(), std::slice::from_ref(&root));
        assert!(rig.processes.claim_idle_root(&root).is_err());
        let still = rig.processes.hold_root(&root).await.err().unwrap();
        assert_eq!(
            still.processes,
            [RunningProcess {
                label: ready.label.clone(),
                pid: ready.pid,
            }]
        );
        assert_eq!(
            still.to_string(),
            format!(
                r#"processes_still_running: [{{"label":"{}","pid":{}}}]"#,
                ready.label,
                ready.pid.unwrap()
            )
        );
        assert!(rig.processes.get(&ready.instance_id).is_some());
        assert!(approved());

        // SAFETY: a process that this test started.
        unsafe { libc::kill(child as libc::pid_t, libc::SIGKILL) };
        let deadline = Instant::now() + Duration::from_secs(10);
        while runs(child) {
            assert!(Instant::now() < deadline);
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        rig.processes.hold_root(&root).await.unwrap().forget();
        assert_eq!(rig.processes.get(&ready.instance_id), None);
        assert!(!approved());
        assert!(rig.processes.roots_in_use().is_empty());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn nothing_starts_in_a_directory_that_is_being_removed() {
        let rig = Rig::new().await;
        let real = rig.dir.path().canonicalize().unwrap();
        let plan = |root: &str| {
            let mut plan = without_port(rig.plan("print"), ReadyCheck::Alive { after_ms: 1 });
            plan.key.root = real.join(root).to_string_lossy().into_owned();
            plan
        };
        let tree = rig.dir.path().join("tree");
        let hold = rig.processes.hold_root(&tree).await.unwrap();
        // Held twice, as by two removals at once: the first one that ends does
        // not open the directory again.
        drop(rig.processes.claim_idle_root(&tree).ok().unwrap());
        let refused = rig.processes.start(plan("tree/packages/app")).await;
        assert_eq!(reason_of(refused), ProcessReason::OwnerRemoved);
        assert!(rig.processes.list().is_empty());
        let beside = rig.settled(plan("tree-2")).await;
        assert_eq!(beside.state, ProcessState::Ready);

        drop(hold);
        let inside = rig.settled(plan("tree/packages/app")).await;
        assert_eq!(inside.state, ProcessState::Ready);
        assert!(rig.processes.claim_idle_root(&tree).is_err());
        // A claim that was refused leaves the directory open.
        assert!(rig.processes.held_roots.lock().is_empty());
        rig.processes.shutdown().await;
    }

    #[test]
    fn the_shown_command_is_what_the_user_would_type() {
        let plan = StartPlan {
            key: InstanceKey {
                account_id: String::new(),
                owner_id: String::new(),
                declaration_id: String::new(),
                scope: ProcessScope::App,
                root: String::new(),
                key: String::new(),
            },
            label: String::new(),
            declaration_digest: String::new(),
            options_digest: String::new(),
            options: None,
            program: "/usr/local/bin/serve".into(),
            args: vec![
                Template::Text("it's here".into()),
                Template::Port {
                    name: "http".into(),
                    prefix: "--port=".into(),
                },
                Template::Text(String::new()),
            ],
            cwd: PathBuf::new(),
            env: BTreeMap::new(),
            ports: Vec::new(),
            port_block: None,
            rules: super::store::tests::record("a", "/").rules,
        };
        let ports = BTreeMap::from([("http".to_string(), 4100)]);
        assert_eq!(
            command_line(&plan, &ports),
            r"serve 'it'\''s here' --port=4100 ''"
        );
        assert!(command_line(&plan, &BTreeMap::new()).contains("--port=<http>"));
    }
}
