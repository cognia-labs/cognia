// Hook framework types. Mirrors the subset of the Claude Code hooks schema
// we currently support.
//
// Reference: https://code.claude.com/docs/en/hooks

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub use crate::sources::HookSource;

/// Hook lifecycle events exposed by the pinned Claude Agent SDK. Execution
/// ownership is SDK-native for the built-in rail and host-native for external
/// adapters; the shared identity keeps settings round-trippable across both.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "PascalCase")]
pub enum HookEvent {
    PreToolUse,
    PostToolUse,
    UserPromptSubmit,
    Stop,
    Setup,
    SubagentStart,
    SubagentStop,
    SessionStart,
    SessionEnd,
    Notification,
    PreCompact,
    PostCompact,
    TaskCreated,
    TaskCompleted,
    PermissionRequest,
    PermissionDenied,
    WorktreeCreate,
    WorktreeRemove,
    FileChanged,
    DirectoryAdded,
    CwdChanged,
    InstructionsLoaded,
    ConfigChange,
    Elicitation,
    ElicitationResult,
    PostToolBatch,
    PostToolUseFailure,
    StopFailure,
    TeammateIdle,
    UserPromptExpansion,
    MessageDisplay,
    PreModelSwitch,
    PostModelSwitch,
    Interrupt,
    PreSkillShellCommand,
}

/// One hook block in `settings.json`'s `hooks.{Event}` array.
#[derive(Debug, Clone, Deserialize)]
pub struct HookGroup {
    /// Tool-name regex (or comma-separated literal) to match. None = match all.
    #[serde(default)]
    pub matcher: Option<String>,
    /// Agent selector, orthogonal to `matcher`: same syntax, tested against the
    /// event's `agent_kind` and `agent_ref`. None = match every agent.
    ///
    /// A cognia extension. Real Claude Code ignores the unknown key and will run
    /// the group unconditionally — the settings UI says so explicitly.
    #[serde(default)]
    pub agents: Option<String>,
    /// Tool-kind selector, orthogonal to `matcher`: same syntax, tested against
    /// the event's `tool_kind` (`hooks/tool-kinds.json`), so one group covers
    /// every agent's name for a shell or an edit (ADR-0040, D18). None = every
    /// call. A cognia extension Claude Code ignores, like `agents`.
    #[serde(default, rename = "toolKinds")]
    pub tool_kinds: Option<String>,
    /// Handlers run in parallel; their outcomes fold in config order.
    pub hooks: Vec<HookHandler>,
    /// Where the group came from. The merge (`sources::merge_hook_layers`)
    /// sets it on every group and replaces any value a file wrote, so a
    /// settings file cannot declare itself managed; it decides the entries'
    /// failure policy (`sources::policy_for_entry`, D04). Absent on a config a
    /// caller built itself, which then runs with the user policy.
    #[serde(default)]
    pub source: Option<HookSource>,
    /// The file or plugin the group came from, for diagnostics.
    #[serde(default)]
    pub origin: Option<String>,
}

