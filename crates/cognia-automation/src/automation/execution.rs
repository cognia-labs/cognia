//! Host-owned admission and cancellation, independent of the worker FIFO.
use super::permission::TargetMeta;
use super::platform::shared::keymap::leaves_window;
use super::session::UiAction;
use super::types::{AutomationError, Point, Result};
use parking_lot::Mutex;
use serde::Deserialize;
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

#[derive(Default)]
struct Registry {
    wake: Option<Arc<dyn Fn() + Send + Sync>>,
    stopped: bool,
    quarantined: bool,
    active: usize,
    active_sessions: HashMap<String, usize>,
    queued: HashMap<String, usize>,
    epoch: u64,
    runs: HashMap<(String, String), Arc<Run>>,
    /// Calls the caller named, for as long as they are admitted.
    operations: HashMap<String, Arc<Operation>>,
    /// Cancels that overtook the call they name.
    early_cancels: VecDeque<(String, Instant)>,
    changed: Arc<tokio::sync::Notify>,
}

/// How long, and how many, cancels may wait for a call that is still on its way.
const EARLY_CANCEL_TTL: Duration = Duration::from_secs(60);
const MAX_EARLY_CANCELS: usize = 64;
const MAX_OPERATION_ID_BYTES: usize = 128;

/// One call that can be cancelled by name without ending the run it belongs to.
#[derive(Default)]
struct Operation {
    cancelled: AtomicBool,
}

impl Registry {
    fn invalidate_runs(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        for run in self.runs.values() {
            run.cancelled.store(true, Ordering::SeqCst);
        }
        self.runs.clear();
    }
    fn settled(&self, session: Option<&str>) -> bool {
        !self.quarantined
            && session.map_or(self.active == 0, |session| {
                self.active_sessions.get(session).copied().unwrap_or(0) == 0
            })
    }
}

fn notify(state: parking_lot::MutexGuard<'_, Registry>) {
    let wake = state.wake.clone();
    state.changed.notify_waiters();
    drop(state);
    if let Some(wake) = wake {
        wake();
    }
}

struct Run {
    owner: String,
    session: String,
    started_at: i64,
    cancelled: AtomicBool,
    /// How often the run moved the pointer itself.
    pointer_moves: AtomicU64,
}

#[derive(Clone, Default)]
pub struct ExecutionControl(Arc<Mutex<Registry>>);

type TargetCheck = dyn Fn(&TargetMeta, &[Point]) -> Result<()> + Send + Sync;

/// What one call may work on, for the code that finds out what that is.
///
/// A caller names an application or an earlier observation, not the process and
/// window behind it, so the rules about those can only be checked where they
/// are known. What was found goes back to the audit row.
pub(crate) struct TargetRule {
    allows: Box<TargetCheck>,
    found: Mutex<FoundTarget>,
}

#[derive(Default)]
struct FoundTarget {
    target: Option<TargetMeta>,
    refused: bool,
}

impl TargetRule {
    pub(crate) fn new(
        allows: impl Fn(&TargetMeta, &[Point]) -> Result<()> + Send + Sync + 'static,
    ) -> Self {
        Self {
            allows: Box::new(allows),
            found: Mutex::default(),
        }
    }

    /// `points` are the places on the screen the call would act at.
    pub(crate) fn check(&self, target: TargetMeta, points: &[Point]) -> Result<()> {
        let decision = (self.allows)(&target, points);
        *self.found.lock() = FoundTarget {
            target: Some(target),
            refused: decision.is_err(),
        };
        decision
    }

    /// The same answer about something the call does not work on, such as an
    /// entry of a list. The audit row keeps what the call was about.
    fn shows(&self, target: &TargetMeta) -> bool {
        (self.allows)(target, &[]).is_ok()
    }

    pub(crate) fn found(&self) -> Option<TargetMeta> {
        self.found.lock().target.clone()
    }

    pub(crate) fn refused(&self) -> bool {
        self.found.lock().refused
    }
}

/// The one window a person gave to a piece of work. Everything it looks at or
/// acts on is in it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlyWindow {
    pub process_id: u32,
    pub window_id: u32,
}

impl OnlyWindow {
    /// The chosen window is not there to be used. Another one never takes its
    /// place.
    pub(crate) fn gone() -> AutomationError {
        AutomationError::PermissionDenied {
            reason: "the window the user chose for this task is closed, minimized or on another \
                     desktop, or the application has another one that looks the same. Stop here \
                     and tell the user; do not use another window."
                .into(),
        }
    }

