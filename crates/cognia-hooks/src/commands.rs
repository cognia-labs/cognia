// Tauri commands that bridge TS callers into the Rust hooks runtime.
//
// The built-in agent fires hooks in-process from `claude::sidecar`. External
// agents (claude-code / codex / opencode) are parsed entirely in TS
// (`lib/ai/agent/external/manager.ts`) because the Rust `external_agent` module
// is a pure stdio pass-through — so TS calls `run_agent_hook` to reach the SAME
// settings.json hook runtime instead of duplicating it.
//
// The `workspace_trust_*` commands read and change the Host trust file
// (`trust::TrustStore`, ADR-0040 2026-11-24 amendment, D07–D09, D23). The
// desktop renderer calls them as Tauri commands; a paired owner device reaches
// the same functions on the host-admin plane (`cognia-companion-rpc`
// `rpc/host_admin.rs`), so trust is granted, revoked and switched in one place.

use serde::Serialize;
use serde_json::Value;

use super::audit::HookEntryAudit;
use super::trust::{TrustError, TrustListing, TrustRevocation, TrustStatus, TrustStore};
use super::{
    hook_event_name, load_effective_settings, managed_events_for, run_session_scoped,
    run_tool_scoped, without_native_claude_settings, HookAgentIdentity, HookDecision, HookEvent,
    NativeClaudeSettingsMode,
};

/// Wire shape returned to TS. `block` set ⇒ the caller should treat the action
/// as denied (only honoured on the permission path); `additionalContext` is a
/// prompt/context contribution; `warnings` are non-blocking diagnostics.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HookDecisionDto {
    pub block: Option<String>,
    pub additional_context: Option<String>,
    pub warnings: Vec<String>,
    /// Each configured entry's record for this fire; the caller refines
    /// each effect against the entry point it ran on (`refineEntryEffect`).
    pub audit: Vec<HookEntryAudit>,
}

impl From<HookDecision> for HookDecisionDto {
    fn from(d: HookDecision) -> Self {
        Self {
            block: d.block,
            additional_context: d.additional_context,
            warnings: d.warnings,
            audit: d.audit,
        }
    }
}

/// Parse the PascalCase event name from TS into a `HookEvent`.
fn parse_event(event: &str) -> Option<HookEvent> {
    serde_json::from_value::<HookEvent>(Value::String(event.to_string())).ok()
}

/// The hook events at which a managed settings group applies to an agent
/// (ADR-0040, 2026-11-24 amendment, D12, D24). The renderer asks before it
/// starts an external agent: a guard the agent's protocol cannot enforce
/// refuses the session, and one it can enforce only by asking makes the
/// adapter ask. `agent_kind` / `agent_ref` are what a group's `agents`
/// selector is tested against.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn managed_hook_events(
    cwd: Option<String>,
    agent_kind: Option<String>,
    agent_ref: Option<String>,
) -> Result<Vec<String>, String> {
    let settings = load_effective_settings(cwd.as_deref());
    let identity = HookAgentIdentity {
        kind: agent_kind,
        agent_ref,
    };
    Ok(managed_events_for(&settings.merged, &identity))
}

