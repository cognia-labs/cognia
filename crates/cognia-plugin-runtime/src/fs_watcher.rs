//! Filesystem watcher Tauri commands.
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
use std::path::{Path, PathBuf};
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
        Self::from_event_scoped(event, None)
    }

    /// Build watch payloads, relativizing paths inside `data_root` to forward-
    /// slash plugin-relative paths so callers comparing against the relative
    /// path passed to `ctx.fs.watch(path, cb)` match reliably on every OS.
    fn from_event_scoped(event: &notify::Event, data_root: Option<&Path>) -> Vec<Self> {
        let kind = match event.kind {
            notify::EventKind::Create(_) => "create",
            notify::EventKind::Modify(_) => "modify",
            notify::EventKind::Remove(_) => "delete",
            _ => "any",
        };
        let canonical_root = data_root.and_then(|root| root.canonicalize().ok());
        event
            .paths
            .iter()
            .map(|p| {
                let formatted = data_root
                    .and_then(|root| {
                        p.strip_prefix(root).ok().or_else(|| {
                            canonical_root
                                .as_deref()
                                .and_then(|canon| p.strip_prefix(canon).ok())
                        })
                    })
                    .map(|rel| {
                        rel.components()
                            .map(|c| c.as_os_str().to_string_lossy().into_owned())
                            .collect::<Vec<_>>()
                            .join("/")
                    })
                    .unwrap_or_else(|| p.to_string_lossy().into_owned());
                Self {
                    kind: kind.into(),
                    path: formatted,
                }
            })
            .collect()
    }
}

/// Remove a watcher only if it is owned by `plugin_id`. Rejects attempts by
/// another plugin to cancel someone else's watcher.
pub(crate) fn unwatch_for_plugin(
    state: &PluginRuntimeState,
    plugin_id: &str,
    watch_id: &str,
) -> Result<bool> {
    crate::validate_plugin_id_path_component(plugin_id)?;
    let mut watchers = state.fs_watchers.write();
    match watchers.get(watch_id) {
        Some(handle) if handle.plugin_id != plugin_id => Err(PluginError::PermissionDenied {
            plugin_id: plugin_id.to_string(),
            permission: format!("fs:unwatch:{watch_id}"),
        }),
        Some(_) => {
            watchers.remove(watch_id);
            Ok(true)
        }
        None => Ok(false),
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
    let data_root = crate::plugin_data::data_dir(state.inner(), &plugin_id)?;
    let event_name = format!("plugin-fs-watch:{}", watch_id);
    let app_for_watcher = app.clone();
    let recent = Arc::new(Mutex::new(HashMap::<(String, String), Instant>::new()));
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        if let Ok(event) = res {
            let now = Instant::now();
            for payload in FsWatchPayload::from_event_scoped(&event, Some(&data_root)) {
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
    plugin_id: String,
    watch_id: String,
) -> Result<()> {
    unwatch_for_plugin(state.inner(), &plugin_id, &watch_id)?;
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
        let data_dir = state.plugin_host_state_dir("demo").join("data");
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

    #[test]
    fn scoped_payload_relativizes_paths_under_plugin_data_root() {
        let tmp = tempfile::TempDir::new().unwrap();
        let data_root = tmp.path().join("data");
        std::fs::create_dir_all(data_root.join("notes")).unwrap();
        let changed = data_root.join("notes").join("todo.md");
        let event = notify::Event {
            kind: notify::EventKind::Modify(notify::event::ModifyKind::Any),
            paths: vec![changed],
            attrs: notify::event::EventAttributes::default(),
        };
        let payloads = FsWatchPayload::from_event_scoped(&event, Some(&data_root));
        assert_eq!(payloads.len(), 1);
        assert_eq!(payloads[0].kind, "modify");
        assert_eq!(payloads[0].path, "notes/todo.md");
    }

    #[test]
    fn unwatch_for_plugin_enforces_owner_plugin_id() {
        let tmp = tempfile::TempDir::new().unwrap();
        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        let watcher = notify::recommended_watcher(|_| {}).unwrap();
        state.fs_watchers.write().insert(
            "watch-1".into(),
            FsWatchHandle {
                plugin_id: "owner-plugin".into(),
                watcher,
            },
        );

        // Another plugin cannot remove owner-plugin's watcher.
        let err = unwatch_for_plugin(&state, "attacker-plugin", "watch-1").unwrap_err();
        assert!(matches!(err, PluginError::PermissionDenied { .. }));
        assert!(state.fs_watchers.read().contains_key("watch-1"));

        // Owner plugin can remove it cleanly.
        assert!(unwatch_for_plugin(&state, "owner-plugin", "watch-1").unwrap());
        assert!(!state.fs_watchers.read().contains_key("watch-1"));
        assert!(!unwatch_for_plugin(&state, "owner-plugin", "watch-1").unwrap());
    }
}
