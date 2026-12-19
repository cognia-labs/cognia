//! Codex CLI plugins.
//!
//! Sources (checked 2026-12-18):
//! - <https://learn.chatgpt.com/docs/config-file/config-reference>: enablement
//!   is `[plugins."<plugin>@<marketplace>"] enabled = …` in `config.toml`, with
//!   `[plugins._default]` as the default; marketplaces are
//!   `[marketplaces.<name>] source_type = "git" | "local"`, `source`, `ref`.
//! - github.com/openai/codex `codex-rs/config/src/loader/README.md`: config
//!   layers are `$CODEX_HOME/config.toml` (`$CODEX_HOME` defaults to
//!   `~/.codex`) and a project's `.codex/config.toml`, read only for a
//!   trusted project, whose `enabled` wins over the user's.
//! - `codex-rs/core-plugin-common/src/installed.rs`: there is no
//!   installed-plugins registry file; a plugin is installed when it has a
//!   config entry and a cache directory `$CODEX_HOME/plugins/cache/<mkt>/
//!   <plugin>/<version>/`, where `local` or else the highest semver version is
//!   the active one.
//! - `codex-rs/utils/plugins/src/plugin_namespace.rs`: the manifest is the
//!   first of a root `plugin.json` with an Agent Plugins 1.0.0 `$schema`,
//!   `.codex-plugin/plugin.json`, `.claude-plugin/plugin.json`,
//!   `.cursor-plugin/plugin.json`; Codex reads its `skills`, `mcpServers` and
//!   `hooks` (defaults `skills/`, `.mcp.json`, `hooks/hooks.json`).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::bundle::{BundleLayout, BundleScan};
use super::fs::{parse_jsonc, ScopedReader, MANIFEST_CAP, REGISTRY_CAP};
use super::{
    host_result, not_installed, package_from_scan, path_string, text_field, ExtensionHost,
    HostContext, HostExtensionInventory, MarketplaceSource, PackageScope, PackageSource,
};

const MANIFEST_KIND: &str = "codex-plugin";

/// What Codex reads out of a plugin bundle.
const CODEX_LAYOUT: BundleLayout = BundleLayout {
    command_dirs: &[],
    command_ext: "md",
    agent_dirs: &[],
    skill_dirs: &["skills"],
    hook_files: &["hooks/hooks.json"],
    mcp_files: &[".mcp.json"],
    rule_dirs: &[],
};

const AGENT_PLUGINS_SCHEMAS: &[&str] = &[
    "agent-plugins.org/schemas/1.0.0",
    "agent-plugins.org/schemas/1.1.0",
];

fn parse_config(reader: &ScopedReader, path: &Path) -> Result<Value, String> {
    match reader.read_optional(path, REGISTRY_CAP) {
        Ok(Some(text)) => crate::io::parse_toml(&text),
        Ok(None) => Ok(Value::Null),
        Err(error) => Err(error.to_string()),
    }
}

/// Parse a numeric `x.y.z[-pre]` version for ordering.
fn semver_key(name: &str) -> Option<(u64, u64, u64, bool)> {
    let (core, pre) = match name.split_once('-') {
        Some((core, _)) => (core, true),
        None => (name, false),
    };
    let mut parts = core.split('.').map(|p| p.parse::<u64>().ok());
    let major = parts.next()??;
    let minor = parts.next().unwrap_or(Some(0))?;
    let patch = parts.next().unwrap_or(Some(0))?;
    // A release sorts after its pre-releases.
    Some((major, minor, patch, !pre))
}

/// The active version directory of a cached plugin: `local`, else the
/// highest semver.
fn active_version_dir(reader: &ScopedReader, plugin_dir: &Path) -> Option<(String, PathBuf)> {
    let versions: Vec<_> = reader
        .list_dir(plugin_dir)
        .into_iter()
        .filter(|e| e.is_dir)
        .collect();
    if let Some(local) = versions.iter().find(|e| e.name == "local") {
        return Some((local.name.clone(), local.path.clone()));
    }
    versions
        .into_iter()
        .filter_map(|e| semver_key(&e.name).map(|key| (key, e)))
        .max_by(|a, b| a.0.cmp(&b.0))
        .map(|(_, e)| (e.name, e.path))
}