/// Run a settings.json hook for an external-agent lifecycle event.
///
/// - `event`: PascalCase `HookEvent` (e.g. "PreToolUse", "PostToolUse", "Stop").
/// - `tool_name`: when present, the hook is tool-scoped (matcher tested against it);
///   when absent it is session-scoped.
/// - `cwd`: project dir; project/local hooks load only if it is a trusted workspace.
/// - `agent_kind` / `agent_ref`: which agent produced the event. Reaches the hook
///   script as top-level payload fields and is what a group's `agents` selector
///   is tested against. Optional so a caller that genuinely has no identity
///   (and accepts never matching a narrowed hook) can omit it.
/// - `payload`: event-specific fields merged into the hook payload `fields`.
/// - `native_claude_settings`: when this external agent is Claude Code running
///   its own Claude settings natively (`"shared"` or `"isolated"`), omit only
///   the plain Claude settings groups it already runs itself while keeping
///   `.cognia/config.json`, `plugin`, `builtin`, `managed-failure`, and
///   Cognia-extended groups.
#[cfg_attr(feature = "tauri-host", tauri::command)]
#[allow(clippy::too_many_arguments)]
pub async fn run_agent_hook(
    event: String,
    session_id: String,
    cwd: Option<String>,
    tool_name: Option<String>,
    agent_kind: Option<String>,
    agent_ref: Option<String>,
    payload: Option<Value>,
    native_claude_settings: Option<NativeClaudeSettingsMode>,
) -> Result<HookDecisionDto, String> {
    let Some(hook_event) = parse_event(&event) else {
        return Err(format!("unknown hook event: {event}"));
    };
    let loaded = load_effective_settings(cwd.as_deref());
    let settings = match native_claude_settings {
        Some(mode) => without_native_claude_settings(&loaded, mode),
        None => loaded,
    };
    let resolved_cwd = &settings.trusted_cwd;
    let fields = payload.unwrap_or(Value::Null);
    let identity = HookAgentIdentity {
        kind: agent_kind,
        agent_ref,
    };

    // `resolved_cwd` is `Some` only when the folder passed the trust gate, so
    // hook scripts may treat its presence as host-verified trust.
    let cwd_trusted = resolved_cwd.is_some();
    let decision = match &tool_name {
        Some(tool) => {
            run_tool_scoped(
                &settings,
                hook_event,
                &session_id,
                resolved_cwd.as_deref(),
                cwd_trusted,
                tool,
                identity,
                fields,
            )
            .await
        }
        None => {
            run_session_scoped(
                &settings,
                hook_event,
                &session_id,
                resolved_cwd.as_deref(),
                cwd_trusted,
                identity,
                fields,
            )
            .await
        }
    };

    // The log keeps each warning's fixed phrase only, never the hook output a
    // warning names after it; the caller shows the warning itself.
    for w in &decision.warnings {
        let phrase = w.split_once(": ").map_or(w.as_str(), |(phrase, _)| phrase);
        log::warn!("run_agent_hook[{}]: {phrase}", hook_event_name(hook_event));
    }
    Ok(decision.into())
}

/// Run one operation on the Host trust store off the async workers: each one
/// stats or rewrites a file.
async fn on_host_store<T: Send + 'static>(
    op: impl FnOnce(TrustStore) -> Result<T, TrustError> + Send + 'static,
) -> Result<T, String> {
    let store = TrustStore::host_or_err().map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || op(store))
        .await
        .map_err(|e| format!("workspace trust task failed: {e}"))?
        .map_err(|e| e.to_string())
}

fn require_path(path: &str) -> Result<(), String> {
    if path.trim().is_empty() {
        Err("a folder path is required".to_string())
    } else {
        Ok(())
    }
}

/// Whether project content may run in `path`, and which entry decides it.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn workspace_trust_status(path: String) -> Result<TrustStatus, String> {
    require_path(&path)?;
    on_host_store(move |store| Ok(store.status(&path))).await
}

/// The most folders one [`workspace_trust_status_list`] call answers for.
pub const TRUST_STATUS_LIST_MAX: usize = 256;

/// [`workspace_trust_status`] for many folders at once, in the order asked: a
/// list of workspaces asks one question instead of one per folder.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn workspace_trust_status_list(paths: Vec<String>) -> Result<Vec<TrustStatus>, String> {
    if paths.len() > TRUST_STATUS_LIST_MAX {
        return Err(format!("at most {TRUST_STATUS_LIST_MAX} folders per call"));
    }
    for path in &paths {
        require_path(path)?;
    }
    on_host_store(move |store| Ok(paths.iter().map(|path| store.status(path)).collect())).await
}

/// The whole trust file: where it lives, the switch, every trusted folder.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn workspace_trust_get() -> Result<TrustListing, String> {
    on_host_store(|store| Ok(store.listing())).await
}

