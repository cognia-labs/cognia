//! Human-readable text for the startup policy (ADR-0260 §7).
//!
//! The desktop's `cognia recovery` and the headless `cognia-server recovery`
//! print the same status, so the words live here once. Each CLI names itself
//! through `command`, so the repair hint it prints is one the reader can run.

use crate::startup_policy::{
    PolicyAuditEntry, PolicyChange, SkipReason, SkippedState, StartupDecision, StartupMode,
    StartupPolicy, UnreadableReason,
};
use crate::startup_policy_store::StartupStatus;

/// How many audit entries `status` prints.
pub const AUDIT_TAIL: usize = 10;

/// What a status reader shows: why the policy cannot be trusted, or what the
/// next start holds, every plugin hold and the latest changes. `command` is
/// the CLI that prints it (`cognia recovery`, `cognia-server recovery`).
pub fn status_lines(status: &StartupStatus, command: &str) -> Vec<String> {
    let mut lines = Vec::new();
    if let Some(reason) = &status.unreadable {
        lines.push(format!(
            "The startup policy at {} cannot be trusted: {}.",
            status.path,
            unreadable_text(reason)
        ));
        lines.push(format!(
            "The next start holds every user plugin and all interrupted work. Run `{command} reset` to move the file aside."
        ));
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

/// What the next start does, from its decision.
pub fn next_start_lines(decision: &StartupDecision) -> Vec<String> {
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

/// Every plugin the policy holds, one per line.
pub fn policy_lines(policy: &StartupPolicy) -> Vec<String> {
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

/// One audit entry: when, who, through which entry, and what changed.
pub fn audit_text(entry: &PolicyAuditEntry) -> String {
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

/// Why a policy file cannot be trusted, as a clause.
pub fn unreadable_text(reason: &UnreadableReason) -> String {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::startup_policy::{LaunchOverrides, PolicyActor, PolicyEntry, StartupPolicyRequest};
    use crate::startup_policy_store::StartupPolicyRuntime;
    use tempfile::TempDir;

    const T0: i64 = 1_790_000_000_000;

    fn status(dir: &TempDir) -> StartupStatus {
        StartupPolicyRuntime::new(dir.path()).status(None, &LaunchOverrides::default())
    }

    #[test]
    fn status_says_what_the_next_start_holds_and_what_changed() {
        let dir = TempDir::new().unwrap();
        let lines = status_lines(&status(&dir), "cognia recovery");
        assert!(lines.contains(&"Next start: normal.".to_string()));
        assert!(lines.contains(&"Interrupted work: resumes at start.".to_string()));
        assert!(lines.iter().any(|line| line.contains("No plugin is held")));

        let runtime = StartupPolicyRuntime::new(dir.path());
        let actor = PolicyActor::new(PolicyEntry::Socket, Some("svc".into()), T0);
        runtime
            .apply(
                &actor,
                StartupPolicyRequest::Quarantine {
                    plugin_id: "fault".into(),
                    version: None,
                    package_digest: None,
                },
                None,
            )
            .unwrap();
        runtime
            .apply(&actor, StartupPolicyRequest::EnterSafeBoot, None)
            .unwrap();
        let lines = status_lines(&status(&dir), "cognia-server recovery");
        assert!(lines.contains(&"Next start: safe boot.".to_string()));
        assert!(lines.contains(&"User plugins: skipped (safe boot).".to_string()));
        assert!(lines.contains(&"Interrupted work: held until resumed.".to_string()));
        assert!(lines.contains(&"  fault: quarantined".to_string()));
        assert!(lines
            .iter()
            .any(|line| line.contains("svc (Socket): safe boot on (Operator)")));
        assert!(lines.last().unwrap().starts_with("Revision 2 at "));
    }

    #[test]
    fn an_untrusted_policy_names_the_reset_of_the_cli_that_printed_it() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("startup-policy.json");
        std::fs::write(&path, "nope").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let lines = status_lines(&status(&dir), "cognia-server recovery");
        assert!(lines[0].contains("cannot be trusted"));
        assert!(lines[0].contains("not a valid policy"));
        assert!(lines[1].contains("`cognia-server recovery reset`"));
        assert_eq!(lines.len(), 2);
    }

    #[test]
    fn unreadable_reasons_read_as_clauses() {
        assert_eq!(
            unreadable_text(&UnreadableReason::InsecurePermissions { mode: 0o666 }),
            "other accounts may write it (mode 666)"
        );
        assert_eq!(
            unreadable_text(&UnreadableReason::WrongOwner {
                file_uid: 0,
                expected_uid: 501
            }),
            "it belongs to uid 0, not 501"
        );
    }
}
