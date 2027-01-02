//! Graceful shutdown on process termination signals.
//!
//! Tauri's teardown — stop the loopback CLI-bridge socket, shut down cua
//! sandbox containers, kill auto-spawned external-agent / ACP child processes,
//! and clear the crash sentinel — only runs when the app is asked to exit
//! *through the event loop*: a normal quit, Cmd+Q, or [`AppHandle::exit`]. Its
//! wiring lives in [`handle_run_event`], which defers ordinary quit until
//! async cleanup finishes without blocking the UI event loop.
//!
//! macOS has a second way out: the Dock's Quit, a logout and an update of the
//! system ask AppKit to end the app. `terminate_request` answers "later" and
//! lets it go on once the cleanup is done.
//!
//! The cleanup never holds the main thread on either way. WebKit and Tauri make
//! threads of the runtime wait for the main thread, and one of those can hold
//! the clock of the whole runtime, so that no time limit in the cleanup would
//! ever pass. Tauri does not let anyone put off a restart, so [`restart`]
//! cleans up before it asks for one.
//!
//! A raw `SIGINT` (the terminal Ctrl+C under `pnpm tauri dev`) or `SIGTERM`
//! never reaches that handler: with no handler installed the kernel applies the
//! default "terminate" disposition and hard-kills the process first. The
//! crash-monitor child and sidecars are orphaned, the CLI-bridge socket is
//! leaked, and — because [`crash::sentinel::mark_clean_exit`] never fires — the
//! *next* launch mistakes the abrupt kill for a crash and raises the recovery
//! dialog.
//!
//! [`install`] hooks those signals and routes the first one through
//! [`AppHandle::exit`], so Ctrl+C replays the exact graceful teardown of a
//! normal quit. A second signal force-exits, so a wedged teardown can never
//! trap the user on the terminal.
//!
//! [`AppHandle::exit`]: tauri::AppHandle::exit
//! [`crash::sentinel::mark_clean_exit`]: crate::crash::sentinel::mark_clean_exit

pub use cognia_core::shutdown_signal::{wait_for_signal, SIGNAL_EXIT_CODE};
use cognia_plugin_runtime::persistent_processes::{self, HandoverQuestion};
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tauri::Manager;

#[cfg(target_os = "macos")]
mod terminate_request;

/// How long a quit waits for the user's answer. No answer means stop.
const QUESTION_TIMEOUT: Duration = Duration::from_secs(120);
/// How long an end of the event loop that nobody announced waits for the
/// cleanup. A little more than the child processes get.
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(16);
/// How long a quit waits for connections and listeners. Less than the child
/// processes get, so that these never make it longer.
const OTHER_CLEANUP_TIMEOUT: Duration = Duration::from_secs(10);
/// How long the model gateway lets running requests finish. What is cut off
/// then still has to settle and be written within [`OTHER_CLEANUP_TIMEOUT`].
const GATEWAY_DRAIN: Duration = Duration::from_secs(3);

/// A signal asked for the exit, so nobody may be there to answer.
static SIGNALLED: AtomicBool = AtomicBool::new(false);

/// The running app, for callers that have no handle of its real type.
static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

/// Ordinary quit is two-phase: keep the event loop alive until cleanup has
/// finished, then let the second exit request through. Repeated requests must
/// not run teardown twice against the same child-process registries.
#[derive(Default)]
pub(crate) struct ExitState(AtomicU8);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ExitAction {
    Start,
    Wait,
    Allow,
}

impl ExitState {
    fn request(&self) -> ExitAction {
        match self
            .0
            .compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire)
        {
            Ok(_) => ExitAction::Start,
            Err(1) => ExitAction::Wait,
            Err(_) => ExitAction::Allow,
        }
    }

    fn complete(&self) {
        self.0.store(2, Ordering::Release);
    }

    fn is_complete(&self) -> bool {
        self.0.load(Ordering::Acquire) == 2
    }

    /// Wait for a cleanup that runs on another thread, without the runtime.
    fn wait_until_complete(&self, limit: Duration) -> bool {
        let start = Instant::now();
        while !self.is_complete() {
            if start.elapsed() >= limit {
                return false;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        true
    }
}

pub(crate) fn handle_run_event(app: &tauri::AppHandle, event: tauri::RunEvent) {
    let state = app.state::<ExitState>();
    let (api, code) = match event {
        tauri::RunEvent::ExitRequested { api, code, .. } => (api, code),
        // The event loop is over: this is the last chance.
        tauri::RunEvent::Exit => return clean_up_now(app, false),
        _ => return,
    };
    if code == Some(tauri::RESTART_EXIT_CODE) {
        return clean_up_now(app, persistent_processes::restart_keeps_processes());
    }
    match state.request() {
        ExitAction::Allow => {}
        ExitAction::Wait => api.prevent_exit(),
        ExitAction::Start => {
            api.prevent_exit();
            let asked = app.clone();
            let keep = async move {
                match persistent_processes::quit_question() {
                    Some(question) if !SIGNALLED.load(Ordering::Acquire) => {
                        ask(&asked, question).await
                    }
                    _ => false,
                }
            };
            spawn_cleanup(app, keep, move |app| app.exit(code.unwrap_or(0)));
        }
    }
}

/// Clean up while the event loop goes on, then call `then`. Only for the caller
/// whose request was the first.
fn spawn_cleanup(
    app: &tauri::AppHandle,
    keep: impl Future<Output = bool> + Send + 'static,
    then: impl FnOnce(&tauri::AppHandle) + Send + 'static,
) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if keep.await {
            keep_processes().await;
        }
        cleanup(&app).await;
        app.state::<ExitState>().complete();
        then(&app);
    });
}

