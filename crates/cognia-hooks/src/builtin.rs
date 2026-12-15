// Product-bundled built-in hooks (desktop side).
//
// Mirrors the TS registry in `lib/ai/agent/execution/hooks/builtin-hooks.ts`: a
// curated list of lifecycle command-hooks that ship with cognia and are merged
// UNDER every settings and plugin scope (built-ins run last). Each id is
// individually overridable via a `builtinHookOverrides` map (id → bool); which
// scope may switch one on or off is the merge's rule (`crate::sources`, D05),
// and absent ids fall back to `default_enabled`. Every entry is a guard that
// defaults to off; an override naming an id the registry no longer ships is
// ignored. Built-in groups carry `source: "builtin"`, so they fail closed.
//
// The scripts live in the install's `hooks/builtin/` resource dir and run with
// the process-wide Node runtime selected during desktop setup. They are product
// code, so they resolve only from install-owned locations (see
// [`builtin_dir_candidates`]). An unavailable guard keeps its selectors and
// failure policy in both the Rust and sidecar runners.

use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

use crate::sources::{
    BuiltinEntry, DiagnosticSeverity, HookDiagnostic, HookDiagnosticCode, HookSource,
};

/// One bundled hook contribution. Keep in lockstep with the TS `BUILTIN_HOOKS`.
pub struct BuiltinHookDef {
    pub id: &'static str,
    pub event: &'static str,
    pub matcher: Option<&'static str>,
    /// Tool-kind selector (`hooks/tool-kinds.json`): a built-in guard names
    /// what a call does, never one agent's tool names (D18).
    pub tool_kinds: Option<&'static str>,
    pub script: &'static str,
    pub default_enabled: bool,
}

pub const BUILTIN_HOOKS: &[BuiltinHookDef] = &[
    BuiltinHookDef {
        id: "pii-safety-guard",
        event: "UserPromptSubmit",
        matcher: None,
        tool_kinds: None,
        script: "pii-safety-guard.mjs",
        default_enabled: false,
    },
    BuiltinHookDef {
        id: "pii-safety-guard-tool",
        event: "PreToolUse",
        matcher: None,
        tool_kinds: None,
        script: "pii-safety-guard.mjs",
        default_enabled: false,
    },
    BuiltinHookDef {
        id: "tool-provenance-guard",
        event: "PreToolUse",
        matcher: None,
        tool_kinds: None,
        script: "tool-provenance-guard.mjs",
        default_enabled: false,
    },
    BuiltinHookDef {
        id: "command-auth-gate",
        event: "PreToolUse",
        // Every agent's shell, whatever it calls it: `Bash`, `shell`, `bash`, …
        matcher: None,
        tool_kinds: Some("execute"),
        script: "command-auth-gate.mjs",
        default_enabled: false,
    },
];

/// The registry as the merge needs it: ids and defaults, in registry order.
pub fn builtin_entries() -> Vec<BuiltinEntry> {
    BUILTIN_HOOKS
        .iter()
        .map(|def| BuiltinEntry {
            id: def.id.to_string(),
            default_enabled: def.default_enabled,
        })
        .collect()
}

/// The shell a command hook's text runs through (`command::run_command_handler`):
/// `sh -c` on POSIX, `cmd /d /s /c` on Windows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HookShell {
    Posix,
    Cmd,
}

impl HookShell {
    /// The shell command hooks run through on this platform.
    pub fn host() -> Self {
        if cfg!(windows) {
            HookShell::Cmd
        } else {
            HookShell::Posix
        }
    }
}

/// Quote one value as a single word for `shell`. `sh` gets single quotes, so
/// nothing in the value expands. `cmd` gets double quotes, which keep spaces
/// and `& | < > ^ ( )` literal; a `%` stays as written, because `%%` is an
/// escape only inside batch files and nothing keeps `%` literal inside a quoted
/// `cmd /c` argument (Windows paths hold no `"`).
pub fn quote_for(shell: HookShell, value: &str) -> String {
    match shell {
        HookShell::Posix => format!("'{}'", value.replace('\'', "'\"'\"'")),
        HookShell::Cmd => format!("\"{value}\""),
    }
}

/// [`quote_for`] this platform's shell.
pub fn quote(value: &str) -> String {
    quote_for(HookShell::host(), value)
}

