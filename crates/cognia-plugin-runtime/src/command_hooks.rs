// Plugin-contributed command hooks (`manifest.commandHooks`, `command-hooks`
// capability). Each enabled plugin's block is a hook scope of its own
// (`source: "plugin"`), placed after every settings scope and before the
// built-ins by the shared merge (`cognia_hooks::sources`) — the same
// settings.json `Event → HookGroup[]` shape every runner already executes, so
// plugin handlers get identical blocking / context / async semantics without a
// second runtime, and the merge validates each entry on its own.
//
// Trust tier: these handlers run in the hook runtime (spawned commands,
// webhooks), not inside the plugin sandbox — identical to user-configured
// hooks. Collection is therefore gated on the manifest declaring the
// `command-hooks` capability; the field alone is inert.

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use cognia_hooks::builtin::{quote_for, HookShell};
use cognia_hooks::host::HooksHost;
use cognia_hooks::sources::HookLayer;

use crate::PluginRuntimeState;

/// Plugin-root spellings bound to the install dir at collection time. Mirrors
/// `lib/plugin/utils/plugin-root-tokens.ts` so converted bundles (canonical
/// `${COGNIA_PLUGIN_ROOT}`) and hand-authored manifests (source-ecosystem
/// spellings) bind identically on this rail.
const PLUGIN_ROOT_TOKENS: [&str; 4] = [
    "${COGNIA_PLUGIN_ROOT}",
    "${CLAUDE_PLUGIN_ROOT}",
    "${CODEX_PLUGIN_ROOT}",
    "${extensionPath}",
];

/// Manifest filenames an installed plugin may carry, probed in this order.
/// Runtime installs write `manifest.json` (`lifecycle::install`); `plugin.json`
/// is the CLI/source-layout alias `read_node_manifest` also accepts.
const MANIFEST_FILES: [&str; 2] = ["manifest.json", "plugin.json"];

fn replace_plugin_root_tokens(value: &Value, plugin_root: &str) -> Value {
    match value {
        Value::String(s) => {
            let mut out = s.clone();
            for token in PLUGIN_ROOT_TOKENS {
                out = out.replace(token, plugin_root);
            }
            Value::String(out)
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|v| replace_plugin_root_tokens(v, plugin_root))
                .collect(),
        ),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), replace_plugin_root_tokens(v, plugin_root)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// Bind every plugin-root token in one `hooks[].command` string (ADR-0040,
/// Q2; the cases are `hooks/plugin-root-binding.json`, which
/// `bindPluginRootInShellCommand` in `lib/plugin/utils/plugin-root-tokens.ts`
/// also reads). The text is scanned with `shell`'s own quoting rules and the
/// root is written for the quote the author put around the token: quoted
/// whole outside any quote, escaped for `'…'` or `"…"` inside one. So
/// `"${ROOT}/scripts/my hook.sh"` stays one argument and a root with spaces,
/// quotes or `$` never splits, expands or ends a quote. A token the shell
/// takes literally (`\${…}` for `sh`, `^${…}` for `cmd`) is left as written.
/// `cmd` quotes only with `"`; Windows paths hold no `"`, so the root goes in
/// as is inside a quote.
fn bind_command_root(command: &str, plugin_root: &str, shell: HookShell) -> String {
    #[derive(Clone, Copy, PartialEq)]
    enum Quote {
        None,
        Single,
        Double,
    }
    if plugin_root.is_empty() {
        return command.to_string();
    }
    let none = quote_for(shell, plugin_root);
    let single = plugin_root.replace('\'', "'\"'\"'");
    let double = match shell {
        HookShell::Posix => {
            let mut escaped = String::with_capacity(plugin_root.len());
            for c in plugin_root.chars() {
                if matches!(c, '\\' | '"' | '$' | '`') {
                    escaped.push('\\');
                }
                escaped.push(c);
            }
            escaped
        }
        HookShell::Cmd => plugin_root.to_string(),
    };
    let posix = shell == HookShell::Posix;
    let escape = if posix { '\\' } else { '^' };
    let mut state = Quote::None;
    let mut out = String::with_capacity(command.len() + plugin_root.len());
    let mut rest = command;
    while let Some(c) = rest.chars().next() {
        if let Some(token) = PLUGIN_ROOT_TOKENS.iter().find(|t| rest.starts_with(**t)) {
            out.push_str(match (state, posix) {
                (Quote::None, _) => &none,
                (Quote::Single, true) => &single,
                (Quote::Double, true) => &double,
                (_, false) => &double,
            });
            rest = &rest[token.len()..];
            continue;
        }
        let mut taken = c.len_utf8();
        match state {
            Quote::Single => {
                if c == '\'' {
                    state = Quote::None;
                }
            }
            _ if c == escape && (state == Quote::None || posix) => {
                // An escape keeps the next character (and any token it
                // starts) as is.
                taken += rest[taken..].chars().next().map_or(0, char::len_utf8);
            }
            _ if c == '"' => {
                state = if state == Quote::Double {
                    Quote::None
                } else {
                    Quote::Double
                };
            }
            Quote::None if c == '\'' && posix => state = Quote::Single,
            _ => {}
        }
        out.push_str(&rest[..taken]);
        rest = &rest[taken..];
    }
    out
}

