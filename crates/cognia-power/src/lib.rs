//! Keep the host awake while it owes someone work.
//!
//! A desktop host that accepts remote runs is useless asleep: the worker socket
//! drops, the run's lease expires, and the team sees a host that was "online"
//! thirty seconds ago and is now silently gone. Every OS exposes a way to say
//! "not now" — they just disagree about how.
//!
//! The assertion is reference counted, because independent subsystems hold it
//! for overlapping reasons: an in-flight agent run, an attached execution
//! worker, a conversation whose power policy asks for the screen to stay
//! lit, and the desktop's always-on host mode (ADR-0224). Releasing on the first one to finish would drop the machine mid-run for
//! the others.
//!
//! Holders also disagree about how FAR the promise reaches — "don't sleep" and
//! "don't even dim the screen" are different assertions on every OS — so each
//! holder carries a [`WakeLevel`] and the installed handle tracks the maximum.
//!
//! The desktop's `power_screen_holds_set` command and the agent sidecar and
//! companion worker holds all share this one process-global state, which is
//! why it is a crate of its own below all of them (ADR-0196). The test
//! helpers ([`ASSERTION_TEST_LOCK`], [`active_reasons`], [`active_level`]) are
//! behind the `test-support` feature, because the app's tests drive holds too.

use std::collections::HashMap;

use once_cell::sync::Lazy;
use parking_lot::Mutex;

/// How far the hold reaches.
///
/// The OS treats "keep computing" and "keep the panel lit" as two different
/// promises, and they are two different *user intents*: a turn that has to
/// survive the lid timer wants the first, a turn the user is watching from
/// across the room wants the second. Ordered — `Display` implies `System`, so
/// the effective level of a set of holders is simply the maximum.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash, PartialOrd, Ord)]
pub enum WakeLevel {
    /// The machine must not idle-sleep. The display may still turn off.
    System,
    /// The display must stay lit as well.
    Display,
}

/// Why the host is being held awake. One entry per holder, so an overlapping
/// hold from another subsystem cannot be released by the first one to finish.
#[derive(Clone, Debug, Eq, PartialEq, Hash, PartialOrd, Ord)]
pub enum WakeReason {
    /// An agent run is executing on this host.
    ActiveRun(String),
    /// An execution worker is attached and may be dispatched to at any moment.
    AttachedWorker(String),
    /// A conversation is configured to keep the screen lit while it runs
    /// (`SessionPowerPolicy = "keepScreenOn"`). The renderer owns this hold:
    /// it knows the per-session policy and the turn's status edges, and it is
    /// the same coordinator that drives the browser `navigator.wakeLock` on
    /// every non-desktop shell.
    ScreenAwake(String),
    /// The desktop is in always-on host mode (ADR-0224): it is the machine
    /// the account's bots, connectors and scheduled tasks run on, so it must
    /// not idle-sleep while the user is away. One holder, set with
    /// [`set_host_mode_hold`], never stacked.
    HostMode,
}

impl WakeReason {
    fn describe(&self) -> String {
        match self {
            WakeReason::ActiveRun(id) => format!("Cognia is running agent work ({id})"),
            WakeReason::AttachedWorker(host) => {
                format!("Cognia is holding an execution worker ({host})")
            }
            WakeReason::ScreenAwake(id) => {
                format!("Cognia is keeping the screen on for a conversation ({id})")
            }
            WakeReason::HostMode => "Cognia is the always-on host for this account".to_string(),
        }
    }

    /// How far this holder's promise reaches.
    pub fn level(&self) -> WakeLevel {
        match self {
            WakeReason::ActiveRun(_) | WakeReason::AttachedWorker(_) | WakeReason::HostMode => {
                WakeLevel::System
            }
            WakeReason::ScreenAwake(_) => WakeLevel::Display,
        }
    }
}

/// Observed status of the process-global OS keep-awake assertion (#10).
///
/// Distinguishes "a subsystem asked for keep-awake" (`requested`) from
/// "the OS actually holds an active assertion right now" (`active`), and
/// carries `last_error` when the OS refused or the inhibitor died so callers
/// (such as Desktop Host Mode) can surface sleep-prevention failures instead
/// of silently continuing.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssertionStatus {
    pub requested: bool,
    pub active: bool,
    pub desired_level: Option<WakeLevel>,
    pub installed_level: Option<WakeLevel>,
    pub last_error: Option<String>,
}

struct InstalledAssertion {
    level: WakeLevel,
    assertion: PlatformAssertion,
}

#[derive(Default)]
struct AssertionState {
    holders: HashMap<WakeReason, usize>,
    handle: Option<InstalledAssertion>,
    last_error: Option<String>,
}