    pub(crate) fn elsewhere() -> AutomationError {
        AutomationError::PermissionDenied {
            reason: "this task may only use the window the user chose for it. list_apps names its \
                     application. Stop here and tell the user if another window is needed."
                .into(),
        }
    }

    /// Refuse a shortcut that works outside the window it is typed into.
    pub(crate) fn check_input(action: &UiAction) -> Result<()> {
        match action {
            UiAction::PressKey { chord } if leaves_window(&chord.0) => {
                Err(AutomationError::PermissionDenied {
                    reason: "this shortcut works outside the window the user chose for this task"
                        .into(),
                })
            }
            _ => Ok(()),
        }
    }

    pub(crate) fn check(self, process_id: u32, window_id: Option<u64>) -> Result<()> {
        if self.process_id == process_id && window_id == Some(u64::from(self.window_id)) {
            Ok(())
        } else {
            Err(Self::elsewhere())
        }
    }
}

#[derive(Clone)]
pub struct Admission {
    control: ExecutionControl,
    epoch: u64,
    run: Option<Arc<Run>>,
    deadline: Instant,
    read_only_probe: bool,
    /// Queue budget for calls that belong to no run.
    queue: &'static str,
    operation: Option<Arc<Operation>>,
    /// Time this call spent in the Host's own consent prompt.
    consent_wait: Duration,
    /// The call belongs to the virtual display and must never touch the
    /// physical screen.
    screen_off: bool,
    only_window: Option<OnlyWindow>,
    target_rule: Option<Arc<TargetRule>>,
}

/// The time a call has once it is admitted, and again once it is approved.
const EXECUTION_BUDGET: Duration = Duration::from_secs(60);

/// Keeps a named call cancellable. Dropping it forgets the name.
pub(crate) struct OperationGuard {
    control: ExecutionControl,
    id: String,
}

impl Drop for OperationGuard {
    fn drop(&mut self) {
        self.control.0.lock().operations.remove(&self.id);
    }
}

/// Default queue budget for calls that belong to no run.
const UNBOUND_QUEUE: &str = "unbound";
/// The selection observer has its own budget, so a burst of selection reads
/// cannot use up the slots of an unbound Computer Use call, or the reverse.
const OBSERVER_QUEUE: &str = "selection-observer";

/// Delivery registration and its thread-local scope have the same lifetime.
pub(crate) struct DeliveryGuard {
    previous: Option<Admission>,
    control: ExecutionControl,
    session: Option<String>,
    _thread_bound: std::marker::PhantomData<std::rc::Rc<()>>,
}

impl Drop for DeliveryGuard {
    fn drop(&mut self) {
        let _ = DELIVERY_ADMISSION.with(|current| current.replace(self.previous.take()));
        let mut state = self.control.0.lock();
        state.active -= 1;
        if let Some(session) = &self.session {
            if let Some(count) = state.active_sessions.get_mut(session) {
                *count -= 1;
                if *count == 0 {
                    state.active_sessions.remove(session);
                }
            }
        }
        if state.stopped {
            notify(state);
        }
    }
}

pub(crate) struct QueueSlot {
    control: ExecutionControl,
    owner: String,
}

impl Drop for QueueSlot {
    fn drop(&mut self) {
        let mut state = self.control.0.lock();
        if let Some(count) = state.queued.get_mut(&self.owner) {
            *count -= 1;
            if *count == 0 {
                state.queued.remove(&self.owner);
            }
        }
    }
}

impl std::fmt::Debug for Admission {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Admission")
            .field("epoch", &self.epoch)
            .field("run_bound", &self.run.is_some())
            .finish_non_exhaustive()
    }
}

tokio::task_local! { static CALL_ADMISSION: Admission; }
thread_local! { static DELIVERY_ADMISSION: std::cell::RefCell<Option<Admission>> = const { std::cell::RefCell::new(None) }; }

impl ExecutionControl {
    pub(crate) fn with_enabled(enabled: bool) -> Self {
        Self(Arc::new(Mutex::new(Registry {
            stopped: !enabled,
            ..Registry::default()
        })))
    }

    pub(crate) fn settled_stop_epoch(&self) -> Option<u64> {
        let state = self.0.lock();
        (state.stopped && state.epoch != 0 && state.settled(None)).then_some(state.epoch)
    }
    pub(crate) fn set_waker(&self, wake: Arc<dyn Fn() + Send + Sync>) {
        self.0.lock().wake = Some(wake);
    }

