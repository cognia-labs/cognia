//! [`ArtifactApps`]: the one object the desktop host keeps for Artifact Apps.
//! It ties the launch queue, the leases, the bridges, the account session and
//! the locator together, and owns the authorisation state machine end to end
//! (ADR-0261 §5):
//!
//! ```text
//!  URL / in-app Open ──▶ queue: Waiting ──(account unlocked)──▶ Authorizing ──▶ main window asked
//!                                                                    │
//!        main window answers (launch_respond) ◀───────────────────────┘
//!          refuse ─▶ ended                approve ─▶ receipt check ─▶ lease Opening ─▶ window built
//!                                                                           │
//!          shell_bootstrap ─▶ Bootstrapped ─▶ shell_ready ─▶ Shown ─▶ RuntimeReady (main records it)
//! ```
//!
//! Every method that a Tauri command calls takes the caller's window label
//! first and refuses a caller the rule does not allow: management and launch
//! answers come only from the main window, shell calls only from an app
//! window that holds a live lease. Nothing here blocks on I/O while holding
//! the state lock: receipt reads and entry writes happen outside it, and the
//! lock is re-taken to apply the result.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Instant;

use cognia_desktop_entries::{AccountId, RegistrationOutcome, SigningOutcome};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::Value;

use crate::bridge::{Completion, Submit, Waiter};
use crate::error::{ArtifactAppError, Result};
use crate::ids::{
    AccountSession, AppWindowLabel, HostRequestId, InstallId, LaunchId, PublicationId,
    MAIN_WINDOW_LABEL,
};
use crate::launch_url::{is_launch_url, parse_launch_url};
use crate::leases::{
    GrantOutcome, LeaseGrant, LeaseSummary, LeaseTable, ReadyStage, ReadyTransition,
};
use crate::limits::{
    BOOTSTRAP_MAX_BYTES, BRIDGE_DEADLINE, BRIDGE_MAX_IN_FLIGHT, LAUNCH_HANDSHAKE_DEADLINE,
    LAUNCH_QUEUE_CAPACITY, LAUNCH_QUEUE_TTL, MAX_APP_WINDOWS, MAX_INSTALLS_PER_ACCOUNT,
    REFUSAL_CODE_MAX_LEN,
};
use crate::locator::{CreateEntry, Locator};
use crate::queue::{LaunchQueue, LaunchSource};
use crate::storage::{parse_request, StorageResponse};

/// One question to the main window: may `install_id` launch now? Sent as the
/// `artifact-app://launch-request` event and listed by `host_info`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchRequest {
    pub launch_id: LaunchId,
    pub install_id: InstallId,
}

/// A launch request that was turned away before reaching the main window.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchRefusal {
    pub install_id: InstallId,
    pub code: &'static str,
}

/// What capturing launch URLs did.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureReport {
    /// Queued, or merged into a queued request.
    pub queued: Vec<InstallId>,
    /// Already running: focus these windows.
    pub focus: Vec<AppWindowLabel>,
    /// Turned away (queue full, install removed).
    pub refused: Vec<LaunchRefusal>,
    /// Questions newly asked of the main window.
    pub dispatch: Vec<LaunchRequest>,
    /// `artifact-app` URLs whose id was malformed.
    pub malformed: usize,
    /// URLs that are not Artifact App launches at all.
    pub ignored: usize,
}

/// What the main window's in-app Open got.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum LaunchOutcome {
    /// The install already has a window; it was focused.
    Focused { window: LeaseSummary },
    /// Queued until an account is unlocked.
    Waiting,
    /// The main window is being asked under `launch_id` (also sent as an
    /// event); answer it with `launch_respond`.
    Authorizing { launch_id: LaunchId },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LaunchResult {
    pub outcome: LaunchOutcome,
    /// Questions newly asked, the in-app one included.
    pub dispatch: Vec<LaunchRequest>,
}

/// The main window's answer to a launch question.
#[derive(Clone, Debug, PartialEq)]
pub enum LaunchDecision {
    Approve {
        publication_id: PublicationId,
        /// Opaque launch materials for the shell, taken once.
        bootstrap: Value,
    },
    Refuse {
        /// A stable code the main window chose (e.g. `not_installed`).
        code: String,
    },
}

