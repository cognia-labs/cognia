//! Filesystem watcher Tauri commands (Batch 3b).
//!
//! TS-side at `lib/plugin/core/context.ts:869-889` calls
//! `invoke('plugin_fs_watch', { pluginId, path, watchId })` and listens for
//! `plugin-fs-watch:<watchId>` events on `window`. We wire the `notify`
//! crate to emit those exact event names so the existing TS contract works
//! unchanged.

// Without `tauri-host` the commands compile out (ADR-0196), leaving imports
// and helpers only they use; the feature build still lints all of them.
#![cfg_attr(not(feature = "tauri-host"), allow(dead_code, unused_imports))]

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use notify::{RecursiveMode, Watcher};
use serde::Serialize;
#[cfg(feature = "tauri-host")]
use tauri::{AppHandle, Emitter, State};

use super::{PluginError, PluginRuntimeState, Result};

const FS_WATCH_DEBOUNCE: Duration = Duration::from_millis(50);

/// Tracked filesystem watcher entry owned by a specific plugin so disable,
/// unload, and uninstall reclaim every OS watch descriptor cleanly.
pub struct FsWatchHandle {
    pub plugin_id: String,
    pub watcher: notify::RecommendedWatcher,
}

/// Validate authorization and path containment before starting a recursive watch.
pub(crate) fn authorize_watch_path(
    state: &PluginRuntimeState,
    plugin_id: &str,
    raw_path: &str,
) -> Result<PathBuf> {
    crate::validate_plugin_id_path_component(plugin_id)?;
    if !state.has_permission(plugin_id, "filesystem:read") {
        return Err(PluginError::PermissionDenied {
            plugin_id: plugin_id.to_string(),
            permission: "filesystem:read".to_string(),
        });
    }
    crate::api_bridge::resolve_scoped(state, plugin_id, raw_path)
        .map_err(|e| PluginError::InvalidArgument(e.message))
}

#[derive(Debug, Clone, Serialize)]
pub struct FsWatchPayload {
    pub kind: String,
    pub path: String,
}

impl FsWatchPayload {
    fn from_event(event: &notify::Event) -> Vec<Self> {
        let kind = match event.kind {
            notify::EventKind::Create(_) => "create",
            notify::EventKind::Modify(_) => "modify",
            notify::EventKind::Remove(_) => "delete",
            _ => "any",
        };
        event
            .paths
            .iter()
            .map(|p| Self {
                kind: kind.into(),
                path: p.to_string_lossy().into_owned(),
            })
            .collect()
    }
}

