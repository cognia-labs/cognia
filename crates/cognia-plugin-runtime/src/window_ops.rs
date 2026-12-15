//! Plugin-scoped window operations and legacy host main-window commands.

use serde_json::Value;
#[cfg(feature = "tauri-host")]
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindowBuilder,
};

use super::{PluginError, PluginRuntimeState, Result};

fn main_window(app: &AppHandle) -> Result<tauri::WebviewWindow> {
    app.get_webview_window("main")
        .ok_or_else(|| PluginError::Internal("main webview window not found".into()))
}

/// Tauri label for a plugin-created window. The `"main"` id maps to the host's
/// own main window so a plugin can drive non-destructive window state.
fn plugin_window_label(plugin_id: &str, window_id: &str) -> String {
    if window_id == "main" {
        "main".to_string()
    } else {
        format!("plugin:{plugin_id}:{window_id}")
    }
}

/// Guard against destructive or host-spoofing operations on the host `"main"`
/// window. Plugins may never close, hide, or retitle the main application
/// window; those operations are restricted to plugin-owned child windows.
pub(crate) fn validate_window_op(plugin_id: &str, window_id: &str, op: &str) -> Result<()> {
    if window_id == "main" && matches!(op, "close" | "hide" | "setTitle") {
        return Err(PluginError::PermissionDenied {
            plugin_id: plugin_id.to_string(),
            permission: format!("window:{op}:main"),
        });
    }
    Ok(())
}

/// Validate and classify the URL passed to `window:create`.
///
/// - External `http://` and `https://` URLs must pass the plugin's declared
///   `manifest.networkAccess` egress allowlist (`guard_network_request`).
/// - Non-HTTP schemes (`javascript:`, `data:`, `file:`, `tauri:`, `blob:`, …)
///   are refused outright.
/// - Relative app routes are confined to `/plugin-window` or the plugin's own
///   `/plugins/<plugin_id>/…` namespace so plugins cannot open arbitrary host
///   application routes (such as `/settings` or `/auth`).
pub(crate) fn validate_window_url(
    state: &PluginRuntimeState,
    plugin_id: &str,
    raw_url: &str,
) -> Result<WebviewUrl> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return Err(PluginError::InvalidArgument(
            "window.create url must be a non-empty string without control characters".into(),
        ));
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        crate::api_bridge::guard_network_request(state, plugin_id, trimmed, "GET").map_err(
            |err| PluginError::PermissionDenied {
                plugin_id: plugin_id.to_string(),
                permission: err.message,
            },
        )?;
        let parsed = trimmed
            .parse()
            .map_err(|e| PluginError::InvalidArgument(format!("invalid window url: {e}")))?;
        return Ok(WebviewUrl::External(parsed));
    }

    // Refuse any other explicit URL scheme (javascript:, data:, file:, tauri:, blob:, …).
    let path_end = trimmed.find(['/', '?', '#']).unwrap_or(trimmed.len());
    if trimmed[..path_end].contains(':') {
        return Err(PluginError::PermissionDenied {
            plugin_id: plugin_id.to_string(),
            permission: format!("window:create scheme disallowed for url: {trimmed}"),
        });
    }

    if trimmed.contains('\\') || trimmed.split(['/', '?', '#']).any(|seg| seg == "..") {
        return Err(PluginError::PermissionDenied {
            plugin_id: plugin_id.to_string(),
            permission: format!("window:create path traversal disallowed: {trimmed}"),
        });
    }

    let stripped = trimmed.trim_start_matches('/');
    let route_path = stripped.split(['?', '#']).next().unwrap_or("");
    let plugin_prefix = format!("plugins/{plugin_id}");
    let allowed_app_route = route_path == "plugin-window"
        || route_path.starts_with("plugin-window/")
        || route_path == plugin_prefix
        || route_path.starts_with(&format!("{plugin_prefix}/"));

    if !allowed_app_route {
        return Err(PluginError::PermissionDenied {
            plugin_id: plugin_id.to_string(),
            permission: format!(
                "window:create route '/{route_path}' is outside allowed plugin routes"
            ),
        });
    }

    Ok(WebviewUrl::App(stripped.to_string().into()))
}

fn resolve_window(
    app: &AppHandle,
    plugin_id: &str,
    window_id: &str,
) -> Result<tauri::WebviewWindow> {
    let label = plugin_window_label(plugin_id, window_id);
    app.get_webview_window(&label)
        .ok_or_else(|| PluginError::Internal(format!("plugin window not found: {label}")))
}