/// The level the current holders need, or `None` when nobody holds.
fn desired_level(holders: &HashMap<WakeReason, usize>) -> Option<WakeLevel> {
    holders.keys().map(WakeReason::level).max()
}

/// The name the OS shows for a hold at `level` — the lowest-sorting holder that
/// actually needs that level, so `pmset -g assertions` / logind name a real
/// reason instead of a generic label.
fn describe_at(holders: &HashMap<WakeReason, usize>, level: WakeLevel) -> String {
    holders
        .keys()
        .filter(|reason| reason.level() == level)
        .min()
        .map(WakeReason::describe)
        .unwrap_or_else(|| "Cognia is busy".to_string())
}

static STATE: Lazy<Mutex<AssertionState>> = Lazy::new(|| Mutex::new(AssertionState::default()));

/// Serializes tests that observe the process-global assertion state.
///
/// The OS grants one wake lock per process, not one per subsystem, so the state
/// here is deliberately global. Cargo runs tests in parallel threads, and this
/// state is mutated as a *side effect* of unrelated code — `install_worker` and
/// `remove_worker` in `ws_worker` take and drop a hold — so any test that
/// asserts on `active_reasons()` must take this, and so must any test that
/// drives something which holds. Without it the two suites see each other's
/// holders and fail intermittently.
#[cfg(any(test, feature = "test-support"))]
pub static ASSERTION_TEST_LOCK: Mutex<()> = Mutex::new(());

type ChangeListener = Box<dyn Fn() + Send + Sync>;

/// The one shell that shows the status, and what it was last told.
struct ChangeFeed {
    listener: Option<ChangeListener>,
    announced: Option<AssertionStatus>,
}

static CHANGE_FEED: Mutex<ChangeFeed> = Mutex::new(ChangeFeed {
    listener: None,
    announced: None,
});

/// Call `listener` whenever [`status`] answers something new, including when
/// the OS drops a hold nobody released. It runs on whatever thread caused the
/// change and must not take or drop a hold itself.
pub fn on_status_change(listener: impl Fn() + Send + Sync + 'static) {
    CHANGE_FEED.lock().listener = Some(Box::new(listener));
    announce_status();
}

fn announce_status() {
    let mut feed = CHANGE_FEED.lock();
    if feed.listener.is_none() {
        return;
    }
    let current = status();
    if feed.announced.as_ref() == Some(&current) {
        return;
    }
    feed.announced = Some(current);
    if let Some(listener) = &feed.listener {
        listener();
    }
}

/// Take a hold. Idempotent per reason; the same reason twice needs two releases.
pub fn acquire(reason: WakeReason) {
    {
        let mut state = STATE.lock();
        *state.holders.entry(reason).or_insert(0) += 1;
    }
    reconcile();
}

/// Drop a hold. The platform assertion is released when the last one goes, and
/// downgraded when the last holder that needed the *display* goes.
pub fn release(reason: &WakeReason) {
    {
        let mut state = STATE.lock();
        if let Some(count) = state.holders.get_mut(reason) {
            *count = count.saturating_sub(1);
            if *count == 0 {
                state.holders.remove(reason);
            }
        }
    }
    reconcile();
}

/// Bring the installed OS assertion in line with the holders.
///
/// Every platform handle is built and released with the lock RELEASED. `create`
/// spawns a child process on Linux and a thread it then blocks on for Windows,
/// and this runs on tokio worker threads (`install_worker` ←
/// `handle_worker_socket`); holding this process-global lock across that would
/// stall every other subsystem's acquire/release behind one slow fork.
///
/// That open window is why this loops: another thread can acquire or release
/// while a handle is being built, so the plan is re-checked before the handle
/// is installed and re-planned when it no longer matches.
fn reconcile() {
    reconcile_with(PlatformAssertion::create);
    announce_status();
}