fn should_emit_debounced(
    recent: &Mutex<HashMap<(String, String), Instant>>,
    payload: &FsWatchPayload,
    now: Instant,
) -> bool {
    let mut map = recent.lock().unwrap_or_else(|e| e.into_inner());
    let key = (payload.kind.clone(), payload.path.clone());
    if let Some(&last) = map.get(&key) {
        if now.saturating_duration_since(last) < FS_WATCH_DEBOUNCE {
            return false;
        }
    }
    if map.len() > 256 {
        map.retain(|_, ts| now.saturating_duration_since(*ts) < FS_WATCH_DEBOUNCE);
    }
    map.insert(key, now);
    true
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_fs_watch(
    state: State<'_, PluginRuntimeState>,
    app: AppHandle,
    plugin_id: String,
    path: String,
    watch_id: String,
) -> Result<()> {
    if watch_id.trim().is_empty() {
        return Err(PluginError::InvalidArgument("watch_id is empty".into()));
    }
    let resolved_path = authorize_watch_path(state.inner(), &plugin_id, &path)?;
    let event_name = format!("plugin-fs-watch:{}", watch_id);
    let app_for_watcher = app.clone();
    let recent = Arc::new(Mutex::new(HashMap::<(String, String), Instant>::new()));
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if let Ok(event) = res {
            let now = Instant::now();
            for payload in FsWatchPayload::from_event(&event) {
                if should_emit_debounced(&recent, &payload, now) {
                    let _ = app_for_watcher.emit(&event_name, payload);
                }
            }
        }
    })
    .map_err(|e| PluginError::Internal(format!("notify init failed: {e}")))?;
    watcher
        .watch(&resolved_path, RecursiveMode::Recursive)
        .map_err(|e| PluginError::Internal(format!("watch start failed: {e}")))?;
    state.fs_watchers.write().insert(
        watch_id.clone(),
        FsWatchHandle {
            plugin_id: plugin_id.clone(),
            watcher,
        },
    );
    log::debug!(
        "plugin_fs_watch: plugin={} watch={} path={}",
        plugin_id,
        watch_id,
        resolved_path.display()
    );
    Ok(())
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_fs_unwatch(
    state: State<'_, PluginRuntimeState>,
    watch_id: String,
) -> Result<()> {
    state.fs_watchers.write().remove(&watch_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_kind_from_create_event() {
        let event = notify::Event {
            kind: notify::EventKind::Create(notify::event::CreateKind::File),
            paths: vec![std::path::PathBuf::from("/tmp/x")],
            attrs: notify::event::EventAttributes::default(),
        };
        let payloads = FsWatchPayload::from_event(&event);
        assert_eq!(payloads.len(), 1);
        assert_eq!(payloads[0].kind, "create");
        assert!(payloads[0].path.ends_with("x"));
    }

    #[test]
    fn payload_kind_from_modify_event() {
        let event = notify::Event {
            kind: notify::EventKind::Modify(notify::event::ModifyKind::Any),
            paths: vec![std::path::PathBuf::from("/tmp/y")],
            attrs: notify::event::EventAttributes::default(),
        };
        let payloads = FsWatchPayload::from_event(&event);
        assert_eq!(payloads[0].kind, "modify");
    }

    #[test]
    fn payload_kind_from_remove_event() {
        let event = notify::Event {
            kind: notify::EventKind::Remove(notify::event::RemoveKind::Any),
            paths: vec![std::path::PathBuf::from("/tmp/z")],
            attrs: notify::event::EventAttributes::default(),
        };
        let payloads = FsWatchPayload::from_event(&event);
        assert_eq!(payloads[0].kind, "delete");
    }

    #[test]
    fn authorize_watch_path_enforces_permission_and_scope() {
        let tmp = tempfile::TempDir::new().unwrap();
        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        *state.active_account.write() = Some("test-account".into());
        let data_dir = state.plugin_dir("demo").join("data");
        std::fs::create_dir_all(data_dir.join("sub")).unwrap();

        // Missing filesystem:read permission must be rejected.
        assert!(authorize_watch_path(&state, "demo", "sub").is_err());

        // Grant filesystem:read; in-scope path succeeds, traversal is refused.
        state.permissions.write().insert(
            "demo".into(),
            vec![crate::PermissionGrant {
                plugin_id: "demo".into(),
                permission: "filesystem:read".into(),
                granted_at: "2026-01-01T00:00:00Z".into(),
                expires_at: None,
                granted_by: "test".into(),
            }],
        );
        let resolved = authorize_watch_path(&state, "demo", "sub").unwrap();
        assert!(resolved
            .canonicalize()
            .unwrap()
            .starts_with(data_dir.canonicalize().unwrap()));
        assert!(authorize_watch_path(&state, "demo", "../../etc").is_err());
    }

    #[test]
    fn debounce_coalesces_duplicate_watch_events() {
        let last = Mutex::new(HashMap::new());
        let t0 = Instant::now();
        let payload = FsWatchPayload {
            kind: "modify".into(),
            path: "/tmp/a".into(),
        };
        assert!(should_emit_debounced(&last, &payload, t0));
        assert!(!should_emit_debounced(
            &last,
            &payload,
            t0 + Duration::from_millis(10)
        ));
        assert!(should_emit_debounced(
            &last,
            &payload,
            t0 + Duration::from_millis(60)
        ));
    }
}
