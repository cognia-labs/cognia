//! ADR-0201 — command shells over the Chrome extension store in
//! `cognia-local-browser::extensions` (`<app_data>/browser/extensions`).
//!
//! Only the local Chromium backend loads Cognia's extension set: the embedded
//! webview cannot host extensions and the user's Chrome has its own. Without a
//! staged runtime there is no backend to load them, so installs are refused
//! with `extensions_unsupported_backend`.
//!
//! Installs are two-step. `browser_extension_install_webstore(idOrUrl)`,
//! `browser_extension_install_crx()` and `browser_extension_install_unpacked()`
//! fetch or pick the package (the `.crx` file and the unpacked directory are
//! chosen in a native dialog Rust shows; the renderer never names a path),
//! verify it, parse its manifest and return a [`PendingExtensionInstall`]
//! with its permissions and host permissions. Nothing is installed until the
//! user confirms that in the UI and the renderer calls
//! `browser_extension_install_confirm(pendingId)`
//! (`browser_extension_install_cancel` drops it). A pending install expires
//! after ten minutes. An unpacked directory whose permissions changed between
//! the preview and the install is removed again and refused.
//!
//! Every mutation hands the new enabled set to a running runtime
//! (`browser.extensions.reload`, which restarts live local sessions keeping
//! their pages) and emits `browser-local://event {type: "extensions.changed"}`.
//! Errors are strings that lead with their code (`crx_invalid: …`).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};

use cognia_local_browser::chromium;
use cognia_local_browser::extensions::{
    download_webstore_crx, parse_webstore_id,
    pending::{self, take_pending, PendingExtensionInstall, UpdateOutcome},
    BrowserExtension, ExtensionError, ExtensionErrorCode, ExtensionSource, ExtensionStore,
    ExtensionUpdate,
};
use serde_json::json;
use tauri::{AppHandle, Webview};

use crate::browser::cookie_import::require_main_window;

static STORES: LazyLock<Mutex<HashMap<PathBuf, ExtensionStore>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Shared `ExtensionStore` for a given root path so concurrent mutations across
/// commands serialize on the exact same `Arc<parking_lot::Mutex<()>>`.
pub(crate) fn shared_extension_store(root: PathBuf) -> ExtensionStore {
    let mut stores = STORES
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    stores
        .entry(root.clone())
        .or_insert_with(|| ExtensionStore::new(root))
        .clone()
}

/// The store under `<app_data>/browser/extensions`.
pub(crate) fn extension_store(app: &AppHandle) -> Result<ExtensionStore, String> {
    Ok(shared_extension_store(
        crate::browser::local::browser_root(app)?.join("extensions"),
    ))
}

/// The Web Store's `prodversion`: the Chromium that will load the extension, or
/// the one the staged runtime pins before any is installed. No staged runtime
/// means no backend can load extensions.
fn prodversion(app: &AppHandle) -> Result<String, String> {
    if let Some(build) = crate::browser::local::find_chromium(app) {
        return Ok(build.version);
    }
    crate::browser::local::runtime_dir(app)
        .ok()
        .and_then(|runtime| chromium::pinned_version(&runtime))
        .ok_or_else(unsupported_backend)
}

fn unsupported_backend() -> String {
    ExtensionError::new(
        ExtensionErrorCode::UnsupportedBackend,
        "no local Chromium runtime is available to load extensions",
    )
    .to_string()
}

fn to_string(error: ExtensionError) -> String {
    error.to_string()
}

/// Run blocking store I/O off the async runtime.
async fn blocking<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, ExtensionError> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|error| error.to_string())?
        .map_err(to_string)
}

/// The payload of the change notification.
fn changed_event() -> serde_json::Value {
    json!({ "type": "extensions.changed", "sessionId": null })
}

/// Reload the running runtime's extension set and notify the renderer.
async fn after_mutation(app: &AppHandle, store: &ExtensionStore) {
    let store = store.clone();
    let paths = tauri::async_runtime::spawn_blocking(move || store.enabled_paths())
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default()
        .into_iter()
        .map(|path| path.to_string_lossy().into_owned())
        .collect();
    crate::browser::local::reload_extensions(app, paths).await;
    crate::browser::local::emit_local_event(app, changed_event());
}

#[tauri::command]
pub async fn browser_extensions_list(app: AppHandle) -> Result<Vec<BrowserExtension>, String> {
    let store = extension_store(&app)?;
    blocking(move || store.list()).await
}

/// Download and verify a Web Store extension, then return what it asks for.
/// Installs nothing: confirm with `browser_extension_install_confirm`.
#[tauri::command]
pub async fn browser_extension_install_webstore(
    app: AppHandle,
    webview: Webview,
    id_or_url: String,
) -> Result<PendingExtensionInstall, String> {
    require_main_window(webview.label())?;
    let prodversion = prodversion(&app)?;
    let id = parse_webstore_id(&id_or_url).ok_or_else(|| {
        ExtensionError::new(
            ExtensionErrorCode::ExtensionNotFound,
            format!("{id_or_url:?} is not a Chrome Web Store id or URL"),
        )
        .to_string()
    })?;
    let bytes = download_webstore_crx(&id, &prodversion)
        .await
        .map_err(to_string)?;
    blocking(move || pending::prepare_webstore(&bytes, id)).await
}

