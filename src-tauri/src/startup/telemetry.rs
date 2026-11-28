//! Boot steps for logging, crash capture and recovery (ADR-0102), and the
//! retention sweep over what they write.

use tauri::{App, Manager};

/// Bootstrap native logging in *all* builds. Installs tauri-plugin-log with
/// stdout / file / webview targets and mirrors records into the OS-native
/// platform logger (EventLog / OSLog / journald). The frontend's unified
/// logger consumes the webview target via `log://log` events.
pub(crate) fn native_logging(app: &App) {
    if let Err(error) = crate::logging::bootstrap(app) {
        log::warn!("native_logging bootstrap failed: {error}");
    }
}

/// Crash subsystem. Register the app handle so capture paths can emit
/// `crash://captured` to the webview (and give the hooks runtime its desktop
/// host, and Fleet its companion view); detect an abnormal previous exit
/// (BEFORE writing this session's sentinel) and stash it for the next-launch
/// dialog; then mark this session running. Finally push an initial meta
/// snapshot to the out-of-process monitor so an immediate native crash still
/// carries app state.
pub(crate) fn crash_and_recovery(app: &App) {
    crate::crash::install_app_handle(app.handle().clone());
    crate::hooks::install_desktop_host(app.handle().clone());
    crate::fleet::install_companion_view();
    let pending = crate::crash::sentinel::take_pending();
    crate::crash::sentinel::mark_start();

    // ADR-0102 §4 — recovery must see the sentinel verdict BEFORE any
    // subsystem initializer runs, because its job is to decide whether they
    // run at all. The sentinel is the sole owner of "did the previous run
    // crash?"; recovery consumes that answer rather than forming a second
    // opinion.
    let controller = match crate::recovery::diagnostics_dir() {
        Some(dir) => crate::recovery::RecoveryController::open(
            &dir,
            crate::recovery::build_id(),
            env!("CARGO_PKG_VERSION"),
        ),
        None => {
            log::warn!("recovery: no diagnostics dir; safe mode reports unsupported this run");
            crate::recovery::RecoveryController::detached(crate::recovery::build_id())
        }
    };
    // ADR-0260 — `--disable-plugins` / `--disable-plugin <id>` hold plugins
    // for this process's boots only; they are audited, never persisted.
    controller.set_launch_overrides(
        cognia_observability::startup_policy::LaunchOverrides::from_args(
            // `args()` panics on an argument that is not valid Unicode; one
            // such argument must not crash every launch.
            std::env::args_os().filter_map(|arg| arg.into_string().ok()),
        ),
    );
    let controller = std::sync::Arc::new(controller);
    let boot = controller.record_start(pending.is_some());
    if boot.requires_safe_shell {
        log::warn!(
            "recovery: entering the diagnostics shell for build {} (suspect: {:?})",
            boot.build_id,
            controller.snapshot().suspect_subsystem
        );
    }
    paired_startup_status(app, &controller);
    // Publish before managing: supervised children (the chat sidecar's
    // detached reader task, the headless services) have no `AppHandle` to
    // look state up with, and the sidecar can be spawned by a background job
    // before the webview ever loads.
    crate::recovery::publish_controller(std::sync::Arc::clone(&controller));
    app.manage(controller);
    app.manage(boot);

    app.manage(crate::crash::commands::PendingCrashState::new(pending));
    crate::crash::context::publish_to_monitor();
}

/// ADR-0260 §8: paired clients read this start from the controller
/// (`recovery_startup_status`) and hear each change as
/// `recovery://startup-changed`, which the companion bus forwards from the
/// Tauri event. The decision is the one this start's plugin boot claimed.
fn paired_startup_status(
    app: &App,
    controller: &std::sync::Arc<crate::recovery::RecoveryController>,
) {
    use cognia_companion::host_startup;
    let reader = std::sync::Arc::downgrade(controller);
    host_startup::install(std::sync::Arc::new(move || {
        let controller = reader.upgrade()?;
        Some(host_startup::startup_status_view(
            &controller.startup_status(),
            controller.claimed_startup_decision().as_ref(),
            None,
        ))
    }));
    let handle = app.handle().clone();
    controller.observe_startup(std::sync::Arc::new(move || {
        use tauri::Emitter;
        let _ = handle.emit(host_startup::STARTUP_CHANGED_EVENT, serde_json::json!({}));
    }));
}

/// A telemetry settings change reaches the RUNNING sidecar as its
/// process-level `telemetry` message (F12): `telemetry_configure_sidecar`
/// calls this listener whenever the stored config changed.
pub(crate) fn sidecar_telemetry_push(app: &App) {
    let handle = app.handle().clone();
    let registered = cognia_observability::telemetry::set_sidecar_telemetry_listener(move || {
        let handle = handle.clone();
        tauri::async_runtime::spawn(async move {
            crate::claude::sidecar::push_desktop_telemetry(&handle).await;
        });
    });
    if let Err(error) = registered {
        log::warn!("sidecar telemetry listener not registered: {error}");
    }
}

/// Retention sweep — crash reports (30d / 50) + rotated logs (keep 5). Off the
/// hot path: spawn a thread so a slow disk never delays window paint.
/// Failures are best-effort; the outcome is recorded for the diagnostics
/// command.
pub(crate) fn retention_sweep(_app: &App) {
    std::thread::spawn(|| {
        if let Some(dir) = crate::crash::crash_reports_dir() {
            crate::crash::retention::prune_crash_reports(
                &dir,
                &crate::crash::retention::RetentionPolicy::default(),
                chrono::Utc::now(),
            );
        }
        if let Some(log_dir) = crate::logging::native_bootstrap::log_dir() {
            // The count was always returned and always discarded, so a sweep
            // that deleted twenty files looked like one that deleted none.
            // Record it — retention that cannot say what it removed is
            // indistinguishable from logs never written.
            let pruned = crate::crash::retention::prune_rotated_logs(
                &log_dir,
                crate::crash::retention::ROTATED_LOG_KEEP,
            );
            crate::crash::retention::record_rotated_prune(pruned);
        }
    });
}

#[cfg(test)]
mod tests {
    use crate::startup::step_position;

    /// Supervised children have no `AppHandle` to look the recovery controller
    /// up with, so [`super::crash_and_recovery`] publishes it globally — and a
    /// background job can spawn the chat sidecar before the webview loads.
    #[test]
    fn the_recovery_controller_is_published_before_jobs_can_spawn_the_sidecar() {
        assert!(step_position("crash_and_recovery") < step_position("jobs_supervisor"));
    }
}
