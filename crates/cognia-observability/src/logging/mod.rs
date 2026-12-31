//! Native logging — top-level module.
//!
//! Wires `tauri-plugin-log` to a configured set of targets (stdout / webview),
//! our own log files and a fern Dispatch chain that mirrors records to the OS-native
//! platform logger (Windows EventLog / macOS OSLog / Linux journald). The
//! frontend's unified logger consumes the webview target via the
//! `log://log` event and merges those records into the in-app log panel.
//!
//! The module is organised as:
//! - `rotating_file` — the one writer of the log files, bounded while it runs
//! - `platform` — cross-platform PlatformLogger trait + per-OS impls
//! - `native_bootstrap` — bootstrap planner (Full/Fallback/Disabled) and
//!   global readiness state queryable from the frontend
//! - `commands` — six Tauri commands the frontend invokes for readiness
//!   queries, log-directory access, and platform-logging config

#[cfg(feature = "desktop-host")]
pub mod commands;
#[cfg(feature = "desktop-host")]
pub mod native_bootstrap;
#[cfg(feature = "desktop-host")]
pub mod platform;
pub mod query;
pub mod rotating_file;
pub mod tracing_setup;

#[cfg(feature = "desktop-host")]
use tauri::App;
#[cfg(feature = "desktop-host")]
use tauri_plugin_log::Builder as LogBuilder;

/// Bootstrap native logging. Plans the active targets, installs the
/// `tauri-plugin-log` plugin with the resolved targets, registers the
/// platform logger dispatch hook, and records the readiness state for
/// frontend queries.
///
/// Run unconditionally (release + debug). The bootstrap planner downgrades
/// to a `Fallback` (stdout + webview only) if the persistent log directory
/// can't be prepared or `cognia.log` doesn't open, and to `Disabled` if
/// `should_register` is false.
#[cfg(feature = "desktop-host")]
pub fn bootstrap(app: &App) -> Result<(), Box<dyn std::error::Error>> {
    let mut plan = native_bootstrap::plan_native_logging_bootstrap(true);
    let plain_log = plan.open_plain_log();

    // `LogBuilder::default()` already seeds `[Stdout, LogDir(None)]`. Using
    // `.target(...)` would append, producing duplicate stdout/file writes —
    // call `.targets(...)` (plural) so the planned set, plus the platform
    // dispatch target, fully replaces the defaults.
    let targets = plan
        .targets()
        .into_iter()
        .chain(plain_log)
        .chain(std::iter::once(platform::dispatch_target()))
        .chain(std::iter::once(
            tracing_setup::structured_log_dispatch_target(),
        ));
    let builder = LogBuilder::default()
        .level(log::LevelFilter::Info)
        // `fontdb::Database::load_system_fonts` (used by `os_list_fonts`) walks
        // every installed OS font and logs a WARN for each one it can't parse.
        // Windows ships proprietary/malformed faces like `mstmc.ttf` (Media
        // Center) that no TrueType parser accepts — the face is simply skipped,
        // so the warning is pure noise. Silence fontdb below Error.
        .level_for("fontdb", log::LevelFilter::Error)
        .targets(targets);

    if let Err(error) = app.handle().plugin(builder.build()) {
        // The `log` crate has no installed backend when `tauri-plugin-log`
        // fails to register, so write to stderr AND downgrade readiness so the
        // UI never reports Healthy/Full for a failed plugin install.
        cognia_core::stderr_log::print(&format!(
            "native_logging: failed to install tauri-plugin-log: {error}"
        ));
        plan.fall_back("plugin_install_failed", error.to_string(), &[]);
    }

    native_bootstrap::apply_native_logging_bootstrap(&plan);

    // Install the structured tracing subscriber alongside the plugin (separate
    // native subscriber; the plugin keeps ownership of the global `log` logger).
    // Non-fatal: a failure just means no `cognia-structured.log`.
    if !tracing_setup::init() {
        log::warn!("native_logging: structured tracing subscriber not installed");
    }

    Ok(())
}

const APP_LOG_DIR_NAME: &str = "Cognia";

/// Resolve the existing persistent log directory without creating it.
pub fn log_dir() -> Option<std::path::PathBuf> {
    Some(dirs::data_local_dir()?.join(APP_LOG_DIR_NAME).join("logs"))
}

#[cfg(test)]
mod tests {
    #[test]
    fn all_hosts_share_the_existing_log_directory() {
        assert_eq!(
            super::log_dir(),
            dirs::data_local_dir().map(|dir| dir.join("Cognia").join("logs"))
        );
    }
}
