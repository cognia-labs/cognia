//! The browser's Downloads directory and the embedded webview's download
//! handler (ADR-0201).
//!
//! One directory serves every desktop backend: the embedded webview routes its
//! downloads here through `WebviewBuilder::on_download`
//! ([`handle_embedded_download`]), and the local Chromium runtime receives it
//! as `downloadsDir` on `browser.session.create` ([`current_downloads_dir`]).
//! The user may pick another directory and opt into "ask where to save"; both
//! persist in `<app_data>/browser/downloads.json`. The directory is chosen in a
//! native folder picker Rust shows (`browser_downloads_dir_choose`); the
//! renderer never names a path. The home directory itself, filesystem roots,
//! system directories and hidden or `Library`/`AppData` directories under home
//! are refused.
//!
//! `browser_download_reveal` / `browser_download_open` / `browser_download_read`
//! only accept a path a download reported: the local runtime's
//! `download.updated` events ([`remember_reported_download`]) or a file the
//! embedded webview's download handler itself saved. The set is bounded
//! (least recently reported first out). A compromised renderer therefore
//! cannot use them on arbitrary files, not even other files in the Downloads
//! directory. `open` only launches an allow-list of document, media and
//! archive types (everything else, including files without an extension, is
//! `download_open_blocked_executable`; the UI offers reveal instead) and
//! `read` refuses files over 64 MB.
//!
//! `browser_download_save_as` copies a local-runtime download to a path the
//! user picks in a native save dialog; the runtime's `browser.download.save`
//! is Rust-only.
//!
//! Naming (sanitizing, collision-safe `name (1).ext`, containment) lives in
//! `cognia_local_browser::local_files`; this file is the Tauri shell.

use std::path::{Path, PathBuf};

pub use cognia_local_browser::local_files::downloads::BrowserDownloadsState;
use cognia_local_browser::local_files::downloads::{
    authorize_download_path_in, check_readable, download_filename, download_save_payload,
    is_safe_to_open, move_file, parse_settings, request_download, resolve_dir, validate_custom_dir,
    DownloadSettings, MAX_DOWNLOAD_READ_BYTES,
};
use cognia_local_browser::local_files::filename_from_url;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime, State, Webview};

use crate::browser::cookie_import::require_main_window;

/// Event the embedded webview's download handler emits.
pub const DOWNLOAD_EVENT: &str = "browser://download";
const SETTINGS_FILE: &str = "downloads.json";

/// `browser_downloads_dir_get` / `_choose` / `_reset` / `_set` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadsDirInfo {
    pub path: String,
    pub is_default: bool,
    pub ask_where_to_save: bool,
}

/// `browser://download` payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadEventPayload {
    pub phase: &'static str,
    pub id: String,
    pub url: String,
    pub filename: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub success: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

// ---------------------------------------------------------------------------
// Settings persistence
// ---------------------------------------------------------------------------

fn settings_path<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("browser").join(SETTINGS_FILE))
}

fn load_settings<R: Runtime>(app: &AppHandle<R>) -> DownloadSettings {
    if let Some(state) = app.try_state::<BrowserDownloadsState>() {
        if let Some(cached) = state.cached_settings() {
            return cached;
        }
    }
    let settings = settings_path(app)
        .and_then(|path| std::fs::read(path).ok())
        .map(|bytes| parse_settings(&bytes))
        .unwrap_or_default();
    if let Some(state) = app.try_state::<BrowserDownloadsState>() {
        state.cache_settings(settings.clone());
    }
    settings
}

fn save_settings<R: Runtime>(
    app: &AppHandle<R>,
    settings: &DownloadSettings,
) -> Result<(), String> {
    let path = settings_path(app).ok_or_else(|| "app data directory unavailable".to_string())?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let bytes = serde_json::to_vec_pretty(settings).map_err(|error| error.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, bytes).map_err(|error| error.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|error| error.to_string())?;
    if let Some(state) = app.try_state::<BrowserDownloadsState>() {
        state.cache_settings(settings.clone());
    }
    Ok(())
}

fn default_downloads_dir<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    app.path()
        .download_dir()
        .ok()
        .or_else(|| {
            app.path()
                .app_data_dir()
                .ok()
                .map(|dir| dir.join("browser").join("downloads"))
        })
        .unwrap_or_else(|| std::env::temp_dir().join("cognia-downloads"))
}

