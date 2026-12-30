//! Tauri and HTTP adapters for plugin installation, listing and removal.
use std::collections::BTreeMap;

use super::{ErrResponse, SharedState};
use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Json, Response},
};
use cognia_plugin_runtime::local_package::DirectoryExpectation;
use cognia_plugin_runtime::{
    local_package::{self, install_bundle_blocking, install_from_directory_blocking},
    PluginRuntimeState,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{Emitter, Manager};

#[derive(Debug, Deserialize)]
pub struct InstallRequest {
    pub bundle_path: String,
}

#[derive(Debug, Deserialize)]
pub struct InstallDirectoryRequest {
    pub source_dir: String,
}

#[derive(Debug, Deserialize)]
pub struct UninstallRequest {
    pub plugin_id: String,
    #[serde(default)]
    pub purge_data: bool,
}

#[derive(Debug, Serialize)]
struct OkResponse {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none", rename = "pluginId")]
    plugin_id: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    warnings: Vec<String>,
}

/// Wire shape for `GET /api/dev/plugins/installed` — a privacy-safe
/// subset of [`cognia_plugin_runtime::PluginRuntimeSnapshot`]. Only the fields the CLI needs
/// for a preflight install collision check are exposed; runtime_state
/// (which may carry per-plugin secrets) is **never** sent.
#[derive(Debug, Serialize)]
struct InstalledPluginInfo {
    #[serde(rename = "pluginId")]
    plugin_id: String,
    version: String,
    status: String,
    #[serde(rename = "installPath")]
    install_path: String,
}

#[derive(Debug, Serialize)]
struct ListInstalledResponse {
    ok: bool,
    plugins: Vec<InstalledPluginInfo>,
}

/// `GET /api/dev/plugins/installed` — list currently-loaded plugins.
///
/// Used by `cognia plugin install` for the same-id preflight prompt; also
/// surfaced for future scripting use. **Never** returns `runtime_state`
/// because plugins may stash secrets / tokens / per-user IDs there.
pub async fn list_installed(State(state): State<SharedState>) -> Response {
    let plugins = list_installed_inner(&state);
    Json(ListInstalledResponse { ok: true, plugins }).into_response()
}

/// Inner reader — keep private so the wire shape isn't part of any
/// public surface. The axum handler lives in the same module.
fn list_installed_inner(state: &SharedState) -> Vec<InstalledPluginInfo> {
    let plugin_state = state.app_handle.state::<PluginRuntimeState>();
    let guard = plugin_state.plugins.read();
    guard
        .values()
        .map(|record| InstalledPluginInfo {
            plugin_id: record.snapshot.plugin_id.clone(),
            version: record.snapshot.version.clone(),
            status: record.snapshot.status.clone(),
            install_path: record.snapshot.install_path.clone(),
        })
        .collect()
}

pub async fn install(
    State(state): State<SharedState>,
    Json(req): Json<InstallRequest>,
) -> Response {
    match install_inner(&state, req.bundle_path).await {
        Ok((plugin_id, warnings)) => Json(OkResponse {
            ok: true,
            plugin_id: Some(plugin_id),
            warnings,
        })
        .into_response(),
        Err(e) => {
            log::warn!("cli_bridge install failed: {e:#}");
            (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(ErrResponse {
                    ok: false,
                    error: e.to_string(),
                }),
            )
                .into_response()
        }
    }
}

pub async fn install_directory(
    State(state): State<SharedState>,
    Json(req): Json<InstallDirectoryRequest>,
) -> Response {
    match install_from_directory_inner(
        &state.app_handle,
        req.source_dir,
        DirectoryReview::default(),
        "install-directory",
    )
    .await
    {
        Ok((plugin_id, warnings)) => Json(OkResponse {
            ok: true,
            plugin_id: Some(plugin_id),
            warnings,
        })
        .into_response(),
        Err(e) => {
            log::warn!("cli_bridge install-directory failed: {e:#}");
            (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(ErrResponse {
                    ok: false,
                    error: e.to_string(),
                }),
            )
                .into_response()
        }
    }
}

pub async fn uninstall(
    State(state): State<SharedState>,
    Json(req): Json<UninstallRequest>,
) -> Response {
    match uninstall_inner(&state, &req.plugin_id, req.purge_data).await {
        Ok(()) => {
            let _ = state.app_handle.emit(
                "cli-bridge:plugin-uninstalled",
                json!({ "plugin_id": req.plugin_id, "purge_data": req.purge_data }),
            );
            Json(json!({"ok":true,"pluginId":req.plugin_id,"dataPurged":req.purge_data}))
                .into_response()
        }
        Err(e) => {
            log::warn!("cli_bridge uninstall failed: {e:#}");
            (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(ErrResponse {
                    ok: false,
                    error: e.to_string(),
                }),
            )
                .into_response()
        }
    }
}

async fn install_on_worker(
    install: impl FnOnce() -> anyhow::Result<(String, Vec<String>)> + Send + 'static,
    notify: impl FnOnce(&str) + Send + 'static,
) -> anyhow::Result<(String, Vec<String>)> {
    // A disconnected requester can drop its future while staging continues.
    // Keep the renderer rescan with the commit, even if nobody awaits it.
    tokio::task::spawn_blocking(move || {
        let receipt = install()?;
        notify(&receipt.0);
        Ok(receipt)
    })
    .await?
}

fn installed_event(plugin_id: &str, source: Option<&str>) -> serde_json::Value {
    let mut event = json!({ "plugin_id": plugin_id });
    if let Some(source) = source {
        event["source"] = json!(source);
    }
    event
}

/// The renderer rescans discovery and uses the source to label its history.
fn installation_notifier<P: tauri::Runtime>(
    app: &tauri::AppHandle<P>,
    source: Option<&'static str>,
) -> impl FnOnce(&str) + Send + 'static {
    let app = app.clone();
    move |plugin_id| {
        let _ = app.emit(
            "cli-bridge:plugin-installed",
            installed_event(plugin_id, source),
        );
    }
}

