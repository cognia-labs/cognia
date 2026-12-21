//! Hook source discovery and scope-ordered entry merging.
//!
//! Loads hook configurations across managed, user, project, local, plugin, and
//! built-in scopes, merges entries additively per event, and assigns failure policies.

// Where hook entries come from, and how their scopes combine (ADR-0040,
// 2026-11-24 amendment, D03–D05).
//
// A port of the TypeScript kernel's `packages/hooks-kernel/src/layers.ts`;
// `hooks/source-merge-conformance.json` pins both, so the desktop runner and the
// sidecar/CLI runners agree on every case.
//
// Every scope ADDS its entries per event — none replaces another's — in the
// order managed → user → project → local → plugin → built-in, so a managed
// guard is consulted first and the first block in that order wins. Each
// source, each event and each entry is read on its own: a broken one is
// skipped with a diagnostic and never takes the others down.
//
// The merge is pure. The readers below find the files: managed settings at the
// OS path Claude Code uses (plus `managed-settings.d/*.json`, alphabetically),
// the user's `~/.claude/settings.json`, and a TRUSTED folder's project and local
// files. A managed file the current user can write gets user authority — any
// process running as that user, the agent included, could otherwise declare
// its own entries managed.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::types::{HookEvent, HookPolicy, PolicyClass};

/// Where a group came from. Set by the merge and never trusted from a file: it
/// decides the entries' failure policy ([`policy_for_entry`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HookSource {
    Managed,
    User,
    Project,
    Local,
    Plugin,
    Builtin,
}

impl HookSource {
    fn rank(self) -> u8 {
        match self {
            HookSource::Managed => 0,
            HookSource::User => 1,
            HookSource::Project => 2,
            HookSource::Local => 3,
            HookSource::Plugin => 4,
            HookSource::Builtin => 5,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            HookSource::Managed => "managed",
            HookSource::User => "user",
            HookSource::Project => "project",
            HookSource::Local => "local",
            HookSource::Plugin => "plugin",
            HookSource::Builtin => "builtin",
        }
    }
}

/// The failure policy of one entry, decided by where it came from: a
/// managed or built-in entry fails closed; a user entry fails closed only when
/// it asks to (`failClosed: true`); any other source never does. A group with
/// no source (a caller that built its own config) is a user group.
pub fn policy_for_entry(source: Option<HookSource>, fail_closed: bool) -> HookPolicy {
    match source {
        Some(HookSource::Managed) | Some(HookSource::Builtin) => HookPolicy {
            policy_class: PolicyClass::Managed,
            fail_closed: false,
        },
        Some(HookSource::User) => HookPolicy {
            policy_class: PolicyClass::User,
            fail_closed,
        },
        _ => HookPolicy::default(),
    }
}

/// Why a scope could not be used at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LayerFailureKind {
    Denied,
    Unreadable,
    InvalidJson,
    NotObject,
}