/// Build the groups of the `enabled` built-ins keyed by event name (a
/// `settings.json` `hooks` sub-object), in registry order. Pure — `base_dir` +
/// `node_bin` are injected; an id the registry does not ship is ignored.
pub fn build_builtin_hooks(
    base_dir: &Path,
    node_bin: &str,
    enabled: &[String],
) -> Map<String, Value> {
    build_groups(enabled, |def| {
        command_handler(node_bin, &base_dir.join(def.script))
    })
}

fn command_handler(node: &str, script: &Path) -> Value {
    let command = format!("{} {}", quote(node), quote(&script.to_string_lossy()));
    json!({ "type": "command", "command": command })
}

fn build_groups(
    enabled: &[String],
    mut handler: impl FnMut(&BuiltinHookDef) -> Value,
) -> Map<String, Value> {
    let mut out: Map<String, Value> = Map::new();
    for def in BUILTIN_HOOKS {
        if !enabled.iter().any(|id| id == def.id) {
            continue;
        }
        let mut group = Map::new();
        if let Some(m) = def.matcher {
            group.insert("matcher".to_string(), json!(m));
        }
        if let Some(kinds) = def.tool_kinds {
            group.insert("toolKinds".to_string(), json!(kinds));
        }
        group.insert("source".to_string(), json!(HookSource::Builtin));
        group.insert("origin".to_string(), json!(format!("builtin:{}", def.id)));
        group.insert("hooks".to_string(), json!([handler(def)]));
        let arr = out
            .entry(def.event.to_string())
            .or_insert_with(|| Value::Array(Vec::new()));
        if let Value::Array(dst) = arr {
            dst.push(Value::Object(group));
        }
    }
    out
}

/// Append built-in groups after the groups already in `hooks`, per event: the
/// settings and plugin scopes run first, the built-ins last. Pure.
pub fn append_builtin_groups(hooks: &mut Map<String, Value>, builtin: Map<String, Value>) {
    for (event, groups) in builtin {
        let Value::Array(src) = groups else { continue };
        match hooks
            .entry(event)
            .or_insert_with(|| Value::Array(Vec::new()))
        {
            Value::Array(dst) => dst.extend(src),
            other => *other = Value::Array(src),
        }
    }
}

/// Where an install keeps `hooks/builtin/`, relative to its resource root: an
/// explicitly mapped resource, or Tauri's encoding of the array-form
/// `../hooks/builtin/*.mjs` entry (each parent component becomes `_up_`). The
/// same two forms `cognia_sidecar::packaged_sidecar_dir` accepts.
const PACKAGED_BUILTIN_DIRS: &[&[&str]] = &[&["hooks", "builtin"], &["_up_", "hooks", "builtin"]];

/// Each distinct script the registry runs, in registry order.
fn builtin_scripts() -> Vec<&'static str> {
    let mut scripts: Vec<&'static str> = Vec::new();
    for def in BUILTIN_HOOKS {
        if !scripts.contains(&def.script) {
            scripts.push(def.script);
        }
    }
    scripts
}

/// The registry scripts `dir` lacks.
fn missing_builtin_scripts(dir: &Path) -> Vec<&'static str> {
    builtin_scripts()
        .into_iter()
        .filter(|script| !dir.join(script).is_file())
        .collect()
}

/// The directories that may hold the bundled scripts, in precedence order.
///
/// The packaged resource root comes first (a Tauri resource dir, or a headless
/// Host's brain layout). Debug builds then add the checkout this crate was
/// compiled from, two levels above its manifest; the dev binary's cwd is
/// `src-tauri/`, so the repo root has to be anchored at compile time. The
/// process cwd is never a candidate: the scripts are product code, and a
/// project that shipped its own `hooks/builtin/` would otherwise be run in
/// their place.
fn builtin_dir_candidates(resource_dir: Option<&Path>) -> Vec<PathBuf> {
    let packaged = resource_dir.into_iter().flat_map(|root| {
        PACKAGED_BUILTIN_DIRS.iter().map(move |parts| {
            parts
                .iter()
                .fold(root.to_path_buf(), |dir, part| dir.join(part))
        })
    });
    #[cfg(debug_assertions)]
    let checkout = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .map(|root| root.join("hooks").join("builtin"));
    #[cfg(not(debug_assertions))]
    let checkout: Option<PathBuf> = None;
    packaged.chain(checkout).collect()
}

