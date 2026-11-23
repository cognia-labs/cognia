//! `cognia recovery` — the desktop app's startup policy, offline (ADR-0260).
//!
//! Writes `startup-policy.json` in the app's `diagnostics/recovery` directory
//! directly, under the same lock the app takes, so it works while the app is
//! closed or crash-looping. A change made while the app runs applies at its
//! next start; the tray's "Restart in Safe Mode" applies one now.

use std::path::PathBuf;

use anyhow::{bail, Context, Result};
use cognia_observability::startup_policy::{
    LaunchOverrides, PolicyActor, PolicyAuditEntry, PolicyChange, PolicyEntry, SkipReason,
    SkippedState, StartupDecision, StartupMode, StartupPolicy, StartupPolicyRequest,
    UnreadableReason,
};
use cognia_observability::recovery_runtime::{diagnostics_path, recovery_state_dir};
use cognia_observability::startup_policy_store::{
    StartupPolicyError, StartupPolicyRuntime, StartupStatus,
};
use serde_json::json;

use crate::cli::{OutputFormat, RecoveryCommand, SwitchState};
use crate::commands::diagnostic_common::emit;

/// How many audit entries `status` prints in human form.
const AUDIT_TAIL: usize = 10;

pub fn run(
    dir: Option<PathBuf>,
    expected_revision: Option<u64>,
    format: OutputFormat,
    command: RecoveryCommand,
) -> Result<()> {
    let dir = match dir {
        Some(dir) => dir,
        None => default_dir()?,
    };
    if expected_revision.is_some()
        && matches!(command, RecoveryCommand::Status | RecoveryCommand::Reset)
    {
        bail!("--expected-revision applies only to commands that change the policy");
    }
    let runtime = StartupPolicyRuntime::new(&dir);
    match command {
        RecoveryCommand::Status => {
            let status = runtime.status(None, &LaunchOverrides::default());
            emit(format, &status, &status_lines(&status))
        }
        RecoveryCommand::Reset => {
            let moved = match runtime.set_aside(now_ms()) {
                Err(StartupPolicyError::Trusted) => bail!(
                    "the startup policy is readable, so there is nothing to repair; use `cognia recovery release <plugin>` or `cognia recovery safe-boot off` to change it"
                ),
                moved => moved.context("move the startup policy aside")?,
            };
            let lines = match &moved {
                Some(path) => vec![format!(
                    "Moved the startup policy to {}. The next start holds nothing.",
                    path.display()
                )],
                None => vec!["There is no startup policy to move.".to_string()],
            };
            emit(format, &json!({ "movedTo": moved }), &lines)
        }
        command => {
            let request = request_for(command)?;
            let actor = PolicyActor::new(PolicyEntry::Cli, local_account_name(), now_ms());
            let applied = runtime
                .apply(&actor, request, expected_revision)
                .context("update the startup policy")?;
            let mut lines = Vec::new();
            if !applied.changed {
                lines.push("Nothing changed: the policy already says that.".to_string());
            }
            lines.extend(applied_lines(&applied.policy));
            emit(format, &applied.policy, &lines)
        }
    }
}

/// The desktop app's recovery directory: the same path its recovery controller
/// opens, so the CLI and the app always edit one policy file.
fn default_dir() -> Result<PathBuf> {
    let diagnostics = diagnostics_path()
        .context("could not determine the local data directory")?;
    Ok(recovery_state_dir(&diagnostics))
}