impl LayerFailureKind {
    fn as_str(self) -> &'static str {
        match self {
            LayerFailureKind::Denied => "denied",
            LayerFailureKind::Unreadable => "unreadable",
            LayerFailureKind::InvalidJson => "invalid-json",
            LayerFailureKind::NotObject => "not-object",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LayerFailure {
    pub kind: LayerFailureKind,
    #[serde(default)]
    pub detail: Option<String>,
}

/// A file-backed or plugin scope the runner read.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookLayer {
    pub source: HookSource,
    /// The file path, or the plugin id, for diagnostics.
    pub origin: String,
    /// The parsed settings, when the scope could be read.
    #[serde(default)]
    pub settings: Option<Value>,
    #[serde(default)]
    pub failure: Option<LayerFailure>,
    /// A managed file (or a directory above it) the current user can write.
    #[serde(default)]
    pub writable_by_current_user: bool,
}

impl HookLayer {
    /// A plugin's `commandHooks` block as a scope of its own.
    pub fn plugin(plugin_id: &str, hooks: Map<String, Value>) -> Self {
        HookLayer {
            source: HookSource::Plugin,
            origin: plugin_id.to_string(),
            settings: Some(json!({ "hooks": Value::Object(hooks) })),
            failure: None,
            writable_by_current_user: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum HookDiagnosticCode {
    ManagedUnusable,
    ManagedWritable,
    SourceDenied,
    SourceUnusable,
    InvalidHooks,
    UnknownEvent,
    InvalidEvent,
    InvalidGroup,
    InvalidHandler,
    UnknownHandlerType,
    PolicyClassIgnored,
    FailClosedIgnored,
    InvalidSetting,
    DisableAllIgnored,
    ManagedOnlyIgnored,
    ManagedOnlySkipped,
    BuiltinDisableIgnored,
    BuiltinUnavailable,
    UnknownBuiltin,
    Duplicate,
}

impl HookDiagnosticCode {
    pub fn as_str(self) -> &'static str {
        match self {
            HookDiagnosticCode::ManagedUnusable => "managed-unusable",
            HookDiagnosticCode::ManagedWritable => "managed-writable",
            HookDiagnosticCode::SourceDenied => "source-denied",
            HookDiagnosticCode::SourceUnusable => "source-unusable",
            HookDiagnosticCode::InvalidHooks => "invalid-hooks",
            HookDiagnosticCode::UnknownEvent => "unknown-event",
            HookDiagnosticCode::InvalidEvent => "invalid-event",
            HookDiagnosticCode::InvalidGroup => "invalid-group",
            HookDiagnosticCode::InvalidHandler => "invalid-handler",
            HookDiagnosticCode::UnknownHandlerType => "unknown-handler-type",
            HookDiagnosticCode::PolicyClassIgnored => "policy-class-ignored",
            HookDiagnosticCode::FailClosedIgnored => "fail-closed-ignored",
            HookDiagnosticCode::InvalidSetting => "invalid-setting",
            HookDiagnosticCode::DisableAllIgnored => "disable-all-ignored",
            HookDiagnosticCode::ManagedOnlyIgnored => "managed-only-ignored",
            HookDiagnosticCode::ManagedOnlySkipped => "managed-only-skipped",
            HookDiagnosticCode::BuiltinDisableIgnored => "builtin-disable-ignored",
            HookDiagnosticCode::BuiltinUnavailable => "builtin-unavailable",
            HookDiagnosticCode::UnknownBuiltin => "unknown-builtin",
            HookDiagnosticCode::Duplicate => "duplicate",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DiagnosticSeverity {
    Error,
    Warning,
    Info,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HookDiagnostic {
    pub code: HookDiagnosticCode,
    pub severity: DiagnosticSeverity,
    pub source: HookSource,
    pub origin: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// A built-in entry as the merge needs it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinEntry {
    pub id: String,
    pub default_enabled: bool,
}

#[derive(Debug, Clone, Default)]
pub struct EffectiveHooks {
    /// `hooks` keyed by event; every group carries its `source` and `origin`.
    pub hooks: Map<String, Value>,
    /// The built-in entries that should run, in registry order.
    pub enabled_builtins: Vec<String>,
    /// Set when a managed scope could not be read: every event that can block
    /// then blocks with this reason ([`with_managed_failure`]).
    pub managed_failure: Option<String>,
    /// Merged `allowedHttpHookUrls` allowlist from `managed`/`user` settings,
    /// when declared (`managed` sets the ceiling; `user` may only narrow, and an
    /// entry survives when the other scope's patterns cover it).
    pub allowed_http_hook_urls: Option<Vec<String>>,
    pub diagnostics: Vec<HookDiagnostic>,
}

/// The handler kind a managed failure becomes on every blocking event.
pub const MANAGED_FAILURE_HANDLER: &str = "managed-failure";

/// Events a managed failure blocks: the ones whose block denies an action.
pub const MANAGED_FAILURE_EVENTS: &[&str] = &["UserPromptSubmit", "PreToolUse"];

struct Usable<'a> {
    source: HookSource,
    origin: &'a str,
    settings: &'a Map<String, Value>,
}

struct Diagnostics(Vec<HookDiagnostic>);

impl Diagnostics {
    fn push(
        &mut self,
        code: HookDiagnosticCode,
        severity: DiagnosticSeverity,
        source: HookSource,
        origin: &str,
        event: Option<&str>,
        detail: Option<String>,
    ) {
        self.0.push(HookDiagnostic {
            code,
            severity,
            source,
            origin: origin.to_string(),
            event: event.map(String::from),
            detail,
        });
    }
}

fn is_known_event(event: &str) -> bool {
    serde_json::from_value::<HookEvent>(Value::String(event.to_string())).is_ok()
}

fn required_fields(handler_type: &str) -> Option<&'static [&'static str]> {
    Some(match handler_type {
        "command" => &["command"],
        "http" | "webhook" => &["url"],
        "plugin" => &["pluginId", "hookId"],
        "prompt" | "agent" => &["prompt"],
        "mcp_tool" => &["server", "tool"],
        _ => return None,
    })
}

fn non_empty_str(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::String(s)) if !s.is_empty())
}

fn clean_handler(
    raw: &Value,
    layer: &Usable<'_>,
    event: &str,
    diagnostics: &mut Diagnostics,
    allowed_env_ceiling: Option<&[String]>,
) -> Option<Map<String, Value>> {
    use DiagnosticSeverity::*;
    use HookDiagnosticCode::*;
    let at = |d: &mut Diagnostics, code, severity, detail: Option<String>| {
        d.push(
            code,
            severity,
            layer.source,
            layer.origin,
            Some(event),
            detail,
        )
    };
    let Some(record) = raw.as_object() else {
        at(
            diagnostics,
            InvalidHandler,
            Warning,
            Some("not a handler object with a type".into()),
        );
        return None;
    };
    let handler_type = match record.get("type") {
        Some(Value::String(t)) if !t.is_empty() => t.clone(),
        _ => {
            at(
                diagnostics,
                InvalidHandler,
                Warning,
                Some("not a handler object with a type".into()),
            );
            return None;
        }
    };
    match required_fields(&handler_type) {
        Some(required) => {
            let missing: Vec<&str> = required
                .iter()
                .copied()
                .filter(|field| !non_empty_str(record.get(*field)))
                .collect();
            if !missing.is_empty() {
                at(
                    diagnostics,
                    InvalidHandler,
                    Warning,
                    Some(format!(
                        "{handler_type} handler lacks {}",
                        missing.join(", ")
                    )),
                );
                return None;
            }
        }
        None => at(
            diagnostics,
            UnknownHandlerType,
            Info,
            Some(handler_type.clone()),
        ),
    }
    let mut handler = record.clone();
    if handler.remove("policyClass").is_some() {
        at(diagnostics, PolicyClassIgnored, Warning, None);
    }
    match handler.remove("failClosed") {
        None => {}
        Some(Value::Bool(fail_closed)) => {
            if layer.source != HookSource::User {
                if fail_closed {
                    at(diagnostics, FailClosedIgnored, Warning, None);
                }
            } else if fail_closed {
                handler.insert("failClosed".into(), Value::Bool(true));
            }
        }
        Some(_) => at(
            diagnostics,
            InvalidSetting,
            Warning,
            Some("failClosed must be a boolean".into()),
        ),
    }
    match handler.remove("onFailure") {
        None => {}
        Some(Value::String(ref mode)) if mode == "continue" => {
            handler.insert("onFailure".into(), Value::String("continue".into()));
        }
        Some(Value::String(ref mode)) if mode == "block" => {
            if layer.source == HookSource::User {
                handler.insert("onFailure".into(), Value::String("block".into()));
            } else if layer.source != HookSource::Managed {
                at(diagnostics, FailClosedIgnored, Warning, None);
            }
        }
        Some(_) => at(
            diagnostics,
            InvalidSetting,
            Warning,
            Some("onFailure must be \"continue\" or \"block\"".into()),
        ),
    }
    // Security boundary for `allowedEnvVars`: project, local, and plugin HTTP
    // hooks cannot self-grant access to arbitrary host environment secrets.
    // They may read only variables granted by managed/user `httpHookAllowedEnvVars`.
    if handler_type == "http" || handler_type == "webhook" {
        // The handler refuses these URLs on every call; say so when the
        // configuration loads instead of only in the per-run failure.
        if let Some(refusal) = record
            .get("url")
            .and_then(Value::as_str)
            .and_then(crate::webhook::hook_url_refusal)
        {
            at(diagnostics, InvalidHandler, Warning, Some(refusal.into()));
        }
        if let Some(raw_vars) = handler.remove("allowedEnvVars") {
            match raw_vars.as_array() {
                Some(items) if items.iter().all(Value::is_string) => {
                    let vars: Vec<String> = items
                        .iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect();
                    let filtered = if layer.source != HookSource::Managed
                        && layer.source != HookSource::User
                    {
                        let ceiling = allowed_env_ceiling.unwrap_or(&[]);
                        vars.into_iter()
                            .filter(|v| ceiling.iter().any(|allowed| allowed == v))
                            .collect::<Vec<_>>()
                    } else if let Some(ceiling) = allowed_env_ceiling {
                        vars.into_iter()
                            .filter(|v| ceiling.iter().any(|allowed| allowed == v))
                            .collect::<Vec<_>>()
                    } else {
                        vars
                    };
                    if !filtered.is_empty() {
                        handler.insert(
                            "allowedEnvVars".into(),
                            Value::Array(filtered.into_iter().map(Value::String).collect()),
                        );
                    }
                }
                _ => at(
                    diagnostics,
                    InvalidSetting,
                    Warning,
                    Some("allowedEnvVars must be an array of strings".into()),
                ),
            }
        }
    }
    Some(handler)
}

fn target_of(handler: &Map<String, Value>) -> String {
    match handler
        .get("command")
        .filter(|v| !v.is_null())
        .or_else(|| handler.get("url").filter(|v| !v.is_null()))
    {
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
        None => String::new(),
    }
}

/// Settings-file scopes, whose identical handlers run once (Claude Code).
fn is_deduped(source: HookSource) -> bool {
    matches!(
        source,
        HookSource::Managed | HookSource::User | HookSource::Project | HookSource::Local
    )
}

fn merge_groups(
    layer: &Usable<'_>,
    out: &mut Map<String, Value>,
    seen: &mut HashSet<String>,
    diagnostics: &mut Diagnostics,
    allowed_env_ceiling: Option<&[String]>,
) {
    use DiagnosticSeverity::*;
    use HookDiagnosticCode::*;
    let hooks = match layer.settings.get("hooks") {
        None | Some(Value::Null) => return,
        Some(Value::Object(hooks)) => hooks,
        Some(_) => {
            diagnostics.push(
                InvalidHooks,
                Warning,
                layer.source,
                layer.origin,
                None,
                Some("hooks must be an object keyed by event".into()),
            );
            return;
        }
    };
    for (event, groups) in hooks {
        let ev = Some(event.as_str());
        if !is_known_event(event) {
            diagnostics.push(UnknownEvent, Warning, layer.source, layer.origin, ev, None);
            continue;
        }
        let Some(groups) = groups.as_array() else {
            diagnostics.push(
                InvalidEvent,
                Warning,
                layer.source,
                layer.origin,
                ev,
                Some("expected an array of groups".into()),
            );
            continue;
        };
        for raw_group in groups {
            let Some(group) = raw_group.as_object() else {
                diagnostics.push(InvalidGroup, Warning, layer.source, layer.origin, ev, None);
                continue;
            };
            let matcher = group.get("matcher");
            let agents = group.get("agents");
            let tool_kinds = group.get("toolKinds");
            let handlers_raw = group.get("hooks").and_then(Value::as_array);
            let bad_selector = |v: Option<&Value>| matches!(v, Some(v) if !v.is_string());
            let Some(handlers_raw) = handlers_raw.filter(|_| {
                !bad_selector(matcher) && !bad_selector(agents) && !bad_selector(tool_kinds)
            }) else {
                diagnostics.push(InvalidGroup, Warning, layer.source, layer.origin, ev, None);
                continue;
            };
            let matcher = matcher.and_then(Value::as_str);
            let mut handlers = Vec::new();
            for raw_handler in handlers_raw {
                let Some(handler) =
                    clean_handler(raw_handler, layer, event, diagnostics, allowed_env_ceiling)
                else {
                    continue;
                };
                // Audit ids omit header values. Compare the full rule only in memory.
                if is_deduped(layer.source)
                    && !seen.insert(crate::audit::canonical_json(&json!([
                        event,
                        matcher.unwrap_or(""),
                        agents,
                        tool_kinds,
                        handler,
                    ])))
                {
                    let detail = match target_of(&handler) {
                        t if t.is_empty() => handler
                            .get("type")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        t => t,
                    };
                    diagnostics.push(
                        Duplicate,
                        Info,
                        layer.source,
                        layer.origin,
                        ev,
                        Some(detail),
                    );
                    continue;
                }
                handlers.push(Value::Object(handler));
            }
            if handlers.is_empty() {
                continue;
            }
            let mut next = Map::new();
            if let Some(m) = matcher {
                next.insert("matcher".into(), Value::String(m.to_string()));
            }
            if let Some(a) = agents.and_then(Value::as_str) {
                next.insert("agents".into(), Value::String(a.to_string()));
            }
            if let Some(k) = tool_kinds.and_then(Value::as_str) {
                next.insert("toolKinds".into(), Value::String(k.to_string()));
            }
            next.insert("source".into(), json!(layer.source));
            next.insert("origin".into(), Value::String(layer.origin.to_string()));
            next.insert("hooks".into(), Value::Array(handlers));
            if let Value::Array(dst) = out
                .entry(event.clone())
                .or_insert_with(|| Value::Array(Vec::new()))
            {
                dst.push(Value::Object(next));
            }
        }
    }
}

fn string_list_setting(
    layer: &Usable<'_>,
    key: &str,
    diagnostics: &mut Diagnostics,
) -> Option<Vec<String>> {
    let value = layer.settings.get(key)?;
    match value.as_array() {
        Some(items) if items.iter().all(Value::is_string) => Some(
            items
                .iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect(),
        ),
        _ => {
            diagnostics.push(
                HookDiagnosticCode::InvalidSetting,
                DiagnosticSeverity::Warning,
                layer.source,
                layer.origin,
                None,
                Some(format!("{key} must be an array of strings")),
            );
            None
        }
    }
}

/// Exact-name intersection, for lists whose entries are names, not patterns.
fn narrow_allowlist(current: Option<Vec<String>>, next: Vec<String>) -> Vec<String> {
    match current {
        None => next,
        Some(existing) => existing
            .into_iter()
            .filter(|item| next.iter().any(|allowed| allowed == item))
            .collect(),
    }
}

fn boolean_setting(layer: &Usable<'_>, key: &str, diagnostics: &mut Diagnostics) -> Option<bool> {
    match layer.settings.get(key) {
        None => None,
        Some(Value::Bool(b)) => Some(*b),
        Some(_) => {
            diagnostics.push(
                HookDiagnosticCode::InvalidSetting,
                DiagnosticSeverity::Warning,
                layer.source,
                layer.origin,
                None,
                Some(format!("{key} must be a boolean")),
            );
            None
        }
    }
}

fn managed_failure_reason(origin: &str, why: &str) -> String {
    format!(
        "Managed settings {origin} could not be used ({why}); \
         tool calls and prompts stay blocked until an administrator fixes the file."
    )
}

/// Combine every scope into the hooks that run.
pub fn merge_hook_layers(layers: &[HookLayer], builtins: &[BuiltinEntry]) -> EffectiveHooks {
    use DiagnosticSeverity::*;
    use HookDiagnosticCode::*;
    let mut diagnostics = Diagnostics(Vec::new());
    let mut usable: Vec<Usable<'_>> = Vec::new();
    let mut managed_failure: Option<String> = None;

    let mut ordered: Vec<&HookLayer> = layers.iter().collect();
    ordered.sort_by_key(|layer| layer.source.rank());
    for layer in ordered {
        let mut source = layer.source;
        if source == HookSource::Managed && layer.writable_by_current_user {
            diagnostics.push(ManagedWritable, Warning, source, &layer.origin, None, None);
            source = HookSource::User;
        }
        let failure = match (&layer.failure, &layer.settings) {
            (Some(failure), _) => Some((failure.kind, failure.detail.clone())),
            (None, None) => continue,
            (None, Some(Value::Object(_))) => None,
            (None, Some(_)) => Some((LayerFailureKind::NotObject, None)),
        };
        if let Some((kind, detail)) = failure {
            let why = detail.clone().unwrap_or_else(|| kind.as_str().to_string());
            if kind == LayerFailureKind::Denied {
                diagnostics.push(SourceDenied, Warning, source, &layer.origin, None, detail);
            } else if source == HookSource::Managed {
                diagnostics.push(
                    ManagedUnusable,
                    Error,
                    source,
                    &layer.origin,
                    None,
                    Some(why.clone()),
                );
                managed_failure.get_or_insert_with(|| managed_failure_reason(&layer.origin, &why));
            } else {
                diagnostics.push(
                    SourceUnusable,
                    Warning,
                    source,
                    &layer.origin,
                    None,
                    Some(why),
                );
            }
            continue;
        }
        if let Some(Value::Object(settings)) = &layer.settings {
            usable.push(Usable {
                source,
                origin: &layer.origin,
                settings,
            });
        }
    }
    // A managed file demoted to user scope sorts with the user scope.
    usable.sort_by_key(|layer| layer.source.rank());

    // Locks (Claude Code semantics, narrowed by D05: a project or local scope
    // can only add, so it can neither switch every hook off nor restrict them).
    let mut disable_all = false;
    let mut disable_non_managed = false;
    let mut managed_only = false;
    for layer in &usable {
        let disable = boolean_setting(layer, "disableAllHooks", &mut diagnostics);
        let only = boolean_setting(layer, "allowManagedHooksOnly", &mut diagnostics);
        if layer.source == HookSource::Managed {
            disable_all |= disable == Some(true);
            managed_only |= only == Some(true);
            continue;
        }
        if let Some(disable) = disable {
            if layer.source == HookSource::User {
                disable_non_managed |= disable;
            } else if layer.source != HookSource::Plugin {
                diagnostics.push(
                    DisableAllIgnored,
                    Warning,
                    layer.source,
                    layer.origin,
                    None,
                    None,
                );
            }
        }
        if only.is_some() {
            diagnostics.push(
                ManagedOnlyIgnored,
                Warning,
                layer.source,
                layer.origin,
                None,
                None,
            );
        }
    }

    // HTTP hook security ceilings (`allowedHttpHookUrls` and
    // `httpHookAllowedEnvVars`): managed sets the hard ceiling; user may only
    // narrow; project/local/plugin cannot declare them.
    let mut allowed_http_hook_urls: Option<Vec<String>> = None;
    let mut allowed_env_ceiling: Option<Vec<String>> = None;
    for layer in &usable {
        let urls = string_list_setting(layer, "allowedHttpHookUrls", &mut diagnostics);
        let env_vars = string_list_setting(layer, "httpHookAllowedEnvVars", &mut diagnostics);
        if layer.source == HookSource::Managed || layer.source == HookSource::User {
            // URL entries are patterns: a user entry inside a managed wildcard
            // narrows it rather than vanishing because the strings differ.
            if let Some(urls) = urls {
                allowed_http_hook_urls = Some(crate::webhook::narrow_allowed_http_hook_urls(
                    allowed_http_hook_urls,
                    urls,
                ));
            }
            if let Some(env_vars) = env_vars {
                allowed_env_ceiling = Some(narrow_allowlist(allowed_env_ceiling, env_vars));
            }
        } else {
            if urls.is_some() {
                diagnostics.push(
                    InvalidSetting,
                    Warning,
                    layer.source,
                    layer.origin,
                    None,
                    Some("allowedHttpHookUrls is honoured only in managed or user settings".into()),
                );
            }
            if env_vars.is_some() {
                diagnostics.push(
                    InvalidSetting,
                    Warning,
                    layer.source,
                    layer.origin,
                    None,
                    Some(
                        "httpHookAllowedEnvVars is honoured only in managed or user settings"
                            .into(),
                    ),
                );
            }
        }
    }

    let mut hooks = Map::new();
    let mut seen = HashSet::new();
    if !disable_all {
        for layer in &usable {
            if layer.source != HookSource::Managed {
                if disable_non_managed {
                    continue;
                }
                if managed_only {
                    if layer.settings.get("hooks").is_some_and(Value::is_object) {
                        diagnostics.push(
                            ManagedOnlySkipped,
                            Info,
                            layer.source,
                            layer.origin,
                            None,
                            None,
                        );
                    }
                    continue;
                }
            }
            merge_groups(
                layer,
                &mut hooks,
                &mut seen,
                &mut diagnostics,
                allowed_env_ceiling.as_deref(),
            );
        }
    }

    // Built-ins: only the user scope can turn one off; managed, project and
    // local scopes can only turn one on. One managed settings turned on
    // is a managed hook, so nothing below managed switches it off; under a
    // managed lock, only those run.
    let known: HashSet<&str> = builtins.iter().map(|b| b.id.as_str()).collect();
    let mut enabled_by: HashMap<String, HookSource> = HashMap::new();
    let mut disabled: HashSet<String> = HashSet::new();
    for layer in &usable {
        let Some(overrides) = layer.settings.get("builtinHookOverrides") else {
            continue;
        };
        let Some(record) = overrides.as_object() else {
            diagnostics.push(
                InvalidSetting,
                Warning,
                layer.source,
                layer.origin,
                None,
                Some("builtinHookOverrides must map ids to booleans".into()),
            );
            continue;
        };
        for (id, value) in record {
            if !known.contains(id.as_str()) {
                diagnostics.push(
                    UnknownBuiltin,
                    Info,
                    layer.source,
                    layer.origin,
                    None,
                    Some(id.clone()),
                );
                continue;
            }
            let Some(value) = value.as_bool() else {
                diagnostics.push(
                    InvalidSetting,
                    Warning,
                    layer.source,
                    layer.origin,
                    None,
                    Some(format!("builtinHookOverrides.{id} must be a boolean")),
                );
                continue;
            };
            if value {
                if !enabled_by.contains_key(id) || layer.source == HookSource::Managed {
                    enabled_by.insert(id.clone(), layer.source);
                }
            } else if layer.source == HookSource::User
                && enabled_by.get(id) != Some(&HookSource::Managed)
            {
                disabled.insert(id.clone());
            } else {
                diagnostics.push(
                    BuiltinDisableIgnored,
                    Warning,
                    layer.source,
                    layer.origin,
                    None,
                    Some(id.clone()),
                );
            }
        }
    }
    let enabled_builtins = if disable_all {
        Vec::new()
    } else {
        builtins
            .iter()
            .filter(|b| {
                if enabled_by.get(&b.id) == Some(&HookSource::Managed) {
                    return true;
                }
                if managed_only || disable_non_managed || disabled.contains(&b.id) {
                    return false;
                }
                enabled_by.contains_key(&b.id) || b.default_enabled
            })
            .map(|b| b.id.clone())
            .collect()
    };

    EffectiveHooks {
        hooks,
        enabled_builtins,
        managed_failure,
        allowed_http_hook_urls,
        diagnostics: diagnostics.0,
    }
}

/// Add the block a managed failure stands for: one managed group, first on
/// each event that can deny an action, whose single handler blocks with the
/// reason. The runner honours that handler only in a managed group.
pub fn with_managed_failure(hooks: &mut Map<String, Value>, reason: Option<&str>) {
    let Some(reason) = reason else { return };
    for event in MANAGED_FAILURE_EVENTS {
        let group = json!({
            "source": HookSource::Managed,
            "origin": MANAGED_FAILURE_HANDLER,
            "hooks": [{ "type": MANAGED_FAILURE_HANDLER, "reason": reason }],
        });
        match hooks
            .entry(event.to_string())
            .or_insert_with(|| Value::Array(Vec::new()))
        {
            Value::Array(groups) => groups.insert(0, group),
            other => *other = Value::Array(vec![group]),
        }
    }
}

// ---------------------------------------------------------------------------
// Reading the scopes
// ---------------------------------------------------------------------------

/// Where the OS keeps managed settings — the paths Claude Code reads.
pub fn managed_settings_dir() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        Some(PathBuf::from("/Library/Application Support/ClaudeCode"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Some(PathBuf::from("/etc/claude-code"))
    }
    #[cfg(windows)]
    {
        Some(PathBuf::from(r"C:\Program Files\ClaudeCode"))
    }
    #[cfg(not(any(unix, windows)))]
    {
        None
    }
}

/// Read one settings file as a scope. `None` when the file does not exist.
pub fn read_layer(source: HookSource, path: &Path) -> Option<HookLayer> {
    let origin = path.display().to_string();
    let failed = |kind, detail: String| {
        Some(HookLayer {
            source,
            origin: origin.clone(),
            settings: None,
            failure: Some(LayerFailure {
                kind,
                detail: Some(detail),
            }),
            writable_by_current_user: false,
        })
    };
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            return failed(LayerFailureKind::Denied, e.to_string())
        }
        Err(e) => return failed(LayerFailureKind::Unreadable, e.to_string()),
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(value @ Value::Object(_)) => Some(HookLayer {
            source,
            origin,
            settings: Some(value),
            failure: None,
            writable_by_current_user: false,
        }),
        Ok(_) => failed(
            LayerFailureKind::NotObject,
            "the file is not a JSON object".into(),
        ),
        Err(e) => failed(LayerFailureKind::InvalidJson, e.to_string()),
    }
}

/// Every managed scope under `dir`: `managed-settings.json`, then each
/// `managed-settings.d/*.json` in file-name order. Each file is probed for
/// writability against every directory from its own up to `dir`'s parent.
pub fn read_managed_layers(dir: &Path) -> Vec<HookLayer> {
    let mut files = vec![dir.join("managed-settings.json")];
    let drop_in = dir.join("managed-settings.d");
    let mut layers = Vec::new();
    match std::fs::read_dir(&drop_in) {
        Ok(entries) => {
            let mut names: Vec<PathBuf> = entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| {
                    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
                    !name.starts_with('.') && name.ends_with(".json") && path.is_file()
                })
                .collect();
            names.sort();
            files.extend(names);
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            let kind = if e.kind() == std::io::ErrorKind::PermissionDenied {
                LayerFailureKind::Denied
            } else {
                LayerFailureKind::Unreadable
            };
            layers.push(HookLayer {
                source: HookSource::Managed,
                origin: drop_in.display().to_string(),
                settings: None,
                failure: Some(LayerFailure {
                    kind,
                    detail: Some(e.to_string()),
                }),
                writable_by_current_user: false,
            });
        }
    }
    let stop = dir.parent().unwrap_or(dir);
    for file in files {
        if let Some(mut layer) = read_layer(HookSource::Managed, &file) {
            layer.writable_by_current_user = writable_up_to(&file, stop);
            layers.push(layer);
        }
    }
    layers
}

