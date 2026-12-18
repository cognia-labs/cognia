//! Gemini CLI extensions.
//!
//! Sources (checked 2026-12-18):
//! - <https://geminicli.com/docs/extensions/reference/>: an extension is a
//!   directory under `~/.gemini/extensions/` holding `gemini-extension.json`
//!   (`name`, `version`, `description`, `mcpServers`, `contextFileName` — a
//!   string or array, `GEMINI.md` by default — `excludeTools`, `settings`),
//!   with `commands/**/*.toml`, `hooks/hooks.json`, `skills/` and `agents/`.
//! - google-gemini/gemini-cli `packages/core/src/utils/paths.ts`: the home is
//!   `$GEMINI_CLI_HOME` when set (resolved into `VendorRoots::gemini_dir`).
//! - `packages/cli/src/config/extension-manager.ts`: only the user directory
//!   is scanned; workspace `.gemini/extensions` is not.
//! - `packages/cli/src/config/extensions/extensionEnablement.ts`:
//!   `extensions/extension-enablement.json` maps a name to
//!   `{ "overrides": [rule…] }`; a `!` prefix disables, a trailing `*` covers
//!   subdirectories, the last rule matching the working directory wins, and an
//!   extension is enabled by default.
//! - `packages/core/src/config/config.ts`: each extension directory's
//!   `.gemini-extension-install.json` is `{ source, type: "git" | "local" |
//!   "link" | "github-release", … }`; a `link` install's code lives at `source`.

use std::path::{Path, PathBuf};

use serde_json::Value;

use super::bundle::{BundleLayout, BundleScan};
use super::fs::{parse_jsonc, ScopedReader, MANIFEST_CAP, REGISTRY_CAP};
use super::{
    host_result, not_installed, package_from_scan, path_string, text_field, ExtensionHost,
    HostContext, HostExtensionInventory, PackageScope, PackageSource,
};

const MANIFEST_KIND: &str = "gemini-extension";

const GEMINI_LAYOUT: BundleLayout = BundleLayout {
    command_dirs: &["commands"],
    command_ext: "toml",
    agent_dirs: &["agents"],
    skill_dirs: &["skills"],
    hook_files: &["hooks/hooks.json"],
    // MCP servers are declared inline in the manifest only.
    mcp_files: &[],
    rule_dirs: &[],
};

