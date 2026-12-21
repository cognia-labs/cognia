// Host-native compatibility hook dispatcher (ADR-0196: moved out of
// `src-tauri/src/hooks`, which re-exports this crate at its old path). The built-in Claude Agent SDK
// rail executes settings hooks inside the Node sidecar so every event has one
// owner and SDK input/output semantics are preserved. Rust remains the shared
// executor for external-agent adapters and direct compatibility commands.

pub mod audit;
pub mod builtin;
pub mod command;
pub mod commands;
pub mod host;
pub mod settings;
pub mod settings_patch;
pub mod sources;
pub mod trust;
pub mod types;
pub mod webhook;

use fancy_regex::Regex;
use serde_json::Value;

pub use sources::{policy_for_entry, HookDiagnostic, HookSource};
pub use types::{
    apply_failure_contract, HookAgentIdentity, HookDecision, HookEvent, HookEventPayload,
    HookFailureKind, HookGroup, HookHandler, HookOutcome, HookPolicy, PolicyClass,
};

use std::path::PathBuf;

use crate::settings::{ClaudeSettings, EffectiveSettings};

/// Keep the policy even when the handler itself is unreadable or unknown.
struct EventEntry {
    entry: audit::HookEntryRef,
    policy: HookPolicy,
    handler: Result<HookHandler, String>,
}

/// One group of an event: its selectors and source (`hooks` left empty) and
/// each of its entries.
struct EventGroup {
    group: HookGroup,
    entries: Vec<EventEntry>,
}

/// Pull the groups for `event` out of a `ClaudeSettings`, each handler read on
/// its own, so one this runner cannot read is reported as invalid instead of
/// taking its group down with it. A group that is not an object holding a
/// `hooks` array has no entries; an empty vec when the event has no hooks.
fn groups_for_event(settings: &ClaudeSettings, event_name: &str) -> Vec<EventGroup> {
    let Some(hooks) = settings.hooks.as_ref() else {
        return Vec::new();
    };
    let Some(arr) = hooks.get(event_name).and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    let ids = audit::hook_entry_ids(event_name, arr);
    arr.iter()
        .zip(ids)
        .filter_map(|(raw, ids)| {
            let record = raw.as_object()?;
            let handlers = record.get("hooks").and_then(Value::as_array)?;
            if handlers.is_empty() {
                return None;
            }
            let mut selectors = record.clone();
            selectors.insert("hooks".into(), Value::Array(Vec::new()));
            let group = serde_json::from_value::<HookGroup>(Value::Object(selectors));
            // Read on its own: a group whose selectors cannot be read keeps
            // the source the merge gave it, and with it its failure policy.
            let source = record
                .get("source")
                .and_then(|source| serde_json::from_value::<HookSource>(source.clone()).ok());
            let entries = handlers
                .iter()
                .zip(ids)
                .map(|(handler, entry_id)| {
                    let handler_type = handler
                        .get("type")
                        .and_then(Value::as_str)
                        .map(String::from);
                    let fail_closed = handler.get("failClosed") == Some(&Value::Bool(true))
                        || (handler.get("onFailure").and_then(Value::as_str) == Some("block")
                            && types::on_failure_blocks_event_name(
                                event_name,
                                handler_type.as_deref(),
                            ));
                    EventEntry {
                        entry: audit::HookEntryRef {
                            entry_id,
                            event: event_name.to_string(),
                            source,
                            origin: record
                                .get("origin")
                                .and_then(Value::as_str)
                                .map(String::from),
                            handler_type,
                        },
                        policy: policy_for_entry(source, fail_closed),
                        handler: match &group {
                            Err(error) => Err(format!("group: {error}")),
                            Ok(_) => serde_json::from_value::<HookHandler>(handler.clone())
                                .map_err(|error| error.to_string()),
                        },
                    }
                })
                .collect();
            // A group whose selectors cannot be read applies to every fire, so
            // its entries say so on each one rather than vanish.
            let group = group.unwrap_or(HookGroup {
                matcher: None,
                agents: None,
                tool_kinds: None,
                hooks: Vec::new(),
                source,
                origin: None,
            });
            Some(EventGroup { group, entries })
        })
        .collect()
}

/// The selector that keeps `group` from applying to this fire, or `None` when
/// it applies (the TypeScript kernel's `groupExclusion`).
fn group_exclusion(
    group: &HookGroup,
    target: Option<&str>,
    narrow: bool,
    tool_kind: Option<&str>,
    identity: &HookAgentIdentity,
) -> Option<audit::HookUnmatchedBy> {
    // `None` target: the event takes no matcher, so a configured one is ignored.
    if target.is_some_and(|target| !matcher_matches_with(group.matcher.as_deref(), target, narrow))
    {
        return Some(audit::HookUnmatchedBy::Matcher);
    }
    if !tool_kinds_match(group.tool_kinds.as_deref(), tool_kind) {
        return Some(audit::HookUnmatchedBy::ToolKinds);
    }
    if !agents_match(group.agents.as_deref(), identity) {
        return Some(audit::HookUnmatchedBy::Agents);
    }
    None
}

/// Test whether a hook group's matcher applies to the given target name.
///
/// The canonical rule lives in `sidecar/dispatch/agent-hooks.mjs` — that is the
/// rail the built-in agent runs on and the one users' existing Claude Code
/// settings were written against. This is a port of it, and the shared table in
/// `hooks/matcher-conformance.json` is asserted by all three runners' tests so
/// the ports cannot drift again.
///
///   - omitted / `""` / `"*"` → match everything
///   - `[A-Za-z0-9_-, |]` only → exact set, split on `[|,]`, alternatives trimmed
///   - anything else → unanchored regex; an invalid regex matches nothing
///
/// The regex is `fancy_regex`, so lookaround and backreferences read as the
/// JavaScript `RegExp` the TypeScript kernel uses reads them. One edge
/// stays apart: `\d` and `\w` are Unicode-aware here and ASCII-only there,
/// which no tool name or event field tells apart.
///
/// `narrow` tightens the exact-set alphabet to `[A-Za-z0-9_|]` (split on `|`
/// only). Used for `FileChanged` / `StopFailure`, whose targets are file paths
/// and error strings: their punctuation must stay regex-significant instead of
/// being read as list separators.
fn matcher_matches_with(matcher: Option<&str>, target: &str, narrow: bool) -> bool {
    let Some(m) = matcher else {
        return true;
    };
    let m = m.trim();
    if m.is_empty() || m == "*" {
        return true;
    }
    let in_exact_alphabet = m.chars().all(|c| {
        c.is_ascii_alphanumeric()
            || c == '_'
            || c == '|'
            || (!narrow && (c == '-' || c == ',' || c == ' '))
    });
    if in_exact_alphabet {
        let alts: Vec<&str> = if narrow {
            m.split('|').collect()
        } else {
            m.split(['|', ',']).collect()
        };
        return alts.iter().any(|alt| alt.trim() == target);
    }
    // Treat as regex. Unanchored, matching the JS `RegExp.test` the other two
    // rails use — anchoring here would silently narrow existing configs. A
    // pattern that hits the backtracking limit matches nothing, as an invalid
    // one does.
    match Regex::new(m) {
        Ok(re) => re.is_match(target).unwrap_or(false),
        Err(_) => false,
    }
}

/// The common case: {@link matcher_matches_with} with the wide exact-set alphabet.
fn matcher_matches(matcher: Option<&str>, target: &str) -> bool {
    matcher_matches_with(matcher, target, false)
}

/// The input field each event's matcher reads (the TypeScript kernel's
/// `HOOK_MATCH_FIELDS`, both pinned by `hooks/runner-conformance.json`).
const HOOK_MATCH_FIELDS: &[(&str, &str)] = &[
    ("PreToolUse", "tool_name"),
    ("PostToolUse", "tool_name"),
    ("PostToolUseFailure", "tool_name"),
    ("PermissionRequest", "tool_name"),
    ("PermissionDenied", "tool_name"),
    ("Notification", "notification_type"),
    ("UserPromptExpansion", "command"),
    ("SessionStart", "source"),
    ("SessionEnd", "reason"),
    ("Setup", "trigger"),
    ("StopFailure", "error"),
    ("PreCompact", "trigger"),
    ("PostCompact", "trigger"),
    ("SubagentStart", "agent_type"),
    ("SubagentStop", "agent_type"),
    ("FileChanged", "file_path"),
    ("DirectoryAdded", "source"),
    ("ConfigChange", "source"),
    ("InstructionsLoaded", "load_reason"),
    ("Elicitation", "mcp_server_name"),
    ("ElicitationResult", "mcp_server_name"),
    ("PreSkillShellCommand", "tool_name"),
];

/// The string an event's matcher is tested against, read from the hook input
///: the tool name for tool events, the event's own discriminator — a
/// session start's `source`, a compaction's `trigger` — for the rest. `None`
/// for an event that takes no matcher, so every group applies whatever its
/// matcher says; `Some("")` when the event takes one but the input carries no
/// such string.
pub fn hook_match_target(event_name: &str, input: &Value) -> Option<String> {
    let (_, field) = HOOK_MATCH_FIELDS
        .iter()
        .find(|(event, _)| *event == event_name)?;
    Some(
        input
            .get(*field)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
    )
}

/// True for the events whose matcher target is a path / free text rather than a
/// tool name, so the exact-set alphabet must be tightened.
fn uses_narrow_exact_set(event: HookEvent) -> bool {
    matches!(event, HookEvent::FileChanged | HookEvent::StopFailure)
}