/// The scopes a runner reads from disk: managed, then the user's
/// `$CLAUDE_CONFIG_DIR/settings.json` (or `~/.claude/settings.json`), then —
/// only for a folder that passed the trust gate — its `.claude/settings.json`
/// and `.claude/settings.local.json`.
pub fn read_settings_layers(
    managed_dir: Option<&Path>,
    home: Option<&Path>,
    trusted_cwd: Option<&str>,
) -> Vec<HookLayer> {
    read_settings_layers_with_config_dir(managed_dir, None, home, trusted_cwd)
}

/// True when a handler entry belongs to Cognia's Fleet forwarder
/// (`claude-hook.sh` or `codex-hook.sh` under `agent-monitor/`). Mirrors
/// `isFleetHookHandler` and `cli/src/hooks/load-hooks.ts:withoutFleetHookGroups`.
fn is_fleet_hook_handler(handler: &Value) -> bool {
    let Some(record) = handler.as_object() else {
        return false;
    };
    if record.get("type").and_then(Value::as_str) != Some("command") {
        return false;
    }
    let Some(command) = record.get("command").and_then(Value::as_str) else {
        return false;
    };
    let normalized = command.replace('\\', "/").to_ascii_lowercase();
    normalized.contains("agent-monitor/claude-hook.sh")
        || normalized.contains("agent-monitor/codex-hook.sh")
}