/// The Downloads directory in effect for every backend (created on demand).
pub fn current_downloads_dir<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    let (dir, _) = resolve_dir(&load_settings(app), &default_downloads_dir(app));
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn dir_info<R: Runtime>(app: &AppHandle<R>) -> DownloadsDirInfo {
    let settings = load_settings(app);
    let (dir, is_default) = resolve_dir(&settings, &default_downloads_dir(app));
    DownloadsDirInfo {
        path: dir.to_string_lossy().into_owned(),
        is_default,
        ask_where_to_save: settings.ask_where_to_save,
    }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn browser_downloads_dir_get(
    app: AppHandle,
    webview: Webview,
) -> Result<DownloadsDirInfo, String> {
    require_main_window(webview.label())?;
    tauri::async_runtime::spawn_blocking(move || dir_info(&app))
        .await
        .map_err(|error| error.to_string())
}

/// Let the user pick the Downloads directory in a native folder picker and
/// save it with the "ask where to save" preference. `None` when the picker
/// was cancelled (nothing changes). The renderer never names the path.
#[tauri::command]
pub async fn browser_downloads_dir_choose(
    app: AppHandle,
    webview: Webview,
    ask_where_to_save: bool,
) -> Result<Option<DownloadsDirInfo>, String> {
    require_main_window(webview.label())?;
    let start_dir = {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || current_downloads_dir(&app))
            .await
            .map_err(|error| error.to_string())?
    };
    let builder = {
        use tauri_plugin_dialog::DialogExt;
        app.dialog()
            .file()
            .set_directory(start_dir)
            .set_can_create_directories(true)
    };
    let Some(chosen) = native_dialog::pick_folder(builder).await else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || {
        let dir = validate_custom_dir(&chosen.to_string_lossy())?;
        save_settings(
            &app,
            &DownloadSettings {
                path: Some(dir.to_string_lossy().into_owned()),
                ask_where_to_save,
            },
        )?;
        Ok(Some(dir_info(&app)))
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Restore the OS Downloads directory, keeping "ask where to save".
#[tauri::command]
pub async fn browser_downloads_dir_reset(
    app: AppHandle,
    webview: Webview,
) -> Result<DownloadsDirInfo, String> {
    require_main_window(webview.label())?;
    tauri::async_runtime::spawn_blocking(move || {
        let current = load_settings(&app);
        save_settings(
            &app,
            &DownloadSettings {
                path: None,
                ask_where_to_save: current.ask_where_to_save,
            },
        )?;
        Ok(dir_info(&app))
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Toggle "ask where to save" only; the directory is unchanged (it is chosen
/// with `browser_downloads_dir_choose`).
#[tauri::command]
pub async fn browser_downloads_dir_set(
    app: AppHandle,
    webview: Webview,
    ask_where_to_save: bool,
) -> Result<DownloadsDirInfo, String> {
    require_main_window(webview.label())?;
    tauri::async_runtime::spawn_blocking(move || {
        let current = load_settings(&app);
        save_settings(
            &app,
            &DownloadSettings {
                path: current.path,
                ask_where_to_save,
            },
        )?;
        Ok(dir_info(&app))
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Raw bytes of a finished download for "attach to chat" — same reported-path
/// rule as reveal/open, so the fs plugin scope never has to cover a directory
/// the user can change. Refuses files over 64 MB (`download_too_large`).
#[tauri::command]
pub async fn browser_download_read(
    webview: Webview,
    state: State<'_, BrowserDownloadsState>,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    require_main_window(webview.label())?;
    let path = authorize_download_path_in(&state, &path)?;
    let metadata = tokio::fs::metadata(&path)
        .await
        .map_err(|_| "download_not_found".to_string())?;
    check_readable(&metadata)?;
    let bytes = tokio::fs::read(&path)
        .await
        .map_err(|error| format!("download_read_failed: {error}"))?;
    // The file may have grown between the size check and the read.
    if bytes.len() as u64 > MAX_DOWNLOAD_READ_BYTES {
        return Err("download_too_large".to_string());
    }
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn browser_download_reveal(
    app: AppHandle,
    webview: Webview,
    state: State<'_, BrowserDownloadsState>,
    path: String,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    require_main_window(webview.label())?;
    let path = authorize_download_path_in(&state, &path)?;
    app.opener()
        .reveal_item_in_dir(&path)
        .map_err(|error| error.to_string())
}

/// Open a reported download with the OS default handler — only types on
/// the [`is_safe_to_open`] allow-list. Anything else is
/// `download_open_blocked_executable` (reveal it instead).
#[tauri::command]
pub async fn browser_download_open(
    app: AppHandle,
    webview: Webview,
    state: State<'_, BrowserDownloadsState>,
    path: String,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    require_main_window(webview.label())?;
    let path = authorize_download_path_in(&state, &path)?;
    if !path.is_file() || !is_safe_to_open(&path) {
        return Err("download_open_blocked_executable".to_string());
    }
    app.opener()
        .open_path(path.to_string_lossy().into_owned(), None::<&str>)
        .map_err(|error| error.to_string())
}

/// Copy a finished local-runtime download to a path the user picks in a
/// native save dialog. `None` when the dialog was cancelled. The runtime's
/// `browser.download.save` is not renderer-callable.
#[tauri::command]
pub async fn browser_download_save_as(
    app: AppHandle,
    webview: Webview,
    state: State<'_, BrowserDownloadsState>,
    session_id: String,
    download_id: String,
) -> Result<Option<serde_json::Value>, String> {
    require_main_window(webview.label())?;
    if session_id.trim().is_empty() || download_id.trim().is_empty() {
        return Err("download_not_found".to_string());
    }
    let list = crate::browser::local::rpc_privileged(
        &app,
        "browser.downloads",
        serde_json::json!({ "sessionId": session_id }),
    )
    .await?;
    let filename =
        download_filename(&list, &download_id).ok_or_else(|| "download_not_found".to_string())?;
    let start_dir = {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || current_downloads_dir(&app))
            .await
            .map_err(|error| error.to_string())?
    };
    let builder = {
        use tauri_plugin_dialog::DialogExt;
        app.dialog()
            .file()
            .set_file_name(filename)
            .set_directory(start_dir)
    };
    let Some(target) = native_dialog::save_file(builder).await else {
        return Ok(None);
    };
    let result = crate::browser::local::rpc_privileged(
        &app,
        "browser.download.save",
        download_save_payload(&session_id, &download_id, &target),
    )
    .await?;
    let saved = result
        .get("savedPath")
        .and_then(serde_json::Value::as_str)
        .map(PathBuf::from)
        .unwrap_or(target);
    state.remember(&saved);
    Ok(Some(result))
}

/// Record a path the local Chromium runtime reported (`download.updated`) so
/// reveal/open accept it even when it was saved outside the directory.
pub fn remember_reported_download<R: Runtime>(app: &AppHandle<R>, path: &Path) {
    if let Some(state) = app.try_state::<BrowserDownloadsState>() {
        state.remember(path);
    }
}

// ---------------------------------------------------------------------------
// Embedded webview download handler
// ---------------------------------------------------------------------------

fn emit<R: Runtime>(app: &AppHandle<R>, payload: DownloadEventPayload) {
    let _ = app.emit(DOWNLOAD_EVENT, payload);
}

fn new_download_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// `WebviewBuilder::on_download` body for the embedded webview. Routes every
/// download into the Downloads directory under a collision-safe name, emits
/// `requested` / `finished`, and — with "ask where to save" on — offers a save
/// dialog once the file is complete and moves it there.
pub(crate) fn handle_embedded_download<R: Runtime>(
    webview: &tauri::Webview<R>,
    event: tauri::webview::DownloadEvent<'_>,
) -> bool {
    let app = webview.app_handle().clone();
    match event {
        tauri::webview::DownloadEvent::Requested { url, destination } => {
            let url = url.to_string();
            let dir = current_downloads_dir(&app);
            let pending = request_download(
                app.try_state::<BrowserDownloadsState>().as_deref(),
                new_download_id(),
                &url,
                destination,
                &dir,
            );
            *destination = pending.destination;
            emit(
                &app,
                DownloadEventPayload {
                    phase: "requested",
                    id: pending.id,
                    url,
                    filename: pending.filename,
                    saved_path: None,
                    success: None,
                    error: None,
                },
            );
            true
        }
        tauri::webview::DownloadEvent::Finished { url, path, success } => {
            let url = url.to_string();
            let pending = app
                .try_state::<BrowserDownloadsState>()
                .and_then(|state| state.pop_pending(&url));
            // macOS never reports the path; fall back to the destination we set.
            let saved = path
                .filter(|path| !path.as_os_str().is_empty())
                .or_else(|| pending.as_ref().map(|p| p.destination.clone()));
            let id = pending
                .as_ref()
                .map(|p| p.id.clone())
                .unwrap_or_else(new_download_id);
            let filename = pending
                .as_ref()
                .map(|p| p.filename.clone())
                .or_else(|| {
                    saved
                        .as_ref()
                        .and_then(|p| p.file_name())
                        .map(|n| n.to_string_lossy().into_owned())
                })
                .unwrap_or_else(|| filename_from_url(&url));
            if !success {
                emit(
                    &app,
                    DownloadEventPayload {
                        phase: "finished",
                        id,
                        url,
                        filename,
                        saved_path: None,
                        success: Some(false),
                        error: Some("download_failed".to_string()),
                    },
                );
                return true;
            }
            if let (Some(state), Some(saved)) =
                (app.try_state::<BrowserDownloadsState>(), saved.as_ref())
            {
                state.remember(saved);
            }
            let ask = load_settings(&app).ask_where_to_save;
            match (ask, saved) {
                (true, Some(saved)) => ask_and_move(app, id, url, filename, saved),
                (_, saved) => emit(
                    &app,
                    DownloadEventPayload {
                        phase: "finished",
                        id,
                        url,
                        filename,
                        saved_path: saved.map(|p| p.to_string_lossy().into_owned()),
                        success: Some(true),
                        error: None,
                    },
                ),
            }
            true
        }
        _ => true,
    }
}

fn ask_and_move<R: Runtime>(
    app: AppHandle<R>,
    id: String,
    url: String,
    filename: String,
    saved: PathBuf,
) {
    use tauri_plugin_dialog::DialogExt;
    let dir = saved
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| current_downloads_dir(&app));
    let callback_app = app.clone();
    app.dialog()
        .file()
        .set_file_name(filename.clone())
        .set_directory(dir)
        .save_file(move |choice| {
            let chosen = choice.and_then(|choice| choice.into_path().ok());
            let (final_path, error) = match chosen {
                Some(target) if target != saved => match move_file(&saved, &target) {
                    Ok(()) => (target, None),
                    Err(error) => (
                        saved.clone(),
                        Some(format!("download_move_failed: {error}")),
                    ),
                },
                _ => (saved.clone(), None),
            };
            if let Some(state) = callback_app.try_state::<BrowserDownloadsState>() {
                state.remember(&final_path);
            }
            let filename = final_path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or(filename);
            emit(
                &callback_app,
                DownloadEventPayload {
                    phase: "finished",
                    id,
                    url,
                    filename,
                    saved_path: Some(final_path.to_string_lossy().into_owned()),
                    success: Some(true),
                    error,
                },
            );
        });
}

/// Native file dialogs awaited without blocking an async worker: the plugin's
/// callback form feeds a oneshot channel. Shared by every browser command
/// that needs a path from the user (downloads, password export, extension
/// install, uploads).
pub(crate) mod native_dialog {
    use std::path::PathBuf;

    use tauri::Runtime;
    use tauri_plugin_dialog::{FileDialogBuilder, FilePath};

    fn to_path(path: FilePath) -> Option<PathBuf> {
        path.into_path().ok()
    }

    pub(crate) async fn pick_folder<R: Runtime>(builder: FileDialogBuilder<R>) -> Option<PathBuf> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        builder.pick_folder(move |choice| {
            let _ = tx.send(choice.and_then(to_path));
        });
        rx.await.ok().flatten()
    }

    pub(crate) async fn pick_file<R: Runtime>(builder: FileDialogBuilder<R>) -> Option<PathBuf> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        builder.pick_file(move |choice| {
            let _ = tx.send(choice.and_then(to_path));
        });
        rx.await.ok().flatten()
    }

    pub(crate) async fn pick_files<R: Runtime>(builder: FileDialogBuilder<R>) -> Vec<PathBuf> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        builder.pick_files(move |choice| {
            let paths = choice
                .unwrap_or_default()
                .into_iter()
                .filter_map(to_path)
                .collect::<Vec<_>>();
            let _ = tx.send(paths);
        });
        rx.await.unwrap_or_default()
    }

    pub(crate) async fn save_file<R: Runtime>(builder: FileDialogBuilder<R>) -> Option<PathBuf> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        builder.save_file(move |choice| {
            let _ = tx.send(choice.and_then(to_path));
        });
        rx.await.ok().flatten()
    }
}

// ---------------------------------------------------------------------------
// Streaming Team Files downloads (F03) — delegates to cognia_files::streaming_download
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn team_files_download_open(
    app: AppHandle,
    webview: Webview,
    filename: String,
    expected_bytes: u64,
    expected_sha256: String,
    save_as: bool,
) -> Result<Option<cognia_files::streaming_download::OpenedDownload>, String> {
    require_main_window(webview.label())?;
    let start_dir = {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || current_downloads_dir(&app))
            .await
            .map_err(|error| error.to_string())?
    };
    let clean = cognia_files::streaming_download::sanitize_download_filename(&filename);
    if save_as {
        let builder = {
            use tauri_plugin_dialog::DialogExt;
            app.dialog()
                .file()
                .set_file_name(clean)
                .set_directory(start_dir)
        };
        let Some(target) = native_dialog::save_file(builder).await else {
            return Ok(None);
        };
        let opened = tauri::async_runtime::spawn_blocking(move || {
            cognia_files::streaming_download::global_registry().open_at_path(
                &target,
                expected_bytes,
                &expected_sha256,
            )
        })
        .await
        .map_err(|error| error.to_string())??;
        return Ok(Some(opened));
    }
    let opened = tauri::async_runtime::spawn_blocking(move || {
        cognia_files::streaming_download::global_registry().open_in_dir(
            &start_dir,
            &clean,
            expected_bytes,
            &expected_sha256,
        )
    })
    .await
    .map_err(|error| error.to_string())??;
    Ok(Some(opened))
}

#[tauri::command]
pub async fn team_files_download_write_chunk(
    webview: Webview,
    handle_id: String,
    chunk_base64: String,
) -> Result<u64, String> {
    require_main_window(webview.label())?;
    tauri::async_runtime::spawn_blocking(move || {
        cognia_files::streaming_download::global_registry()
            .write_chunk_base64(&handle_id, &chunk_base64)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn team_files_download_reset(webview: Webview, handle_id: String) -> Result<(), String> {
    require_main_window(webview.label())?;
    tauri::async_runtime::spawn_blocking(move || {
        cognia_files::streaming_download::global_registry().reset(&handle_id)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn team_files_download_commit(
    app: AppHandle,
    webview: Webview,
    handle_id: String,
) -> Result<cognia_files::streaming_download::CommittedDownload, String> {
    require_main_window(webview.label())?;
    let committed = tauri::async_runtime::spawn_blocking(move || {
        cognia_files::streaming_download::global_registry().commit(&handle_id)
    })
    .await
    .map_err(|error| error.to_string())??;
    remember_reported_download(&app, Path::new(&committed.saved_path));
    Ok(committed)
}

#[tauri::command]
pub async fn team_files_download_abort(webview: Webview, handle_id: String) -> Result<(), String> {
    require_main_window(webview.label())?;
    tauri::async_runtime::spawn_blocking(move || {
        cognia_files::streaming_download::global_registry().abort(&handle_id);
    })
    .await
    .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_payload_serializes_camel_case_and_skips_absent_fields() {
        let value = serde_json::to_value(DownloadEventPayload {
            phase: "requested",
            id: "i".into(),
            url: "u".into(),
            filename: "f".into(),
            saved_path: None,
            success: None,
            error: None,
        })
        .unwrap();
        assert_eq!(
            value,
            serde_json::json!({"phase":"requested","id":"i","url":"u","filename":"f"})
        );
        let value = serde_json::to_value(DownloadEventPayload {
            phase: "finished",
            id: "i".into(),
            url: "u".into(),
            filename: "f".into(),
            saved_path: Some("/p".into()),
            success: Some(true),
            error: None,
        })
        .unwrap();
        assert_eq!(value["savedPath"], "/p");
        assert_eq!(value["success"], true);
    }
}