/// Test a group's `agents` selector against the event's agent identity. An
/// absent selector matches everything, so every pre-existing config keeps its
/// behaviour. A present selector matches when it applies to EITHER the
/// `agent_kind` or the `agent_ref` — so `"teammate"` catches a whole class and
/// `"reviewer"` catches one named agent, without two separate fields.
///
/// An event with no identity at all never matches a present selector: a hook
/// that asked to be narrowed must not fire on an unidentified turn.
fn agents_match(selector: Option<&str>, identity: &HookAgentIdentity) -> bool {
    let Some(sel) = selector else {
        return true;
    };
    let sel = sel.trim();
    if sel.is_empty() || sel == "*" {
        return true;
    }
    identity
        .match_targets()
        .into_iter()
        .any(|t| matcher_matches(Some(sel), t))
}

/// Test a group's `toolKinds` selector against a fire's `tool_kind`, as
/// `toolKindsMatch` in the TypeScript kernel: absent, empty or `*` matches every
/// fire; a present selector never matches a fire without a kind.
fn tool_kinds_match(selector: Option<&str>, tool_kind: Option<&str>) -> bool {
    let Some(sel) = selector else {
        return true;
    };
    let sel = sel.trim();
    if sel.is_empty() || sel == "*" {
        return true;
    }
    tool_kind.is_some_and(|kind| !kind.is_empty() && matcher_matches(Some(sel), kind))
}

/// `hooks/tool-kinds.json`, the table the TypeScript kernel's constants equal.
const TOOL_KINDS_TABLE: &str = include_str!("../../../hooks/tool-kinds.json");

struct ToolKindTable {
    builtin_prefix: String,
    kinds: Vec<String>,
    aliases: std::collections::HashMap<String, String>,
    tools: std::collections::HashMap<String, String>,
}

