// Reads `.claude/settings.json` from the three Claude Code locations and
// exposes the parsed shape (plus a shallow merge) to the frontend.
//
// Locations, in increasing precedence:
//   1. `~/.claude/settings.json`            — user
//   2. `<cwd>/.claude/settings.json`        — project (committed)
//   3. `<cwd>/.claude/settings.local.json`  — local (gitignored)
//
// We deliberately keep this layer dumb: it parses, exposes raw values per
// scope, and offers a single shallow merge helper. Higher-level concerns
// (hook execution, mcp wiring, allowlist enforcement) live elsewhere.
//
// Writes go through one field-level patch (`crate::settings_patch`), which
// emits `claude-settings-changed` through the `AppHandle` and so sits behind
// `tauri-host`; the readers and the env writer are plain functions the
// desktop also registers as commands. Every writer of these files takes the
// same process and file locks.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
#[cfg(feature = "tauri-host")]
use tauri::Emitter;

/// Subset of fields we explicitly model. Anything else lands in `extra` so
/// future Claude Code releases don't break this reader.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort_level: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_style: Option<String>,
    /// Permissions block (`allow`, `ask`, `deny`, `additionalDirectories`,
    /// `defaultMode`). Forwarded as-is; consumers parse what they need.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permissions: Option<Value>,
    /// Hooks block keyed by event name. Consumed by `crate::hooks`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hooks: Option<Value>,
    /// MCP server map keyed by server name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_servers: Option<Value>,
    /// Stash for everything we don't model explicitly.
    #[serde(flatten)]
    pub extra: HashMap<String, Value>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveSettings {
    /// Host-only command directory from the same trust decision as the hook scopes.
    #[serde(skip)]
    pub trusted_cwd: Option<String>,
    pub user: Option<ClaudeSettings>,
    pub project: Option<ClaudeSettings>,
    pub local: Option<ClaudeSettings>,
    /// Shallow per-key merge: local wins over project wins over user.
    /// Permissions and mcpServers are NOT deep-merged here; downstream
    /// consumers do that with semantics they care about. `hooks` is the
    /// shallow value as read here, and the hooks that run as loaded by
    /// `crate::load_effective_settings`: every scope added per event, each
    /// group tagged with its source (`crate::sources`).
    pub merged: ClaudeSettings,
    /// Why a scope, event or hook entry was skipped or changed while the hooks
    /// were combined by the Host.
    pub hook_diagnostics: Vec<crate::sources::HookDiagnostic>,
    /// Merged `allowedHttpHookUrls` allowlist from `managed`/`user` settings,
    /// enforced by the Host HTTP runner and injected into the sidecar.
    #[serde(skip)]
    pub allowed_http_hook_urls: Option<Vec<String>>,
    /// Host-only: the Claude Code settings files the user, project and local
    /// scopes were read from (`$CLAUDE_CONFIG_DIR/settings.json` or
    /// `~/.claude/settings.json`, and a trusted folder's
    /// `.claude/settings(.local).json`). An external Claude Code process that
    /// shares this machine's state runs their hooks itself
    /// (`crate::without_native_claude_settings`).
    #[serde(skip)]
    pub claude_settings_origins: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hook_preview: Option<Value>,
}

/// Send only the selectors, stable audit IDs and policy of the requested
/// event. Never serialize command text, HTTP headers or plugin arguments.
fn preview_settings(settings: EffectiveSettings, event: &str) -> EffectiveSettings {
    use crate::{HookHandler, PolicyClass};
    let mut entries = Vec::new();
    for group in crate::groups_for_event(&settings.merged, event) {
        for item in group.entries {
            entries.push(serde_json::json!({
                "entryId": item.entry.entry_id,
                "source": item.entry.source,
                "origin": item.entry.origin,
                "matcher": group.group.matcher,
                "agents": group.group.agents,
                "toolKinds": group.group.tool_kinds,
                "if": item.handler.as_ref().ok().and_then(|h| h.if_condition()),
                "handlerType": item.entry.handler_type,
                "failClosed": item.policy.policy_class == PolicyClass::Managed || item.policy.fail_closed,
                "detached": matches!(item.handler, Ok(HookHandler::Command { is_async: true, .. })),
            }));
        }
    }
    EffectiveSettings {
        hook_preview: Some(serde_json::json!({
            "entries": entries,
            "projectTrusted": settings.trusted_cwd.is_some(),
        })),
        hook_diagnostics: settings
            .hook_diagnostics
            .into_iter()
            .filter(|d| d.event.as_deref().is_none_or(|name| name == event))
            .map(|d| crate::HookDiagnostic { detail: None, ..d })
            .collect(),
        ..Default::default()
    }
}

