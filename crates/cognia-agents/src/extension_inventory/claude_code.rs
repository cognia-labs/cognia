//! Claude Code plugins.
//!
//! Sources (checked 2026-12-18):
//! - <https://code.claude.com/docs/en/plugins/loading.md>: the plugins root is
//!   `<config>/plugins` (`$CLAUDE_CONFIG_DIR` or `~/.claude`), relocatable on
//!   its own with `$CLAUDE_CODE_PLUGIN_CACHE_DIR`; `installed_plugins.json`
//!   records each install's `scope`, `installPath` and `version`;
//!   `known_marketplaces.json` records each marketplace's `source` and
//!   `installLocation`; plugins of a local-path marketplace load in place.
//! - <https://code.claude.com/docs/en/settings>: enablement is
//!   `"enabledPlugins": { "<plugin>@<marketplace>": true }` in the user
//!   `settings.json`, the project `.claude/settings.json` and the local
//!   `.claude/settings.local.json`, merged per id with the later file winning.
//! - <https://code.claude.com/docs/en/plugins-reference>: the manifest is the
//!   optional `.claude-plugin/plugin.json`; components default to
//!   `commands/`, `agents/`, `skills/`, `hooks/hooks.json` and `.mcp.json`, and
//!   manifest paths add to those defaults.
//!
//! `installed_plugins.json` is `{ "version": 2, "plugins": { id: [install…] } }`
//! today; an install that is a bare object (the earlier shape) is read too.
//! Project- and local-scope installs carry the `projectPath` they belong to and
//! are listed only for that project.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::bundle::{BundleScan, CLAUDE_LAYOUT};
use super::fs::{parse_jsonc, ScopedReader, MANIFEST_CAP, REGISTRY_CAP};
use super::{
    host_result, not_installed, package_from_scan, path_string, text_field, AgentExtensionPackage,
    ExtensionHost, HostContext, HostExtensionInventory, MarketplaceSource, PackageScope,
    PackageSource,
};

const MANIFEST_KIND: &str = "claude-plugin";

struct KnownMarketplace {
    source: Option<MarketplaceSource>,
    install_location: Option<PathBuf>,
}

/// `known_marketplaces.json` → name → source and clone location.
fn parse_marketplaces(value: &Value) -> BTreeMap<String, KnownMarketplace> {
    let mut out = BTreeMap::new();
    let Some(map) = value.as_object() else {
        return out;
    };
    for (name, entry) in map {
        let source = entry.get("source").and_then(marketplace_source);
        let install_location = text_field(entry, "installLocation").map(PathBuf::from);
        out.insert(
            name.clone(),
            KnownMarketplace {
                source,
                install_location,
            },
        );
    }
    out
}

/// A marketplace `source` object (`{ "source": "github", "repo": "o/r" }`,
/// `{ "source": "gitlab", "repo": "o/r" }`, `{ "source": "npm", "package": "pkg" }`,
/// `{ "source": "git", "url": … }`, `{ "source": "url", "url": … }`,
/// `{ "source": "directory" | "file", "path": … }`).
fn marketplace_source(value: &Value) -> Option<MarketplaceSource> {
    let kind = text_field(value, "source")?;
    let (kind, spec) = match kind.as_str() {
        "github" => ("github", text_field(value, "repo")?),
        "gitlab" => ("gitlab", text_field(value, "repo")?),
        "npm" => ("npm", text_field(value, "package")?),
        "git" => ("git", text_field(value, "url")?),
        "url" => ("url", text_field(value, "url")?),
        "directory" | "file" | "local" => ("local", text_field(value, "path")?),
        _ => return None,
    };
    Some(MarketplaceSource {
        kind: kind.to_string(),
        spec,
    })
}

/// Fold one settings file's `pluginRedirects` (`old@mkt -> new@mkt`) into `into`.
fn merge_redirects(value: &Value, into: &mut BTreeMap<String, String>) {
    if let Some(map) = value.get("pluginRedirects").and_then(Value::as_object) {
        for (from, to) in map {
            if let Some(target) = to.as_str().filter(|s| !s.is_empty()) {
                into.insert(from.clone(), target.to_string());
            }
        }
    }
}

