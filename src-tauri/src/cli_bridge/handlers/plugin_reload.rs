//! CLI development reload routes and the renderer bridge.
use super::{err_response, SharedState};
use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Json, Response},
};
pub use cognia_plugin_runtime::dev_reload::protocol::{
    PluginDevSessionEventRequest, ReloadRequest,
};
use cognia_plugin_runtime::{
    dev_reload::{plugin_dev_failure, ReloadTarget},
    local_package::{
        artifact_metadata, install_bundle_blocking, install_from_directory_blocking,
        DirectoryExpectation, LocalPackage, PackageError,
    },
    marketplace::plugin_discard_staged_update_for_state,
    PluginRuntimeState,
};
use serde_json::json;
use std::collections::BTreeMap;
use std::path::PathBuf;
use tauri::{Emitter, Manager};

pub async fn reload(State(state): State<SharedState>, Json(req): Json<ReloadRequest>) -> Response {
    // Each renderer phase has its own bounded dispatch. Do not cancel a staged
    // transaction from outside: cancellation after commit loses the knowledge
    // needed to distinguish safe rollback from an uncertain live runtime.
    if req.bundle_path.is_some() || req.source_dir.is_some() {
        return reload_inner(state, req).await;
    }
    let timeout_session_id = req
        .session_id
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let timeout_attempt = req.attempt;
    let timeout_plugin_id = req.plugin_id.clone().unwrap_or_default();
    match tokio::time::timeout(std::time::Duration::from_secs(30), reload_inner(state, req)).await {
        Ok(response) => response,
        Err(_) => plugin_dev_failure_response(
            &timeout_session_id,
            timeout_attempt,
            &timeout_plugin_id,
            "verify",
            "reload_timeout",
            "plugin reload exceeded the 30 second host deadline".to_string(),
            "Retry the reload and inspect runtime diagnostics",
            true,
        ),
    }
}