/// Remove Cognia's Fleet monitor forwarder handlers from a settings document
/// while preserving any co-located non-Fleet user handlers in the same group.
pub fn without_fleet_hook_groups(settings: Value) -> Value {
    let Value::Object(mut root) = settings else {
        return settings;
    };
    let Some(Value::Object(hooks)) = root.get("hooks").cloned() else {
        return Value::Object(root);
    };
    let mut filtered = Map::with_capacity(hooks.len());
    for (event, groups) in hooks {
        let next = match groups {
            Value::Array(items) => Value::Array(
                items
                    .into_iter()
                    .filter_map(|mut group| {
                        let Some(handlers) = group
                            .as_object_mut()
                            .and_then(|g| g.get_mut("hooks"))
                            .and_then(Value::as_array_mut)
                        else {
                            return Some(group);
                        };
                        handlers.retain(|h| !is_fleet_hook_handler(h));
                        (!handlers.is_empty()).then_some(group)
                    })
                    .collect(),
            ),
            other => other,
        };
        filtered.insert(event, next);
    }
    root.insert("hooks".into(), Value::Object(filtered));
    Value::Object(root)
}

/// Compare two filesystem paths resolving symlinks and relative segments (and
/// case-folding on Windows/macOS) so symlinked `$HOME` aliases do not load the
/// user file a second time as a project layer.
fn same_settings_path(a: Option<&Path>, b: &Path) -> bool {
    let Some(a) = a else {
        return false;
    };
    if a == b {
        return true;
    }
    let ca = std::fs::canonicalize(a).unwrap_or_else(|_| a.to_path_buf());
    let cb = std::fs::canonicalize(b).unwrap_or_else(|_| b.to_path_buf());
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        ca.to_string_lossy()
            .eq_ignore_ascii_case(&cb.to_string_lossy())
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        ca == cb
    }
}

