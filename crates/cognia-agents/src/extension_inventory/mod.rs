//! Read-only inventory of the extension packages other coding agents have
//! installed on this machine: Claude Code plugins, Codex CLI plugins, Gemini
//! CLI extensions, OpenCode plugins and Cursor plugins.
//!
//! Cognia manages Pi packages itself (`lib/pi-packages/`); for these five
//! hosts it only *looks*. Each host is read independently from the paths and
//! file shapes its own documentation gives, and a host that is absent or whose
//! registry does not parse degrades to `not-installed` / `unparseable` without
//! touching the others' answers. Nothing here writes: installing, removing and
//! enabling stay with each host's own CLI.
//!
//! The parsing is tolerant (unknown fields are ignored, a broken plugin
//! manifest costs that plugin its details rather than the host its list) and
//! bounded: every read goes through [`fs::ScopedReader`], which caps file
//! sizes and refuses symlinks that leave the host's own directories.

pub mod bundle;
mod claude_code;
mod codex;
mod cursor;
pub mod fs;
mod gemini_cli;
mod opencode;

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::paths::{vendor_roots, VendorRoots};

/// A host this inventory reads. Serialized with the plugin-conversion
/// ecosystem ids (`lib/plugin/convert/delivery.ts`), which the renderer uses
/// as the host id everywhere.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ExtensionHost {
    ClaudeCode,
    Codex,
    GeminiCli,
    Opencode,
    Cursor,
}

/// How a host's inventory went.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum InventoryStatus {
    /// The host's directories exist and its registry parsed (or is absent,
    /// meaning nothing is installed).
    Ok,
    /// No trace of the host on this machine or in the project.
    NotInstalled,
    /// The host is present but the file that lists its packages does not
    /// parse; `error` says which and why.
    Unparseable,
}

/// Which of the host's settings files a package is declared in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PackageScope {
    User,
    Project,
}

impl PackageScope {
    /// Sort key: user entries before project entries.
    pub fn cmp_key(self) -> u8 {
        match self {
            PackageScope::User => 0,
            PackageScope::Project => 1,
        }
    }
}

/// Where a marketplace is added from, as its host records it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceSource {
    /// `github` (`owner/repo`), `git` (a remote URL), `url` (a hosted
    /// marketplace file) or `local` (a directory on this machine, which
    /// another machine cannot fetch).
    pub kind: String,
    pub spec: String,
}

/// Where a package came from, in the host's own terms.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageSource {
    /// `marketplace`, `npm`, `git`, `local`, `github-release` or `unknown`.
    pub kind: String,
    /// The host-native spec: `name@marketplace`, an npm spec, a git URL or a
    /// local path.
    pub spec: String,
    /// For `marketplace` sources: where that marketplace is added from, when
    /// the host records it.
    pub marketplace: Option<MarketplaceSource>,
}

/// What a package adds to its host. Names only; the text the host keeps in
/// the model's context is measured separately.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageContributions {
    pub commands: Vec<String>,
    pub hooks: Vec<String>,
    pub mcp_servers: Vec<String>,
    pub skills: Vec<String>,
    pub agents: Vec<String>,
    pub tools: Vec<String>,
}

/// One installed package.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentExtensionPackage {
    /// Stable within its host: `name@marketplace`, the npm name, the
    /// extension directory name, or the local file path.
    pub id: String,
    pub name: String,
    pub version: Option<String>,
    pub description: Option<String>,
    pub scope: PackageScope,
    /// `None` when the host records no enablement for this kind of package.
    pub enabled: Option<bool>,
    pub source: PackageSource,
    /// The installed directory or file, when there is one on disk.
    pub path: Option<String>,
    pub contributes: PackageContributions,
    /// Characters of always-loaded text: skill, command and agent
    /// descriptions, always-on rules and context files, hook definitions.
    pub context_chars: u64,
    /// That text, truncated to [`bundle::CONTEXT_TEXT_CAP`] bytes, so the
    /// renderer can estimate tokens with its own tokenizer.
    pub context_text: String,
}

/// One host's answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostExtensionInventory {
    pub host: ExtensionHost,
    pub status: InventoryStatus,
    pub error: Option<String>,
    /// The package format this host installs (`claude-plugin`,
    /// `codex-plugin`, `gemini-extension`, `opencode-plugin`, `cursor-plugin`).
    pub manifest_kind: String,
    /// Every registry/settings file consulted, whether or not it existed.
    pub config_paths: Vec<String>,
    pub packages: Vec<AgentExtensionPackage>,
    /// Per-package problems that did not fail the host (a manifest that did
    /// not parse, a path that left the host's directories).
    pub warnings: Vec<String>,
}