/// Resolve Claude Code's user config directory from `$CLAUDE_CONFIG_DIR` when
/// set and non-empty.
pub fn claude_config_dir_from_env() -> Option<PathBuf> {
    claude_config_dir_from_os(std::env::var_os("CLAUDE_CONFIG_DIR").as_deref())
}

pub(crate) fn claude_config_dir_from_os(raw: Option<&std::ffi::OsStr>) -> Option<PathBuf> {
    let val = raw?;
    if val.to_string_lossy().trim().is_empty() {
        return None;
    }
    Some(PathBuf::from(val))
}

/// Resolve the user-scope Claude Code directory (`$CLAUDE_CONFIG_DIR` or
/// `~/.claude`).
pub fn user_claude_dir() -> Result<PathBuf, String> {
    if let Some(dir) = claude_config_dir_from_env() {
        return Ok(dir);
    }
    let home = dirs::home_dir().ok_or_else(|| "no home dir".to_string())?;
    Ok(home.join(".claude"))
}

/// Read `$CLAUDE_CONFIG_DIR/settings.json` (or `~/.claude/settings.json`).
/// `Ok(None)` when the file does not exist, so callers can distinguish
/// "no settings" from "settings invalid".
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub fn read_claude_user_settings() -> Result<Option<ClaudeSettings>, String> {
    let path = user_claude_dir()?.join("settings.json");
    read_settings_at(&path)
}

/// Read `<cwd>/.claude/settings.json`.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub fn read_claude_project_settings(cwd: String) -> Result<Option<ClaudeSettings>, String> {
    let path = PathBuf::from(cwd).join(".claude").join("settings.json");
    read_settings_at(&path)
}

/// Read `<cwd>/.claude/settings.local.json` (the gitignored override).
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub fn read_claude_local_settings(cwd: String) -> Result<Option<ClaudeSettings>, String> {
    let path = PathBuf::from(cwd)
        .join(".claude")
        .join("settings.local.json");
    read_settings_at(&path)
}

/// Read all three scopes, plus the shallow merge. Pass `None` for `cwd` to
/// only resolve the user scope.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub fn read_claude_effective_settings(
    cwd: Option<String>,
    hook_diagnostics: Option<bool>,
    hook_preview_event: Option<String>,
) -> Result<EffectiveSettings, String> {
    if let Some(event) = hook_preview_event {
        return Ok(preview_settings(
            crate::load_effective_settings(cwd.as_deref()),
            &event,
        ));
    }
    let user = read_claude_user_settings()?;
    let diagnostics =
        (hook_diagnostics == Some(true)).then(|| crate::load_effective_settings(cwd.as_deref()));
    settings_for_reader(cwd, user, diagnostics)
}

fn settings_for_reader(
    cwd: Option<String>,
    user: Option<ClaudeSettings>,
    diagnostics: Option<EffectiveSettings>,
) -> Result<EffectiveSettings, String> {
    // The built-in editor writes user overrides only. Keep that read strict,
    // but reuse the Host's per-scope recovery and diagnostics for this folder.
    if let Some(snapshot) = diagnostics {
        let merged = shallow_merge(&user, &snapshot.project, &snapshot.local);
        return Ok(EffectiveSettings {
            user,
            merged,
            ..snapshot
        });
    }
    let project = match cwd.as_ref() {
        Some(c) if !c.is_empty() => read_claude_project_settings(c.clone())?,
        _ => None,
    };
    let local = match cwd.as_ref() {
        Some(c) if !c.is_empty() => read_claude_local_settings(c.clone())?,
        _ => None,
    };
    let merged = shallow_merge(&user, &project, &local);
    Ok(EffectiveSettings {
        trusted_cwd: None,
        hook_preview: None,
        user,
        project,
        local,
        merged,
        hook_diagnostics: Vec::new(),
        allowed_http_hook_urls: None,
        claude_settings_origins: Vec::new(),
    })
}