/// Bind plugin-root tokens across one event's groups. `hooks[].command`
/// strings get the root written for `shell`; every other field (matcher, env,
/// webhook urls, …) keeps the raw expansion.
fn bind_groups(groups: &[Value], plugin_root: &str, shell: HookShell) -> Vec<Value> {
    groups
        .iter()
        .map(|group| {
            let mut bound = replace_plugin_root_tokens(group, plugin_root);
            if let (Some(hooks), Some(original)) = (
                bound.get_mut("hooks").and_then(Value::as_array_mut),
                group.get("hooks").and_then(Value::as_array),
            ) {
                for (handler, source) in hooks.iter_mut().zip(original) {
                    if handler.get("type").and_then(Value::as_str) == Some("command") {
                        if let Some(command) = source.get("command").and_then(Value::as_str) {
                            handler["command"] =
                                Value::String(bind_command_root(command, plugin_root, shell));
                        }
                    }
                }
            }
            bound
        })
        .collect()
}

/// Locate + stat a plugin's manifest without reading it. Returns the resolved
/// path plus the `(mtime_ms, len)` pair the cache signature keys on.
fn manifest_meta(dir: &Path) -> Option<(PathBuf, u64, u64)> {
    MANIFEST_FILES.iter().find_map(|name| {
        let path = dir.join(name);
        let meta = std::fs::metadata(&path).ok()?;
        if !meta.is_file() {
            return None;
        }
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        Some((path, mtime_ms, meta.len()))
    })
}

#[derive(Clone)]
pub(crate) struct CachedInstalledManifest {
    signature: (PathBuf, u64, u64),
    manifest: Value,
}

/// Read installed declarations using the same filename resolution as command
/// hooks. Renderer-supplied declarations never authorize credential exchange.
pub(crate) fn installed_manifest(runtime: &PluginRuntimeState, plugin_id: &str) -> Option<Value> {
    let install_path = runtime
        .plugins
        .read()
        .get(plugin_id)?
        .snapshot
        .install_path
        .clone();
    let signature = manifest_meta(Path::new(&install_path))?;
    if let Some(cached) = runtime.installed_manifest_cache.read().get(plugin_id) {
        if cached.signature == signature {
            return Some(cached.manifest.clone());
        }
    }
    let manifest = serde_json::from_slice::<Value>(&std::fs::read(&signature.0).ok()?).ok()?;
    runtime.installed_manifest_cache.write().insert(
        plugin_id.to_string(),
        CachedInstalledManifest {
            signature,
            manifest: manifest.clone(),
        },
    );
    Some(manifest)
}

/// Every enabled plugin's `commandHooks` block as its own hook scope, in
/// `plugin_id` order.
pub fn plugin_hook_layers(runtime: &PluginRuntimeState) -> Vec<HookLayer> {
    collect_command_hooks(runtime)
        .into_iter()
        .map(|(plugin_id, hooks)| HookLayer::plugin(&plugin_id, hooks))
        .collect()
}