fn reconcile_with<F>(mut create: F)
where
    F: FnMut(&str, WakeLevel) -> Result<PlatformAssertion, String>,
{
    loop {
        // Plan under the lock. When anything must change, the outgoing handle
        // leaves with the plan — leaving it installed would make the
        // "someone else already installed one" check below reject our own
        // replacement forever.
        let (retired, target) = {
            let mut state = STATE.lock();
            if let Some(installed) = state.handle.as_mut() {
                if let Err(error) = installed.assertion.check_alive() {
                    log::warn!("power assertion dropped unexpectedly: {error}");
                    state.last_error = Some(error);
                    if let Some(dead) = state.handle.take() {
                        dead.assertion.release();
                    }
                }
            }
            let desired = desired_level(&state.holders);
            let current = state.handle.as_ref().map(|installed| installed.level);
            if desired == current {
                if desired.is_none() {
                    state.last_error = None;
                }
                return;
            }
            let name = desired.map(|level| describe_at(&state.holders, level));
            (state.handle.take(), desired.zip(name))
        };
        if let Some(installed) = retired {
            installed.assertion.release();
        }
        let Some((level, name)) = target else {
            // Nobody holds any more. Clear any stale failure and return.
            let mut state = STATE.lock();
            if state.holders.is_empty() {
                state.last_error = None;
            }
            return;
        };

        let assertion = match create(&name, level) {
            Ok(assertion) => assertion,
            Err(error) => {
                // A host that cannot assert is still a working host — it just
                // may sleep. Failing the run over it would be worse than the
                // nap, but we MUST record the error so Host status surfaces it
                // instead of claiming sleep prevention is active (#10).
                log::warn!("power assertion unavailable: {error}");
                let mut state = STATE.lock();
                if state.handle.is_none() && desired_level(&state.holders).is_some() {
                    state.last_error = Some(error);
                }
                return;
            }
        };

        let mut state = STATE.lock();
        if state.handle.is_some() || desired_level(&state.holders) != Some(level) {
            drop(state);
            assertion.release();
            continue;
        }
        state.last_error = None;
        state.handle = Some(InstalledAssertion { level, assertion });
        return;
    }
}

/// Snapshot the current OS keep-awake assertion status (#10).
///
/// Also polls the installed platform handle (on Linux, whether the
/// `systemd-inhibit` child is still alive) so a post-startup inhibitor exit is
/// reflected immediately as `active: false` with the failure detail.
pub fn status() -> AssertionStatus {
    let mut state = STATE.lock();
    if let Some(installed) = state.handle.as_mut() {
        if let Err(error) = installed.assertion.check_alive() {
            log::warn!("power assertion exited unexpectedly: {error}");
            state.last_error = Some(error);
            if let Some(dead) = state.handle.take() {
                dead.assertion.release();
            }
        }
    }
    let desired = desired_level(&state.holders);
    let installed_level = state.handle.as_ref().map(|installed| installed.level);
    AssertionStatus {
        requested: desired.is_some(),
        active: installed_level.is_some(),
        desired_level: desired,
        installed_level,
        last_error: if installed_level.is_some() || desired.is_none() {
            None
        } else {
            state.last_error.clone()
        },
    }
}

/// Replace the set of conversations holding the screen awake.
///
/// A whole set rather than acquire/release pairs, because the renderer's
/// coordinator (`lib/power/screen-wake-lock.ts`) knows the desired set and
/// nothing else does. Pairs strand a hold whenever the webview goes away
/// between them: a reload mid-run, or a crash, and the display stays pinned for
/// the life of the process with no conversation to blame. Replacing the set
/// makes the first call after any reload the repair.
///
/// Only `ScreenAwake` holders are touched. The run and worker holds belong to
/// Rust subsystems that outlive any webview.
///
/// Installing the platform assertion spawns a process on Linux and a thread it
/// waits on for Windows, so the desktop's command shell calls this from an
/// `async` command, off the UI thread.
pub fn set_screen_holds(holders: &[String]) {
    let desired: std::collections::HashSet<&str> = holders.iter().map(String::as_str).collect();
    {
        let mut state = STATE.lock();
        state.holders.retain(|reason, _| match reason {
            WakeReason::ScreenAwake(id) => desired.contains(id.as_str()),
            _ => true,
        });
        for holder in &desired {
            state
                .holders
                .entry(WakeReason::ScreenAwake((*holder).to_string()))
                .or_insert(1);
        }
    }
    reconcile();
}

/// Hold or drop the always-on host mode's wake (ADR-0224).
///
/// A switch, not a counted pair: the mode is one persisted flag, and the
/// desktop re-applies it at boot and on every change. Pairs would stack a
/// second hold each time the flag is re-sent and strand the machine awake
/// after the user turned the mode off. Only the `HostMode` holder is touched.
///
/// Like [`set_screen_holds`], installing the platform assertion can spawn a
/// process (Linux) or block on a thread (Windows), so callers on the UI thread
/// go through an `async` command.
pub fn set_host_mode_hold(on: bool) {
    {
        let mut state = STATE.lock();
        if on {
            state.holders.insert(WakeReason::HostMode, 1);
        } else {
            state.holders.remove(&WakeReason::HostMode);
        }
    }
    reconcile();
}

/// Whether the host is currently being held awake, and by what.
#[cfg(any(test, feature = "test-support"))]
pub fn active_reasons() -> Vec<WakeReason> {
    let mut reasons = STATE.lock().holders.keys().cloned().collect::<Vec<_>>();
    reasons.sort();
    reasons
}

/// The level the holders currently ask for. `None` when nothing holds.
#[cfg(any(test, feature = "test-support"))]
pub fn active_level() -> Option<WakeLevel> {
    desired_level(&STATE.lock().holders)
}