    pub fn quarantined(&self) -> bool {
        self.0.lock().quarantined
    }
    pub fn settled(&self, session: Option<&str>) -> bool {
        self.0.lock().settled(session)
    }
    pub fn stop(&self) -> u64 {
        let mut state = self.0.lock();
        state.stopped = true;
        state.invalidate_runs();
        let epoch = state.epoch;
        notify(state);
        epoch
    }

    pub fn resume(&self) {
        self.0.lock().stopped = false;
    }
    pub fn pending_run_epoch(&self) -> Option<u64> {
        let state = self.0.lock();
        (!state.stopped && !state.quarantined).then_some(state.epoch)
    }

    /// The Host captures the epoch before waiting to deliver a new sidecar run.
    pub fn begin_run_at(&self, epoch: u64, owner: String, session: String, turn: String) -> bool {
        let mut state = self.0.lock();
        if state.stopped
            || state.quarantined
            || state.epoch != epoch
            || state.runs.len() >= 65_536
            || state.runs.contains_key(&(session.clone(), turn.clone()))
        {
            return false;
        }
        let run_session = session.clone();
        state.runs.insert(
            (session, turn),
            Arc::new(Run {
                owner,
                session: run_session,
                started_at: super::commands::now_ms(),
                cancelled: AtomicBool::new(false),
                pointer_moves: AtomicU64::new(0),
            }),
        );
        true
    }

    #[cfg(test)]
    pub(crate) fn begin_run(&self, owner: String, session: String, turn: String) {
        if let Some(epoch) = self.pending_run_epoch() {
            self.begin_run_at(epoch, owner, session, turn);
        }
    }

    pub fn revoke_run(&self, owner: &str) {
        let mut state = self.0.lock();
        state.runs.retain(|_, run| {
            if run.owner == owner {
                run.cancelled.store(true, Ordering::SeqCst);
                false
            } else {
                true
            }
        });
        notify(state);
    }

    pub fn revoke_session(&self, session: &str) {
        let mut state = self.0.lock();
        state.runs.retain(|(id, _), run| {
            if id == session {
                run.cancelled.store(true, Ordering::SeqCst);
                false
            } else {
                true
            }
        });
        notify(state);
    }

    pub fn revoke_all(&self) {
        let mut state = self.0.lock();
        state.invalidate_runs();
        notify(state);
    }

    pub fn admit(
        &self,
        session: Option<&str>,
        turn: Option<&str>,
        require_run: bool,
    ) -> Result<Admission> {
        let state = self.0.lock();
        if state.stopped || state.quarantined {
            return Err(refused());
        }
        let run = session
            .zip(turn)
            .and_then(|(session, turn)| state.runs.get(&(session.to_owned(), turn.to_owned())))
            .cloned();
        if require_run && run.is_none() {
            return Err(refused());
        }
        Ok(Admission {
            control: self.clone(),
            epoch: state.epoch,
            run,
            deadline: Instant::now() + EXECUTION_BUDGET,
            read_only_probe: false,
            queue: UNBOUND_QUEUE,
            operation: None,
            consent_wait: Duration::ZERO,
            screen_off: false,
            only_window: None,
            target_rule: None,
        })
    }

    pub fn admit_probe(&self) -> Result<Admission> {
        let state = self.0.lock();
        if state.quarantined {
            return Err(refused());
        }
        Ok(Admission {
            control: self.clone(),
            epoch: state.epoch,
            run: None,
            deadline: Instant::now() + Duration::from_secs(30),
            read_only_probe: true,
            queue: UNBOUND_QUEUE,
            operation: None,
            consent_wait: Duration::ZERO,
            screen_off: false,
            only_window: None,
            target_rule: None,
        })
    }

    /// Admit one read that the user asked for outside Computer Use: today only
    /// the selection toolbar, which looks at the current selection when the user
    /// drags, types or presses a chord.
    ///
    /// The Computer Use switch says whether a *model* may act on the desktop.
    /// The toolbar never acts on it, so it must work with that switch off (its
    /// default). The emergency stop is the same switch seen from a run: it
    /// revokes a read that is already queued or running, because its epoch
    /// moved, but the next gesture is admitted again. The toolbar's own switch
    /// is what turns the toolbar off. A quarantined worker refuses it like
    /// everything else, and [`Admission::is_read_only`] keeps every input
    /// request out of this path.
    pub(crate) fn admit_observer(&self) -> Result<Admission> {
        self.admit_probe().map(|admission| Admission {
            queue: OBSERVER_QUEUE,
            ..admission
        })
    }