/// A single handler entry inside a `HookGroup`. Webhook fields are unused
/// in Phase 1 but we deserialize them so settings.json still round-trips.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
#[allow(dead_code)]
pub enum HookHandler {
    /// Spawn a shell command with the JSON event payload on stdin.
    Command {
        command: String,
        #[serde(default)]
        timeout: Option<u64>, // seconds
        /// Fire-and-forget (`"async": true` in settings.json): spawn detached
        /// and never wait on the child — its output can neither block nor
        /// inject context. `is_async` because `async` is a Rust keyword.
        #[serde(rename = "async", default)]
        is_async: bool,
        /// A user entry asking to fail closed; the merge keeps it only in
        /// the user scope.
        #[serde(rename = "failClosed", default)]
        fail_closed: bool,
        /// Claude Code's failure policy (`"continue"` | `"block"`).
        #[serde(rename = "onFailure", default)]
        on_failure: Option<String>,
        /// Permission-rule filter evaluated on tool events (e.g. `"Bash(git *)"`).
        #[serde(rename = "if", default)]
        if_condition: Option<String>,
    },
    /// HTTP POST with the event payload as JSON body. Phase 2.
    Webhook {
        url: String,
        #[serde(default)]
        headers: std::collections::HashMap<String, String>,
        #[serde(rename = "allowedEnvVars", default)]
        allowed_env_vars: Vec<String>,
        #[serde(default)]
        timeout: Option<u64>,
        #[serde(rename = "failClosed", default)]
        fail_closed: bool,
        #[serde(rename = "onFailure", default)]
        on_failure: Option<String>,
        #[serde(rename = "if", default)]
        if_condition: Option<String>,
    },
    /// Claude Code's current settings name for an HTTP POST handler. The
    /// legacy Cognia `webhook` spelling remains accepted for compatibility.
    Http {
        url: String,
        #[serde(default)]
        headers: std::collections::HashMap<String, String>,
        #[serde(rename = "allowedEnvVars", default)]
        allowed_env_vars: Vec<String>,
        #[serde(default)]
        timeout: Option<u64>,
        #[serde(rename = "failClosed", default)]
        fail_closed: bool,
        #[serde(rename = "onFailure", default)]
        on_failure: Option<String>,
        #[serde(rename = "if", default)]
        if_condition: Option<String>,
    },
    /// Plugin handler (`{ type: "plugin", pluginId, hookId }`). Recognised so
    /// settings.json round-trips, but NOT executable on this rail: it needs the
    /// renderer round-trip only the sidecar can perform
    /// (`sidecar/dispatch/plugin-hook-exec.mjs`). Treated as unsupported here,
    /// which soft-allows with a warning.
    Plugin {
        #[serde(default)]
        plugin_id: String,
        #[serde(default)]
        hook_id: String,
        #[serde(rename = "failClosed", default)]
        fail_closed: bool,
        #[serde(rename = "onFailure", default)]
        on_failure: Option<String>,
        #[serde(rename = "if", default)]
        if_condition: Option<String>,
    },
    /// Model-backed handlers. Recognised so settings.json round-trips; they
    /// need the sidecar's nested model call, so this runner reports that it
    /// cannot run them — which a failing-closed entry turns into a block.
    Prompt {
        #[serde(rename = "failClosed", default)]
        fail_closed: bool,
        #[serde(rename = "onFailure", default)]
        on_failure: Option<String>,
        #[serde(rename = "if", default)]
        if_condition: Option<String>,
    },
    Agent {
        #[serde(rename = "failClosed", default)]
        fail_closed: bool,
        #[serde(rename = "onFailure", default)]
        on_failure: Option<String>,
        #[serde(rename = "if", default)]
        if_condition: Option<String>,
    },
    McpTool {
        #[serde(rename = "failClosed", default)]
        fail_closed: bool,
        #[serde(rename = "onFailure", default)]
        on_failure: Option<String>,
        #[serde(rename = "if", default)]
        if_condition: Option<String>,
    },
    /// The block a managed scope that could not be read stands for
    /// (`sources::with_managed_failure`). Honoured only in a managed group;
    /// the merge is the only thing that places one there.
    #[serde(rename = "managed-failure")]
    ManagedFailure {
        #[serde(default)]
        reason: String,
    },
    /// An enabled guard that the Host could not materialize.
    #[serde(rename = "builtin-unavailable")]
    BuiltinUnavailable { reason: String },
    /// A handler kind this version cannot run. The entry policy governs the skip.
    #[serde(other)]
    Unsupported,
}

impl HookHandler {
    /// Whether the entry asked to fail closed (`failClosed: true` or `onFailure: "block"`).
    pub fn fail_closed(&self) -> bool {
        match self {
            HookHandler::Command {
                fail_closed,
                on_failure,
                ..
            }
            | HookHandler::Webhook {
                fail_closed,
                on_failure,
                ..
            }
            | HookHandler::Http {
                fail_closed,
                on_failure,
                ..
            }
            | HookHandler::Plugin {
                fail_closed,
                on_failure,
                ..
            }
            | HookHandler::Prompt {
                fail_closed,
                on_failure,
                ..
            }
            | HookHandler::Agent {
                fail_closed,
                on_failure,
                ..
            }
            | HookHandler::McpTool {
                fail_closed,
                on_failure,
                ..
            } => *fail_closed || on_failure.as_deref() == Some("block"),
            HookHandler::ManagedFailure { .. }
            | HookHandler::BuiltinUnavailable { .. }
            | HookHandler::Unsupported => false,
        }
    }

