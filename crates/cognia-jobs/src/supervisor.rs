//! The job supervisor: spawn, observe, and reap background commands.
//!
//! Two properties distinguish this from the sidecar registry it replaces:
//!
//! 1. **Process groups.** Children are spawned into their own session
//!    (`setsid`) so a kill signals the whole tree. The previous implementation
//!    called `child.kill()` on the wrapper shell, which left `sh -c "pnpm dev"`
//!    grandchildren alive holding their ports while reporting success.
//! 2. **Lifetime is owner-scoped, not session-scoped.** A job owned by a
//!    scheduled task outlives the chat turn that created it.
//!
//! Locking discipline: `parking_lot` mutexes are taken, cloned out of, and
//! released — never held across an `.await`. Group handles retain their Child
//! under a short lock; lifecycle observation never reaps the pinned leader.
//! Final teardown revokes signal authority before retiring the group.

use std::collections::{HashMap, HashSet, VecDeque};
#[cfg(unix)]
use std::os::unix::process::ExitStatusExt;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use cognia_net::proxy_config::application;
use parking_lot::Mutex;
use tokio::io::AsyncReadExt;
use tokio::sync::Notify;

use crate::identity::{JobProcess, ProcessIdentity, ProcessState};
use crate::limits::{
    next_save_retry, COMPLETION_REAP_MAX_INTERVAL, DETACHED_JOB_NOTICE, DETACHED_JOB_TTL,
    EXIT_TAIL_DRAIN_GRACE, HISTORY_AGE, HISTORY_ROWS, JOB_OUTPUT_TAIL_BYTES, MAX_JOBS_GLOBAL,
    MAX_JOBS_PER_SESSION, MAX_LOG_BYTES_GLOBAL, MAX_RETIRED_OWNER_RECORDS, OWNERLESS_LOG_AGE,
    SAVE_RETRY_MIN,
};
use crate::output::JobOutput;
use crate::pipes::JobPipes;
use crate::store::{JobEnd, JobStore, StartTerms};
use crate::types::{
    now_ms, JobDelivery, JobError, JobExit, JobExpiring, JobOrigin, JobOutputSlice, JobOwner,
    JobRecord, JobStatus, JobStopCause, Result, SettledAt, SpawnJobRequest, StopReceipt,
};

/// Ends in one answer of a reconciliation. Each brings the end of its output.
pub(crate) const SETTLEMENTS_PER_PAGE: usize = 50;

/// How long a killed process group gets to exit on SIGTERM before SIGKILL.
const KILL_ESCALATION: Duration = Duration::from_secs(3);

/// How long after SIGKILL a group may take to be gone.
const STOP_PROOF_GRACE: Duration = Duration::from_millis(500);

/// How often output that a job writes to its log itself is looked at while a
/// reader waits. Nothing reports those writes.
const DIRECT_OUTPUT_POLL: Duration = Duration::from_millis(250);

/// How a job is asked to end before its group is killed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct StopPolicy {
    /// The first signal on Unix. Other systems end the process tree at once.
    pub(crate) signal: StopSignal,
    /// How long the group gets before SIGKILL.
    pub(crate) grace: Duration,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StopSignal {
    Terminate,
    Interrupt,
}

impl Default for StopPolicy {
    fn default() -> Self {
        Self {
            signal: StopSignal::Terminate,
            grace: KILL_ESCALATION,
        }
    }
}

/// What a persistent process needs that a background job does not.
struct DirectJob {
    stop: StopPolicy,
    /// Keeps signal authority over the group until it is proven empty, also
    /// after the leader ended.
    group_owner: String,
    /// Set for a process that its owner talks to. Its standard output then goes
    /// through this host, which writes it to the log as well.
    pipes: Option<Arc<JobPipes>>,
}

/// How often an adopted job's process is looked at. It is not a child, so
/// nothing reports its end.
const ADOPTED_POLL: Duration = Duration::from_millis(500);

/// Live state for a running job. Terminal jobs drop theirs and are served
/// entirely from the store plus the on-disk log.
///
/// "Terminal" here means settled AND drained: the row settles as soon as the
/// direct child exits, but a grandchild can still hold the stdout/stderr pipes
/// open, so the entry (and its ring buffer) is only removed once both pumps
/// have hit EOF and the log is flushed. Removing it earlier would send
/// `read` to the on-disk log while bytes were still landing in an orphaned
/// `JobOutput`.
struct LiveJob {
    output: Arc<Mutex<JobOutput>>,
    /// Fires whenever output lands or the job settles — drives long-polling
    /// without a sleep loop.
    notify: Arc<Notify>,
    killed: Arc<AtomicBool>,
    /// Who asked for the stop first. Stored with the end, in case it could not
    /// be stored when the stop began.
    stopped_by: Mutex<Option<JobStopCause>>,
    /// The job writes its log file itself; `output` only reads it.
    direct: bool,
    stop: Mutex<StopPolicy>,
    /// Which proxy policy the job runs under, for as long as it is live.
    _proxy: application::OwnerRegistration,
}

/// Listener invoked once per job when it reaches a terminal state.
///
/// The Tauri layer uses this to emit `job:exited` onto the scheduler event bus
/// and to wake any registered `Monitor`.
pub type ExitListener = Arc<dyn Fn(JobExit) + Send + Sync>;

/// Listener invoked once when a job has little time left.
pub type ExpiringListener = Arc<dyn Fn(JobExpiring) + Send + Sync>;

/// The process a job runs as, and the leader of its group.
enum Leader {
    Child(tokio::process::Child),
    /// Started by an earlier lifetime of this host. Nothing pins its pid, so
    /// it is checked against its start time before anything is concluded from
    /// the number or sent to it.
    Adopted(ProcessIdentity),
}

/// The end of a leader. `code` is `None` when a signal ended it, or when its
/// exit status was not this process's to read.
#[derive(Clone, Copy)]
struct LeaderExit {
    code: Option<i32>,
}

// WNOWAIT observes lifecycle without reaping: the Child pins pid/pgid until
// final teardown. Signals and retirement are serialized under the group lock.
struct JobGroup {
    leader: Leader,
    pid: Option<u32>,
    owned: bool,
    empty: bool,
    exit: Option<LeaderExit>,
    /// Somebody asked for its end and waits for the proof.
    stop_requested: bool,
}
impl JobGroup {
    /// The group of a job an earlier lifetime started, if its process still
    /// runs. A leader that ended leaves nothing to recognise its group by, so
    /// a group with only its descendants left is not taken over. The one
    /// exception is [`JobSupervisor::regain_group`].
    fn adopt(process: ProcessIdentity) -> Option<Self> {
        if process.state() != ProcessState::Running {
            return None;
        }
        #[cfg(unix)]
        if unsafe { libc::getpgid(process.pid as libc::pid_t) } != process.pid as libc::pid_t {
            return None;
        }
        Some(Self {
            leader: Leader::Adopted(process),
            pid: Some(process.pid),
            owned: true,
            empty: false,
            exit: None,
            stop_requested: false,
        })
    }

    /// Whether anything of the group still runs. An exited leader does not
    /// count, although it keeps the group signalable until it is reaped, so
    /// `false` is no stop proof.
    fn has_live_member(&mut self) -> bool {
        if self.observe().ok().flatten().is_none() {
            return !self.empty;
        }
        if !cfg!(unix) || !self.probe() {
            return false;
        }
        #[cfg(unix)]
        return self.pid.and_then(group_has_other_members).unwrap_or(true);
        #[cfg(not(unix))]
        false
    }

    /// Bring an adopted group up to date. While its members live, no new
    /// process gets the leader's pid. Another process with that pid therefore
    /// proves the group is gone, and that the number is no longer ours.
    fn refresh_adopted(&mut self) {
        let Leader::Adopted(process) = &self.leader else {
            return;
        };
        if self.pid.is_none() {
            return;
        }
        match process.state() {
            ProcessState::Running => return,
            ProcessState::Gone => {}
            ProcessState::Replaced => {
                self.pid = None;
                self.owned = false;
                self.empty = true;
            }
        }
        self.exit.get_or_insert(LeaderExit { code: None });
    }

    fn observe(&mut self) -> std::io::Result<Option<LeaderExit>> {
        self.refresh_adopted();
        if self.exit.is_some() {
            return Ok(self.exit);
        }
        let Leader::Child(child) = &mut self.leader else {
            return Ok(None);
        };
        #[cfg(unix)]
        let status = if self.owned {
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            let pid = self
                .pid
                .ok_or_else(|| std::io::Error::other("missing child identity"))?;
            if unsafe {
                libc::waitid(
                    libc::P_PID,
                    pid,
                    &mut info,
                    libc::WEXITED | libc::WNOWAIT | libc::WNOHANG,
                )
            } == -1
            {
                return Err(std::io::Error::last_os_error());
            }
            if unsafe { info.si_pid() } == 0 {
                None
            } else {
                let code = unsafe { info.si_status() };
                Some(std::process::ExitStatus::from_raw(
                    if info.si_code == libc::CLD_EXITED {
                        code << 8
                    } else {
                        code
                    },
                ))
            }
        } else {
            child.try_wait()?
        };
        #[cfg(not(unix))]
        let status = child.try_wait()?;
        self.exit = status.map(|status| LeaderExit {
            code: status.code(),
        });
        Ok(self.exit)
    }
    fn probe(&mut self) -> bool {
        self.refresh_adopted();
        if self.empty {
            return false;
        }
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            if unsafe { libc::kill(-(pid as i32), 0) } == -1
                && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
            {
                self.pid = None;
                self.owned = false;
                self.empty = true;
                return false;
            }
        }
        true
    }
    fn signal_with(&mut self, signal: i32, send: impl FnOnce(u32, i32)) {
        if self.owned && self.probe() {
            if let Some(pid) = self.pid {
                send(pid, signal);
            }
        }
    }
    fn signal(&mut self, signal: i32) {
        #[cfg(unix)]
        self.signal_with(signal, |pid, signal| unsafe {
            libc::kill(-(pid as i32), signal);
        });
        #[cfg(not(unix))]
        {
            let _ = signal;
            self.refresh_adopted();
            if self.owned {
                #[cfg(windows)]
                if let Some(pid) = match &self.leader {
                    Leader::Child(child) => child.id(),
                    Leader::Adopted(process) => self.exit.is_none().then_some(process.pid),
                } {
                    cognia_core::process_probe::terminate_windows_process_tree(pid);
                }
                self.start_kill();
            }
        }
    }
    fn retire(&mut self) {
        // Final best effort while the leader still pins ownership. Outstanding
        // waiter/kill handles lose signal authority before the owner retires.
        #[cfg(unix)]
        self.signal(libc::SIGKILL);
        #[cfg(not(unix))]
        self.signal(9);
        self.reap_for_teardown();
        self.owned = false;
        self.pid = None;
    }

    fn reap_for_teardown(&mut self) {
        if self.observe().ok().flatten().is_some() {
            // Final teardown handoff: no signal can use this identity again.
            self.owned = false;
            if let Leader::Child(child) = &mut self.leader {
                let _ = child.try_wait();
            }
        }
    }

    #[cfg(not(unix))]
    fn start_kill(&mut self) {
        if let Leader::Child(child) = &mut self.leader {
            let _ = child.start_kill();
        }
    }
}

impl Drop for JobGroup {
    fn drop(&mut self) {
        self.signal(9);
    }
}

/// Completion reap (ADR-0244). Runs in a job's waiter after its leader exited
/// and its pipes drained, so a long-running Host keeps no zombie leader, `Child`,
/// `JobGroup` or origin for work that has ended.
///
/// - Ownership that owes no stop proof (a plain App or scheduler job) retires
///   at once: the leader is reaped and its signal authority dropped, as before
///   WP1. A survivor that left the group's pipes is no longer the job's. While
///   somebody waits for the end of the group, it owes that proof.
/// - Proof-owing ownership (origin-attributed, including session-owned) keeps
///   the zombie leader pinning the pgid while any other member lives, so
///   disposal can still signal it. When member enumeration finds none, the
///   leader is reaped and the group probed: only ESRCH records it as ended
///   empty (an owner-scoped record folded into the owner's proof on
///   disposal). Without ESRCH the group stays unconfirmed and is re-probed.
/// - A group whose authority was already retired without proof only has its
///   leader reaped; its unconfirmed record stays for disposal to fold.
#[cfg(unix)]
async fn reap_completed_group(
    job_id: String,
    group: Arc<Mutex<JobGroup>>,
    groups: Arc<Mutex<HashMap<String, Arc<Mutex<JobGroup>>>>>,
    origins: Arc<Mutex<HashMap<String, JobOrigin>>>,
    reaped: Arc<Mutex<HashMap<String, String>>>,
    proof_owner: Option<String>,
) {
    let mut interval = Duration::from_millis(20);
    loop {
        let (pid, empty) = {
            let group = group.lock();
            (group.pid, group.empty)
        };
        let owes_proof = proof_owner.is_some() || group.lock().stop_requested;
        let retired_unconfirmed = pid.is_none() && !empty;
        // Enumeration only says when to try: it is not a stop proof.
        let looks_empty = pid.is_some_and(|pgid| group_has_other_members(pgid) == Some(false));
        if !owes_proof || retired_unconfirmed || empty || looks_empty {
            // Decide under the locks; every guard is released before any await.
            let finished = {
                let mut map = groups.lock();
                let current = map
                    .get(&job_id)
                    .is_some_and(|tracked| Arc::ptr_eq(tracked, &group));
                let confirmed_empty = {
                    let mut group = group.lock();
                    // The leader's exit is already observed: this only reaps it
                    // and drops signal authority. Its number stays a probe target.
                    group.reap_for_teardown();
                    // Proof is the group probe's ESRCH after the leader is gone.
                    group.empty || (group.pid.is_some() && !group.probe())
                };
                if owes_proof && !retired_unconfirmed && !confirmed_empty && current {
                    // A member the enumeration missed (or could not see) still
                    // runs: keep the unconfirmed group and probe until ESRCH.
                    None
                } else {
                    let removed = current && (!owes_proof || confirmed_empty);
                    if removed {
                        {
                            let mut group = group.lock();
                            group.owned = false;
                            group.pid = None;
                            group.empty |= confirmed_empty;
                        }
                        map.remove(&job_id);
                        if confirmed_empty {
                            // A returned job has another one than it started with.
                            let owner = origins
                                .lock()
                                .get(&job_id)
                                .map(|origin| origin.session_id.clone())
                                .or_else(|| proof_owner.clone());
                            if let Some(owner) = owner {
                                reaped.lock().insert(job_id.clone(), owner);
                            }
                        }
                    }
                    Some(removed)
                }
            };
            match finished {
                Some(removed) => {
                    if removed {
                        origins.lock().remove(&job_id);
                    }
                    return;
                }
                None => {
                    tokio::time::sleep(interval).await;
                    interval = (interval * 2).min(COMPLETION_REAP_MAX_INTERVAL);
                    continue;
                }
            }
        }
        tokio::time::sleep(interval).await;
        interval = (interval * 2).min(COMPLETION_REAP_MAX_INTERVAL);
        // Disposal or shutdown retired this identity meanwhile.
        if !groups
            .lock()
            .get(&job_id)
            .is_some_and(|tracked| Arc::ptr_eq(tracked, &group))
        {
            group.lock().reap_for_teardown();
            return;
        }
    }
}

/// Whether any process other than the exited, unreaped leader still belongs to
/// process group `pgid`. A zombie leader keeps the group signalable on Linux,
/// so `kill(-pgid, 0)` cannot answer this. `None` where members cannot be
/// enumerated; the caller then keeps the leader pinned.
#[cfg(unix)]
fn group_has_other_members(pgid: u32) -> Option<bool> {
    group_members(pgid).map(|members| !members.is_empty())
}

/// The processes in group `pgid`, without its leader.
#[cfg(target_os = "linux")]
fn group_members(pgid: u32) -> Option<Vec<u32>> {
    let mut members = Vec::new();
    for entry in std::fs::read_dir("/proc").ok()?.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<u32>().ok())
        else {
            continue;
        };
        if pid == pgid {
            continue;
        }
        // A process that exits mid-scan simply has no stat file any more.
        let Ok(stat) = std::fs::read_to_string(entry.path().join("stat")) else {
            continue;
        };
        // Fields after the parenthesised command: state ppid pgrp ...
        let pgrp = stat
            .rfind(')')
            .and_then(|end| stat[end + 1..].split_whitespace().nth(2))
            .and_then(|field| field.parse::<u32>().ok());
        if pgrp == Some(pgid) {
            members.push(pid);
        }
    }
    Some(members)
}