/// Create a real webview window for the plugin from `WindowOptions`. Returns the
/// generated window id (a uuid) the TS side keys later ops on. `url` is
/// required — a `component:` React window is a renderer-only concept the host
/// cannot back, so that variant is rejected with a clear error.
pub async fn plugin_window_create(
    app: &AppHandle,
    state: &PluginRuntimeState,
    plugin_id: &str,
    options: &Value,
) -> Result<String> {
    let title = options
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("Plugin")
        .to_string();
    let raw_url = options.get("url").and_then(Value::as_str).ok_or_else(|| {
        PluginError::InvalidArgument(
            "window.create requires a `url`; React-component windows are renderer-only".into(),
        )
    })?;
    let url = validate_window_url(state, plugin_id, raw_url)?;

    let window_id = uuid::Uuid::new_v4().to_string();
    let label = plugin_window_label(plugin_id, &window_id);
    let width = options
        .get("width")
        .and_then(Value::as_f64)
        .unwrap_or(800.0);
    let height = options
        .get("height")
        .and_then(Value::as_f64)
        .unwrap_or(600.0);
    let resizable = options
        .get("resizable")
        .and_then(Value::as_bool)
        .unwrap_or(true);

    let mut builder = WebviewWindowBuilder::new(app, &label, url)
        .title(title)
        .inner_size(width, height)
        .resizable(resizable);
    if let (Some(x), Some(y)) = (
        options.get("x").and_then(Value::as_f64),
        options.get("y").and_then(Value::as_f64),
    ) {
        builder = builder.position(x, y);
    }
    if options.get("alwaysOnTop").and_then(Value::as_bool) == Some(true) {
        builder = builder.always_on_top(true);
    }
    if options.get("center").and_then(Value::as_bool) == Some(true) {
        builder = builder.center();
    }
    let win = builder
        .build()
        .map_err(|e| PluginError::Internal(format!("create window: {e}")))?;
    let app_for_close = app.clone();
    let close_event = format!("plugin-window-close:{window_id}");
    let window_id_for_close = window_id.clone();
    let plugin_id_for_close = plugin_id.to_string();
    win.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            let _ = app_for_close.emit(
                &close_event,
                serde_json::json!({
                    "windowId": window_id_for_close,
                    "pluginId": plugin_id_for_close,
                }),
            );
        }
    });
    Ok(window_id)
}