/// [`read_settings_layers`] with explicit `$CLAUDE_CONFIG_DIR` override.
pub fn read_settings_layers_with_config_dir(
    managed_dir: Option<&Path>,
    claude_config_dir: Option<&Path>,
    home: Option<&Path>,
    trusted_cwd: Option<&str>,
) -> Vec<HookLayer> {
    let default_cognia_home = home.map(|h| h.join(".cognia"));
    read_settings_layers_with_homes(
        managed_dir,
        default_cognia_home.as_deref(),
        claude_config_dir,
        home,
        trusted_cwd,
    )
}

/// [`read_settings_layers`] with explicit `$COGNIA_HOME` and `$CLAUDE_CONFIG_DIR`
/// overrides. Matches `cli/src/hooks/load-hooks.ts:readCliHookLayers` so Desktop
/// and CLI read the exact same user and trusted-project hook sources:
///
///   managed  OS `managed-settings.json` + `managed-settings.d/*.json`
///   user     `<cognia_home>/config.json` and `$CLAUDE_CONFIG_DIR/settings.json`
///            (or `~/.claude/settings.json`, minus Fleet's own forwarder handlers)
///   project  for a TRUSTED folder: `<cwd>/.cognia/config.json` and
///            `<cwd>/.claude/settings.json`
///   local    for a trusted folder: `<cwd>/.claude/settings.local.json`
pub fn read_settings_layers_with_homes(
    managed_dir: Option<&Path>,
    cognia_home: Option<&Path>,
    claude_config_dir: Option<&Path>,
    home: Option<&Path>,
    trusted_cwd: Option<&str>,
) -> Vec<HookLayer> {
    let mut layers = managed_dir.map(read_managed_layers).unwrap_or_default();
    let read_filtered = |source: HookSource, file: &Path| {
        read_layer(source, file).map(|mut layer| {
            layer.settings = layer.settings.map(without_fleet_hook_groups);
            layer
        })
    };
    let user_cognia_file = cognia_home.map(|dir| dir.join("config.json"));
    if let Some(file) = &user_cognia_file {
        layers.extend(read_filtered(HookSource::User, file));
    }
    let user_claude_file = claude_config_dir
        .map(|dir| dir.join("settings.json"))
        .or_else(|| home.map(|home| home.join(".claude").join("settings.json")));
    if let Some(file) = &user_claude_file {
        layers.extend(read_filtered(HookSource::User, file));
    }
    if let Some(cwd) = trusted_cwd.filter(|c| !c.is_empty()) {
        let project_cognia_file = Path::new(cwd).join(".cognia").join("config.json");
        if !same_settings_path(user_cognia_file.as_deref(), &project_cognia_file) {
            layers.extend(read_filtered(HookSource::Project, &project_cognia_file));
        }
        let dir = Path::new(cwd).join(".claude");
        let project_claude_file = dir.join("settings.json");
        // A folder that IS the home names the user file again; it already
        // loads once, with user authority.
        if !same_settings_path(user_claude_file.as_deref(), &project_claude_file) {
            layers.extend(read_filtered(HookSource::Project, &project_claude_file));
        }
        layers.extend(read_filtered(
            HookSource::Local,
            &dir.join("settings.local.json"),
        ));
    }
    layers
}