/// The whole inventory, one entry per host in a fixed order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentExtensionInventory {
    pub hosts: Vec<HostExtensionInventory>,
}

/// Environment overrides that only the inventory consults. Directory roots
/// every importer shares live in [`VendorRoots`]; these relocate one host's
/// plugin store and nothing else.
#[derive(Debug, Clone, Default)]
pub struct InventoryEnv {
    /// `$CLAUDE_CODE_PLUGIN_CACHE_DIR`: moves Claude Code's plugins root
    /// (`<config>/plugins`) without moving its settings.
    pub claude_code_plugin_cache_dir: Option<PathBuf>,
}

impl InventoryEnv {
    pub fn from_process() -> Self {
        let dir = std::env::var("CLAUDE_CODE_PLUGIN_CACHE_DIR")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        Self {
            claude_code_plugin_cache_dir: dir,
        }
    }
}

/// Inputs every host parser receives.
pub(crate) struct HostContext<'a> {
    pub roots: &'a VendorRoots,
    pub env: &'a InventoryEnv,
    pub home: Option<&'a Path>,
    /// Canonical project root, when one was given and exists.
    pub project: Option<&'a Path>,
}

impl HostContext<'_> {
    /// A vendor root as a path, `None` when it was not resolvable.
    pub fn root(value: &str) -> Option<PathBuf> {
        if value.trim().is_empty() {
            None
        } else {
            Some(PathBuf::from(value))
        }
    }
}