#[cfg(target_os = "macos")]
mod platform {
    use core_foundation::base::TCFType;
    use core_foundation::string::{CFString, CFStringRef};

    use super::WakeLevel;

    type IOPMAssertionID = u32;
    type IOReturn = i32;
    const K_IO_RETURN_SUCCESS: IOReturn = 0;
    /// Prevent idle *system* sleep; the display may still turn off.
    const SYSTEM_ASSERTION_TYPE: &str = "PreventUserIdleSystemSleep";
    /// Prevent idle *display* sleep. Implies the system one — a Mac whose
    /// screen is lit is not idle-sleeping.
    const DISPLAY_ASSERTION_TYPE: &str = "PreventUserIdleDisplaySleep";
    const ASSERTION_LEVEL_ON: u32 = 255;

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOPMAssertionCreateWithName(
            assertion_type: CFStringRef,
            assertion_level: u32,
            assertion_name: CFStringRef,
            assertion_id: *mut IOPMAssertionID,
        ) -> IOReturn;
        fn IOPMAssertionRelease(assertion_id: IOPMAssertionID) -> IOReturn;
    }

    pub struct PlatformAssertion {
        id: IOPMAssertionID,
    }

    impl PlatformAssertion {
        pub fn create(reason: &str, level: WakeLevel) -> Result<Self, String> {
            let assertion_type = CFString::new(match level {
                WakeLevel::System => SYSTEM_ASSERTION_TYPE,
                WakeLevel::Display => DISPLAY_ASSERTION_TYPE,
            });
            let name = CFString::new(reason);
            let mut id: IOPMAssertionID = 0;
            let result = unsafe {
                IOPMAssertionCreateWithName(
                    assertion_type.as_concrete_TypeRef(),
                    ASSERTION_LEVEL_ON,
                    name.as_concrete_TypeRef(),
                    &mut id,
                )
            };
            if result != K_IO_RETURN_SUCCESS {
                return Err(format!("IOPMAssertionCreateWithName failed: {result}"));
            }
            Ok(Self { id })
        }

        pub fn check_alive(&mut self) -> Result<(), String> {
            Ok(())
        }

        pub fn release(self) {
            unsafe {
                IOPMAssertionRelease(self.id);
            }
        }
    }
}