async fn reload_inner(state: SharedState, req: ReloadRequest) -> Response {
    let session_id = match req.validated_session_id() {
        Ok(id) => id,
        Err(message) => return err_response(StatusCode::BAD_REQUEST, message),
    };
    let bundle_path = req.bundle_path.clone();
    let source_dir = req.source_dir.clone();
    let requested_plugin_id = req.plugin_id.clone();
    let blocking_state = state.clone();
    let install_result = tokio::task::spawn_blocking(move || {
        let plugin_state = blocking_state.app_handle.state::<PluginRuntimeState>();
        let package = if let Some(source_dir) = source_dir.as_deref() {
            install_from_directory_blocking(
                &plugin_state,
                source_dir,
                DirectoryExpectation {
                    plugin_id: requested_plugin_id.as_deref(),
                    ..DirectoryExpectation::default()
                },
                &BTreeMap::new(),
                true,
            )?
        } else if let Some(bundle_path) = bundle_path.as_deref() {
            install_bundle_blocking(
                &plugin_state,
                bundle_path,
                requested_plugin_id.as_deref(),
                true,
            )?
        } else {
            LocalPackage {
                plugin_id: requested_plugin_id.unwrap_or_default(),
                warnings: Vec::new(),
                staged: None,
            }
        };
        Ok::<_, PackageError>(package)
    })
    .await;
    let package = match install_result {
        Ok(Ok(value)) => value,
        Err(error) => {
            log::warn!("cli_bridge reload install task failed: {error:#}");
            return plugin_dev_failure_response(
                &session_id,
                req.attempt,
                req.plugin_id.as_deref().unwrap_or(""),
                "install",
                "install_task_failed",
                error.to_string(),
                "Retry the reload and inspect host diagnostics",
                true,
            );
        }
        Ok(Err(error)) => {
            log::warn!("cli_bridge reload install failed: {error:#}");
            if matches!(error, PackageError::IdMismatch { .. }) {
                return err_response(StatusCode::UNPROCESSABLE_ENTITY, &error.to_string());
            }
            return plugin_dev_failure_response(
                &session_id,
                req.attempt,
                req.plugin_id.as_deref().unwrap_or(""),
                "install",
                "install_failed",
                error.to_string(),
                "Fix the plugin bundle or source directory and retry",
                true,
            );
        }
    };
    let metadata_state = state.clone();
    let metadata_plugin_id = package.plugin_id.clone();
    let metadata_staged = package
        .staged
        .as_ref()
        .map(|staged| PathBuf::from(&staged.staged_path));
    let metadata_result = tokio::task::spawn_blocking(move || match metadata_staged {
        Some(path) => artifact_metadata(&path, &metadata_plugin_id),
        None => {
            let plugin_state = metadata_state.app_handle.state::<PluginRuntimeState>();
            artifact_metadata(
                &plugin_state.plugin_dir(&metadata_plugin_id),
                &metadata_plugin_id,
            )
        }
    })
    .await;
    let (package_version, plugin_type, artifact_revision) = match metadata_result {
        Ok(Ok(metadata)) => metadata,
        Ok(Err(error)) => {
            if let Some(staged) = &package.staged {
                let plugin_state = state.app_handle.state::<PluginRuntimeState>();
                if let Err(discard_error) = plugin_discard_staged_update_for_state(
                    &plugin_state,
                    package.plugin_id.clone(),
                    staged.transaction_id.clone(),
                )
                .await
                {
                    log::error!("reload metadata cleanup deferred to startup: {discard_error}");
                }
            }
            log::warn!("cli_bridge reload metadata failed: {error:#}");
            return plugin_dev_failure_response(
                &session_id,
                req.attempt,
                &package.plugin_id,
                "discover",
                "installed_artifact_unverified",
                error.to_string(),
                "Rebuild the plugin bundle and retry",
                true,
            );
        }
        Err(error) => {
            if let Some(staged) = &package.staged {
                let plugin_state = state.app_handle.state::<PluginRuntimeState>();
                if let Err(discard_error) = plugin_discard_staged_update_for_state(
                    &plugin_state,
                    package.plugin_id.clone(),
                    staged.transaction_id.clone(),
                )
                .await
                {
                    log::error!(
                        "reload metadata task cleanup deferred to startup: {discard_error}"
                    );
                }
            }
            log::warn!("cli_bridge reload metadata task failed: {error:#}");
            return plugin_dev_failure_response(
                &session_id,
                req.attempt,
                &package.plugin_id,
                "discover",
                "metadata_task_failed",
                error.to_string(),
                "Retry the reload and inspect host diagnostics",
                true,
            );
        }
    };
    let target = ReloadTarget {
        session_id,
        attempt: req.attempt,
        package,
        plugin_type,
        package_version,
        artifact_revision,
        activate: req.activate,
    };
    let plugin_state = state.app_handle.state::<PluginRuntimeState>();
    let result = target
        .dispatch(&plugin_state, |payload| {
            state.renderer.clone().dispatch(
                &state.app_handle,
                "plugin_dev_reload",
                payload,
                std::time::Duration::from_secs(25),
            )
        })
        .await;
    Json(result).into_response()
}

// The response schema exposes each recovery field independently; explicit
// arguments keep every call site honest about the action and retry policy.
#[allow(clippy::too_many_arguments)]
fn plugin_dev_failure_response(
    session_id: &str,
    attempt: u64,
    plugin_id: &str,
    stage: &str,
    code: &str,
    message: String,
    action: &str,
    retriable: bool,
) -> Response {
    Json(plugin_dev_failure(
        session_id, attempt, plugin_id, stage, code, message, action, retriable,
    ))
    .into_response()
}

pub async fn plugin_dev_session_event(
    State(state): State<SharedState>,
    Json(req): Json<PluginDevSessionEventRequest>,
) -> Response {
    if let Err(error) = req.validate() {
        return err_response(StatusCode::UNPROCESSABLE_ENTITY, &error);
    }
    let payload = json!({
        "schemaVersion": req.schema_version,
        "sessionId": req.session_id,
        "attempt": req.attempt,
        "event": req.event,
        "projectName": req.project_name,
        "stage": req.stage,
        "occurredAt": req.occurred_at,
        "summary": req.summary,
        "durationMs": req.duration_ms,
    });
    if let Err(error) = state
        .app_handle
        .emit("cli-bridge:plugin-dev-session", payload)
    {
        log::warn!("cli_bridge plugin dev session event emit failed: {error}");
        return Json(json!({ "ok": false, "error": "renderer_event_unavailable" })).into_response();
    }
    Json(json!({ "ok": true })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn operational_reload_failures_use_an_http_200_response() {
        let response = plugin_dev_failure_response(
            "550e8400-e29b-41d4-a716-446655440000",
            1,
            "demo.plugin",
            "activate",
            "activation_failed",
            "loader crashed".to_string(),
            "Inspect diagnostics",
            true,
        );

        assert_eq!(response.status(), StatusCode::OK);
    }
}