/// Read the `commandHooks` block of every ENABLED plugin whose manifest
/// declares the `command-hooks` capability, one entry per contributing plugin.
/// Plugins come in `plugin_id` order so the merged group order is
/// deterministic across processes.
///
/// The result is cached on `PluginRuntimeState` keyed on a signature of
/// the enabled ledger (plugin id + resolved manifest path + mtime + len), so
/// a dispatch with an unchanged ledger does one `stat` per enabled plugin
/// instead of a read + parse of every manifest. An enable/disable flip,
/// install, or manifest rewrite changes the signature and forces a recollect.
pub fn collect_command_hooks(runtime: &PluginRuntimeState) -> Vec<(String, Map<String, Value>)> {
    // Snapshot under the lock, then do file IO outside it — reading a plugin
    // manifest off disk while holding the plugins lock would stall every
    // status flip behind a slow mount.
    let mut candidates: Vec<(String, PathBuf)> = runtime
        .plugins
        .read()
        .iter()
        .filter(|(_, record)| record.snapshot.status == "enabled")
        .map(|(id, record)| (id.clone(), PathBuf::from(&record.snapshot.install_path)))
        .collect();
    candidates.sort_by(|a, b| a.0.cmp(&b.0));

    // Resolve each candidate's manifest and stat it — the signature of this
    // list is the cache key, so a manifest rewrite invalidates on its own.
    let mut resolved: Vec<(String, PathBuf, PathBuf)> = Vec::with_capacity(candidates.len());
    let mut signature = String::new();
    for (plugin_id, install_path) in candidates {
        if let Some((manifest_path, mtime_ms, len)) = manifest_meta(&install_path) {
            signature.push_str(&format!(
                "\u{1f}{plugin_id}\u{1e}{}\u{1e}{mtime_ms}\u{1e}{len}",
                manifest_path.display()
            ));
            resolved.push((plugin_id, install_path, manifest_path));
        }
    }
    {
        let cache = runtime.command_hooks_cache.read();
        if let Some(cached) = cache.as_ref() {
            if cached.signature == signature {
                return cached.plugins.clone();
            }
        }
    }

    let plugins = collect_from_manifests(&resolved);
    *runtime.command_hooks_cache.write() = Some(crate::CachedCommandHooks {
        signature,
        plugins: plugins.clone(),
    });
    plugins
}

fn collect_from_manifests(
    resolved: &[(String, PathBuf, PathBuf)],
) -> Vec<(String, Map<String, Value>)> {
    let mut plugins = Vec::new();
    for (plugin_id, install_path, manifest_path) in resolved {
        let manifest = match std::fs::read_to_string(manifest_path)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        {
            Some(value) => value,
            None => {
                log::debug!(
                    "hooks: skipping plugin {plugin_id} — unreadable manifest at {}",
                    manifest_path.display()
                );
                continue;
            }
        };
        let declares_capability = manifest
            .get("capabilities")
            .and_then(Value::as_array)
            .is_some_and(|caps| caps.iter().any(|c| c.as_str() == Some("command-hooks")));
        if !declares_capability {
            continue;
        }
        let Some(hooks) = manifest.get("commandHooks").and_then(Value::as_object) else {
            continue;
        };
        let root = install_path.to_string_lossy().into_owned();
        let mut bound = Map::new();
        for (event, groups) in hooks {
            let Value::Array(src) = groups else {
                log::warn!("hooks: plugin {plugin_id} commandHooks[{event}] is not a group array");
                continue;
            };
            bound.insert(
                event.clone(),
                Value::Array(bind_groups(src, &root, HookShell::host())),
            );
        }
        if !bound.is_empty() {
            plugins.push((plugin_id.clone(), bound));
        }
    }
    plugins
}

/// The hooks host for a process that owns its plugin runtime outright — the
/// headless `cognia-server`.
pub struct HeadlessHooksHost {
    pub plugin_runtime: std::sync::Arc<PluginRuntimeState>,
    /// The brain layout directory the built-in hook scripts ship under
    /// (`<dir>/hooks/builtin`), or `None` when the server runs no installed
    /// brain; a debug build then resolves them from its checkout.
    pub resource_dir: Option<PathBuf>,
}

impl HooksHost for HeadlessHooksHost {
    fn resource_dir(&self) -> Option<PathBuf> {
        self.resource_dir.clone()
    }

