use crate::log_query::NativeLogFile;
use crate::logging::platform::{self, sanitize_error_message, PlatformLoggingStatus};
use crate::logging::rotating_file::RotatingLogFile;
use crate::privacy::redact_text;
use chrono::Utc;
use once_cell::sync::Lazy;
use serde::Serialize;
use std::fs::{create_dir_all, remove_file, OpenOptions};
use std::path::PathBuf;
use std::sync::{Mutex, PoisonError};
use tauri_plugin_log::{Target, TargetKind};

pub use super::log_dir;
const READY_TARGETS_FULL: [&str; 3] = ["stdout", "folder", "webview"];
const READY_TARGETS_FALLBACK: [&str; 2] = ["stdout", "webview"];

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum NativeLoggingBootstrapMode {
    Full,
    Fallback,
    Disabled,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum NativeLoggingHealth {
    Healthy,
    Degraded,
    Inactive,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeLoggingFallbackReason {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeLoggingReadiness {
    pub startup_mode: NativeLoggingBootstrapMode,
    pub startup_health: NativeLoggingHealth,
    pub active_targets: Vec<String>,
    pub fallback_reason: Option<NativeLoggingFallbackReason>,
    pub platform_logging: PlatformLoggingStatus,
    pub checked_at: String,
}

impl NativeLoggingReadiness {
    fn disabled() -> Self {
        Self {
            startup_mode: NativeLoggingBootstrapMode::Disabled,
            startup_health: NativeLoggingHealth::Inactive,
            active_targets: Vec::new(),
            fallback_reason: None,
            platform_logging: platform::default_platform_logging_status(),
            checked_at: Utc::now().to_rfc3339(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeLoggingBootstrapPlan {
    pub mode: NativeLoggingBootstrapMode,
    pub health: NativeLoggingHealth,
    pub active_targets: Vec<String>,
    pub log_dir: Option<PathBuf>,
    pub fallback_reason: Option<NativeLoggingFallbackReason>,
    pub platform_logging: PlatformLoggingStatus,
    pub checked_at: String,
}

impl NativeLoggingBootstrapPlan {
    /// The planned targets that are not files.
    pub fn targets(&self) -> Vec<Target> {
        self.active_targets
            .iter()
            .filter_map(|target| match target.as_str() {
                "stdout" => Some(stdout_target()),
                "webview" => Some(Target::new(TargetKind::Webview)),
                _ => None,
            })
            .collect()
    }

    /// The target that writes `cognia.log`, or none when the plan has no log
    /// directory or the file does not open. The plan then says so.
    ///
    /// The plugin's own file target is not used: while a write fails it keeps
    /// every line in memory, and it cannot limit how many archives it leaves.
    pub fn open_plain_log(&mut self) -> Option<Target> {
        let dir = self.log_dir.as_deref()?;
        match RotatingLogFile::open(dir, NativeLogFile::Plain) {
            Ok(file) => Some(Target::new(TargetKind::Dispatch(plain_log_dispatch(file)))),
            Err(error) => {
                self.log_dir = None;
                self.fall_back(
                    "persistent_target_unavailable",
                    format!("unable_to_open_log_file:{error}"),
                    &READY_TARGETS_FALLBACK,
                );
                None
            }
        }
    }

    /// Record that logging works, but not as planned.
    pub fn fall_back(&mut self, code: &str, message: String, active_targets: &[&str]) {
        self.mode = NativeLoggingBootstrapMode::Fallback;
        self.health = NativeLoggingHealth::Degraded;
        self.active_targets = active_targets
            .iter()
            .map(|target| target.to_string())
            .collect();
        self.fallback_reason = Some(NativeLoggingFallbackReason {
            code: code.to_string(),
            message: sanitize_error_message(message),
        });
    }

    pub fn to_readiness(&self) -> NativeLoggingReadiness {
        NativeLoggingReadiness {
            startup_mode: self.mode,
            startup_health: self.health,
            active_targets: self.active_targets.clone(),
            fallback_reason: self.fallback_reason.clone(),
            platform_logging: self.platform_logging.clone(),
            checked_at: self.checked_at.clone(),
        }
    }
}

/// Each record arrives as the finished line, `[date][time][target][LEVEL] text`.
fn plain_log_dispatch(file: RotatingLogFile) -> fern::Dispatch {
    let file = Mutex::new(file);
    fern::Dispatch::new().chain(fern::Output::call(move |record| {
        let mut line = redact_plain_line(&record.args().to_string(), record.target());
        line.push('\n');
        file.lock()
            .unwrap_or_else(PoisonError::into_inner)
            .write(&line);
    }))
}

/// Redact a line without touching the brackets of its header, which the log
/// readers split it by. The replacement tokens have brackets of their own.
fn redact_plain_line(line: &str, target: &str) -> String {
    match line.split_once(&format!("[{target}][")) {
        Some((time, rest)) => format!(
            "{time}[{}][{}",
            redact_text(target).replace(['[', ']'], ""),
            redact_text(rest)
        ),
        None => redact_text(line),
    }
}

/// fern panics when a line can be written neither to stdout nor to stderr. That
/// is how an app started from a terminal is left once the terminal is gone.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn stdout_dispatch() -> fern::Dispatch {
    use std::io::Write;
    fern::Dispatch::new().chain(fern::Output::call(|record| {
        let _ = writeln!(std::io::stdout(), "{}", record.args());
    }))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn stdout_target() -> Target {
    Target::new(TargetKind::Dispatch(stdout_dispatch()))
}

/// The plugin writes to the log of the system here.
#[cfg(any(target_os = "android", target_os = "ios"))]
fn stdout_target() -> Target {
    Target::new(TargetKind::Stdout)
}

static NATIVE_LOGGING_READINESS: Lazy<Mutex<NativeLoggingReadiness>> =
    Lazy::new(|| Mutex::new(NativeLoggingReadiness::disabled()));

pub fn plan_native_logging_bootstrap(should_register: bool) -> NativeLoggingBootstrapPlan {
    plan_native_logging_bootstrap_with(
        should_register,
        prepare_persistent_log_target,
        platform::bootstrap_platform_logging,
    )
}

pub fn apply_native_logging_bootstrap(plan: &NativeLoggingBootstrapPlan) {
    set_native_logging_readiness(plan.to_readiness());
}

pub fn get_native_logging_readiness() -> NativeLoggingReadiness {
    NATIVE_LOGGING_READINESS
        .lock()
        .map(|state| state.clone())
        .unwrap_or_else(|_| NativeLoggingReadiness::disabled())
}

fn set_native_logging_readiness(next: NativeLoggingReadiness) {
    if let Ok(mut state) = NATIVE_LOGGING_READINESS.lock() {
        *state = next;
    }
}

fn prepare_persistent_log_target() -> Result<PathBuf, String> {
    let log_dir = log_dir().ok_or_else(|| "unable_to_resolve_local_data_dir".to_string())?;
    create_dir_all(&log_dir).map_err(|error| {
        format!(
            "unable_to_prepare_log_dir:{}",
            sanitize_error_message(error.to_string())
        )
    })?;

    let probe_file = log_dir.join(".native-logging-probe");
    OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&probe_file)
        .map_err(|error| {
            format!(
                "unable_to_probe_log_dir:{}",
                sanitize_error_message(error.to_string())
            )
        })?;
    let _ = remove_file(probe_file);

    Ok(log_dir)
}

fn plan_native_logging_bootstrap_with<F, G>(
    should_register: bool,
    prepare_persistent_target: F,
    bootstrap_platform_logging: G,
) -> NativeLoggingBootstrapPlan
where
    F: FnOnce() -> Result<PathBuf, String>,
    G: FnOnce() -> PlatformLoggingStatus,
{
    let checked_at = Utc::now().to_rfc3339();
    let platform_logging = bootstrap_platform_logging();
    if !should_register {
        return NativeLoggingBootstrapPlan {
            mode: NativeLoggingBootstrapMode::Disabled,
            health: NativeLoggingHealth::Inactive,
            active_targets: Vec::new(),
            log_dir: None,
            fallback_reason: None,
            platform_logging,
            checked_at,
        };
    }

    match prepare_persistent_target() {
        Ok(dir) => NativeLoggingBootstrapPlan {
            mode: NativeLoggingBootstrapMode::Full,
            health: NativeLoggingHealth::Healthy,
            active_targets: READY_TARGETS_FULL
                .iter()
                .map(|target| target.to_string())
                .collect(),
            log_dir: Some(dir),
            fallback_reason: None,
            platform_logging,
            checked_at,
        },
        Err(message) => NativeLoggingBootstrapPlan {
            mode: NativeLoggingBootstrapMode::Fallback,
            health: NativeLoggingHealth::Degraded,
            active_targets: READY_TARGETS_FALLBACK
                .iter()
                .map(|target| target.to_string())
                .collect(),
            log_dir: None,
            fallback_reason: Some(NativeLoggingFallbackReason {
                code: "persistent_target_unavailable".to_string(),
                message: sanitize_error_message(message),
            }),
            platform_logging,
            checked_at,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn platform_status() -> PlatformLoggingStatus {
        platform::default_platform_logging_status()
    }

    fn expected_targets(targets: &[&str]) -> Vec<String> {
        targets.iter().map(|target| target.to_string()).collect()
    }

    #[test]
    fn disabled_plan_does_not_prepare_persistent_target() {
        let plan = plan_native_logging_bootstrap_with(
            false,
            || panic!("persistent target must not be prepared when disabled"),
            platform_status,
        );

        assert_eq!(plan.mode, NativeLoggingBootstrapMode::Disabled);
        assert_eq!(plan.health, NativeLoggingHealth::Inactive);
        assert!(plan.active_targets.is_empty());
        assert!(plan.fallback_reason.is_none());
        assert_eq!(plan.platform_logging, platform_status());
    }

    #[test]
    fn successful_persistent_target_enables_full_target_set() {
        let plan = plan_native_logging_bootstrap_with(
            true,
            || Ok(PathBuf::from("C:/logs/Cognia")),
            platform_status,
        );

        assert_eq!(plan.mode, NativeLoggingBootstrapMode::Full);
        assert_eq!(plan.health, NativeLoggingHealth::Healthy);
        assert_eq!(plan.active_targets, expected_targets(&READY_TARGETS_FULL));
        assert_eq!(plan.log_dir, Some(PathBuf::from("C:/logs/Cognia")));
        assert!(plan.fallback_reason.is_none());
        assert_eq!(
            plan.targets().len(),
            2,
            "stdout and webview; the file is opened apart"
        );
    }

    fn planned_in(dir: &std::path::Path) -> NativeLoggingBootstrapPlan {
        plan_native_logging_bootstrap_with(true, || Ok(dir.to_path_buf()), platform_status)
    }

    /// Log through `dispatch` the way the plugin does, formatted line first.
    fn log_through(dispatch: fern::Dispatch, target: &'static str, message: &str) {
        let (_, logger) = fern::Dispatch::new()
            .format(|out, message, record| {
                out.finish(format_args!(
                    "[2026-12-31][10:20:30][{}][{}] {message}",
                    record.target(),
                    record.level()
                ))
            })
            .chain(dispatch)
            .into_log();
        logger.log(
            &log::Record::builder()
                .level(log::Level::Info)
                .target(target)
                .args(format_args!("{message}"))
                .build(),
        );
    }

    #[test]
    fn plain_records_keep_their_file_and_format_and_lose_their_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let mut plan = planned_in(dir.path());
        assert!(plan.open_plain_log().is_some());
        assert_eq!(plan.mode, NativeLoggingBootstrapMode::Full);

        let log = |target, message: &str| {
            let file = RotatingLogFile::open(dir.path(), NativeLogFile::Plain).unwrap();
            log_through(plain_log_dispatch(file), target, message);
        };
        log("cognia::jobs", "started for user@example.com");
        log(
            "webview::run@tauri.localhost/a.js:1",
            "Bearer secretToken12345",
        );

        assert_eq!(
            std::fs::read_to_string(dir.path().join("cognia.log")).unwrap(),
            "[2026-12-31][10:20:30][cognia::jobs][INFO] started for [REDACTED_EMAIL]\n\
             [2026-12-31][10:20:30][webview::REDACTED_EMAIL/a.js:1][INFO] [REDACTED]\n"
        );
        let read = crate::log_query::query_log_dir(
            dir.path(),
            &crate::log_query::NativeLogQuery {
                file: NativeLogFile::Plain,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(read.entries.len(), 2);
        assert_eq!(read.entries[1].target, "cognia::jobs");
        assert_eq!(read.entries[1].message, "started for [REDACTED_EMAIL]");
    }

    #[test]
    fn a_plain_log_that_does_not_open_degrades_the_plan_and_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("cognia.log")).unwrap();
        let mut plan = planned_in(dir.path());

        assert!(plan.open_plain_log().is_none());

        assert_eq!(plan.mode, NativeLoggingBootstrapMode::Fallback);
        assert_eq!(plan.health, NativeLoggingHealth::Degraded);
        assert_eq!(
            plan.active_targets,
            expected_targets(&READY_TARGETS_FALLBACK)
        );
        assert_eq!(plan.targets().len(), 2);
        let reason = plan.fallback_reason.expect("fallback reason");
        assert_eq!(reason.code, "persistent_target_unavailable");
        assert!(reason.message.starts_with("unable_to_open_log_file:"));
    }

    /// Runs in a copy of this test binary, whose output nobody else needs.
    #[cfg(unix)]
    #[test]
    fn a_record_does_not_panic_when_stdout_and_stderr_are_gone() {
        use std::os::fd::AsRawFd;
        const CHILD: &str = "COGNIA_NATIVE_LOGGING_CHILD";

        if std::env::var_os(CHILD).is_some() {
            let (reader, writer) = std::io::pipe().unwrap();
            drop(reader);
            // SAFETY: these replace the descriptors of this child process only.
            let saved = unsafe { libc::dup(1) };
            unsafe { libc::dup2(writer.as_raw_fd(), 1) };
            unsafe { libc::dup2(writer.as_raw_fd(), 2) };
            let logged = std::panic::catch_unwind(|| {
                log_through(stdout_dispatch(), "cognia", "nobody reads this");
            });
            // The test harness still has to print its verdict.
            unsafe { libc::dup2(saved, 1) };
            assert!(logged.is_ok());
            return;
        }
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "logging::native_bootstrap::tests::a_record_does_not_panic_when_stdout_and_stderr_are_gone",
                "--test-threads=1",
            ])
            .env(CHILD, "1")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(status.success());
    }

    #[test]
    fn persistent_target_failure_uses_fallback_targets_and_sanitized_reason() {
        let noisy = format!("{}\n\t{}", "disk denied ".repeat(80), "tail");
        let plan = plan_native_logging_bootstrap_with(true, || Err(noisy.clone()), platform_status);

        assert_eq!(plan.mode, NativeLoggingBootstrapMode::Fallback);
        assert_eq!(plan.health, NativeLoggingHealth::Degraded);
        assert_eq!(
            plan.active_targets,
            expected_targets(&READY_TARGETS_FALLBACK)
        );
        let reason = plan.fallback_reason.expect("fallback reason");
        assert_eq!(reason.code, "persistent_target_unavailable");
        assert!(!reason.message.contains('\n'));
        assert!(!reason.message.contains('\t'));
        assert!(reason.message.len() <= 256);
        assert_ne!(reason.message, noisy);
    }

    #[test]
    fn readiness_projection_preserves_planned_state() {
        let plan = NativeLoggingBootstrapPlan {
            mode: NativeLoggingBootstrapMode::Fallback,
            health: NativeLoggingHealth::Degraded,
            active_targets: vec!["stdout".to_string(), "webview".to_string()],
            log_dir: None,
            fallback_reason: Some(NativeLoggingFallbackReason {
                code: "persistent_target_unavailable".to_string(),
                message: "disk denied".to_string(),
            }),
            platform_logging: platform_status(),
            checked_at: "2026-04-06T12:00:00Z".to_string(),
        };

        let readiness = plan.to_readiness();

        assert_eq!(readiness.startup_mode, plan.mode);
        assert_eq!(readiness.startup_health, plan.health);
        assert_eq!(readiness.active_targets, plan.active_targets);
        assert_eq!(readiness.fallback_reason, plan.fallback_reason);
        assert_eq!(readiness.platform_logging, plan.platform_logging);
        assert_eq!(readiness.checked_at, plan.checked_at);
    }
}