    /// Stop one named call and nothing else. It can arrive before the call it
    /// names, because the two travel as separate requests.
    pub fn cancel_operation(&self, id: &str) {
        if id.len() > MAX_OPERATION_ID_BYTES {
            return;
        }
        let mut state = self.0.lock();
        if let Some(operation) = state.operations.get(id) {
            operation.cancelled.store(true, Ordering::SeqCst);
            notify(state);
            return;
        }
        let now = Instant::now();
        state
            .early_cancels
            .retain(|(known, at)| known != id && now.duration_since(*at) < EARLY_CANCEL_TTL);
        if state.early_cancels.len() >= MAX_EARLY_CANCELS {
            state.early_cancels.pop_front();
        }
        state.early_cancels.push_back((id.to_owned(), now));
    }

    pub fn capture(&self) -> Result<Admission> {
        match CALL_ADMISSION.try_with(Clone::clone) {
            Ok(admission) if Arc::ptr_eq(&admission.control.0, &self.0) => {
                admission.check()?;
                Ok(admission)
            }
            Ok(_) => Err(refused()),
            Err(_) => self.admit(None, None, false),
        }
    }
}

impl Admission {
    /// Let the caller cancel this call by name until the guard is dropped.
    pub(crate) fn named(&self, id: &str) -> Result<(Self, OperationGuard)> {
        if id.len() > MAX_OPERATION_ID_BYTES {
            return Err(refused());
        }
        let mut state = self.control.0.lock();
        let now = Instant::now();
        let cancelled = state
            .early_cancels
            .iter()
            .any(|(known, at)| known == id && now.duration_since(*at) < EARLY_CANCEL_TTL);
        state.early_cancels.retain(|(known, _)| known != id);
        if cancelled || state.operations.contains_key(id) {
            return Err(refused());
        }
        let operation = Arc::new(Operation::default());
        state.operations.insert(id.to_owned(), operation.clone());
        drop(state);
        Ok((
            Self {
                operation: Some(operation),
                ..self.clone()
            },
            OperationGuard {
                control: self.control.clone(),
                id: id.to_owned(),
            },
        ))
    }

    /// The same run and epoch with a fresh execution budget, for a call that a
    /// person just approved. Their thinking time is bounded by the prompt, so it
    /// must not use up the time the action needs. A stopped, cancelled or
    /// superseded call is refused.
    pub(crate) fn renewed(&self, consent_wait: Duration) -> Result<Self> {
        self.check_live(&self.control.0.lock())?;
        Ok(Self {
            deadline: Instant::now() + EXECUTION_BUDGET,
            consent_wait,
            ..self.clone()
        })
    }

    pub(crate) fn consent_wait(&self) -> Duration {
        self.consent_wait
    }

    /// The same call, for `rule` to judge what it turns out to work on.
    pub(crate) fn with_target_rule(&self, rule: Arc<TargetRule>) -> Self {
        Self {
            target_rule: Some(rule),
            ..self.clone()
        }
    }

    fn check_target(&self, target: TargetMeta, points: &[Point]) -> Result<()> {
        self.target_rule
            .as_ref()
            .map_or(Ok(()), |rule| rule.check(target, points))
    }

    /// The same call, bound to the virtual display.
    pub(crate) fn on_screen_off_display(&self) -> Self {
        Self {
            screen_off: true,
            ..self.clone()
        }
    }

    pub(crate) fn is_screen_off(&self) -> bool {
        self.screen_off
    }

    /// The same call, kept to one window.
    pub(crate) fn in_window(&self, window: OnlyWindow) -> Self {
        Self {
            only_window: Some(window),
            ..self.clone()
        }
    }

    /// Whether the run this call belongs to can still make another call. A call
    /// without a run has nothing that outlives it.
    pub(crate) fn run_is_live(&self) -> bool {
        self.run_is_live_in(&self.control.0.lock())
    }

    fn run_is_live_in(&self, state: &Registry) -> bool {
        !state.stopped
            && !state.quarantined
            && state.epoch == self.epoch
            && self
                .run
                .as_ref()
                .is_some_and(|run| !run.cancelled.load(Ordering::SeqCst))
    }

    /// End the run this call belongs to, with everything it still has under way.
    /// False when it was over already. A later run of the same conversation is
    /// another one, and goes on.
    pub(crate) fn end_run(&self) -> bool {
        let mut state = self.control.0.lock();
        let Some(run) = self.run.as_ref().filter(|_| self.run_is_live_in(&state)) else {
            return false;
        };
        run.cancelled.store(true, Ordering::SeqCst);
        state.runs.retain(|_, known| !Arc::ptr_eq(known, run));
        notify(state);
        true
    }