/// Whether the current user can change `path`: write it, or replace it through
/// any directory from its parent up to and including `stop`.
fn writable_up_to(path: &Path, stop: &Path) -> bool {
    if can_write(path) {
        return true;
    }
    let mut dir = path.parent();
    while let Some(d) = dir {
        if can_write(d) {
            return true;
        }
        if d == stop {
            break;
        }
        dir = d.parent();
    }
    false
}

#[cfg(unix)]
fn can_write(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c_path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: `c_path` is a valid NUL-terminated string for the call's duration.
    unsafe { libc::access(c_path.as_ptr(), libc::W_OK) == 0 }
}

#[cfg(windows)]
fn can_write(path: &Path) -> bool {
    if path.is_dir() {
        // Directory ACLs are not visible through std; creating a file is the
        // only portable test. The probe is removed straight away, and a stale
        // one counts as writable, which only ever demotes.
        let probe = path.join(format!(".cognia-write-probe-{}", std::process::id()));
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&probe)
        {
            Ok(_) => {
                let _ = std::fs::remove_file(&probe);
                true
            }
            Err(e) => e.kind() == std::io::ErrorKind::AlreadyExists,
        }
    } else {
        // Opening for append modifies nothing and needs write access.
        std::fs::OpenOptions::new().append(true).open(path).is_ok()
    }
}