/// The manifest Codex would read, by its precedence.
fn read_manifest(reader: &ScopedReader, dir: &Path, id: &str, warnings: &mut Vec<String>) -> Value {
    let candidates = [
        "plugin.json",
        ".codex-plugin/plugin.json",
        ".claude-plugin/plugin.json",
        ".cursor-plugin/plugin.json",
    ];
    for candidate in candidates {
        let path = dir.join(candidate);
        match reader.read_optional(&path, MANIFEST_CAP) {
            Ok(Some(text)) => match parse_jsonc(&text) {
                Ok(value) => {
                    if candidate == "plugin.json"
                        && !text_field(&value, "$schema")
                            .map(|s| AGENT_PLUGINS_SCHEMAS.iter().any(|ver| s.contains(ver)))
                            .unwrap_or(false)
                    {
                        continue;
                    }
                    return value;
                }
                // A root plugin.json only counts with the Agent Plugins schema,
                // which an unparseable file cannot show; skip it.
                Err(_) if candidate == "plugin.json" => {}
                Err(error) => {
                    warnings.push(format!("{id}: {candidate}: {error}"));
                    return Value::Null;
                }
            },
            Ok(None) => {}
            Err(error) => warnings.push(format!("{id}: {error}")),
        }
    }
    Value::Null
}

/// Only the fields Codex reads, so a Claude manifest's `commands` or
/// `agents` are not reported as Codex contributions.
fn codex_view(manifest: &Value) -> Value {
    let mut out = serde_json::Map::new();
    for key in ["skills", "mcpServers", "hooks"] {
        if let Some(value) = manifest.get(key) {
            out.insert(key.to_string(), value.clone());
        }
    }
    Value::Object(out)
}

fn normalized(path: &str) -> String {
    path.trim().trim_end_matches(['/', '\\']).replace('\\', "/")
}

/// Whether the user config marks `project` trusted
/// (`[projects."<path>"] trust_level = "trusted"`).
fn project_trusted(config: &Value, project: &Path) -> bool {
    let target = normalized(&path_string(project));
    config
        .get("projects")
        .and_then(Value::as_object)
        .map(|projects| {
            projects.iter().any(|(path, entry)| {
                let same = normalized(path) == target
                    || std::fs::canonicalize(path)
                        .map(|p| normalized(&path_string(&p)) == target)
                        .unwrap_or(false);
                same && entry.get("trust_level").and_then(Value::as_str) == Some("trusted")
            })
        })
        .unwrap_or(false)
}