    #[cfg(test)]
    pub(crate) fn control(&self) -> ExecutionControl {
        self.control.clone()
    }

    pub(crate) fn session(&self) -> Option<&str> {
        self.run.as_ref().map(|run| run.session.as_str())
    }

    /// When the run this call belongs to began.
    pub(crate) fn run_started_at(&self) -> Option<i64> {
        self.run.as_ref().map(|run| run.started_at)
    }

    /// Changes whenever the run moves the pointer.
    pub(crate) fn pointer_moves(&self) -> u64 {
        self.run
            .as_ref()
            .map_or(0, |run| run.pointer_moves.load(Ordering::SeqCst))
    }

    /// Whether the run this call belongs to is still allowed to act. Unlike
    /// [`check`](Self::check) this ignores the call's own time budget.
    pub(crate) fn live(&self) -> Result<()> {
        self.check_live(&self.control.0.lock())
    }

    /// Resolves when the call may no longer act: an emergency stop, the end of
    /// its run, or a cancel that names it.
    pub(crate) async fn revoked(&self) {
        let changed = self.control.0.lock().changed.clone();
        loop {
            let notified = changed.notified();
            if self.live().is_err() {
                return;
            }
            notified.await;
        }
    }

    pub(crate) fn reserve_queue(&self) -> Result<QueueSlot> {
        self.check()?;
        let owner = self
            .run
            .as_ref()
            .map_or_else(|| self.queue.into(), |run| run.owner.clone());
        let mut state = self.control.0.lock();
        let count = state.queued.entry(owner.clone()).or_default();
        if *count >= 8 {
            return Err(AutomationError::PermissionDenied {
                reason: "automation run queue is full".into(),
            });
        }
        *count += 1;
        Ok(QueueSlot {
            control: self.control.clone(),
            owner,
        })
    }
    /// Whether this admission may only look, never deliver input.
    pub(crate) fn is_read_only(&self) -> bool {
        self.read_only_probe
    }
    pub(crate) fn quarantine(&self) {
        let mut state = self.control.0.lock();
        state.quarantined = true;
        notify(state);
    }
    /// The selection may outlive its command's deadline, never a stop or reset.
    pub(crate) fn same_epoch(&self) -> bool {
        let state = self.control.0.lock();
        !state.stopped && !state.quarantined && self.epoch == state.epoch
    }

    pub(crate) fn same_run(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.control.0, &other.control.0)
            && self.epoch == other.epoch
            && match (&self.run, &other.run) {
                (Some(left), Some(right)) => Arc::ptr_eq(left, right),
                (None, None) => true,
                _ => false,
            }
    }
    pub fn check(&self) -> Result<()> {
        let state = self.control.0.lock();
        self.check_state(&state)
    }

    fn check_state(&self, state: &Registry) -> Result<()> {
        if self.deadline <= Instant::now() {
            return Err(refused());
        }
        self.check_live(state)
    }

    fn check_live(&self, state: &Registry) -> Result<()> {
        if state.quarantined
            || (state.stopped && !self.read_only_probe)
            || state.epoch != self.epoch
            || self
                .run
                .as_ref()
                .is_some_and(|run| run.cancelled.load(Ordering::SeqCst))
            || self
                .operation
                .as_ref()
                .is_some_and(|operation| operation.cancelled.load(Ordering::SeqCst))
        {
            return Err(refused());
        }
        Ok(())
    }

    /// Serialize process creation/registration against revocation.
    pub fn start<T>(&self, operation: impl FnOnce() -> Result<T>) -> Result<T> {
        let state = self.control.0.lock();
        self.check_state(&state)?;
        operation()
    }

    pub fn is_run_bound(&self) -> bool {
        self.run.is_some()
    }

    pub async fn scope<T>(&self, future: impl Future<Output = T>) -> T {
        CALL_ADMISSION.scope(self.clone(), future).await
    }

    pub(crate) fn enter_delivery(&self) -> Result<DeliveryGuard> {
        let session = self.run.as_ref().map(|run| run.session.clone());
        {
            let mut state = self.control.0.lock();
            // Revocation and active registration must be one atomic decision.
            self.check_state(&state)?;
            state.active += 1;
            if let Some(session) = &session {
                *state.active_sessions.entry(session.clone()).or_default() += 1;
            }
        }
        let previous = DELIVERY_ADMISSION.with(|current| current.replace(Some(self.clone())));
        Ok(DeliveryGuard {
            previous,
            control: self.control.clone(),
            session,
            _thread_bound: std::marker::PhantomData,
        })
    }

    #[cfg(test)]
    pub(crate) fn without_budget(self) -> Self {
        Self {
            deadline: Instant::now(),
            ..self
        }
    }

    #[cfg(test)]
    pub(crate) fn deliver<T>(&self, operation: impl FnOnce() -> T) -> T {
        let _delivery = self.enter_delivery().expect("live test delivery");
        operation()
    }
}