/// Apply CCSwitch-style env updates to a parsed settings root. `Some(v)`
/// sets / overwrites a key; `None` (and empty strings) remove it. Every
/// other top-level field is preserved verbatim. Pure — no I/O.
fn merge_env_updates(
    mut root: serde_json::Map<String, Value>,
    env_updates: HashMap<String, Option<String>>,
) -> serde_json::Map<String, Value> {
    let mut env_obj = match root.remove("env") {
        Some(Value::Object(m)) => m,
        _ => serde_json::Map::new(),
    };
    for (k, v) in env_updates {
        match v {
            Some(value) if !value.is_empty() => {
                env_obj.insert(k, Value::String(value));
            }
            _ => {
                env_obj.remove(&k);
            }
        }
    }
    if env_obj.is_empty() {
        root.remove("env");
    } else {
        root.insert("env".to_string(), Value::Object(env_obj));
    }
    root
}

fn read_settings_at(path: &Path) -> Result<Option<ClaudeSettings>, String> {
    if !path.is_file() {
        return Ok(None);
    }
    let raw =
        std::fs::read_to_string(path).map_err(|e| format!("read {}: {}", path.display(), e))?;
    let parsed: ClaudeSettings =
        serde_json::from_str(&raw).map_err(|e| format!("parse {}: {}", path.display(), e))?;
    Ok(Some(parsed))
}

/// Result of writing the `env` block of a Claude settings file.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeSettingsWriteResult {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_path: Option<String>,
}

/// Payload emitted on the `claude-settings-changed` event so UI consumers can
/// invalidate caches after a successful write.
#[cfg(feature = "tauri-host")]
#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ClaudeSettingsChangedEvent {
    scope: &'static str,
    path: String,
}

#[cfg(feature = "tauri-host")]
pub(crate) fn emit_settings_changed(app: &tauri::AppHandle, scope: &'static str, path: &Path) {
    let payload = ClaudeSettingsChangedEvent {
        scope,
        path: path.to_string_lossy().into_owned(),
    };
    // Best-effort: emit failures don't block the write itself.
    let _ = app.emit("claude-settings-changed", payload);
}