/// The first candidate that holds every registry script. A candidate missing
/// some is a torn copy: it is skipped with a warning naming what it lacks, so
/// a partial resource set never runs half the built-ins.
fn select_builtin_dir(candidates: Vec<PathBuf>) -> Option<PathBuf> {
    for candidate in candidates {
        if !candidate.is_dir() {
            continue;
        }
        let missing = missing_builtin_scripts(&candidate);
        if missing.is_empty() {
            return Some(candidate);
        }
        log::warn!(
            "built-in hook dir {} is incomplete (missing {}); skipping it",
            candidate.display(),
            missing.join(", ")
        );
    }
    None
}

/// Prefer a complete install. Otherwise check each enabled script at the
/// expected location and report the ones the package lacks.
fn resolve_builtin_dir(candidates: Vec<PathBuf>) -> Option<PathBuf> {
    let expected = candidates.first().cloned();
    select_builtin_dir(candidates).or_else(|| {
        log::error!(
            "no install location holds hooks/builtin with every script ({}); checking enabled scripts at {}",
            builtin_scripts().join(", "),
            expected
                .as_deref()
                .map_or_else(|| "nothing".to_string(), |dir| dir.display().to_string())
        );
        expected
    })
}

/// Resolve the bundled `hooks/builtin/` dir from the installed
/// [`crate::host::HOST`]'s resource root. Unit tests install no host, so they
/// resolve the debug checkout only.
fn builtin_base_dir() -> Option<PathBuf> {
    #[cfg(not(test))]
    let resource_dir = crate::host::HOST
        .try_get()
        .and_then(|host| host.resource_dir());
    #[cfg(test)]
    let resource_dir: Option<PathBuf> = None;
    resolve_builtin_dir(builtin_dir_candidates(resource_dir.as_deref()))
}

/// Emit one entry per enabled guard, including when its runtime is unavailable.
pub fn builtin_groups(
    enabled: &[String],
    diagnostics: &mut Vec<HookDiagnostic>,
) -> Map<String, Value> {
    if enabled.is_empty() {
        return Map::new();
    }
    materialize_groups(
        enabled,
        builtin_base_dir().as_deref(),
        cognia_core::node_runtime::node_executable().map_err(|error| error.to_string()),
        diagnostics,
    )
}