/// Trust `path` (its repository root when it is inside one).
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn workspace_trust_grant(path: String) -> Result<TrustStatus, String> {
    require_path(&path)?;
    on_host_store(move |store| store.grant(&path)).await
}

/// Withdraw trust from `path`: every entry that covers it goes. A running turn
/// sees it at its next tool call.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn workspace_trust_revoke(path: String) -> Result<TrustRevocation, String> {
    require_path(&path)?;
    on_host_store(move |store| store.revoke_with_status(&path)).await
}

/// Turn workspace trust enforcement on or off for every runner on this Host
///. Off lets project content run everywhere without trusting anything.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn workspace_trust_set_enforce(enforce: bool) -> Result<TrustListing, String> {
    on_host_store(move |store| {
        store.set_enforce(enforce)?;
        Ok(store.listing())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_event_roundtrips_known_events() {
        assert_eq!(parse_event("PreToolUse"), Some(HookEvent::PreToolUse));
        assert_eq!(parse_event("PostToolUse"), Some(HookEvent::PostToolUse));
        assert_eq!(parse_event("Stop"), Some(HookEvent::Stop));
        assert_eq!(parse_event("SessionStart"), Some(HookEvent::SessionStart));
        assert_eq!(parse_event("Setup"), Some(HookEvent::Setup));
        assert_eq!(parse_event("SubagentStart"), Some(HookEvent::SubagentStart));
        assert_eq!(
            parse_event("DirectoryAdded"),
            Some(HookEvent::DirectoryAdded)
        );
        assert_eq!(
            parse_event("MessageDisplay"),
            Some(HookEvent::MessageDisplay)
        );
        assert_eq!(parse_event("nope"), None);
    }

    #[test]
    fn dto_maps_all_fields() {
        let record = HookEntryAudit::unmatched(
            crate::audit::HookEntryRef {
                entry_id: "hk_1".into(),
                event: "Stop".into(),
                ..Default::default()
            },
            crate::audit::HookUnmatchedBy::Agents,
        );
        let decision = HookDecision {
            block: Some("denied".into()),
            additional_context: Some("ctx".into()),
            warnings: vec!["w1".into()],
            audit: vec![record.clone()],
        };
        let dto: HookDecisionDto = decision.into();
        assert_eq!(dto.block.as_deref(), Some("denied"));
        assert_eq!(dto.additional_context.as_deref(), Some("ctx"));
        assert_eq!(dto.warnings, vec!["w1".to_string()]);
        assert_eq!(dto.audit, vec![record]);
    }

    #[tokio::test]
    async fn trust_commands_refuse_an_empty_path_before_touching_the_file() {
        for result in [
            workspace_trust_status("  ".into()).await.map(|_| ()),
            workspace_trust_grant(String::new()).await.map(|_| ()),
            workspace_trust_revoke(" ".into()).await.map(|_| ()),
        ] {
            assert_eq!(result.unwrap_err(), "a folder path is required");
        }
        assert_eq!(
            workspace_trust_status_list(vec!["/repo".into(), " ".into()]).await.unwrap_err(),
            "a folder path is required"
        );
        assert_eq!(
            workspace_trust_status_list(vec!["/repo".into(); TRUST_STATUS_LIST_MAX + 1])
                .await
                .unwrap_err(),
            "at most 256 folders per call"
        );
    }

    #[tokio::test]
    async fn a_list_of_folders_gets_each_folders_own_answer_in_order() {
        let paths = vec!["/nowhere/b".to_string(), "/nowhere/a".into(), "/nowhere/b".into()];
        let listed = workspace_trust_status_list(paths.clone()).await.unwrap();
        assert_eq!(listed.iter().map(|status| status.path.clone()).collect::<Vec<_>>(), paths);
        for status in listed {
            assert_eq!(workspace_trust_status(status.path.clone()).await.unwrap(), status);
        }
    }

    #[test]
    fn dto_serializes_camel_case() {
        let dto = HookDecisionDto {
            block: None,
            additional_context: Some("hi".into()),
            warnings: vec![],
            audit: vec![],
        };
        let json = serde_json::to_string(&dto).unwrap();
        assert!(json.contains("additionalContext"));
        assert!(!json.contains("additional_context"));
        assert!(json.contains(r#""audit":[]"#));
    }

    #[test]
    fn without_native_claude_settings_keeps_cognia_config_managed_failure_and_extensions() {
        let mut settings = crate::settings::EffectiveSettings {
            // What `load_effective_settings_from` records: `$CLAUDE_CONFIG_DIR`
            // stands in for `~/.claude` here.
            claude_settings_origins: vec![
                "/home/u/.config/claude/settings.json".into(),
                "/repo/.claude/settings.json".into(),
                "/repo/.claude/settings.local.json".into(),
            ],
            ..Default::default()
        };
        settings.merged.hooks = Some(serde_json::json!({
            "PreToolUse": [
                { "source": "managed", "origin": "managed-failure", "hooks": [{ "type": "managed-failure", "reason": "corrupt" }] },
                { "source": "managed", "origin": "/etc/claude-code/managed-settings.json", "hooks": [{ "type": "command", "command": "plain-managed" }] },
                { "source": "managed", "origin": "/etc/claude-code/managed-settings.json", "toolKinds": "execute", "hooks": [{ "type": "command", "command": "cognia-managed" }] },
                { "source": "user", "origin": "/home/u/.config/claude/settings.json", "hooks": [{ "type": "command", "command": "claude-user" }] },
                { "source": "user", "origin": "/home/u/.cognia/config.json", "hooks": [{ "type": "command", "command": "cognia-user" }] },
                // Named settings.json, but not a file the scopes were read from.
                { "source": "user", "origin": "/home/u/tools/settings.json", "hooks": [{ "type": "command", "command": "other-user" }] },
                { "source": "project", "origin": "/repo/.claude/settings.json", "hooks": [{ "type": "command", "command": "claude-project" }] },
                { "source": "project", "origin": "/repo/.cognia/config.json", "hooks": [{ "type": "command", "command": "cognia-project" }] },
                { "source": "local", "origin": "/repo/.claude/settings.local.json", "hooks": [{ "type": "command", "command": "claude-local" }] },
                { "source": "plugin", "origin": "sec-plugin", "hooks": [{ "type": "command", "command": "pl" }] },
                { "source": "builtin", "origin": "command-auth-gate", "hooks": [{ "type": "command", "command": "b" }] }
            ]
        }));
        let shared = without_native_claude_settings(&settings, NativeClaudeSettingsMode::Shared);
        let shared_hooks = shared.merged.hooks.unwrap();
        let shared_origins: Vec<&str> = shared_hooks["PreToolUse"]
            .as_array()
            .unwrap()
            .iter()
            .map(|g| g["origin"].as_str().unwrap())
            .collect();
        assert_eq!(
            shared_origins,
            [
                "managed-failure",
                "/etc/claude-code/managed-settings.json", // kept because toolKinds is Cognia-only
                "/home/u/.cognia/config.json",
                "/home/u/tools/settings.json",
                "/repo/.cognia/config.json",
                "sec-plugin",
                "command-auth-gate",
            ]
        );

        let isolated =
            without_native_claude_settings(&settings, NativeClaudeSettingsMode::Isolated);
        let isolated_hooks = isolated.merged.hooks.unwrap();
        let isolated_origins: Vec<&str> = isolated_hooks["PreToolUse"]
            .as_array()
            .unwrap()
            .iter()
            .map(|g| g["origin"].as_str().unwrap())
            .collect();
        assert!(isolated_origins.contains(&"/home/u/.config/claude/settings.json"));
        assert!(isolated_origins.contains(&"/repo/.claude/settings.local.json"));
        assert!(isolated_origins.contains(&"/repo/.claude/settings.json"));
        assert!(isolated_origins.contains(&"managed-failure"));
    }
}
