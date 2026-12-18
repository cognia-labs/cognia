//! Cursor plugins.
//!
//! Sources (checked 2026-12-18):
//! - github.com/cursor/plugins `schemas/plugin.schema.json`: the manifest is
//!   `.cursor-plugin/plugin.json` (`name` required; `displayName`,
//!   `description`, `version`, `commands`, `agents`, `skills`, `rules`,
//!   `hooks`, `mcpServers`, …), with components defaulting to `skills/`,
//!   `rules/`, `agents/`, `commands/`, `hooks/hooks.json` and `mcp.json`.
//! - Cursor's plugin docs (`cursor.com/docs/reference/plugins`, now served
//!   from docs.grok.com/build/agents-window/…): the only documented on-disk
//!   location is the development folder `~/.cursor/plugins/local/<name>`,
//!   whose symlinked entries are skipped.
//!
//! Where Cursor stores marketplace-installed plugins and how it records their
//! enablement is not documented, so only the local folder is read and
//! `enabled` stays unknown. `~/.cursor/extensions/extensions.json` is the
//! inherited VS Code extension registry, not Cursor's plugin system, and is
//! deliberately not listed here.

use std::path::Path;

use serde_json::Value;

use super::bundle::{BundleLayout, BundleScan};
use super::fs::{parse_jsonc, ScopedReader, MANIFEST_CAP};
use super::{
    host_result, not_installed, package_from_scan, path_string, text_field, ExtensionHost,
    HostContext, HostExtensionInventory, PackageScope, PackageSource,
};

const MANIFEST_KIND: &str = "cursor-plugin";

const CURSOR_LAYOUT: BundleLayout = BundleLayout {
    command_dirs: &["commands"],
    command_ext: "md",
    agent_dirs: &["agents"],
    skill_dirs: &["skills"],
    hook_files: &["hooks/hooks.json"],
    mcp_files: &["mcp.json"],
    rule_dirs: &["rules"],
};

fn is_symlink(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
}

pub(super) fn inventory(ctx: &HostContext<'_>) -> HostExtensionInventory {
    let cursor = HostContext::root(&ctx.roots.cursor_dir);
    let local = cursor.as_ref().map(|c| c.join("plugins").join("local"));
    let config_paths: Vec<String> = local.iter().map(|p| path_string(p)).collect();

    if !cursor.as_ref().map(|c| c.is_dir()).unwrap_or(false) {
        return not_installed(ExtensionHost::Cursor, MANIFEST_KIND, config_paths);
    }
    let cursor = cursor.unwrap();
    let local = local.unwrap();
    let reader = ScopedReader::new([&cursor]);
    let mut warnings = Vec::new();
    let mut packages = Vec::new();

    for entry in reader.list_dir(&local) {
        // Cursor skips symlinked local plugins; so does the inventory.
        if !entry.is_dir || is_symlink(&entry.path) {
            continue;
        }
        let manifest_path = entry.path.join(".cursor-plugin").join("plugin.json");
        let manifest = match reader.read_optional(&manifest_path, MANIFEST_CAP) {
            Ok(Some(text)) => match parse_jsonc(&text) {
                Ok(value) => value,
                Err(error) => {
                    warnings.push(format!("{}: plugin.json: {error}", entry.name));
                    Value::Null
                }
            },
            Ok(None) => {
                warnings.push(format!("{}: no .cursor-plugin/plugin.json", entry.name));
                continue;
            }
            Err(error) => {
                warnings.push(format!("{}: {error}", entry.name));
                continue;
            }
        };
        let mut scan = BundleScan::new(&reader);
        scan.scan_bundle(&entry.path, &CURSOR_LAYOUT, &manifest);
        packages.push(package_from_scan(
            entry.name.clone(),
            text_field(&manifest, "displayName")
                .or_else(|| text_field(&manifest, "name"))
                .unwrap_or_else(|| entry.name.clone()),
            text_field(&manifest, "version"),
            text_field(&manifest, "description"),
            PackageScope::User,
            None,
            PackageSource {
                kind: "local".to_string(),
                spec: path_string(&entry.path),
                marketplace: None,
            },
            Some(&entry.path),
            scan,
            &mut warnings,
        ));
    }

    host_result(
        ExtensionHost::Cursor,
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

    fn run(home: &Path) -> HostExtensionInventory {
        let roots = roots_under(home);
        let env = InventoryEnv::default();
        inventory(&HostContext {
            roots: &roots,
            env: &env,
            home: Some(home),
            project: None,
        })
    }

    #[test]
    fn reads_local_plugins_with_rules_and_mcp() {
        let home = tempfile::tempdir().unwrap();
        let plugin = home.path().join(".cursor/plugins/local/style");
        write(
            &plugin,
            ".cursor-plugin/plugin.json",
            r#"{"name":"style","displayName":"Style guide","version":"1.0.0","description":"House style"}"#,
        );
        write(
            &plugin,
            "rules/tabs.mdc",
            "---\nalwaysApply: true\n---\nUse tabs",
        );
        write(
            &plugin,
            "mcp.json",
            r#"{"mcpServers":{"lint":{"command":"lint"}}}"#,
        );
        write(&plugin, "commands/fmt.md", "Format the file");
        write(
            home.path(),
            ".cursor/plugins/local/no-manifest/readme.md",
            "x",
        );
        write(
            home.path(),
            ".cursor/plugins/local/broken/.cursor-plugin/plugin.json",
            "{",
        );

        let out = run(home.path());
        assert_eq!(out.status, InventoryStatus::Ok);
        let ids: Vec<_> = out.packages.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, vec!["broken", "style"]);
        let style = &out.packages[1];
        assert_eq!(style.name, "Style guide");
        assert_eq!(style.enabled, None);
        assert_eq!(style.source.kind, "local");
        assert_eq!(style.contributes.mcp_servers, vec!["lint"]);
        assert_eq!(style.contributes.commands, vec!["fmt"]);
        assert!(style.context_text.contains("Use tabs"));
        assert_eq!(out.warnings.len(), 2, "{:?}", out.warnings);
    }

    #[cfg(unix)]
    #[test]
    fn skips_symlinked_local_plugins() {
        let home = tempfile::tempdir().unwrap();
        let real = home.path().join(".cursor/real");
        write(&real, ".cursor-plugin/plugin.json", r#"{"name":"real"}"#);
        std::fs::create_dir_all(home.path().join(".cursor/plugins/local")).unwrap();
        std::os::unix::fs::symlink(&real, home.path().join(".cursor/plugins/local/real")).unwrap();
        let out = run(home.path());
        assert!(out.packages.is_empty());
    }

    #[test]
    fn a_missing_cursor_dir_is_not_installed() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(run(home.path()).status, InventoryStatus::NotInstalled);
    }
}