    /// The handler's `if` permission-rule condition, if configured.
    pub fn if_condition(&self) -> Option<&str> {
        match self {
            HookHandler::Command { if_condition, .. }
            | HookHandler::Webhook { if_condition, .. }
            | HookHandler::Http { if_condition, .. }
            | HookHandler::Plugin { if_condition, .. }
            | HookHandler::Prompt { if_condition, .. }
            | HookHandler::Agent { if_condition, .. }
            | HookHandler::McpTool { if_condition, .. } => if_condition.as_deref(),
            HookHandler::ManagedFailure { .. }
            | HookHandler::BuiltinUnavailable { .. }
            | HookHandler::Unsupported => None,
        }
    }
}

/// Whether `onFailure: "block"` applies to `event_name` for `handler_type`
/// (matches Claude Code settings.json contract and `@cognia/hooks-kernel`).
pub fn on_failure_blocks_event_name(event_name: &str, handler_type: Option<&str>) -> bool {
    if matches!(
        event_name,
        "Stop" | "SubagentStop" | "TaskCompleted" | "TeammateIdle"
    ) {
        return false;
    }
    if handler_type == Some("mcp_tool") && matches!(event_name, "Setup" | "SessionStart") {
        return false;
    }
    true
}

/// How a handler failed to reach a decision. Each kind reads differently in the
/// warning and, under a fail-closed policy, in the block reason (ADR-0040,
/// 2026-11-24 amendment, D06). The texts are shared with the TypeScript kernel
/// (`packages/hooks-kernel/src/failure.ts`) through
/// `hooks/failure-contract-conformance.json`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HookFailureKind {
    Timeout,
    NotStarted,
    Exit,
    Crash,
    HttpStatus,
    Network,
    Invalid,
    Unavailable,
}

/// Result of running a single handler.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HookOutcome {
    /// Handler exited 0 with no JSON output. Allow.
    Allow,
    /// Handler exited 0 with JSON (or plain) output carrying extra context.
    AllowWithContext { additional_context: String },
    /// Handler exited 2 (or answered deny). Block.
    Block { reason: String },
    /// Handler did not reach a decision; `warning` names how.
    Failed {
        kind: HookFailureKind,
        warning: String,
    },
    /// A failure the entry's policy turned into a block. The warning stays.
    FailedClosed { warning: String, reason: String },
}

fn with_detail(text: &str, detail: &str) -> String {
    let detail = detail.trim();
    if detail.is_empty() {
        text.to_string()
    } else {
        format!("{text}: {detail}")
    }
}

impl HookOutcome {
    fn failed(kind: HookFailureKind, warning: String) -> Self {
        HookOutcome::Failed { kind, warning }
    }

    pub fn timeout(timeout_ms: u64) -> Self {
        Self::failed(
            HookFailureKind::Timeout,
            format!("hook did not finish within {timeout_ms} ms"),
        )
    }

    pub fn not_started(detail: impl std::fmt::Display) -> Self {
        Self::failed(
            HookFailureKind::NotStarted,
            with_detail("hook could not be started", &detail.to_string()),
        )
    }

    pub fn exit(code: i32, detail: Option<&str>) -> Self {
        Self::failed(
            HookFailureKind::Exit,
            with_detail(
                &format!("hook exited with code {code}"),
                detail.unwrap_or(""),
            ),
        )
    }

    pub fn crash(detail: impl std::fmt::Display) -> Self {
        Self::failed(
            HookFailureKind::Crash,
            with_detail("hook crashed", &detail.to_string()),
        )
    }

    pub fn http_status(status: u16) -> Self {
        Self::failed(
            HookFailureKind::HttpStatus,
            format!("hook endpoint answered HTTP {status}"),
        )
    }

    pub fn network(detail: impl std::fmt::Display) -> Self {
        Self::failed(
            HookFailureKind::Network,
            with_detail("hook endpoint could not be reached", &detail.to_string()),
        )
    }

    pub fn invalid(detail: impl std::fmt::Display) -> Self {
        Self::failed(
            HookFailureKind::Invalid,
            with_detail("hook entry is invalid", &detail.to_string()),
        )
    }

    pub fn unavailable(handler_type: &str) -> Self {
        Self::failed(
            HookFailureKind::Unavailable,
            format!("hook type {handler_type} cannot run on this runner"),
        )
    }
}

/// Where an entry's failures count: `Managed` entries (and entries marked
/// `fail_closed`) block whenever they fail to reach a decision; any other entry
/// blocks only by exiting 2 or answering deny.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PolicyClass {
    #[default]
    User,
    Managed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct HookPolicy {
    pub policy_class: PolicyClass,
    pub fail_closed: bool,
}