/// Fold one settings file's `enabledPlugins` into `into` (later files win).
fn merge_enabled(value: &Value, into: &mut BTreeMap<String, bool>) {
    match value.get("enabledPlugins") {
        Some(Value::Object(map)) => {
            for (id, enabled) in map {
                if let Some(flag) = enabled.as_bool() {
                    into.insert(id.clone(), flag);
                }
            }
        }
        // An array of ids is the older form: listed means enabled.
        Some(Value::Array(ids)) => {
            for id in ids.iter().filter_map(Value::as_str) {
                into.insert(id.to_string(), true);
            }
        }
        _ => {}
    }
}

fn same_dir(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

pub(super) fn inventory(ctx: &HostContext<'_>) -> HostExtensionInventory {
    let config = HostContext::root(&ctx.roots.claude_config_dir);
    let plugins_root = ctx
        .env
        .claude_code_plugin_cache_dir
        .clone()
        .or_else(|| config.as_ref().map(|c| c.join("plugins")));
    let project_claude = ctx.project.map(|p| p.join(".claude"));

    let registry = plugins_root
        .as_ref()
        .map(|r| r.join("installed_plugins.json"));
    let marketplaces_file = plugins_root
        .as_ref()
        .map(|r| r.join("known_marketplaces.json"));
    let user_settings = config.as_ref().map(|c| c.join("settings.json"));
    let project_settings = project_claude.as_ref().map(|d| d.join("settings.json"));
    let local_settings = project_claude
        .as_ref()
        .map(|d| d.join("settings.local.json"));

    let config_paths: Vec<String> = [
        &registry,
        &marketplaces_file,
        &user_settings,
        &project_settings,
        &local_settings,
    ]
    .into_iter()
    .flatten()
    .map(|p| path_string(p))
    .collect();

    let present = [&config, &plugins_root, &project_claude]
        .into_iter()
        .flatten()
        .any(|p| p.is_dir());
    if !present {
        return not_installed(ExtensionHost::ClaudeCode, MANIFEST_KIND, config_paths);
    }

    let base = ScopedReader::new(
        [&config, &plugins_root, &project_claude]
            .into_iter()
            .flatten()
            .cloned()
            .collect::<Vec<_>>(),
    );
    let mut warnings = Vec::new();

    // The registry decides the host's status: unreadable means unparseable.
    let registry_value = match registry
        .as_ref()
        .map(|p| base.read_optional(p, REGISTRY_CAP))
    {
        None | Some(Ok(None)) => Value::Null,
        Some(Ok(Some(text))) => match parse_jsonc(&text) {
            Ok(value) => value,
            Err(error) => {
                return host_result(
                    ExtensionHost::ClaudeCode,
                    MANIFEST_KIND,
                    config_paths,
                    Vec::new(),
                    warnings,
                    Some(format!("installed_plugins.json: {error}")),
                )
            }
        },
        Some(Err(error)) => {
            return host_result(
                ExtensionHost::ClaudeCode,
                MANIFEST_KIND,
                config_paths,
                Vec::new(),
                warnings,
                Some(format!("installed_plugins.json: {error}")),
            )
        }
    };

    let marketplaces = match marketplaces_file
        .as_ref()
        .map(|p| base.read_optional(p, REGISTRY_CAP))
    {
        Some(Ok(Some(text))) => match parse_jsonc(&text) {
            Ok(value) => parse_marketplaces(&value),
            Err(error) => {
                warnings.push(format!("known_marketplaces.json: {error}"));
                BTreeMap::new()
            }
        },
        Some(Err(error)) => {
            warnings.push(format!("known_marketplaces.json: {error}"));
            BTreeMap::new()
        }
        _ => BTreeMap::new(),
    };

    let mut enabled = BTreeMap::new();
    let mut redirects = BTreeMap::new();
    for file in [&user_settings, &project_settings, &local_settings]
        .into_iter()
        .flatten()
    {
        match base.read_optional(file, REGISTRY_CAP) {
            Ok(Some(text)) => match parse_jsonc(&text) {
                Ok(value) => {
                    merge_enabled(&value, &mut enabled);
                    merge_redirects(&value, &mut redirects);
                }
                Err(error) => warnings.push(format!("{}: {error}", path_string(file))),
            },
            Ok(None) => {}
            Err(error) => warnings.push(error.to_string()),
        }
    }

    // Plugins of a local-path marketplace load from that directory, which the
    // user registered with Claude Code; it joins the readable roots.
    let mut plugin_roots: Vec<PathBuf> = [&config, &plugins_root]
        .into_iter()
        .flatten()
        .cloned()
        .collect();
    plugin_roots.extend(
        marketplaces
            .values()
            .filter_map(|m| m.install_location.clone()),
    );
    let reader = ScopedReader::new(plugin_roots);

    let mut packages: Vec<AgentExtensionPackage> = Vec::new();
    let plugins = registry_value
        .get("plugins")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    for (id, installs) in plugins {
        let installs: Vec<Value> = match installs {
            Value::Array(list) => list,
            Value::Object(_) => vec![installs],
            _ => continue,
        };
        let (plugin_name, marketplace_name) = id
            .rsplit_once('@')
            .map(|(p, m)| (p.to_string(), Some(m.to_string())))
            .unwrap_or_else(|| (id.clone(), None));
        for install in installs {
            let scope = match install.get("scope").and_then(Value::as_str) {
                Some("project") | Some("local") => PackageScope::Project,
                _ => PackageScope::User,
            };
            if scope == PackageScope::Project {
                let belongs = match (ctx.project, text_field(&install, "projectPath")) {
                    (Some(project), Some(path)) => same_dir(project, Path::new(&path)),
                    _ => false,
                };
                if !belongs {
                    continue;
                }
            }
            let install_path = text_field(&install, "installPath").map(PathBuf::from);
            let mut manifest = Value::Null;
            if let Some(dir) = install_path.as_ref() {
                let file = dir.join(".claude-plugin").join("plugin.json");
                match reader.read_optional(&file, MANIFEST_CAP) {
                    Ok(Some(text)) => match parse_jsonc(&text) {
                        Ok(value) => manifest = value,
                        Err(error) => warnings.push(format!("{id}: plugin.json: {error}")),
                    },
                    Ok(None) => {}
                    Err(error) => warnings.push(format!("{id}: {error}")),
                }
            }
            let mut scan = BundleScan::new(&reader);
            let readable = install_path
                .as_ref()
                .map(|dir| reader.is_dir(dir))
                .unwrap_or(false);
            if let Some(dir) = install_path.as_ref().filter(|_| readable) {
                scan.scan_bundle(dir, &CLAUDE_LAYOUT, &manifest);
            } else if let Some(dir) = install_path.as_ref() {
                warnings.push(format!(
                    "{id}: {} is missing or outside Claude Code's directories",
                    path_string(dir)
                ));
            }
            let is_enabled = enabled
                .get(&id)
                .copied()
                .or_else(|| {
                    redirects
                        .iter()
                        .find_map(|(from, to)| (to == &id).then(|| enabled.get(from).copied()).flatten())
                })
                .or_else(|| manifest.get("defaultEnabled").and_then(Value::as_bool));
            let marketplace = marketplace_name
                .as_ref()
                .and_then(|name| marketplaces.get(name))
                .and_then(|m| m.source.clone());
            packages.push(package_from_scan(
                id.clone(),
                text_field(&manifest, "name").unwrap_or_else(|| plugin_name.clone()),
                text_field(&install, "version").or_else(|| text_field(&manifest, "version")),
                text_field(&manifest, "description"),
                scope,
                is_enabled,
                PackageSource {
                    kind: "marketplace".to_string(),
                    spec: id.clone(),
                    marketplace,
                },
                install_path.as_deref().filter(|_| readable),
                scan,
                &mut warnings,
            ));
        }
    }
    packages.sort_by(|a, b| {
        a.id.cmp(&b.id)
            .then(a.scope.cmp_key().cmp(&b.scope.cmp_key()))
    });

    host_result(
        ExtensionHost::ClaudeCode,
        MANIFEST_KIND,
        config_paths,
        packages,
        warnings,
        None,
    )
}

#[cfg(test)]
mod tests {
    use super::super::test_support::*;
    use super::super::{InventoryEnv, InventoryStatus};
    use super::*;

    fn run(home: &Path, project: Option<&Path>, env: &InventoryEnv) -> HostExtensionInventory {
        let roots = roots_under(home);
        let project = project.map(|p| std::fs::canonicalize(p).unwrap());
        inventory(&HostContext {
            roots: &roots,
            env,
            home: Some(home),
            project: project.as_deref(),
        })
    }

    fn seed_plugin(home: &Path) -> PathBuf {
        let install = home.join(".claude/plugins/cache/acme/review/1.2.0");
        write(
            &install,
            ".claude-plugin/plugin.json",
            r#"{"name":"review","version":"1.2.0","description":"PR review","unknownField":1}"#,
        );
        write(
            &install,
            "commands/review.md",
            "---\ndescription: Review\n---\n",
        );
        write(
            &install,
            "skills/diff/SKILL.md",
            "---\nname: diff\ndescription: Diffs\n---\n",
        );
        write(
            &install,
            ".mcp.json",
            r#"{"mcpServers":{"github":{"command":"gh"}}}"#,
        );
        install
    }

    #[test]
    fn reads_installs_marketplaces_and_merged_enablement() {
        let home = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let install = seed_plugin(home.path());
        let project_install = home.path().join(".claude/plugins/cache/acme/lint/0.1.0");
        write(
            &project_install,
            "agents/linter.md",
            "---\nname: linter\ndescription: Lints\n---\n",
        );
        write(
            home.path(),
            ".claude/plugins/installed_plugins.json",
            &serde_json::json!({
                "version": 2,
                "plugins": {
                    "review@acme": [{
                        "scope": "user",
                        "installPath": install,
                        "version": "1.2.0",
                        "gitCommitSha": "abc"
                    }],
                    "lint@acme": [{
                        "scope": "local",
                        "installPath": project_install,
                        "version": "0.1.0",
                        "projectPath": project.path()
                    }],
                    "other@acme": [{
                        "scope": "project",
                        "installPath": project_install,
                        "projectPath": "/somewhere/else"
                    }]
                }
            })
            .to_string(),
        );
        write(
            home.path(),
            ".claude/plugins/known_marketplaces.json",
            r#"{"acme":{"source":{"source":"github","repo":"acme/plugins"},"installLocation":"/x"}}"#,
        );
        write(
            home.path(),
            ".claude/settings.json",
            r#"{"enabledPlugins":{"review@acme":true,"lint@acme":true}}"#,
        );
        write(
            project.path(),
            ".claude/settings.local.json",
            r#"{"enabledPlugins":{"lint@acme":false}}"#,
        );

        let out = run(home.path(), Some(project.path()), &InventoryEnv::default());
        assert_eq!(out.status, InventoryStatus::Ok, "{:?}", out.error);
        assert_eq!(out.packages.len(), 2, "{:?}", out.packages);
        let lint = &out.packages[0];
        assert_eq!(lint.id, "lint@acme");
        assert_eq!(lint.scope, PackageScope::Project);
        assert_eq!(lint.enabled, Some(false));
        assert_eq!(lint.contributes.agents, vec!["linter"]);
        let review = &out.packages[1];
        assert_eq!(review.name, "review");
        assert_eq!(review.version.as_deref(), Some("1.2.0"));
        assert_eq!(review.description.as_deref(), Some("PR review"));
        assert_eq!(review.enabled, Some(true));
        assert_eq!(review.source.kind, "marketplace");
        assert_eq!(review.source.spec, "review@acme");
        assert_eq!(
            review.source.marketplace,
            Some(MarketplaceSource {
                kind: "github".into(),
                spec: "acme/plugins".into()
            })
        );
        assert_eq!(review.contributes.commands, vec!["review"]);
        assert_eq!(review.contributes.skills, vec!["diff"]);
        assert_eq!(review.contributes.mcp_servers, vec!["github"]);
        assert!(review.context_chars > 0);
        assert!(out
            .config_paths
            .iter()
            .any(|p| p.ends_with("settings.local.json")));
    }

    #[test]
    fn a_broken_registry_marks_the_host_unparseable() {
        let home = tempfile::tempdir().unwrap();
        write(
            home.path(),
            ".claude/plugins/installed_plugins.json",
            "{\"plugins\": [",
        );
        let out = run(home.path(), None, &InventoryEnv::default());
        assert_eq!(out.status, InventoryStatus::Unparseable);
        assert!(out.packages.is_empty());
    }

    #[test]
    fn broken_side_files_warn_and_unknown_shapes_are_tolerated() {
        let home = tempfile::tempdir().unwrap();
        let install = seed_plugin(home.path());
        write(&install, ".claude-plugin/plugin.json", "{ not json");
        write(
            home.path(),
            ".claude/plugins/installed_plugins.json",
            &serde_json::json!({
                "version": 1,
                "plugins": {
                    "review@acme": { "installPath": install, "version": "1.2.0" },
                    "weird@acme": 7
                }
            })
            .to_string(),
        );
        write(home.path(), ".claude/plugins/known_marketplaces.json", "[");
        write(home.path(), ".claude/settings.json", "{");
        let out = run(home.path(), None, &InventoryEnv::default());
        assert_eq!(out.status, InventoryStatus::Ok);
        assert_eq!(out.packages.len(), 1);
        // The manifest did not parse: the bundle is still scanned by convention.
        assert_eq!(out.packages[0].name, "review");
        assert_eq!(out.packages[0].enabled, None);
        assert_eq!(out.packages[0].contributes.commands, vec!["review"]);
        assert_eq!(out.warnings.len(), 3, "{:?}", out.warnings);
    }

    #[test]
    fn an_install_path_outside_the_roots_is_not_read() {
        let home = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        write(elsewhere.path(), "commands/x.md", "x");
        write(
            home.path(),
            ".claude/plugins/installed_plugins.json",
            &serde_json::json!({
                "plugins": { "x@m": [{ "scope": "user", "installPath": elsewhere.path() }] }
            })
            .to_string(),
        );
        let out = run(home.path(), None, &InventoryEnv::default());
        assert_eq!(out.packages.len(), 1);
        assert!(out.packages[0].contributes.commands.is_empty());
        assert_eq!(out.packages[0].path, None);
        assert_eq!(out.warnings.len(), 1);
    }

    #[test]
    fn a_registered_local_marketplace_is_readable_and_the_cache_dir_can_move() {
        let home = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let local_mkt = tempfile::tempdir().unwrap();
        write(local_mkt.path(), "tool/commands/run.md", "Run it");
        write(
            cache.path(),
            "installed_plugins.json",
            &serde_json::json!({
                "plugins": { "tool@dev": [{ "installPath": local_mkt.path().join("tool") }] }
            })
            .to_string(),
        );
        write(
            cache.path(),
            "known_marketplaces.json",
            &serde_json::json!({
                "dev": {
                    "source": { "source": "directory", "path": local_mkt.path() },
                    "installLocation": local_mkt.path()
                }
            })
            .to_string(),
        );
        std::fs::create_dir_all(home.path().join(".claude")).unwrap();
        let env = InventoryEnv {
            claude_code_plugin_cache_dir: Some(cache.path().to_path_buf()),
        };
        let out = run(home.path(), None, &env);
        assert_eq!(out.packages.len(), 1);
        assert_eq!(out.packages[0].contributes.commands, vec!["run"]);
        assert_eq!(
            out.packages[0]
                .source
                .marketplace
                .as_ref()
                .map(|m| m.kind.as_str()),
            Some("local")
        );
    }

    #[test]
    fn marketplace_sources_map_every_documented_kind() {
        let src = |v: Value| marketplace_source(&v).map(|m| (m.kind, m.spec));
        assert_eq!(
            src(serde_json::json!({"source":"git","url":"https://g/x.git"})),
            Some(("git".into(), "https://g/x.git".into()))
        );
        assert_eq!(
            src(serde_json::json!({"source":"url","url":"https://h/m.json"})),
            Some(("url".into(), "https://h/m.json".into()))
        );
        assert_eq!(
            src(serde_json::json!({"source":"npm","package":"x"})),
            Some(("npm".into(), "x".into()))
        );
        assert_eq!(
            src(serde_json::json!({"source":"gitlab","repo":"acme/plugins"})),
            Some(("gitlab".into(), "acme/plugins".into()))
        );
        assert_eq!(src(serde_json::json!({"source":"github"})), None);
        let mut enabled = BTreeMap::new();
        merge_enabled(&serde_json::json!({"enabledPlugins":["a@b"]}), &mut enabled);
        assert_eq!(enabled.get("a@b"), Some(&true));
        let mut redirects = BTreeMap::new();
        merge_redirects(
            &serde_json::json!({"pluginRedirects":{"old@public":"vetted@corp"}}),
            &mut redirects,
        );
        assert_eq!(
            redirects.get("old@public").map(String::as_str),
            Some("vetted@corp")
        );
    }
}