pub(crate) fn current() -> Result<Admission> {
    DELIVERY_ADMISSION
        .with(|current| current.borrow().clone())
        .ok_or_else(refused)
}

pub(crate) fn checkpoint() -> Result<()> {
    DELIVERY_ADMISSION.with(|current| current.borrow().as_ref().map_or(Ok(()), Admission::check))
}

/// Begin a process for the call on this worker thread, or nothing once the call
/// was stopped. See [`Admission::start`].
#[cfg(any(windows, target_os = "macos", test))]
pub(crate) fn start<T>(operation: impl FnOnce() -> Result<T>) -> Result<T> {
    let admission = DELIVERY_ADMISSION.with(|current| current.borrow().clone());
    match admission {
        Some(admission) => admission.start(operation),
        None => operation(),
    }
}

/// The call on this worker thread moves the pointer. Said right before and right
/// after, so that a movement of the person is never measured across it.
pub(crate) fn note_pointer_move() {
    DELIVERY_ADMISSION.with(|current| {
        if let Some(run) = current.borrow().as_ref().and_then(|call| call.run.as_ref()) {
            run.pointer_moves.fetch_add(1, Ordering::SeqCst);
        }
    });
}

/// The window the call on this worker thread has to stay in, if it has one.
pub(crate) fn only_window() -> Option<OnlyWindow> {
    DELIVERY_ADMISSION.with(|current| current.borrow().as_ref()?.only_window)
}

/// Check what the call on this worker thread is about to look at or act on.
pub(crate) fn check_target(target: TargetMeta, points: &[Point]) -> Result<()> {
    DELIVERY_ADMISSION.with(|current| {
        current
            .borrow()
            .as_ref()
            .map_or(Ok(()), |admission| admission.check_target(target, points))
    })
}

/// Whether the rules let the call on this worker thread know about `target`.
pub(crate) fn shows_target(target: &TargetMeta) -> bool {
    DELIVERY_ADMISSION.with(|current| {
        current
            .borrow()
            .as_ref()
            .and_then(|admission| admission.target_rule.as_ref())
            .is_none_or(|rule| rule.shows(target))
    })
}

/// [`check_target`] with the title a window has right before the input. A
/// browser keeps its window and changes the page in it.
pub(crate) fn check_live_window(process_name: &str, title: Option<String>) -> Result<()> {
    if title.is_none() {
        return Ok(());
    }
    check_target(
        TargetMeta {
            process_name: Some(process_name.to_owned()),
            window_title: title,
        },
        &[],
    )
}

/// [`check_target`] for a call that runs in this task instead of on the worker.
pub(crate) fn check_call_target(target: TargetMeta) -> Result<()> {
    CALL_ADMISSION
        .try_with(|admission| admission.check_target(target, &[]))
        .unwrap_or(Ok(()))
}

/// Check the call this task runs for, right before a step that leaves this
/// process and cannot be called back.
pub(crate) fn check_call() -> Result<()> {
    CALL_ADMISSION.try_with(Admission::check).unwrap_or(Ok(()))
}