pub const MANAGED_FAILURE_PREFIX: &str = "Managed hook failed closed";
pub const FAIL_CLOSED_FAILURE_PREFIX: &str = "Hook failed closed";

/// Turn a failed outcome into a block when the entry's policy says failures
/// block. Every other outcome is returned unchanged.
pub fn apply_failure_contract(policy: HookPolicy, outcome: HookOutcome) -> HookOutcome {
    match outcome {
        HookOutcome::Failed { warning, .. } if policy.policy_class == PolicyClass::Managed => {
            let reason = format!("{MANAGED_FAILURE_PREFIX}: {warning}");
            HookOutcome::FailedClosed { warning, reason }
        }
        HookOutcome::Failed { warning, .. } if policy.fail_closed => {
            let reason = format!("{FAIL_CLOSED_FAILURE_PREFIX}: {warning}");
            HookOutcome::FailedClosed { warning, reason }
        }
        other => other,
    }
}

/// Aggregate decision from running all handlers in a group / for an event.
#[derive(Debug, Clone, Default)]
pub struct HookDecision {
    /// Set when any handler blocked. The string is the user-facing reason.
    pub block: Option<String>,
    /// Concatenated `additionalContext` strings, in handler order, separated by
    /// `\n\n`.
    pub additional_context: Option<String>,
    /// Diagnostic warnings (failures that did not block, and the failures a
    /// fail-closed policy turned into the block).
    pub warnings: Vec<String>,
    /// One record per configured entry of the event, in config order:
    /// unmatched, skipped or ran, under the entry's stable id. Carries no
    /// hook output.
    pub audit: Vec<crate::audit::HookEntryAudit>,
}

impl HookDecision {
    pub fn merge(&mut self, outcome: HookOutcome) {
        match outcome {
            HookOutcome::Allow => {}
            HookOutcome::AllowWithContext { additional_context } => {
                match self.additional_context.as_mut() {
                    Some(existing) => {
                        existing.push_str("\n\n");
                        existing.push_str(&additional_context);
                    }
                    None => self.additional_context = Some(additional_context),
                }
            }
            HookOutcome::Block { reason } => {
                // First block wins — keep the earliest reason.
                if self.block.is_none() {
                    self.block = Some(reason);
                }
            }
            HookOutcome::Failed { warning, .. } => self.warnings.push(warning),
            HookOutcome::FailedClosed { warning, reason } => {
                self.warnings.push(warning);
                if self.block.is_none() {
                    self.block = Some(reason);
                }
            }
        }
    }

    /// Fold outcomes in config order. Folding stops at the first block, so a
    /// handler after it can no longer add context to an action that will not
    /// happen — the same rule as the TypeScript kernel's `foldOutcomes`.
    pub fn fold(outcomes: impl IntoIterator<Item = HookOutcome>) -> Self {
        let mut decision = HookDecision::default();
        for outcome in outcomes {
            if decision.is_blocked() {
                break;
            }
            decision.merge(outcome);
        }
        decision
    }

    pub fn is_blocked(&self) -> bool {
        self.block.is_some()
    }
}

/// Which agent a lifecycle event came from. Mirrors the TS `HookAgentKind`
/// union plus its free-form companion; both reach a hook script as top-level
/// payload fields (`agent_kind` / `agent_ref`) and are what the `agents`
/// selector on a `HookGroup` is tested against.
///
/// Kept as `Option<String>` rather than an enum: an unknown kind from a future
/// TS release must round-trip and simply fail to match, never abort the event.
#[derive(Debug, Clone, Default)]
pub struct HookAgentIdentity {
    pub kind: Option<String>,
    pub agent_ref: Option<String>,
}

impl HookAgentIdentity {
    /// The strings an `agents` selector may match: the kind and the ref.
    pub fn match_targets(&self) -> Vec<&str> {
        [self.kind.as_deref(), self.agent_ref.as_deref()]
            .into_iter()
            .flatten()
            .filter(|s| !s.is_empty())
            .collect()
    }
}

