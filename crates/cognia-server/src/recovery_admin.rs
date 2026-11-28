//! `cognia-server recovery` and the server's recovery socket (ADR-0260 §7).
//!
//! The command writes `<data>/diagnostics/recovery/startup-policy.json` itself,
//! under the lock the server takes, so every change works while the server is
//! stopped or crash-looping. When the server runs, the command then tells it
//! over `<data>/recovery.sock` (mode 0600): the server rereads the policy,
//! opens the running brain's boot replay gate when the policy no longer holds
//! interrupted work, respawns the brain when asked, and answers with the
//! revision it read and the brain generation now running.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use clap::Subcommand;
use cognia_host_service::recovery_socket::{
    self, BrainParkReason, BrainRecoveryStatus, RecoveryRequest, RecoveryResponse,
};
use cognia_observability::recovery_runtime::headless_recovery_dir;
use cognia_observability::startup_policy::{
    LaunchOverrides, PolicyActor, PolicyEntry, StartupPolicyRequest,
};
use cognia_observability::startup_policy_store::{StartupPolicyError, StartupPolicyRuntime};
use cognia_observability::startup_policy_text::{next_start_lines, policy_lines, status_lines};

use crate::brain::BrainSupervisor;

/// How this command names itself in the repair hints it prints.
const COMMAND: &str = "cognia-server recovery";