/// The app ends without having asked. The event loop has to wait, so the time
/// limit is this thread's own.
fn clean_up_now(app: &tauri::AppHandle, keep: bool) {
    let state = app.state::<ExitState>();
    if state.request() == ExitAction::Start {
        spawn_cleanup(app, std::future::ready(keep), |_| {});
    }
    if !state.wait_until_complete(CLEANUP_TIMEOUT) {
        log::warn!("the app ends before its cleanup has finished");
    }
}

/// End everything the app started, then start the app again. Nothing happens
/// when the app is already on its way out.
pub fn restart() {
    let Some(app) = APP.get() else {
        log::error!("no restart: the app has not started yet");
        return;
    };
    if app.state::<ExitState>().request() == ExitAction::Start {
        let keep = async { persistent_processes::restart_keeps_processes() };
        spawn_cleanup(app, keep, |app| app.request_restart());
    }
}

/// The page asks for a restart, after an update for example.
#[tauri::command]
pub fn app_restart() {
    restart();
}

/// macOS wants the app to end. True when it may do so at once. Otherwise
/// `then` is called when it may. No question about persistent processes: a
/// logout must not wait for an answer.
#[cfg(target_os = "macos")]
fn may_terminate(then: impl FnOnce() + Send + 'static) -> bool {
    let Some(app) = APP.get() else { return true };
    match app.state::<ExitState>().request() {
        ExitAction::Allow => return true,
        ExitAction::Start => spawn_cleanup(app, std::future::ready(false), move |_| then()),
        ExitAction::Wait => {
            tauri::async_runtime::spawn(async move {
                while !app.state::<ExitState>().is_complete() {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                then();
            });
        }
    }
    false
}

/// Hand the persistent processes over to the next start (ADR-0277). The cleanup
/// that follows stops the ones that cannot be handed over.
async fn keep_processes() {
    if let Some(processes) = cognia_jobs::host::persistent() {
        let kept = processes.hand_over().await;
        log::info!("{kept} persistent process(es) wait for the next start");
    }
}

/// Whether the user wants to keep the processes for the update.
async fn ask(app: &tauri::AppHandle, question: HandoverQuestion) -> bool {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let (answer, answered) = tokio::sync::oneshot::channel();
    app.dialog()
        .message(question.message)
        .title(question.title)
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom(
            question.keep,
            question.stop,
        ))
        .show(move |keep| {
            let _ = answer.send(keep);
        });
    matches!(
        tokio::time::timeout(QUESTION_TIMEOUT, answered).await,
        Ok(Ok(true))
    )
}