#[cfg(target_os = "macos")]
fn group_members(pgid: u32) -> Option<Vec<u32>> {
    let mut pids = vec![0 as libc::pid_t; 1024];
    let size = (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
    let count =
        unsafe { libc::proc_listpgrppids(pgid as libc::pid_t, pids.as_mut_ptr().cast(), size) };
    if count < 0 {
        return None;
    }
    // A full buffer still lists some non-leader member, so truncation is safe.
    Some(
        pids.iter()
            .take((count as usize).min(pids.len()))
            .filter(|&&pid| pid > 0 && pid as u32 != pgid)
            .map(|&pid| pid as u32)
            .collect(),
    )
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
fn group_members(_pgid: u32) -> Option<Vec<u32>> {
    None
}

pub struct JobSupervisor {
    store: Arc<JobStore>,
    log_dir: PathBuf,
    /// Shared with each job's waiter task, which removes the entry once the
    /// job is settled and its output has drained.
    live: Arc<Mutex<HashMap<String, Arc<LiveJob>>>>,
    process_groups: Arc<Mutex<HashMap<String, Arc<Mutex<JobGroup>>>>>,
    origins: Arc<Mutex<HashMap<String, JobOrigin>>>,
    pending_records: Mutex<HashMap<String, JobRecord>>,
    /// Jobs that were admitted and have no row yet, with their owner. Each has
    /// a [`Place`].
    starting: Arc<Mutex<HashMap<String, JobOwner>>>,
    /// Held by a start with a key until the key is stored: the same request can
    /// come again while the first one is still at work.
    keyed_start: tokio::sync::Mutex<()>,
    /// A job with a limit of its own has started.
    limit_set: Notify,
    // Owner-level proof, with no retained signalable identity after retirement.
    session_proofs: Mutex<HashMap<String, bool>>,
    admission: tokio::sync::RwLock<()>,
    closed_sessions: Mutex<HashSet<String>>,
    owner_proofs: Mutex<HashMap<String, bool>>,
    /// Completed groups the waiter confirmed empty and reaped, keyed by job id
    /// to their admission owner (origin session). Folded into that owner's
    /// proof and dropped when the owner is disposed.
    reaped_groups: Arc<Mutex<HashMap<String, String>>>,
    /// Retired admission owners, oldest first. Owners are executor/attempt
    /// ids that never return, so only the newest `retired_owner_capacity`
    /// keep their closed-admission and proof records (ADR-0244).
    retired_owner_order: Mutex<VecDeque<String>>,
    retired_owner_capacity: usize,
    /// Owners whose uncertainty no journal row records (a failed journal
    /// write). Never evicted: forgetting them would turn "unconfirmed" into
    /// an authoritative empty. Bounded by journal failures, not by turns.
    unrecorded_uncertain: Mutex<HashSet<String>>,
    all_closed: AtomicBool,
    group_proof_supported: bool,
    exit_listeners: Arc<Mutex<Vec<ExitListener>>>,
    expiring_listeners: Mutex<Vec<ExpiringListener>>,
    /// This process, recorded with each job as its owner. `None` when the
    /// system does not tell: its jobs then cannot be taken over later.
    host: Option<ProcessIdentity>,
}

/// What became of a job that an earlier lifetime left as running.
enum LeftBehind {
    TakenOver,
    Ended,
    /// The pid of the host that still runs it.
    OfAnotherHost(u32),
}

/// The still-running group of a job an earlier lifetime started.
fn surviving_group(record: &JobRecord, process: JobProcess) -> Option<JobGroup> {
    JobGroup::adopt(ProcessIdentity {
        pid: record.pid?,
        started_at: process.started_at,
    })
}

impl Drop for JobSupervisor {
    fn drop(&mut self) {
        for group in self.process_groups.lock().values() {
            #[cfg(unix)]
            group.lock().signal(libc::SIGKILL);
            #[cfg(not(unix))]
            group.lock().signal(9);
        }
    }
}

impl JobSupervisor {
    pub fn new(store: Arc<JobStore>, log_dir: PathBuf) -> Self {
        Self::with_group_proof(store, log_dir, cfg!(unix))
    }

    /// Where the output of the jobs is kept.
    #[cfg(unix)]
    pub(crate) fn log_dir(&self) -> &std::path::Path {
        &self.log_dir
    }

    fn with_group_proof(
        store: Arc<JobStore>,
        log_dir: PathBuf,
        group_proof_supported: bool,
    ) -> Self {
        Self {
            store,
            log_dir,
            live: Arc::new(Mutex::new(HashMap::new())),
            process_groups: Arc::new(Mutex::new(HashMap::new())),
            origins: Arc::new(Mutex::new(HashMap::new())),
            pending_records: Mutex::new(HashMap::new()),
            starting: Arc::new(Mutex::new(HashMap::new())),
            keyed_start: tokio::sync::Mutex::new(()),
            limit_set: Notify::new(),
            session_proofs: Mutex::new(HashMap::new()),
            admission: tokio::sync::RwLock::new(()),
            closed_sessions: Mutex::new(HashSet::new()),
            owner_proofs: Mutex::new(HashMap::new()),
            reaped_groups: Arc::new(Mutex::new(HashMap::new())),
            retired_owner_order: Mutex::new(VecDeque::new()),
            retired_owner_capacity: MAX_RETIRED_OWNER_RECORDS,
            unrecorded_uncertain: Mutex::new(HashSet::new()),
            all_closed: AtomicBool::new(false),
            group_proof_supported,
            exit_listeners: Arc::new(Mutex::new(Vec::new())),
            expiring_listeners: Mutex::new(Vec::new()),
            host: ProcessIdentity::of(std::process::id()),
        }
    }

    /// Boot reconcile. Any row still `running` was started by a previous
    /// lifetime of this host. Must run before the first `spawn`, otherwise the
    /// concurrency caps count ghosts, and on a tokio runtime.
    ///
    /// Jobs run in their own session and outlive a host that crashed. One whose
    /// process is still there is taken over: it stays `running`, counts, and
    /// can be stopped, though its output ended with the host that read it. Any
    /// other row is flipped to `interrupted`. Returns the ids of those.
    ///
    /// A second host started by mistake on the same data shares the rows. A job
    /// whose own host still runs is left to it, row and process: this host
    /// would otherwise stop it on its way out.
    ///
    /// Each row stands for itself: one that cannot be read or written now stays
    /// `running` and does not keep the others from being taken over.
    pub fn reconcile_on_boot(&self) -> Result<Vec<String>> {
        let mut interrupted = Vec::new();
        for record in self.store.list_running()? {
            let id = record.id.clone();
            match self.reconcile_row(record) {
                Ok(LeftBehind::Ended) => interrupted.push(id),
                Ok(LeftBehind::TakenOver) => {}
                Ok(LeftBehind::OfAnotherHost(pid)) => {
                    log::warn!("jobs: {id} belongs to another running host (pid {pid}); left to it")
                }
                Err(error) => log::error!("jobs: {id} was not reconciled: {error}"),
            }
        }
        match self.store.job_ids() {
            Ok(known) => {
                let before = std::time::SystemTime::now() - OWNERLESS_LOG_AGE;
                let removed = crate::output::remove_ownerless_logs(&self.log_dir, before, |id| {
                    known.contains(id)
                });
                if removed > 0 {
                    log::info!("jobs: removed {removed} log file(s) of no known job");
                }
            }
            Err(error) => log::warn!("jobs: ownerless logs were not looked for: {error}"),
        }
        Ok(interrupted)
    }

    /// Find out what became of a row that says `running` and that this host does
    /// not run.
    fn reconcile_row(&self, record: JobRecord) -> Result<LeftBehind> {
        let process = self.store.job_process(&record.id)?;
        if let Some(host) = process
            .map(|process| process.host)
            .filter(ProcessIdentity::is_another_running_process)
        {
            return Ok(LeftBehind::OfAnotherHost(host.pid));
        }
        if let Some(group) = process.and_then(|process| surviving_group(&record, process)) {
            log::warn!(
                "jobs: {} (pid {:?}) outlived the previous host; took it over",
                record.id,
                record.pid
            );
            self.adopt(record, group);
            return Ok(LeftBehind::TakenOver);
        }
        self.store
            .settle(&record.id, JobStatus::Interrupted, None, now_ms())?;
        Ok(LeftBehind::Ended)
    }

    /// Own a job an earlier lifetime started: watch it, report its end, and let
    /// it be stopped like one started here. Nothing about its log or its row can
    /// prevent that: a process that nobody owns could not be stopped any more.
    fn adopt(&self, record: JobRecord, group: JobGroup) {
        let proof_owner = self.proof_owner_of(&record);
        let live = Arc::new(LiveJob {
            // The host that read its output is gone, so nothing is appended.
            output: Arc::new(Mutex::new(self.logged_output(&record))),
            notify: Arc::new(Notify::new()),
            killed: Arc::new(AtomicBool::new(false)),
            stopped_by: Mutex::new(None),
            direct: matches!(record.owner, JobOwner::PersistentProcess { .. }),
            stop: Mutex::new(StopPolicy::default()),
            _proxy: application::register_inherited(application::OwnerKind::BackgroundJob),
        });
        let group = Arc::new(Mutex::new(group));
        self.live
            .lock()
            .insert(record.id.clone(), Arc::clone(&live));
        self.process_groups
            .lock()
            .insert(record.id.clone(), Arc::clone(&group));
        let lives = Arc::clone(&self.live);
        let groups = Arc::clone(&self.process_groups);
        #[cfg(unix)]
        let (origins, reaped) = (Arc::clone(&self.origins), Arc::clone(&self.reaped_groups));
        let exit_listeners = Arc::clone(&self.exit_listeners);
        let report = EndReport {
            store: Arc::clone(&self.store),
            job: live,
            record,
        };
        // Without it a second host on the same data would take the job as well.
        let host = self.host;
        let mark_host = move |store: &JobStore, id: &str| {
            host.is_none_or(|host| match store.set_job_host(id, &host) {
                Ok(()) => true,
                Err(error) => {
                    log::warn!("jobs: {id} does not name this host yet: {error}");
                    false
                }
            })
        };
        let mut marked = mark_host(&report.store, &report.record.id);
        tokio::spawn(async move {
            while group.lock().observe().ok().flatten().is_none() {
                tokio::time::sleep(ADOPTED_POLL).await;
                if !marked {
                    marked = mark_host(&report.store, &report.record.id);
                }
            }
            let ended = if report.job.killed.load(Ordering::SeqCst) {
                JobStatus::Killed
            } else {
                // Nobody could read how it ended.
                JobStatus::Interrupted
            };
            // Read now: the host registers its listeners after the reconcile.
            let listeners = exit_listeners.lock().clone();
            report.publish(ended, None, now_ms(), listeners).await;
            lives.lock().remove(&report.record.id);
            report.job.notify.notify_waiters();

            #[cfg(unix)]
            reap_completed_group(
                report.record.id.clone(),
                group,
                groups,
                origins,
                reaped,
                proof_owner,
            )
            .await;
            #[cfg(not(unix))]
            {
                let _ = proof_owner;
                group.lock().owned = false;
                groups.lock().remove(&report.record.id);
            }
        });
    }

    /// Who is owed the proof that the whole group of `record` has ended, for a
    /// job whose start this lifetime did not see.
    fn proof_owner_of(&self, record: &JobRecord) -> Option<String> {
        match &record.owner {
            JobOwner::PersistentProcess { instance_id } => Some(persistent_group(instance_id)),
            JobOwner::Session { session_id } => Some(session_id.clone()),
            _ => self.store.origin_session(&record.id).ok().flatten(),
        }
    }

    /// Hold the group of `job_id` again after a restart, although its leader
    /// has ended. `seen_at_ms` is when an earlier host still held the group. A
    /// member that is older belongs to it: until then nobody else could get its
    /// number. `Some(false)` says that nothing of it is left, `None` that this
    /// cannot be told.
    #[cfg(unix)]
    pub(crate) fn regain_group(
        &self,
        job_id: &str,
        pid: Option<u32>,
        seen_at_ms: Option<i64>,
        proof_owner: String,
    ) -> Option<bool> {
        if let Some(running) = self.process_group_running(job_id) {
            return Some(running);
        }
        let process = self.store.job_process(job_id).ok().flatten()?;
        let leader = ProcessIdentity {
            pid: pid?,
            started_at: process.started_at,
        };
        if process.host.is_another_running_process() {
            return None;
        }
        let gone = match leader.state() {
            // Every running leader was taken over at the start.
            ProcessState::Running => return None,
            ProcessState::Replaced => true,
            ProcessState::Gone => {
                // SAFETY: signal 0 only asks whether the group exists.
                let answer = unsafe { libc::kill(-(leader.pid as i32), 0) };
                answer == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
            }
        };
        if gone {
            self.reaped_groups
                .lock()
                .insert(job_id.to_string(), proof_owner);
            return Some(false);
        }
        // Start times are whole seconds, rounded down.
        let is_ours = |member: &u32| {
            ProcessIdentity::of(*member)
                .zip(seen_at_ms)
                .is_some_and(|(member, seen)| (member.started_at as i64 + 2) * 1000 <= seen)
        };
        if !group_members(leader.pid)?.iter().any(is_ours) {
            return None;
        }
        let group = Arc::new(Mutex::new(JobGroup {
            leader: Leader::Adopted(leader),
            pid: Some(leader.pid),
            owned: true,
            empty: false,
            exit: Some(LeaderExit { code: None }),
            stop_requested: false,
        }));
        self.process_groups
            .lock()
            .insert(job_id.to_string(), Arc::clone(&group));
        tokio::spawn(reap_completed_group(
            job_id.to_string(),
            group,
            Arc::clone(&self.process_groups),
            Arc::clone(&self.origins),
            Arc::clone(&self.reaped_groups),
            Some(proof_owner),
        ));
        Some(true)
    }

    /// Register a terminal-transition listener. Called once per job, after the
    /// store has recorded the verdict, with the listener set frozen at spawn
    /// time so a late registration cannot retroactively observe an old job.
    pub fn on_exit(&self, listener: ExitListener) {
        self.exit_listeners.lock().push(listener);
    }

    /// Register a listener for jobs whose time is nearly up.
    pub fn on_expiring(&self, listener: ExpiringListener) {
        self.expiring_listeners.lock().push(listener);
    }

    /// Background jobs running on this host now. An unreadable store counts
    /// as busy: a host updates itself only when it knows nothing is running
    /// (ADR-0224). Persistent processes do not count: a server that is left
    /// running would block every update.
    pub fn running_count(&self) -> usize {
        self.list_live()
            .map(|jobs| {
                jobs.iter()
                    .filter(|job| job.owner.is_background_work())
                    .count()
            })
            .unwrap_or(usize::MAX)
    }

    /// Jobs of which anything still runs: the process itself, or what it left
    /// behind in its group. The row of the latter says how the process ended.
    pub fn list_live(&self) -> Result<Vec<JobRecord>> {
        let mut records = self.store.list_running()?;
        let left: Vec<String> = {
            let groups: Vec<_> = self
                .process_groups
                .lock()
                .iter()
                .map(|(id, group)| (id.clone(), Arc::clone(group)))
                .collect();
            groups
                .into_iter()
                .filter(|(id, group)| {
                    !records.iter().any(|record| &record.id == id) && group.lock().has_live_member()
                })
                .map(|(id, _)| id)
                .collect()
        };
        for id in left {
            let known = self.store.get(&id)?;
            records.extend(known.or_else(|| self.pending_records.lock().get(&id).cloned()));
        }
        Ok(records)
    }

    /// Admit `job_id` within the limits per session and for the whole host.
    /// Persistent processes have a limit of their own and take no place here.
    ///
    /// The place is taken before the start, or two starts at once would both
    /// count the last free one.
    fn take_place(&self, job_id: &str, owner: &JobOwner) -> Result<Place> {
        let mut starting = self.starting.lock();
        // By id: a job that is starting may have its row or its group already.
        let mut running: HashMap<String, JobOwner> = self
            .list_live()?
            .into_iter()
            .map(|job| (job.id, job.owner))
            .collect();
        running.extend(starting.iter().map(|(id, of)| (id.clone(), of.clone())));
        running.retain(|_, of| of.is_background_work());
        if running.len() >= MAX_JOBS_GLOBAL {
            return Err(JobError::LimitReached(format!(
                "at most {MAX_JOBS_GLOBAL} background jobs may run at once on this host"
            )));
        }
        // Only session-owned work is capped per owner; scheduled tasks and
        // app-owned jobs are already gated by the scheduler and by approval.
        if matches!(owner, JobOwner::Session { .. })
            && running.values().filter(|of| *of == owner).count() >= MAX_JOBS_PER_SESSION
        {
            return Err(JobError::LimitReached(format!(
                "at most {MAX_JOBS_PER_SESSION} background jobs may run at once in one session; \
                 stop one with kill_shell first"
            )));
        }
        starting.insert(job_id.to_string(), owner.clone());
        Ok(Place {
            starting: Arc::clone(&self.starting),
            job_id: job_id.to_string(),
        })
    }

    /// Start a background job. Returns as soon as the child is spawned. A
    /// request with the [`start_key`](SpawnJobRequest::start_key) of an earlier
    /// one returns that one's job as it is now.
    pub async fn spawn(&self, req: SpawnJobRequest) -> Result<JobRecord> {
        self.spawn_with_origin(req, None).await
    }

    pub(crate) async fn spawn_with_origin(
        &self,
        req: SpawnJobRequest,
        origin: Option<JobOrigin>,
    ) -> Result<JobRecord> {
        self.spawn_attributed(req, origin, None).await
    }

    /// Start a job an agent asked for. `delivery` names the chat session and
    /// run its end reports into (ADR-0249). That is the conversation, not the
    /// job's owner: a tool session owns its jobs under its executor's id.
    pub(crate) async fn spawn_attributed(
        &self,
        req: SpawnJobRequest,
        origin: Option<JobOrigin>,
        delivery: Option<JobDelivery>,
    ) -> Result<JobRecord> {
        self.spawn_inner(req, origin, delivery, None).await
    }

    /// Start a persistent process. It writes its log file itself, so its output
    /// does not end with this host. With `pipes` it gets an input, and such a
    /// process does end with this host.
    pub(crate) async fn spawn_direct(
        &self,
        req: SpawnJobRequest,
        stop: StopPolicy,
        group_owner: String,
        pipes: Option<Arc<JobPipes>>,
    ) -> Result<JobRecord> {
        let direct = DirectJob {
            stop,
            group_owner,
            pipes,
        };
        self.spawn_inner(req, None, None, Some(direct)).await
    }

    async fn spawn_inner(
        &self,
        req: SpawnJobRequest,
        origin: Option<JobOrigin>,
        delivery: Option<JobDelivery>,
        direct: Option<DirectJob>,
    ) -> Result<JobRecord> {
        let _admission = self.admission.read().await;
        // Legacy session-owned jobs have the same admission owner even without
        // explicit attempt metadata (detached jobs keep their explicit origin).
        let origin = origin.or_else(|| match &req.owner {
            JobOwner::Session { session_id } => Some(JobOrigin {
                session_id: session_id.clone(),
                child_run_id: None,
                dispatch_epoch: None,
            }),
            _ => None,
        });
        let owner_closed = match &req.owner {
            JobOwner::Session { session_id } => {
                self.closed_sessions.lock().contains(session_id)
                    || self.session_proofs.lock().contains_key(session_id)
                    || self.owner_proofs.lock().contains_key(session_id)
            }
            _ => false,
        };
        if delivery
            .as_ref()
            .is_some_and(|delivery| delivery.session_id.trim().is_empty())
        {
            return Err(JobError::Store(
                "a job's delivery must name the session it reports into".into(),
            ));
        }
        let delivery = delivery.map(|delivery| JobDelivery {
            stopped_by: None,
            claimed_by: None,
            ..delivery
        });
        if owner_closed
            || self.all_closed.load(Ordering::SeqCst)
            || origin.as_ref().is_some_and(|origin| {
                self.closed_sessions.lock().contains(&origin.session_id)
                    || self.session_proofs.lock().contains_key(&origin.session_id)
                    || self.owner_proofs.lock().contains_key(&origin.session_id)
            })
        {
            return Err(JobError::Store("job origin admission is closed".into()));
        }
        let _keyed_start = match &req.start_key {
            Some(_) => Some(self.keyed_start.lock().await),
            None => None,
        };
        if let Some(key) = &req.start_key {
            if let Some(known) = self.store.job_started_as(&req.owner, key)? {
                log::info!("jobs: {} was started by this request before", known.id);
                return Ok(known);
            }
        }
        let id = uuid::Uuid::new_v4().to_string();
        // Kept until this function returns: the job has its row then, or none.
        let _place = match &direct {
            Some(_) => None,
            None => Some(self.take_place(&id, &req.owner)?),
        };
        self.keep_logs_within(MAX_LOG_BYTES_GLOBAL);

        let started_at_ms = now_ms();
        let output = JobOutput::open(&self.log_dir, &id, Instant::now())
            .map_err(|e| JobError::Spawn(format!("could not open job log: {e}")))?;
        // Removed again when this start leads to no job.
        let new_log = NewLog(Some(JobOutput::existing(&self.log_dir, &id, 0)));
        let pipes = direct.as_ref().and_then(|job| job.pipes.clone());
        let mut piped_log = None;
        let (stdout, stderr) = match &direct {
            Some(_) => crate::output::open_direct_log(&self.log_dir, &id)
                .and_then(|log| {
                    let own = log.try_clone()?;
                    let stdout = if pipes.is_some() {
                        piped_log = Some(own);
                        Stdio::piped()
                    } else {
                        Stdio::from(own)
                    };
                    Ok((stdout, Stdio::from(log)))
                })
                .map_err(|e| JobError::Spawn(format!("could not open job log: {e}")))?,
            None => (Stdio::piped(), Stdio::piped()),
        };

        let (proxy_env, proxy) =
            application::child_network_env_for(application::OwnerKind::BackgroundJob);
        let mut cmd = tokio::process::Command::new(&req.program);
        #[cfg(not(windows))]
        cmd.args(&req.args);
        cmd.current_dir(&req.cwd)
            .env_clear()
            // The Host's proxy, applied BEFORE the request's own env so an
            // explicit override in the job definition still wins. Without it a
            // job spawned with `env_clear()` is the one outbound path that
            // dials past the proxy the user configured — and on a network that
            // only permits egress through it, simply fails.
            .envs(proxy_env)
            // Includes the sidecar's host-resolved workspace port overlay;
            // keep this final so neither ambient nor host defaults replace it.
            .envs(&req.env)
            .stdin(if pipes.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(stdout)
            .stderr(stderr)
            .kill_on_drop(false);

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP — no console flash,
            // and the group is addressable for a tree kill.
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
            cmd.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
            if req.windows_verbatim_arguments {
                cmd.raw_arg(req.args.join(" "));
            } else {
                cmd.args(&req.args);
            }
        }

        // Put the child in its OWN session so a kill reaches grandchildren.
        // Same idiom as `cognia-exec-sandbox/src/macos.rs`.
        // SAFETY: post-fork / pre-exec; no allocation and no locks taken.
        #[cfg(unix)]
        let signals_matter = direct.is_some();
        #[cfg(unix)]
        unsafe {
            cmd.pre_exec(move || {
                // A shell starts what it puts into the background with these
                // ignored, and that is inherited. The declared stop signal
                // would then do nothing.
                if signals_matter {
                    libc::signal(libc::SIGINT, libc::SIG_DFL);
                    libc::signal(libc::SIGQUIT, libc::SIG_DFL);
                }
                if libc::setsid() == -1 {
                    // Already a group leader on the rare path — fall back.
                    if libc::setpgid(0, 0) == -1 {
                        return Err(std::io::Error::last_os_error());
                    }
                }
                Ok(())
            });
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| JobError::Spawn(format!("{}: {e}", req.program)))?;
        let pid = child.id();

        let record = JobRecord {
            id: id.clone(),
            command: req.command.clone(),
            cwd: req.cwd.to_string_lossy().into_owned(),
            owner: req.owner.clone(),
            status: JobStatus::Running,
            exit_code: None,
            pid,
            started_at_ms,
            ended_at_ms: None,
            total_output_bytes: 0,
            dropped_output_bytes: 0,
            label: req.label.clone(),
        };
        // Register before any fallible journal write. Failed persistence cannot
        // erase an admitted group's origin and produce an authoritative empty.
        if let Some(origin) = &origin {
            self.origins.lock().insert(id.clone(), origin.clone());
        }
        self.pending_records
            .lock()
            .insert(id.clone(), record.clone());

        let output = Arc::new(Mutex::new(output));
        let notify = Arc::new(Notify::new());
        let killed = Arc::new(AtomicBool::new(false));

        let live = Arc::new(LiveJob {
            output: Arc::clone(&output),
            notify: Arc::clone(&notify),
            killed: Arc::clone(&killed),
            stopped_by: Mutex::new(None),
            direct: direct.is_some(),
            stop: Mutex::new(direct.as_ref().map(|job| job.stop).unwrap_or_default()),
            _proxy: proxy,
        });
        self.live.lock().insert(id.clone(), Arc::clone(&live));

        // Pump stdout and stderr into the same offset space. They are separate
        // pipes (unlike a PTY, which merges them) but interleave into one log
        // in arrival order, which is what a reader expects.
        let mut pumps = Vec::with_capacity(2);
        if let Some(pipes) = &pipes {
            if let Some(stdin) = child.stdin.take() {
                pipes.connect(stdin);
            }
            if let (Some(stdout), Some(log)) = (child.stdout.take(), piped_log) {
                pumps.push(tokio::spawn(pump_piped(stdout, log, Arc::clone(pipes))));
            }
        }
        for stream in [
            child.stdout.take().map(StreamKind::Stdout),
            child.stderr.take().map(StreamKind::Stderr),
        ]
        .into_iter()
        .flatten()
        {
            let output = Arc::clone(&output);
            let notify = Arc::clone(&notify);
            pumps.push(tokio::spawn(async move {
                let mut buf = vec![0u8; 16 * 1024];
                match stream {
                    StreamKind::Stdout(mut s) => {
                        pump(&mut s, &mut buf, &output, &notify).await;
                    }
                    StreamKind::Stderr(mut s) => {
                        pump(&mut s, &mut buf, &output, &notify).await;
                    }
                }
            }));
        }

        // Read while the child is this process's: it cannot have been replaced.
        let process = pid
            .and_then(ProcessIdentity::of)
            .zip(self.host)
            .map(|(process, host)| JobProcess {
                started_at: process.started_at,
                host,
            });
        let group = Arc::new(Mutex::new(JobGroup {
            leader: Leader::Child(child),
            pid,
            owned: true,
            empty: false,
            exit: None,
            stop_requested: false,
        }));
        self.process_groups.lock().insert(id.clone(), group.clone());
        if let Err(error) = self.store.insert_attributed(
            &record,
            origin.as_ref(),
            delivery.as_ref(),
            process.as_ref(),
            StartTerms {
                key: req.start_key.as_deref(),
                max_runtime_ms: req.max_runtime_ms,
            },
        ) {
            #[cfg(unix)]
            group.lock().signal(libc::SIGKILL);
            #[cfg(not(unix))]
            {
                group.lock().start_kill();
            }
            let deadline = Instant::now() + Duration::from_millis(1_500);
            loop {
                group.lock().reap_for_teardown();
                if !group.lock().probe() || Instant::now() >= deadline {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            if let Some(origin) = &origin {
                self.session_proofs
                    .lock()
                    .insert(origin.session_id.clone(), false);
                self.unrecorded_uncertain
                    .lock()
                    .insert(origin.session_id.clone());
                self.remember_retired_owner(&origin.session_id);
            }
            // Failed persistence remains unconfirmed even if rollback cleanup
            // succeeds: no durable acceptance record exists for this attempt.
            group.lock().retire();
            self.process_groups.lock().remove(&id);
            self.pending_records.lock().remove(&id);
            self.origins.lock().remove(&id);
            self.live.lock().remove(&id);
            for pump in pumps {
                pump.abort();
            }
            return Err(error);
        }
        self.pending_records.lock().remove(&id);
        new_log.keep();
        if req.max_runtime_ms.is_some() {
            self.limit_set.notify_one();
        }

        // Waiter: owns the `Child`, so kill and wait never contend on a lock.
        let store = Arc::clone(&self.store);
        let waiter_id = id.clone();
        let waiter_output = Arc::clone(&output);
        let waiter_notify = Arc::clone(&notify);
        let waiter_killed = Arc::clone(&killed);
        let report = EndReport {
            store: Arc::clone(&self.store),
            job: live,
            record: record.clone(),
        };
        let waiter_live = Arc::clone(&self.live);
        let waiter_groups = Arc::clone(&self.process_groups);
        let waiter_origins = Arc::clone(&self.origins);
        let waiter_reaped = Arc::clone(&self.reaped_groups);
        // Origin-attributed (including session-owned) jobs owe stop proof;
        // a plain App or scheduler job does not once its leader has ended.
        // A persistent process does: what it started must end with it.
        let proof_owner = origin
            .as_ref()
            .map(|origin| origin.session_id.clone())
            .or_else(|| direct.as_ref().map(|job| job.group_owner.clone()));
        let is_direct = direct.is_some();
        let reap_id = id.clone();
        let group_proof_supported = self.group_proof_supported;
        let listeners = self.exit_listeners.lock().clone();
        tokio::spawn(async move {
            // Before the first look, or an end between the two would be missed.
            let mut exits = ChildExits::listen();
            let status = loop {
                match group.lock().observe() {
                    Ok(Some(status)) => break Some(status),
                    Err(_) => break None,
                    Ok(None) => {}
                }
                exits.next().await;
            };
            // Windows retains the journal origin as an unconfirmed session proof,
            // not an ever-growing set of dead process identities.
            if !group_proof_supported {
                group.lock().reap_for_teardown();
                waiter_groups.lock().remove(&waiter_id);
            }

            let ended_at_ms = now_ms();
            let was_killed = waiter_killed.load(Ordering::SeqCst);
            let final_status = if was_killed {
                JobStatus::Killed
            } else {
                JobStatus::Exited
            };
            // A killed process reports no meaningful code — keep it `None`
            // rather than surfacing a signal number as an exit status.
            let exit_code = if was_killed {
                None
            } else {
                status.and_then(|exit| exit.code)
            };

            // The direct child's last bytes can still be in its pipes. Give
            // the pumps a short grace so the tail an agent reads is complete,
            // without letting a grandchild that holds a pipe delay the event.
            let mut pumps: Vec<Option<tokio::task::JoinHandle<()>>> =
                pumps.into_iter().map(Some).collect();
            let grace = tokio::time::Instant::now() + EXIT_TAIL_DRAIN_GRACE;
            for slot in pumps.iter_mut() {
                if let Some(handle) = slot.as_mut() {
                    if tokio::time::timeout_at(grace, handle).await.is_ok() {
                        *slot = None;
                    }
                }
            }
            report
                .publish(final_status, exit_code, ended_at_ms, listeners)
                .await;
            if let Some(pipes) = pipes {
                pipes.close();
            }

            // Drain before dropping the live state. Grandchildren that inherited
            // the pipes keep the pumps running past the direct child's exit;
            // until both hit EOF, late bytes only exist in this `JobOutput`.
            for handle in pumps.into_iter().flatten() {
                let _ = handle.await;
            }
            {
                let store = store.clone();
                let waiter_output = waiter_output.clone();
                let job_id = waiter_id.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    let mut out = waiter_output.lock();
                    if is_direct {
                        out.refresh_from_disk();
                    }
                    out.flush();
                    let _ = store.update_output_counters(
                        &job_id,
                        out.total_bytes(),
                        out.dropped_bytes(),
                    );
                })
                .await;
            }
            // Remove BEFORE the final wake: a woken poller then either still
            // holds a clone of the (fully flushed) output or falls through to
            // the on-disk log, which now has every byte.
            waiter_live.lock().remove(&waiter_id);
            waiter_notify.notify_waiters();
            #[cfg(unix)]
            if group_proof_supported {
                reap_completed_group(
                    reap_id,
                    group,
                    waiter_groups,
                    waiter_origins,
                    waiter_reaped,
                    proof_owner,
                )
                .await;
            }
            #[cfg(not(unix))]
            let _ = (reap_id, waiter_origins, waiter_reaped, proof_owner);
        });

        Ok(record)
    }

    /// Read a slice of a job's output. Non-consuming.
    pub fn read(&self, job_id: &str, from_offset: u64, max_bytes: usize) -> Result<JobOutputSlice> {
        let record = self
            .store
            .get(job_id)?
            .ok_or_else(|| JobError::NotFound(job_id.to_string()))?;
        let live = self.live.lock().get(job_id).cloned();
        let mut slice = match live {
            Some(job) => {
                let mut output = job.output.lock();
                if job.direct {
                    output.refresh_from_disk();
                }
                output.read_page(from_offset, max_bytes, !record.status.is_terminal())
            }
            // Terminal job whose live state was dropped: what its log still has.
            None => self
                .logged_output(&record)
                .read_page(from_offset, max_bytes, false),
        };
        slice.status = record.status;
        slice.exit_code = record.exit_code;
        Ok(slice)
    }

    /// What the log of `record` still has. A persistent process counts from the
    /// start of that: it writes its log itself, and its own layer keeps track of
    /// what was cut off.
    fn logged_output(&self, record: &JobRecord) -> JobOutput {
        let recorded = match record.owner {
            JobOwner::PersistentProcess { .. } => 0,
            _ => record.total_output_bytes,
        };
        JobOutput::existing(&self.log_dir, &record.id, recorded)
    }

    /// The end of the output of an ended job, for whoever gets only that.
    fn output_tail(&self, record: &JobRecord) -> String {
        let live = self.live.lock().get(&record.id).cloned();
        match live {
            Some(job) => job.output.lock().tail(JOB_OUTPUT_TAIL_BYTES),
            None => self.logged_output(record).tail(JOB_OUTPUT_TAIL_BYTES),
        }
    }

    /// Long-poll for new output at or past `from_offset`, or for the job to
    /// settle, whichever happens first.
    ///
    /// Unlike the registry this replaces, a `wait` that returns no *matching*
    /// bytes does not consume them: `from_offset` is only advanced by the
    /// caller, from `next_offset`.
    pub async fn wait_for_output(
        &self,
        job_id: &str,
        from_offset: u64,
        max_bytes: usize,
        wait: Duration,
    ) -> Result<JobOutputSlice> {
        let deadline = Instant::now() + wait;
        loop {
            // Take the notify and create the `Notified` BEFORE reading: a
            // `notify_waiters()` that lands after this point wakes it even
            // though it is not polled yet, and one that landed before it is
            // already reflected in the read below. The `Notify` stays valid
            // even if the waiter drops the live entry in between.
            let job = self.live.lock().get(job_id).cloned();
            let notified = job.as_ref().map(|job| job.notify.notified());

            let slice = self.read(job_id, from_offset, max_bytes)?;
            if !slice.data.is_empty() || slice.status.is_terminal() {
                return Ok(slice);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(slice);
            }
            match notified {
                Some(notified) => {
                    let wait = if job.as_ref().is_some_and(|job| job.direct) {
                        remaining.min(DIRECT_OUTPUT_POLL)
                    } else {
                        remaining
                    };
                    let _ = tokio::time::timeout(wait, notified).await;
                }
                // The row is not terminal, yet this host runs no such job: it
                // belongs to another host. Nothing will wake us, so look again.
                None => tokio::time::sleep(remaining.min(DIRECT_OUTPUT_POLL)).await,
            }
        }
    }

    /// Whether this host is told about output and the end of `job_id`.
    pub(crate) fn is_followed(&self, job_id: &str) -> bool {
        self.live.lock().contains_key(job_id)
    }

    /// Terminate a job's whole process group, also when only descendants of
    /// its process are left. Idempotent.
    ///
    /// `requester` scopes the permission check: an agent may only kill jobs its
    /// own session owns. `None` means the UI, which may kill anything.
    pub async fn kill(&self, job_id: &str, requester: Option<&JobOwner>) -> Result<JobRecord> {
        self.kill_with_receipt(job_id, requester)
            .await
            .map(|receipt| receipt.record)
    }

    pub(crate) async fn kill_with_receipt(
        &self,
        job_id: &str,
        requester: Option<&JobOwner>,
    ) -> Result<StopReceipt<JobRecord>> {
        let record = self
            .store
            .get(job_id)?
            .ok_or_else(|| JobError::NotFound(job_id.to_string()))?;
        if let Some(req) = requester {
            if !owner_matches(req, &record.owner) {
                return Err(JobError::Forbidden(job_id.to_string()));
            }
        }
        if record.status.is_terminal() && !self.group_is_live(job_id) {
            return Ok(StopReceipt {
                record,
                stop_initiated: false,
            });
        }
        // A scoped kill is the agent's own (`kill_shell`); an unscoped one is
        // a person's, from the Job Center.
        let cause = if requester.is_some() {
            JobStopCause::Agent
        } else {
            JobStopCause::Person
        };
        self.stop_job(&record, cause).await
    }

    async fn stop_job(
        &self,
        record: &JobRecord,
        cause: JobStopCause,
    ) -> Result<StopReceipt<JobRecord>> {
        let job_id = &record.id;
        let held = || self.process_groups.lock().get(job_id).cloned();
        let mut group = held();
        if group.is_none() {
            let record = self
                .store
                .get(job_id)?
                .ok_or_else(|| JobError::NotFound(job_id.to_string()))?;
            // It ended by itself after the caller looked, and its group was
            // retired in the meantime: proven empty where that is owed.
            let mut ended = self.process_group_running(job_id) == Some(false)
                || (record.status.is_terminal() && self.proof_owner_of(&record).is_none());
            if !ended && !record.status.is_terminal() {
                // The start could not find out about it. Now it may.
                match self.reconcile_row(record)? {
                    LeftBehind::TakenOver => group = held(),
                    LeftBehind::Ended => ended = true,
                    LeftBehind::OfAnotherHost(pid) => {
                        return Err(JobError::Store(format!(
                            "job {job_id} belongs to another running host (pid {pid})"
                        )))
                    }
                }
            }
            if ended {
                let record = self
                    .store
                    .get(job_id)?
                    .ok_or_else(|| JobError::NotFound(job_id.to_string()))?;
                return Ok(StopReceipt {
                    record,
                    stop_initiated: false,
                });
            }
        }
        let Some(group) = group else {
            return Err(JobError::Store(format!(
                "job {job_id} process identity is unknown"
            )));
        };
        let stop = self.request_stop(job_id, group, cause);
        let stop_initiated = stop.initiated;
        let ended = self.await_stopped(&stop).await?;
        // The process is gone, whatever the store says now. A row that could
        // not be written is written by the job's waiter.
        let stored = self.store.get(job_id).unwrap_or_else(|error| {
            log::warn!("jobs: {job_id} was stopped, but its row is unreadable: {error}");
            None
        });
        let mut record = stored.unwrap_or_else(|| record.clone());
        if let (false, Some((status, exit_code))) = (record.status.is_terminal(), ended) {
            record.status = status;
            record.exit_code = exit_code;
            record.ended_at_ms = Some(now_ms());
            record.pid = None;
        }
        Ok(StopReceipt {
            record,
            stop_initiated,
        })
    }

    /// Ask the group of `job_id` to end. Needs nothing but what this host holds
    /// in memory: a store that fails must not keep a process alive.
    fn request_stop(
        &self,
        job_id: &str,
        group: Arc<Mutex<JobGroup>>,
        cause: JobStopCause,
    ) -> PendingStop {
        let live = self.live.lock().get(job_id).cloned();
        let policy = live
            .as_ref()
            .map(|job| *job.stop.lock())
            .unwrap_or_default();
        let leader_runs = group.lock().observe().ok().flatten().is_none();
        if leader_runs {
            // Before the signal: the exit this causes must carry its cause.
            if let Some(job) = &live {
                job.stopped_by.lock().get_or_insert(cause);
            }
            if let Err(error) = self.store.mark_job_stopped_by(job_id, cause) {
                log::warn!("jobs: who stopped {job_id} is stored with its end: {error}");
            }
        }
        let initiated = {
            let mut group = group.lock();
            let first = !std::mem::replace(&mut group.stop_requested, true);
            let initiated = first && group.has_live_member();
            if group.observe().ok().flatten().is_none() {
                if let Some(job) = &live {
                    job.killed.store(true, Ordering::SeqCst);
                }
            }
            #[cfg(unix)]
            group.signal(match policy.signal {
                StopSignal::Terminate => libc::SIGTERM,
                StopSignal::Interrupt => libc::SIGINT,
            });
            #[cfg(not(unix))]
            group.signal(9);
            initiated
        };
        PendingStop {
            job_id: job_id.to_string(),
            group,
            live,
            grace: policy.grace,
            since: Instant::now(),
            initiated,
        }
    }

    /// Wait until the group of `stop` has ended, and kill it when its grace is
    /// over. Returns how its leader ended, which is stored as well if it can be.
    async fn await_stopped(&self, stop: &PendingStop) -> Result<Option<(JobStatus, Option<i32>)>> {
        let PendingStop {
            job_id,
            group,
            grace,
            since,
            ..
        } = stop;
        let mut escalated = false;
        loop {
            if self.group_proof_supported {
                // The group itself also answers once its watcher forgot it.
                if self.process_group_running(job_id) == Some(false) || group.lock().empty {
                    break;
                }
            } else if group.lock().observe().ok().flatten().is_some() {
                break;
            }
            if !escalated && since.elapsed() >= *grace {
                #[cfg(unix)]
                group.lock().signal(libc::SIGKILL);
                escalated = true;
            }
            {
                let mut group = group.lock();
                if escalated || !group.has_live_member() {
                    group.reap_for_teardown();
                }
            }
            if since.elapsed() >= *grace + STOP_PROOF_GRACE {
                return Err(JobError::Store(format!(
                    "job {job_id} process group stop unconfirmed"
                )));
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // Publish the leader's lifecycle verdict before returning group proof;
        // the independent waiter can still be scheduled after this query.
        let Some(exit) = group.lock().observe().ok().flatten() else {
            return Ok(None);
        };
        let killed = stop
            .live
            .as_ref()
            .is_some_and(|job| job.killed.load(Ordering::SeqCst));
        let (status, exit_code) = if killed {
            (JobStatus::Killed, None)
        } else {
            (JobStatus::Exited, exit.code)
        };
        if let Err(error) = self.store.settle(job_id, status, exit_code, now_ms()) {
            log::warn!("jobs: the end of {job_id} is not stored yet: {error}");
        }
        Ok(Some((status, exit_code)))
    }

    /// Stop a persistent process and prove that its group is empty.
    pub(crate) async fn stop_direct(&self, job_id: &str) -> Result<JobRecord> {
        let record = self
            .store
            .get(job_id)?
            .ok_or_else(|| JobError::NotFound(job_id.to_string()))?;
        if self.process_group_running(job_id) == Some(false) {
            return Ok(record);
        }
        self.stop_job(&record, JobStopCause::Owner)
            .await
            .map(|receipt| receipt.record)
    }

    /// Whether this host holds the group of `job_id` and can signal it.
    pub(crate) fn holds_group(&self, job_id: &str) -> bool {
        self.process_groups.lock().contains_key(job_id)
    }

    /// Set how a job that was taken over is stopped.
    pub(crate) fn set_stop_policy(&self, job_id: &str, policy: StopPolicy) {
        if let Some(job) = self.live.lock().get(job_id) {
            *job.stop.lock() = policy;
        }
    }

    /// Give a persistent process up without stopping it. This host can no
    /// longer signal it, and the next one that starts takes it over.
    pub(crate) fn release_direct(&self, job_id: &str) -> Result<()> {
        // The mark first: without it nobody would take the process over.
        self.store.clear_job_host(job_id)?;
        if let Some(group) = self.process_groups.lock().remove(job_id) {
            let mut group = group.lock();
            group.owned = false;
            group.pid = None;
        }
        self.live.lock().remove(job_id);
        Ok(())
    }

    /// Drop everything kept of an ended persistent process.
    pub(crate) fn forget_direct(&self, job_id: &str) -> Result<()> {
        // The files first: without the row nobody would look for them.
        JobOutput::existing(&self.log_dir, job_id, 0).remove_files()?;
        self.store.delete(job_id)?;
        self.reaped_groups.lock().remove(job_id);
        Ok(())
    }

    /// Jobs of persistent processes that this host holds.
    pub(crate) fn held_persistent_jobs(&self) -> Vec<(JobRecord, String)> {
        let running = self.store.list_running().unwrap_or_else(|error| {
            log::warn!("jobs: running processes could not be listed: {error}");
            Vec::new()
        });
        running
            .into_iter()
            .filter(|record| self.holds_group(&record.id))
            .filter_map(|record| match &record.owner {
                JobOwner::PersistentProcess { instance_id } => {
                    let instance_id = instance_id.clone();
                    Some((record, instance_id))
                }
                _ => None,
            })
            .collect()
    }

    /// Bytes in the segment that `job_id` writes now.
    pub(crate) fn direct_log_len(&self, job_id: &str) -> u64 {
        crate::output::direct_log_len(&self.log_dir, job_id)
    }

    /// Make room in the log of `job_id`. Returns by how much offsets moved.
    pub(crate) fn cut_direct_log(&self, job_id: &str) -> Result<u64> {
        // The lock keeps a reader from seeing one half of the move.
        let live = self.live.lock().get(job_id).cloned();
        let _reading = live.as_ref().map(|job| job.output.lock());
        crate::output::cut_direct_log(&self.log_dir, job_id).map_err(JobError::from)
    }

    /// Session jobs of `conversation` of which anything still runs.
    fn live_jobs_of(&self, conversation: &str) -> Result<Vec<JobRecord>> {
        let mut jobs = self.store.session_jobs_of(conversation)?;
        let live: HashSet<String> = self.list_live()?.into_iter().map(|job| job.id).collect();
        jobs.retain(|job| live.contains(&job.id));
        Ok(jobs)
    }

    /// Give the jobs that `conversation` left running when its agent process
    /// ended to `session_id`, the executor that goes on with it. The caller
    /// knows that no other executor of the conversation runs.
    pub(crate) async fn return_jobs(
        &self,
        conversation: &str,
        session_id: &str,
    ) -> Result<Vec<JobRecord>> {
        // Between starts and stops, which go by the owner.
        let _admission = self.admission.write().await;
        let mut jobs = self.live_jobs_of(conversation)?;
        let owner = JobOwner::Session {
            session_id: session_id.to_string(),
        };
        jobs.retain(|job| job.owner != owner);
        if jobs.is_empty() {
            return Ok(jobs);
        }
        let ids: Vec<&str> = jobs.iter().map(|job| job.id.as_str()).collect();
        self.store.give_to_session(&ids, session_id)?;
        for job in &mut jobs {
            job.owner = owner.clone();
            if let Some(origin) = self.origins.lock().get_mut(&job.id) {
                origin.session_id = session_id.to_string();
            }
            if let Some(pending) = self.pending_records.lock().get_mut(&job.id) {
                pending.owner = owner.clone();
            }
        }
        log::info!("jobs: {} job(s) returned to their conversation", jobs.len());
        Ok(jobs)
    }

    /// The agent process ended, and with it every executor that owns jobs. They
    /// go on, but no longer without a limit: the conversation may never return.
    pub(crate) fn limit_session_jobs(&self) {
        match self.store.limit_session_jobs(now_ms()) {
            Ok(0) => {}
            Ok(count) => log::info!("jobs: {count} job(s) go on without their agent process"),
            Err(error) => log::warn!("jobs: jobs without an agent process stay unlimited: {error}"),
        }
    }

    /// Stop what `conversation` runs now and still runs after `grace`. Its agent
    /// process stops the jobs at once when it is asked to close the conversation,
    /// but one that restarted in the meantime does not know them.
    pub(crate) async fn stop_left_running(&self, conversation: &str, grace: Duration) {
        let left = match self.live_jobs_of(conversation) {
            Ok(jobs) => jobs,
            Err(error) => {
                log::warn!("jobs: the jobs of a closed conversation are unknown: {error}");
                return;
            }
        };
        if left.is_empty() {
            return;
        }
        // An executor never comes back. When the conversation does, its jobs get
        // another owner and are no longer meant.
        let owners: HashSet<String> = left
            .iter()
            .filter_map(|job| job.owner.owner_id().map(str::to_string))
            .collect();
        tokio::time::sleep(grace).await;
        for session_id in owners {
            match self.kill_owned_by(&JobOwner::Session { session_id }).await {
                Ok(stopped) if stopped.is_empty() => {}
                Ok(stopped) => log::info!(
                    "jobs: stopped {} job(s) that a closed conversation had left",
                    stopped.len()
                ),
                Err(error) => {
                    log::warn!("jobs: a job of a closed conversation may still run: {error}")
                }
            }
        }
    }

    /// Kill every job belonging to `owner`. Returns the ids killed.
    pub async fn kill_owned_by(&self, owner: &JobOwner) -> Result<Vec<String>> {
        let _admission = self.admission.write().await;
        let records = self.store.list_by_owner(owner)?;
        let mut stopped = Vec::new();
        let mut errors = Vec::new();
        if let JobOwner::Session { session_id } = owner {
            if self.session_proofs.lock().get(session_id) == Some(&false) {
                errors.push("origin journal admission was unconfirmed".into());
            }
        }
        for record in &records {
            if !record.status.is_terminal() || self.process_group_running(&record.id) == Some(true)
            {
                match self.stop_job(record, JobStopCause::Owner).await {
                    Ok(_) => stopped.push(record.id.clone()),
                    Err(error) => errors.push(error.to_string()),
                }
            }
            if self.process_group_running(&record.id) != Some(false) {
                errors.push(format!("job {} process group stop unconfirmed", record.id));
            }
        }
        // Ordinary session disposal excludes app-promoted jobs. Fold only this
        // owner's result; origin disposal still covers its promoted groups.
        if let JobOwner::Session { session_id } = owner {
            self.owner_proofs
                .lock()
                .insert(session_id.clone(), errors.is_empty());
            for record in &records {
                if let Some(group) = self.process_groups.lock().remove(&record.id) {
                    group.lock().retire();
                }
                self.origins.lock().remove(&record.id);
                self.pending_records.lock().remove(&record.id);
            }
            // A confirmed owner proof now answers for this owner's own reaped
            // groups. Origin-attributed App jobs keep theirs for origin disposal.
            if errors.is_empty() {
                let mut reaped = self.reaped_groups.lock();
                for record in &records {
                    reaped.remove(&record.id);
                }
            }
            self.remember_retired_owner(session_id);
        }
        if errors.is_empty() {
            Ok(stopped)
        } else {
            Err(JobError::Store(errors.join("; ")))
        }
    }

    pub(crate) fn list_by_origin_session(&self, session_id: &str) -> Result<Vec<JobRecord>> {
        if self.session_proofs.lock().get(session_id) == Some(&false) {
            return Err(JobError::Store("origin session stop unconfirmed".into()));
        }
        self.origin_records(session_id)
    }

    fn origin_records(&self, session_id: &str) -> Result<Vec<JobRecord>> {
        let mut records = self.store.list_by_origin_session(session_id)?;
        for (id, origin) in self.origins.lock().iter() {
            if origin.session_id == session_id && !records.iter().any(|r| &r.id == id) {
                if let Some(record) = self.pending_records.lock().get(id) {
                    records.push(record.clone());
                }
            }
        }
        Ok(records)
    }

    pub(crate) async fn kill_origin_session(&self, session_id: &str) -> Result<Vec<String>> {
        let _admission = self.admission.write().await;
        let first_close = self.closed_sessions.lock().insert(session_id.to_string());
        if first_close {
            self.remember_retired_owner(session_id);
        }
        if !first_close {
            return if self.session_proofs.lock().get(session_id) == Some(&true) {
                Ok(Vec::new())
            } else {
                Err(JobError::Store("origin session stop unconfirmed".into()))
            };
        }
        let previously_uncertain = self.session_proofs.lock().get(session_id) == Some(&false);
        // A failed journal insert poisons proof, but must not skip cleanup of
        // other jobs already admitted for this origin.
        // The write barrier closed admission before this authoritative snapshot.
        self.session_proofs
            .lock()
            .insert(session_id.to_string(), false);
        let records = match self.origin_records(session_id) {
            Ok(records) => records,
            Err(error) => {
                // A failed journal read cannot reopen admission or strand
                // signalable identities outside the retired owner's record.
                let ids: Vec<_> = self
                    .origins
                    .lock()
                    .iter()
                    .filter(|(_, origin)| origin.session_id == session_id)
                    .map(|(id, _)| id.clone())
                    .collect();
                for id in ids {
                    if let Some(group) = self.process_groups.lock().remove(&id) {
                        group.lock().retire();
                    }
                    self.origins.lock().remove(&id);
                    self.pending_records.lock().remove(&id);
                }
                return Err(error);
            }
        };
        let mut stopped = Vec::new();
        let mut errors = Vec::new();
        if previously_uncertain {
            errors.push("origin journal admission was unconfirmed".into());
        }
        for record in &records {
            let proof = self.process_group_running(&record.id);
            if !record.status.is_terminal() || proof == Some(true) {
                match self.stop_job(record, JobStopCause::Owner).await {
                    Ok(_) => stopped.push(record.id.clone()),
                    Err(error) => errors.push(error.to_string()),
                }
            }
            if self.process_group_running(&record.id) != Some(false) {
                errors.push(format!("job {} process group stop unconfirmed", record.id));
            }
        }
        let confirmed = errors.is_empty();
        self.session_proofs
            .lock()
            .insert(session_id.to_string(), confirmed);
        // A confirmed origin proof now answers for its reaped groups; an
        // unconfirmed one keeps their per-job records until eviction.
        if confirmed {
            self.reaped_groups
                .lock()
                .retain(|_, reaped_owner| reaped_owner != session_id);
        }
        self.remember_retired_owner(session_id);
        let mut ids: Vec<_> = records.iter().map(|record| record.id.clone()).collect();
        ids.extend(
            self.origins
                .lock()
                .iter()
                .filter(|(_, origin)| origin.session_id == session_id)
                .map(|(id, _)| id.clone()),
        );
        ids.sort();
        ids.dedup();
        for id in ids {
            if let Some(group) = self.process_groups.lock().remove(&id) {
                group.lock().retire();
            }
            self.origins.lock().remove(&id);
            self.pending_records.lock().remove(&id);
        }
        if !confirmed {
            return Err(JobError::Store(errors.join("; ")));
        }
        Ok(stopped)
    }

    /// Kill everything. Called at app exit so no job becomes an orphan daemon.
    /// Goes by the groups this host holds, so it needs no readable store, and
    /// asks all of them at once, so it takes as long as the slowest. An error
    /// names what could not be confirmed.
    pub async fn shutdown(&self) -> Result<Vec<String>> {
        let _admission = self.admission.write().await;
        self.all_closed.store(true, Ordering::SeqCst);
        let groups: Vec<_> = self
            .process_groups
            .lock()
            .iter()
            .map(|(id, group)| (id.clone(), Arc::clone(group)))
            .collect();
        let stops: Vec<_> = groups
            .into_iter()
            .map(|(id, group)| self.request_stop(&id, group, JobStopCause::Shutdown))
            .collect();
        let mut stopped = Vec::new();
        let mut errors = Vec::new();
        for stop in stops {
            match self.await_stopped(&stop).await {
                Ok(_) => stopped.push(stop.job_id),
                Err(error) => errors.push(error.to_string()),
            }
        }
        for (_, group) in self.process_groups.lock().drain() {
            group.lock().retire();
        }
        self.origins.lock().clear();
        self.pending_records.lock().clear();
        if errors.is_empty() {
            Ok(stopped)
        } else {
            Err(JobError::Store(errors.join("; ")))
        }
    }

    pub fn get(&self, job_id: &str) -> Result<Option<JobRecord>> {
        self.store.get(job_id)
    }

    /// Take the delivery of an ended agent-started job for `consumer`
    /// (ADR-0249 §7). Only the first consumer to claim it delivers.
    pub fn claim_delivery(&self, job_id: &str, consumer: &str) -> Result<bool> {
        self.store.claim_job_delivery(job_id, consumer, now_ms())
    }

    /// Ends that conversations are still owed, as the exit events that reported
    /// them, for a consumer reconciling what its events missed (ADR-0249 §7).
    /// Oldest first, at most [`SETTLEMENTS_PER_PAGE`] after `after`.
    pub(crate) fn settlements(&self, after: Option<&SettledAt>) -> Result<Vec<JobExit>> {
        let rows = self.store.owed_jobs(after, SETTLEMENTS_PER_PAGE)?;
        Ok(rows
            .into_iter()
            .map(|(record, delivery)| {
                let output_tail = Some(self.output_tail(&record));
                JobExit {
                    ended_at_ms: record.ended_at_ms.unwrap_or(record.started_at_ms),
                    job_id: record.id,
                    status: record.status,
                    exit_code: record.exit_code,
                    owner: record.owner,
                    started_at_ms: record.started_at_ms,
                    command: record.command,
                    label: record.label,
                    output_tail,
                    delivery: Some(delivery),
                }
            })
            .collect())
    }

    /// Find a RUNNING job by its OS pid.
    ///
    /// Exists for `terminate_process`, whose contract is pid-addressed. Only
    /// running jobs are considered: a terminal row's pid is cleared, and a
    /// recycled pid must never resolve to a finished job.
    pub fn find_running_by_pid(&self, pid: u32) -> Result<Option<JobRecord>> {
        Ok(self
            .store
            .list_running()?
            .into_iter()
            .find(|r| r.pid == Some(pid)))
    }

    /// Kill a running job addressed by pid. `Ok(None)` means no job owns that
    /// pid, leaving the caller free to fall back to a plain signal.
    pub async fn kill_by_pid(
        &self,
        pid: u32,
        requester: Option<&JobOwner>,
    ) -> Result<Option<JobRecord>> {
        let Some(found) = self.find_running_by_pid(pid)? else {
            return Ok(None);
        };
        self.kill(&found.id, requester).await.map(Some)
    }

    pub fn list(&self, owner: Option<&JobOwner>) -> Result<Vec<JobRecord>> {
        match owner {
            Some(JobOwner::Session { session_id })
                if self.session_proofs.lock().get(session_id) == Some(&false)
                    || self.owner_proofs.lock().get(session_id) == Some(&false) =>
            {
                Err(JobError::Store("owner process stop unconfirmed".into()))
            }
            Some(o) => self.store.list_by_owner(o),
            None => self.store.list_all(),
        }
    }

    /// [`Self::process_group_running`] for each of `records`, without a query
    /// for each.
    pub(crate) fn process_groups_running(&self, records: &[JobRecord]) -> Vec<Option<bool>> {
        if !self.group_proof_supported {
            return vec![None; records.len()];
        }
        let origins = self.store.origin_sessions().unwrap_or_default();
        records
            .iter()
            .map(|record| {
                self.held_group_running(&record.id).or_else(|| {
                    let origin = origins.get(&record.id).map(String::as_str);
                    self.owner_proves_stop(origin, Some(&record.owner))
                        .then_some(false)
                })
            })
            .collect()
    }

    /// None means ownership was lost, not that a former group's exit was seen.
    pub(crate) fn process_group_running(&self, job_id: &str) -> Option<bool> {
        if !self.group_proof_supported {
            return None;
        }
        self.held_group_running(job_id).or_else(|| {
            let origin = self.store.origin_session(job_id).ok().flatten();
            let owner = self.store.get(job_id).ok().flatten().map(|job| job.owner);
            self.owner_proves_stop(origin.as_deref(), owner.as_ref())
                .then_some(false)
        })
    }

    /// What this host knows itself of the group of `job_id`.
    fn held_group_running(&self, job_id: &str) -> Option<bool> {
        if let Some(group) = self.process_groups.lock().get(job_id).cloned() {
            return Some(group.lock().probe());
        }
        // Retired by the completion reap only after it was confirmed empty.
        self.reaped_groups
            .lock()
            .contains_key(job_id)
            .then_some(false)
    }

    /// Whether everything that the origin or the owner of a job had started was
    /// confirmed to have ended.
    fn owner_proves_stop(&self, origin: Option<&str>, owner: Option<&JobOwner>) -> bool {
        if origin.is_some_and(|id| self.session_proofs.lock().get(id) == Some(&true)) {
            return true;
        }
        matches!(owner, Some(JobOwner::Session { session_id })
            if self.owner_proofs.lock().get(session_id) == Some(&true))
    }

    /// Leader lifecycle rows for power and turn settlement (ADR-0244). Never
    /// gated on stop proof: an owner whose proof is unconfirmed still reports
    /// which of its jobs' leaders run. Callers get no group verdict here.
    pub(crate) fn lifecycle_records(
        &self,
        owner: Option<&JobOwner>,
        include_origin: bool,
    ) -> Result<Vec<JobRecord>> {
        match owner {
            Some(JobOwner::Session { session_id }) if include_origin => {
                self.origin_records(session_id)
            }
            Some(owner) => self.store.list_by_owner(owner),
            // Only what runs now is asked for. A server that is left running is
            // not work in progress: it must not keep the machine awake or a
            // turn open.
            None => {
                let mut records = self.store.list_running()?;
                records.retain(|job| job.owner.is_background_work());
                Ok(records)
            }
        }
    }

    /// Bound the per-owner admission and proof records (ADR-0244). Owners are
    /// executor/attempt ids, one per executor, never reused: keeping every one
    /// would grow a long-running Host by one entry per turn. Only the newest
    /// `retired_owner_capacity` owners keep their records. An evicted owner's
    /// jobs answer "unknown" (`None`), never "stopped", and its executor has
    /// already closed its own process admission before disposal.
    fn remember_retired_owner(&self, owner: &str) {
        let evicted: Vec<String> = {
            let mut order = self.retired_owner_order.lock();
            if order.iter().any(|known| known == owner) {
                return;
            }
            order.push_back(owner.to_string());
            let excess = order.len().saturating_sub(self.retired_owner_capacity);
            order.drain(..excess).collect()
        };
        for owner in evicted {
            // Only the journal can re-derive an evicted owner's uncertainty.
            if self.unrecorded_uncertain.lock().contains(&owner) {
                continue;
            }
            self.closed_sessions.lock().remove(&owner);
            self.session_proofs.lock().remove(&owner);
            self.owner_proofs.lock().remove(&owner);
            self.reaped_groups
                .lock()
                .retain(|_, reaped_owner| reaped_owner != &owner);
        }
    }

    /// Whether this host holds a group of `job_id` that still has a member.
    fn group_is_live(&self, job_id: &str) -> bool {
        let group = self.process_groups.lock().get(job_id).cloned();
        group.is_some_and(|group| group.lock().has_live_member())
    }

    /// Whether anything can still write to the log of `job_id`: its process, a
    /// descendant that holds its pipes, or a member of its group.
    fn log_is_in_use(&self, job_id: &str) -> bool {
        self.live.lock().contains_key(job_id) || self.group_is_live(job_id)
    }

    /// Wait until a job comes due, a job with a limit starts, or `longest` is
    /// over. What is due already does not count: its stop was tried just now.
    pub(crate) async fn until_next_deadline(&self, longest: Duration) {
        let now = now_ms();
        let due = self.store.next_due(now).unwrap_or_else(|error| {
            log::warn!("jobs: the next deadline could not be read: {error}");
            None
        });
        let pause = due.map_or(longest, |due| {
            Duration::from_millis(due.saturating_sub(now).unsigned_abs()).min(longest)
        });
        let _ = tokio::time::timeout(pause, self.limit_set.notified()).await;
    }

    /// Stop the jobs whose time is up, and tell of those whose time is nearly
    /// up. Asked for when the next one is due and at least once a minute, so a
    /// job that came due while the host was off is stopped soon after it is back.
    pub(crate) async fn enforce_deadlines(&self, now_ms: i64) {
        let due = self.store.jobs_due(now_ms, false).unwrap_or_else(|error| {
            log::warn!("jobs: deadlines could not be read: {error}");
            Vec::new()
        });
        for (record, _) in due {
            log::info!("jobs: the time of {} is up; stopping it", record.id);
            if let Err(error) = self.stop_job(&record, JobStopCause::Expired).await {
                log::warn!("jobs: {} is not stopped yet: {error}", record.id);
            }
        }
        // Without a listener nobody would hear it, and it is told only once.
        let listeners = self.expiring_listeners.lock().clone();
        if listeners.is_empty() {
            return;
        }
        let soon = now_ms + DETACHED_JOB_NOTICE.as_millis() as i64;
        for (record, expires_at_ms) in self.store.jobs_due(soon, true).unwrap_or_default() {
            match self.store.mark_reminded(&record.id, expires_at_ms, now_ms) {
                Ok(true) => {
                    let expiring = JobExpiring {
                        job_id: record.id,
                        command: record.command,
                        label: record.label,
                        expires_at_ms,
                    };
                    for listener in &listeners {
                        listener(expiring.clone());
                    }
                }
                Ok(false) => {}
                Err(error) => log::warn!("jobs: a reminder is told later: {error}"),
            }
        }
    }

    /// Let a detached job go on for another [`DETACHED_JOB_TTL`]. Returns when
    /// it ends now.
    pub(crate) fn extend_deadline(&self, job_id: &str) -> Result<i64> {
        let by = DETACHED_JOB_TTL.as_millis() as i64;
        self.store
            .extend_deadline(job_id, by, now_ms())?
            .ok_or_else(|| JobError::NotFound(job_id.to_string()))
    }

    /// When each running job that has a deadline is stopped.
    pub(crate) fn deadlines(&self) -> Result<HashMap<String, i64>> {
        self.store.deadlines()
    }

    /// The jobs that were stopped because their time was up.
    pub(crate) fn expired_jobs(&self) -> Result<HashSet<String>> {
        self.store.expired_jobs()
    }

    /// Whether the host is on its way out.
    pub(crate) fn is_closing(&self) -> bool {
        self.all_closed.load(Ordering::SeqCst)
    }

    /// Drop the ended jobs that history no longer keeps, each with its log.
    /// Returns how many.
    pub(crate) fn prune_history(&self, now_ms: i64) -> Result<usize> {
        let cutoff = now_ms - HISTORY_AGE.as_millis() as i64;
        let mut expired = self.store.expired_history(cutoff, HISTORY_ROWS)?;
        expired.retain(|id| !self.log_is_in_use(id));
        // The logs first: without the row nobody would look for them.
        expired.retain(
            |id| match JobOutput::existing(&self.log_dir, id, 0).remove_files() {
                Ok(()) => true,
                Err(error) => {
                    log::warn!("jobs: the log of {id} stays: {error}");
                    false
                }
            },
        );
        self.store.delete_all(&expired)?;
        let mut reaped = self.reaped_groups.lock();
        for id in &expired {
            reaped.remove(id);
        }
        Ok(expired.len())
    }

    /// Delete the logs of the jobs that ended first until all logs together,
    /// those of running jobs included, fit into `max_bytes`. The rows keep their
    /// byte counts: a reader learns that the output is gone, not that there was
    /// none.
    pub(crate) fn keep_logs_within(&self, max_bytes: u64) {
        let sizes = crate::output::log_sizes(&self.log_dir);
        let mut total: u64 = sizes.values().sum();
        if total <= max_bytes {
            return;
        }
        let ended = match self.store.list_terminal_oldest_first() {
            Ok(ended) => ended,
            Err(error) => {
                log::warn!("jobs: the logs take {total} bytes and stay: {error}");
                return;
            }
        };
        for record in ended {
            if total <= max_bytes {
                break;
            }
            let Some(size) = sizes.get(&record.id) else {
                continue;
            };
            if self.log_is_in_use(&record.id) {
                continue;
            }
            match JobOutput::existing(&self.log_dir, &record.id, 0).remove_files() {
                Ok(()) => total = total.saturating_sub(*size),
                Err(error) => log::warn!("jobs: the log of {} stays: {error}", record.id),
            }
        }
    }
}

/// Longest pause between two looks at a child whose end nobody reported.
const CHILD_LOOK: Duration = Duration::from_secs(1);

/// Tells when a child of this host may have ended. Looking every few
/// milliseconds instead costs several percent of a core with many idle jobs.
struct ChildExits {
    #[cfg(unix)]
    signal: Option<tokio::signal::unix::Signal>,
    pause: Duration,
}

impl ChildExits {
    fn listen() -> Self {
        Self {
            #[cfg(unix)]
            signal: tokio::signal::unix::signal(tokio::signal::unix::SignalKind::child()).ok(),
            pause: Duration::from_millis(10),
        }
    }

    async fn next(&mut self) {
        #[cfg(unix)]
        if let Some(signal) = &mut self.signal {
            // Several ends can arrive as one signal, and the look before this
            // may have been for another child: look now and then in any case.
            let _ = tokio::time::timeout(CHILD_LOOK, signal.recv()).await;
            return;
        }
        // The handle of the child is locked by whoever may have to stop it, so
        // nothing can wait on it.
        tokio::time::sleep(self.pause).await;
        self.pause = (self.pause * 2).min(CHILD_LOOK / 4);
    }
}

/// The place of a job that was admitted, until its row holds it. Dropping it
/// gives the place back.
struct Place {
    starting: Arc<Mutex<HashMap<String, JobOwner>>>,
    job_id: String,
}

impl Drop for Place {
    fn drop(&mut self) {
        self.starting.lock().remove(&self.job_id);
    }
}

/// A stop that was asked for and not confirmed yet.
struct PendingStop {
    job_id: String,
    group: Arc<Mutex<JobGroup>>,
    live: Option<Arc<LiveJob>>,
    grace: Duration,
    since: Instant,
    /// This was the first request, and something was there to stop.
    initiated: bool,
}

/// The log of a start that has led to no job yet. Dropping it removes the log.
struct NewLog(Option<JobOutput>);

impl NewLog {
    fn keep(mut self) {
        self.0 = None;
    }
}

impl Drop for NewLog {
    fn drop(&mut self) {
        if let Some(Err(error)) = self.0.as_mut().map(JobOutput::remove_files) {
            log::warn!("jobs: the log of a failed start stays: {error}");
        }
    }
}

/// Names the persistent process that is owed the end of a group.
pub(crate) fn persistent_group(instance_id: &str) -> String {
    format!("persistent-process:{instance_id}")
}

/// Records and reports the end of one job.
struct EndReport {
    store: Arc<JobStore>,
    job: Arc<LiveJob>,
    record: JobRecord,
}

impl EndReport {
    /// Settle the row, wake its readers and tell `listeners`. Nobody is told
    /// before the row is stored: until then the job stays listed as running and
    /// keeps its place, and the store is asked again.
    async fn publish(
        &self,
        status: JobStatus,
        exit_code: Option<i32>,
        ended_at_ms: i64,
        listeners: Vec<ExitListener>,
    ) {
        let mut pause = SAVE_RETRY_MIN;
        let (settled, delivery, output_tail) = loop {
            match self.save(status, exit_code, ended_at_ms).await {
                Ok(saved) => break saved,
                Err(error) => log::error!(
                    "jobs: the end of {} is not stored, trying again in {pause:?}: {error}",
                    self.record.id
                ),
            }
            tokio::time::sleep(pause).await;
            pause = next_save_retry(pause);
        };
        self.job.notify.notify_waiters();

        let exit = JobExit {
            job_id: self.record.id.clone(),
            status: settled.as_ref().map_or(status, |row| row.status),
            exit_code: settled.as_ref().map_or(exit_code, |row| row.exit_code),
            owner: self.record.owner.clone(),
            ended_at_ms: settled
                .as_ref()
                .and_then(|row| row.ended_at_ms)
                .unwrap_or(ended_at_ms),
            started_at_ms: self.record.started_at_ms,
            command: self.record.command.clone(),
            label: self.record.label.clone(),
            output_tail,
            delivery,
        };
        for listener in listeners {
            listener(exit.clone());
        }
    }

    /// Store the end. Returns the row as it is afterwards, because a kill may
    /// have settled it first, and what the agent that asked for it is told.
    async fn save(
        &self,
        status: JobStatus,
        exit_code: Option<i32>,
        ended_at_ms: i64,
    ) -> Result<(Option<JobRecord>, Option<JobDelivery>, Option<String>)> {
        let store = Arc::clone(&self.store);
        let job = Arc::clone(&self.job);
        let id = self.record.id.clone();
        tokio::task::spawn_blocking(move || {
            let mut out = job.output.lock();
            if job.direct {
                out.refresh_from_disk();
            }
            out.flush();
            let stopped_by = *job.stopped_by.lock();
            let (settled, delivery) = store.record_end(
                &id,
                &JobEnd {
                    status,
                    exit_code,
                    ended_at_ms,
                    stopped_by,
                    total_output_bytes: out.total_bytes(),
                    dropped_output_bytes: out.dropped_bytes(),
                },
            )?;
            let output_tail = delivery.as_ref().map(|_| out.tail(JOB_OUTPUT_TAIL_BYTES));
            Ok((settled, delivery, output_tail))
        })
        .await
        .map_err(|error| JobError::Store(error.to_string()))?
    }
}

/// Does `requester` own `owner`'s jobs? Exact match — a session may not touch
/// another session's, a scheduled task's, or an app-owned job.
fn owner_matches(requester: &JobOwner, owner: &JobOwner) -> bool {
    requester == owner
}

enum StreamKind {
    Stdout(tokio::process::ChildStdout),
    Stderr(tokio::process::ChildStderr),
}

/// Drain one pipe into the job's output store, waking pollers per chunk.
async fn pump<R: AsyncReadExt + Unpin>(
    reader: &mut R,
    buf: &mut [u8],
    output: &Arc<Mutex<JobOutput>>,
    notify: &Arc<Notify>,
) {
    loop {
        match reader.read(buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                // Lock is taken and released inside the loop body — never held
                // across the `.await` above.
                output.lock().append(&buf[..n], Instant::now());
                notify.notify_waiters();
            }
        }
    }
}

/// Drain the standard output of a job that its owner talks to: into the log for
/// the user, and into `pipes` for the owner.
async fn pump_piped(
    mut stdout: tokio::process::ChildStdout,
    mut log: std::fs::File,
    pipes: Arc<JobPipes>,
) {
    use std::io::Write;
    let mut buf = vec![0u8; 16 * 1024];
    while let Ok(n @ 1..) = stdout.read(&mut buf).await {
        // A log that cannot be written must not take the job down.
        let _ = log.write_all(&buf[..n]);
        pipes.append(&buf[..n]);
    }
    pipes.set_drained();
}

/// SIGTERM the whole process group (negated pid).
#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use tempfile::TempDir;

    fn supervisor(dir: &TempDir) -> JobSupervisor {
        let store = Arc::new(JobStore::new_in_memory().unwrap());
        JobSupervisor::new(store, dir.path().join("logs"))
    }

    fn session(id: &str) -> JobOwner {
        JobOwner::Session {
            session_id: id.into(),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_proof_journal_failure_never_returns_authoritative_empty() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(JobStore::new_in_memory().unwrap());
        let sup = JobSupervisor::new(store.clone(), dir.path().join("logs"));
        let sibling = sup
            .spawn_with_origin(
                sh("exec sleep 60", JobOwner::App),
                Some(JobOrigin {
                    session_id: "failed-origin".into(),
                    child_run_id: Some("child".into()),
                    dispatch_epoch: Some(1),
                }),
            )
            .await
            .unwrap();
        let sibling_group = sup.process_groups.lock()[&sibling.id].clone();
        store.fail_next_insert();
        let result = sup
            .spawn_with_origin(
                sh("sleep 60 & exit 0", JobOwner::App),
                Some(JobOrigin {
                    session_id: "failed-origin".into(),
                    child_run_id: Some("child".into()),
                    dispatch_epoch: Some(1),
                }),
            )
            .await;
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("journal write failure"));
        assert!(sup.list_by_origin_session("failed-origin").is_err());
        assert!(sup.kill_origin_session("failed-origin").await.is_err());
        assert!(
            sibling_group.lock().observe().unwrap().is_some(),
            "journal failure must not skip admitted siblings"
        );
        assert!(!sibling_group.lock().owned);
        sibling_group
            .lock()
            .signal_with(libc::SIGKILL, |_, _| panic!("retired identity signalled"));
        assert!(sup.process_groups.lock().is_empty());
        assert!(sup.origins.lock().is_empty());
        assert!(sup.pending_records.lock().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_proof_owner_retirement_cannot_signal_reused_identity() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let job = sup
            .spawn_with_origin(
                sh("sleep 60", JobOwner::App),
                Some(JobOrigin {
                    session_id: "owner".into(),
                    child_run_id: None,
                    dispatch_epoch: Some(1),
                }),
            )
            .await
            .unwrap();
        let group = sup.process_groups.lock()[&job.id].clone();
        sup.kill_origin_session("owner").await.unwrap();
        assert!(!group.lock().owned);
        group
            .lock()
            .signal_with(libc::SIGKILL, |_, _| panic!("retired pgid signalled"));
        assert!(sup.process_groups.lock().is_empty());
        assert!(sup.origins.lock().is_empty());
        assert_eq!(sup.process_group_running(&job.id), Some(false));
        assert!(
            sup.spawn(sh("exit 0", session("owner"))).await.is_err(),
            "legacy owner cannot reopen retired admission"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_proof_legacy_owner_retirement_clears_process_entries() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let job = sup
            .spawn(sh("exec sleep 60", session("legacy")))
            .await
            .unwrap();
        sup.kill_owned_by(&session("legacy")).await.unwrap();
        assert!(sup.process_groups.lock().is_empty());
        assert!(sup.origins.lock().is_empty());
        assert_eq!(sup.process_group_running(&job.id), Some(false));
        assert!(sup.spawn(sh("exit 0", session("legacy"))).await.is_err());
        assert!(
            sup.spawn_with_origin(
                sh("exit 0", session("legacy")),
                Some(JobOrigin {
                    session_id: "different-origin".into(),
                    child_run_id: None,
                    dispatch_epoch: None,
                })
            )
            .await
            .is_err(),
            "explicit origin cannot reopen a retired owner"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_proof_unconfirmed_retirement_fences_outstanding_handles() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let job = sup
            .spawn(sh("exec sleep 60", session("uncertain")))
            .await
            .unwrap();
        let group = sup.process_groups.lock()[&job.id].clone();
        // Lose proof support while keeping a real, unreaped fixture leader.
        // Retirement itself is exercised independently of a successful reap.
        group.lock().retire();
        assert!(!group.lock().owned);
        group
            .lock()
            .signal_with(libc::SIGKILL, |_, _| panic!("retired identity signalled"));
        assert!(sup.kill_origin_session("uncertain").await.is_err());
        assert!(sup.process_groups.lock().is_empty());
        assert!(sup.origins.lock().is_empty());
    }

    #[cfg(unix)]
    fn sh(command: &str, owner: JobOwner) -> SpawnJobRequest {
        let mut env = BTreeMap::new();
        // Keep PATH so the child can find real binaries under `env_clear()`.
        if let Ok(path) = std::env::var("PATH") {
            env.insert("PATH".to_string(), path);
        }
        SpawnJobRequest {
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

    fn scheduled(id: &str) -> JobOwner {
        JobOwner::ScheduledTask { task_id: id.into() }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_proof_windows_strategy_settles_lifecycle_without_process_group_proof() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(JobStore::new(dir.path().join("jobs.db")).unwrap());
        let sup = JobSupervisor::with_group_proof(store, dir.path().join("logs"), false);
        for _ in 0..(MAX_JOBS_PER_SESSION + 2) {
            let job = sup
                .spawn_with_origin(
                    sh("exit 0", session("windows")),
                    Some(JobOrigin {
                        session_id: "windows".into(),
                        child_run_id: None,
                        dispatch_epoch: None,
                    }),
                )
                .await
                .unwrap();
            assert_eq!(await_settled(&sup, &job.id).await.status, JobStatus::Exited);
            assert_eq!(sup.running_count(), 0);
            assert_eq!(sup.process_group_running(&job.id), None);
            assert!(sup.kill(&job.id, None).await.unwrap().status.is_terminal());
        }
        assert!(sup.process_groups.lock().is_empty());
        assert!(sup
            .list_by_origin_session("windows")
            .unwrap()
            .iter()
            .all(|job| job.status == JobStatus::Exited));
        assert!(sup.kill_origin_session("windows").await.is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_proof_origin_disposal_reaps_groups_after_leader_exit_and_pipe_drain() {
        for command in [
            "sleep 60 & exit 0",
            "sleep 60 </dev/null >/dev/null 2>&1 & exit 0",
        ] {
            let dir = TempDir::new().unwrap();
            let sup = supervisor(&dir);
            let job = sup
                .spawn_with_origin(
                    sh(command, JobOwner::App),
                    Some(JobOrigin {
                        session_id: "origin".into(),
                        child_run_id: Some("child".into()),
                        dispatch_epoch: Some(1),
                    }),
                )
                .await
                .unwrap();
            assert_eq!(await_settled(&sup, &job.id).await.status, JobStatus::Exited);
            assert_eq!(sup.process_group_running(&job.id), Some(true));
            assert_eq!(sup.running_count(), 1, "its descendant still runs");
            if command.contains("/dev/null") {
                await_live_dropped(&sup, &job.id).await;
                assert_eq!(sup.process_group_running(&job.id), Some(true));
            }
            assert_eq!(
                sup.kill_origin_session("origin").await.unwrap(),
                vec![job.id.clone()]
            );
            assert_eq!(sup.process_group_running(&job.id), Some(false));
            assert_eq!(sup.running_count(), 0);
        }
    }

    /// Lifetime promotion never changes which session must dispose the job.
    #[cfg(unix)]
    #[tokio::test]
    async fn origin_disposal_reaps_promoted_jobs_without_reaching_other_sessions() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let detached = sup
            .spawn_with_origin(
                sh("sleep 60", JobOwner::App),
                Some(JobOrigin {
                    session_id: "origin".into(),
                    child_run_id: Some("child".into()),
                    dispatch_epoch: Some(3),
                }),
            )
            .await
            .unwrap();
        let sibling = sup
            .spawn_with_origin(
                sh("sleep 60", JobOwner::App),
                Some(JobOrigin {
                    session_id: "sibling".into(),
                    child_run_id: None,
                    dispatch_epoch: None,
                }),
            )
            .await
            .unwrap();
        assert_eq!(
            sup.list_by_origin_session("origin").unwrap()[0].status,
            JobStatus::Running
        );
        assert_eq!(
            sup.kill_origin_session("origin").await.unwrap(),
            vec![detached.id.clone()]
        );
        assert_eq!(
            await_settled(&sup, &detached.id).await.status,
            JobStatus::Killed
        );
        assert!(sup
            .list_by_origin_session("origin")
            .unwrap()
            .iter()
            .all(|job| job.status.is_terminal()));
        assert_eq!(
            sup.get(&sibling.id).unwrap().unwrap().status,
            JobStatus::Running
        );
        sup.kill_origin_session("sibling").await.unwrap();
        await_settled(&sup, &sibling.id).await;
    }

    #[tokio::test]
    async fn stop_proof_lost_origin_process_ownership_never_proves_stop() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(JobStore::new_in_memory().unwrap());
        let record: JobRecord = serde_json::from_value(serde_json::json!({
            "id": "lost", "command": "work", "cwd": "/", "owner": { "kind": "app" },
            "status": "interrupted", "pid": null, "exitCode": null, "startedAtMs": 1,
            "endedAtMs": 2, "totalOutputBytes": 0, "droppedOutputBytes": 0, "label": null
        }))
        .unwrap();
        store
            .insert_with_origin(
                &record,
                Some(&JobOrigin {
                    session_id: "origin".into(),
                    child_run_id: None,
                    dispatch_epoch: None,
                }),
            )
            .unwrap();
        let sup = JobSupervisor::new(store, dir.path().join("logs"));
        assert_eq!(
            sup.list_by_origin_session("origin").unwrap()[0].status,
            JobStatus::Interrupted
        );
        assert!(sup.kill_origin_session("origin").await.is_err());
        assert!(sup.list_by_origin_session("other").unwrap().is_empty());
    }

    #[cfg(unix)]
    async fn await_reaped(sup: &JobSupervisor, id: &str) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while sup.process_groups.lock().contains_key(id) {
            assert!(Instant::now() < deadline, "job {id} group was never reaped");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// The leader is no longer a waitable child of this process: no zombie.
    #[cfg(unix)]
    fn assert_leader_reaped(pid: u32) {
        let mut status = 0;
        assert_eq!(
            unsafe { libc::waitpid(pid as libc::pid_t, &mut status, libc::WNOHANG) },
            -1,
            "leader {pid} was left as a zombie"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_finished_detached_job_is_reaped_without_keeping_its_group() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let job = sup.spawn(sh("true", JobOwner::App)).await.unwrap();
        assert_eq!(await_settled(&sup, &job.id).await.status, JobStatus::Exited);
        await_reaped(&sup, &job.id).await;
        assert_leader_reaped(job.pid.unwrap());
        assert!(sup.origins.lock().is_empty());
        assert!(
            sup.reaped_groups.lock().is_empty(),
            "a plain App job owes no stop proof"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stopping_a_job_that_just_ended_by_itself_is_no_error() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let job = sup
            .spawn_with_origin(sh("exit 3", JobOwner::App), Some(origin_of("attempt")))
            .await
            .unwrap();
        await_settled(&sup, &job.id).await;
        await_reaped(&sup, &job.id).await;
        // The caller saw the group a moment ago, so it asks for a stop.
        let ended = sup
            .stop_job(&job, JobStopCause::Owner)
            .await
            .unwrap()
            .record;
        assert_eq!(
            (ended.status, ended.exit_code),
            (JobStatus::Exited, Some(3))
        );
        // Without proof the end stays unknown.
        sup.reaped_groups.lock().clear();
        assert!(sup.stop_job(&job, JobStopCause::Owner).await.is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_proof_owing_job_stays_pinned_until_its_group_is_empty_then_folds_into_the_owner() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let survivor = sup
            .spawn_with_origin(
                sh("sleep 1 </dev/null >/dev/null 2>&1 & exit 0", JobOwner::App),
                Some(origin_of("durable-attempt")),
            )
            .await
            .unwrap();
        let quick = sup
            .spawn(sh("true", session("durable-attempt")))
            .await
            .unwrap();
        assert_eq!(
            await_settled(&sup, &survivor.id).await.status,
            JobStatus::Exited
        );
        // The descendant still lives: the zombie leader keeps the pgid signalable.
        assert_eq!(sup.process_group_running(&survivor.id), Some(true));
        await_reaped(&sup, &quick.id).await;
        await_reaped(&sup, &survivor.id).await;
        for job in [&survivor, &quick] {
            assert_leader_reaped(job.pid.unwrap());
            assert_eq!(sup.process_group_running(&job.id), Some(false));
        }
        assert!(sup.origins.lock().is_empty());
        assert_eq!(sup.reaped_groups.lock().len(), 2);
        assert!(sup
            .kill_origin_session("durable-attempt")
            .await
            .unwrap()
            .is_empty());
        // The owner's proof now answers for both; nothing per job remains.
        assert!(sup.reaped_groups.lock().is_empty());
        for job in [&survivor, &quick] {
            assert_eq!(sup.process_group_running(&job.id), Some(false));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn owner_cleanup_leaves_reaped_origin_jobs_for_origin_disposal() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let detached = sup
            .spawn_with_origin(sh("true", JobOwner::App), Some(origin_of("attempt")))
            .await
            .unwrap();
        await_settled(&sup, &detached.id).await;
        await_reaped(&sup, &detached.id).await;
        // Ordinary turn cleanup of the same executor's session-owned jobs.
        sup.kill_owned_by(&session("attempt")).await.unwrap();
        assert_eq!(sup.process_group_running(&detached.id), Some(false));
        assert!(sup.kill_origin_session("attempt").await.is_ok());
        assert_eq!(sup.process_group_running(&detached.id), Some(false));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_proof_admission_closes_per_executor_so_a_later_turn_can_run_jobs() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        // Turn 1 of a chat: its executor's cleanup closes that executor only.
        sup.spawn_attributed(
            sh("exec sleep 60", session("chat-turn-1-executor")),
            Some(origin_of("chat-turn-1-executor")),
            Some(delivered("chat", crate::types::JobNotify::OnExit)),
        )
        .await
        .unwrap();
        sup.kill_owned_by(&session("chat-turn-1-executor"))
            .await
            .unwrap();
        assert!(sup
            .spawn(sh("true", session("chat-turn-1-executor")))
            .await
            .is_err());
        // Turn 2 of the same chat runs a background and a detached command.
        let background = sup
            .spawn_attributed(
                sh("true", session("chat-turn-2-executor")),
                Some(origin_of("chat-turn-2-executor")),
                Some(delivered("chat", crate::types::JobNotify::OnExit)),
            )
            .await;
        assert!(background.is_ok(), "{background:?}");
        let detached = sup
            .spawn_with_origin(
                sh("true", JobOwner::App),
                Some(origin_of("chat-turn-2-executor")),
            )
            .await;
        assert!(detached.is_ok(), "{detached:?}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn eviction_never_turns_a_lost_journal_write_into_a_stop_proof() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(JobStore::new_in_memory().unwrap());
        let mut sup = JobSupervisor::new(store.clone(), dir.path().join("logs"));
        sup.retired_owner_capacity = 1;
        store.fail_next_insert();
        assert!(sup
            .spawn_with_origin(sh("true", JobOwner::App), Some(origin_of("lost-journal")))
            .await
            .is_err());
        // Newer executors push the failed owner out of the bounded order.
        for owner in ["executor-1", "executor-2"] {
            sup.kill_owned_by(&session(owner)).await.unwrap();
        }
        assert!(!sup.owner_proofs.lock().contains_key("executor-1"));
        // No journal row records the lost job, so its uncertainty stays.
        assert!(sup.list_by_origin_session("lost-journal").is_err());
        assert!(sup.kill_origin_session("lost-journal").await.is_err());
        assert!(sup
            .spawn_with_origin(sh("true", JobOwner::App), Some(origin_of("lost-journal")))
            .await
            .is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn retired_owner_records_are_bounded_to_the_newest_executors() {
        let dir = TempDir::new().unwrap();
        let mut sup = supervisor(&dir);
        sup.retired_owner_capacity = 2;
        for owner in ["executor-1", "executor-2", "executor-3"] {
            sup.kill_owned_by(&session(owner)).await.unwrap();
        }
        assert!(sup
            .kill_origin_session("executor-4")
            .await
            .unwrap()
            .is_empty());
        for evicted in ["executor-1", "executor-2"] {
            assert!(!sup.owner_proofs.lock().contains_key(evicted));
        }
        assert!(sup.owner_proofs.lock().contains_key("executor-3"));
        assert!(sup.closed_sessions.lock().contains("executor-4"));
        assert_eq!(sup.session_proofs.lock().get("executor-4"), Some(&true));
        assert_eq!(sup.retired_owner_order.lock().len(), 2);
        // The retained, newest owners stay closed.
        assert!(sup.spawn(sh("true", session("executor-3"))).await.is_err());
        assert!(sup.spawn(sh("true", session("executor-4"))).await.is_err());
    }

    /// Poll the store until the job settles or the budget runs out.
    async fn await_settled(sup: &JobSupervisor, id: &str) -> JobRecord {
        for _ in 0..200 {
            let rec = sup.get(id).unwrap().unwrap();
            if rec.status.is_terminal() {
                return rec;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("job {id} did not settle in time");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn spawn_preserves_workspace_port_env_received_over_rpc() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let mut request = serde_json::to_value(sh(
            "printf '%s/%s/%s' \"$COGNIA_PORT\" \"$COGNIA_PORT_COUNT\" \"$PORT\"",
            session("ports"),
        ))
        .unwrap();
        request["env"]["COGNIA_PORT"] = serde_json::json!("41020");
        request["env"]["COGNIA_PORT_COUNT"] = serde_json::json!("10");
        request["env"]["PORT"] = serde_json::json!("41020");
        let rec = sup
            .spawn(serde_json::from_value(request).unwrap())
            .await
            .unwrap();
        assert_eq!(await_settled(&sup, &rec.id).await.exit_code, Some(0));
        assert_eq!(sup.read(&rec.id, 0, 4096).unwrap().data, "41020/10/41020");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn spawn_captures_output_and_records_the_real_exit_code() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let rec = sup
            .spawn(sh("echo hello; exit 3", session("s1")))
            .await
            .unwrap();
        assert_eq!(rec.status, JobStatus::Running);

        let settled = await_settled(&sup, &rec.id).await;
        assert_eq!(settled.status, JobStatus::Exited);
        assert_eq!(
            settled.exit_code,
            Some(3),
            "real exit code, not a PTY guess"
        );

        let slice = sup.read(&rec.id, 0, 4096).unwrap();
        assert!(slice.data.contains("hello"), "got {:?}", slice.data);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn running_count_follows_jobs_until_they_settle() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        assert_eq!(sup.running_count(), 0);
        let rec = sup.spawn(sh("sleep 0.3", session("s1"))).await.unwrap();
        assert_eq!(sup.running_count(), 1);
        await_settled(&sup, &rec.id).await;
        assert_eq!(sup.running_count(), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stderr_is_captured_alongside_stdout() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let rec = sup
            .spawn(sh("echo out; echo err 1>&2", session("s1")))
            .await
            .unwrap();
        await_settled(&sup, &rec.id).await;
        let data = sup.read(&rec.id, 0, 4096).unwrap().data;
        assert!(data.contains("out"), "got {data:?}");
        assert!(data.contains("err"), "got {data:?}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kill_reaps_the_whole_process_group_not_just_the_wrapper_shell() {
        // THE regression test for the orphan-grandchild defect. The wrapper
        // `sh` spawns a grandchild `sleep` and exits its own foreground; a
        // plain `child.kill()` would leave the `sleep` running. Killing the
        // process group must reap it.
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let marker = dir.path().join("grandchild.pid");
        let cmd = format!(
            "sh -c 'echo $$ > {} ; sleep 60' & wait",
            marker.to_string_lossy()
        );
        let rec = sup.spawn(sh(&cmd, session("s1"))).await.unwrap();

        // Wait for the grandchild to announce its pid.
        let mut grandchild_pid = None;
        for _ in 0..100 {
            if let Ok(text) = std::fs::read_to_string(&marker) {
                if let Ok(pid) = text.trim().parse::<i32>() {
                    grandchild_pid = Some(pid);
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let grandchild_pid = grandchild_pid.expect("grandchild should have written its pid");
        // Sanity: it is alive right now.
        assert_eq!(unsafe { libc::kill(grandchild_pid, 0) }, 0);

        sup.kill(&rec.id, None).await.unwrap();
        await_settled(&sup, &rec.id).await;

        // Give the group kill a beat to land, then assert the grandchild is gone.
        let mut reaped = false;
        for _ in 0..80 {
            if unsafe { libc::kill(grandchild_pid, 0) } != 0 {
                reaped = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(
            reaped,
            "grandchild {grandchild_pid} survived the kill — process group was not reaped"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kill_marks_the_job_killed_and_is_idempotent() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let rec = sup.spawn(sh("sleep 30", session("s1"))).await.unwrap();

        sup.kill(&rec.id, None).await.unwrap();
        let settled = await_settled(&sup, &rec.id).await;
        assert_eq!(settled.status, JobStatus::Killed);

        // Second kill on an already-terminal job is a no-op, not an error.
        let again = sup.kill(&rec.id, None).await.unwrap();
        assert_eq!(again.status, JobStatus::Killed);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_agent_cannot_kill_another_sessions_job() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let rec = sup.spawn(sh("sleep 30", session("owner"))).await.unwrap();

        let err = sup.kill(&rec.id, Some(&session("intruder"))).await;
        assert!(matches!(err, Err(JobError::Forbidden(_))));
        // Still running — the rejection did not partially act.
        assert_eq!(
            sup.get(&rec.id).unwrap().unwrap().status,
            JobStatus::Running
        );

        // The owner may, and so may the UI (requester = None).
        sup.kill(&rec.id, Some(&session("owner"))).await.unwrap();
        await_settled(&sup, &rec.id).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kill_on_an_unknown_id_is_not_found() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        assert!(matches!(
            sup.kill("nope", None).await,
            Err(JobError::NotFound(_))
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn per_session_cap_rejects_the_ninth_concurrent_job() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let owner = session("s1");
        let mut ids = Vec::new();
        for _ in 0..MAX_JOBS_PER_SESSION {
            ids.push(sup.spawn(sh("sleep 30", owner.clone())).await.unwrap().id);
        }
        let err = sup.spawn(sh("sleep 30", owner.clone())).await;
        assert!(
            matches!(err, Err(JobError::LimitReached(_))),
            "expected the per-session cap to reject, got {err:?}"
        );

        // Another session is unaffected — the cap is per owner, not global-only.
        sup.spawn(sh("sleep 30", session("s2"))).await.unwrap();

        for id in ids {
            let _ = sup.kill(&id, None).await;
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn admissions_at_the_same_time_cannot_share_the_last_place() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let owner = session("busy");
        for round in 0..200 {
            let start = std::sync::Barrier::new(MAX_JOBS_PER_SESSION + 4);
            let places: Vec<_> = std::thread::scope(|scope| {
                let takers: Vec<_> = (0..MAX_JOBS_PER_SESSION + 4)
                    .map(|n| {
                        let (sup, owner, start) = (&sup, &owner, &start);
                        scope.spawn(move || {
                            start.wait();
                            sup.take_place(&format!("{round}-{n}"), owner).ok()
                        })
                    })
                    .collect();
                takers
                    .into_iter()
                    .filter_map(|taker| taker.join().unwrap())
                    .collect()
            });
            assert_eq!(places.len(), MAX_JOBS_PER_SESSION);
        }
        assert!(sup.starting.lock().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_full_session_starts_no_more_and_a_server_takes_no_place() {
        let dir = TempDir::new().unwrap();
        let sup = Arc::new(supervisor(&dir));
        // What a plugin keeps running takes no place of a job.
        for n in 0..MAX_JOBS_GLOBAL {
            let mut server = running_row(&format!("server-{n}"), 999_999);
            server.owner = JobOwner::PersistentProcess {
                instance_id: format!("i{n}"),
            };
            sup.store.insert(&server).unwrap();
        }
        let starts: Vec<_> = (0..MAX_JOBS_PER_SESSION + 4)
            .map(|_| {
                let sup = Arc::clone(&sup);
                tokio::spawn(async move { sup.spawn(sh("sleep 30", session("busy"))).await })
            })
            .collect();
        let mut started = 0;
        for job in starts {
            match job.await.unwrap() {
                Ok(_) => started += 1,
                Err(error) => assert!(matches!(error, JobError::LimitReached(_)), "{error}"),
            }
        }
        assert_eq!(started, MAX_JOBS_PER_SESSION);
        assert!(sup.starting.lock().is_empty());
        assert_eq!(sup.running_count(), MAX_JOBS_PER_SESSION);

        // A start that fails gives its place back.
        let mut broken = sh("true", session("other"));
        broken.program = "/does/not/exist".into();
        assert!(sup.spawn(broken).await.is_err());
        assert!(sup.starting.lock().is_empty());
        sup.shutdown().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_detached_job_is_announced_once_and_stopped_when_its_time_is_up() {
        const HOUR: i64 = 60 * 60 * 1000;
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let seen = exits(&sup);
        let job = sup
            .spawn_attributed(
                sh("sleep 60", JobOwner::App),
                Some(origin_of("s1")),
                Some(delivered("chat", Default::default())),
            )
            .await
            .unwrap();
        let held = sup.spawn(sh("sleep 60", session("s1"))).await.unwrap();
        let start = job.started_at_ms;
        // Nobody listens yet, so nobody would hear it.
        sup.enforce_deadlines(start + 23 * HOUR).await;
        let told = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&told);
        sup.on_expiring(Arc::new(move |job: JobExpiring| {
            sink.lock().push((job.job_id, job.expires_at_ms))
        }));

        sup.enforce_deadlines(start + 23 * HOUR - 1).await;
        assert!(told.lock().is_empty());
        for _ in 0..3 {
            sup.enforce_deadlines(start + 23 * HOUR).await;
        }
        assert_eq!(*told.lock(), [(job.id.clone(), start + 24 * HOUR)]);

        assert_eq!(sup.extend_deadline(&job.id).unwrap(), start + 48 * HOUR);
        assert!(sup.extend_deadline(&held.id).is_err());
        sup.enforce_deadlines(start + 25 * HOUR).await;
        assert!(is_alive(job.pid.unwrap()));
        assert_eq!(told.lock().len(), 1);
        sup.enforce_deadlines(start + 47 * HOUR).await;
        assert_eq!(told.lock().len(), 2);

        sup.enforce_deadlines(start + 48 * HOUR).await;
        assert!(!is_alive(job.pid.unwrap()));
        assert!(is_alive(held.pid.unwrap()));
        let exit = await_exit(&seen, &job.id).await;
        assert_eq!(
            exit.delivery.unwrap().stopped_by,
            Some(JobStopCause::Expired)
        );
        assert_eq!(sup.settlements(None).unwrap().len(), 1, "the agent is told");
        sup.shutdown().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn asking_again_for_the_same_start_never_starts_a_second_process() {
        let dir = TempDir::new().unwrap();
        let ran = dir.path().join("ran");
        let open = || {
            let store = JobStore::new(dir.path().join("jobs.sqlite")).unwrap();
            JobSupervisor::new(Arc::new(store), dir.path().join("logs"))
        };
        let request = |owner: JobOwner, key: &str| SpawnJobRequest {
            start_key: Some(key.into()),
            ..sh(&format!("echo x >> '{}'", ran.display()), owner)
        };
        let sup = open();
        // The second request comes while the first one is still at work.
        let (first, again) = tokio::join!(
            sup.spawn(request(scheduled("nightly"), "slot-1")),
            sup.spawn(request(scheduled("nightly"), "slot-1")),
        );
        let first = first.unwrap();
        assert_eq!(first.id, again.unwrap().id);
        await_live_dropped(&sup, &first.id).await;
        let ended = sup
            .spawn(request(scheduled("nightly"), "slot-1"))
            .await
            .unwrap();
        assert_eq!(
            (ended.id, ended.status),
            (first.id.clone(), JobStatus::Exited)
        );

        // Another occurrence and another task are starts of their own.
        for (owner, key) in [("nightly", "slot-2"), ("weekly", "slot-1")] {
            let other = sup.spawn(request(scheduled(owner), key)).await.unwrap();
            assert_ne!(other.id, first.id);
            await_live_dropped(&sup, &other.id).await;
        }
        sup.shutdown().await.unwrap();
        drop(sup);

        let restarted = open();
        restarted.reconcile_on_boot().unwrap();
        let known = restarted
            .spawn(request(scheduled("nightly"), "slot-1"))
            .await
            .unwrap();
        assert_eq!(known.id, first.id);
        assert_eq!(std::fs::read_to_string(&ran).unwrap().lines().count(), 3);

        // The key goes with the job when the history drops it.
        restarted.store.delete(&first.id).unwrap();
        let fresh = restarted
            .spawn(request(scheduled("nightly"), "slot-1"))
            .await
            .unwrap();
        assert_ne!(fresh.id, first.id);
        await_live_dropped(&restarted, &fresh.id).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_start_that_failed_may_be_asked_for_again() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let request = |program: &str| SpawnJobRequest {
            program: program.into(),
            start_key: Some("slot".into()),
            ..sh("true", scheduled("nightly"))
        };
        assert!(sup.spawn(request("/does/not/exist")).await.is_err());
        let job = sup.spawn(request("/bin/sh")).await.unwrap();
        assert_eq!(await_settled(&sup, &job.id).await.exit_code, Some(0));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_limit_of_a_scheduled_job_is_kept_and_nobody_is_asked_about_it() {
        const MINUTE: i64 = 60 * 1000;
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let told = Arc::new(Mutex::new(0));
        let sink = Arc::clone(&told);
        sup.on_expiring(Arc::new(move |_| *sink.lock() += 1));
        let limited = sup
            .spawn(SpawnJobRequest {
                max_runtime_ms: Some(30 * MINUTE as u64),
                ..sh("sleep 60", scheduled("nightly"))
            })
            .await
            .unwrap();
        let unlimited = sup
            .spawn(sh("sleep 60", scheduled("weekly")))
            .await
            .unwrap();
        let due = limited.started_at_ms + 30 * MINUTE;

        sup.enforce_deadlines(due - 1).await;
        assert!(is_alive(limited.pid.unwrap()));
        assert_eq!(*told.lock(), 0);
        assert!(sup.deadlines().unwrap().is_empty());
        assert!(sup.extend_deadline(&limited.id).is_err());

        sup.enforce_deadlines(due).await;
        assert!(!is_alive(limited.pid.unwrap()));
        assert_eq!(
            await_settled(&sup, &limited.id).await.status,
            JobStatus::Killed
        );
        assert!(is_alive(unlimited.pid.unwrap()));
        sup.shutdown().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_limit_outlives_the_host_that_started_the_job() {
        let dir = TempDir::new().unwrap();
        let pid = orphan("sleep 60");
        let store = Arc::new(JobStore::new_in_memory().unwrap());
        let job = JobRecord {
            owner: scheduled("nightly"),
            ..running_row("left", pid)
        };
        let process = JobProcess {
            started_at: ProcessIdentity::of(pid).unwrap().started_at,
            host: gone_host(),
        };
        let terms = StartTerms {
            max_runtime_ms: Some(1_000),
            ..Default::default()
        };
        store
            .insert_attributed(&job, None, None, Some(&process), terms)
            .unwrap();
        let sup = JobSupervisor::new(store, dir.path().join("logs"));
        sup.reconcile_on_boot().unwrap();
        sup.enforce_deadlines(job.started_at_ms + 999).await;
        assert!(is_alive(pid));
        sup.enforce_deadlines(job.started_at_ms + 1_000).await;
        assert!(!is_alive(pid));
        assert_eq!(await_settled(&sup, "left").await.status, JobStatus::Killed);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn old_jobs_leave_the_history_together_with_their_log() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let ended = sup.spawn(sh("echo done", session("s1"))).await.unwrap();
        await_live_dropped(&sup, &ended.id).await;
        // Its descendant still writes to the log.
        let draining = sup
            .spawn(sh("(sleep 60; echo late) & exit 0", session("s1")))
            .await
            .unwrap();
        await_settled(&sup, &draining.id).await;
        let running = sup.spawn(sh("sleep 60", session("s1"))).await.unwrap();

        let later = now_ms() + HISTORY_AGE.as_millis() as i64;
        assert_eq!(sup.prune_history(later - 60_000).unwrap(), 0);
        assert_eq!(sup.prune_history(later + 60_000).unwrap(), 1);
        assert!(sup.get(&ended.id).unwrap().is_none());
        assert!(sup.get(&draining.id).unwrap().is_some());
        let mut logs: Vec<_> = crate::output::log_sizes(&sup.log_dir).into_keys().collect();
        logs.sort();
        let mut kept = vec![draining.id.clone(), running.id.clone()];
        kept.sort();
        assert_eq!(logs, kept);

        let working = sup.lifecycle_records(None, false).unwrap();
        assert_eq!(working.len(), 1, "history is no work in progress");
        assert_eq!(working[0].id, running.id);
        sup.shutdown().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn incomplete_live_utf8_waits_for_a_continuation_or_exit() {
        for (suffix, expected, offset) in [(r"printf '\270\255'", "中", 3), ("exit 0", "�", 1)] {
            let dir = TempDir::new().unwrap();
            let sup = supervisor(&dir);
            let script =
                format!(r"printf '\344'; while [ ! -f resume ]; do sleep 0.01; done; {suffix}");
            let mut request = sh(&script, session("s1"));
            request.cwd = dir.path().to_path_buf();
            let rec = sup.spawn(request).await.unwrap();
            let live = sup.live.lock()[&rec.id].clone();
            tokio::time::timeout(Duration::from_secs(3), async {
                while live.output.lock().total_bytes() == 0 {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .unwrap();
            let pending = sup.read(&rec.id, 0, 1).unwrap();
            assert_eq!(pending.data, "");
            assert_eq!(pending.next_offset, 0);
            let wait = sup.wait_for_output(&rec.id, 0, 1, Duration::from_secs(3));
            tokio::pin!(wait);
            assert!(tokio::time::timeout(Duration::from_millis(20), &mut wait)
                .await
                .is_err());
            std::fs::write(dir.path().join("resume"), b"").unwrap();
            let page = wait.await.unwrap();
            assert_eq!(page.data, expected);
            assert_eq!(page.next_offset, offset);
            if offset == 1 {
                assert!(page.status.is_terminal());
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn wait_for_output_returns_as_soon_as_bytes_land() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let rec = sup
            .spawn(sh("sleep 0.2; echo late-arrival", session("s1")))
            .await
            .unwrap();

        let slice = sup
            .wait_for_output(&rec.id, 0, 4096, Duration::from_secs(5))
            .await
            .unwrap();
        assert!(
            slice.data.contains("late-arrival"),
            "long-poll should have woken on the write, got {:?}",
            slice.data
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn wait_for_output_returns_on_exit_even_with_no_output() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let rec = sup
            .spawn(sh("sleep 0.1; exit 0", session("s1")))
            .await
            .unwrap();

        let slice = sup
            .wait_for_output(&rec.id, 0, 4096, Duration::from_secs(5))
            .await
            .unwrap();
        assert!(slice.status.is_terminal());
        assert_eq!(slice.data, "");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn wait_for_output_times_out_without_consuming_anything() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let rec = sup.spawn(sh("sleep 30", session("s1"))).await.unwrap();

        let slice = sup
            .wait_for_output(&rec.id, 0, 4096, Duration::from_millis(150))
            .await
            .unwrap();
        assert_eq!(slice.data, "");
        assert_eq!(
            slice.next_offset, 0,
            "a timeout must not advance the offset"
        );
        let _ = sup.kill(&rec.id, None).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn output_survives_the_live_state_being_dropped() {
        // After settle, reads fall back to the on-disk log. This is what makes
        // "what did last night's build print?" answerable across a restart.
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let rec = sup
            .spawn(sh("echo durable-line", session("s1")))
            .await
            .unwrap();
        await_settled(&sup, &rec.id).await;

        sup.live.lock().remove(&rec.id);
        let slice = sup.read(&rec.id, 0, 4096).unwrap();
        assert!(slice.data.contains("durable-line"), "got {:?}", slice.data);
    }

    /// Poll until the waiter has drained the pumps and dropped the live entry.
    async fn await_live_dropped(sup: &JobSupervisor, id: &str) {
        for _ in 0..200 {
            if !sup.live.lock().contains_key(id) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("live state for job {id} was never dropped");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn finished_jobs_release_their_live_state_without_losing_late_bytes() {
        // Leak regression: the live map used to keep every finished job's ring
        // buffer for the process lifetime. A backgrounded grandchild holds the
        // pipes past the wrapper's exit and writes after the row has settled;
        // those bytes must survive the live entry being dropped.
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let rec = sup
            .spawn(sh(
                "echo first; (sleep 0.3; echo grandchild-tail) & printf last-before-exit",
                session("s1"),
            ))
            .await
            .unwrap();

        let settled = await_settled(&sup, &rec.id).await;
        assert_eq!(settled.status, JobStatus::Exited);
        // Settled but the grandchild still holds the pipes: not yet drained.
        assert!(
            sup.live.lock().contains_key(&rec.id),
            "live state must outlive settle while the pumps are still open"
        );

        await_live_dropped(&sup, &rec.id).await;
        assert!(sup.live.lock().is_empty(), "no finished job may stay live");

        let slice = sup.read(&rec.id, 0, 4096).unwrap();
        for needle in ["first", "last-before-exit", "grandchild-tail"] {
            assert!(
                slice.data.contains(needle),
                "missing {needle:?} in {:?}",
                slice.data
            );
        }
        assert!(slice.status.is_terminal());
        let after = sup.get(&rec.id).unwrap().unwrap();
        assert_eq!(
            after.total_output_bytes, slice.next_offset,
            "counters are refreshed after the drain, not frozen at settle"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_log_budget_counts_what_is_on_disk_and_spares_what_still_runs() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let fill = "head -c 1000 /dev/zero | tr '\\0' x";
        let mut ended = Vec::new();
        for _ in 0..3 {
            let job = sup.spawn(sh(fill, session("s1"))).await.unwrap();
            await_live_dropped(&sup, &job.id).await;
            ended.push(job.id);
        }
        let running = sup
            .spawn(sh(&format!("{fill}; sleep 60"), session("s1")))
            .await
            .unwrap();
        sup.wait_for_output(&running.id, 999, 1, Duration::from_secs(5))
            .await
            .unwrap();
        let left = || -> Vec<&str> {
            let sizes = crate::output::log_sizes(&sup.log_dir);
            let has_log = |id: &&String| sizes.get(*id).is_some_and(|size| *size > 0);
            ended.iter().filter(has_log).map(String::as_str).collect()
        };

        // The rows know nothing of the running job's output, and far too much
        // of a log that is gone.
        sup.store.insert(&running_row("gone", 999_999)).unwrap();
        sup.store
            .settle("gone", JobStatus::Exited, None, 1)
            .unwrap();
        sup.store
            .update_output_counters("gone", 1 << 40, 0)
            .unwrap();
        sup.keep_logs_within(4_000);
        assert_eq!(left().len(), 3);
        sup.keep_logs_within(3_999);
        assert_eq!(left(), [&ended[1], &ended[2]]);
        let page = sup.read(&ended[0], 0, 100).unwrap();
        assert_eq!((page.from_offset, page.next_offset), (1000, 1000));

        sup.keep_logs_within(0);
        assert!(left().is_empty());
        assert_eq!(sup.read(&running.id, 0, 4096).unwrap().data.len(), 1000);
        sup.shutdown().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn exit_listeners_fire_once_with_the_terminal_verdict() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let seen: Arc<Mutex<Vec<JobExit>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        sup.on_exit(Arc::new(move |exit| sink.lock().push(exit)));

        let rec = sup.spawn(sh("exit 7", session("s1"))).await.unwrap();
        await_settled(&sup, &rec.id).await;
        // The listener runs after settle; give the task a beat to land.
        tokio::time::sleep(Duration::from_millis(100)).await;

        let events = seen.lock().clone();
        assert_eq!(events.len(), 1, "exactly one exit event per job");
        assert_eq!(events[0].job_id, rec.id);
        assert_eq!(events[0].exit_code, Some(7));
        assert_eq!(events[0].status, JobStatus::Exited);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kill_owned_by_reaps_one_session_and_leaves_others_alone() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let doomed = sup.spawn(sh("sleep 30", session("doomed"))).await.unwrap();
        let spared = sup.spawn(sh("sleep 30", session("spared"))).await.unwrap();

        let killed = sup.kill_owned_by(&session("doomed")).await.unwrap();
        assert_eq!(killed, vec![doomed.id.clone()]);
        await_settled(&sup, &doomed.id).await;
        assert_eq!(
            sup.get(&spared.id).unwrap().unwrap().status,
            JobStatus::Running
        );
        let _ = sup.kill(&spared.id, None).await;
    }

    #[tokio::test]
    async fn reconcile_on_boot_clears_ghost_rows_before_the_caps_count_them() {
        let dir = TempDir::new().unwrap();
        let store = Arc::new(JobStore::new_in_memory().unwrap());
        // Simulate a previous lifetime that died with a job still running.
        store
            .insert(&JobRecord {
                id: "ghost".into(),
                command: "sleep 999".into(),
                cwd: "/tmp".into(),
                owner: session("old"),
                status: JobStatus::Running,
                exit_code: None,
                pid: Some(999_999),
                started_at_ms: 1,
                ended_at_ms: None,
                total_output_bytes: 0,
                dropped_output_bytes: 0,
                label: None,
            })
            .unwrap();

        let sup = JobSupervisor::new(Arc::clone(&store), dir.path().join("logs"));
        let ids = sup.reconcile_on_boot().unwrap();
        assert_eq!(ids, vec!["ghost".to_string()]);
        assert_eq!(
            store.get("ghost").unwrap().unwrap().status,
            JobStatus::Interrupted
        );
        assert_eq!(store.count_running(None).unwrap(), 0);
    }

    /// A process in its own group that no supervisor started, as a crashed
    /// host leaves one. A thread reaps it, as init does for a real orphan.
    #[cfg(unix)]
    fn orphan(script: &str) -> u32 {
        use std::os::unix::process::CommandExt;
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", script])
            .process_group(0)
            .spawn()
            .unwrap();
        let pid = child.id();
        std::thread::spawn(move || child.wait());
        pid
    }

    #[cfg(unix)]
    fn is_alive(pid: u32) -> bool {
        ProcessIdentity::of(pid).is_some()
    }

    #[cfg(unix)]
    fn running_row(id: &str, pid: u32) -> JobRecord {
        JobRecord {
            id: id.into(),
            command: "pnpm dev".into(),
            cwd: "/tmp".into(),
            owner: session("old"),
            status: JobStatus::Running,
            exit_code: None,
            pid: Some(pid),
            started_at_ms: 1,
            ended_at_ms: None,
            total_output_bytes: 0,
            dropped_output_bytes: 0,
            label: None,
        }
    }

    /// A host process that no longer runs: this one's pid, a minute earlier.
    #[cfg(unix)]
    fn gone_host() -> ProcessIdentity {
        let own = ProcessIdentity::of(std::process::id()).unwrap();
        ProcessIdentity {
            started_at: own.started_at - 60,
            ..own
        }
    }

    /// A store as a crashed host leaves it: `pid` recorded as running since
    /// `started_at`.
    #[cfg(unix)]
    fn crashed_store(id: &str, pid: u32, started_at: Option<u64>) -> Arc<JobStore> {
        store_of_host(gone_host(), id, pid, started_at)
    }

    #[cfg(unix)]
    fn store_of_host(
        host: ProcessIdentity,
        id: &str,
        pid: u32,
        started_at: Option<u64>,
    ) -> Arc<JobStore> {
        let store = Arc::new(JobStore::new_in_memory().unwrap());
        let delivery = JobDelivery {
            session_id: "chat".into(),
            run_id: None,
            notify: Default::default(),
            stopped_by: None,
            claimed_by: None,
        };
        let process = started_at.map(|started_at| JobProcess { started_at, host });
        store
            .insert_attributed(
                &running_row(id, pid),
                None,
                Some(&delivery),
                process.as_ref(),
                StartTerms::default(),
            )
            .unwrap();
        store
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_second_host_leaves_the_jobs_of_a_running_one_alone() {
        let dir = TempDir::new().unwrap();
        let pid = orphan("exec sleep 60");
        let host_pid = orphan("exec sleep 60");
        let started_at = ProcessIdentity::of(pid).unwrap().started_at;
        let host = ProcessIdentity::of(host_pid).unwrap();
        let store = store_of_host(host, "theirs", pid, Some(started_at));

        let second = JobSupervisor::new(Arc::clone(&store), dir.path().join("second"));
        assert!(second.reconcile_on_boot().unwrap().is_empty());
        assert!(second.shutdown().await.unwrap().is_empty());
        drop(second);
        let row = store.get("theirs").unwrap().unwrap();
        assert_eq!((row.status, row.pid), (JobStatus::Running, Some(pid)));
        assert!(is_alive(pid), "another host's job was stopped");

        unsafe { libc::kill(-(host_pid as i32), libc::SIGKILL) };
        while is_alive(host_pid) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let next = JobSupervisor::new(Arc::clone(&store), dir.path().join("next"));
        assert!(next.reconcile_on_boot().unwrap().is_empty());
        assert_eq!(
            store.job_process("theirs").unwrap().unwrap().host,
            next.host.unwrap(),
            "the job belongs to the host that took it over"
        );
        assert_eq!(next.shutdown().await.unwrap(), vec!["theirs".to_string()]);
        assert!(!is_alive(pid));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_job_that_outlived_a_crash_stays_running_and_can_be_stopped() {
        let dir = TempDir::new().unwrap();
        let marker = dir.path().join("grandchild.pid");
        let pid = orphan(&format!(
            "sleep 60 & echo $! > '{}'; wait",
            marker.display()
        ));
        let grandchild = loop {
            match std::fs::read_to_string(&marker)
                .ok()
                .and_then(|text| text.trim().parse::<u32>().ok())
            {
                Some(pid) => break pid,
                None => tokio::time::sleep(Duration::from_millis(10)).await,
            }
        };
        let started_at = ProcessIdentity::of(pid).unwrap().started_at;
        let store = crashed_store("left", pid, Some(started_at));
        let sup = JobSupervisor::new(Arc::clone(&store), dir.path().join("logs"));

        assert!(sup.reconcile_on_boot().unwrap().is_empty());
        let row = store.get("left").unwrap().unwrap();
        assert_eq!((row.status, row.pid), (JobStatus::Running, Some(pid)));
        assert_eq!(sup.running_count(), 1, "a surviving job is not a ghost");
        assert_eq!(sup.process_group_running("left"), Some(true));

        let killed = sup.kill("left", None).await.unwrap();
        assert_eq!(killed.status, JobStatus::Killed);
        assert!(!is_alive(pid));
        assert!(!is_alive(grandchild), "the whole group is stopped");
        assert_eq!(sup.running_count(), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_adopted_job_reports_its_end_only_when_its_process_ends() {
        let dir = TempDir::new().unwrap();
        let pid = orphan("sleep 1");
        let started_at = ProcessIdentity::of(pid).unwrap().started_at;
        let store = crashed_store("left", pid, Some(started_at));
        let sup = JobSupervisor::new(Arc::clone(&store), dir.path().join("logs"));
        assert!(sup.reconcile_on_boot().unwrap().is_empty());
        // As the hosts do: listeners come after the reconcile.
        let exits = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&exits);
        sup.on_exit(Arc::new(move |exit| seen.lock().push(exit)));
        assert!(sup.settlements(None).unwrap().is_empty());

        let settled = await_settled(&sup, "left").await;
        assert_eq!(settled.status, JobStatus::Interrupted);
        assert_eq!((settled.exit_code, settled.pid), (None, None));
        for _ in 0..200 {
            if !exits.lock().is_empty() && sup.process_groups.lock().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let exits = exits.lock();
        assert_eq!(exits.len(), 1);
        assert_eq!(exits[0].status, JobStatus::Interrupted);
        assert_eq!(exits[0].delivery.as_ref().unwrap().session_id, "chat");
        assert!(sup.process_groups.lock().is_empty());
        assert!(sup.live.lock().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_process_that_only_shares_the_pid_is_never_adopted_or_signalled() {
        let dir = TempDir::new().unwrap();
        let pid = orphan("exec sleep 60");
        let started_at = ProcessIdentity::of(pid).unwrap().started_at;
        // Another start time, and none recorded (a row from before it was).
        for recorded in [Some(started_at - 60), None] {
            let store = crashed_store("left", pid, recorded);
            let sup = JobSupervisor::new(Arc::clone(&store), dir.path().join("logs"));
            assert_eq!(sup.reconcile_on_boot().unwrap(), vec!["left".to_string()]);
            let row = store.get("left").unwrap().unwrap();
            assert_eq!((row.status, row.pid), (JobStatus::Interrupted, None));
            assert_eq!(sup.running_count(), 0);
            sup.shutdown().await.unwrap();
            drop(sup);
            assert!(is_alive(pid), "somebody else's process was signalled");
        }
        unsafe { libc::kill(-(pid as i32), libc::SIGKILL) };
    }

    #[cfg(unix)]
    #[test]
    fn a_pid_taken_by_another_process_ends_the_adopted_group() {
        let pid = orphan("exec sleep 60");
        let process = ProcessIdentity::of(pid).unwrap();
        let mut group = JobGroup::adopt(process).unwrap();
        assert!(group.observe().unwrap().is_none());
        assert!(group.probe());
        group.leader = Leader::Adopted(ProcessIdentity {
            started_at: process.started_at - 60,
            ..process
        });
        group.signal_with(libc::SIGKILL, |_, _| panic!("a reused pid was signalled"));
        assert!(group.observe().unwrap().is_some());
        assert!(!group.probe());
        drop(group);
        assert!(is_alive(pid));
        unsafe { libc::kill(-(pid as i32), libc::SIGKILL) };
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_surviving_job_whose_log_cannot_open_is_still_taken_over_and_stopped() {
        let dir = TempDir::new().unwrap();
        let not_a_dir = dir.path().join("logs");
        std::fs::write(&not_a_dir, "").unwrap();
        let pid = orphan("exec sleep 60");
        let started_at = ProcessIdentity::of(pid).unwrap().started_at;
        let store = crashed_store("left", pid, Some(started_at));
        let sup = JobSupervisor::new(Arc::clone(&store), not_a_dir);
        assert!(sup.reconcile_on_boot().unwrap().is_empty());
        assert!(is_alive(pid));
        assert_eq!(sup.running_count(), 1);
        let shown = sup.read("left", 0, 4096).unwrap();
        assert_eq!(
            (shown.status, shown.data.as_str()),
            (JobStatus::Running, "")
        );
        assert_eq!(
            sup.kill("left", None).await.unwrap().status,
            JobStatus::Killed
        );
        assert!(!is_alive(pid));
    }

    /// Make every write of `store` fail, or work again.
    fn read_only(store: &JobStore, on: bool) {
        let state = if on { "ON" } else { "OFF" };
        store
            .conn
            .lock()
            .execute_batch(&format!("PRAGMA query_only = {state}"))
            .unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_surviving_job_whose_row_cannot_be_written_is_marked_as_soon_as_it_can() {
        let dir = TempDir::new().unwrap();
        let pid = orphan("exec sleep 60");
        let started_at = ProcessIdentity::of(pid).unwrap().started_at;
        let store = crashed_store("left", pid, Some(started_at));
        let sup = JobSupervisor::new(Arc::clone(&store), dir.path().join("logs"));
        read_only(&store, true);
        assert!(sup.reconcile_on_boot().unwrap().is_empty());
        assert_eq!(sup.running_count(), 1);
        read_only(&store, false);
        for _ in 0..200 {
            if store.job_process("left").unwrap().unwrap().host == sup.host.unwrap() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(
            store.job_process("left").unwrap().unwrap().host,
            sup.host.unwrap()
        );
        sup.shutdown().await.unwrap();
        assert!(!is_alive(pid));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_row_the_start_could_not_look_into_can_be_stopped_later() {
        let dir = TempDir::new().unwrap();
        let pid = orphan("exec sleep 60");
        let started_at = ProcessIdentity::of(pid).unwrap().started_at;
        let store = crashed_store("left", pid, Some(started_at));
        store.insert(&running_row("ghost", 999_999)).unwrap();
        let rename = |from: &str, to: &str| {
            let sql = format!("ALTER TABLE {from} RENAME TO {to}");
            store.conn.lock().execute_batch(&sql).unwrap();
        };
        rename("job_processes", "out_of_reach");
        let sup = JobSupervisor::new(Arc::clone(&store), dir.path().join("logs"));
        assert!(sup.reconcile_on_boot().unwrap().is_empty());
        rename("out_of_reach", "job_processes");

        assert_eq!(
            sup.kill("left", None).await.unwrap().status,
            JobStatus::Killed
        );
        assert!(!is_alive(pid));
        assert_eq!(
            sup.kill("ghost", None).await.unwrap().status,
            JobStatus::Interrupted
        );
        assert_eq!(sup.running_count(), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_end_that_cannot_be_stored_is_told_only_once_it_is() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let seen = exits(&sup);
        let job = sup
            .spawn_attributed(
                sh("echo done; sleep 0.2; exit 3", session("s1")),
                None,
                Some(delivered("chat", Default::default())),
            )
            .await
            .unwrap();
        read_only(&sup.store, true);
        while is_alive(job.pid.unwrap()) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let waited = sup
            .wait_for_output(&job.id, 5, 4096, Duration::from_millis(700))
            .await
            .unwrap();
        assert_eq!(waited.status, JobStatus::Running);
        assert!(seen.lock().is_empty(), "nobody hears of an unstored end");
        assert_eq!(
            sup.get(&job.id).unwrap().unwrap().status,
            JobStatus::Running
        );
        assert!(sup.live.lock().contains_key(&job.id));

        read_only(&sup.store, false);
        let exit = await_exit(&seen, &job.id).await;
        assert_eq!((exit.status, exit.exit_code), (JobStatus::Exited, Some(3)));
        assert_eq!(exit.output_tail.as_deref(), Some("done\n"));
        let row = sup.get(&job.id).unwrap().unwrap();
        assert_eq!((row.status, row.exit_code), (JobStatus::Exited, Some(3)));
        await_live_dropped(&sup, &job.id).await;
        assert_eq!(seen.lock().len(), 1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_stop_ends_the_process_while_the_store_refuses_and_keeps_its_cause() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let seen = exits(&sup);
        let job = sup
            .spawn_attributed(
                sh("exec sleep 60", session("s1")),
                None,
                Some(delivered("chat", Default::default())),
            )
            .await
            .unwrap();
        read_only(&sup.store, true);
        let stopped = sup.kill(&job.id, None).await.unwrap();
        assert_eq!((stopped.status, stopped.pid), (JobStatus::Killed, None));
        assert!(!is_alive(job.pid.unwrap()));
        read_only(&sup.store, false);
        let exit = await_exit(&seen, &job.id).await;
        assert_eq!(exit.status, JobStatus::Killed);
        assert_eq!(
            exit.delivery.unwrap().stopped_by,
            Some(JobStopCause::Person)
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_needs_no_readable_store_and_stops_all_at_once() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let mut jobs = Vec::new();
        for owner in ["a", "b", "c"] {
            let stubborn = "trap '' TERM; while :; do sleep 0.05; done";
            jobs.push(sup.spawn(sh(stubborn, session(owner))).await.unwrap());
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        sup.store
            .conn
            .lock()
            .execute_batch("ALTER TABLE jobs RENAME TO out_of_reach")
            .unwrap();
        let since = Instant::now();
        let mut stopped = sup.shutdown().await.unwrap();
        assert!(
            since.elapsed() < KILL_ESCALATION * 2,
            "one after another took {:?}",
            since.elapsed()
        );
        let mut ids: Vec<_> = jobs.iter().map(|job| job.id.clone()).collect();
        ids.sort();
        stopped.sort();
        assert_eq!(stopped, ids);
        for job in jobs {
            assert!(!is_alive(job.pid.unwrap()));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn what_a_job_left_in_its_group_counts_is_listed_and_can_be_stopped() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let left = "sleep 60 </dev/null >/dev/null 2>&1 & exit 0";
        let mut jobs = Vec::new();
        for _ in 0..MAX_JOBS_PER_SESSION {
            jobs.push(sup.spawn(sh(left, session("s1"))).await.unwrap());
        }
        for job in &jobs {
            assert_eq!(await_settled(&sup, &job.id).await.status, JobStatus::Exited);
            await_live_dropped(&sup, &job.id).await;
        }
        assert_eq!(sup.list_live().unwrap().len(), MAX_JOBS_PER_SESSION);
        assert!(matches!(
            sup.spawn(sh("true", session("s1"))).await,
            Err(JobError::LimitReached(_))
        ));
        assert!(matches!(
            sup.kill(&jobs[0].id, Some(&session("other"))).await,
            Err(JobError::Forbidden(_))
        ));

        let receipt = sup.kill_with_receipt(&jobs[0].id, None).await.unwrap();
        assert!(receipt.stop_initiated);
        assert_eq!(receipt.record.status, JobStatus::Exited);
        assert_eq!(sup.process_group_running(&jobs[0].id), Some(false));
        assert_eq!(sup.running_count(), MAX_JOBS_PER_SESSION - 1);
        let again = sup.kill_with_receipt(&jobs[0].id, None).await.unwrap();
        assert!(!again.stop_initiated);
        assert!(sup.spawn(sh("true", session("s1"))).await.is_ok());
        sup.shutdown().await.unwrap();
        assert_eq!(sup.running_count(), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_stop_of_a_plain_job_reaches_a_descendant_that_ignores_it() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let marker = dir.path().join("descendant.pid");
        let job = sup
            .spawn(sh(
                &format!(
                    "sh -c \"trap '' TERM; echo \\$\\$ > '{}'; while :; do sleep 0.05; done\" \
                     </dev/null >/dev/null 2>&1 & wait",
                    marker.display()
                ),
                JobOwner::App,
            ))
            .await
            .unwrap();
        let descendant = loop {
            let text = std::fs::read_to_string(&marker).unwrap_or_default();
            match text.trim().parse::<u32>() {
                Ok(pid) => break pid,
                Err(_) => tokio::time::sleep(Duration::from_millis(10)).await,
            }
        };
        sup.kill(&job.id, None).await.unwrap();
        assert!(!is_alive(descendant));
        await_reaped(&sup, &job.id).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_start_that_leads_to_no_job_leaves_no_log() {
        let dir = TempDir::new().unwrap();
        let logs = dir.path().join("logs");
        let sup = supervisor(&dir);
        let count = || std::fs::read_dir(&logs).unwrap().count();
        let mut missing = sh("true", JobOwner::App);
        missing.program = "/nowhere/at-all".into();
        assert!(sup.spawn(missing).await.is_err());
        assert_eq!(count(), 0);
        sup.store.fail_next_insert();
        assert!(sup.spawn(sh("echo hello", JobOwner::App)).await.is_err());
        assert_eq!(count(), 0);

        let job = sup.spawn(sh("echo hello", JobOwner::App)).await.unwrap();
        await_settled(&sup, &job.id).await;
        await_live_dropped(&sup, &job.id).await;
        assert_eq!(count(), 1);
        std::fs::remove_file(logs.join(format!("{}.log", job.id))).unwrap();
        assert_eq!(sup.read(&job.id, 0, 4096).unwrap().data, "");
        assert_eq!(count(), 0, "reading a removed log creates none");
    }

    #[tokio::test]
    async fn the_start_removes_only_old_logs_of_no_known_job() {
        let dir = TempDir::new().unwrap();
        let logs = dir.path().join("logs");
        std::fs::create_dir_all(&logs).unwrap();
        let sup = supervisor(&dir);
        let id = || uuid::Uuid::new_v4().to_string();
        let (known, unknown, recent) = (id(), id(), id());
        let mut row = JobRecord {
            id: known.clone(),
            command: "make".into(),
            cwd: "/tmp".into(),
            owner: JobOwner::App,
            status: JobStatus::Exited,
            exit_code: Some(0),
            pid: None,
            started_at_ms: 1,
            ended_at_ms: Some(2),
            total_output_bytes: 0,
            dropped_output_bytes: 0,
            label: None,
        };
        sup.store.insert(&row).unwrap();
        row.id = "not-a-log-name".into();
        let long_ago = std::time::SystemTime::now() - OWNERLESS_LOG_AGE * 2;
        let write = |name: String, old: bool| {
            let file = std::fs::File::create(logs.join(&name)).unwrap();
            if old {
                file.set_modified(long_ago).unwrap();
            }
            name
        };
        let kept = [
            write(format!("{known}.log"), true),
            write(format!("{recent}.log"), false),
            write("notes.log".into(), true),
            write("handover-1".into(), true),
        ];
        write(format!("{unknown}.log"), true);
        write(format!("{unknown}.log.1"), true);
        sup.reconcile_on_boot().unwrap();
        let mut left: Vec<_> = std::fs::read_dir(&logs)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        let mut kept = kept.to_vec();
        kept.sort();
        assert_eq!(left, kept);
    }

    /// Run by the test below in a process of its own.
    #[cfg(unix)]
    #[tokio::test]
    #[ignore = "aborts its process on purpose"]
    async fn crash_with_a_job_running() {
        let Ok(dir) = std::env::var("COGNIA_JOBS_CRASH_DIR") else {
            return;
        };
        let dir = PathBuf::from(dir);
        let store = Arc::new(JobStore::new(dir.join("jobs.sqlite")).unwrap());
        let sup = JobSupervisor::new(store, dir.join("logs"));
        let job = sup.spawn(sh("exec sleep 60", JobOwner::App)).await.unwrap();
        std::fs::write(dir.join("job"), &job.id).unwrap();
        std::process::abort();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_next_host_takes_over_what_a_crashed_one_left() {
        let dir = TempDir::new().unwrap();
        let crashed = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "supervisor::tests::crash_with_a_job_running",
                "--ignored",
            ])
            .env("COGNIA_JOBS_CRASH_DIR", dir.path())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap();
        assert!(!crashed.success());
        let id = std::fs::read_to_string(dir.path().join("job")).unwrap();
        let store = Arc::new(JobStore::new(dir.path().join("jobs.sqlite")).unwrap());
        let pid = store.get(&id).unwrap().unwrap().pid.unwrap();
        assert!(is_alive(pid), "the job outlives the crash");

        let sup = JobSupervisor::new(store, dir.path().join("logs"));
        assert!(sup.reconcile_on_boot().unwrap().is_empty());
        assert_eq!(sup.get(&id).unwrap().unwrap().status, JobStatus::Running);
        assert_eq!(sup.shutdown().await.unwrap(), vec![id.clone()]);
        assert!(!is_alive(pid));
        assert_eq!(sup.get(&id).unwrap().unwrap().status, JobStatus::Killed);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kill_by_pid_reaps_the_owning_job() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let rec = sup.spawn(sh("sleep 30", session("s1"))).await.unwrap();
        let pid = rec.pid.expect("spawned job has a pid");

        let killed = sup.kill_by_pid(pid, None).await.unwrap();
        assert_eq!(killed.map(|r| r.id), Some(rec.id.clone()));
        assert_eq!(await_settled(&sup, &rec.id).await.status, JobStatus::Killed);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kill_by_pid_returns_none_for_a_pid_we_do_not_own() {
        // The caller must be able to tell "not ours" from "failed", so it can
        // fall back to a plain signal instead of refusing to act.
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        assert!(sup.kill_by_pid(999_999, None).await.unwrap().is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kill_by_pid_does_not_resolve_a_recycled_pid_to_a_finished_job() {
        // Terminal rows clear their pid; if they did not, an unrelated process
        // that later reused the number could be matched to a dead job.
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let rec = sup.spawn(sh("exit 0", session("s1"))).await.unwrap();
        let pid = rec.pid.expect("spawned job has a pid");
        await_settled(&sup, &rec.id).await;

        assert!(sup.kill_by_pid(pid, None).await.unwrap().is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kill_by_pid_still_honours_owner_scoping() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let rec = sup.spawn(sh("sleep 30", session("owner"))).await.unwrap();
        let pid = rec.pid.unwrap();

        assert!(matches!(
            sup.kill_by_pid(pid, Some(&session("intruder"))).await,
            Err(JobError::Forbidden(_))
        ));
        let _ = sup.kill(&rec.id, None).await;
    }

    #[test]
    fn owner_matching_is_exact_across_kinds_and_ids() {
        assert!(owner_matches(&session("a"), &session("a")));
        assert!(!owner_matches(&session("a"), &session("b")));
        assert!(!owner_matches(&session("a"), &JobOwner::App));
        assert!(!owner_matches(
            &JobOwner::ScheduledTask {
                task_id: "t".into()
            },
            &session("t")
        ));
        assert!(owner_matches(&JobOwner::App, &JobOwner::App));
    }

    #[cfg(unix)]
    fn delivered(session_id: &str, notify: crate::types::JobNotify) -> JobDelivery {
        JobDelivery {
            session_id: session_id.into(),
            run_id: Some(format!("execution:agent:{session_id}")),
            notify,
            stopped_by: None,
            claimed_by: None,
        }
    }

    #[cfg(unix)]
    fn origin_of(session_id: &str) -> JobOrigin {
        JobOrigin {
            session_id: session_id.into(),
            child_run_id: None,
            dispatch_epoch: None,
        }
    }

    #[cfg(unix)]
    fn exits(sup: &JobSupervisor) -> Arc<Mutex<Vec<JobExit>>> {
        let seen: Arc<Mutex<Vec<JobExit>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        sup.on_exit(Arc::new(move |exit| sink.lock().push(exit)));
        seen
    }

    #[cfg(unix)]
    async fn await_exit(seen: &Arc<Mutex<Vec<JobExit>>>, id: &str) -> JobExit {
        for _ in 0..200 {
            if let Some(exit) = seen.lock().iter().find(|exit| exit.job_id == id) {
                return exit.clone();
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("no exit event for job {id}");
    }

    /// ADR-0249: a fast job can exit before its start returns; its exit event
    /// still carries the session and run it reports into, and its output.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_agent_started_job_reports_its_contract_and_tail_on_exit() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let seen = exits(&sup);
        let rec = sup
            .spawn_attributed(
                sh("echo first; echo done; exit 3", session("s1")),
                Some(origin_of("s1")),
                Some(delivered("s1", crate::types::JobNotify::OnExit)),
            )
            .await
            .unwrap();
        let exit = await_exit(&seen, &rec.id).await;
        assert_eq!(exit.exit_code, Some(3));
        assert_eq!(exit.command, "echo first; echo done; exit 3");
        assert_eq!(exit.started_at_ms, rec.started_at_ms);
        assert!(exit.output_tail.as_deref().unwrap_or("").contains("done"));
        assert_eq!(
            exit.delivery,
            Some(delivered("s1", crate::types::JobNotify::OnExit))
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_job_without_a_delivery_contract_carries_no_tail() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let seen = exits(&sup);
        let rec = sup.spawn(sh("echo quiet", session("s1"))).await.unwrap();
        let exit = await_exit(&seen, &rec.id).await;
        assert!(exit.delivery.is_none());
        assert!(exit.output_tail.is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_delivery_must_name_the_session_it_reports_into() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let refused = sup
            .spawn_attributed(
                sh("true", session("executor-1")),
                Some(origin_of("executor-1")),
                Some(delivered(" ", crate::types::JobNotify::OnExit)),
            )
            .await;
        assert!(refused.is_err());
        assert!(sup.list(None).unwrap().is_empty(), "nothing was started");
    }

    /// `kill_shell` is the agent stopping its own job: it must not wake it.
    /// A person's stop from the Job Center is reported.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_stop_records_whether_the_agent_or_a_person_asked() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let seen = exits(&sup);
        let mut ids = Vec::new();
        for _ in 0..2 {
            ids.push(
                sup.spawn_attributed(
                    sh("sleep 30", session("s1")),
                    Some(origin_of("s1")),
                    Some(delivered("s1", crate::types::JobNotify::OnExit)),
                )
                .await
                .unwrap()
                .id,
            );
        }
        sup.kill(&ids[0], Some(&session("s1"))).await.unwrap();
        sup.kill(&ids[1], None).await.unwrap();
        let by_agent = await_exit(&seen, &ids[0]).await;
        let by_person = await_exit(&seen, &ids[1]).await;
        assert_eq!(by_agent.status, JobStatus::Killed);
        assert_eq!(
            by_agent.delivery.and_then(|delivery| delivery.stopped_by),
            Some(JobStopCause::Agent)
        );
        assert_eq!(
            by_person.delivery.and_then(|delivery| delivery.stopped_by),
            Some(JobStopCause::Person)
        );
    }

    /// Reconciliation reads what the events reported, from the store.
    #[cfg(unix)]
    #[tokio::test]
    async fn settlements_list_ended_agent_jobs_for_a_session() {
        let dir = TempDir::new().unwrap();
        let sup = supervisor(&dir);
        let seen = exits(&sup);
        // A byte that is no text does not end what the agent gets to read.
        let ended = sup
            .spawn_attributed(
                sh("printf 'one\\377two reconciled\\n'", session("s1")),
                Some(origin_of("s1")),
                Some(delivered("s1", crate::types::JobNotify::OnExit)),
            )
            .await
            .unwrap();
        let running = sup
            .spawn_attributed(
                sh("sleep 30", session("s1")),
                Some(origin_of("s1")),
                Some(delivered("s1", crate::types::JobNotify::OnExit)),
            )
            .await
            .unwrap();
        let other = sup
            .spawn_attributed(
                sh("true", session("s2")),
                Some(origin_of("s2")),
                Some(delivered("s2", crate::types::JobNotify::OnExit)),
            )
            .await
            .unwrap();
        let plain = sup.spawn(sh("true", session("s1"))).await.unwrap();
        for id in [&ended.id, &other.id, &plain.id] {
            await_exit(&seen, id).await;
        }

        let silent = sup
            .spawn_attributed(
                sh("true", session("s1")),
                Some(origin_of("s1")),
                Some(delivered("s1", crate::types::JobNotify::None)),
            )
            .await
            .unwrap();
        await_exit(&seen, &silent.id).await;
        assert!(sup.claim_delivery(&other.id, "window").unwrap());

        let rows = sup.settlements(None).unwrap();
        assert_eq!(
            rows.iter()
                .map(|row| row.job_id.as_str())
                .collect::<Vec<_>>(),
            vec![ended.id.as_str()],
            "only ends that a conversation is still owed"
        );
        assert_eq!(
            rows[0].output_tail.as_deref(),
            Some("one\u{fffd}two reconciled\n")
        );
        assert_eq!(
            rows[0]
                .delivery
                .as_ref()
                .map(|delivery| delivery.session_id.as_str()),
            Some("s1")
        );
        let _ = sup.kill(&running.id, None).await;
    }
}