fn materialize_groups(
    enabled: &[String],
    base: Option<&Path>,
    node: Result<PathBuf, String>,
    diagnostics: &mut Vec<HookDiagnostic>,
) -> Map<String, Value> {
    build_groups(enabled, |def| {
        let script = base.map(|dir| dir.join(def.script));
        let reason = match (&node, script) {
            (Err(error), _) => format!("Node.js is unavailable: {error}"),
            (Ok(node), Some(script)) if script.is_file() => {
                return command_handler(&node.to_string_lossy(), &script);
            }
            _ => format!("Built-in hook script is missing: {}", def.script),
        };
        diagnostics.push(HookDiagnostic {
            code: HookDiagnosticCode::BuiltinUnavailable,
            severity: DiagnosticSeverity::Error,
            source: HookSource::Builtin,
            origin: format!("builtin:{}", def.id),
            event: Some(def.event.to_string()),
            detail: Some(reason.clone()),
        });
        json!({ "type": "builtin-unavailable", "reason": reason })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The shared registry table. Compiled in so this side fails when the Rust
    /// registry drifts from `lib/ai/agent/execution/hooks/builtin-hooks.ts` — they are two
    /// hand-maintained copies of the same list, and because
    /// `builtinHookOverrides` is keyed by id a drifted id also orphans the
    /// user's enable/disable choice on one shell.
    const LOCKSTEP: &str = include_str!("../../../hooks/builtin-hooks.lockstep.json");

    #[test]
    fn builtin_registry_matches_the_shared_lockstep_table() {
        let table: Value = serde_json::from_str(LOCKSTEP).unwrap();
        let expected = table["hooks"].as_array().expect("hooks array");
        assert_eq!(
            BUILTIN_HOOKS.len(),
            expected.len(),
            "built-in hook count drifted from the lockstep table"
        );
        for (def, want) in BUILTIN_HOOKS.iter().zip(expected) {
            assert_eq!(def.id, want["id"].as_str().unwrap());
            assert_eq!(def.event, want["event"].as_str().unwrap());
            assert_eq!(def.script, want["script"].as_str().unwrap());
            assert_eq!(
                def.default_enabled,
                want["defaultEnabled"].as_bool().unwrap()
            );
            assert_eq!(def.matcher, want["matcher"].as_str());
            assert_eq!(def.tool_kinds, want["toolKinds"].as_str());
        }
    }

    fn ids(list: &[&str]) -> Vec<String> {
        list.iter().map(|id| id.to_string()).collect()
    }

    #[test]
    fn a_fresh_install_emits_no_built_in_hooks() {
        // Every shipped entry is a guard that waits for the user's opt-in.
        assert!(BUILTIN_HOOKS.iter().all(|def| !def.default_enabled));
        assert!(build_builtin_hooks(Path::new("/base"), "node", &[]).is_empty());
        assert!(builtin_groups(&[], &mut Vec::new()).is_empty());
        assert!(builtin_entries().iter().all(|entry| !entry.default_enabled));
    }

    #[test]
    fn node_executable_and_script_paths_are_shell_quoted() {
        let cfg = build_builtin_hooks(
            Path::new("/Applications/Cognia App/hooks"),
            "/Applications/Cognia App/Node/bin/node",
            &ids(&["pii-safety-guard"]),
        );
        let command = cfg["UserPromptSubmit"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap();

        assert_eq!(
            command,
            format!(
                "{} {}",
                quote("/Applications/Cognia App/Node/bin/node"),
                quote("/Applications/Cognia App/hooks/pii-safety-guard.mjs")
            )
        );
    }

    #[test]
    fn posix_hook_arguments_do_not_expand_shell_syntax() {
        assert_eq!(
            quote_for(HookShell::Posix, "$HOME/$(touch nope)/`id`/it's"),
            "'$HOME/$(touch nope)/`id`/it'\"'\"'s'"
        );
    }

    #[test]
    fn cmd_hook_arguments_are_double_quoted_as_written() {
        assert_eq!(
            quote_for(HookShell::Cmd, r"C:\Program Files\a&b (x)^y\100%"),
            r#""C:\Program Files\a&b (x)^y\100%""#
        );
    }

    #[test]
    fn the_host_shell_is_cmd_only_on_windows() {
        assert_eq!(
            HookShell::host(),
            if cfg!(windows) {
                HookShell::Cmd
            } else {
                HookShell::Posix
            }
        );
    }

    #[test]
    fn opt_in_guard_appears_only_when_enabled() {
        let cfg = build_builtin_hooks(Path::new("/b"), "node", &ids(&["pii-safety-guard"]));
        assert_eq!(cfg.keys().collect::<Vec<_>>(), vec!["UserPromptSubmit"]);
        let ups = cfg["UserPromptSubmit"].as_array().unwrap();
        assert_eq!(ups.len(), 1);
        assert!(ups[0]["hooks"][0]["command"]
            .as_str()
            .unwrap()
            .contains("pii-safety-guard.mjs"));
    }

    #[test]
    fn an_override_naming_a_removed_id_is_ignored() {
        // `auto-context-loader` and `cost-quota-guard` left the registry
        // (ADR-0040 2026-11-24 amendment); a settings file that still names
        // them turns nothing on — the merge reports `unknown-builtin`, and the
        // builder ignores an id it does not ship.
        let cfg = build_builtin_hooks(
            Path::new("/b"),
            "node",
            &ids(&[
                "auto-context-loader",
                "auto-context-loader-prompt",
                "cost-quota-guard",
            ]),
        );
        assert!(cfg.is_empty());
        let layer = crate::sources::HookLayer {
            source: HookSource::User,
            origin: "u.json".into(),
            settings: Some(json!({ "builtinHookOverrides": { "cost-quota-guard": true } })),
            failure: None,
            writable_by_current_user: false,
        };
        let merged = crate::sources::merge_hook_layers(&[layer], &builtin_entries());
        assert!(merged.enabled_builtins.is_empty());
    }

    #[test]
    fn built_in_groups_name_their_source_so_they_fail_closed() {
        let cfg = build_builtin_hooks(Path::new("/b"), "node", &ids(&["command-auth-gate"]));
        let group = &cfg["PreToolUse"][0];
        assert_eq!(group["source"], json!("builtin"));
        assert_eq!(group["origin"], json!("builtin:command-auth-gate"));
        let parsed: crate::types::HookGroup = serde_json::from_value(group.clone()).unwrap();
        assert_eq!(
            crate::sources::policy_for_entry(parsed.source, false).policy_class,
            crate::types::PolicyClass::Managed
        );
    }

    #[test]
    fn tool_scoped_hooks_carry_their_selectors() {
        // pii-safety-guard-tool has no selector in the catalog → none emitted;
        // command-auth-gate guards every agent's shell by kind (D18), not by
        // a list of tool names.
        let cfg = build_builtin_hooks(
            Path::new("/b"),
            "node",
            &ids(&["pii-safety-guard-tool", "command-auth-gate"]),
        );
        let pre = cfg.get("PreToolUse").unwrap().as_array().unwrap();
        assert_eq!(pre.len(), 2);
        assert!(pre[0].get("matcher").is_none());
        assert!(pre[0].get("toolKinds").is_none());
        assert!(pre[1].get("matcher").is_none());
        assert_eq!(pre[1]["toolKinds"], "execute");
    }

    #[test]
    fn merge_puts_user_groups_before_builtin() {
        let mut merged = json!({
            "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "user" }] }]
        })
        .as_object()
        .unwrap()
        .clone();
        let builtin = build_builtin_hooks(Path::new("/b"), "node", &ids(&["pii-safety-guard"]));
        append_builtin_groups(&mut merged, builtin);
        let ups = merged["UserPromptSubmit"].as_array().unwrap();
        assert_eq!(ups.len(), 2);
        assert_eq!(ups[0]["hooks"][0]["command"], "user");
        assert!(ups[1]["hooks"][0]["command"]
            .as_str()
            .unwrap()
            .contains("pii-safety-guard.mjs"));
    }

    #[test]
    fn merge_tolerates_absent_existing_hooks() {
        let builtin = build_builtin_hooks(Path::new("/b"), "node", &ids(&["pii-safety-guard"]));
        let mut merged = Map::new();
        append_builtin_groups(&mut merged, builtin);
        assert!(merged["UserPromptSubmit"].is_array());
    }

    #[test]
    fn builtin_base_dir_resolves_to_existing_repo_root_scripts() {
        // Regression: the dev fallback must point at the repo-root `hooks/builtin`
        // (where the scripts live), NOT `src-tauri/hooks/builtin` (the old
        // CWD-relative path that made `node` crash with "Cannot find module").
        let dir = builtin_base_dir().expect("debug checkout holds the built-in scripts");
        assert!(
            dir.ends_with("hooks/builtin"),
            "unexpected base dir: {}",
            dir.display()
        );
        assert!(missing_builtin_scripts(&dir).is_empty());
    }

    /// Lay down every registry script under `dir`, except `skip`.
    fn stub_scripts(dir: &Path, skip: &[&str]) {
        std::fs::create_dir_all(dir).expect("create script dir");
        for script in builtin_scripts() {
            if !skip.contains(&script) {
                std::fs::write(dir.join(script), "").expect("write script");
            }
        }
    }

    #[test]
    fn packaged_locations_come_first_and_the_cwd_is_never_a_candidate() {
        let root = Path::new("/app/Resources");
        let candidates = builtin_dir_candidates(Some(root));
        assert_eq!(candidates[0], root.join("hooks").join("builtin"));
        assert_eq!(
            candidates[1],
            root.join("_up_").join("hooks").join("builtin")
        );
        let cwd = std::env::current_dir()
            .unwrap()
            .join("hooks")
            .join("builtin");
        assert!(!candidates.contains(&cwd), "{candidates:?}");
        // Without a resource root only the debug checkout remains.
        assert!(builtin_dir_candidates(None)
            .iter()
            .all(|dir| !dir.starts_with(root)));
    }

    #[test]
    fn a_torn_copy_is_skipped_for_the_next_complete_location() {
        let tmp = tempfile::tempdir().unwrap();
        let mapped = tmp.path().join("hooks").join("builtin");
        let encoded = tmp.path().join("_up_").join("hooks").join("builtin");
        // The shape the desktop shipped: every script but the command auth gate.
        stub_scripts(&mapped, &["command-auth-gate.mjs"]);
        stub_scripts(&encoded, &[]);
        assert_eq!(
            missing_builtin_scripts(&mapped),
            vec!["command-auth-gate.mjs"]
        );
        assert_eq!(
            select_builtin_dir(vec![mapped, encoded.clone()]),
            Some(encoded)
        );
    }

    #[test]
    fn an_incomplete_install_still_names_its_first_location() {
        let tmp = tempfile::tempdir().unwrap();
        let mapped = tmp.path().join("hooks").join("builtin");
        stub_scripts(&mapped, &["command-auth-gate.mjs"]);
        assert_eq!(
            resolve_builtin_dir(vec![mapped.clone(), tmp.path().join("absent")]),
            Some(mapped)
        );
        assert_eq!(resolve_builtin_dir(Vec::new()), None);
    }

    #[test]
    fn unavailable_guards_keep_their_identity_selectors_and_diagnostics() {
        let tmp = tempfile::tempdir().unwrap();
        stub_scripts(tmp.path(), &["command-auth-gate.mjs"]);
        let enabled = ids(&["pii-safety-guard", "command-auth-gate"]);
        for (base, node, detail) in [
            (
                Some(tmp.path()),
                Ok(PathBuf::from("node")),
                "command-auth-gate.mjs",
            ),
            (None, Ok(PathBuf::from("node")), "command-auth-gate.mjs"),
            (
                Some(tmp.path()),
                Err("runtime missing".to_string()),
                "Node.js",
            ),
        ] {
            let mut diagnostics = Vec::new();
            let groups = materialize_groups(&enabled, base, node, &mut diagnostics);
            let gate = &groups["PreToolUse"][0];
            assert_eq!(gate["source"], "builtin");
            assert_eq!(gate["origin"], "builtin:command-auth-gate");
            assert_eq!(gate["toolKinds"], "execute");
            assert_eq!(gate["hooks"][0]["type"], "builtin-unavailable");
            let diagnostic = json!(diagnostics.last().unwrap());
            assert_eq!(diagnostic["origin"], gate["origin"]);
            assert_eq!(diagnostic["code"], "builtin-unavailable");
            assert_eq!(diagnostic["detail"], gate["hooks"][0]["reason"]);
            assert!(diagnostic["detail"].as_str().unwrap().contains(detail));
            if diagnostics.len() == 1 {
                assert_eq!(groups["UserPromptSubmit"][0]["hooks"][0]["type"], "command");
            }
        }
    }

    #[test]
    fn no_complete_location_resolves_to_none() {
        let tmp = tempfile::tempdir().unwrap();
        let torn = tmp.path().join("hooks").join("builtin");
        stub_scripts(&torn, &["pii-safety-guard.mjs"]);
        assert_eq!(
            select_builtin_dir(vec![torn, tmp.path().join("absent")]),
            None
        );
    }

    /// The desktop resource declaration, so a script the registry runs but the
    /// bundle omits fails here instead of in an installed app (F02).
    const TAURI_CONF: &str = include_str!("../../../src-tauri/tauri.conf.json");

    #[test]
    fn the_desktop_bundle_ships_every_script_where_the_lookup_reads() {
        let conf: Value = serde_json::from_str(TAURI_CONF).unwrap();
        let resources = conf["bundle"]["resources"]
            .as_array()
            .expect("array-form bundle.resources");
        let hook_entries: Vec<&str> = resources
            .iter()
            .filter_map(Value::as_str)
            .filter(|entry| entry.starts_with("../hooks/"))
            .collect();
        // One glob, not a per-script list that can drift from the registry.
        assert_eq!(hook_entries, vec!["../hooks/builtin/*.mjs"]);

        // Place each script the way `tauri build` places an array-form glob
        // match: Tauri's own `resource_relpath` of the path the glob yields
        // relative to `src-tauri/`. Then lay the result out as a resource dir.
        let placed: Vec<PathBuf> = builtin_scripts()
            .into_iter()
            .map(|script| {
                assert!(
                    script.ends_with(".mjs"),
                    "{script} is outside the *.mjs glob"
                );
                tauri_utils::resources::resource_relpath(
                    &Path::new("..").join("hooks").join("builtin").join(script),
                )
            })
            .collect();
        let resource_dir = tempfile::tempdir().unwrap();
        for target in &placed {
            let dest = resource_dir.path().join(target);
            std::fs::create_dir_all(dest.parent().unwrap()).unwrap();
            std::fs::write(dest, "").unwrap();
        }
        let found = select_builtin_dir(
            builtin_dir_candidates(Some(resource_dir.path()))
                .into_iter()
                .filter(|dir| dir.starts_with(resource_dir.path()))
                .collect(),
        );
        assert_eq!(
            found,
            Some(
                resource_dir
                    .path()
                    .join("_up_")
                    .join("hooks")
                    .join("builtin")
            ),
            "bundled targets {placed:?}"
        );
    }

    /// Platform overlays replace `bundle.resources` wholesale when they set it.
    #[test]
    fn platform_configs_do_not_replace_the_bundled_resources() {
        for conf in [
            include_str!("../../../src-tauri/tauri.macos.conf.json"),
            include_str!("../../../src-tauri/tauri.windows.conf.json"),
        ] {
            let conf: Value = serde_json::from_str(conf).unwrap();
            assert!(conf["bundle"]["resources"].is_null());
        }
    }
}