async fn install_inner(
    state: &SharedState,
    bundle_path: String,
) -> anyhow::Result<(String, Vec<String>)> {
    let app = state.app_handle.clone();
    install_on_worker(
        move || {
            let package = install_bundle_blocking(
                &app.state::<PluginRuntimeState>(),
                &bundle_path,
                None,
                false,
            )?;
            Ok((package.plugin_id, package.warnings))
        },
        installation_notifier(&state.app_handle, None),
    )
    .await
}

/// Move the renderer's review into the worker together with its conversion
/// overlay. CLI directory installs have neither and use the defaults.
#[derive(Default)]
pub struct DirectoryReview {
    pub plugin_id: Option<String>,
    pub manifest: Option<serde_json::Value>,
    pub files: Option<Vec<cognia_plugin_runtime::plugin_tree::ExpectedPluginFile>>,
    pub installed_version: Option<String>,
    pub generated_files: BTreeMap<String, String>,
}

impl DirectoryReview {
    fn expectation(&self) -> DirectoryExpectation<'_> {
        DirectoryExpectation {
            plugin_id: self.plugin_id.as_deref(),
            manifest: self.manifest.as_ref(),
            files: self.files.as_deref(),
            installed_version: self.installed_version.as_deref(),
        }
    }
}

pub async fn install_from_directory_inner<P: tauri::Runtime>(
    app_handle: &tauri::AppHandle<P>,
    source_dir: String,
    review: DirectoryReview,
    source: &'static str,
) -> anyhow::Result<(String, Vec<String>)> {
    let app = app_handle.clone();
    install_on_worker(
        move || {
            let package = install_from_directory_blocking(
                &app.state::<PluginRuntimeState>(),
                &source_dir,
                review.expectation(),
                &review.generated_files,
                false,
            )?;
            Ok((package.plugin_id, package.warnings))
        },
        installation_notifier(app_handle, Some(source)),
    )
    .await
}

/// Install a plugin a cogpack embeds (ADR-0209) from its files.
///
/// Blocking: the caller runs it on a blocking thread, since the tree is
/// written once to a staging directory and then copied by the directory
/// installer. `expected_plugin_id` is the member id the import review showed;
/// a tree whose `plugin.json` names another plugin is refused before anything
/// installed is touched, so an embedded member can never replace a different
/// plugin.
pub fn install_embedded_files_blocking<P: tauri::Runtime>(
    app_handle: &tauri::AppHandle<P>,
    files: &[cognia_plugin_runtime::plugin_tree::EmbeddedPluginFile],
    expected_plugin_id: &str,
) -> anyhow::Result<(String, Vec<String>)> {
    local_package::install_embedded_files_blocking(
        &app_handle.state::<PluginRuntimeState>(),
        files,
        expected_plugin_id,
    )
    .map_err(Into::into)
}

fn verify_uninstall_receipt(
    result: &serde_json::Value,
    plugin_id: &str,
    purge_data: bool,
) -> anyhow::Result<()> {
    if result["pluginId"].as_str() != Some(plugin_id)
        || result["dataPurged"].as_bool() != Some(purge_data)
    {
        anyhow::bail!("The renderer did not confirm uninstall and the requested data cleanup");
    }
    Ok(())
}