/// The policy request a mutating subcommand stands for.
fn request_for(command: RecoveryCommand) -> Result<StartupPolicyRequest> {
    Ok(match command {
        RecoveryCommand::Skip { all: true, .. } => StartupPolicyRequest::SkipUserPluginsOnce,
        RecoveryCommand::Skip {
            plugin_id: Some(plugin_id),
            ..
        } => StartupPolicyRequest::SkipPluginOnce {
            plugin_id,
            version: None,
            package_digest: None,
        },
        RecoveryCommand::Skip { .. } => bail!("name a plugin or pass --all"),
        RecoveryCommand::Quarantine { plugin_id } => StartupPolicyRequest::Quarantine {
            plugin_id,
            version: None,
            package_digest: None,
        },
        RecoveryCommand::Release { plugin_id } => StartupPolicyRequest::Release { plugin_id },
        RecoveryCommand::SafeBoot {
            state: SwitchState::On,
        } => StartupPolicyRequest::EnterSafeBoot,
        RecoveryCommand::SafeBoot {
            state: SwitchState::Off,
        } => StartupPolicyRequest::LeaveSafeBoot,
        RecoveryCommand::ResumeTasks => StartupPolicyRequest::ResumeReplays,
        RecoveryCommand::Status | RecoveryCommand::Reset => {
            unreachable!("handled before a request is built")
        }
    })
}

fn applied_lines(policy: &StartupPolicy) -> Vec<String> {
    let mut lines = vec![format!("Startup policy at revision {}.", policy.revision)];
    lines.extend(next_start_lines(
        &policy.decision("", &LaunchOverrides::default()),
    ));
    lines.extend(policy_lines(policy));
    lines.push(
        "Applies the next time Cognia starts. To apply it now, choose \"Restart in Safe Mode\" in the tray."
            .to_string(),
    );
    lines
}

pub(crate) fn status_lines(status: &StartupStatus) -> Vec<String> {
    let mut lines = Vec::new();
    if let Some(reason) = &status.unreadable {
        lines.push(format!(
            "The startup policy at {} cannot be trusted: {}.",
            status.path,
            unreadable_text(reason)
        ));
        lines.push(
            "The next start holds every user plugin and all interrupted work. Run `cognia recovery reset` to move the file aside."
                .to_string(),
        );
        return lines;
    }
    lines.extend(next_start_lines(&status.decision));
    if let Some(policy) = &status.policy {
        lines.extend(policy_lines(policy));
        let tail: Vec<&PolicyAuditEntry> = policy.audit.iter().rev().take(AUDIT_TAIL).collect();
        if !tail.is_empty() {
            lines.push("Recent changes:".to_string());
            for entry in tail {
                lines.push(format!("  {}", audit_text(entry)));
            }
        }
        lines.push(format!("Revision {} at {}.", policy.revision, status.path));
    }
    lines
}

fn next_start_lines(decision: &StartupDecision) -> Vec<String> {
    let mut lines = Vec::new();
    lines.push(format!(
        "Next start: {}.",
        match decision.mode {
            StartupMode::Normal => "normal",
            StartupMode::Safe => "safe boot",
            StartupMode::Minimal => "minimal diagnostics",
        }
    ));
    if let Some(reason) = decision.skip_user_plugins_reason {
        lines.push(format!(
            "User plugins: skipped ({}).",
            match reason {
                SkipReason::SafeBoot => "safe boot",
                SkipReason::OneShot => "once, as requested",
                SkipReason::LaunchArg => "launch argument",
                SkipReason::Minimal => "the policy cannot be trusted",
                SkipReason::KeptOff => "plugins kept off in the diagnostics shell",
            }
        ));
    }
    lines.push(format!(
        "Interrupted work: {}.",
        if decision.replays_held {
            "held until resumed"
        } else {
            "resumes at start"
        }
    ));
    lines
}

fn policy_lines(policy: &StartupPolicy) -> Vec<String> {
    let mut lines = Vec::new();
    for (id, entry) in &policy.plugins {
        let Some(hold) = &entry.hold else { continue };
        let state = match SkippedState::from(hold.state) {
            SkippedState::SkipOnce => "skipped once",
            SkippedState::PendingQuarantine => "pending quarantine (confirm or release it)",
            SkippedState::Quarantined => "quarantined",
            SkippedState::LaunchArg => "launch argument",
        };
        let version = hold
            .version
            .as_deref()
            .map(|version| format!(" at {version}"))
            .unwrap_or_default();
        lines.push(format!("  {id}{version}: {state}"));
    }
    if lines.is_empty() {
        lines.push("  No plugin is held.".to_string());
    }
    lines.insert(0, "Plugin holds:".to_string());
    lines
}