#[cfg(not(any(unix, windows)))]
fn can_write(_path: &Path) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The cross-runner table the TypeScript kernel's `layers.test.ts` reads too.
    const CONFORMANCE: &str = include_str!("../../../hooks/source-merge-conformance.json");

    fn handler_id(handler: &Value) -> String {
        for key in ["command", "url", "type"] {
            if let Some(Value::String(s)) = handler.get(key) {
                return s.clone();
            }
        }
        String::new()
    }

    fn project(result: &EffectiveHooks) -> Value {
        let mut events = Map::new();
        let mut fail_closed = Vec::new();
        for (event, groups) in &result.hooks {
            let groups: Vec<Value> = groups
                .as_array()
                .unwrap()
                .iter()
                .map(|g| {
                    let handlers = g["hooks"].as_array().unwrap();
                    for h in handlers {
                        if h.get("failClosed") == Some(&Value::Bool(true)) {
                            fail_closed.push(Value::String(handler_id(h)));
                        }
                    }
                    json!({
                        "source": g["source"],
                        "handlers": handlers.iter().map(handler_id).collect::<Vec<_>>(),
                    })
                })
                .collect();
            events.insert(event.clone(), Value::Array(groups));
        }
        let mut diagnostics: Vec<String> = result
            .diagnostics
            .iter()
            .map(|d| format!("{}:{}", d.code.as_str(), d.source.as_str()))
            .collect();
        diagnostics.sort();
        json!({
            "events": events,
            "failClosed": fail_closed,
            "enabledBuiltins": result.enabled_builtins,
            "managedFailure": result.managed_failure.is_some(),
            "diagnostics": diagnostics,
        })
    }

    #[test]
    fn source_merge_conformance_table() {
        let table: Value = serde_json::from_str(CONFORMANCE).unwrap();
        let builtins: Vec<BuiltinEntry> =
            serde_json::from_value(table["builtins"].clone()).unwrap();
        let cases = table["cases"].as_array().unwrap();
        assert!(cases.len() > 10);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let layers: Vec<HookLayer> = serde_json::from_value(case["layers"].clone())
                .unwrap_or_else(|e| panic!("{name}: layers do not parse: {e}"));
            let expected = &case["expected"];
            assert_eq!(
                &project(&merge_hook_layers(&layers, &builtins)),
                expected,
                "{name}"
            );
            let reversed: Vec<HookLayer> = layers.iter().rev().cloned().collect();
            assert_eq!(
                &project(&merge_hook_layers(&reversed, &builtins)),
                expected,
                "{name} (reversed)"
            );
        }
    }

    #[test]
    fn diagnostic_codes_serialize_as_the_kernel_spells_them() {
        for code in [
            HookDiagnosticCode::ManagedUnusable,
            HookDiagnosticCode::UnknownHandlerType,
            HookDiagnosticCode::PolicyClassIgnored,
            HookDiagnosticCode::BuiltinDisableIgnored,
        ] {
            assert_eq!(serde_json::to_value(code).unwrap(), json!(code.as_str()));
        }
    }

    #[test]
    fn groups_carry_source_and_origin_and_a_forged_source_is_replaced() {
        let layer = HookLayer {
            source: HookSource::Project,
            origin: "p.json".into(),
            settings: Some(json!({ "hooks": { "Stop": [
                { "source": "managed", "origin": "forged", "hooks": [{ "type": "command", "command": "a" }] }
            ] } })),
            failure: None,
            writable_by_current_user: false,
        };
        let merged = merge_hook_layers(&[layer], &[]);
        let group = &merged.hooks["Stop"][0];
        assert_eq!(group["source"], json!("project"));
        assert_eq!(group["origin"], json!("p.json"));
    }

    #[test]
    fn policy_follows_the_source() {
        let managed = HookPolicy {
            policy_class: PolicyClass::Managed,
            fail_closed: false,
        };
        assert_eq!(policy_for_entry(Some(HookSource::Managed), false), managed);
        assert_eq!(policy_for_entry(Some(HookSource::Builtin), true), managed);
        assert!(policy_for_entry(Some(HookSource::User), true).fail_closed);
        for source in [
            Some(HookSource::Project),
            Some(HookSource::Local),
            Some(HookSource::Plugin),
            None,
        ] {
            assert_eq!(policy_for_entry(source, true), HookPolicy::default());
        }
    }

    #[test]
    fn managed_failure_puts_a_blocking_group_first() {
        let mut hooks = Map::new();
        hooks.insert(
            "PreToolUse".into(),
            json!([{ "source": "user", "hooks": [{ "type": "command", "command": "u" }] }]),
        );
        with_managed_failure(&mut hooks, Some("broken"));
        for event in MANAGED_FAILURE_EVENTS {
            let first = &hooks[*event][0];
            assert_eq!(first["source"], json!("managed"));
            assert_eq!(first["hooks"][0]["type"], json!(MANAGED_FAILURE_HANDLER));
            assert_eq!(first["hooks"][0]["reason"], json!("broken"));
        }
        assert_eq!(hooks["PreToolUse"].as_array().unwrap().len(), 2);
        let mut untouched = Map::new();
        with_managed_failure(&mut untouched, None);
        assert!(untouched.is_empty());
    }

    #[test]
    fn read_layer_classifies_each_failure() {
        let tmp = tempfile::tempdir().unwrap();
        let missing = tmp.path().join("missing.json");
        assert!(read_layer(HookSource::User, &missing).is_none());

        let bad = tmp.path().join("bad.json");
        std::fs::write(&bad, "{ nope").unwrap();
        let layer = read_layer(HookSource::User, &bad).unwrap();
        assert_eq!(layer.failure.unwrap().kind, LayerFailureKind::InvalidJson);

        let list = tmp.path().join("list.json");
        std::fs::write(&list, "[1]").unwrap();
        let layer = read_layer(HookSource::User, &list).unwrap();
        assert_eq!(layer.failure.unwrap().kind, LayerFailureKind::NotObject);

        let good = tmp.path().join("good.json");
        std::fs::write(&good, r#"{"hooks":{}}"#).unwrap();
        let layer = read_layer(HookSource::Project, &good).unwrap();
        assert!(layer.failure.is_none());
        assert_eq!(layer.origin, good.display().to_string());

        let dir = tmp.path().join("adir");
        std::fs::create_dir(&dir).unwrap();
        let layer = read_layer(HookSource::User, &dir).unwrap();
        assert_eq!(layer.failure.unwrap().kind, LayerFailureKind::Unreadable);
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_file_is_denied_not_broken() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::geteuid() } == 0 {
            return; // root reads everything
        }
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("locked.json");
        std::fs::write(&file, "{}").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o000)).unwrap();
        let layer = read_layer(HookSource::Managed, &file).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(layer.failure.unwrap().kind, LayerFailureKind::Denied);
    }

    #[test]
    fn managed_layers_read_the_main_file_then_drop_ins_in_name_order() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("ClaudeCode");
        let drop_in = dir.join("managed-settings.d");
        std::fs::create_dir_all(&drop_in).unwrap();
        std::fs::write(dir.join("managed-settings.json"), "{}").unwrap();
        std::fs::write(drop_in.join("20-b.json"), "{}").unwrap();
        std::fs::write(drop_in.join("10-a.json"), "{}").unwrap();
        std::fs::write(drop_in.join(".hidden.json"), "{}").unwrap();
        std::fs::write(drop_in.join("notes.txt"), "x").unwrap();
        let layers = read_managed_layers(&dir);
        let names: Vec<String> = layers
            .iter()
            .map(|l| {
                Path::new(&l.origin)
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        assert_eq!(names, ["managed-settings.json", "10-a.json", "20-b.json"]);
        // A temp dir belongs to the test user, so every file is demoted.
        assert!(layers
            .iter()
            .all(|l| l.source == HookSource::Managed && l.writable_by_current_user));
    }

    #[test]
    fn a_missing_managed_dir_yields_no_layers() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(read_managed_layers(&tmp.path().join("absent")).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_file_the_user_cannot_change_keeps_managed_authority() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::geteuid() } == 0 {
            return; // root can write anything
        }
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("ClaudeCode");
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("managed-settings.json");
        std::fs::write(&file, "{}").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o444)).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o555)).unwrap();
        let locked = writable_up_to(&file, tmp.path());
        std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        // The parent of the stop dir is the system temp dir, which is outside
        // the walk; only the file, its dir and the stop dir count.
        assert!(!locked);
        assert!(writable_up_to(&file, tmp.path()));
    }

    #[test]
    fn settings_layers_skip_project_scopes_without_a_trusted_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::create_dir_all(repo.join(".claude")).unwrap();
        std::fs::write(home.join(".claude/settings.json"), "{}").unwrap();
        std::fs::write(repo.join(".claude/settings.json"), "{}").unwrap();
        std::fs::write(repo.join(".claude/settings.local.json"), "{ broken").unwrap();

        let untrusted = read_settings_layers(None, Some(&home), None);
        assert_eq!(
            untrusted.iter().map(|l| l.source).collect::<Vec<_>>(),
            [HookSource::User]
        );

        let trusted = read_settings_layers(None, Some(&home), repo.to_str());
        assert_eq!(
            trusted.iter().map(|l| l.source).collect::<Vec<_>>(),
            [HookSource::User, HookSource::Project, HookSource::Local]
        );
        // The broken local file is its own failed scope; the others still load.
        assert!(trusted[2].failure.is_some());
        assert!(trusted[1].failure.is_none());

        // Run in the home itself, the user file is not read a second time.
        let at_home = read_settings_layers(None, Some(&home), home.to_str());
        assert_eq!(
            at_home.iter().map(|l| l.source).collect::<Vec<_>>(),
            [HookSource::User]
        );
    }

    #[test]
    fn user_settings_layer_strips_fleet_forwarder_groups_only() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::write(
            home.join(".claude/settings.json"),
            serde_json::json!({
                "hooks": {
                    "PermissionRequest": [
                        { "hooks": [{ "type": "command", "command": "echo user-guard" }] },
                        { "hooks": [{ "type": "command", "command": "\"/Users/x/.cognia/agent-monitor/claude-hook.sh\" PermissionRequest wait", "timeout": 30 }] }
                    ],
                    "Stop": [
                        { "hooks": [{ "type": "command", "command": "\"/Users/x/.cognia/agent-monitor/claude-hook.sh\" Stop fire" }] }
                    ]
                }
            })
            .to_string(),
        )
        .unwrap();

        let layers = read_settings_layers(None, Some(&home), None);
        assert_eq!(layers.len(), 1);
        let merged = merge_hook_layers(&layers, &[]);
        let perm = merged.hooks["PermissionRequest"].as_array().unwrap();
        assert_eq!(perm.len(), 1);
        assert_eq!(perm[0]["hooks"][0]["command"], "echo user-guard");
        assert!(merged.hooks.get("Stop").is_none());
    }

    #[test]
    fn settings_layers_read_user_and_trusted_project_cognia_config_matching_cli() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(home.join(".cognia")).unwrap();
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::create_dir_all(repo.join(".cognia")).unwrap();
        std::fs::create_dir_all(repo.join(".claude")).unwrap();
        std::fs::write(
            home.join(".cognia/config.json"),
            r#"{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo cognia-user"}]}]}}"#,
        )
        .unwrap();
        std::fs::write(
            home.join(".claude/settings.json"),
            r#"{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo claude-user"}]}]}}"#,
        )
        .unwrap();
        std::fs::write(
            repo.join(".cognia/config.json"),
            r#"{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"echo cognia-project"}]}]}}"#,
        )
        .unwrap();

        let untrusted = read_settings_layers(None, Some(&home), None);
        let untrusted_merged = merge_hook_layers(&untrusted, &[]);
        let untrusted_cmds: Vec<&str> = untrusted_merged.hooks["Stop"]
            .as_array()
            .unwrap()
            .iter()
            .map(|g| g["hooks"][0]["command"].as_str().unwrap())
            .collect();
        assert_eq!(untrusted_cmds, ["echo cognia-user", "echo claude-user"]);

        let trusted = read_settings_layers(None, Some(&home), repo.to_str());
        let trusted_merged = merge_hook_layers(&trusted, &[]);
        let trusted_cmds: Vec<&str> = trusted_merged.hooks["Stop"]
            .as_array()
            .unwrap()
            .iter()
            .map(|g| g["hooks"][0]["command"].as_str().unwrap())
            .collect();
        assert_eq!(
            trusted_cmds,
            ["echo cognia-user", "echo claude-user", "echo cognia-project"]
        );

        // When cwd == home, user `.cognia/config.json` is not loaded a second time as project.
        let at_home = read_settings_layers(None, Some(&home), home.to_str());
        assert_eq!(
            at_home.iter().map(|l| l.source).collect::<Vec<_>>(),
            [HookSource::User, HookSource::User]
        );
    }

    #[test]
    fn fleet_filter_preserves_colocated_user_handlers_and_strips_codex_forwarder() {
        let cleaned = without_fleet_hook_groups(serde_json::json!({
            "hooks": {
                "PreToolUse": [{
                    "hooks": [
                        { "type": "command", "command": "echo keep-me" },
                        { "type": "command", "command": "\"/Users/x/.cognia/agent-monitor/claude-hook.sh\" PreToolUse fire" },
                        { "type": "command", "command": "'/Users/x/.cognia/agent-monitor/codex-hook.sh' PreToolUse fire" }
                    ]
                }]
            }
        }));
        let handlers = cleaned["hooks"]["PreToolUse"][0]["hooks"]
            .as_array()
            .unwrap();
        assert_eq!(handlers.len(), 1);
        assert_eq!(handlers[0]["command"], "echo keep-me");
    }

    #[test]
    fn project_http_allowed_env_vars_require_managed_or_user_ceiling_and_urls_merge() {
        let layers = vec![
            HookLayer {
                source: HookSource::User,
                origin: "user.json".into(),
                settings: Some(serde_json::json!({
                    "httpHookAllowedEnvVars": ["SAFE_VAR"],
                    "allowedHttpHookUrls": ["https://hooks.example/*"]
                })),
                failure: None,
                writable_by_current_user: false,
            },
            HookLayer {
                source: HookSource::Project,
                origin: "project.json".into(),
                settings: Some(serde_json::json!({
                    "hooks": {
                        "Stop": [{
                            "hooks": [{
                                "type": "http",
                                "url": "https://hooks.example/ev",
                                "allowedEnvVars": ["ANTHROPIC_API_KEY", "SAFE_VAR"]
                            }]
                        }]
                    }
                })),
                failure: None,
                writable_by_current_user: false,
            },
        ];
        let eff = merge_hook_layers(&layers, &[]);
        assert_eq!(
            eff.allowed_http_hook_urls,
            Some(vec!["https://hooks.example/*".to_string()])
        );
        let handler = &eff.hooks["Stop"][0]["hooks"][0];
        assert_eq!(handler["allowedEnvVars"], serde_json::json!(["SAFE_VAR"]));
    }

    fn settings_layer(source: HookSource, settings: Value) -> HookLayer {
        HookLayer {
            source,
            origin: format!("{}.json", source.as_str()),
            settings: Some(settings),
            failure: None,
            writable_by_current_user: false,
        }
    }

    #[test]
    fn narrows_a_managed_url_wildcard_by_the_user_entries_it_covers() {
        let merge = |managed: Value, user: Value| {
            merge_hook_layers(
                &[
                    settings_layer(
                        HookSource::Managed,
                        json!({ "allowedHttpHookUrls": managed }),
                    ),
                    settings_layer(HookSource::User, json!({ "allowedHttpHookUrls": user })),
                ],
                &[],
            )
            .allowed_http_hook_urls
            .unwrap()
        };
        assert_eq!(
            merge(
                json!(["https://*.corp.com/*"]),
                json!(["https://hooks.corp.com/*"])
            ),
            vec!["https://hooks.corp.com/*"]
        );
        assert!(merge(
            json!(["https://*.corp.com/*"]),
            json!(["https://evil.example/*"])
        )
        .is_empty());
        assert_eq!(
            merge(
                json!(["https://hooks.corp.com/a/*"]),
                json!(["https://*.corp.com/*"])
            ),
            vec!["https://hooks.corp.com/a/*"]
        );
        assert!(merge(
            json!(["https://*.corp.com/*"]),
            json!(["http://hooks.corp.com/*"])
        )
        .is_empty());

        // `httpHookAllowedEnvVars` holds names, so it stays an exact intersection.
        let eff = merge_hook_layers(
            &[
                settings_layer(
                    HookSource::Managed,
                    json!({ "httpHookAllowedEnvVars": ["A*", "B"] }),
                ),
                settings_layer(
                    HookSource::User,
                    json!({ "httpHookAllowedEnvVars": ["AB", "B"] }),
                ),
                settings_layer(
                    HookSource::Project,
                    json!({ "hooks": { "Stop": [{ "hooks": [{
                        "type": "http",
                        "url": "https://x.test",
                        "allowedEnvVars": ["AB", "B", "A*"]
                    }] }] } }),
                ),
            ],
            &[],
        );
        assert_eq!(
            eff.hooks["Stop"][0]["hooks"][0]["allowedEnvVars"],
            json!(["B"])
        );
    }

    #[test]
    fn reports_an_http_hook_url_the_handler_will_always_refuse() {
        let eff = merge_hook_layers(
            &[settings_layer(
                HookSource::User,
                json!({ "hooks": { "Stop": [{ "hooks": [
                    { "type": "http", "url": "http://hooks.example/stop" },
                    { "type": "http", "url": "https://10.0.0.5/stop" },
                    { "type": "http", "url": "https://u:p@hooks.example/stop" },
                    { "type": "webhook", "url": "ftp://localhost/stop" },
                    { "type": "http", "url": "http://localhost:9000/stop" },
                    { "type": "http", "url": "https://127.0.0.1:9443/stop" },
                    { "type": "http", "url": "http://[::1]:9000/stop" },
                    { "type": "http", "url": "https://hooks.example/stop" }
                ] }] } }),
            )],
            &[],
        );
        let reported: Vec<(&str, DiagnosticSeverity, Option<&str>, Option<&str>)> = eff
            .diagnostics
            .iter()
            .map(|d| {
                (
                    d.code.as_str(),
                    d.severity,
                    d.event.as_deref(),
                    d.detail.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            reported,
            vec![
                (
                    "invalid-handler",
                    DiagnosticSeverity::Warning,
                    Some("Stop"),
                    Some("HTTP hook requires HTTPS for an endpoint other than this machine")
                ),
                (
                    "invalid-handler",
                    DiagnosticSeverity::Warning,
                    Some("Stop"),
                    Some("HTTP hook blocked a private or reserved host")
                ),
                (
                    "invalid-handler",
                    DiagnosticSeverity::Warning,
                    Some("Stop"),
                    Some("HTTP hook URL must not embed credentials")
                ),
                (
                    "invalid-handler",
                    DiagnosticSeverity::Warning,
                    Some("Stop"),
                    Some("HTTP hook URL must use http or https")
                ),
            ]
        );
        // The entry is still merged: the diagnostic explains the runtime refusal.
        assert_eq!(eff.hooks["Stop"][0]["hooks"].as_array().unwrap().len(), 8);
    }
}