pub(super) fn inventory(ctx: &HostContext<'_>) -> HostExtensionInventory {
    let home = HostContext::root(&ctx.roots.codex_home);
    let user_config = home.as_ref().map(|h| h.join("config.toml"));
    let project_codex = ctx.project.map(|p| p.join(".codex"));
    let project_config = project_codex.as_ref().map(|d| d.join("config.toml"));
    let config_paths: Vec<String> = [&user_config, &project_config]
        .into_iter()
        .flatten()
        .map(|p| path_string(p))
        .collect();

    if !home.as_ref().map(|h| h.is_dir()).unwrap_or(false) {
        return not_installed(ExtensionHost::Codex, MANIFEST_KIND, config_paths);
    }
    let home = home.unwrap();
    let reader = ScopedReader::new(
        [Some(home.clone()), project_codex.clone()]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>(),
    );
    let mut warnings = Vec::new();

    let user = match parse_config(&reader, user_config.as_ref().unwrap()) {
        Ok(value) => value,
        Err(error) => {
            return host_result(
                ExtensionHost::Codex,
                MANIFEST_KIND,
                config_paths,
                Vec::new(),
                warnings,
                Some(format!("config.toml: {error}")),
            )
        }
    };
    let project = match (ctx.project, project_config.as_ref()) {
        (Some(root), Some(path)) if project_trusted(&user, root) => {
            match parse_config(&reader, path) {
                Ok(value) => value,
                Err(error) => {
                    warnings.push(format!("{}: {error}", path_string(path)));
                    Value::Null
                }
            }
        }
        _ => Value::Null,
    };

    // id → (scope it is configured in, enabled when stated)
    let mut configured: BTreeMap<String, (PackageScope, Option<bool>)> = BTreeMap::new();
    let mut default_enabled = None;
    for (layer, scope) in [
        (&user, PackageScope::User),
        (&project, PackageScope::Project),
    ] {
        let Some(plugins) = layer.get("plugins").and_then(Value::as_object) else {
            continue;
        };
        for (id, entry) in plugins {
            let flag = entry.get("enabled").and_then(Value::as_bool);
            if id == "_default" {
                default_enabled = flag.or(default_enabled);
                continue;
            }
            let slot = configured.entry(id.clone()).or_insert((scope, None));
            if flag.is_some() {
                slot.1 = flag;
            }
        }
    }

    let mut marketplaces: BTreeMap<String, MarketplaceSource> = BTreeMap::new();
    for layer in [&user, &project] {
        if let Some(map) = layer.get("marketplaces").and_then(Value::as_object) {
            for (name, entry) in map {
                let Some(source) = text_field(entry, "source") else {
                    continue;
                };
                let kind = match entry.get("source_type").and_then(Value::as_str) {
                    Some("local") => "local",
                    _ => "git",
                };
                marketplaces.insert(
                    name.clone(),
                    MarketplaceSource {
                        kind: kind.to_string(),
                        spec: source,
                    },
                );
            }
        }
    }

    let cache = home.join("plugins").join("cache");
    let mut packages = Vec::new();
    for (id, (scope, enabled)) in configured {
        let Some((plugin, marketplace)) = id.rsplit_once('@') else {
            warnings.push(format!("{id}: not a <plugin>@<marketplace> id"));
            continue;
        };
        let plugin_dir = cache.join(marketplace).join(plugin);
        let Some((version_dir_name, dir)) = active_version_dir(&reader, &plugin_dir) else {
            warnings.push(format!("{id}: configured but not in the plugin cache"));
            continue;
        };
        let manifest = read_manifest(&reader, &dir, &id, &mut warnings);
        let mut scan = BundleScan::new(&reader);
        scan.scan_bundle(&dir, &CODEX_LAYOUT, &codex_view(&manifest));
        let interface = manifest.get("interface").cloned().unwrap_or(Value::Null);
        let version = if version_dir_name == "local" {
            text_field(&manifest, "version")
        } else {
            Some(version_dir_name)
        };
        packages.push(package_from_scan(
            id.clone(),
            text_field(&interface, "displayName")
                .or_else(|| text_field(&manifest, "name"))
                .unwrap_or_else(|| plugin.to_string()),
            version,
            text_field(&manifest, "description")
                .or_else(|| text_field(&interface, "shortDescription")),
            scope,
            enabled.or(default_enabled),
            PackageSource {
                kind: "marketplace".to_string(),
                spec: id.clone(),
                marketplace: marketplaces.get(marketplace).cloned(),
            },
            Some(&dir),
            scan,
            &mut warnings,
        ));
    }

    host_result(
        ExtensionHost::Codex,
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

    fn run(home: &Path, project: Option<&Path>) -> HostExtensionInventory {
        let roots = roots_under(home);
        let env = InventoryEnv::default();
        let project = project.map(|p| std::fs::canonicalize(p).unwrap());
        inventory(&HostContext {
            roots: &roots,
            env: &env,
            home: Some(home),
            project: project.as_deref(),
        })
    }

    #[test]
    fn lists_configured_cached_plugins_with_the_active_version() {
        let home = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let project_path = std::fs::canonicalize(project.path()).unwrap();
        let cache = home.path().join(".codex/plugins/cache");
        write(
            &cache,
            "openai/pdf/1.2.0/.codex-plugin/plugin.json",
            r#"{"name":"pdf"}"#,
        );
        write(
            &cache,
            "openai/pdf/1.10.0/.codex-plugin/plugin.json",
            r#"{"name":"pdf","description":"PDF tools","interface":{"displayName":"PDF"},"mcpServers":{"pdf":{"command":"x"}},"commands":"./commands"}"#,
        );
        write(
            &cache,
            "openai/pdf/1.10.0/skills/read/SKILL.md",
            "---\ndescription: Read PDFs\n---\n",
        );
        write(&cache, "openai/pdf/1.10.0/commands/ignored.md", "x");
        write(
            &cache,
            "team/lint/local/.claude-plugin/plugin.json",
            r#"{"name":"lint","version":"0.3.0"}"#,
        );
        write(
            &cache,
            "team/lint/local/hooks/hooks.json",
            r#"{"hooks":{"Stop":[]}}"#,
        );
        write(
            home.path(),
            ".codex/config.toml",
            &format!(
                "[plugins._default]\nenabled = true\n\n[plugins.\"pdf@openai\"]\nenabled = false\n\n[plugins.\"lint@team\"]\n\n[plugins.\"gone@team\"]\nenabled = true\n\n[marketplaces.team]\nsource_type = \"git\"\nsource = \"https://github.com/acme/plugins.git\"\n\n[projects.\"{}\"]\ntrust_level = \"trusted\"\n",
                path_string(&project_path)
            ),
        );
        write(
            project.path(),
            ".codex/config.toml",
            "[plugins.\"lint@team\"]\nenabled = false\n",
        );

        let out = run(home.path(), Some(project.path()));
        assert_eq!(out.status, InventoryStatus::Ok, "{:?}", out.error);
        assert_eq!(out.packages.len(), 2);
        let lint = &out.packages[0];
        assert_eq!(lint.id, "lint@team");
        assert_eq!(lint.version.as_deref(), Some("0.3.0"));
        // The trusted project's value wins.
        assert_eq!(lint.enabled, Some(false));
        assert_eq!(lint.contributes.hooks, vec!["Stop"]);
        assert_eq!(
            lint.source
                .marketplace
                .as_ref()
                .map(|m| (m.kind.as_str(), m.spec.as_str())),
            Some(("git", "https://github.com/acme/plugins.git"))
        );
        let pdf = &out.packages[1];
        assert_eq!(pdf.version.as_deref(), Some("1.10.0"));
        assert_eq!(pdf.name, "PDF");
        assert_eq!(pdf.enabled, Some(false));
        assert_eq!(pdf.contributes.skills, vec!["read"]);
        assert_eq!(pdf.contributes.mcp_servers, vec!["pdf"]);
        assert!(pdf.contributes.commands.is_empty());
        assert_eq!(pdf.source.marketplace, None);
        assert!(out.warnings.iter().any(|w| w.contains("gone@team")));
    }

    #[test]
    fn an_untrusted_project_config_is_ignored() {
        let home = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        write(
            home.path(),
            ".codex/plugins/cache/m/p/1.0.0/.codex-plugin/plugin.json",
            "{}",
        );
        write(
            home.path(),
            ".codex/config.toml",
            "[plugins.\"p@m\"]\nenabled = true\n",
        );
        write(
            project.path(),
            ".codex/config.toml",
            "[plugins.\"p@m\"]\nenabled = false\n",
        );
        let out = run(home.path(), Some(project.path()));
        assert_eq!(out.packages[0].enabled, Some(true));
        assert_eq!(out.packages[0].scope, PackageScope::User);
    }

    #[test]
    fn a_broken_config_is_unparseable_and_a_missing_home_not_installed() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(run(home.path(), None).status, InventoryStatus::NotInstalled);
        write(home.path(), ".codex/config.toml", "[plugins");
        let out = run(home.path(), None);
        assert_eq!(out.status, InventoryStatus::Unparseable);
        assert!(out.error.unwrap().contains("config.toml"));
    }

    #[test]
    fn manifest_precedence_and_version_ordering() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("p");
        write(&dir, "plugin.json", r#"{"name":"root-without-schema"}"#);
        write(&dir, ".claude-plugin/plugin.json", r#"{"name":"claude"}"#);
        let reader = ScopedReader::new([home.path()]);
        let mut warnings = Vec::new();
        assert_eq!(
            read_manifest(&reader, &dir, "p", &mut warnings)["name"],
            "claude"
        );
        write(
            &dir,
            "plugin.json",
            r#"{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.json","name":"root"}"#,
        );
        assert_eq!(
            read_manifest(&reader, &dir, "p", &mut warnings)["name"],
            "root"
        );
        write(&dir, ".codex-plugin/plugin.json", "{ broken");
        std::fs::remove_file(dir.join("plugin.json")).unwrap();
        assert_eq!(
            read_manifest(&reader, &dir, "p", &mut warnings),
            Value::Null
        );
        assert_eq!(warnings.len(), 1);
        assert!(semver_key("1.2.0") > semver_key("1.2.0-beta"));
        assert!(semver_key("1.10.0") > semver_key("1.9.9"));
        assert_eq!(semver_key("latest"), None);
    }
}