/// Patch the `env` block in `~/.claude/settings.json`. Used by the
/// CCSwitch provider-switch flow when the user opts to propagate the
/// switch to Claude Code (so subsequent `claude` CLI invocations see the
/// new ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL).
///
/// Semantics:
///   - `env_updates[key] = Some(v)` → set / overwrite
///   - `env_updates[key] = None`    → remove the key (e.g., clearing
///     ANTHROPIC_BASE_URL when switching to the official endpoint)
///
/// Every other top-level field (model, permissions, hooks, mcpServers,
/// unknown keys in `extra`) is preserved verbatim. The file is written
/// atomically (temp + rename); a `.bak.<ts>` is left alongside the
/// original.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub fn write_claude_settings_env(
    env_updates: HashMap<String, Option<String>>,
) -> Result<ClaudeSettingsWriteResult, String> {
    let dir = user_claude_dir()?;
    let path = dir.join("settings.json");

    // The agent must already be installed — we don't auto-create the
    // `.claude` directory because that would silently materialize a
    // settings file for users who haven't set up Claude Code at all.
    if !dir.exists() {
        return Err(format!(
            "Claude Code is not installed (missing {}). Install Claude Code first.",
            dir.display()
        ));
    }

    // The same locks as the field-level patch: two Cognia writers of this
    // file take turns instead of racing on one snapshot.
    crate::settings_patch::with_settings_locks(&path, || {
        // Read + capture mtime in a single shot so the drift window is as small
        // as possible. The fs_atomic helper re-checks the mtime right before
        // renaming the temp file into place; if CCSwitch or another tool wrote
        // between these two points, we abort with drift_detected and the
        // renderer reloads.
        let (bytes, mtime) = cognia_core::fs_atomic::read_with_mtime(&path)
            .map_err(|e| format!("read {}: {}", path.display(), e))?;

        let root: serde_json::Map<String, Value> = if bytes.is_empty() {
            serde_json::Map::new()
        } else {
            let raw = std::str::from_utf8(&bytes)
                .map_err(|e| format!("read {}: {}", path.display(), e))?;
            if raw.trim().is_empty() {
                serde_json::Map::new()
            } else {
                match serde_json::from_str::<Value>(raw) {
                    Ok(Value::Object(m)) => m,
                    Ok(_) => {
                        return Err(format!(
                            "{} is not a JSON object — refusing to overwrite",
                            path.display()
                        ))
                    }
                    Err(e) => return Err(format!("parse {}: {}", path.display(), e)),
                }
            }
        };

        let merged = merge_env_updates(root, env_updates);
        let serialized = serde_json::to_string_pretty(&Value::Object(merged))
            .map_err(|e| format!("serialize: {}", e))?;
        let serialized = format!("{}\n", serialized);

        let plan = cognia_core::fs_atomic::AtomicWritePlan {
            path: path.clone(),
            // Only enforce the mtime check when we actually observed an existing
            // file. Brand-new writes (~/.claude/settings.json was empty) can
            // proceed without it.
            expected_mtime: mtime,
            tmp_suffix: "tmp".into(),
            backup_suffix: "bak".into(),
        };
        let out =
            cognia_core::fs_atomic::atomic_write_with_mtime_check(&plan, serialized.as_bytes())
                .map_err(|e| match e {
                    cognia_core::fs_atomic::AtomicWriteError::DriftDetected { .. } => {
                        cognia_core::fs_atomic::DRIFT_DETECTED_TAG.to_string()
                    }
                    other => format!("{other}"),
                })?;

        Ok(ClaudeSettingsWriteResult {
            path: out.path.to_string_lossy().into_owned(),
            backup_path: out.backup_path.map(|p| p.to_string_lossy().into_owned()),
        })
    })
}