fn audit_text(entry: &PolicyAuditEntry) -> String {
    let when = chrono::DateTime::from_timestamp_millis(entry.at)
        .map(|at| at.format("%Y-%m-%d %H:%M:%S UTC").to_string())
        .unwrap_or_else(|| entry.at.to_string());
    let who = entry.actor.as_deref().unwrap_or("system");
    let what = match &entry.change {
        PolicyChange::SkipUserPluginsOnce => "skip user plugins once".to_string(),
        PolicyChange::LaunchOverride {
            disable_all,
            plugin_ids,
        } => {
            if *disable_all {
                "launched with --disable-plugins".to_string()
            } else {
                format!("launched with --disable-plugin {}", plugin_ids.join(", "))
            }
        }
        PolicyChange::SkipPluginOnce { plugin_id } => format!("skip {plugin_id} once"),
        PolicyChange::SuspectRecorded { plugin_id, state } => {
            format!("{plugin_id} was activating when a start failed ({state:?})")
        }
        PolicyChange::Quarantined { plugin_id } => format!("quarantine {plugin_id}"),
        PolicyChange::Released { plugin_id } => format!("release {plugin_id}"),
        PolicyChange::SafeBootEntered { reason } => format!("safe boot on ({reason:?})"),
        PolicyChange::SafeBootLeft => "safe boot off".to_string(),
        PolicyChange::ReplaysResumed => "resume interrupted work".to_string(),
        PolicyChange::OneShotsConsumed {
            user_plugins,
            plugin_ids,
        } => {
            let mut spent = plugin_ids.clone();
            if *user_plugins {
                spent.insert(0, "skip user plugins".to_string());
            }
            format!("start finished; spent {}", spent.join(", "))
        }
    };
    format!("{when}  {who} ({:?}): {what}", entry.entry)
}