fn tool_kind_table() -> &'static ToolKindTable {
    static TABLE: std::sync::OnceLock<ToolKindTable> = std::sync::OnceLock::new();
    TABLE.get_or_init(|| {
        let raw: Value = serde_json::from_str(TOOL_KINDS_TABLE).unwrap_or(Value::Null);
        let strings = |value: &Value| -> std::collections::HashMap<String, String> {
            value
                .as_object()
                .map(|map| {
                    map.iter()
                        .filter_map(|(name, entry)| {
                            let kind = entry
                                .as_str()
                                .or_else(|| entry.get("kind").and_then(Value::as_str))?;
                            Some((name.clone(), kind.to_string()))
                        })
                        .collect()
                })
                .unwrap_or_default()
        };
        ToolKindTable {
            builtin_prefix: raw["builtinToolPrefix"]
                .as_str()
                .unwrap_or_default()
                .to_string(),
            kinds: raw["kinds"]
                .as_array()
                .map(|kinds| {
                    kinds
                        .iter()
                        .filter_map(|kind| kind.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default(),
            aliases: strings(&raw["aliases"]),
            tools: strings(&raw["tools"]),
        }
    })
}

/// A call's canonical kind (`hookToolKind` in the TypeScript kernel): what the
/// agent declared, unless that is `other` or unknown; then the native name's
/// entry; then `other`.
pub fn hook_tool_kind(tool_name: Option<&str>, declared: Option<&str>) -> String {
    let table = tool_kind_table();
    let stated = declared.and_then(|kind| {
        if table.kinds.iter().any(|known| known == kind) {
            Some(kind.to_string())
        } else {
            table.aliases.get(kind).cloned()
        }
    });
    if let Some(kind) = stated.filter(|kind| kind != "other") {
        return kind;
    }
    // Cognia's own tools carry a server prefix on the Claude Agent SDK rail.
    tool_name
        .map(|name| {
            name.strip_prefix(table.builtin_prefix.as_str())
                .filter(|_| !table.builtin_prefix.is_empty())
                .unwrap_or(name)
        })
        .and_then(|name| table.tools.get(name).cloned())
        .unwrap_or_else(|| "other".to_string())
}

/// The hook events at which a managed group applies to `identity`, sorted
/// (ADR-0040, 2026-11-24 amendment, D12, D24): the guards a host must be able
/// to enforce before it starts an external agent. A managed scope that failed
/// to load counts, through the fail-closed groups `with_managed_failure` adds.
pub fn managed_events_for(settings: &ClaudeSettings, identity: &HookAgentIdentity) -> Vec<String> {
    let Some(Value::Object(hooks)) = settings.hooks.as_ref() else {
        return Vec::new();
    };
    let mut events: Vec<String> = hooks
        .keys()
        .filter(|event| {
            groups_for_event(settings, event)
                .iter()
                .any(|EventGroup { group, .. }| {
                    group.source == Some(HookSource::Managed)
                        && agents_match(group.agents.as_deref(), identity)
                })
        })
        .cloned()
        .collect();
    events.sort();
    events
}

fn glob_matches(pattern: &str, value: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let v: Vec<char> = value.chars().collect();
    let (mut pi, mut vi) = (0usize, 0usize);
    let (mut star_pi, mut star_vi) = (None, 0usize);
    while vi < v.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == v[vi]) {
            pi += 1;
            vi += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            pi += 1;
            star_vi = vi;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_vi += 1;
            vi = star_vi;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn rule_tool_matches(rule_tool: &str, tool_name: &str) -> bool {
    if rule_tool == "*" || rule_tool == tool_name {
        return true;
    }
    if rule_tool.contains('*') || rule_tool.contains('?') {
        return glob_matches(rule_tool, tool_name);
    }
    if let Some(rest) = rule_tool.strip_prefix("mcp__") {
        if !rest.contains("__") {
            return tool_name.starts_with(&format!("{rule_tool}__"));
        }
    }
    false
}

fn primary_tool_arg<'a>(
    tool_name: &str,
    input: Option<&'a serde_json::Map<String, Value>>,
) -> &'a str {
    let Some(map) = input else {
        return "";
    };
    let keys: &[&str] = match tool_name {
        "Bash" | "PowerShell" => &["command", "cmd"],
        "WebFetch" => &["url"],
        "WebSearch" => &["query"],
        "Glob" | "Grep" => &["pattern", "path"],
        _ => &[
            "file_path",
            "path",
            "notebook_path",
            "command",
            "url",
            "pattern",
            "query",
        ],
    };
    for key in keys {
        if let Some(val) = map.get(*key).and_then(Value::as_str) {
            return val;
        }
    }
    ""
}

fn extract_url_host(raw: &str) -> Option<String> {
    let after_scheme = raw.split_once("://").map(|(_, rest)| rest).unwrap_or(raw);
    let authority = after_scheme.split('/').next()?;
    let without_userinfo = authority
        .rsplit_once('@')
        .map(|(_, h)| h)
        .unwrap_or(authority);
    let host = if without_userinfo.starts_with('[') {
        without_userinfo.split(']').next()?.trim_start_matches('[')
    } else {
        without_userinfo.split(':').next()?
    };
    (!host.is_empty()).then(|| host.to_ascii_lowercase())
}

/// Evaluate a Claude Code hook `if` permission-rule condition (parity with
/// `@cognia/hooks-kernel` `ifConditionMatches`).
pub fn if_condition_matches(
    condition: Option<&str>,
    tool_name: Option<&str>,
    tool_input: Option<&Value>,
) -> bool {
    let Some(raw) = condition else {
        return true;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "*" {
        return true;
    }
    let Some(tool_name) = tool_name.filter(|s| !s.is_empty()) else {
        return false;
    };
    let Some(open) = trimmed.find('(') else {
        return rule_tool_matches(trimmed, tool_name);
    };
    if !trimmed.ends_with(')') {
        return false;
    }
    let rule_tool = trimmed[..open].trim();
    let specifier = trimmed[open + 1..trimmed.len() - 1].trim();
    if rule_tool.is_empty() || !rule_tool_matches(rule_tool, tool_name) {
        return false;
    }
    if specifier.is_empty() || specifier == "*" {
        return true;
    }
    let input_map = tool_input.and_then(Value::as_object);
    if let Some((param, pattern)) = specifier.split_once(':') {
        let param = param.trim();
        let pattern = pattern.trim();
        let valid_ident = !param.is_empty()
            && param
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
            && param
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_');
        if valid_ident {
            if param == "domain" {
                let raw_url = input_map
                    .and_then(|m| m.get("url"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                return extract_url_host(raw_url)
                    .is_some_and(|host| glob_matches(&pattern.to_ascii_lowercase(), &host));
            }
            if let Some(val) = input_map.and_then(|m| m.get(param)) {
                let text = match val {
                    Value::String(s) => s.clone(),
                    Value::Null => String::new(),
                    other => other.to_string(),
                };
                return glob_matches(pattern, &text);
            }
        }
    }
    let target = primary_tool_arg(tool_name, input_map);
    !target.is_empty() && glob_matches(specifier, target)
}

/// Run all hooks for `event` whose matcher applies to the event's target, read
/// from the payload ([`hook_match_target`]).
#[cfg(test)]
async fn run_event(
    settings: &ClaudeSettings,
    event: HookEvent,
    identity: &HookAgentIdentity,
    payload: &HookEventPayload,
) -> HookDecision {
    run_event_with_allowed_urls(settings, event, identity, payload, None).await
}

async fn run_event_with_allowed_urls(
    settings: &ClaudeSettings,
    event: HookEvent,
    identity: &HookAgentIdentity,
    payload: &HookEventPayload,
    allowed_http_hook_urls: Option<&[String]>,
) -> HookDecision {
    let groups = groups_for_event(settings, &payload.hook_event_name);
    if groups.is_empty() {
        return HookDecision::default();
    }
    let payload_json = match serde_json::to_string(payload) {
        Ok(s) => s,
        Err(e) => {
            return HookDecision::fold([HookOutcome::crash(format!(
                "payload could not be serialized: {e}"
            ))])
        }
    };
    // The fields a hook reads, flattened as it reads them.
    let payload_value: Value = serde_json::from_str(&payload_json).unwrap_or(Value::Null);
    let target = hook_match_target(&payload.hook_event_name, &payload_value);
    let tool_name = payload_value
        .get("tool_name")
        .and_then(Value::as_str)
        .map(String::from);
    let tool_input = payload_value.get("tool_input").cloned();
    let tool_kind = payload_value
        .get("tool_kind")
        .and_then(Value::as_str)
        .map(String::from);
    let narrow = uses_narrow_exact_set(event);
    // A command runs in the session's folder while the Host trusts it
    // and in the home directory otherwise, as the
    // sidecar and the CLI run theirs (`hooks/runner-conformance.json`): a
    // repository's own configuration never runs through a user's hook.
    let run_cwd = payload
        .cwd
        .clone()
        .filter(|cwd| payload.cwd_trusted && !cwd.is_empty())
        .or_else(|| dirs::home_dir().map(|home| home.to_string_lossy().into_owned()));
    let run_cwd = run_cwd.as_deref();
    // Every applicable handler runs — none can keep another from running — in
    // parallel, and the outcomes fold in config order (ADR-0040, 2026-11-24
    // amendment, D06; the TypeScript kernel's `runHookGroups`). Every entry,
    // applicable or not, leaves one record.
    let payload_json = payload_json.as_str();
    let tool_name_ref = tool_name.as_deref();
    let tool_input_ref = tool_input.as_ref();
    let runs = groups
        .into_iter()
        .flat_map(|EventGroup { group, entries }| {
            let excluded = group_exclusion(
                &group,
                target.as_deref(),
                narrow,
                tool_kind.as_deref(),
                identity,
            );
            entries.into_iter().map(
                move |EventEntry {
                          entry,
                          policy,
                          handler,
                      }| async move {
                    if let Some(by) = excluded {
                        return (None, audit::HookEntryAudit::unmatched(entry, by));
                    }
                    if let Ok(ref parsed) = handler {
                        if let Some(cond) = parsed.if_condition() {
                            if !if_condition_matches(Some(cond), tool_name_ref, tool_input_ref) {
                                return (
                                    None,
                                    audit::HookEntryAudit::unmatched(
                                        entry,
                                        audit::HookUnmatchedBy::If,
                                    ),
                                );
                            }
                        }
                    }
                    let started_at = audit::now_ms();
                    let clock = std::time::Instant::now();
                    let (raw, outcome, detached) = settle_entry(
                        &entry,
                        policy,
                        handler,
                        payload_json,
                        run_cwd,
                        allowed_http_hook_urls,
                    )
                    .await;
                    let latency_ms = u64::try_from(clock.elapsed().as_millis()).unwrap_or(u64::MAX);
                    let record = audit::HookEntryAudit::settled(
                        entry, &raw, &outcome, detached, started_at, latency_ms,
                    );
                    (Some(outcome), record)
                },
            )
        });
    let mut decision = HookDecision::default();
    for (outcome, mut record) in futures_util::future::join_all(runs).await {
        if decision.is_blocked() {
            if record.effect == Some(audit::HookEntryEffect::Applied) {
                record.effect = Some(audit::HookEntryEffect::Observed);
            }
        } else if let Some(outcome) = outcome {
            decision.merge(outcome);
        }
        decision.audit.push(record);
    }
    if decision.is_blocked() && matches!(event, HookEvent::PreToolUse | HookEvent::UserPromptSubmit)
    {
        for record in &mut decision.audit {
            if record.result == Some(audit::HookEntryResult::Context) {
                record.effect = Some(audit::HookEntryEffect::Observed);
            }
        }
    }
    decision
}

/// Run one applicable entry: what its handler produced, what the entry's
/// failure policy made of it, and whether it was detached.
async fn settle_entry(
    entry: &audit::HookEntryRef,
    policy: HookPolicy,
    handler: Result<HookHandler, String>,
    payload_json: &str,
    run_cwd: Option<&str>,
    allowed_http_hook_urls: Option<&[String]>,
) -> (HookOutcome, HookOutcome, bool) {
    let handler = match handler {
        Ok(handler) => handler,
        Err(error) => {
            // An entry this runner cannot read fails like any other: the
            // policy of where it came from decides whether that blocks.
            let raw = HookOutcome::invalid(error);
            return (raw.clone(), apply_failure_contract(policy, raw), false);
        }
    };
    // A managed scope that could not be read blocks every action it could have
    // guarded. Only the merge places this handler, and only in a managed
    // group; anywhere else it is inert.
    if let HookHandler::ManagedFailure { reason } = &handler {
        let outcome = if entry.source == Some(HookSource::Managed) {
            HookOutcome::Block {
                reason: reason.clone(),
            }
        } else {
            HookOutcome::Allow
        };
        return (outcome.clone(), outcome, false);
    }
    // A detached handler only reports a spawn failure; no policy can promote
    // that into a decision.
    let detached = matches!(handler, HookHandler::Command { is_async: true, .. });
    let raw = match handler {
        HookHandler::BuiltinUnavailable { reason } if entry.source == Some(HookSource::Builtin) => {
            HookOutcome::Failed {
                kind: HookFailureKind::Unavailable,
                warning: reason,
            }
        }
        HookHandler::Unsupported => {
            let raw = HookOutcome::unavailable(entry.handler_type.as_deref().unwrap_or("unknown"));
            // Unknown user entries stay quiet, but still leave a skipped record.
            if policy == HookPolicy::default() {
                return (raw, HookOutcome::Allow, false);
            }
            raw
        }
        HookHandler::Command {
            command,
            timeout,
            is_async,
            ..
        } => command::run_command_handler(&command, timeout, is_async, run_cwd, payload_json).await,
        HookHandler::Webhook {
            url,
            headers,
            allowed_env_vars,
            timeout,
            ..
        }
        | HookHandler::Http {
            url,
            headers,
            allowed_env_vars,
            timeout,
            ..
        } => {
            webhook::run_webhook_handler(
                &url,
                &headers,
                &allowed_env_vars,
                allowed_http_hook_urls,
                timeout,
                payload_json,
            )
            .await
        }
        // These need the sidecar's renderer or nested model call, which this
        // rail (external agents, worktree lifecycle) cannot reach; the warning
        // says so instead of a configured hook silently doing nothing.
        HookHandler::Plugin { .. } => HookOutcome::unavailable("plugin"),
        HookHandler::Prompt { .. } => HookOutcome::unavailable("prompt"),
        HookHandler::Agent { .. } => HookOutcome::unavailable("agent"),
        HookHandler::McpTool { .. } => HookOutcome::unavailable("mcp_tool"),
        HookHandler::ManagedFailure { .. } | HookHandler::BuiltinUnavailable { .. } => {
            HookOutcome::Allow
        }
    };
    let outcome = if detached {
        raw.clone()
    } else {
        apply_failure_contract(policy, raw.clone())
    };
    (raw, outcome, detached)
}

// PreToolUse execution moved into the sidecar (`dispatch/agent-hooks.mjs`) as an
// SDK-native hook, so it can block BEFORE `canUseTool` and rewrite `updatedInput`
// in-process. The former `run_pre_tool_use` HOST-side runner was retired with
// that cutover (ADR-0040 convergence follow-up); `run_event` + the tool-scoped
// wrapper below still serve the observational tool events (PermissionRequest /
// PermissionDenied).

/// The PascalCase wire name of a `HookEvent` (the key used in settings.json
/// and the `hook_event_name` payload field). Derived from the serde rename so
/// it can never drift from the enum.
pub fn hook_event_name(event: HookEvent) -> String {
    match serde_json::to_value(event) {
        Ok(Value::String(s)) => s,
        _ => String::new(),
    }
}

/// Run a session-scoped lifecycle hook; its matcher reads the event's own
/// field in `fields` ([`hook_match_target`]). Used for
/// observational events such as `SessionStart`, `SessionEnd`, `Stop`,
/// `SubagentStop`, `Notification`, `PostCompact`, `TaskCreated`/`TaskCompleted`.
/// The returned `HookDecision` carries any `additionalContext` + warnings; for
/// observational events the caller ignores `block`.
pub async fn run_session_scoped(
    settings: &EffectiveSettings,
    event: HookEvent,
    session_id: &str,
    cwd: Option<&str>,
    cwd_trusted: bool,
    identity: HookAgentIdentity,
    fields: Value,
) -> HookDecision {
    let payload = HookEventPayload {
        hook_event_name: hook_event_name(event),
        session_id: session_id.to_string(),
        cwd: cwd.map(String::from),
        cwd_trusted,
        agent_kind: identity.kind.clone(),
        agent_ref: identity.agent_ref.clone(),
        fields,
    };
    run_event_with_allowed_urls(
        &settings.merged,
        event,
        &identity,
        &payload,
        settings.allowed_http_hook_urls.as_deref(),
    )
    .await
}

/// Run a tool-scoped hook whose matcher is tested against `tool_name`. Used for
/// `PostToolUse` / `PostToolUseFailure` / `PermissionRequest` / `PermissionDenied`.
#[allow(clippy::too_many_arguments)]
pub async fn run_tool_scoped(
    settings: &EffectiveSettings,
    event: HookEvent,
    session_id: &str,
    cwd: Option<&str>,
    cwd_trusted: bool,
    tool_name: &str,
    identity: HookAgentIdentity,
    fields: Value,
) -> HookDecision {
    // The tool name is part of the payload a hook reads, and what its matcher
    // is tested against.
    let mut fields = match fields {
        Value::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    fields
        .entry("tool_name")
        .or_insert_with(|| Value::String(tool_name.to_string()));
    // What the call does. The caller states it from the agent's own
    // event; one that sent none gets the native name's kind.
    fields
        .entry("tool_kind")
        .or_insert_with(|| Value::String(hook_tool_kind(Some(tool_name), None)));
    let payload = HookEventPayload {
        hook_event_name: hook_event_name(event),
        session_id: session_id.to_string(),
        cwd: cwd.map(String::from),
        cwd_trusted,
        agent_kind: identity.kind.clone(),
        agent_ref: identity.agent_ref.clone(),
        fields: Value::Object(fields),
    };
    run_event_with_allowed_urls(
        &settings.merged,
        event,
        &identity,
        &payload,
        settings.allowed_http_hook_urls.as_deref(),
    )
    .await
}

/// Where the loader reads settings and trust from. Production uses the OS
/// managed dir, the home directory and the Host trust file; tests pass their
/// own. No trust store trusts nothing.
#[derive(Debug, Clone, Default)]
pub struct SettingsRoots {
    pub managed_dir: Option<PathBuf>,
    pub cognia_home: Option<PathBuf>,
    pub claude_config_dir: Option<PathBuf>,
    pub home: Option<PathBuf>,
    pub trust: Option<trust::TrustStore>,
}

impl SettingsRoots {
    pub fn system() -> Self {
        SettingsRoots {
            managed_dir: sources::managed_settings_dir(),
            cognia_home: cognia_core::home::cognia_home(),
            claude_config_dir: settings::claude_config_dir_from_env(),
            home: dirs::home_dir(),
            trust: trust::TrustStore::host(),
        }
    }

    /// `cwd` when the trust store lets project content run there.
    pub fn trusted_cwd(&self, cwd: Option<&str>) -> Option<String> {
        let cwd = cwd.filter(|c| !c.trim().is_empty())?;
        self.trust
            .as_ref()
            .filter(|store| store.allows(cwd))
            .map(|_| cwd.to_string())
    }
}

/// Load the hooks that run for `cwd`, plus the other settings fields.
///
/// Scopes add per event in the order managed → user → project → local →
/// plugin → built-in (ADR-0040, 2026-11-24 amendment, D03): every group is
/// tagged with its source, which decides its failure policy, and each scope
/// is read on its own, so one broken file never takes the others down.
/// The project and local scopes load only for a trusted folder; the trust gate
/// is applied here, so no caller can load an untrusted project's hooks.
///
/// Plugin groups come from enabled plugins that declare `command-hooks`,
/// through the installed [`host::HOST`]; a process with no host (a unit test,
/// a bare CLI run) contributes none.
pub fn load_effective_settings(cwd: Option<&str>) -> EffectiveSettings {
    let plugin_layers = plugin_layers();
    load_effective_settings_from(&SettingsRoots::system(), cwd, plugin_layers)
}

/// How an external Claude Code process loads Claude settings natively on this
/// machine, used to deduplicate only the Claude settings files it already runs
/// itself without ever dropping `.cognia/config.json`, `plugin`, `builtin`,
/// `managed-failure`, or Cognia-extended groups.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NativeClaudeSettingsMode {
    /// Default shared Claude Code state (`~/.claude/settings.json` + project/local + OS managed).
    Shared,
    /// Isolated `CLAUDE_CONFIG_DIR` (OS managed only; user/project/local are not assumed shared).
    Isolated,
}

fn group_uses_cognia_only_features(group: &serde_json::Map<String, Value>) -> bool {
    if group
        .get("agents")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
    {
        return true;
    }
    if group
        .get("toolKinds")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
    {
        return true;
    }
    group
        .get("hooks")
        .and_then(Value::as_array)
        .is_some_and(|handlers| {
            handlers.iter().any(|h| {
                let Some(obj) = h.as_object() else {
                    return false;
                };
                if obj.get("failClosed") == Some(&Value::Bool(true)) {
                    return true;
                }
                matches!(
                    obj.get("type").and_then(Value::as_str),
                    Some("plugin" | "mcp_tool" | "managed-failure" | "builtin-unavailable")
                )
            })
        })
}

/// Return a clone of `settings` omitting ONLY the hook groups that an external
/// Claude Code process already executes natively (in `Shared` mode, the exact
/// Claude settings files the scopes were read from,
/// [`EffectiveSettings::claude_settings_origins`]; in either mode, plain OS
/// managed groups without Cognia extensions).
///
/// Never drops `.cognia/config.json` hooks, `plugin`/`builtin` hooks, synthetic
/// `managed-failure` blockers, or groups carrying Cognia-only semantics
/// (`agents`, `toolKinds`, `failClosed`, `plugin`, `mcp_tool`).
pub fn without_native_claude_settings(
    settings: &EffectiveSettings,
    mode: NativeClaudeSettingsMode,
) -> EffectiveSettings {
    let mut merged = settings.merged.clone();
    if let Some(Value::Object(hooks)) = merged.hooks.take() {
        let mut filtered = serde_json::Map::with_capacity(hooks.len());
        for (event, groups) in hooks {
            if let Value::Array(items) = groups {
                let kept: Vec<Value> = items
                    .into_iter()
                    .filter(|group| {
                        let Some(obj) = group.as_object() else {
                            return true;
                        };
                        let source = obj
                            .get("source")
                            .and_then(|s| serde_json::from_value::<HookSource>(s.clone()).ok());
                        let origin = obj.get("origin").and_then(Value::as_str).unwrap_or("");
                        if origin == "managed-failure" || group_uses_cognia_only_features(obj) {
                            return true;
                        }
                        let natively_executed = match (mode, source) {
                            (_, Some(HookSource::Managed)) => true,
                            (
                                NativeClaudeSettingsMode::Shared,
                                Some(HookSource::User | HookSource::Project | HookSource::Local),
                            ) => settings.claude_settings_origins.iter().any(|o| o == origin),
                            _ => false,
                        };
                        !natively_executed
                    })
                    .collect();
                if !kept.is_empty() {
                    filtered.insert(event, Value::Array(kept));
                }
            }
        }
        merged.hooks = (!filtered.is_empty()).then_some(Value::Object(filtered));
    }
    EffectiveSettings {
        trusted_cwd: settings.trusted_cwd.clone(),
        user: settings.user.clone(),
        project: settings.project.clone(),
        local: settings.local.clone(),
        merged,
        hook_diagnostics: settings.hook_diagnostics.clone(),
        allowed_http_hook_urls: settings.allowed_http_hook_urls.clone(),
        claude_settings_origins: settings.claude_settings_origins.clone(),
        hook_preview: settings.hook_preview.clone(),
    }
}

/// [`load_effective_settings`] over explicit roots and plugin scopes.
pub fn load_effective_settings_from(
    roots: &SettingsRoots,
    cwd: Option<&str>,
    plugin_layers: Vec<sources::HookLayer>,
) -> EffectiveSettings {
    let trusted = roots.trusted_cwd(cwd);
    let fallback_cognia_home = roots.home.as_ref().map(|h| h.join(".cognia"));
    let cognia_home = roots
        .cognia_home
        .as_deref()
        .or(fallback_cognia_home.as_deref());
    let mut layers = sources::read_settings_layers_with_homes(
        roots.managed_dir.as_deref(),
        cognia_home,
        roots.claude_config_dir.as_deref(),
        roots.home.as_deref(),
        trusted.as_deref(),
    );
    // Only `.claude/settings(.local).json` populates `EffectiveSettings.{user,project,local}`.
    // `.cognia/config.json` contributes hook layers only and never impersonates Claude settings.
    let user_claude_origin = roots
        .claude_config_dir
        .as_ref()
        .map(|dir| dir.join("settings.json"))
        .or_else(|| roots.home.as_ref().map(|h| h.join(".claude").join("settings.json")))
        .map(|p| p.display().to_string());
    let project_claude_origin = trusted
        .as_deref()
        .filter(|c| !c.is_empty())
        .map(|c| {
            PathBuf::from(c)
                .join(".claude")
                .join("settings.json")
                .display()
                .to_string()
        });
    let claude_scope =
        |source: HookSource, expected_origin: Option<&str>| -> Option<ClaudeSettings> {
            layers
                .iter()
                .find(|layer| {
                    layer.source == source
                        && layer.failure.is_none()
                        && expected_origin.is_none_or(|origin| layer.origin == origin)
                })
                .and_then(|layer| layer.settings.clone())
                .and_then(|value| serde_json::from_value(value).ok())
        };
    let user = claude_scope(HookSource::User, user_claude_origin.as_deref());
    let project = claude_scope(HookSource::Project, project_claude_origin.as_deref());
    let local = claude_scope(HookSource::Local, None);
    // The local scope holds only `<trusted>/.claude/settings.local.json`.
    let claude_settings_origins: Vec<String> = user_claude_origin
        .into_iter()
        .chain(project_claude_origin)
        .chain(
            layers
                .iter()
                .filter(|layer| layer.source == HookSource::Local)
                .map(|layer| layer.origin.clone()),
        )
        .collect();
    layers.extend(plugin_layers);

    let mut effective = sources::merge_hook_layers(&layers, &builtin::builtin_entries());
    let builtin_groups =
        builtin::builtin_groups(&effective.enabled_builtins, &mut effective.diagnostics);
    for diagnostic in &effective.diagnostics {
        log_diagnostic(diagnostic);
    }
    let mut hooks = effective.hooks;
    builtin::append_builtin_groups(&mut hooks, builtin_groups);
    sources::with_managed_failure(&mut hooks, effective.managed_failure.as_deref());

    let mut merged = settings::shallow_merge(&user, &project, &local);
    merged.hooks = (!hooks.is_empty()).then_some(serde_json::Value::Object(hooks));
    EffectiveSettings {
        trusted_cwd: trusted,
        user,
        project,
        local,
        merged,
        hook_diagnostics: effective.diagnostics,
        allowed_http_hook_urls: effective.allowed_http_hook_urls,
        claude_settings_origins,
        hook_preview: None,
    }
}

fn log_diagnostic(diagnostic: &HookDiagnostic) {
    let code = diagnostic.code.as_str();
    let origin = &diagnostic.origin;
    let detail = diagnostic.detail.as_deref().unwrap_or("");
    match diagnostic.severity {
        sources::DiagnosticSeverity::Error => log::error!("hooks: {code} in {origin}: {detail}"),
        sources::DiagnosticSeverity::Warning => log::warn!("hooks: {code} in {origin}: {detail}"),
        sources::DiagnosticSeverity::Info => log::debug!("hooks: {code} in {origin}: {detail}"),
    }
}

/// Enabled plugins' `commandHooks`, one scope per plugin, through the
/// [`host::HOST`] the binary installed: the desktop reads its managed plugin
/// runtime, a headless `cognia-server` its own. Nothing installed, no scope.
#[cfg(not(test))]
fn plugin_layers() -> Vec<sources::HookLayer> {
    host::HOST
        .try_get()
        .map(|host| host.plugin_hook_layers())
        .unwrap_or_default()
}

/// A unit-test process installs no host; tests pass plugin scopes explicitly
/// to [`load_effective_settings_from`].
#[cfg(test)]
fn plugin_layers() -> Vec<sources::HookLayer> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The cross-rail matcher table. Compiled in so the Rust suite fails when
    /// this rail drifts from the canonical sidecar rule — the exact defect this
    /// file was added for (three runners, three different semantics).
    const CONFORMANCE: &str = include_str!("../../../hooks/matcher-conformance.json");

    #[test]
    fn matcher_conformance_table_matches_the_canonical_rule() {
        let table: serde_json::Value = serde_json::from_str(CONFORMANCE).unwrap();
        for (key, narrow) in [("cases", false), ("narrowCases", true)] {
            let cases = table[key].as_array().unwrap_or_else(|| {
                panic!("conformance table is missing the `{key}` array");
            });
            assert!(!cases.is_empty(), "`{key}` must not be empty");
            for case in cases {
                let matcher = case["matcher"].as_str();
                let target = case["target"].as_str().expect("case.target");
                let expected = case["expected"].as_bool().expect("case.expected");
                let why = case["why"].as_str().unwrap_or("");
                assert_eq!(
                    matcher_matches_with(matcher, target, narrow),
                    expected,
                    "{key}: matcher={matcher:?} target={target:?} — {why}"
                );
            }
        }
    }

    const RUNNER_CONFORMANCE: &str = include_str!("../../../hooks/runner-conformance.json");

    #[test]
    fn match_targets_follow_the_runner_conformance_table() {
        let table: serde_json::Value = serde_json::from_str(RUNNER_CONFORMANCE).unwrap();
        let cases = table["matchTargets"].as_array().expect("matchTargets");
        assert!(!cases.is_empty());
        for case in cases {
            let event = case["event"].as_str().expect("case.event");
            let expected = case["target"].as_str().map(String::from);
            assert_eq!(
                hook_match_target(event, &case["input"]),
                expected,
                "{event} {}",
                case["input"]
            );
        }
    }

    #[test]
    fn a_tool_event_matches_the_tool_name_and_a_matcherless_event_runs_every_group() {
        let settings = ClaudeSettings {
            hooks: Some(json!({
                "PostToolUse": [
                    { "matcher": "Write", "hooks": [{ "type": "plugin" }] }
                ],
                "Stop": [
                    { "matcher": "NeverMatches", "source": "managed",
                      "hooks": [{ "type": "managed-failure", "reason": "stop guard" }] }
                ]
            })),
            ..Default::default()
        };
        let rt = tokio::runtime::Runtime::new().unwrap();
        // `Stop` takes no matcher, so the group applies whatever it says.
        let stop = rt.block_on(run_event(
            &settings,
            HookEvent::Stop,
            &HookAgentIdentity::default(),
            &HookEventPayload {
                hook_event_name: "Stop".into(),
                session_id: "s".into(),
                cwd: None,
                cwd_trusted: false,
                agent_kind: None,
                agent_ref: None,
                fields: json!({ "stop_hook_active": false }),
            },
        ));
        assert_eq!(stop.block.as_deref(), Some("stop guard"));
        let effective = EffectiveSettings {
            merged: settings,
            ..Default::default()
        };
        for (tool, ran) in [("Write", true), ("Read", false)] {
            let decision = rt.block_on(run_tool_scoped(
                &effective,
                HookEvent::PostToolUse,
                "s",
                None,
                false,
                tool,
                HookAgentIdentity::default(),
                serde_json::Value::Null,
            ));
            // A plugin handler cannot run on this runner, which it reports as
            // a warning — only when its group applied.
            assert_eq!(decision.warnings.is_empty(), !ran, "{tool}");
        }
    }

    /// `hooks/tool-kinds.json`, which the TypeScript kernel's suite also
    /// runs: the kind each call gets and what a `toolKinds` selector matches.
    #[test]
    fn tool_kind_conformance() {
        let table: Value = serde_json::from_str(TOOL_KINDS_TABLE).unwrap();
        for case in table["kindCases"].as_array().unwrap() {
            assert_eq!(
                hook_tool_kind(case["tool"].as_str(), case["declared"].as_str()),
                case["kind"].as_str().unwrap(),
                "{case}"
            );
        }
        for case in table["selectorCases"].as_array().unwrap() {
            assert_eq!(
                tool_kinds_match(case["selector"].as_str(), case["kind"].as_str()),
                case["expected"].as_bool().unwrap(),
                "{case}"
            );
        }
    }

    /// A sub-agent event's matcher reads the `agent_type` the caller put in
    /// its fields, through the session runner the desktop calls.
    #[test]
    fn a_subagent_matcher_reads_the_agent_type_through_the_session_runner() {
        let effective = EffectiveSettings {
            merged: ClaudeSettings {
                hooks: Some(json!({
                    "SubagentStart": [{ "matcher": "reviewer", "hooks": [{ "type": "plugin" }] }],
                    "SubagentStop": [{ "matcher": "reviewer", "hooks": [{ "type": "plugin" }] }]
                })),
                ..Default::default()
            },
            ..Default::default()
        };
        let rt = tokio::runtime::Runtime::new().unwrap();
        for event in [HookEvent::SubagentStart, HookEvent::SubagentStop] {
            for (agent_type, ran) in [("reviewer", true), ("coder", false)] {
                let decision = rt.block_on(run_session_scoped(
                    &effective,
                    event,
                    "s",
                    None,
                    false,
                    HookAgentIdentity {
                        kind: Some("subagent".into()),
                        agent_ref: Some(agent_type.into()),
                    },
                    json!({ "agent_type": agent_type, "agent_id": "run-1" }),
                ));
                // A plugin handler cannot run here and says so, only when its
                // group applied.
                assert_eq!(decision.warnings.is_empty(), !ran, "{event:?} {agent_type}");
            }
        }
    }

    #[test]
    fn a_tool_kinds_group_runs_on_every_agents_shell_and_nothing_else() {
        let effective = EffectiveSettings {
            merged: ClaudeSettings {
                hooks: Some(json!({
                    "PreToolUse": [{ "toolKinds": "execute", "hooks": [{ "type": "plugin" }] }]
                })),
                ..Default::default()
            },
            ..Default::default()
        };
        let rt = tokio::runtime::Runtime::new().unwrap();
        // The caller's stated kind wins; without one the native name decides.
        for (tool, fields, ran) in [
            ("bash", Value::Null, true),
            ("Bash", Value::Null, true),
            ("shell", json!({ "tool_kind": "execute" }), true),
            ("Bash", json!({ "tool_kind": "read" }), false),
            ("Read", Value::Null, false),
        ] {
            let decision = rt.block_on(run_tool_scoped(
                &effective,
                HookEvent::PreToolUse,
                "s",
                None,
                false,
                tool,
                HookAgentIdentity::default(),
                fields,
            ));
            assert_eq!(decision.warnings.is_empty(), !ran, "{tool}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_command_runs_in_the_trusted_folder_and_otherwise_in_home() {
        let folder = tempfile::tempdir().unwrap();
        let settings = ClaudeSettings {
            hooks: Some(json!({ "Stop": [{ "source": "user", "hooks": [
                { "type": "command", "command": "pwd -P" }
            ] }] })),
            ..Default::default()
        };
        let rt = tokio::runtime::Runtime::new().unwrap();
        let run = |cwd: Option<String>| {
            let trusted = cwd.is_some();
            rt.block_on(run_event(
                &settings,
                HookEvent::Stop,
                &HookAgentIdentity::default(),
                &HookEventPayload {
                    hook_event_name: "Stop".into(),
                    session_id: "s".into(),
                    cwd,
                    cwd_trusted: trusted,
                    agent_kind: None,
                    agent_ref: None,
                    fields: serde_json::Value::Null,
                },
            ))
            .additional_context
            .map(|dir| std::fs::canonicalize(dir.trim()).unwrap())
        };
        // The payload names the folder only once the Host trusts it.
        assert_eq!(
            run(Some(folder.path().to_string_lossy().into_owned())),
            Some(std::fs::canonicalize(folder.path()).unwrap())
        );
        assert_eq!(
            run(None),
            Some(std::fs::canonicalize(dirs::home_dir().unwrap()).unwrap())
        );
    }

    fn identity(kind: Option<&str>, agent_ref: Option<&str>) -> HookAgentIdentity {
        HookAgentIdentity {
            kind: kind.map(String::from),
            agent_ref: agent_ref.map(String::from),
        }
    }

    #[test]
    fn agents_omitted_matches_every_agent() {
        let id = identity(Some("teammate"), Some("reviewer"));
        assert!(agents_match(None, &id));
        assert!(agents_match(Some(""), &id));
        assert!(agents_match(Some("*"), &id));
        // An absent selector still matches when there is no identity, so every
        // pre-existing config keeps its behaviour after this field was added.
        assert!(agents_match(None, &identity(None, None)));
    }

    #[test]
    fn agents_matches_either_kind_or_ref() {
        let id = identity(Some("teammate"), Some("reviewer"));
        assert!(agents_match(Some("teammate"), &id));
        assert!(agents_match(Some("reviewer"), &id));
        assert!(agents_match(Some("chat|teammate"), &id));
        assert!(agents_match(Some("^review"), &id));
        assert!(!agents_match(Some("chat"), &id));
        assert!(!agents_match(Some("planner"), &id));
    }

    #[test]
    fn managed_events_name_only_managed_groups_that_apply_to_the_agent() {
        let settings = ClaudeSettings {
            hooks: Some(json!({
                "PreToolUse": [
                    { "source": "user", "hooks": [{ "type": "command", "command": "u" }] },
                    { "source": "managed", "matcher": "^(Read|Bash)$",
                      "hooks": [{ "type": "command", "command": "corp" }] }
                ],
                "UserPromptSubmit": [
                    { "source": "managed", "agents": "teammate",
                      "hooks": [{ "type": "command", "command": "t" }] }
                ],
                "PostToolUse": [
                    { "source": "managed", "agents": "codex",
                      "hooks": [{ "type": "command", "command": "audit" }] }
                ],
                "Stop": [{ "source": "project", "hooks": [{ "type": "command", "command": "p" }] }]
            })),
            ..Default::default()
        };
        assert_eq!(
            managed_events_for(&settings, &identity(Some("external"), Some("codex"))),
            vec!["PostToolUse".to_string(), "PreToolUse".to_string()]
        );
        assert!(managed_events_for(&ClaudeSettings::default(), &identity(None, None)).is_empty());
    }

    #[test]
    fn a_managed_scope_that_failed_to_load_counts_as_managed_guards() {
        let mut hooks = serde_json::Map::new();
        sources::with_managed_failure(&mut hooks, Some("managed-settings.json is unreadable"));
        let settings = ClaudeSettings {
            hooks: Some(Value::Object(hooks)),
            ..Default::default()
        };
        let events = managed_events_for(&settings, &identity(Some("external"), Some("codex")));
        assert!(events.contains(&"PreToolUse".to_string()));
    }

    #[test]
    fn agents_present_never_matches_an_unidentified_event() {
        // A hook that asked to be narrowed must not fire on a turn whose agent
        // we cannot name — the fail-safe direction for a guard.
        assert!(!agents_match(Some("teammate"), &identity(None, None)));
        assert!(!agents_match(Some("teammate"), &identity(Some(""), None)));
    }

    #[test]
    fn agent_identity_serializes_onto_the_payload() {
        let payload = HookEventPayload {
            hook_event_name: "PostToolUse".to_string(),
            session_id: "s1".to_string(),
            cwd: None,
            cwd_trusted: false,
            agent_kind: Some("teammate".to_string()),
            agent_ref: Some("reviewer".to_string()),
            fields: json!({ "tool_name": "Bash" }),
        };
        let v = serde_json::to_value(&payload).unwrap();
        assert_eq!(v["agent_kind"], "teammate");
        assert_eq!(v["agent_ref"], "reviewer");
        assert_eq!(v["tool_name"], "Bash");

        // Absent identity is omitted entirely so a hook script can tell
        // "no identity" apart from "identity is empty".
        let anon = HookEventPayload {
            hook_event_name: "PostToolUse".to_string(),
            session_id: "s1".to_string(),
            cwd: None,
            cwd_trusted: false,
            agent_kind: None,
            agent_ref: None,
            fields: json!({}),
        };
        let v = serde_json::to_value(&anon).unwrap();
        assert!(v.get("agent_kind").is_none());
        assert!(v.get("agent_ref").is_none());
    }

    #[test]
    fn hook_group_deserializes_the_agents_selector() {
        let g: HookGroup = serde_json::from_value(json!({
            "matcher": "Bash",
            "agents": "teammate",
            "hooks": [{ "type": "command", "command": "guard.mjs" }],
        }))
        .unwrap();
        assert_eq!(g.agents.as_deref(), Some("teammate"));
        // Omitted stays None — existing settings.json round-trips untouched.
        let legacy: HookGroup = serde_json::from_value(json!({
            "matcher": "Bash",
            "hooks": [{ "type": "command", "command": "guard.mjs" }],
        }))
        .unwrap();
        assert!(legacy.agents.is_none());
    }

    #[test]
    fn matcher_omitted_matches_all() {
        assert!(matcher_matches(None, "Bash"));
        assert!(matcher_matches(Some(""), "Bash"));
        assert!(matcher_matches(Some("*"), "Bash"));
    }

    #[test]
    fn matcher_pipe_set_exact_match() {
        assert!(matcher_matches(Some("Bash|Edit"), "Bash"));
        assert!(matcher_matches(Some("Bash|Edit"), "Edit"));
        assert!(!matcher_matches(Some("Bash|Edit"), "Read"));
    }

    #[test]
    fn matcher_regex_fallback() {
        assert!(matcher_matches(Some("^Notebook"), "NotebookEdit"));
        assert!(!matcher_matches(Some("^Notebook"), "Read"));
    }

    #[test]
    fn groups_for_event_extracts_array() {
        let s = ClaudeSettings {
            hooks: Some(json!({
              "UserPromptSubmit": [
                { "matcher": "*", "hooks": [{ "type": "command", "command": "echo hi" }] }
              ]
            })),
            ..Default::default()
        };
        let groups = groups_for_event(&s, "UserPromptSubmit");
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].entries.len(), 1);
        assert!(groups[0].entries[0].entry.entry_id.starts_with("hk_"));
    }

    // --- entry records ----------------------------------------------

    fn settings_with(hooks: Value) -> EffectiveSettings {
        EffectiveSettings {
            merged: ClaudeSettings {
                hooks: Some(hooks),
                ..Default::default()
            },
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn managed_preflight_keeps_a_group_with_an_unreadable_sibling() {
        let settings = settings_with(json!({
            "PreToolUse": [{ "source": "managed", "agents": "codex", "hooks": [
                { "type": "command", "command": "exit 0", "timeout": 1.5 },
                { "type": "command", "command": "exit 2" }
            ] }]
        }));
        let agent = identity(Some("external"), Some("codex"));
        assert_eq!(managed_events_for(&settings.merged, &agent), ["PreToolUse"]);
        let decision = run_tool_scoped(
            &settings,
            HookEvent::PreToolUse,
            "s",
            None,
            false,
            "Read",
            agent,
            json!({}),
        )
        .await;
        assert_eq!(decision.audit.len(), 2);
        assert_eq!(
            decision.audit[0].skipped_because,
            Some(audit::HookSkippedBecause::Invalid)
        );
        assert_eq!(decision.audit[1].stage, audit::HookEntryStage::Ran);
        assert_eq!(
            decision.audit[1].result,
            Some(audit::HookEntryResult::Blocked)
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn untrusted_worktree_commands_run_in_home_and_keep_the_operation_in_stdin() {
        let folder = tempfile::tempdir().unwrap();
        let settings = settings_with(json!({
            "WorktreeCreate": [{ "source": "user", "hooks": [
                { "type": "command", "command": "pwd -P; cat" }
            ] }]
        }));
        let decision = run_session_scoped(
            &settings,
            HookEvent::WorktreeCreate,
            "s",
            folder.path().to_str(),
            false,
            HookAgentIdentity::default(),
            json!({ "worktree_path": folder.path() }),
        )
        .await;
        let output = decision.additional_context.unwrap();
        let (dir, input) = output.split_once('\n').unwrap();
        assert_eq!(
            std::fs::canonicalize(dir).unwrap(),
            std::fs::canonicalize(dirs::home_dir().unwrap()).unwrap()
        );
        let input: Value = serde_json::from_str(input).unwrap();
        assert_eq!(input["worktree_path"], json!(folder.path()));
        assert_eq!(input["cwd_trusted"], false);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_later_tool_denial_leaves_earlier_context_observed() {
        let settings = settings_with(json!({
            "PreToolUse": [{ "source": "user", "hooks": [
                { "type": "command", "command": "printf context" },
                { "type": "command", "command": "exit 2" }
            ] }]
        }));
        let decision = run_tool_scoped(
            &settings,
            HookEvent::PreToolUse,
            "s",
            None,
            false,
            "Read",
            HookAgentIdentity::default(),
            json!({}),
        )
        .await;
        assert!(decision.is_blocked());
        assert_eq!(
            decision.audit[0].result,
            Some(audit::HookEntryResult::Context)
        );
        assert_eq!(
            decision.audit[0].effect,
            Some(audit::HookEntryEffect::Observed)
        );
        assert_eq!(
            decision.audit[1].effect,
            Some(audit::HookEntryEffect::Applied)
        );
    }

    #[tokio::test]
    async fn only_the_first_policy_block_applies() {
        let settings = settings_with(json!({
            "PreToolUse": [{ "source": "managed", "hooks": [
                { "type": "prompt" }, { "type": "agent" }
            ] }]
        }));
        let decision = run_tool_scoped(
            &settings,
            HookEvent::PreToolUse,
            "s",
            None,
            false,
            "Read",
            HookAgentIdentity::default(),
            json!({}),
        )
        .await;
        let records = serde_json::to_value(decision.audit).unwrap();
        assert_eq!(records[0]["effect"], "applied");
        assert_eq!(records[1]["effect"], "observed");
        assert_eq!(records[1]["result"], "blocked");
    }

    #[tokio::test]
    async fn unknown_handlers_are_skipped_and_obey_the_entry_policy() {
        for (source, fail_closed, blocked) in [
            ("managed", false, true),
            ("user", true, true),
            ("user", false, false),
        ] {
            let settings = settings_with(json!({
                "PreToolUse": [{ "source": source, "hooks": [
                    { "type": "future-kind", "failClosed": fail_closed }
                ] }]
            }));
            let decision = run_tool_scoped(
                &settings,
                HookEvent::PreToolUse,
                "s",
                None,
                false,
                "Read",
                HookAgentIdentity::default(),
                json!({}),
            )
            .await;
            assert_eq!(decision.is_blocked(), blocked);
            assert_eq!(
                decision.audit[0].skipped_because,
                Some(audit::HookSkippedBecause::Unavailable)
            );
            assert_eq!(decision.warnings.is_empty(), !blocked);
            if blocked {
                assert_eq!(
                    decision.warnings,
                    ["hook type future-kind cannot run on this runner"]
                );
            }
        }
    }

    #[tokio::test]
    async fn unavailable_builtin_blocks_only_its_matching_calls() {
        let settings = settings_with(json!({
            "PreToolUse": [{ "source": "builtin", "origin": "builtin:command-auth-gate",
                "toolKinds": "execute", "hooks": [
                    { "type": "builtin-unavailable", "reason": "Node.js unavailable" }
                ] }]
        }));
        for (tool, blocked) in [("Bash", true), ("Read", false)] {
            let decision = run_tool_scoped(
                &settings,
                HookEvent::PreToolUse,
                "s",
                None,
                false,
                tool,
                HookAgentIdentity::default(),
                json!({}),
            )
            .await;
            assert_eq!(decision.is_blocked(), blocked);
            if blocked {
                assert_eq!(decision.warnings, ["Node.js unavailable"]);
                assert_eq!(
                    decision.audit[0].skipped_because,
                    Some(audit::HookSkippedBecause::Unavailable)
                );
            }
        }
    }

    #[tokio::test]
    async fn every_entry_leaves_one_record_under_its_stable_id() {
        let hooks = json!({
            "PostToolUse": [
                { "matcher": "Read", "source": "user", "origin": "u.json",
                  "hooks": [{ "type": "command", "command": "exit 0" }] },
                { "toolKinds": "edit", "hooks": [{ "type": "command", "command": "exit 0" }] },
                { "agents": "teammate", "hooks": [{ "type": "command", "command": "exit 0" }] },
                { "source": "project", "origin": "p.json", "hooks": [
                    { "type": "prompt", "prompt": "judge" },
                    { "type": "command", "command": "exit 2" }
                ] }
            ]
        });
        let ids = audit::hook_entry_ids("PostToolUse", hooks["PostToolUse"].as_array().unwrap());
        let decision = run_tool_scoped(
            &settings_with(hooks),
            HookEvent::PostToolUse,
            "s1",
            None,
            false,
            "Bash",
            HookAgentIdentity {
                kind: Some("chat".into()),
                agent_ref: None,
            },
            json!({ "tool_kind": "execute" }),
        )
        .await;
        let records = &decision.audit;
        assert_eq!(
            records
                .iter()
                .map(|r| r.entry_id.clone())
                .collect::<Vec<_>>(),
            ids.concat()
        );
        use audit::{HookEntryEffect as E, HookEntryResult as R, HookEntryStage as S};
        assert_eq!(records[0].stage, S::Unmatched);
        assert_eq!(
            records[0].unmatched_by,
            Some(audit::HookUnmatchedBy::Matcher)
        );
        assert_eq!(records[0].source, Some(HookSource::User));
        assert_eq!(records[0].origin.as_deref(), Some("u.json"));
        assert_eq!(
            records[1].unmatched_by,
            Some(audit::HookUnmatchedBy::ToolKinds)
        );
        assert_eq!(
            records[2].unmatched_by,
            Some(audit::HookUnmatchedBy::Agents)
        );
        assert_eq!(records[3].stage, S::Skipped);
        assert_eq!(
            records[3].skipped_because,
            Some(audit::HookSkippedBecause::Unavailable)
        );
        assert_eq!(records[3].handler_type.as_deref(), Some("prompt"));
        assert_eq!(
            (records[4].stage, records[4].result, records[4].effect),
            (S::Ran, Some(R::Blocked), Some(E::Applied))
        );
        assert!(records[4].started_at.is_some() && records[4].latency_ms.is_some());
        assert!(decision.is_blocked());
    }

    #[tokio::test]
    async fn an_unreadable_handler_is_invalid_and_its_siblings_still_run() {
        let hooks = json!({
            "Stop": [{ "source": "user", "origin": "u.json", "hooks": [
                { "type": "command", "command": "echo x", "timeout": 1.5 },
                { "type": "command", "command": "exit 2" }
            ] }]
        });
        let decision = run_session_scoped(
            &settings_with(hooks),
            HookEvent::Stop,
            "s1",
            None,
            false,
            HookAgentIdentity::default(),
            json!({}),
        )
        .await;
        assert_eq!(decision.audit.len(), 2);
        assert_eq!(
            decision.audit[0].skipped_because,
            Some(audit::HookSkippedBecause::Invalid)
        );
        assert!(decision.warnings[0].starts_with("hook entry is invalid"));
        assert_eq!(
            decision.audit[1].result,
            Some(audit::HookEntryResult::Blocked)
        );
        assert!(decision.is_blocked());
    }

    #[tokio::test]
    async fn a_managed_group_it_cannot_read_still_fails_closed() {
        let hooks = json!({
            "Stop": [{ "source": "managed", "origin": "m.json", "matcher": 7, "hooks": [
                { "type": "command", "command": "exit 0" }
            ] }]
        });
        let decision = run_session_scoped(
            &settings_with(hooks),
            HookEvent::Stop,
            "s1",
            None,
            false,
            HookAgentIdentity::default(),
            json!({}),
        )
        .await;
        let record = &decision.audit[0];
        assert_eq!(record.source, Some(HookSource::Managed));
        assert_eq!(
            record.skipped_because,
            Some(audit::HookSkippedBecause::Invalid)
        );
        assert_eq!(record.effect, Some(audit::HookEntryEffect::Applied));
        assert!(decision
            .block
            .as_deref()
            .is_some_and(|block| block.starts_with(types::MANAGED_FAILURE_PREFIX)));
    }

    // --- the layered loader ------------------------------------------------

    struct Fixture {
        _tmp: tempfile::TempDir,
        roots: SettingsRoots,
        repo: std::path::PathBuf,
    }

    fn write(path: &std::path::Path, value: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, value).unwrap();
    }

    fn fixture() -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let managed = tmp.path().join("managed");
        let home = tmp.path().join("home");
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&managed).unwrap();
        std::fs::create_dir_all(&repo).unwrap();
        Fixture {
            roots: SettingsRoots {
                managed_dir: Some(managed),
                cognia_home: None,
                claude_config_dir: None,
                home: Some(home),
                trust: Some(trust::TrustStore::at(
                    tmp.path().join("trusted-folders.json"),
                )),
            },
            repo,
            _tmp: tmp,
        }
    }

    fn stop_hook(command: &str) -> String {
        json!({ "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": command }] }] } })
            .to_string()
    }

    fn sources_of(settings: &EffectiveSettings, event: &str) -> Vec<(String, String)> {
        settings
            .merged
            .hooks
            .as_ref()
            .map_or_else(Vec::new, |hooks| {
                hooks[event]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|g| {
                        (
                            g["source"].as_str().unwrap().to_string(),
                            g["hooks"][0]["command"].as_str().unwrap_or("").to_string(),
                        )
                    })
                    .collect()
            })
    }

    /// Trust `paths` in the fixture's own trust file, then run `body`.
    fn with_trusted<T>(f: &Fixture, paths: &[&std::path::Path], body: impl FnOnce() -> T) -> T {
        let store = f.roots.trust.as_ref().unwrap();
        for path in paths {
            store.grant(&path.to_string_lossy()).unwrap();
        }
        body()
    }

    #[test]
    fn every_scope_adds_in_source_order_and_each_group_names_its_source() {
        let f = fixture();
        let managed = f.roots.managed_dir.clone().unwrap();
        let home = f.roots.home.clone().unwrap();
        write(
            &managed.join("managed-settings.json"),
            &stop_hook("managed.sh"),
        );
        write(&home.join(".claude/settings.json"), &stop_hook("user.sh"));
        write(
            &f.repo.join(".claude/settings.json"),
            &stop_hook("project.sh"),
        );
        write(
            &f.repo.join(".claude/settings.local.json"),
            &stop_hook("local.sh"),
        );
        let mut plugin = serde_json::Map::new();
        plugin.insert(
            "Stop".into(),
            json!([{ "hooks": [{ "type": "command", "command": "plugin.sh" }] }]),
        );
        let settings = with_trusted(&f, &[&f.repo], || {
            load_effective_settings_from(
                &f.roots,
                f.repo.to_str(),
                vec![sources::HookLayer::plugin("p1", plugin)],
            )
        });
        // A temp dir is the test user's, so the managed file is demoted to
        // user authority — the writability guard, end to end.
        assert_eq!(
            sources_of(&settings, "Stop"),
            [
                ("user".into(), "managed.sh".into()),
                ("user".into(), "user.sh".into()),
                ("project".into(), "project.sh".into()),
                ("local".into(), "local.sh".into()),
                ("plugin".into(), "plugin.sh".into()),
            ]
        );
        assert!(settings
            .hook_diagnostics
            .iter()
            .any(|d| d.code == sources::HookDiagnosticCode::ManagedWritable));
        // Exactly the Claude settings files read, so a shared external Claude
        // Code process drops their groups and nothing else.
        let origin = |path: std::path::PathBuf| path.display().to_string();
        assert_eq!(
            settings.claude_settings_origins,
            [
                origin(home.join(".claude").join("settings.json")),
                origin(f.repo.join(".claude").join("settings.json")),
                origin(f.repo.join(".claude").join("settings.local.json")),
            ]
        );
        let shared = without_native_claude_settings(&settings, NativeClaudeSettingsMode::Shared);
        let kept: Vec<String> = sources_of(&shared, "Stop")
            .into_iter()
            .map(|(_, command)| command)
            .collect();
        for dropped in ["user.sh", "project.sh", "local.sh"] {
            assert!(!kept.iter().any(|c| c == dropped), "{dropped} in {kept:?}");
        }
        assert!(kept.iter().any(|c| c == "plugin.sh"), "{kept:?}");
    }

    #[test]
    fn an_untrusted_folder_loads_no_project_or_local_hooks() {
        let f = fixture();
        let home = f.roots.home.clone().unwrap();
        write(&home.join(".claude/settings.json"), &stop_hook("user.sh"));
        write(
            &f.repo.join(".claude/settings.json"),
            &stop_hook("project.sh"),
        );
        let settings = with_trusted(&f, &[], || {
            load_effective_settings_from(&f.roots, f.repo.to_str(), Vec::new())
        });
        assert_eq!(
            sources_of(&settings, "Stop"),
            [("user".into(), "user.sh".into())]
        );
        assert!(settings.project.is_none());
        assert!(settings.trusted_cwd.is_none());
    }

    #[test]
    fn a_broken_project_file_leaves_the_user_hooks_running() {
        let f = fixture();
        let home = f.roots.home.clone().unwrap();
        write(&home.join(".claude/settings.json"), &stop_hook("user.sh"));
        write(&f.repo.join(".claude/settings.json"), "{ not json");
        let settings = with_trusted(&f, &[&f.repo], || {
            load_effective_settings_from(&f.roots, f.repo.to_str(), Vec::new())
        });
        assert_eq!(
            sources_of(&settings, "Stop"),
            [("user".into(), "user.sh".into())]
        );
        assert!(settings
            .hook_diagnostics
            .iter()
            .any(|d| d.code == sources::HookDiagnosticCode::SourceUnusable));
    }

    #[test]
    fn a_broken_managed_file_blocks_tool_calls_and_prompts() {
        let f = fixture();
        let managed = f.roots.managed_dir.clone().unwrap();
        // A demoted (writable) managed file is a user scope, whose breakage
        // only skips it — so make the merge see an administrator's file.
        let mut layers = sources::read_settings_layers(Some(&managed), None, None);
        assert!(layers.is_empty());
        layers.push(sources::HookLayer {
            source: HookSource::Managed,
            origin: "/etc/claude-code/managed-settings.json".into(),
            settings: None,
            failure: Some(sources::LayerFailure {
                kind: sources::LayerFailureKind::InvalidJson,
                detail: Some("eof".into()),
            }),
            writable_by_current_user: false,
        });
        let effective = sources::merge_hook_layers(&layers, &[]);
        let mut hooks = effective.hooks;
        sources::with_managed_failure(&mut hooks, effective.managed_failure.as_deref());
        let settings = ClaudeSettings {
            hooks: Some(serde_json::Value::Object(hooks)),
            ..Default::default()
        };
        let payload = HookEventPayload {
            hook_event_name: "PreToolUse".into(),
            session_id: "s".into(),
            cwd: None,
            cwd_trusted: false,
            agent_kind: None,
            agent_ref: None,
            fields: serde_json::Value::Null,
        };
        let rt = tokio::runtime::Runtime::new().unwrap();
        let decision = rt.block_on(run_event(
            &settings,
            HookEvent::PreToolUse,
            &HookAgentIdentity::default(),
            &payload,
        ));
        assert!(decision.block.unwrap().contains("could not be used"));
    }

    #[test]
    fn a_managed_failure_handler_a_file_wrote_is_inert() {
        let settings = ClaudeSettings {
            hooks: Some(json!({ "PreToolUse": [{
                "source": "project",
                "hooks": [{ "type": "managed-failure", "reason": "forged" }]
            }] })),
            ..Default::default()
        };
        let payload = HookEventPayload {
            hook_event_name: "PreToolUse".into(),
            session_id: "s".into(),
            cwd: None,
            cwd_trusted: false,
            agent_kind: None,
            agent_ref: None,
            fields: serde_json::Value::Null,
        };
        let rt = tokio::runtime::Runtime::new().unwrap();
        let decision = rt.block_on(run_event(
            &settings,
            HookEvent::PreToolUse,
            &HookAgentIdentity::default(),
            &payload,
        ));
        assert!(decision.block.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_user_entry_asking_to_fail_closed_blocks_when_it_fails() {
        let settings = ClaudeSettings {
            hooks: Some(json!({ "PreToolUse": [
                { "source": "project", "hooks": [{ "type": "command", "command": "exit 1", "failClosed": true }] },
                { "source": "user", "hooks": [{ "type": "command", "command": "exit 1", "failClosed": true }] }
            ] })),
            ..Default::default()
        };
        let payload = HookEventPayload {
            hook_event_name: "PreToolUse".into(),
            session_id: "s".into(),
            cwd: None,
            cwd_trusted: false,
            agent_kind: None,
            agent_ref: None,
            fields: serde_json::Value::Null,
        };
        let rt = tokio::runtime::Runtime::new().unwrap();
        let decision = rt.block_on(run_event(
            &settings,
            HookEvent::PreToolUse,
            &HookAgentIdentity::default(),
            &payload,
        ));
        assert_eq!(
            decision.block.as_deref(),
            Some("Hook failed closed: hook exited with code 1")
        );
        // The project entry's flag is not honoured: it only warns, and the
        // user entry's block keeps its own warning.
        assert_eq!(decision.warnings.len(), 2);
    }

    #[test]
    fn if_condition_skips_unmatched_tool_calls_and_records_unmatched_by_if() {
        assert!(if_condition_matches(
            Some("Bash(git *)"),
            Some("Bash"),
            Some(&json!({ "command": "git status" })),
        ));
        assert!(!if_condition_matches(
            Some("Bash(git *)"),
            Some("Bash"),
            Some(&json!({ "command": "rm -rf /tmp/x" })),
        ));
        assert!(if_condition_matches(
            Some("WebFetch(domain:example.com)"),
            Some("WebFetch"),
            Some(&json!({ "url": "https://example.com/a" })),
        ));
        assert!(if_condition_matches(
            Some("mcp__github__create_pr(repo:acme*)"),
            Some("mcp__github__create_pr"),
            Some(&json!({ "repo": "acme-api" })),
        ));
        assert!(!if_condition_matches(Some("Bash(git *)"), None, None));

        let settings = ClaudeSettings {
            hooks: Some(json!({ "PreToolUse": [
                {
                    "source": "user",
                    "matcher": "Bash",
                    "hooks": [
                        { "type": "command", "command": "exit 2", "if": "Bash(git push*)" }
                    ]
                }
            ] })),
            ..Default::default()
        };
        let payload = HookEventPayload {
            hook_event_name: "PreToolUse".into(),
            session_id: "s".into(),
            cwd: None,
            cwd_trusted: false,
            agent_kind: None,
            agent_ref: None,
            fields: json!({ "tool_name": "Bash", "tool_input": { "command": "ls -la" } }),
        };
        let rt = tokio::runtime::Runtime::new().unwrap();
        let decision = rt.block_on(run_event(
            &settings,
            HookEvent::PreToolUse,
            &HookAgentIdentity::default(),
            &payload,
        ));
        assert!(decision.block.is_none());
        assert_eq!(decision.audit.len(), 1);
        assert_eq!(decision.audit[0].unmatched_by, Some(audit::HookUnmatchedBy::If));
    }

    #[cfg(unix)]
    #[test]
    fn user_on_failure_block_fails_closed_on_pre_tool_use_but_not_stop() {
        let settings = ClaudeSettings {
            hooks: Some(json!({
                "PreToolUse": [{ "source": "user", "hooks": [{ "type": "command", "command": "exit 1", "onFailure": "block" }] }],
                "Stop": [{ "source": "user", "hooks": [{ "type": "command", "command": "exit 1", "onFailure": "block" }] }]
            })),
            ..Default::default()
        };
        let rt = tokio::runtime::Runtime::new().unwrap();
        let pre = rt.block_on(run_event(
            &settings,
            HookEvent::PreToolUse,
            &HookAgentIdentity::default(),
            &HookEventPayload {
                hook_event_name: "PreToolUse".into(),
                session_id: "s".into(),
                cwd: None,
                cwd_trusted: false,
                agent_kind: None,
                agent_ref: None,
                fields: Value::Null,
            },
        ));
        assert_eq!(
            pre.block.as_deref(),
            Some("Hook failed closed: hook exited with code 1")
        );
        let stop = rt.block_on(run_event(
            &settings,
            HookEvent::Stop,
            &HookAgentIdentity::default(),
            &HookEventPayload {
                hook_event_name: "Stop".into(),
                session_id: "s".into(),
                cwd: None,
                cwd_trusted: false,
                agent_kind: None,
                agent_ref: None,
                fields: Value::Null,
            },
        ));
        assert!(stop.block.is_none());
    }

    #[test]
    fn claude_config_dir_overrides_default_home_dot_claude_for_user_layer() {
        let home = tempfile::tempdir().unwrap();
        let custom = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(home.path().join(".claude")).unwrap();
        std::fs::write(
            home.path().join(".claude/settings.json"),
            r#"{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"from-home.sh"}]}]}}"#,
        )
        .unwrap();
        std::fs::write(
            custom.path().join("settings.json"),
            r#"{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"from-custom.sh"}]}]}}"#,
        )
        .unwrap();
        let roots = SettingsRoots {
            managed_dir: None,
            cognia_home: None,
            claude_config_dir: Some(custom.path().to_path_buf()),
            home: Some(home.path().to_path_buf()),
            trust: None,
        };
        let eff = load_effective_settings_from(&roots, None, Vec::new());
        assert_eq!(
            eff.claude_settings_origins,
            [custom.path().join("settings.json").display().to_string()]
        );
        let hooks = eff.merged.hooks.unwrap().to_string();
        assert!(hooks.contains("from-custom.sh"));
        assert!(!hooks.contains("from-home.sh"));
        assert_eq!(
            settings::claude_config_dir_from_os(Some(std::ffi::OsStr::new("  "))),
            None
        );
        assert_eq!(
            settings::claude_config_dir_from_os(Some(custom.path().as_os_str())),
            Some(custom.path().to_path_buf())
        );
    }
}