/// How long the command waits for the running server. A restart waits for
/// the next brain to spawn, which the server bounds at 30 s.
const SOCKET_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Debug, Clone, PartialEq, Eq, Subcommand)]
pub enum RecoveryCommand {
    /// What the next brain start holds, every plugin hold, recent changes,
    /// and, when the server runs, what its brain is doing now.
    Status,
    /// Turn safe boot on or off. Safe boot skips every user plugin and holds
    /// interrupted work until it is turned off.
    SafeBoot {
        #[arg(value_enum)]
        state: SwitchState,
    },
    /// Skip a plugin on every start until it is released.
    Quarantine { plugin_id: String },
    /// Release a plugin the policy holds.
    Release { plugin_id: String },
    /// Resume interrupted work the policy holds, now when the server runs.
    ResumeTasks,
    /// Respawn the running server's brain now (also after it was parked).
    RestartBrain,
    /// Move a startup policy that cannot be trusted aside.
    Reset,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum SwitchState {
    On,
    Off,
}

/// What the command printed, for both output forms.
#[derive(Debug, Clone, PartialEq)]
pub struct Report {
    pub json: serde_json::Value,
    pub lines: Vec<String>,
}

/// Run one `cognia-server recovery` command against the server at `data_dir`.
pub async fn run(
    data_dir: &Path,
    expected_revision: Option<u64>,
    command: RecoveryCommand,
) -> Result<Report, String> {
    let runtime = StartupPolicyRuntime::new(headless_recovery_dir(data_dir));
    let socket = recovery_socket::socket_path(data_dir);
    let ask = |request: RecoveryRequest| {
        let socket = socket.clone();
        async move { recovery_socket::call(&socket, &request, SOCKET_TIMEOUT).await }
    };
    if expected_revision.is_some()
        && matches!(
            command,
            RecoveryCommand::Status | RecoveryCommand::Reset | RecoveryCommand::RestartBrain
        )
    {
        return Err("--expected-revision applies only to commands that change the policy".into());
    }
    match command {
        RecoveryCommand::Status => {
            let status = runtime.status(None, &LaunchOverrides::default());
            let mut lines = status_lines(&status, COMMAND);
            let live = match ask(RecoveryRequest::Status).await? {
                Some(RecoveryResponse::Status(brain)) => {
                    lines.extend(brain_lines(&brain));
                    Some(brain)
                }
                Some(RecoveryResponse::Refused { error }) => {
                    lines.push(format!("The server answered: {error}."));
                    None
                }
                Some(RecoveryResponse::Reloaded { .. }) => None,
                None => {
                    lines.push("The server is not running.".to_string());
                    None
                }
            };
            let json = serde_json::json!({ "policy": status, "brain": live });
            Ok(Report { json, lines })
        }
        RecoveryCommand::RestartBrain => {
            match ask(RecoveryRequest::Reload {
                restart_brain: true,
            })
            .await?
            {
                Some(RecoveryResponse::Reloaded {
                    revision,
                    brain_generation,
                }) => Ok(Report {
                    json: serde_json::json!({ "revision": revision, "brainGeneration": brain_generation }),
                    lines: vec![format!(
                        "Restarted the brain (generation {brain_generation}) under the startup policy at revision {revision}."
                    )],
                }),
                Some(RecoveryResponse::Refused { error }) => Err(error),
                Some(RecoveryResponse::Status(_)) => Err("the server answered something else".into()),
                None => Err("the server is not running; start it and its brain starts under the current policy".into()),
            }
        }
        RecoveryCommand::Reset => {
            let moved = match runtime.set_aside(now_ms()) {
                Err(StartupPolicyError::Trusted) => {
                    return Err(format!(
                        "the startup policy is readable, so there is nothing to repair; use `{COMMAND} release <plugin>` or `{COMMAND} safe-boot off` to change it"
                    ))
                }
                moved => moved.map_err(|error| format!("move the startup policy aside: {error}"))?,
            };
            let lines = match &moved {
                Some(path) => vec![format!(
                    "Moved the startup policy to {}. The next brain start holds nothing.",
                    path.display()
                )],
                None => vec!["There is no startup policy to move.".to_string()],
            };
            Ok(Report {
                json: serde_json::json!({ "movedTo": moved }),
                lines,
            })
        }
        command => {
            let request = request_for(&command);
            // A change made while the server runs reaches it through the
            // socket, so the audit says so.
            let running = matches!(
                ask(RecoveryRequest::Status).await?,
                Some(RecoveryResponse::Status(_))
            );
            let entry = if running {
                PolicyEntry::Socket
            } else {
                PolicyEntry::Cli
            };
            let actor = PolicyActor::new(entry, local_account_name(), now_ms());
            let applied = runtime
                .apply(&actor, request, expected_revision)
                .map_err(|error| format!("update the startup policy: {error}"))?;
            let mut lines = Vec::new();
            if !applied.changed {
                lines.push("Nothing changed: the policy already says that.".to_string());
            }
            lines.push(format!(
                "Startup policy at revision {}.",
                applied.policy.revision
            ));
            lines.extend(next_start_lines(
                &applied.policy.decision("", &LaunchOverrides::default()),
            ));
            lines.extend(policy_lines(&applied.policy));
            let reloaded = if running {
                ask(RecoveryRequest::Reload {
                    restart_brain: false,
                })
                .await?
            } else {
                None
            };
            match (&command, reloaded) {
                (RecoveryCommand::ResumeTasks, Some(RecoveryResponse::Reloaded { .. })) => {
                    lines.push("The running brain resumes its interrupted work now.".to_string())
                }
                (_, Some(RecoveryResponse::Reloaded { .. })) => lines.push(format!(
                    "Applies at the next brain start. To apply it now, run `{COMMAND} restart-brain`."
                )),
                (_, Some(RecoveryResponse::Refused { error })) => {
                    lines.push(format!("The running server did not reread the policy: {error}."))
                }
                _ => lines.push(
                    "The server is not running; this applies when it starts.".to_string(),
                ),
            }
            Ok(Report {
                json: serde_json::to_value(&applied.policy).unwrap_or_default(),
                lines,
            })
        }
    }
}

fn request_for(command: &RecoveryCommand) -> StartupPolicyRequest {
    match command {
        RecoveryCommand::SafeBoot {
            state: SwitchState::On,
        } => StartupPolicyRequest::EnterSafeBoot,
        RecoveryCommand::SafeBoot {
            state: SwitchState::Off,
        } => StartupPolicyRequest::LeaveSafeBoot,
        RecoveryCommand::Quarantine { plugin_id } => StartupPolicyRequest::Quarantine {
            plugin_id: plugin_id.clone(),
            version: None,
            package_digest: None,
        },
        RecoveryCommand::Release { plugin_id } => StartupPolicyRequest::Release {
            plugin_id: plugin_id.clone(),
        },
        RecoveryCommand::ResumeTasks => StartupPolicyRequest::ResumeReplays,
        RecoveryCommand::Status | RecoveryCommand::RestartBrain | RecoveryCommand::Reset => {
            unreachable!("handled before a request is built")
        }
    }
}

/// What the running brain is doing, for `status`.
fn brain_lines(brain: &BrainRecoveryStatus) -> Vec<String> {
    let state = match (brain.parked, brain.running, brain.ready) {
        (Some(BrainParkReason::SafeBootFailed), _, _) => format!(
            "parked: it failed in safe boot too; run `{COMMAND} restart-brain` to try again"
        ),
        (Some(BrainParkReason::Refused), _, _) => {
            "parked: the server refused this brain build; update the host".to_string()
        }
        (None, true, true) => "running".to_string(),
        (None, true, false) => "starting".to_string(),
        (None, false, _) => "not running (respawning)".to_string(),
    };
    let mut lines = vec![format!("Brain: generation {}, {state}.", brain.generation)];
    if brain.replays_held {
        lines.push(format!(
            "Interrupted work held by this start: {} item(s).",
            brain.held_replays
        ));
    }
    if brain.unhealthy_starts > 0 {
        lines.push(format!(
            "Unhealthy brain starts in the last ten minutes: {}.",
            brain.unhealthy_starts
        ));
    }
    lines
}

/// Answer one socket request for the running server. `supervisor` is `None`
/// on a server that runs without a brain.
pub async fn handle(
    supervisor: Option<Arc<BrainSupervisor>>,
    runtime: StartupPolicyRuntime,
    request: RecoveryRequest,
) -> RecoveryResponse {
    match request {
        RecoveryRequest::Status => match supervisor {
            Some(supervisor) => RecoveryResponse::Status(supervisor.recovery_status()),
            None => RecoveryResponse::Refused {
                error: "this server runs without a brain".into(),
            },
        },
        RecoveryRequest::Reload { restart_brain } => {
            let revision = runtime
                .status(None, &LaunchOverrides::default())
                .decision
                .revision;
            let Some(supervisor) = supervisor else {
                return RecoveryResponse::Refused {
                    error: "this server runs without a brain".into(),
                };
            };
            // The command wrote the policy from its own process, so this
            // one's observer never heard it: tell paired clients now. A
            // release already told them.
            if !supervisor.release_replays() {
                supervisor.startup_changed();
            }
            let brain_generation = if restart_brain {
                match supervisor.restart_now().await {
                    Ok(generation) => generation,
                    Err(error) => return RecoveryResponse::Refused { error },
                }
            } else {
                supervisor.recovery_status().generation
            };
            RecoveryResponse::Reloaded {
                revision,
                brain_generation,
            }
        }
    }
}

/// The server's recovery socket while it runs; dropping it stops answering
/// and removes the socket file.
pub struct RecoverySocket {
    #[cfg(unix)]
    stop: Option<tokio::sync::oneshot::Sender<()>>,
    #[cfg(unix)]
    path: std::path::PathBuf,
}

impl Drop for RecoverySocket {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            if let Some(stop) = self.stop.take() {
                let _ = stop.send(());
            }
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Listen on `<data_dir>/recovery.sock` for `cognia-server recovery`.
/// `None` (logged) when the socket cannot be bound or the platform has none;
/// the command's file writes still apply at the next brain start.
pub async fn serve(
    data_dir: &Path,
    supervisor: Option<Arc<BrainSupervisor>>,
) -> Option<RecoverySocket> {
    #[cfg(unix)]
    {
        let path = recovery_socket::socket_path(data_dir);
        let listener = match recovery_socket::bind(&path).await {
            Ok(listener) => listener,
            Err(error) => {
                log::warn!("recovery socket unavailable: {error}");
                return None;
            }
        };
        let runtime = StartupPolicyRuntime::new(headless_recovery_dir(data_dir));
        let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(recovery_socket::serve(
            listener,
            move |request| handle(supervisor.clone(), runtime.clone(), request),
            async {
                let _ = stop_rx.await;
            },
        ));
        log::info!("recovery socket listening at {}", path.display());
        Some(RecoverySocket {
            stop: Some(stop_tx),
            path,
        })
    }
    #[cfg(not(unix))]
    {
        let _ = (data_dir, supervisor);
        log::info!("this platform has no recovery socket; `cognia-server recovery` writes apply at the next start");
        None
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
    use cognia_observability::startup_policy::StartupMode;

    fn runtime(dir: &Path) -> StartupPolicyRuntime {
        StartupPolicyRuntime::new(headless_recovery_dir(dir))
    }

    #[tokio::test]
    async fn changes_write_the_policy_the_server_reads_while_it_is_stopped() {
        let tmp = tempfile::tempdir().unwrap();
        let report = run(
            tmp.path(),
            None,
            RecoveryCommand::Quarantine {
                plugin_id: "fault".into(),
            },
        )
        .await
        .unwrap();
        assert!(report
            .lines
            .contains(&"The server is not running; this applies when it starts.".to_string()));
        run(
            tmp.path(),
            Some(1),
            RecoveryCommand::SafeBoot {
                state: SwitchState::On,
            },
        )
        .await
        .unwrap();
        let status = runtime(tmp.path()).status(None, &LaunchOverrides::default());
        assert_eq!(status.decision.mode, StartupMode::Safe);
        assert_eq!(status.decision.plugins[0].plugin_id, "fault");
        let policy = status.policy.unwrap();
        assert_eq!(
            policy.audit[0].entry,
            PolicyEntry::Cli,
            "no server answered"
        );
        assert!(status
            .path
            .ends_with("diagnostics/recovery/startup-policy.json"));

        // A stale revision is refused; so is a release of nothing.
        assert!(run(tmp.path(), Some(0), RecoveryCommand::ResumeTasks)
            .await
            .is_err());
        assert!(run(
            tmp.path(),
            None,
            RecoveryCommand::Release {
                plugin_id: "nothing".into()
            }
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn status_says_the_server_is_not_running_and_restart_needs_it() {
        let tmp = tempfile::tempdir().unwrap();
        let report = run(tmp.path(), None, RecoveryCommand::Status)
            .await
            .unwrap();
        assert!(report.lines.contains(&"Next start: normal.".to_string()));
        assert_eq!(report.lines.last().unwrap(), "The server is not running.");
        assert_eq!(report.json["brain"], serde_json::Value::Null);
        let error = run(tmp.path(), None, RecoveryCommand::RestartBrain)
            .await
            .unwrap_err();
        assert!(error.contains("not running"), "{error}");
        assert!(run(tmp.path(), Some(2), RecoveryCommand::Status)
            .await
            .unwrap_err()
            .contains("--expected-revision"));
    }

    #[tokio::test]
    async fn reset_refuses_a_readable_policy_and_moves_an_untrusted_one() {
        let tmp = tempfile::tempdir().unwrap();
        run(
            tmp.path(),
            None,
            RecoveryCommand::Quarantine {
                plugin_id: "fault".into(),
            },
        )
        .await
        .unwrap();
        assert!(run(tmp.path(), None, RecoveryCommand::Reset)
            .await
            .unwrap_err()
            .contains("nothing to repair"));
        let path = headless_recovery_dir(tmp.path()).join("startup-policy.json");
        std::fs::write(&path, "nope").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let status = run(tmp.path(), None, RecoveryCommand::Status)
            .await
            .unwrap();
        assert!(status.lines[1].contains("`cognia-server recovery reset`"));
        run(tmp.path(), None, RecoveryCommand::Reset).await.unwrap();
        assert!(!path.exists());
    }

    #[test]
    fn a_parked_brain_says_why_and_what_to_run() {
        let lines = brain_lines(&BrainRecoveryStatus {
            generation: 4,
            running: false,
            ready: false,
            parked: Some(BrainParkReason::SafeBootFailed),
            decision: None,
            replays_held: true,
            held_replays: 3,
            unhealthy_starts: 3,
        });
        assert!(lines[0].contains("generation 4, parked: it failed in safe boot too"));
        assert!(lines[0].contains("`cognia-server recovery restart-brain`"));
        assert!(lines.contains(&"Interrupted work held by this start: 3 item(s).".to_string()));
        assert!(lines.contains(&"Unhealthy brain starts in the last ten minutes: 3.".to_string()));
    }

    #[tokio::test]
    async fn a_reload_tells_paired_clients_what_the_command_changed() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let tmp = tempfile::tempdir().unwrap();
        let mut config = crate::brain::tests::test_config(
            tmp.path().join("missing-brain.mjs"),
            std::time::Duration::from_millis(100),
        );
        config.recovery_dir = Some(headless_recovery_dir(tmp.path()));
        let supervisor = BrainSupervisor::new(config, crate::brain::tests::test_state());
        let heard = Arc::new(AtomicUsize::new(0));
        supervisor.startup_policy().unwrap().observe(Arc::new({
            let heard = Arc::clone(&heard);
            move || {
                heard.fetch_add(1, Ordering::SeqCst);
            }
        }));

        // `cognia-server recovery` writes from its own process.
        let actor = PolicyActor::new(PolicyEntry::Socket, None, now_ms());
        runtime(tmp.path())
            .apply(&actor, StartupPolicyRequest::EnterSafeBoot, None)
            .unwrap();
        assert_eq!(heard.load(Ordering::SeqCst), 0, "another process wrote it");

        let response = handle(
            Some(supervisor),
            runtime(tmp.path()),
            RecoveryRequest::Reload {
                restart_brain: false,
            },
        )
        .await;
        assert!(matches!(
            response,
            RecoveryResponse::Reloaded { revision: 1, .. }
        ));
        assert_eq!(heard.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_server_without_a_brain_refuses_what_needs_one() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(matches!(
            handle(None, runtime(tmp.path()), RecoveryRequest::Status).await,
            RecoveryResponse::Refused { .. }
        ));
        assert!(matches!(
            handle(
                None,
                runtime(tmp.path()),
                RecoveryRequest::Reload {
                    restart_brain: true
                }
            )
            .await,
            RecoveryResponse::Refused { .. }
        ));
    }
}