/// Event payload pumped to a `command` handler on stdin. Mirrors the shape
/// Claude Code uses, minus session/transcript fields we don't have here.
#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub struct HookEventPayload {
    pub hook_event_name: String,
    pub session_id: String,
    pub cwd: Option<String>,
    /// `cwd` already survived the Host trust store (`trust::TrustStore`) —
    /// hook scripts that read repository-controlled files may act on it
    /// without re-checking. `false` means the caller never trust-filtered the
    /// path (or had none), so repo content under it stays inert.
    pub cwd_trusted: bool,
    /// Which agent produced the event. Omitted from the JSON when unknown so a
    /// hook script can distinguish "no identity" from "identity is empty".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_kind: Option<String>,
    /// Free-form identity within `agent_kind` (teammate id, subagent def id...).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_ref: Option<String>,
    /// Free-form bag of event-specific fields (prompt text, tool name + input, etc.).
    /// Tool-scoped callers may include `tool_provenance` — `{kind, source, declared_by}`
    /// naming the surface and artifact that declared the tool (builtin/plugin/mcp/agent).
    /// This layer is a pass-through: provenance is resolved by the caller, which
    /// owns the tool registry (sidecar manifest, external-agent surface).
    #[serde(flatten)]
    pub fields: Value,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deserializes_new_sdk_events() {
        for (name, expected) in [
            ("Setup", HookEvent::Setup),
            ("SubagentStart", HookEvent::SubagentStart),
            ("DirectoryAdded", HookEvent::DirectoryAdded),
            ("MessageDisplay", HookEvent::MessageDisplay),
            ("PreModelSwitch", HookEvent::PreModelSwitch),
            ("PostModelSwitch", HookEvent::PostModelSwitch),
            ("Interrupt", HookEvent::Interrupt),
            ("PreSkillShellCommand", HookEvent::PreSkillShellCommand),
        ] {
            let event: HookEvent = serde_json::from_value(Value::String(name.into())).unwrap();
            assert_eq!(event, expected);
        }
    }

    #[test]
    fn fields_flatten_preserves_tool_provenance() {
        // `run_agent_hook` callers put `tool_provenance` into `fields`; the
        // serde flatten must surface it as a top-level key on the JSON a hook
        // script reads from stdin.
        let payload = HookEventPayload {
            hook_event_name: "PreToolUse".into(),
            session_id: "s1".into(),
            cwd: None,
            cwd_trusted: false,
            agent_kind: None,
            agent_ref: None,
            fields: serde_json::json!({
                "tool_name": "mcp__github__create_issue",
                "tool_provenance": { "kind": "mcp", "source": "github", "declared_by": "/repo/.mcp.json" }
            }),
        };
        let json = serde_json::to_value(&payload).unwrap();
        assert_eq!(json["tool_provenance"]["kind"], "mcp");
        assert_eq!(json["tool_provenance"]["source"], "github");
        assert_eq!(json["tool_name"], "mcp__github__create_issue");
    }

    #[test]
    fn deserializes_canonical_http_and_legacy_webhook_handlers() {
        let http: HookHandler = serde_json::from_value(serde_json::json!({
            "type": "http",
            "url": "https://example.test/hook"
        }))
        .unwrap();
        let webhook: HookHandler = serde_json::from_value(serde_json::json!({
            "type": "webhook",
            "url": "https://example.test/hook"
        }))
        .unwrap();

        assert!(matches!(http, HookHandler::Http { .. }));
        assert!(matches!(webhook, HookHandler::Webhook { .. }));
    }

    #[test]
    fn a_group_reads_the_source_the_merge_wrote_and_handlers_read_fail_closed() {
        let group: HookGroup = serde_json::from_value(serde_json::json!({
            "source": "managed",
            "origin": "/etc/claude-code/managed-settings.json",
            "hooks": [
                { "type": "command", "command": "a", "failClosed": true },
                { "type": "prompt", "prompt": "p" },
                { "type": "managed-failure", "reason": "broken" },
                { "type": "future-kind", "x": 1 }
            ]
        }))
        .unwrap();
        assert_eq!(group.source, Some(HookSource::Managed));
        assert!(group.hooks[0].fail_closed());
        assert!(!group.hooks[1].fail_closed());
        assert!(
            matches!(&group.hooks[2], HookHandler::ManagedFailure { reason } if reason == "broken")
        );
        assert!(matches!(group.hooks[3], HookHandler::Unsupported));

        let bare: HookGroup = serde_json::from_value(serde_json::json!({ "hooks": [] })).unwrap();
        assert_eq!(bare.source, None);
    }
}