/// Shallow per-top-level-key merge. Each key takes the highest-precedence
/// value present (local > project > user); when no scope sets the key, it
/// remains None / empty. `extra` is merged key-by-key with the same
/// precedence so unknown fields still flow through.
pub(crate) fn shallow_merge(
    user: &Option<ClaudeSettings>,
    project: &Option<ClaudeSettings>,
    local: &Option<ClaudeSettings>,
) -> ClaudeSettings {
    let mut out = ClaudeSettings::default();
    for src in [user, project, local].iter().copied().flatten() {
        if src.model.is_some() {
            out.model = src.model.clone();
        }
        if src.effort_level.is_some() {
            out.effort_level = src.effort_level.clone();
        }
        if src.output_style.is_some() {
            out.output_style = src.output_style.clone();
        }
        if src.permissions.is_some() {
            out.permissions = src.permissions.clone();
        }
        if src.hooks.is_some() {
            out.hooks = src.hooks.clone();
        }
        if src.mcp_servers.is_some() {
            out.mcp_servers = src.mcp_servers.clone();
        }
        for (k, v) in &src.extra {
            out.extra.insert(k.clone(), v.clone());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_reader_keeps_user_overrides_even_when_folder_json_is_broken() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join(".claude");
        std::fs::create_dir(&path).unwrap();
        let cwd = Some(folder.path().to_string_lossy().into_owned());
        let trust = crate::trust::TrustStore::at(folder.path().join("trusted.json"));
        trust.grant(cwd.as_deref().unwrap()).unwrap();
        let roots = crate::SettingsRoots {
            managed_dir: None,
            cognia_home: None,
            claude_config_dir: None,
            home: None,
            trust: Some(trust),
        };
        let user = Some(
            serde_json::from_value::<ClaudeSettings>(serde_json::json!({
                "builtinHookOverrides": {"command-auth-gate": true}
            }))
            .unwrap(),
        );
        for file in ["settings.json", "settings.local.json"] {
            std::fs::write(path.join(file), "{").unwrap();
            assert!(settings_for_reader(cwd.clone(), user.clone(), None).is_err());
            let snapshot = crate::load_effective_settings_from(&roots, cwd.as_deref(), vec![]);
            let settings = settings_for_reader(cwd.clone(), user.clone(), Some(snapshot)).unwrap();
            assert!(settings
                .hook_diagnostics
                .iter()
                .any(|d| d.code == crate::sources::HookDiagnosticCode::SourceUnusable));
            assert_eq!(
                settings.user.unwrap().extra["builtinHookOverrides"]["command-auth-gate"],
                true
            );
            std::fs::write(path.join(file), "{}").unwrap();
        }
    }

    #[test]
    fn preview_uses_merged_selectors_and_policy_without_handler_contents() {
        let mut settings = EffectiveSettings::default();
        settings.merged.hooks = Some(serde_json::json!({
            "PreToolUse": [{
                "source": "managed", "origin": "machine", "toolKinds": "execute",
                "agents": "worker", "matcher": "Bash",
                "hooks": [
                    {"type":"http","url":"https://example.org/hidden", "headers":{"X":"hidden"}, "if": "Bash(git push*)"},
                    {"type":"command","command":"hidden","async":true}
                ]
            }],
            "Stop": [{"source":"user","hooks":[{"type":"command","command":"hidden"}]}]
        }));
        let preview = super::preview_settings(settings, "PreToolUse");
        let wire = serde_json::to_value(preview).unwrap();
        assert!(!wire.to_string().contains("hidden"));
        let entries = wire["hookPreview"]["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0]["handlerType"], "http");
        assert_eq!(entries[0]["source"], "managed");
        assert_eq!(entries[0]["origin"], "machine");
        assert_eq!(entries[0]["toolKinds"], "execute");
        assert_eq!(entries[0]["matcher"], "Bash");
        assert_eq!(entries[0]["agents"], "worker");
        assert_eq!(entries[0]["if"], "Bash(git push*)");
        assert_eq!(entries[0]["failClosed"], true);
        assert!(entries[1]["if"].is_null());
        assert_eq!(entries[1]["detached"], true);
        assert_ne!(entries[0]["entryId"], entries[1]["entryId"]);
    }
    use serde_json::json;

    fn settings(model: Option<&str>, effort: Option<&str>) -> ClaudeSettings {
        ClaudeSettings {
            model: model.map(String::from),
            effort_level: effort.map(String::from),
            ..Default::default()
        }
    }

    #[test]
    fn merge_precedence_local_wins() {
        let user = Some(settings(Some("user-model"), Some("low")));
        let project = Some(settings(Some("project-model"), None));
        let local = Some(settings(None, Some("max")));
        let merged = shallow_merge(&user, &project, &local);
        // project wins over user for model; local wins over both for effort.
        assert_eq!(merged.model.as_deref(), Some("project-model"));
        assert_eq!(merged.effort_level.as_deref(), Some("max"));
    }

    #[test]
    fn merge_falls_back_to_user() {
        let user = Some(settings(Some("user-model"), Some("low")));
        let merged = shallow_merge(&user, &None, &None);
        assert_eq!(merged.model.as_deref(), Some("user-model"));
        assert_eq!(merged.effort_level.as_deref(), Some("low"));
    }

    #[test]
    fn merge_extra_keys_flow_through() {
        let mut user = ClaudeSettings::default();
        user.extra.insert("foo".into(), json!("user-value"));
        let mut project = ClaudeSettings::default();
        project.extra.insert("foo".into(), json!("project-value"));
        project.extra.insert("bar".into(), json!(42));
        let merged = shallow_merge(&Some(user), &Some(project), &None);
        assert_eq!(merged.extra.get("foo"), Some(&json!("project-value")));
        assert_eq!(merged.extra.get("bar"), Some(&json!(42)));
    }

    #[test]
    fn parse_unknown_top_level_field_lands_in_extra() {
        let raw = r#"{"model":"sonnet","customThing":{"x":1}}"#;
        let s: ClaudeSettings = serde_json::from_str(raw).unwrap();
        assert_eq!(s.model.as_deref(), Some("sonnet"));
        assert_eq!(s.extra.get("customThing"), Some(&json!({"x": 1})));
    }

    fn root_with(env: Value, extra: &[(&str, Value)]) -> serde_json::Map<String, Value> {
        let mut m = serde_json::Map::new();
        m.insert("env".to_string(), env);
        for (k, v) in extra {
            m.insert((*k).to_string(), v.clone());
        }
        m
    }

    fn updates(pairs: &[(&str, Option<&str>)]) -> HashMap<String, Option<String>> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), v.map(String::from)))
            .collect()
    }

    #[test]
    fn merge_env_updates_inserts_into_empty() {
        let merged = merge_env_updates(
            serde_json::Map::new(),
            updates(&[("ANTHROPIC_API_KEY", Some("sk-x"))]),
        );
        assert_eq!(
            merged.get("env"),
            Some(&json!({ "ANTHROPIC_API_KEY": "sk-x" }))
        );
    }

    #[test]
    fn merge_env_updates_preserves_other_keys() {
        let mut root = serde_json::Map::new();
        root.insert("model".to_string(), json!("sonnet"));
        root.insert("permissions".to_string(), json!({ "ask": [] }));
        root.insert("env".to_string(), json!({ "OTHER": "stays" }));

        let merged = merge_env_updates(root, updates(&[("ANTHROPIC_API_KEY", Some("sk-y"))]));

        assert_eq!(merged.get("model"), Some(&json!("sonnet")));
        assert_eq!(merged.get("permissions"), Some(&json!({ "ask": [] })));
        let env = merged.get("env").and_then(Value::as_object).unwrap();
        assert_eq!(env.get("OTHER"), Some(&json!("stays")));
        assert_eq!(env.get("ANTHROPIC_API_KEY"), Some(&json!("sk-y")));
    }

    #[test]
    fn merge_env_updates_removes_on_none() {
        let root = root_with(
            json!({ "ANTHROPIC_BASE_URL": "https://old", "KEEP": "yes" }),
            &[],
        );
        let merged = merge_env_updates(root, updates(&[("ANTHROPIC_BASE_URL", None)]));
        let env = merged.get("env").and_then(Value::as_object).unwrap();
        assert!(env.get("ANTHROPIC_BASE_URL").is_none());
        assert_eq!(env.get("KEEP"), Some(&json!("yes")));
    }

    #[test]
    fn merge_env_updates_removes_on_empty_string() {
        let root = root_with(json!({ "X": "v" }), &[]);
        let merged = merge_env_updates(root, updates(&[("X", Some(""))]));
        // Empty string treated like None — env block becomes empty and is dropped.
        assert!(merged.get("env").is_none());
    }

    #[test]
    fn merge_env_updates_drops_empty_env_block() {
        let root = root_with(json!({ "X": "v" }), &[("model", json!("sonnet"))]);
        let merged = merge_env_updates(root, updates(&[("X", None)]));
        assert!(merged.get("env").is_none());
        assert_eq!(merged.get("model"), Some(&json!("sonnet")));
    }

    #[test]
    fn merge_env_updates_replaces_non_object_env() {
        // If a previous (broken) writer left a non-object `env`, treat it as
        // absent rather than refusing to update.
        let mut root = serde_json::Map::new();
        root.insert("env".to_string(), json!("garbage"));
        let merged = merge_env_updates(root, updates(&[("ANTHROPIC_API_KEY", Some("sk-z"))]));
        assert_eq!(
            merged.get("env"),
            Some(&json!({ "ANTHROPIC_API_KEY": "sk-z" }))
        );
    }
}