pub(crate) fn path_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// A non-empty string field of a JSON object.
pub(crate) fn text_field(value: &serde_json::Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Assemble a package from a bundle scan.
#[allow(clippy::too_many_arguments)]
pub(crate) fn package_from_scan(
    id: String,
    name: String,
    version: Option<String>,
    description: Option<String>,
    scope: PackageScope,
    enabled: Option<bool>,
    source: PackageSource,
    path: Option<&Path>,
    scan: bundle::BundleScan<'_>,
    warnings: &mut Vec<String>,
) -> AgentExtensionPackage {
    let (contributes, context, scan_warnings) = scan.finish();
    warnings.extend(scan_warnings.into_iter().map(|w| format!("{id}: {w}")));
    AgentExtensionPackage {
        id,
        name,
        version,
        description,
        scope,
        enabled,
        source,
        path: path.map(path_string),
        contributes,
        context_chars: context.chars,
        context_text: context.text,
    }
}

/// A host entry in the `ok` state, or `unparseable` when `error` is set.
pub(crate) fn host_result(
    host: ExtensionHost,
    manifest_kind: &str,
    config_paths: Vec<String>,
    packages: Vec<AgentExtensionPackage>,
    warnings: Vec<String>,
    error: Option<String>,
) -> HostExtensionInventory {
    HostExtensionInventory {
        host,
        status: if error.is_some() {
            InventoryStatus::Unparseable
        } else {
            InventoryStatus::Ok
        },
        error,
        manifest_kind: manifest_kind.to_string(),
        config_paths,
        packages,
        warnings,
    }
}

/// Build a host entry in the `not-installed` state.
pub(crate) fn not_installed(
    host: ExtensionHost,
    manifest_kind: &str,
    config_paths: Vec<String>,
) -> HostExtensionInventory {
    HostExtensionInventory {
        host,
        status: InventoryStatus::NotInstalled,
        error: None,
        manifest_kind: manifest_kind.to_string(),
        config_paths,
        packages: Vec::new(),
        warnings: Vec::new(),
    }
}

/// Inventory against explicit roots. `home` is the directory Gemini CLI's
/// enablement rules default to when no project is given. Pure apart from
/// reading files.
pub fn inventory_from(
    roots: &VendorRoots,
    env: &InventoryEnv,
    home: Option<&Path>,
    project_root: Option<&Path>,
) -> AgentExtensionInventory {
    let project = project_root
        .filter(|p| !p.as_os_str().is_empty())
        .and_then(|p| std::fs::canonicalize(p).ok())
        .filter(|p| p.is_dir());
    let ctx = HostContext {
        roots,
        env,
        home,
        project: project.as_deref(),
    };
    AgentExtensionInventory {
        hosts: vec![
            claude_code::inventory(&ctx),
            codex::inventory(&ctx),
            gemini_cli::inventory(&ctx),
            opencode::inventory(&ctx),
            cursor::inventory(&ctx),
        ],
    }
}

/// Inventory against the real environment (`$CLAUDE_CONFIG_DIR`,
/// `$CLAUDE_CODE_PLUGIN_CACHE_DIR`, `$CODEX_HOME`, `$GEMINI_CLI_HOME`,
/// `$OPENCODE_CONFIG_DIR`, `$XDG_CONFIG_HOME`, the home dir).
pub fn inventory(project_root: Option<&str>) -> AgentExtensionInventory {
    let roots = vendor_roots();
    let env = InventoryEnv::from_process();
    let home = dirs::home_dir();
    let project = project_root
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(PathBuf::from);
    inventory_from(&roots, &env, home.as_deref(), project.as_deref())
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;

    pub fn write(root: &Path, rel: &str, text: &str) {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    /// Vendor roots under one fake home, as the real resolver would build them.
    pub fn roots_under(home: &Path) -> VendorRoots {
        crate::paths::vendor_roots_from(
            crate::paths::RootEnv::default(),
            Some(home.to_path_buf()),
            None,
            false,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::*;
    use super::*;

    #[test]
    fn an_empty_home_reports_every_host_not_installed() {
        let home = tempfile::tempdir().unwrap();
        let roots = roots_under(home.path());
        let inventory = inventory_from(&roots, &InventoryEnv::default(), Some(home.path()), None);
        let hosts: Vec<_> = inventory.hosts.iter().map(|h| h.host).collect();
        assert_eq!(
            hosts,
            vec![
                ExtensionHost::ClaudeCode,
                ExtensionHost::Codex,
                ExtensionHost::GeminiCli,
                ExtensionHost::Opencode,
                ExtensionHost::Cursor,
            ]
        );
        assert!(inventory
            .hosts
            .iter()
            .all(|h| h.status == InventoryStatus::NotInstalled && h.packages.is_empty()));
    }

    #[test]
    fn one_unparseable_host_does_not_affect_the_others() {
        let home = tempfile::tempdir().unwrap();
        write(
            home.path(),
            ".claude/plugins/installed_plugins.json",
            "{ this is not json",
        );
        write(
            home.path(),
            ".gemini/extensions/hello/gemini-extension.json",
            r#"{"name":"hello","version":"1.0.0"}"#,
        );
        let roots = roots_under(home.path());
        let inventory = inventory_from(&roots, &InventoryEnv::default(), Some(home.path()), None);
        let claude = &inventory.hosts[0];
        assert_eq!(claude.status, InventoryStatus::Unparseable);
        assert!(claude
            .error
            .as_deref()
            .unwrap_or("")
            .contains("installed_plugins.json"));
        let gemini = &inventory.hosts[2];
        assert_eq!(gemini.status, InventoryStatus::Ok);
        assert_eq!(gemini.packages.len(), 1);
    }

    #[test]
    fn serializes_camel_case_with_kebab_enums() {
        let value = serde_json::to_value(HostExtensionInventory {
            host: ExtensionHost::GeminiCli,
            status: InventoryStatus::NotInstalled,
            error: None,
            manifest_kind: "gemini-extension".into(),
            config_paths: vec![],
            packages: vec![AgentExtensionPackage {
                id: "x".into(),
                name: "x".into(),
                version: None,
                description: None,
                scope: PackageScope::Project,
                enabled: Some(true),
                source: PackageSource {
                    kind: "marketplace".into(),
                    spec: "x@m".into(),
                    marketplace: Some(MarketplaceSource {
                        kind: "github".into(),
                        spec: "o/r".into(),
                    }),
                },
                path: None,
                contributes: PackageContributions::default(),
                context_chars: 3,
                context_text: "abc".into(),
            }],
            warnings: vec![],
        })
        .unwrap();
        assert_eq!(value["host"], "gemini-cli");
        assert_eq!(value["status"], "not-installed");
        assert_eq!(value["manifestKind"], "gemini-extension");
        assert_eq!(value["packages"][0]["scope"], "project");
        assert_eq!(value["packages"][0]["contextChars"], 3);
        assert_eq!(
            value["packages"][0]["contributes"]["mcpServers"],
            serde_json::json!([])
        );
        assert!(value["error"].is_null());
        assert_eq!(
            value["packages"][0]["source"]["marketplace"]["kind"],
            "github"
        );
    }

    #[test]
    fn a_missing_project_root_is_ignored() {
        let home = tempfile::tempdir().unwrap();
        let roots = roots_under(home.path());
        let inventory = inventory_from(
            &roots,
            &InventoryEnv::default(),
            Some(home.path()),
            Some(Path::new("/definitely/not/a/project/xyz")),
        );
        assert_eq!(inventory.hosts.len(), 5);
    }

    #[test]
    fn path_string_is_lossless_for_utf8() {
        assert_eq!(path_string(Path::new("/a/b")), "/a/b");
        assert_eq!(HostContext::root("  "), None);
        assert_eq!(HostContext::root("/x"), Some(PathBuf::from("/x")));
    }
}
