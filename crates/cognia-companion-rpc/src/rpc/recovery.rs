//! The Host's start, read by its paired clients (ADR-0260 §8).
//!
//! `recovery_startup_status` answers from the source the Host process
//! installed (`cognia_companion::host_startup`): the desktop's recovery
//! controller, or the headless server's Brain supervisor, which answers while
//! the Brain is down. Read-only; the changes stay with the Host's own entries
//! (its diagnostics shell and tray, `cognia recovery`, `cognia-server
//! recovery`).

use super::*;

pub(super) const COMMANDS: &[&str] = &["recovery_startup_status"];

/// Paired clients' toggle refusals (ADR-0260 §8). The Host's write arm
/// (`lib/plugin/core/plugin-toggle-refusal.ts`) prefixes each with its
/// sentinel; each becomes its own code, the sentinel stripped.
const PLUGIN_TOGGLE_REFUSALS: &[(&str, &str, StatusCode, bool)] = &[
    // The manager may still be starting: worth another try later.
    (
        "[PLUGIN_MANAGER_UNAVAILABLE]",
        "plugin_manager_unavailable",
        StatusCode::SERVICE_UNAVAILABLE,
        true,
    ),
    (
        "[PLUGIN_NOT_FOUND]",
        "plugin_not_found",
        StatusCode::NOT_FOUND,
        false,
    ),
    // Held for this start; the intent waits for the next. Repeating it
    // changes nothing until the Host restarts.
    (
        "[PLUGIN_STARTUP_HELD]",
        "plugin_startup_held",
        StatusCode::CONFLICT,
        false,
    ),
];

/// The RPC error a refused paired plugin toggle answers with, if `detail` is
/// one.
pub(super) fn plugin_toggle_refusal(detail: &str) -> Option<(StatusCode, Json<RpcError>)> {
    PLUGIN_TOGGLE_REFUSALS
        .iter()
        .find_map(|(sentinel, code, status, retryable)| {
            let message = detail.strip_prefix(sentinel)?.trim();
            let error = RpcError::new(*code, message);
            Some((
                *status,
                Json(if *retryable { error.retryable() } else { error }),
            ))
        })
}

pub(super) async fn dispatch(name: &str) -> Result<Value, (StatusCode, Json<RpcError>)> {
    match name {
        "recovery_startup_status" => {
            // The source reads the policy file; keep it off the async workers.
            let status = tokio::task::spawn_blocking(cognia_companion::host_startup::read)
                .await
                .map_err(|error| RpcError::internal(error.to_string()))?;
            match status {
                Some(status) => to_json(status),
                None => Err((
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(RpcError::new(
                        "startup_policy_unavailable",
                        "this Host reports no startup policy",
                    )),
                )),
            }
        }
        _ => Err(RpcError::unknown_command(name)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_toggle_refusal_keeps_its_own_code_and_retry_verdict() {
        for (detail, code, status, retryable, message) in [
            (
                "[PLUGIN_MANAGER_UNAVAILABLE] Plugin manager not initialized.",
                "plugin_manager_unavailable",
                StatusCode::SERVICE_UNAVAILABLE,
                true,
                "Plugin manager not initialized.",
            ),
            (
                "[PLUGIN_NOT_FOUND] Plugin not found: ghost",
                "plugin_not_found",
                StatusCode::NOT_FOUND,
                false,
                "Plugin not found: ghost",
            ),
            (
                "[PLUGIN_STARTUP_HELD] Plugin p1 is held for this start (quarantined: recovery.quarantined)",
                "plugin_startup_held",
                StatusCode::CONFLICT,
                false,
                "Plugin p1 is held for this start (quarantined: recovery.quarantined)",
            ),
        ] {
            let (got_status, Json(error)) = plugin_toggle_refusal(detail).expect(code);
            assert_eq!(got_status, status, "{code}");
            assert_eq!(error.code, code);
            assert_eq!(error.retryable, retryable, "{code}");
            assert_eq!(error.message, message);
        }
        assert!(plugin_toggle_refusal("Required dependency dep-x is disabled").is_none());
    }

    #[tokio::test]
    async fn the_status_answers_from_the_installed_source_or_says_there_is_none() {
        // No test in this binary installs a source before this one asks.
        let err = dispatch("recovery_startup_status")
            .await
            .expect_err("no source yet");
        assert_eq!(err.0, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(err.1 .0.code, "startup_policy_unavailable");
        assert!(!err.1 .0.retryable);

        let dir = tempfile::tempdir().unwrap();
        let runtime =
            cognia_observability::startup_policy_store::StartupPolicyRuntime::new(dir.path());
        cognia_companion::host_startup::install(std::sync::Arc::new(move || {
            Some(cognia_companion::host_startup::startup_status_view(
                &runtime.status(
                    None,
                    &cognia_observability::startup_policy::LaunchOverrides::default(),
                ),
                None,
                None,
            ))
        }));
        let status = dispatch("recovery_startup_status").await.unwrap();
        assert_eq!(status["next"]["mode"], "normal");
        assert_eq!(status["untrusted"], false);
        assert_eq!(status["plugins"], serde_json::json!({}));
    }
}