async fn uninstall_inner(
    state: &SharedState,
    plugin_id: &str,
    purge_data: bool,
) -> anyhow::Result<()> {
    if plugin_id.trim().is_empty() {
        anyhow::bail!("plugin_id is empty");
    }
    let plugin_state = state.app_handle.state::<PluginRuntimeState>();
    let installed = plugin_state.plugins.read().contains_key(plugin_id);
    let package_present =
        installed || tokio::fs::try_exists(plugin_state.plugin_dir(plugin_id)).await?;
    // The renderer owns live JS, the dependency graph and Dexie. Removing
    // files first would strand them if the renderer were offline or refused.
    let result = state
        .renderer
        .clone()
        .dispatch(
            &state.app_handle,
            "plugin_cli_uninstall",
            json!({"pluginId":plugin_id,"purgeData":purge_data,"packagePresent":package_present}),
            std::time::Duration::from_secs(25),
        )
        .await
        .map_err(|error| {
            anyhow::anyhow!("Desktop uninstall unconfirmed: {error}. Keep Cognia open and retry.")
        })?;
    verify_uninstall_receipt(&result, plugin_id, purge_data)?;
    let registered = plugin_state.plugins.read().contains_key(plugin_id);
    if registered || tokio::fs::try_exists(plugin_state.plugin_dir(plugin_id)).await? {
        anyhow::bail!("Desktop uninstall did not remove the plugin package; retry after discovery");
    }
    if purge_data {
        // The renderer deletes nothing for a plugin it no longer knows, which
        // is every plugin whose data an earlier uninstall kept.
        cognia_plugin_runtime::lifecycle::plugin_uninstall_for_state(
            plugin_state.inner(),
            plugin_id.to_owned(),
            true,
        )
        .await
        .map_err(|error| anyhow::anyhow!("Plugin data cleanup failed: {error}. Retry."))?;
        let id = plugin_id.to_owned();
        tokio::task::spawn_blocking(move || {
            cognia_plugin_runtime::api_bridge::purge_plugin_keyring(&id)
        })
        .await?
        .map_err(|_| {
            anyhow::anyhow!("Plugin keyring cleanup failed. Unlock the credential store and retry.")
        })?;
    }
    log::info!("cli_bridge uninstalled {plugin_id} (purge_data={purge_data})");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test(flavor = "current_thread")]
    async fn install_runs_off_the_async_thread_and_preserves_receipts_and_errors() {
        let caller = std::thread::current().id();
        let receipt = install_on_worker(
            move || {
                assert_ne!(std::thread::current().id(), caller);
                Ok(("demo".into(), vec!["missing icon".into()]))
            },
            |id| assert_eq!(id, "demo"),
        )
        .await
        .unwrap();
        assert_eq!(receipt, ("demo".into(), vec!["missing icon".into()]));

        let root = tempfile::tempdir().unwrap();
        let error = install_on_worker(
            move || {
                let state = PluginRuntimeState::new(root.path().join("plugins"));
                let package = install_bundle_blocking(&state, "relative.zip", None, false)?;
                Ok((package.plugin_id, package.warnings))
            },
            |_| panic!("a failed install must not notify"),
        )
        .await
        .unwrap_err();
        assert_eq!(error.to_string(), "bundle_path must be absolute");
    }

    #[tokio::test]
    async fn a_committed_install_notifies_even_if_the_request_is_cancelled() {
        let (started, ready) = tokio::sync::oneshot::channel();
        let (release, resume) = std::sync::mpsc::channel();
        let (notify, event) = tokio::sync::oneshot::channel();
        let request = tokio::spawn(install_on_worker(
            move || {
                started.send(()).unwrap();
                resume.recv_timeout(std::time::Duration::from_secs(5))?;
                Ok(("demo".into(), Vec::new()))
            },
            move |id| notify.send(id.to_owned()).unwrap(),
        ));
        ready.await.unwrap();
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        release.send(()).unwrap();
        assert_eq!(event.await.unwrap(), "demo");
    }

    #[test]
    fn installer_keeps_review_fields_and_event_origins() {
        let review = DirectoryReview {
            plugin_id: Some("demo".into()),
            manifest: Some(json!({"id":"demo"})),
            files: Some(vec![
                cognia_plugin_runtime::plugin_tree::ExpectedPluginFile {
                    path: "plugin.json".into(),
                    bytes: 13,
                    sha256: "a".repeat(64),
                },
            ]),
            generated_files: BTreeMap::new(),
            installed_version: Some("0.1.0".into()),
        };
        let expected = review.expectation();
        assert_eq!(expected.installed_version, Some("0.1.0"));
        assert_eq!(expected.plugin_id, Some("demo"));
        assert_eq!(expected.manifest, Some(&json!({"id":"demo"})));
        assert_eq!(expected.files.unwrap()[0].path, "plugin.json");
        assert_eq!(installed_event("demo", None), json!({"plugin_id":"demo"}));
        for source in ["install-directory", "load-unpacked"] {
            assert_eq!(
                installed_event("demo", Some(source)),
                json!({"plugin_id":"demo","source":source})
            );
        }
    }

    #[test]
    fn uninstall_requires_matching_renderer_confirmation() {
        for result in [
            json!(null),
            json!({"ok":true}),
            json!({"pluginId":"other","dataPurged":true}),
            json!({"pluginId":"demo","dataPurged":false}),
        ] {
            assert!(verify_uninstall_receipt(&result, "demo", true).is_err());
        }
        assert!(verify_uninstall_receipt(
            &json!({"pluginId":"demo","dataPurged":true}),
            "demo",
            true
        )
        .is_ok());
    }

    #[test]
    fn install_directory_request_deserializes_source_dir() {
        let request: InstallDirectoryRequest =
            serde_json::from_value(json!({"source_dir":"C:/plugins/demo"})).unwrap();
        assert_eq!(request.source_dir, "C:/plugins/demo");
    }
}