    fn plugin_hook_layers(&self) -> Vec<HookLayer> {
        plugin_hook_layers(&self.plugin_runtime)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::TempDir;

    fn make_state(tmp: &TempDir) -> PluginRuntimeState {
        PluginRuntimeState::new(PathBuf::from(tmp.path()))
    }

    /// The one plugin's bound `commandHooks` block.
    fn only(state: &PluginRuntimeState) -> Map<String, Value> {
        let mut plugins = collect_command_hooks(state);
        assert_eq!(plugins.len(), 1, "expected exactly one contributing plugin");
        plugins.remove(0).1
    }

    fn install_plugin(state: &PluginRuntimeState, id: &str, manifest: Value, status: &str) {
        install_plugin_file(state, id, manifest, status, "manifest.json")
    }

    #[test]
    fn installed_manifest_reuses_alias_resolution_and_invalidates_on_rewrite() {
        let tmp = tempfile::TempDir::new().unwrap();
        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        install_plugin_file(
            &state,
            "oauth-manifest",
            json!({"authProviders": [{"id": "first"}]}),
            "enabled",
            "plugin.json",
        );
        assert_eq!(
            installed_manifest(&state, "oauth-manifest").unwrap()["authProviders"][0]["id"],
            "first"
        );
        std::fs::write(
            state.plugin_dir("oauth-manifest").join("plugin.json"),
            json!({"authProviders": [{"id": "replacement-provider"}]}).to_string(),
        )
        .unwrap();
        assert_eq!(
            installed_manifest(&state, "oauth-manifest").unwrap()["authProviders"][0]["id"],
            "replacement-provider"
        );
        std::fs::write(
            state.plugin_dir("oauth-manifest").join("manifest.json"),
            "invalid JSON",
        )
        .unwrap();
        assert!(installed_manifest(&state, "oauth-manifest").is_none());
        state.plugins.write().remove("oauth-manifest");
        assert!(installed_manifest(&state, "oauth-manifest").is_none());
    }

    /// Runtime installs write `manifest.json`; `plugin.json` covers the
    /// CLI/source layout. The collector must accept both.
    fn install_plugin_file(
        state: &PluginRuntimeState,
        id: &str,
        manifest: Value,
        status: &str,
        filename: &str,
    ) {
        let dir = state.plugin_dir(id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(filename),
            serde_json::to_string(&manifest).unwrap(),
        )
        .unwrap();
        crate::lifecycle::plugin_set_status_for_state(state, id.to_string(), status.to_string())
            .unwrap();
    }

    fn hook_manifest(command_hooks: Value) -> Value {
        json!({
            "id": "x",
            "name": "x",
            "version": "1.0.0",
            "capabilities": ["command-hooks"],
            "commandHooks": command_hooks,
        })
    }

    #[test]
    fn enabled_plugin_command_hooks_merge_with_root_tokens_bound() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        install_plugin(
            &state,
            "guard",
            hook_manifest(json!({
                "PreToolUse": [{
                    "matcher": "Bash",
                    "hooks": [{
                        "type": "command",
                        "command": "node ${CLAUDE_PLUGIN_ROOT}/hooks/guard.mjs",
                        "async": true
                    }]
                }]
            })),
            "enabled",
        );

        let merged = only(&state);
        let groups = merged["PreToolUse"].as_array().unwrap();
        assert_eq!(groups.len(), 1);
        let command = groups[0]["hooks"][0]["command"].as_str().unwrap();
        let dir = tmp.path().join("guard");
        assert_eq!(
            command,
            format!(
                "node {}/hooks/guard.mjs",
                quote_for(HookShell::host(), &dir.to_string_lossy())
            )
        );
        assert!(!command.contains("${CLAUDE_PLUGIN_ROOT}"));
        assert_eq!(groups[0]["hooks"][0]["async"], json!(true));
    }