pub(crate) fn refused() -> AutomationError {
    AutomationError::PermissionDenied {
        reason: "automation execution scope expired or was revoked".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_chosen_window_is_that_window_of_that_process() {
        let chosen = OnlyWindow {
            process_id: 7,
            window_id: 31,
        };
        assert!(chosen.check(7, Some(31)).is_ok());
        for (process_id, window_id) in [(7, Some(32)), (8, Some(31)), (7, None)] {
            assert!(chosen.check(process_id, window_id).is_err());
        }
        // It stays with the call through an approval, and nothing else has it.
        let admission = ExecutionControl::default()
            .admit(None, None, false)
            .unwrap();
        assert_eq!(admission.deliver(only_window), None);
        let kept = admission.in_window(chosen).renewed(Duration::ZERO).unwrap();
        assert_eq!(kept.deliver(only_window), Some(chosen));
        assert_eq!(only_window(), None);
    }

    #[test]
    fn a_run_ends_itself_and_no_other_run_of_its_session() {
        let control = ExecutionControl::default();
        control.begin_run("old".into(), "chat".into(), "turn".into());
        let old = control.admit(Some("chat"), Some("turn"), true).unwrap();
        control.begin_run("new".into(), "chat".into(), "turn 2".into());
        let new = control.admit(Some("chat"), Some("turn 2"), true).unwrap();
        assert!(old.end_run());
        assert!(!old.end_run());
        assert!(old.check().is_err());
        assert!(new.check().is_ok() && new.run_is_live());
        assert!(control.admit(Some("chat"), Some("turn"), true).is_err());
        assert!(control.admit(Some("chat"), Some("turn 2"), true).is_ok());
        // A call of no run has none to end.
        assert!(!control.admit(None, None, false).unwrap().end_run());
    }

    #[test]
    fn a_page_that_changed_in_the_same_window_is_judged_by_its_own_title() {
        let rule = TargetRule::new(|target, _| match target.window_title.as_deref() {
            Some("Docs") => Ok(()),
            title => Err(AutomationError::PermissionDenied {
                reason: format!("{title:?} is not admitted"),
            }),
        });
        let control = ExecutionControl::default();
        let admission = control
            .admit(None, None, false)
            .unwrap()
            .with_target_rule(Arc::new(rule));
        admission
            .deliver(|| {
                check_live_window("Browser", Some("Docs".into()))?;
                // A window that gives no title now was judged when it was read.
                check_live_window("Browser", None)?;
                assert!(check_live_window("Browser", Some("Bank".into())).is_err());
                Ok::<_, AutomationError>(())
            })
            .unwrap();
    }

    #[test]
    fn disabled_boot_does_not_admit_runs_or_emit_an_emergency_stop() {
        let control = ExecutionControl::with_enabled(false);
        assert!(control.pending_run_epoch().is_none());
        assert!(control.settled_stop_epoch().is_none());
        control.resume();
        assert!(control.pending_run_epoch().is_some());
    }
    #[test]
    fn revoked_delivery_cannot_register_after_settlement() {
        let control = ExecutionControl::default();
        let admission = control.admit(None, None, false).unwrap();
        control.stop();
        assert!(control.settled(None));
        assert!(admission.enter_delivery().is_err());
        assert!(control.settled(None));
    }

    #[test]
    fn an_active_read_only_probe_delays_global_settlement_until_its_owner_drops() {
        let control = ExecutionControl::default();
        let admission = control.admit_probe().unwrap();
        let delivery = admission.enter_delivery().unwrap();
        control.stop();
        assert!(!control.settled(None));
        drop(delivery);
        assert!(control.settled(None));
    }

    #[test]
    fn the_observer_is_admitted_while_computer_use_is_off_but_not_past_a_stop() {
        let control = ExecutionControl::with_enabled(false);
        assert!(control.admit(None, None, false).is_err());
        let observer = control.admit_observer().unwrap();
        assert!(observer.check().is_ok());
        assert!(observer.is_read_only());
        // Looking at a selection never turns Computer Use on.
        assert!(control.pending_run_epoch().is_none());

        // The emergency stop revokes the read in flight, not the next one.
        control.stop();
        assert!(observer.check().is_err());
        assert!(control.admit_observer().is_ok());

        // A worker that could not release an input refuses the observer too.
        observer.quarantine();
        assert!(control.admit_observer().is_err());
    }

    #[test]
    fn the_observer_does_not_share_a_queue_budget_with_unbound_calls() {
        let control = ExecutionControl::default();
        let observer = control.admit_observer().unwrap();
        let unbound = control.admit(None, None, false).unwrap();
        let _held: Vec<_> = (0..8).map(|_| observer.reserve_queue().unwrap()).collect();
        assert!(observer.reserve_queue().is_err());
        assert!(unbound.reserve_queue().is_ok());
    }

    #[test]
    fn pending_run_before_stop_cannot_activate_after_resume() {
        let control = ExecutionControl::default();
        let old_epoch = control.pending_run_epoch().unwrap();
        control.stop();
        control.resume();
        assert!(!control.begin_run_at(old_epoch, "old".into(), "chat".into(), "turn".into()));
        assert!(control.admit(Some("chat"), Some("turn"), true).is_err());
        let epoch = control.pending_run_epoch().unwrap();
        assert!(control.begin_run_at(epoch, "new".into(), "chat".into(), "turn".into()));
    }
    #[test]
    fn revocation_invalidates_captured_permits_and_keeps_other_runs() {
        let control = ExecutionControl::default();
        control.begin_run("one".into(), "chat".into(), "a".into());
        control.begin_run("two".into(), "chat".into(), "b".into());
        let one = control.admit(Some("chat"), Some("a"), true).unwrap();
        let two = control.admit(Some("chat"), Some("b"), true).unwrap();
        control.revoke_run("one");
        assert!(one.check().is_err());
        assert!(two.check().is_ok());
        control.revoke_all();
        assert!(two.check().is_err());
    }

    #[test]
    fn a_named_call_can_be_cancelled_without_ending_its_run() {
        let control = ExecutionControl::default();
        control.begin_run("owner".into(), "chat".into(), "turn".into());
        let run = control.admit(Some("chat"), Some("turn"), true).unwrap();
        let (one, one_guard) = run.named("one").unwrap();
        let (two, _two_guard) = run.named("two").unwrap();
        assert!(run.named("one").is_err(), "a name belongs to one call");

        control.cancel_operation("one");
        assert!(one.check().is_err());
        assert!(one.renewed(Duration::ZERO).is_err());
        assert!(two.check().is_ok());
        assert!(run.check().is_ok());

        // The name is free again once the call has ended.
        drop(one_guard);
        assert!(run.named("one").is_ok());
        assert_eq!(control.0.lock().operations.len(), 1);
    }

    #[test]
    fn a_cancel_that_arrives_first_still_stops_its_call_and_only_once() {
        let control = ExecutionControl::default();
        let call = control.admit(None, None, false).unwrap();
        control.cancel_operation("late");
        assert!(call.named("late").is_err());
        assert!(call.named("late").is_ok());

        control.cancel_operation("expired");
        control.0.lock().early_cancels[0].1 = Instant::now()
            .checked_sub(EARLY_CANCEL_TTL)
            .expect("the clock is older than a minute");
        assert!(call.named("expired").is_ok());

        for index in 0..MAX_EARLY_CANCELS * 2 {
            control.cancel_operation(&index.to_string());
        }
        assert_eq!(control.0.lock().early_cancels.len(), MAX_EARLY_CANCELS);
    }

    #[test]
    fn an_approved_call_gets_a_fresh_budget_but_never_outlives_its_run() {
        let control = ExecutionControl::default();
        control.begin_run("owner".into(), "chat".into(), "turn".into());
        let mut call = control.admit(Some("chat"), Some("turn"), true).unwrap();
        call.deadline = Instant::now();
        assert!(call.check().is_err());
        assert!(call.live().is_ok());
        let approved = call.renewed(Duration::from_secs(75)).unwrap();
        assert!(approved.check().is_ok());
        assert_eq!(approved.consent_wait(), Duration::from_secs(75));

        control.revoke_run("owner");
        assert!(call.renewed(Duration::ZERO).is_err());
        assert!(approved.check().is_err());

        let unbound = control.admit(None, None, false).unwrap();
        control.stop();
        control.resume();
        assert!(unbound.renewed(Duration::ZERO).is_err());
    }

    #[tokio::test]
    async fn waiting_for_revocation_ends_with_the_call_that_was_cancelled() {
        let control = ExecutionControl::default();
        let call = control.admit(None, None, false).unwrap();
        let (one, _one) = call.named("one").unwrap();
        let (two, _two) = call.named("two").unwrap();
        let waiting = tokio::spawn(async move { one.revoked().await });
        tokio::task::yield_now().await;
        control.cancel_operation("one");
        tokio::time::timeout(Duration::from_secs(5), waiting)
            .await
            .expect("the cancelled call stops waiting")
            .unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(20), two.revoked())
                .await
                .is_err()
        );
        control.stop();
        two.revoked().await;
    }

    #[test]
    fn a_stuck_input_cannot_be_resumed_by_toggling_enabled() {
        let control = ExecutionControl::default();
        control.admit(None, None, false).unwrap().quarantine();
        control.resume();
        assert!(!control.settled(None));
        assert!(control.admit(None, None, false).is_err());
    }

    #[test]
    fn one_run_cannot_fill_the_global_worker_queue() {
        let control = ExecutionControl::default();
        control.begin_run("first".into(), "chat".into(), "a".into());
        control.begin_run("second".into(), "chat".into(), "b".into());
        let first = control.admit(Some("chat"), Some("a"), true).unwrap();
        let second = control.admit(Some("chat"), Some("b"), true).unwrap();
        let mut queued: Vec<_> = (0..8).map(|_| first.reserve_queue().unwrap()).collect();
        assert!(first.reserve_queue().is_err());
        assert!(second.reserve_queue().is_ok());
        queued.pop();
        assert!(first.reserve_queue().is_ok());
    }
}