fn unreadable_text(reason: &UnreadableReason) -> String {
    match reason {
        UnreadableReason::Io { message } => format!("it could not be read ({message})"),
        UnreadableReason::Parse { message } => format!("it is not a valid policy ({message})"),
        UnreadableReason::WrongOwner {
            file_uid,
            expected_uid,
        } => format!("it belongs to uid {file_uid}, not {expected_uid}"),
        UnreadableReason::InsecurePermissions { mode } => {
            format!("other accounts may write it (mode {mode:o})")
        }
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn local_account_name() -> Option<String> {
    std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .ok()
        .filter(|name| !name.trim().is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn status(dir: &TempDir) -> StartupStatus {
        StartupPolicyRuntime::new(dir.path()).status(None, &LaunchOverrides::default())
    }

    #[test]
    fn subcommands_map_to_one_request_each() {
        assert_eq!(
            request_for(RecoveryCommand::Skip {
                plugin_id: None,
                all: true
            })
            .unwrap(),
            StartupPolicyRequest::SkipUserPluginsOnce
        );
        assert!(matches!(
            request_for(RecoveryCommand::Skip {
                plugin_id: Some("p".into()),
                all: false
            })
            .unwrap(),
            StartupPolicyRequest::SkipPluginOnce { .. }
        ));
        assert!(request_for(RecoveryCommand::Skip {
            plugin_id: None,
            all: false
        })
        .is_err());
        assert_eq!(
            request_for(RecoveryCommand::SafeBoot {
                state: SwitchState::Off
            })
            .unwrap(),
            StartupPolicyRequest::LeaveSafeBoot
        );
    }

    #[test]
    fn commands_write_the_policy_the_app_reads() {
        let dir = TempDir::new().unwrap();
        let some = Some(dir.path().to_path_buf());
        run(
            some.clone(),
            None,
            OutputFormat::Json,
            RecoveryCommand::Quarantine {
                plugin_id: "fault".into(),
            },
        )
        .unwrap();
        run(
            some.clone(),
            Some(1),
            OutputFormat::Json,
            RecoveryCommand::SafeBoot {
                state: SwitchState::On,
            },
        )
        .unwrap();
        let read = status(&dir);
        assert_eq!(read.decision.mode, StartupMode::Safe);
        assert_eq!(read.decision.plugins[0].plugin_id, "fault");
        let entry = &read.policy.as_ref().unwrap().audit[0];
        assert_eq!(entry.entry, PolicyEntry::Cli);

        // A stale revision is refused, and a release of nothing is an error.
        assert!(run(
            some.clone(),
            Some(0),
            OutputFormat::Json,
            RecoveryCommand::ResumeTasks
        )
        .is_err());
        assert!(run(
            some,
            None,
            OutputFormat::Json,
            RecoveryCommand::Release {
                plugin_id: "nothing".into()
            }
        )
        .is_err());
    }

    #[test]
    fn status_says_what_the_next_start_holds() {
        let dir = TempDir::new().unwrap();
        let lines = status_lines(&status(&dir));
        assert!(lines.contains(&"Next start: normal.".to_string()));
        assert!(lines.iter().any(|line| line.contains("No plugin is held")));

        run(
            Some(dir.path().to_path_buf()),
            None,
            OutputFormat::Json,
            RecoveryCommand::Skip {
                plugin_id: None,
                all: true,
            },
        )
        .unwrap();
        let lines = status_lines(&status(&dir));
        assert!(lines.contains(&"User plugins: skipped (once, as requested).".to_string()));
        let policy = status(&dir).policy.unwrap();
        assert!(applied_lines(&policy)
            .contains(&"User plugins: skipped (once, as requested).".to_string()));
        assert!(lines.iter().any(|line| line.contains("skip user plugins once")));
    }

    #[test]
    fn the_default_directory_is_the_one_the_app_opens() {
        let diagnostics = diagnostics_path().expect("a data directory");
        assert_eq!(
            default_dir().unwrap(),
            recovery_state_dir(&diagnostics),
            "the CLI edits the file the recovery controller reads"
        );
        assert!(default_dir().unwrap().ends_with("Cognia/diagnostics/recovery"));
    }

    #[test]
    fn reads_and_repairs_refuse_an_expected_revision() {
        let dir = TempDir::new().unwrap();
        for command in [RecoveryCommand::Status, RecoveryCommand::Reset] {
            let error = run(
                Some(dir.path().to_path_buf()),
                Some(3),
                OutputFormat::Json,
                command,
            )
            .unwrap_err();
            assert!(error.to_string().contains("--expected-revision"));
        }
    }

    #[test]
    fn reset_refuses_a_readable_policy() {
        let dir = TempDir::new().unwrap();
        let some = Some(dir.path().to_path_buf());
        run(
            some.clone(),
            None,
            OutputFormat::Json,
            RecoveryCommand::Quarantine {
                plugin_id: "fault".into(),
            },
        )
        .unwrap();
        let error = run(some, None, OutputFormat::Json, RecoveryCommand::Reset).unwrap_err();
        assert!(error.to_string().contains("nothing to repair"));
        assert_eq!(status(&dir).decision.plugins[0].plugin_id, "fault");
    }

    #[test]
    fn an_untrusted_policy_is_explained_and_reset_moves_it_aside() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("startup-policy.json");
        std::fs::write(&path, "nope").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let lines = status_lines(&status(&dir));
        assert!(lines[0].contains("cannot be trusted"));
        assert!(lines[1].contains("cognia recovery reset"));
        run(
            Some(dir.path().to_path_buf()),
            None,
            OutputFormat::Json,
            RecoveryCommand::Reset,
        )
        .unwrap();
        assert!(!path.exists());
        assert!(status(&dir).unreadable.is_none());
    }
}