async fn cleanup(app_handle: &tauri::AppHandle) {
    log::info!("starting graceful app cleanup");
    let state = app_handle.state::<crate::cli_bridge::CliBridgeServerState>();
    crate::cli_bridge::shutdown(state.inner());
    // ADR-0233 — stop the managed desktop worker between journal
    // transactions. Provider TTLs and the next start's reconcile own any
    // desktop still alive; nothing is destroyed or extended here.
    cognia_companion_rpc::managed_desktops::shutdown();
    // ADR-0106 — a quit mid-recording must leave a recoverable
    // bundle rather than a half-written one. `interrupt_blocking`
    // detaches the input hook and stamps the journal `Interrupted`
    // from this thread; it never deletes.
    app_handle
        .state::<crate::automation::commands::AutomationState>()
        .recorder
        .interrupt_blocking(crate::automation::record::journal::InterruptReason::AppShutdown);
    // Together with everything else that takes time, so that the user waits
    // for the slowest and not for the sum, 15 seconds at the most.
    let (accounted_for, _, _, _) = tokio::join!(
        // Stop every cognia-spawned child process — external agents,
        // ACP terminals, chat sidecar, integrated terminal PTYs, the
        // MCP server, code-server instances, and the cloudflared
        // tunnel. `process_registry::teardown` is the single
        // exhaustive list; do NOT add subsystems here instead.
        crate::process_registry::teardown(app_handle),
        // ADR-0201 — release the loopback file server's listeners. It
        // is an in-process axum server, not a child, so it is not in
        // `process_registry` (the local Chromium runtime is).
        tokio::time::timeout(OTHER_CLEANUP_TIMEOUT, async {
            if let Some(local_content) =
                app_handle.try_state::<crate::browser::local_content::LocalContentState>()
            {
                local_content.inner().shutdown().await;
            }
        }),
        // Closes the gateway's listener and writes what its keys and tickets
        // used since the last save. It stays turned on for the next start.
        tokio::time::timeout(OTHER_CLEANUP_TIMEOUT, async {
            if let Some(gateway) = app_handle.try_state::<crate::gateway::GatewayState>() {
                gateway.inner().shutdown(GATEWAY_DRAIN).await;
            }
        }),
        // ADR-0020 remote-target. Drop the cached driver connections
        // and leave the containers running. A sandbox the user started
        // is a machine they expect to still be there next launch, and
        // `start` adopts it by its deterministic name rather than
        // creating a second one. Stopping here would silently discard
        // whatever the machine was in the middle of.
        tokio::time::timeout(OTHER_CLEANUP_TIMEOUT, async {
            let cua = app_handle
                .state::<crate::cua_sandbox::CuaSandboxRegistry>()
                .inner()
                .clone();
            cua.disconnect_all().await;
        }),
    );
    // Flush the recovery audit spool before the sentinel clears —
    // a shutdown that loses the audit trail loses the only record
    // of why this session entered recovery.
    if let Some(controller) =
        app_handle.try_state::<std::sync::Arc<crate::recovery::RecoveryController>>()
    {
        controller.close();
    }

    // Graceful shutdown — clear the crash sentinel so the next
    // launch doesn't mistake this clean exit for a crash. It was none
    // when a process may still run that the next launch knows nothing of.
    if accounted_for {
        crate::crash::sentinel::mark_clean_exit();
    }
    log::info!("graceful app cleanup complete, every process accounted for: {accounted_for}");
}

/// Listen to the shutdown signals and to what macOS asks. Best-effort — a
/// failure to hook the signals is logged and leaves the kernel default in place
/// (Ctrl+C still kills the process, just without graceful teardown), so the app
/// keeps booting either way. Call it on the main thread.
#[cfg(desktop)]
pub fn install(app: tauri::AppHandle) {
    let _ = APP.set(app.clone());
    #[cfg(target_os = "macos")]
    if let Err(error) = terminate_request::install() {
        log::warn!("a quit from the Dock holds the app until its cleanup is done: {error}");
    }
    tauri::async_runtime::spawn(async move {
        // First signal: ask Tauri to exit so the `RunEvent` teardown runs.
        wait_for_signal().await;
        log::info!("shutdown signal received — requesting graceful exit");
        SIGNALLED.store(true, Ordering::Release);
        app.exit(0);

        // Escape hatch: if teardown wedges (a child process that refuses to
        // die, a stuck async shutdown), a second signal hard-exits instead of
        // trapping the user — the kernel default is already suppressed, so
        // without this a repeated Ctrl+C would do nothing.
        wait_for_signal().await;
        log::warn!("second shutdown signal — forcing exit");
        std::process::exit(SIGNAL_EXIT_CODE);
    });
}

#[cfg(test)]
mod exit_tests {
    use super::*;

    #[test]
    fn repeated_exit_waits_for_the_original_cleanup() {
        let state = ExitState::default();
        assert_eq!(state.request(), ExitAction::Start);
        assert_eq!(state.request(), ExitAction::Wait);
        state.complete();
        assert_eq!(state.request(), ExitAction::Allow);
        assert_eq!(state.request(), ExitAction::Allow);
    }

    #[test]
    fn the_end_of_the_event_loop_waits_for_a_running_cleanup() {
        let state = std::sync::Arc::new(ExitState::default());
        assert_eq!(state.request(), ExitAction::Start);
        assert!(!state.wait_until_complete(Duration::from_millis(30)));
        let cleaner = state.clone();
        let thread = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            cleaner.complete();
        });
        assert!(state.wait_until_complete(Duration::from_secs(5)));
        thread.join().unwrap();
    }

    #[test]
    fn concurrent_exit_requests_start_cleanup_once() {
        let state = std::sync::Arc::new(ExitState::default());
        let threads: Vec<_> = (0..8)
            .map(|_| {
                let state = state.clone();
                std::thread::spawn(move || state.request())
            })
            .collect();
        let actions: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        assert_eq!(
            actions.iter().filter(|&&a| a == ExitAction::Start).count(),
            1
        );
        assert_eq!(
            actions.iter().filter(|&&a| a == ExitAction::Wait).count(),
            7
        );
    }
}