/// Operate on an existing plugin window (or `"main"`). Action ops return null;
/// geometry getters return real values — replacing the TS-side hardcoded
/// placeholders that previously lied (`{800,600}` / `{0,0}` / `false`).
pub async fn plugin_window_op(
    app: &AppHandle,
    plugin_id: &str,
    window_id: &str,
    op: &str,
    payload: &Value,
) -> Result<Value> {
    validate_window_op(plugin_id, window_id, op)?;
    let win = resolve_window(app, plugin_id, window_id)?;
    let err = |e: tauri::Error| PluginError::Internal(e.to_string());
    match op {
        "setTitle" => {
            win.set_title(payload.get("title").and_then(Value::as_str).unwrap_or(""))
                .map_err(err)?;
            Ok(Value::Null)
        }
        "close" => {
            win.close().map_err(err)?;
            Ok(Value::Null)
        }
        "show" => {
            win.show().map_err(err)?;
            Ok(Value::Null)
        }
        "hide" => {
            win.hide().map_err(err)?;
            Ok(Value::Null)
        }
        "focus" => {
            win.set_focus().map_err(err)?;
            Ok(Value::Null)
        }
        "center" => {
            win.center().map_err(err)?;
            Ok(Value::Null)
        }
        "setSize" => {
            let w = payload
                .get("width")
                .and_then(Value::as_f64)
                .unwrap_or(800.0);
            let h = payload
                .get("height")
                .and_then(Value::as_f64)
                .unwrap_or(600.0);
            win.set_size(LogicalSize::new(w, h)).map_err(err)?;
            Ok(Value::Null)
        }
        "setPosition" => {
            let x = payload.get("x").and_then(Value::as_f64).unwrap_or(0.0);
            let y = payload.get("y").and_then(Value::as_f64).unwrap_or(0.0);
            win.set_position(LogicalPosition::new(x, y)).map_err(err)?;
            Ok(Value::Null)
        }
        "getSize" => {
            let size = win.inner_size().map_err(err)?;
            Ok(serde_json::json!({ "width": size.width, "height": size.height }))
        }
        "getPosition" => {
            let pos = win.outer_position().map_err(err)?;
            Ok(serde_json::json!({ "x": pos.x, "y": pos.y }))
        }
        "minimize" => {
            win.minimize().map_err(err)?;
            Ok(Value::Null)
        }
        "maximize" => {
            win.maximize().map_err(err)?;
            Ok(Value::Null)
        }
        "unmaximize" => {
            win.unmaximize().map_err(err)?;
            Ok(Value::Null)
        }
        "setAlwaysOnTop" => {
            let flag = payload.get("flag").and_then(Value::as_bool).unwrap_or(true);
            win.set_always_on_top(flag).map_err(err)?;
            Ok(Value::Null)
        }
        "isMaximized" => Ok(Value::Bool(win.is_maximized().map_err(err)?)),
        other => Err(PluginError::Internal(format!(
            "unsupported window op: {other}"
        ))),
    }
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_window_minimize(app: AppHandle) -> Result<()> {
    main_window(&app)?
        .minimize()
        .map_err(|e| PluginError::Internal(e.to_string()))
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_window_maximize(app: AppHandle) -> Result<()> {
    main_window(&app)?
        .maximize()
        .map_err(|e| PluginError::Internal(e.to_string()))
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_window_unmaximize(app: AppHandle) -> Result<()> {
    main_window(&app)?
        .unmaximize()
        .map_err(|e| PluginError::Internal(e.to_string()))
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_window_set_always_on_top(app: AppHandle, flag: bool) -> Result<()> {
    main_window(&app)?
        .set_always_on_top(flag)
        .map_err(|e| PluginError::Internal(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::{plugin_window_label, validate_window_op, validate_window_url};
    use crate::{PluginError, PluginRuntimeState};

    // Native window state still requires a desktop smoke test.
    #[test]
    fn plugin_window_labels_are_namespaced() {
        assert_eq!(
            plugin_window_label("demo", "settings"),
            "plugin:demo:settings"
        );
    }

    #[test]
    fn only_the_explicit_main_id_targets_the_host_window() {
        assert_eq!(plugin_window_label("demo", "main"), "main");
        assert_eq!(plugin_window_label("other", "main"), "main");
        assert_eq!(
            plugin_window_label("demo", "settings"),
            "plugin:demo:settings"
        );
        assert_eq!(
            plugin_window_label("other", "settings"),
            "plugin:other:settings"
        );
        assert_eq!(
            plugin_window_label("demo", "plugin:other:settings"),
            "plugin:demo:plugin:other:settings"
        );
    }

    #[test]
    fn main_window_refuses_close_hide_and_set_title() {
        for forbidden in ["close", "hide", "setTitle"] {
            let err = validate_window_op("demo", "main", forbidden).unwrap_err();
            assert!(
                matches!(err, PluginError::PermissionDenied { .. }),
                "expected PermissionDenied for main {forbidden}, got {err:?}"
            );
            // Plugin-owned child windows remain allowed.
            assert!(validate_window_op("demo", "child-1", forbidden).is_ok());
        }
        for allowed in ["getSize", "getPosition", "isMaximized", "focus", "minimize"] {
            assert!(validate_window_op("demo", "main", allowed).is_ok());
        }
    }

    #[test]
    fn window_url_enforces_network_allowlist_and_plugin_routes() {
        let tmp = tempfile::TempDir::new().unwrap();
        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        state.set_network_allowlist("demo", vec!["allowed.example".into()]);

        // External URLs must match manifest.networkAccess.
        assert!(validate_window_url(&state, "demo", "https://allowed.example/app").is_ok());
        assert!(validate_window_url(&state, "demo", "https://evil.example/phish").is_err());

        // Dangerous schemes are rejected.
        for bad_scheme in [
            "javascript:alert(1)",
            "data:text/html,<h1>x</h1>",
            "file:///etc/passwd",
            "tauri://localhost/settings",
        ] {
            assert!(
                validate_window_url(&state, "demo", bad_scheme).is_err(),
                "expected scheme rejection for {bad_scheme}"
            );
        }

        // Only /plugin-window and /plugins/<plugin_id>/... app routes are allowed.
        assert!(validate_window_url(&state, "demo", "/plugin-window").is_ok());
        assert!(validate_window_url(&state, "demo", "/plugin-window?panel=1").is_ok());
        assert!(validate_window_url(&state, "demo", "/plugins/demo/index.html").is_ok());
        assert!(validate_window_url(&state, "demo", "/plugins/other/index.html").is_err());
        assert!(validate_window_url(&state, "demo", "/settings").is_err());
        assert!(validate_window_url(&state, "demo", "/plugin-window/../settings").is_err());
    }
}