/// Confirmed-startup inhibitor child process (used by Linux `systemd-inhibit`,
/// and unit-tested on Unix platforms without needing logind).
///
/// `systemd-inhibit` only executes its inner command *after* logind grants the
/// inhibitor lock. Running `sh -c 'printf READY\n; exec cat'` with piped stdin
/// and stdout gives two guarantees (#10):
/// 1. `spawn` does not return `Ok` until `"READY"` arrives on stdout — if
///    logind is absent or denies the lock, `systemd-inhibit` exits without
///    running `sh`, stdout hits EOF, and stderr is returned as an error.
/// 2. Holding the stdin pipe write-end means the child exits automatically if
///    our process crashes (even on SIGKILL), leaving no orphaned inhibitor.
///
/// The thread that waited for `"READY"` then waits for stdout to close, which
/// only the child's exit does, and reports it (`on_exit`).
#[cfg(any(target_os = "linux", all(unix, test)))]
mod unix_inhibitor {
    use std::io::{BufRead as _, BufReader, Read as _};
    use std::process::{Child, ChildStdin, Command, Stdio};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc};
    use std::thread;
    use std::time::Duration;

    pub const READY_MARKER: &str = "READY";
    pub const INNER_SCRIPT: &str = "printf 'READY\\n'; exec cat";
    const CONFIRM_TIMEOUT: Duration = Duration::from_secs(5);

    pub struct ConfirmedInhibitor {
        child: Child,
        stdin: Option<ChildStdin>,
        /// Set once stdout closed: the child has exited or is about to.
        exited: Arc<AtomicBool>,
    }

    impl ConfirmedInhibitor {
        pub fn spawn(
            program: &str,
            args: &[String],
            on_exit: impl FnOnce() + Send + 'static,
        ) -> Result<Self, String> {
            Self::spawn_with_timeout(program, args, CONFIRM_TIMEOUT, on_exit)
        }

        pub fn spawn_with_timeout(
            program: &str,
            args: &[String],
            timeout: Duration,
            on_exit: impl FnOnce() + Send + 'static,
        ) -> Result<Self, String> {
            let mut child = Command::new(program)
                .args(args)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|error| format!("{program} failed to start: {error}"))?;

            let stdin = child.stdin.take();
            let stdout = child
                .stdout
                .take()
                .ok_or_else(|| format!("{program} stdout pipe unavailable"))?;

            let (tx, rx) = mpsc::channel();
            let exited = Arc::new(AtomicBool::new(false));
            let watched = Arc::clone(&exited);
            thread::Builder::new()
                .name("cognia-power-inhibit-watch".into())
                .spawn(move || {
                    let mut reader = BufReader::new(stdout);
                    let mut line = String::new();
                    let result = reader.read_line(&mut line).map(|_| line);
                    let confirmed = matches!(&result, Ok(line) if line.trim() == READY_MARKER);
                    let _ = tx.send(result);
                    if confirmed {
                        let _ = std::io::copy(&mut reader, &mut std::io::sink());
                        watched.store(true, Ordering::Release);
                        on_exit();
                    }
                })
                .map_err(|error| format!("power watch thread failed: {error}"))?;

            match rx.recv_timeout(timeout) {
                Ok(Ok(line)) if line.trim() == READY_MARKER => Ok(Self {
                    child,
                    stdin,
                    exited,
                }),
                Ok(Ok(line)) => {
                    drop(stdin);
                    let detail = collect_exit_detail(&mut child, program);
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        Err(detail)
                    } else {
                        Err(format!("{detail} (stdout: {trimmed})"))
                    }
                }
                Ok(Err(error)) => {
                    drop(stdin);
                    let _ = child.kill();
                    let _ = child.wait();
                    Err(format!("{program} stdout read failed: {error}"))
                }
                Err(_) => {
                    drop(stdin);
                    let _ = child.kill();
                    let _ = child.wait();
                    Err(format!(
                        "{program} timed out confirming sleep inhibitor lock"
                    ))
                }
            }
        }

        pub fn check_alive(&mut self) -> Result<(), String> {
            // Its pipes close just before the child can be reaped; it holds no
            // lock from then on.
            let polled = if self.exited.load(Ordering::Acquire) {
                let _ = self.child.kill();
                self.child.wait().map(Some)
            } else {
                self.child.try_wait()
            };
            match polled {
                Ok(None) => Ok(()),
                Ok(Some(status)) => {
                    let stderr = read_stderr(self.child.stderr.take());
                    if stderr.is_empty() {
                        Err(format!("sleep inhibitor exited ({status})"))
                    } else {
                        Err(format!("sleep inhibitor exited ({status}): {stderr}"))
                    }
                }
                Err(error) => Err(format!("could not poll sleep inhibitor: {error}")),
            }
        }

        pub fn release(mut self) {
            drop(self.stdin.take());
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    fn read_stderr(stderr: Option<std::process::ChildStderr>) -> String {
        let Some(mut pipe) = stderr else {
            return String::new();
        };
        let mut buf = String::new();
        let _ = pipe.read_to_string(&mut buf);
        buf.trim().to_owned()
    }

    fn collect_exit_detail(child: &mut Child, program: &str) -> String {
        let _ = child.kill();
        let status = child.wait().ok();
        let stderr = read_stderr(child.stderr.take());
        match (status, stderr.is_empty()) {
            (Some(st), false) => format!("{program} failed ({st}): {stderr}"),
            (Some(st), true) => format!("{program} exited without acquiring inhibitor ({st})"),
            (None, false) => format!("{program} failed: {stderr}"),
            (None, true) => format!("{program} exited without acquiring inhibitor"),
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::unix_inhibitor::{ConfirmedInhibitor, INNER_SCRIPT};
    use super::WakeLevel;

    /// `systemd-inhibit` holds a logind lock for as long as its child lives, so
    /// the child announces `READY` once logind grants the lock and then blocks
    /// on piped stdin until released or our process exits. This is the
    /// documented way to take a block lock without a D-Bus connection of our
    /// own while still confirming the inhibitor actually took effect (#10).
    ///
    /// logind has no "display" lock of its own: `idle` is the closest thing,
    /// and whether it also holds the screen back depends on the desktop
    /// environment honouring the inhibitor (GNOME and KDE do; a bare X session
    /// with its own screensaver may not). Best effort, and the only lever that
    /// exists without taking a hard dependency on a session bus.
    pub struct PlatformAssertion {
        inhibitor: ConfirmedInhibitor,
    }

    impl PlatformAssertion {
        // The level is deliberately unused: `sleep:idle` is already the
        // strongest lever logind offers, and asking for less at `System` would
        // only weaken the hold that has shipped since this module existed.
        pub fn create(reason: &str, _level: WakeLevel) -> Result<Self, String> {
            let args = vec![
                "--what=sleep:idle".to_string(),
                "--who=Cognia".to_string(),
                format!("--why={reason}"),
                "--mode=block".to_string(),
                "sh".to_string(),
                "-c".to_string(),
                INNER_SCRIPT.to_string(),
            ];
            let inhibitor =
                ConfirmedInhibitor::spawn("systemd-inhibit", &args, super::announce_status)?;
            Ok(Self { inhibitor })
        }

        pub fn check_alive(&mut self) -> Result<(), String> {
            self.inhibitor.check_alive()
        }

        pub fn release(self) {
            self.inhibitor.release();
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use std::sync::mpsc::{channel, Sender};
    use std::thread;

    use windows::Win32::System::Power::{
        SetThreadExecutionState, ES_CONTINUOUS, ES_DISPLAY_REQUIRED, ES_SYSTEM_REQUIRED,
    };

    use super::WakeLevel;

    /// `SetThreadExecutionState` is thread-affine: the flags live on the calling
    /// thread and are dropped when it exits. The assertion therefore owns a
    /// thread that does nothing but hold them, mirroring the virtual-display
    /// keepalive controller.
    pub struct PlatformAssertion {
        stop: Sender<()>,
    }

    impl PlatformAssertion {
        pub fn create(_reason: &str, level: WakeLevel) -> Result<Self, String> {
            let (stop, rx) = channel::<()>();
            let (ready, ready_rx) = channel::<Result<(), String>>();
            let flags = match level {
                WakeLevel::System => ES_CONTINUOUS | ES_SYSTEM_REQUIRED,
                WakeLevel::Display => ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED,
            };
            thread::Builder::new()
                .name("cognia-power-assertion".into())
                .spawn(move || {
                    let prev = unsafe { SetThreadExecutionState(flags) };
                    if prev.0 == 0 {
                        let _ = ready.send(Err("SetThreadExecutionState returned 0".to_string()));
                        return;
                    }
                    let _ = ready.send(Ok(()));
                    let _ = rx.recv();
                    unsafe {
                        SetThreadExecutionState(ES_CONTINUOUS);
                    }
                })
                .map_err(|error| format!("power assertion thread failed: {error}"))?;
            ready_rx
                .recv()
                .map_err(|error| format!("power assertion thread died: {error}"))??;
            Ok(Self { stop })
        }

        pub fn check_alive(&mut self) -> Result<(), String> {
            Ok(())
        }

        pub fn release(self) {
            let _ = self.stop.send(());
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
mod platform {
    use super::WakeLevel;

    pub struct PlatformAssertion;

    impl PlatformAssertion {
        pub fn create(_reason: &str, _level: WakeLevel) -> Result<Self, String> {
            Err("power assertions are not supported on this platform".to_string())
        }

        pub fn check_alive(&mut self) -> Result<(), String> {
            Ok(())
        }

        pub fn release(self) {}
    }
}

use platform::PlatformAssertion;

#[cfg(test)]
mod tests {
    use super::*;

    fn drain() {
        for reason in active_reasons() {
            while active_reasons().contains(&reason) {
                release(&reason);
            }
        }
    }

    #[test]
    fn overlapping_holders_each_need_their_own_release() {
        let _guard = ASSERTION_TEST_LOCK.lock();
        // The run and the worker hold for different reasons at overlapping
        // times. Releasing on the first one to finish would put the machine to
        // sleep while the other is still working.
        drain();
        acquire(WakeReason::ActiveRun("run-1".into()));
        acquire(WakeReason::AttachedWorker("device:a".into()));

        release(&WakeReason::ActiveRun("run-1".into()));
        assert_eq!(
            active_reasons(),
            vec![WakeReason::AttachedWorker("device:a".into())]
        );

        release(&WakeReason::AttachedWorker("device:a".into()));
        assert!(active_reasons().is_empty());
    }

    #[test]
    fn the_same_reason_twice_is_reference_counted() {
        let _guard = ASSERTION_TEST_LOCK.lock();
        drain();
        acquire(WakeReason::ActiveRun("run-2".into()));
        acquire(WakeReason::ActiveRun("run-2".into()));

        release(&WakeReason::ActiveRun("run-2".into()));
        assert_eq!(
            active_reasons(),
            vec![WakeReason::ActiveRun("run-2".into())],
            "a second holder still needs the machine awake"
        );

        release(&WakeReason::ActiveRun("run-2".into()));
        assert!(active_reasons().is_empty());
        drain();
    }

    #[test]
    fn releasing_an_unheld_reason_is_a_no_op() {
        let _guard = ASSERTION_TEST_LOCK.lock();
        drain();
        release(&WakeReason::ActiveRun("never-held".into()));
        assert!(active_reasons().is_empty());
    }

    #[test]
    fn a_screen_hold_raises_the_level_and_dropping_it_lowers_it_again() {
        let _guard = ASSERTION_TEST_LOCK.lock();
        drain();
        // A run only promises the machine keeps computing. The conversation's
        // "keep the screen on" policy promises more, and the OS needs the
        // stronger assertion for as long as that holder is around — but must
        // fall back to the cheaper one afterwards rather than pinning the
        // display lit for the rest of the turn.
        acquire(WakeReason::ActiveRun("run-3".into()));
        assert_eq!(active_level(), Some(WakeLevel::System));

        acquire(WakeReason::ScreenAwake("s_abc".into()));
        assert_eq!(active_level(), Some(WakeLevel::Display));

        release(&WakeReason::ScreenAwake("s_abc".into()));
        assert_eq!(active_level(), Some(WakeLevel::System));

        release(&WakeReason::ActiveRun("run-3".into()));
        assert_eq!(active_level(), None);
    }

    #[test]
    fn setting_the_screen_holds_replaces_the_whole_holder_set() {
        let _guard = ASSERTION_TEST_LOCK.lock();
        drain();
        set_screen_holds(&["s_one".into(), "s_two".into()]);
        assert_eq!(
            active_reasons(),
            vec![
                WakeReason::ScreenAwake("s_one".into()),
                WakeReason::ScreenAwake("s_two".into())
            ]
        );
        assert_eq!(active_level(), Some(WakeLevel::Display));

        // One conversation finishing must not drop the other's hold.
        set_screen_holds(&["s_two".into()]);
        assert_eq!(
            active_reasons(),
            vec![WakeReason::ScreenAwake("s_two".into())]
        );

        set_screen_holds(&[]);
        assert!(active_reasons().is_empty());
        assert_eq!(active_level(), None);
    }

    #[test]
    fn a_replaced_set_leaves_the_run_and_worker_holds_alone() {
        let _guard = ASSERTION_TEST_LOCK.lock();
        drain();
        // A webview reload sends a fresh (often empty) set. Clearing every
        // holder there would put the machine to sleep in the middle of the run
        // the reloading window was watching.
        acquire(WakeReason::ActiveRun("run-set".into()));
        set_screen_holds(&["s_reload".into()]);
        set_screen_holds(&[]);
        assert_eq!(
            active_reasons(),
            vec![WakeReason::ActiveRun("run-set".into())]
        );
        assert_eq!(active_level(), Some(WakeLevel::System));
        release(&WakeReason::ActiveRun("run-set".into()));
    }

    #[test]
    fn re_sending_the_same_set_does_not_stack_holds() {
        let _guard = ASSERTION_TEST_LOCK.lock();
        drain();
        // The coordinator re-sends on any edge it is unsure about; a second
        // send must not need a second release.
        set_screen_holds(&["s_same".into()]);
        set_screen_holds(&["s_same".into()]);
        set_screen_holds(&[]);
        assert!(active_reasons().is_empty());
    }

    #[test]
    fn the_host_mode_hold_is_a_switch_that_never_stacks() {
        let _guard = ASSERTION_TEST_LOCK.lock();
        drain();
        // The desktop re-applies the persisted mode at boot and on every
        // change; turning it off once must release it however often it was
        // turned on.
        set_host_mode_hold(true);
        set_host_mode_hold(true);
        assert_eq!(active_reasons(), vec![WakeReason::HostMode]);
        assert_eq!(active_level(), Some(WakeLevel::System));
        set_host_mode_hold(false);
        assert!(active_reasons().is_empty());
        set_host_mode_hold(false);
        assert!(active_reasons().is_empty());
    }

    #[test]
    fn the_host_mode_hold_leaves_runs_and_screen_holds_alone() {
        let _guard = ASSERTION_TEST_LOCK.lock();
        drain();
        acquire(WakeReason::ActiveRun("run-host".into()));
        set_screen_holds(&["s_host".into()]);
        set_host_mode_hold(true);
        // A conversation finishing must not drop the host's own hold.
        set_screen_holds(&[]);
        assert_eq!(
            active_reasons(),
            vec![
                WakeReason::ActiveRun("run-host".into()),
                WakeReason::HostMode
            ]
        );
        // Leaving host mode must not drop the run's.
        set_host_mode_hold(false);
        assert_eq!(
            active_reasons(),
            vec![WakeReason::ActiveRun("run-host".into())]
        );
        release(&WakeReason::ActiveRun("run-host".into()));
        assert!(active_reasons().is_empty());
    }

    #[test]
    fn reasons_describe_the_holder_for_the_os_ui() {
        // macOS lists the assertion name in `pmset -g assertions`; logind shows
        // the `--why` string. A generic label makes an unexplained awake machine
        // impossible to diagnose.
        assert!(WakeReason::ActiveRun("run-9".into())
            .describe()
            .contains("run-9"));
        assert!(WakeReason::AttachedWorker("device:z".into())
            .describe()
            .contains("device:z"));
        assert!(WakeReason::ScreenAwake("s_zz".into())
            .describe()
            .contains("s_zz"));
        assert!(WakeReason::HostMode.describe().contains("always-on host"));
        // The name follows the level that is actually installed, so an OS
        // listing never blames a run for a display hold it never asked for.
        let mut holders = HashMap::new();
        holders.insert(WakeReason::ActiveRun("run-a".into()), 1usize);
        holders.insert(WakeReason::ScreenAwake("s_named".into()), 1usize);
        assert!(describe_at(&holders, WakeLevel::Display).contains("s_named"));
        assert!(describe_at(&holders, WakeLevel::System).contains("run-a"));
    }

    #[test]
    fn failed_assertion_is_recorded_in_status_and_cleared_on_release() {
        let _guard = ASSERTION_TEST_LOCK.lock();
        drain();
        {
            let mut state = STATE.lock();
            state.holders.insert(WakeReason::HostMode, 1);
        }
        reconcile_with(|_, _| Err("logind denied sleep inhibitor".into()));
        let failed = status();
        assert!(failed.requested);
        assert!(!failed.active);
        assert_eq!(failed.desired_level, Some(WakeLevel::System));
        assert_eq!(failed.installed_level, None);
        assert_eq!(
            failed.last_error.as_deref(),
            Some("logind denied sleep inhibitor")
        );

        // Releasing clears both the holder and the error.
        set_host_mode_hold(false);
        let idle = status();
        assert!(!idle.requested);
        assert!(!idle.active);
        assert_eq!(idle.last_error, None);
    }

    #[cfg(unix)]
    #[test]
    fn unix_inhibitor_confirms_ready_and_reports_immediate_or_delayed_exit() {
        use std::time::Duration;
        use unix_inhibitor::{ConfirmedInhibitor, INNER_SCRIPT};

        // 1. Healthy inhibitor emits READY and stays alive until released.
        let mut healthy =
            ConfirmedInhibitor::spawn("sh", &["-c".to_string(), INNER_SCRIPT.to_string()], || {})
                .expect("healthy inhibitor confirms READY");
        assert!(healthy.check_alive().is_ok());
        healthy.release();

        // 2. Failing inhibitor exits immediately without READY and surfaces stderr.
        let err = ConfirmedInhibitor::spawn(
            "sh",
            &[
                "-c".to_string(),
                "echo 'Failed to inhibit: Access denied' >&2; exit 1".to_string(),
            ],
            || {},
        )
        .err()
        .expect("failed inhibitor must return Err");
        assert!(err.contains("Access denied"), "{err}");

        // 3. Inhibitor that exits after READY reports it without being asked,
        //    and `check_alive` agrees by then.
        let (gone, exited) = std::sync::mpsc::channel();
        let mut short_lived = ConfirmedInhibitor::spawn(
            "sh",
            &[
                "-c".to_string(),
                "printf 'READY\\n'; echo 'bus disconnected' >&2; exit 2".to_string(),
            ],
            move || gone.send(()).unwrap(),
        )
        .expect("short-lived inhibitor emits READY first");
        exited
            .recv_timeout(Duration::from_secs(5))
            .expect("the exit is reported");
        let died = short_lived
            .check_alive()
            .expect_err("check_alive must detect post-startup exit");
        assert!(died.contains("bus disconnected"), "{died}");
        short_lived.release();

        // 4. Inhibitor that hangs without emitting READY times out cleanly.
        let timed_out = ConfirmedInhibitor::spawn_with_timeout(
            "sh",
            &["-c".to_string(), "exec cat".to_string()],
            Duration::from_millis(60),
            || {},
        )
        .err()
        .expect("hung inhibitor must time out");
        assert!(timed_out.contains("timed out"), "{timed_out}");
    }

    #[test]
    fn the_shell_hears_of_every_change_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let _guard = ASSERTION_TEST_LOCK.lock();
        drain();
        let heard = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&heard);
        on_status_change(move || {
            // The listener reads the status it was told about.
            let _ = status();
            counter.fetch_add(1, Ordering::SeqCst);
        });
        let start = heard.load(Ordering::SeqCst);
        set_host_mode_hold(true);
        assert_eq!(heard.load(Ordering::SeqCst), start + 1);
        set_host_mode_hold(true);
        assert_eq!(heard.load(Ordering::SeqCst), start + 1);

        // The OS drops the hold: no hold changed, only the answer did.
        if let Some(dead) = STATE.lock().handle.take() {
            dead.assertion.release();
        }
        STATE.lock().last_error = Some("inhibitor exited".into());
        announce_status();
        assert_eq!(heard.load(Ordering::SeqCst), start + 2);

        set_host_mode_hold(false);
        assert_eq!(heard.load(Ordering::SeqCst), start + 3);
        *CHANGE_FEED.lock() = ChangeFeed {
            listener: None,
            announced: None,
        };
    }
}