impl LaunchDecision {
    pub fn approve(publication_id: &str, bootstrap: Value) -> Result<Self> {
        let publication_id = PublicationId::parse(publication_id)?;
        let size = serde_json::to_vec(&bootstrap)
            .map_err(|_| ArtifactAppError::InvalidRequest("bootstrap"))?
            .len();
        if size > BOOTSTRAP_MAX_BYTES {
            return Err(ArtifactAppError::InvalidRequest("bootstrap is too large"));
        }
        Ok(Self::Approve {
            publication_id,
            bootstrap,
        })
    }

    pub fn refuse(code: &str) -> Result<Self> {
        let valid = !code.is_empty()
            && code.len() <= REFUSAL_CODE_MAX_LEN
            && code
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
        if valid {
            Ok(Self::Refuse {
                code: code.to_owned(),
            })
        } else {
            Err(ArtifactAppError::InvalidRequest("refusal code"))
        }
    }
}

/// What `launch_respond` led to.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum RespondOutcome {
    /// A lease was granted: the host builds the hidden window `window.label`.
    Opening { window: LeaseSummary },
    /// The install already had a window; it was focused.
    Focused { window: LeaseSummary },
    /// The main window refused; the launch ended.
    Ended { install_id: InstallId },
}

/// The shell's launch materials.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellBootstrap {
    pub publication_id: PublicationId,
    pub bootstrap: Value,
}

/// A storage request relayed to the main window, as the
/// `artifact-app://host-request` event. The scope comes from the lease, never
/// from the window: the request carries no install, account or grant.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRequest {
    pub host_request_id: HostRequestId,
    pub install_id: InstallId,
    pub publication_id: PublicationId,
    pub request: Value,
}

/// What to do with a shell's storage request.
pub enum StorageStep {
    Answered(StorageResponse),
    /// Emit `host_request` to the main window, then await `waiter`.
    Dispatch {
        host_request: HostRequest,
        waiter: Waiter,
    },
    Wait(Waiter),
}

/// What `shell_ready` changed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadyReport {
    pub window: LeaseSummary,
    #[serde(flatten)]
    pub transition: ReadyTransition,
}

/// An app window is gone.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowClosed {
    pub window: LeaseSummary,
    /// The process started from an app entry, the main window was never
    /// shown, and this was the last app window with nothing queued: the host
    /// quits (ADR-0261 §5).
    pub quit_host: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionChange {
    /// Windows whose lease ended: close them.
    pub ended: Vec<LeaseSummary>,
    /// Questions newly asked of the main window.
    pub dispatch: Vec<LaunchRequest>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepReport {
    pub expired_launches: Vec<InstallId>,
    /// Leases whose shell never rendered: close their hidden windows.
    pub stalled: Vec<LeaseSummary>,
}

/// The limits, as `host_info` reports them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostLimits {
    pub max_app_windows: usize,
    pub max_installs_per_account: usize,
    pub launch_queue_capacity: usize,
    pub launch_queue_ttl_ms: u64,
    pub launch_handshake_ms: u64,
    pub bridge_deadline_ms: u64,
    pub bridge_max_in_flight: usize,
}

impl HostLimits {
    pub fn current() -> Self {
        Self {
            max_app_windows: MAX_APP_WINDOWS,
            max_installs_per_account: MAX_INSTALLS_PER_ACCOUNT,
            launch_queue_capacity: LAUNCH_QUEUE_CAPACITY,
            launch_queue_ttl_ms: LAUNCH_QUEUE_TTL.as_millis() as u64,
            launch_handshake_ms: LAUNCH_HANDSHAKE_DEADLINE.as_millis() as u64,
            bridge_deadline_ms: BRIDGE_DEADLINE.as_millis() as u64,
            bridge_max_in_flight: BRIDGE_MAX_IN_FLIGHT,
        }
    }
}

/// What the main window's launch host reads when it mounts.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInfo {
    /// This build can create entries here.
    pub entries_supported: bool,
    /// Why not, when it cannot.
    pub unavailable_reason: Option<&'static str>,
    pub account_unlocked: bool,
    /// The process was started by an app entry (D3's boot reason).
    pub launched_from_entry: bool,
    pub main_window_shown: bool,
    pub windows: Vec<LeaseSummary>,
    /// Questions waiting for `launch_respond`.
    pub launch_requests: Vec<LaunchRequest>,
    pub limits: HostLimits,
}