fn normalize(path: &str) -> String {
    let unified = path.replace('\\', "/");
    let trimmed = unified.trim_end_matches('/');
    if trimmed.is_empty() {
        "/".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Evaluate an extension's enablement rules for a working directory.
pub(crate) fn enabled_for(rules: &[String], dir: &Path) -> bool {
    let target = normalize(&path_string(dir));
    let mut enabled = true;
    for rule in rules {
        let (negated, body) = match rule.strip_prefix('!') {
            Some(rest) => (true, rest),
            None => (false, rule.as_str()),
        };
        let (wildcard, base) = match body.strip_suffix('*') {
            Some(rest) => (true, rest),
            None => (false, body),
        };
        let base = normalize(base);
        let matches = if wildcard {
            target == base
                || target.starts_with(&format!("{}/", base.trim_end_matches('/')))
                || base == "/"
        } else {
            target == base
        };
        if matches {
            enabled = !negated;
        }
    }
    enabled
}

struct InstallMetadata {
    source: Option<String>,
    kind: Option<String>,
}

fn read_install_metadata(reader: &ScopedReader, dir: &Path) -> InstallMetadata {
    let file = dir.join(".gemini-extension-install.json");
    let value = reader
        .read_optional(&file, MANIFEST_CAP)
        .ok()
        .flatten()
        .and_then(|text| parse_jsonc(&text).ok())
        .unwrap_or(Value::Null);
    InstallMetadata {
        source: text_field(&value, "source"),
        kind: text_field(&value, "type"),
    }
}

fn context_files(manifest: &Value) -> Vec<String> {
    match manifest.get("contextFileName") {
        Some(Value::String(name)) => vec![name.clone()],
        Some(Value::Array(names)) => names
            .iter()
            .filter_map(|n| n.as_str().map(str::to_string))
            .collect(),
        _ => vec!["GEMINI.md".to_string()],
    }
}

pub(super) fn inventory(ctx: &HostContext<'_>) -> HostExtensionInventory {
    let gemini = HostContext::root(&ctx.roots.gemini_dir);
    let extensions = gemini.as_ref().map(|g| g.join("extensions"));
    let enablement_file = extensions
        .as_ref()
        .map(|e| e.join("extension-enablement.json"));
    let config_paths: Vec<String> = [&extensions, &enablement_file]
        .into_iter()
        .flatten()
        .map(|p| path_string(p))
        .collect();

    if !gemini.as_ref().map(|g| g.is_dir()).unwrap_or(false) {
        return not_installed(ExtensionHost::GeminiCli, MANIFEST_KIND, config_paths);
    }
    let gemini = gemini.unwrap();
    let extensions = extensions.unwrap();
    let base = ScopedReader::new([&gemini]);
    let mut warnings = Vec::new();

    let enablement = match enablement_file
        .as_ref()
        .map(|f| base.read_optional(f, REGISTRY_CAP))
    {
        Some(Ok(Some(text))) => match parse_jsonc(&text) {
            Ok(value) => Some(value),
            Err(error) => {
                warnings.push(format!("extension-enablement.json: {error}"));
                None
            }
        },
        Some(Err(error)) => {
            warnings.push(format!("extension-enablement.json: {error}"));
            None
        }
        _ => Some(Value::Null),
    };
    // The directory the rules are evaluated against: the project when one is
    // open, otherwise the home Gemini CLI writes user-scope rules for.
    let working_dir: Option<PathBuf> = ctx
        .project
        .map(Path::to_path_buf)
        .or_else(|| ctx.home.map(Path::to_path_buf));

    let entries: Vec<_> = base
        .list_dir(&extensions)
        .into_iter()
        .filter(|e| e.is_dir)
        .collect();

    // A linked extension's code lives where `source` points; Gemini CLI reads
    // it there, so the reader may too.
    let mut roots = vec![gemini.clone()];
    let metadata: Vec<InstallMetadata> = entries
        .iter()
        .map(|entry| read_install_metadata(&base, &entry.path))
        .collect();
    for meta in &metadata {
        if meta.kind.as_deref() == Some("link") {
            if let Some(source) = meta.source.as_ref() {
                roots.push(PathBuf::from(source));
            }
        }
    }
    let reader = ScopedReader::new(roots);

    let mut packages = Vec::new();
    for (entry, meta) in entries.iter().zip(metadata) {
        let code_dir = match (meta.kind.as_deref(), meta.source.as_ref()) {
            (Some("link"), Some(source)) => PathBuf::from(source),
            _ => entry.path.clone(),
        };
        let manifest_path = code_dir.join("gemini-extension.json");
        let manifest = match reader.read_optional(&manifest_path, MANIFEST_CAP) {
            Ok(Some(text)) => match parse_jsonc(&text) {
                Ok(value) => value,
                Err(error) => {
                    warnings.push(format!("{}: gemini-extension.json: {error}", entry.name));
                    Value::Null
                }
            },
            Ok(None) => {
                warnings.push(format!("{}: no gemini-extension.json", entry.name));
                continue;
            }
            Err(error) => {
                warnings.push(format!("{}: {error}", entry.name));
                continue;
            }
        };
        let name = text_field(&manifest, "name").unwrap_or_else(|| entry.name.clone());
        let mut scan = BundleScan::new(&reader);
        scan.scan_bundle(&code_dir, &GEMINI_LAYOUT, &manifest);
        for file in context_files(&manifest) {
            if let Some(path) = super::fs::join_relative(&code_dir, &file) {
                scan.context_file(&path);
            }
        }
        let enabled = match (&enablement, working_dir.as_ref()) {
            (Some(value), Some(dir)) => {
                let rules: Vec<String> = value
                    .get(&name)
                    .and_then(|e| e.get("overrides"))
                    .and_then(Value::as_array)
                    .map(|list| {
                        list.iter()
                            .filter_map(|r| r.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                Some(enabled_for(&rules, dir))
            }
            _ => None,
        };
        let (kind, spec) = match (meta.kind.as_deref(), meta.source) {
            (Some("git"), Some(source)) => ("git", source),
            (Some("github-release"), Some(source)) => ("github-release", source),
            (Some("local") | Some("link"), Some(source)) => ("local", source),
            _ => ("unknown", String::new()),
        };
        packages.push(package_from_scan(
            entry.name.clone(),
            name,
            text_field(&manifest, "version"),
            text_field(&manifest, "description"),
            PackageScope::User,
            enabled,
            PackageSource {
                kind: kind.to_string(),
                spec,
                marketplace: None,
            },
            Some(&code_dir),
            scan,
            &mut warnings,
        ));
    }

    host_result(
        ExtensionHost::GeminiCli,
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
    fn reads_extensions_install_metadata_context_files_and_enablement() {
        let home = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let project_path = std::fs::canonicalize(project.path()).unwrap();
        let ext = home.path().join(".gemini/extensions/gcp");
        write(
            &ext,
            "gemini-extension.json",
            r#"{"name":"gcp","version":"2.0.0","description":"Cloud","contextFileName":["GCP.md"],"mcpServers":{"gcloud":{"command":"gcloud"}},"excludeTools":["run_shell_command"]}"#,
        );
        write(&ext, "GCP.md", "Use gcloud for everything");
        write(
            &ext,
            "commands/deploy/run.toml",
            "description = \"Deploy\"\nprompt = \"x\"\n",
        );
        write(
            &ext,
            ".gemini-extension-install.json",
            r#"{"source":"https://github.com/acme/gcp","type":"git"}"#,
        );
        let other = home.path().join(".gemini/extensions/notes");
        write(&other, "gemini-extension.json", r#"{"name":"notes"}"#);
        write(&other, "GEMINI.md", "Notes context");
        write(
            home.path(),
            ".gemini/extensions/extension-enablement.json",
            &serde_json::json!({
                "notes": { "overrides": [format!("!{}/*", path_string(&project_path))] }
            })
            .to_string(),
        );

        let out = run(home.path(), Some(project.path()));
        assert_eq!(out.status, InventoryStatus::Ok);
        assert_eq!(out.packages.len(), 2);
        let gcp = &out.packages[0];
        assert_eq!(gcp.id, "gcp");
        assert_eq!(gcp.enabled, Some(true));
        assert_eq!(gcp.source.kind, "git");
        assert_eq!(gcp.source.spec, "https://github.com/acme/gcp");
        assert_eq!(gcp.contributes.commands, vec!["deploy:run"]);
        assert_eq!(gcp.contributes.mcp_servers, vec!["gcloud"]);
        assert!(gcp.context_text.contains("Use gcloud"));
        let notes = &out.packages[1];
        assert_eq!(notes.enabled, Some(false));
        assert!(notes.context_text.contains("Notes context"));
        assert_eq!(notes.source.kind, "unknown");
    }

    #[test]
    fn follows_linked_extensions_and_tolerates_broken_files() {
        let home = tempfile::tempdir().unwrap();
        let linked = tempfile::tempdir().unwrap();
        write(
            linked.path(),
            "gemini-extension.json",
            r#"{"name":"dev","version":"0.0.1"}"#,
        );
        write(
            linked.path(),
            "skills/x/SKILL.md",
            "---\ndescription: X\n---\n",
        );
        write(
            home.path(),
            ".gemini/extensions/dev/.gemini-extension-install.json",
            &serde_json::json!({ "source": linked.path(), "type": "link" }).to_string(),
        );
        write(
            home.path(),
            ".gemini/extensions/broken/gemini-extension.json",
            "{",
        );
        write(
            home.path(),
            ".gemini/extensions/empty/readme.txt",
            "no manifest",
        );
        write(
            home.path(),
            ".gemini/extensions/extension-enablement.json",
            "[",
        );

        let out = run(home.path(), None);
        assert_eq!(out.status, InventoryStatus::Ok);
        let ids: Vec<_> = out.packages.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, vec!["broken", "dev"]);
        let dev = &out.packages[1];
        assert_eq!(dev.contributes.skills, vec!["x"]);
        assert_eq!(dev.source.kind, "local");
        // Enablement could not be read: unknown, not a guess.
        assert_eq!(dev.enabled, None);
        assert_eq!(out.warnings.len(), 3, "{:?}", out.warnings);
    }

    #[test]
    fn enablement_rules_follow_last_match_and_wildcards() {
        let dir = Path::new("/u/me/proj");
        assert!(enabled_for(&[], dir));
        assert!(!enabled_for(&["!/u/me/*".into()], dir));
        assert!(enabled_for(&["!/u/me/*".into(), "/u/me/proj/".into()], dir));
        assert!(!enabled_for(
            &["/u/me/proj/".into(), "!/u/me/*".into()],
            dir
        ));
        // Without a wildcard only the exact directory matches.
        assert!(enabled_for(&["!/u/me".into()], dir));
        assert!(!enabled_for(&["!/u/me/proj".into()], dir));
        assert!(!enabled_for(&["!/*".into()], dir));
        assert!(!enabled_for(
            &["!C:\\Users\\me\\*".into()],
            Path::new("C:\\Users\\me\\p")
        ));
    }

    #[test]
    fn a_missing_gemini_dir_is_not_installed() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(run(home.path(), None).status, InventoryStatus::NotInstalled);
        assert_eq!(
            context_files(&serde_json::json!({ "contextFileName": "A.md" })),
            vec!["A.md"]
        );
    }
}