    #[test]
    fn cli_layout_plugin_json_manifest_is_accepted() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        install_plugin_file(
            &state,
            "src",
            hook_manifest(json!({
                "SessionStart": [{ "hooks": [{ "type": "command", "command": "echo ok" }] }]
            })),
            "enabled",
            "plugin.json",
        );
        let merged = only(&state);
        assert_eq!(merged["SessionStart"].as_array().unwrap().len(), 1);
    }

    /// Insert a record whose `install_path` doesn't come from `plugin_dir` —
    /// needed when the test needs a path the sanitizer would strip (spaces).
    fn install_plugin_at(
        state: &PluginRuntimeState,
        id: &str,
        dir: &Path,
        manifest: Value,
        status: &str,
    ) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(
            dir.join("manifest.json"),
            serde_json::to_string(&manifest).unwrap(),
        )
        .unwrap();
        state.plugins.write().insert(
            id.to_string(),
            crate::PluginRecord {
                snapshot: crate::PluginRuntimeSnapshot {
                    plugin_id: id.to_string(),
                    version: "1.0.0".into(),
                    status: status.to_string(),
                    last_error: None,
                    loaded_at: None,
                    install_path: dir.to_string_lossy().into_owned(),
                },
                runtime_state: Value::Null,
            },
        );
    }

    #[test]
    fn command_root_is_written_for_the_quote_around_it() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        // A space in the install path exercises the quoting end to end.
        let dir = tmp.path().join("sp ace");
        install_plugin_at(
            &state,
            "guard",
            &dir,
            hook_manifest(json!({
                "SessionStart": [{ "hooks": [
                    { "type": "command", "command": "node ${COGNIA_PLUGIN_ROOT}/a.mjs" },
                    { "type": "command", "command": "node \"${COGNIA_PLUGIN_ROOT}/b.mjs\"" },
                    { "type": "command", "command": "echo '${COGNIA_PLUGIN_ROOT}/c'" }
                ] }]
            })),
            "enabled",
        );
        let merged = only(&state);
        let commands: Vec<&str> = merged["SessionStart"][0]["hooks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| h["command"].as_str().unwrap())
            .collect();
        let dir = dir.to_string_lossy();
        // `cmd` takes `'` literally, so a single-quoted token is unquoted text.
        let single = if cfg!(windows) {
            format!("echo '\"{dir}\"/c'")
        } else {
            format!("echo '{dir}/c'")
        };
        assert_eq!(
            commands,
            vec![
                format!("node {}/a.mjs", quote_for(HookShell::host(), &dir)),
                format!("node \"{dir}/b.mjs\""),
                single,
            ]
        );
    }

    /// `hooks/plugin-root-binding.json`, which the CLI collector's suite
    /// (`lib/plugin/utils/plugin-root-tokens.test.ts`) also reads (Q2).
    const ROOT_BINDING: &str = include_str!("../../../hooks/plugin-root-binding.json");

    #[test]
    fn command_literals_are_not_expanded_a_second_time() {
        let command = r"echo \${COGNIA_PLUGIN_ROOT}";
        let groups = [serde_json::json!({"hooks":[{"type":"command","command":command}]})];
        let bound = bind_groups(&groups, "/root with spaces", HookShell::Posix);
        assert_eq!(bound[0]["hooks"][0]["command"], command);
    }

    #[test]
    fn root_binding_conformance() {
        let table: Value = serde_json::from_str(ROOT_BINDING).unwrap();
        let posix_root = table["posixRoot"].as_str().unwrap();
        let windows_root = table["windowsRoot"].as_str().unwrap();
        for case in table["cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let args = case["args"].as_str().unwrap();
            assert_eq!(
                bind_command_root(args, posix_root, HookShell::Posix),
                case["posix"].as_str().unwrap(),
                "{name}: the text sh runs"
            );
            assert_eq!(
                bind_command_root(args, windows_root, HookShell::Cmd),
                case["windows"].as_str().unwrap(),
                "{name}: the text cmd runs"
            );
            #[cfg(unix)]
            {
                let bound = bind_command_root(
                    &format!("printf '%s\\n' {args}"),
                    posix_root,
                    HookShell::Posix,
                );
                let out = std::process::Command::new("sh")
                    .arg("-c")
                    .arg(&bound)
                    .output()
                    .unwrap();
                assert!(
                    out.status.success(),
                    "{name}: {}",
                    String::from_utf8_lossy(&out.stderr)
                );
                let printed = String::from_utf8(out.stdout).unwrap();
                let mut expected: Vec<String> = case["argv"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|arg| arg.as_str().unwrap().replace("{root}", posix_root))
                    .collect();
                expected.push(String::new());
                assert_eq!(
                    printed.split('\n').collect::<Vec<_>>(),
                    expected,
                    "{name}: the arguments sh produces"
                );
            }
        }
    }

    #[test]
    fn an_empty_root_leaves_the_command_alone() {
        assert_eq!(
            bind_command_root("node ${CLAUDE_PLUGIN_ROOT}/x", "", HookShell::Posix),
            "node ${CLAUDE_PLUGIN_ROOT}/x"
        );
    }

    #[test]
    fn disabled_plugins_and_undeclared_capability_contribute_nothing() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        install_plugin(
            &state,
            "off",
            hook_manifest(json!({
                "SessionStart": [{ "hooks": [{ "type": "command", "command": "echo no" }] }]
            })),
            "disabled",
        );
        // Enabled but missing the capability declaration — the field alone is inert.
        install_plugin(
            &state,
            "nocap",
            json!({
                "id": "nocap",
                "capabilities": ["skills"],
                "commandHooks": {
                    "SessionStart": [{ "hooks": [{ "type": "command", "command": "echo no" }] }]
                }
            }),
            "enabled",
        );
        assert!(collect_command_hooks(&state).is_empty());
    }

    #[test]
    fn each_plugin_is_its_own_scope_after_the_user_groups() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        for id in ["b-plug", "a-plug"] {
            install_plugin(
                &state,
                id,
                hook_manifest(json!({
                    "SessionStart": [{ "hooks": [{ "type": "command", "command": format!("echo {id}") }] }]
                })),
                "enabled",
            );
        }
        let layers = plugin_hook_layers(&state);
        assert_eq!(
            layers.iter().map(|l| l.origin.as_str()).collect::<Vec<_>>(),
            ["a-plug", "b-plug"]
        );

        let user = HookLayer {
            source: cognia_hooks::HookSource::User,
            origin: "user.json".into(),
            settings: Some(json!({ "hooks": {
                "SessionStart": [{ "hooks": [{ "type": "command", "command": "echo user" }] }]
            } })),
            failure: None,
            writable_by_current_user: false,
        };
        let mut all = layers;
        all.insert(0, user);
        let merged = cognia_hooks::sources::merge_hook_layers(&all, &[]);
        let groups = merged.hooks["SessionStart"].as_array().unwrap();
        let seen: Vec<(&str, &str)> = groups
            .iter()
            .map(|g| {
                (
                    g["source"].as_str().unwrap(),
                    g["hooks"][0]["command"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            seen,
            [
                ("user", "echo user"),
                ("plugin", "echo a-plug"),
                ("plugin", "echo b-plug")
            ]
        );
    }

    #[test]
    fn malformed_plugin_hook_shapes_are_skipped_not_fatal() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        install_plugin(
            &state,
            "bad",
            hook_manifest(json!({
                "PreToolUse": "not-an-array",
                "SessionStart": [{ "hooks": [{ "type": "command", "command": "echo ok" }] }]
            })),
            "enabled",
        );
        let merged = only(&state);
        assert!(merged.get("PreToolUse").is_none());
        assert_eq!(merged["SessionStart"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn cache_hit_skips_manifest_io_until_ledger_or_file_changes() {
        let tmp = TempDir::new().unwrap();
        let state = make_state(&tmp);
        install_plugin(
            &state,
            "guard",
            hook_manifest(json!({
                "SessionStart": [{ "hooks": [{ "type": "command", "command": "echo a" }] }]
            })),
            "enabled",
        );
        let first = only(&state);
        assert_eq!(
            first["SessionStart"][0]["hooks"][0]["command"],
            json!("echo a")
        );

        // Second dispatch with an untouched ledger reuses the merge — on unix
        // prove it by making the manifest unreadable: a stat still resolves
        // (mtime/len intact → same signature), so the cached value returns
        // instead of re-reading.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let manifest = state.plugin_dir("guard").join("manifest.json");
            std::fs::set_permissions(&manifest, std::fs::Permissions::from_mode(0o000)).unwrap();
            assert!(!collect_command_hooks(&state).is_empty());
            std::fs::set_permissions(&manifest, std::fs::Permissions::from_mode(0o644)).unwrap();
        }
        #[cfg(not(unix))]
        assert_eq!(
            only(&state)["SessionStart"][0]["hooks"][0]["command"],
            json!("echo a")
        );

        // A manifest rewrite changes the signature (len here) → recollect
        // picks it up.
        std::fs::write(
            state.plugin_dir("guard").join("manifest.json"),
            serde_json::to_string(&hook_manifest(json!({
                "SessionStart": [{ "hooks": [{ "type": "command", "command": "echo bb" }] }]
            })))
            .unwrap(),
        )
        .unwrap();
        let second = only(&state);
        assert_eq!(
            second["SessionStart"][0]["hooks"][0]["command"],
            json!("echo bb")
        );

        // A status flip changes the enabled ledger → the plugin drops out.
        crate::lifecycle::plugin_set_status_for_state(&state, "guard".into(), "disabled".into())
            .unwrap();
        assert!(collect_command_hooks(&state).is_empty());
    }
}