/// What `entry_create` reports.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryReport {
    pub install_id: InstallId,
    /// The entry's file name in the managed folder (never the full path).
    pub name: String,
    pub generation: u64,
    /// A retry of the operation already done at this generation.
    pub unchanged: bool,
    pub signing: Option<SigningOutcome>,
    pub registration: Option<RegistrationOutcome>,
}

/// What `entry_status` reports. The first three fields are
/// `lib/artifact-app/native.ts`'s `EntryStatus`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryStatusReport {
    pub known: bool,
    pub present: bool,
    pub launchable: bool,
    /// `notInstalled`, `absent`, `installed`, `missing`, `foreign`,
    /// `pending`, `removing`, `removed`, `unreadable` or `unsupported`.
    pub state: &'static str,
    pub generation: Option<u64>,
}

/// What `entry_remove` did.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveOutcome {
    /// The window whose lease ended: close it.
    pub closed: Option<LeaseSummary>,
    /// A queued launch was dropped.
    pub dequeued: bool,
    /// Paths deleted, counted.
    pub removed: usize,
    pub already_removed: bool,
    /// Something not ours sits where the entry was; it was left alone.
    pub left_in_place: bool,
}

/// What `window_close` did.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseOutcome {
    pub closed: Option<LeaseSummary>,
    pub dequeued: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeOutcome {
    pub removed: Vec<String>,
    pub failed: Vec<PurgeFailure>,
    /// Receipts that could not be read, so their account is unknown.
    pub unreadable: usize,
    /// Windows of the account whose lease ended: close them.
    pub closed: Vec<LeaseSummary>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeFailure {
    pub install_id: String,
    pub code: &'static str,
}

enum Requested {
    Queued,
    Running(AppWindowLabel),
}

enum LocatorSlot {
    Pending,
    Ready(Arc<Locator>),
    Unavailable(&'static str),
}

struct HostState {
    session: Option<AccountSession>,
    queue: LaunchQueue,
    leases: LeaseTable,
    /// Installs being removed or purged in this process: never launched again.
    revoked: HashSet<InstallId>,
    host_ready: bool,
    launched_from_entry: bool,
    main_window_shown: bool,
}

pub struct ArtifactApps {
    locator: Mutex<LocatorSlot>,
    state: Mutex<HostState>,
}

impl Default for ArtifactApps {
    fn default() -> Self {
        Self::new()
    }
}

fn require_main(caller: &str) -> Result<()> {
    if caller == MAIN_WINDOW_LABEL {
        Ok(())
    } else {
        Err(ArtifactAppError::ForbiddenCaller)
    }
}

impl ArtifactApps {
    /// Create it before the Tauri app is built (`Builder::manage`), so the
    /// run callback can capture `RunEvent::Opened` before `Ready`. The
    /// locator needs the app's paths and is attached in setup.
    pub fn new() -> Self {
        Self::with_tables(LaunchQueue::new(), LeaseTable::new())
    }

    pub fn with_tables(queue: LaunchQueue, leases: LeaseTable) -> Self {
        Self {
            locator: Mutex::new(LocatorSlot::Pending),
            state: Mutex::new(HostState {
                session: None,
                queue,
                leases,
                revoked: HashSet::new(),
                host_ready: false,
                launched_from_entry: false,
                main_window_shown: false,
            }),
        }
    }

    /// Attach the locator (setup, after `Locator::recover`).
    pub fn attach_locator(&self, locator: Locator) {
        *self.locator.lock() = LocatorSlot::Ready(Arc::new(locator));
    }

    /// This build has no entries here (`Locator::system` said
    /// `Unsupported`). Entry creation is refused with `reason`; status and
    /// removal answer as if nothing exists.
    pub fn mark_entries_unavailable(&self, reason: &'static str) {
        *self.locator.lock() = LocatorSlot::Unavailable(reason);
    }

    fn locator(&self) -> Result<Arc<Locator>> {
        match &*self.locator.lock() {
            LocatorSlot::Ready(locator) => Ok(locator.clone()),
            LocatorSlot::Pending => Err(ArtifactAppError::Unavailable(
                "the locator is not attached yet",
            )),
            LocatorSlot::Unavailable(reason) => Err(ArtifactAppError::Unavailable(reason)),
        }
    }

    /// `None` when there is no locator because this platform has no entries.
    fn optional_locator(&self) -> Result<Option<Arc<Locator>>> {
        match &*self.locator.lock() {
            LocatorSlot::Ready(locator) => Ok(Some(locator.clone())),
            LocatorSlot::Unavailable(_) => Ok(None),
            LocatorSlot::Pending => Err(ArtifactAppError::Unavailable(
                "the locator is not attached yet",
            )),
        }
    }

    // ----- host lifecycle (called by src-tauri, not by a window) ---------

    /// Capture launch URLs: from `RunEvent::Opened` (cold launches deliver
    /// them before `Ready`), from the `get_current()` backstop in setup, or
    /// from any other entry. Cheap and free of I/O, so the run callback can
    /// call it on the main thread. Before [`Self::mark_host_ready`], a
    /// queued launch marks this process as started from an app entry.
    pub fn capture_urls<I, S>(&self, urls: I, source: LaunchSource, now: Instant) -> CaptureReport
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut report = CaptureReport::default();
        let mut state = self.state.lock();
        for url in urls {
            let url = url.as_ref();
            if !is_launch_url(url) {
                report.ignored += 1;
                continue;
            }
            let Some(install) = parse_launch_url(url) else {
                report.malformed += 1;
                continue;
            };
            match Self::request_launch(&mut state, install.clone(), source, now) {
                Ok(Requested::Queued) => report.queued.push(install),
                Ok(Requested::Running(label)) => report.focus.push(label),
                Err(error) => report.refused.push(LaunchRefusal {
                    install_id: install,
                    code: error.code(),
                }),
            }
        }
        if !state.host_ready && !state.main_window_shown && !report.queued.is_empty() {
            state.launched_from_entry = true;
        }
        report.dispatch = Self::dispatch(&mut state, now);
        report
    }

    /// One launch request: refused for a removed install, a focus for a
    /// running one, otherwise queued (or merged).
    fn request_launch(
        state: &mut HostState,
        install: InstallId,
        source: LaunchSource,
        now: Instant,
    ) -> Result<Requested> {
        if state.revoked.contains(&install) {
            return Err(ArtifactAppError::InstallRevoked);
        }
        if let Some(lease) = state.leases.by_install(&install) {
            return Ok(Requested::Running(lease.label().clone()));
        }
        state.queue.push(install, source, now)?;
        Ok(Requested::Queued)
    }

    /// Ask the main window about every waiting launch, when an account is
    /// unlocked.
    fn dispatch(state: &mut HostState, now: Instant) -> Vec<LaunchRequest> {
        state.queue.expire(now);
        let Some(session) = &state.session else {
            return Vec::new();
        };
        let generation = session.generation.clone();
        state
            .queue
            .begin_authorizing(&generation)
            .into_iter()
            .map(|(launch_id, install_id)| LaunchRequest {
                launch_id,
                install_id,
            })
            .collect()
    }

    /// Setup finished (after the `get_current()` backstop was captured).
    pub fn mark_host_ready(&self) {
        self.state.lock().host_ready = true;
    }

    /// D3's boot reason: keep the main window hidden on this boot.
    pub fn launched_from_entry(&self) -> bool {
        self.state.lock().launched_from_entry
    }

    /// The main window became visible at least once.
    pub fn note_main_window_shown(&self) {
        self.state.lock().main_window_shown = true;
    }

    /// The account session changed: unlock (`Some`), lock (`None`), switch or
    /// re-unlock (`Some` with a new generation). Leases granted under any
    /// other session end, and every open question is asked again under the
    /// new one.
    pub fn set_account_session(
        &self,
        session: Option<AccountSession>,
        now: Instant,
    ) -> SessionChange {
        let mut state = self.state.lock();
        if state.session == session {
            return SessionChange {
                ended: Vec::new(),
                dispatch: Self::dispatch(&mut state, now),
            };
        }
        let generation = session.as_ref().map(|s| s.generation.clone());
        state.session = session;
        let ended = state.leases.end_outside_session(generation.as_deref());
        state.queue.reset_authorizing();
        let dispatch = Self::dispatch(&mut state, now);
        SessionChange { ended, dispatch }
    }

    /// The window `label` was destroyed.
    pub fn window_destroyed(&self, label: &str) -> Option<WindowClosed> {
        let mut state = self.state.lock();
        let window = state.leases.end(label)?;
        let quit_host = state.launched_from_entry
            && !state.main_window_shown
            && state.leases.is_empty()
            && state.queue.is_empty();
        Some(WindowClosed { window, quit_host })
    }

    /// Expire stale launches and end leases whose shell never rendered.
    pub fn sweep(&self, now: Instant) -> SweepReport {
        let mut state = self.state.lock();
        SweepReport {
            expired_launches: state
                .queue
                .expire(now)
                .into_iter()
                .map(|launch| launch.install_id)
                .collect(),
            stalled: state.leases.end_stalled(now),
        }
    }

    /// The host is exiting: every lease ends, the queue empties.
    pub fn shutdown(&self) -> Vec<LeaseSummary> {
        let mut state = self.state.lock();
        state.queue.clear();
        state.leases.end_all()
    }

    // ----- main window -----------------------------------------------------

    fn require_session_account(state: &HostState, account: &AccountId) -> Result<()> {
        match &state.session {
            None => Err(ArtifactAppError::AccountLocked),
            Some(session) if &session.local_account_id != account => {
                Err(ArtifactAppError::AccountMismatch)
            }
            Some(_) => Ok(()),
        }
    }

    /// `artifact_app_entry_create`. Blocking (entry write and `codesign`).
    pub fn entry_create(&self, caller: &str, input: &CreateEntry) -> Result<EntryReport> {
        require_main(caller)?;
        {
            let state = self.state.lock();
            Self::require_session_account(&state, &input.local_account_id)?;
            if state.revoked.contains(&input.install_id) {
                return Err(ArtifactAppError::InstallRevoked);
            }
        }
        let report = self.locator()?.create(input)?;
        Ok(EntryReport {
            install_id: input.install_id.clone(),
            name: report.name,
            generation: report.generation,
            unchanged: report.unchanged,
            signing: report.signing,
            registration: report.registration,
        })
    }

    /// `artifact_app_entry_remove`. Unlaunchable at once (in memory, before
    /// the receipt changes), the window closed and a queued launch dropped,
    /// then the entry removed. Blocking.
    pub fn entry_remove(
        &self,
        caller: &str,
        install: &InstallId,
        account: &AccountId,
        generation: u64,
    ) -> Result<RemoveOutcome> {
        require_main(caller)?;
        let mut outcome = RemoveOutcome::default();
        {
            let mut state = self.state.lock();
            Self::require_session_account(&state, account)?;
            state.revoked.insert(install.clone());
            outcome.dequeued = state.queue.remove(install).is_some();
            outcome.closed = state.leases.end_install(install);
        }
        let Some(locator) = self.optional_locator()? else {
            return Ok(outcome);
        };
        let report = locator.remove(install, account, generation)?;
        outcome.removed = report.removed.len();
        outcome.already_removed = report.already_removed;
        outcome.left_in_place = report.left_in_place.is_some();
        Ok(outcome)
    }

    /// `artifact_app_entry_status`. Blocking (reads the receipt).
    pub fn entry_status(&self, caller: &str, install: &InstallId) -> Result<EntryStatusReport> {
        use cognia_desktop_entries::EntryState;
        require_main(caller)?;
        let Some(locator) = self.optional_locator()? else {
            return Ok(EntryStatusReport {
                known: false,
                present: false,
                launchable: false,
                state: "unsupported",
                generation: None,
            });
        };
        let status = locator.status(install)?;
        let revoked = self.state.lock().revoked.contains(install);
        let state = match status.state {
            EntryState::NotInstalled => "notInstalled",
            EntryState::Absent => "absent",
            EntryState::Installed { .. } => "installed",
            EntryState::Missing { .. } => "missing",
            EntryState::Foreign { .. } => "foreign",
            EntryState::Pending { .. } => "pending",
            EntryState::Removing => "removing",
            EntryState::Removed => "removed",
            EntryState::Unreadable { .. } => "unreadable",
        };
        Ok(EntryStatusReport {
            known: status.known(),
            present: status.present(),
            launchable: status.launchable && !revoked,
            state,
            generation: status.generation,
        })
    }

    /// `artifact_app_window_close`: end the install's lease (the host closes
    /// its window) and drop a queued launch for it.
    pub fn window_close(&self, caller: &str, install: &InstallId) -> Result<CloseOutcome> {
        require_main(caller)?;
        let mut state = self.state.lock();
        Ok(CloseOutcome {
            dequeued: state.queue.remove(install).is_some(),
            closed: state.leases.end_install(install),
        })
    }

    /// `artifact_app_launch`: the in-app Open, through the same queue and
    /// authorisation as a URL from an entry.
    pub fn launch(&self, caller: &str, install: InstallId, now: Instant) -> Result<LaunchResult> {
        require_main(caller)?;
        let mut state = self.state.lock();
        if let Requested::Running(_) =
            Self::request_launch(&mut state, install.clone(), LaunchSource::InApp, now)?
        {
            if let Some(lease) = state.leases.by_install(&install) {
                return Ok(LaunchResult {
                    outcome: LaunchOutcome::Focused {
                        window: lease.summary(),
                    },
                    dispatch: Vec::new(),
                });
            }
        }
        let dispatch = Self::dispatch(&mut state, now);
        let outcome = match state.queue.get(&install).and_then(|q| q.launch_id()) {
            Some(launch_id) => LaunchOutcome::Authorizing {
                launch_id: launch_id.clone(),
            },
            None => LaunchOutcome::Waiting,
        };
        Ok(LaunchResult { outcome, dispatch })
    }

    /// `artifact_app_launch_respond`: the main window's answer. An approval
    /// is checked against the receipt (blocking read), the in-memory
    /// revocations and the window limit before a lease is granted.
    pub fn launch_respond(
        &self,
        caller: &str,
        launch: &LaunchId,
        decision: LaunchDecision,
        now: Instant,
    ) -> Result<RespondOutcome> {
        require_main(caller)?;
        let (install, session) = {
            let state = self.state.lock();
            let session = state
                .session
                .clone()
                .ok_or(ArtifactAppError::UnknownLaunch)?;
            let install = state
                .queue
                .authorizing_install(launch)
                .cloned()
                .ok_or(ArtifactAppError::UnknownLaunch)?;
            (install, session)
        };
        let (publication_id, bootstrap) = match decision {
            LaunchDecision::Refuse { code } => {
                let mut state = self.state.lock();
                state
                    .queue
                    .take_authorizing(launch, &session.generation)
                    .ok_or(ArtifactAppError::UnknownLaunch)?;
                log::info!("artifact apps: the main window refused a launch ({code})");
                return Ok(RespondOutcome::Ended {
                    install_id: install,
                });
            }
            LaunchDecision::Approve {
                publication_id,
                bootstrap,
            } => (publication_id, bootstrap),
        };
        let receipt = self
            .locator()
            .and_then(|locator| locator.launch_check(&install, &session.local_account_id));
        let mut state = self.state.lock();
        state
            .queue
            .take_authorizing(launch, &session.generation)
            .ok_or(ArtifactAppError::UnknownLaunch)?;
        if state.revoked.contains(&install) {
            return Err(ArtifactAppError::InstallRevoked);
        }
        receipt?;
        match state.leases.grant(
            LeaseGrant {
                install_id: install,
                publication_id,
                local_account_id: session.local_account_id,
                session_generation: session.generation,
                bootstrap,
            },
            now,
        )? {
            GrantOutcome::Granted(window) => Ok(RespondOutcome::Opening { window }),
            GrantOutcome::Running(window) => Ok(RespondOutcome::Focused { window }),
        }
    }

    /// `artifact_app_host_respond`: the main window answers a relayed
    /// storage request. The lease must still exist.
    pub fn host_respond(
        &self,
        caller: &str,
        host_request: &HostRequestId,
        response: Value,
    ) -> Result<Completion> {
        require_main(caller)?;
        let mut state = self.state.lock();
        let lease = state
            .leases
            .iter_mut()
            .find(|lease| lease.bridge().owns(host_request))
            .ok_or(ArtifactAppError::UnknownHostRequest)?;
        lease.bridge_mut().complete(host_request, response)
    }

    /// `artifact_app_entries_purge_account`: a deleted or reset account.
    /// Its windows close, then every entry its receipts name is removed.
    /// The account need not be the unlocked one. Blocking.
    pub fn entries_purge_account(&self, caller: &str, account: &AccountId) -> Result<PurgeOutcome> {
        require_main(caller)?;
        let mut outcome = PurgeOutcome {
            closed: self.state.lock().leases.end_account(account),
            ..PurgeOutcome::default()
        };
        let Some(locator) = self.optional_locator()? else {
            return Ok(outcome);
        };
        let report = locator.purge_account(account)?;
        let mut state = self.state.lock();
        for (entry, _) in report.removed {
            if let Ok(install) = InstallId::parse(entry.as_str()) {
                state.queue.remove(&install);
                state.revoked.insert(install);
            }
            outcome.removed.push(entry.to_string());
        }
        for (entry, error) in report.failed {
            if let Ok(install) = InstallId::parse(entry.as_str()) {
                state.queue.remove(&install);
                state.revoked.insert(install);
            }
            outcome.failed.push(PurgeFailure {
                install_id: entry.to_string(),
                code: error.code(),
            });
        }
        outcome.unreadable = report.unreadable.len();
        Ok(outcome)
    }

    /// `artifact_app_host_info`.
    pub fn host_info(&self, caller: &str, now: Instant) -> Result<HostInfo> {
        require_main(caller)?;
        let (entries_supported, unavailable_reason) = match &*self.locator.lock() {
            LocatorSlot::Ready(_) => (true, None),
            LocatorSlot::Pending => (false, Some("the locator is not attached yet")),
            LocatorSlot::Unavailable(reason) => (false, Some(*reason)),
        };
        let mut state = self.state.lock();
        state.queue.expire(now);
        Ok(HostInfo {
            entries_supported,
            unavailable_reason,
            account_unlocked: state.session.is_some(),
            launched_from_entry: state.launched_from_entry,
            main_window_shown: state.main_window_shown,
            windows: state.leases.summaries(),
            launch_requests: state
                .queue
                .authorizing()
                .into_iter()
                .map(|(launch_id, install_id)| LaunchRequest {
                    launch_id,
                    install_id,
                })
                .collect(),
            limits: HostLimits::current(),
        })
    }

    // ----- app windows (shell) --------------------------------------------

    /// `artifact_app_shell_bootstrap`, once per lease.
    pub fn shell_bootstrap(&self, caller: &str) -> Result<ShellBootstrap> {
        let mut state = self.state.lock();
        let (publication_id, bootstrap) = state.leases.take_bootstrap(caller)?;
        Ok(ShellBootstrap {
            publication_id,
            bootstrap,
        })
    }

    /// `artifact_app_shell_storage`: validate the request, then answer it
    /// from the lease's ledger, refuse it, or relay it.
    pub fn shell_storage(&self, caller: &str, raw: &Value, now: Instant) -> Result<StorageStep> {
        let mut state = self.state.lock();
        let lease = state
            .leases
            .get_mut(caller)
            .ok_or(ArtifactAppError::ForbiddenCaller)?;
        let request = match parse_request(raw) {
            Ok(request) => request,
            Err(refusal) => {
                return refusal
                    .response()
                    .map(StorageStep::Answered)
                    .ok_or(ArtifactAppError::InvalidRequest("storage request"))
            }
        };
        let install_id = lease.install_id().clone();
        let publication_id = lease.publication_id().clone();
        Ok(match lease.bridge_mut().submit(request, now) {
            Submit::Answered(response) => StorageStep::Answered(response),
            Submit::Wait(waiter) => StorageStep::Wait(waiter),
            Submit::Dispatch {
                host_request_id,
                request,
                waiter,
            } => StorageStep::Dispatch {
                host_request: HostRequest {
                    host_request_id,
                    install_id,
                    publication_id,
                    request,
                },
                waiter,
            },
        })
    }

    /// A shell's wait ran out (see `Waiter::wait`).
    pub fn shell_storage_expired(
        &self,
        caller: &str,
        request_id: &str,
        host_request: &HostRequestId,
    ) {
        if let Some(lease) = self.state.lock().leases.get_mut(caller) {
            lease.bridge_mut().expire(request_id, host_request);
        }
    }

    /// `artifact_app_shell_ready`.
    pub fn shell_ready(&self, caller: &str, stage: ReadyStage) -> Result<ReadyReport> {
        let mut state = self.state.lock();
        let transition = state.leases.ready(caller, stage)?;
        let window = state
            .leases
            .get(caller)
            .map(|lease| lease.summary())
            .ok_or(ArtifactAppError::ForbiddenCaller)?;
        Ok(ReadyReport { window, transition })
    }
}

#[cfg(test)]
#[path = "host_tests.rs"]
mod tests;