/// Let the user pick a `.crx` file in a native dialog, verify it and return
/// what it asks for. `None` when the dialog was cancelled.
#[tauri::command]
pub async fn browser_extension_install_crx(
    app: AppHandle,
    webview: Webview,
) -> Result<Option<PendingExtensionInstall>, String> {
    require_main_window(webview.label())?;
    prodversion(&app)?;
    let builder = {
        use tauri_plugin_dialog::DialogExt;
        app.dialog().file().add_filter("CRX", &["crx"])
    };
    let Some(path) = crate::browser::downloads::native_dialog::pick_file(builder).await else {
        return Ok(None);
    };
    blocking(move || pending::prepare_crx(&path))
        .await
        .map(Some)
}

/// Let the user pick an unpacked extension directory in a native dialog and
/// return what it asks for. `None` when the dialog was cancelled.
#[tauri::command]
pub async fn browser_extension_install_unpacked(
    app: AppHandle,
    webview: Webview,
) -> Result<Option<PendingExtensionInstall>, String> {
    require_main_window(webview.label())?;
    prodversion(&app)?;
    let builder = {
        use tauri_plugin_dialog::DialogExt;
        app.dialog().file()
    };
    let Some(dir) = crate::browser::downloads::native_dialog::pick_folder(builder).await else {
        return Ok(None);
    };
    blocking(move || pending::prepare_unpacked(dir))
        .await
        .map(Some)
}

fn pending_expired() -> String {
    "extension_install_expired: the install was not confirmed in time; start it again".into()
}

/// Install a previewed extension after the user confirmed its permissions.
#[tauri::command]
pub async fn browser_extension_install_confirm(
    app: AppHandle,
    webview: Webview,
    pending_id: String,
) -> Result<BrowserExtension, String> {
    require_main_window(webview.label())?;
    prodversion(&app)?;
    let pending = take_pending(&pending_id).ok_or_else(pending_expired)?;
    let store = extension_store(&app)?;
    let worker = store.clone();
    let installed = blocking(move || pending.confirm(&worker)).await?;
    after_mutation(&app, &store).await;
    Ok(installed)
}

/// Drop a previewed install the user declined.
#[tauri::command]
pub async fn browser_extension_install_cancel(
    webview: Webview,
    pending_id: String,
) -> Result<(), String> {
    require_main_window(webview.label())?;
    take_pending(&pending_id);
    Ok(())
}

#[tauri::command]
pub async fn browser_extension_set_enabled(
    app: AppHandle,
    id: String,
    enabled: bool,
) -> Result<BrowserExtension, String> {
    let store = extension_store(&app)?;
    let worker = store.clone();
    let updated = blocking(move || worker.set_enabled(&id, enabled)).await?;
    after_mutation(&app, &store).await;
    Ok(updated)
}

#[tauri::command]
pub async fn browser_extension_remove(app: AppHandle, id: String) -> Result<(), String> {
    let store = extension_store(&app)?;
    let worker = store.clone();
    blocking(move || worker.remove(&id)).await?;
    after_mutation(&app, &store).await;
    Ok(())
}

#[tauri::command]
pub async fn browser_extensions_check_updates(
    app: AppHandle,
) -> Result<Vec<ExtensionUpdate>, String> {
    let prodversion = prodversion(&app)?;
    let store = extension_store(&app)?;
    let updates = store.check_updates(&prodversion).await.map_err(to_string)?;
    crate::browser::local::emit_local_event(&app, changed_event());
    Ok(updates)
}

#[tauri::command]
pub async fn browser_extension_update(
    app: AppHandle,
    id: String,
) -> Result<BrowserExtension, String> {
    let prodversion = prodversion(&app)?;
    let store = extension_store(&app)?;
    let lookup_store = store.clone();
    let lookup_id = id.clone();
    let current = blocking(move || lookup_store.get(&lookup_id)).await?;
    if current.source != ExtensionSource::Webstore {
        return Err(ExtensionError::new(
            ExtensionErrorCode::WebstoreUnavailable,
            format!("{id} was not installed from the Chrome Web Store"),
        )
        .to_string());
    }
    let bytes = download_webstore_crx(&id, &prodversion)
        .await
        .map_err(to_string)?;
    let worker = store.clone();
    let outcome =
        blocking(move || pending::apply_webstore_update(&worker, &current, &bytes)).await?;
    match outcome {
        UpdateOutcome::Installed(updated) => {
            after_mutation(&app, &store).await;
            Ok(updated)
        }
        UpdateOutcome::NeedsConfirmation(preview) => {
            let payload = serde_json::to_string(&preview).unwrap_or_default();
            Err(format!("extension_permissions_expanded:{payload}"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_pending_error_leads_with_its_code() {
        assert!(pending_expired().starts_with("extension_install_expired"));
    }

    #[test]
    fn unsupported_backend_leads_with_its_code() {
        assert!(unsupported_backend().starts_with("extensions_unsupported_backend: "));
    }

    #[test]
    fn change_event_matches_the_local_event_shape() {
        assert_eq!(
            changed_event(),
            json!({"type": "extensions.changed", "sessionId": null})
        );
    }

    #[tokio::test]
    async fn blocking_maps_typed_errors_to_coded_strings() {
        let error = blocking(|| -> Result<(), ExtensionError> {
            Err(ExtensionError::new(ExtensionErrorCode::CrxInvalid, "bad"))
        })
        .await
        .unwrap_err();
        assert_eq!(error, "crx_invalid: bad");
        assert_eq!(blocking(|| Ok(7)).await.unwrap(), 7);
    }
}
