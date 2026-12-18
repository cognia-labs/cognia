//! OpenCode plugins.
//!
//! Sources (checked 2026-12-18):
//! - <https://opencode.ai/docs/plugins/> and <https://opencode.ai/docs/config/>:
//!   plugins are listed in `opencode.json` / `opencode.jsonc` — the global one
//!   in the config directory (`$OPENCODE_CONFIG_DIR`, else
//!   `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`, on every OS), the
//!   project's at its root and in its `.opencode/` — as npm specs, local paths
//!   or `{ "package", "options" }` objects. Arrays from every layer merge; a
//!   `-` prefix disables an id.
//! - anomalyco/opencode `packages/core/src/config/normalize.ts`: the key is
//!   `plugins`; the earlier `plugin` key (strings or `[name, options]` tuples)
//!   is still read.
//! - `packages/core/src/plugin/source-directory.ts`: `.ts` / `.js` files and
//!   package directories in `plugin/` or `plugins/` under the global config
//!   directory and a project's `.opencode/` load as local plugins.
//!
//! OpenCode installs npm plugins into a cache directory its docs do not name,
//! so npm plugins are reported from their config entries alone. A plugin is
//! code that registers its hooks and tools when it runs; its contributions
//! cannot be read statically and are left empty.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::bundle::BundleScan;
use super::fs::{parse_jsonc, ScopedReader, MANIFEST_CAP, REGISTRY_CAP};
use super::{
    host_result, not_installed, package_from_scan, path_string, text_field, AgentExtensionPackage,
    ExtensionHost, HostContext, HostExtensionInventory, PackageScope, PackageSource,
};

const MANIFEST_KIND: &str = "opencode-plugin";
const CONFIG_NAMES: [&str; 2] = ["opencode.json", "opencode.jsonc"];
const PLUGIN_DIRS: [&str; 2] = ["plugin", "plugins"];
const PLUGIN_FILE_EXTS: [&str; 6] = ["ts", "js", "mjs", "cjs", "mts", "cts"];

/// One plugin entry read from a config file.
#[derive(Debug, Clone, PartialEq, Eq)]
enum ConfigEntry {
    Spec(String),
    Disable(String),
}

fn config_entries(value: &Value) -> Vec<ConfigEntry> {
    let mut out = Vec::new();
    for key in ["plugins", "plugin"] {
        let Some(list) = value.get(key).and_then(Value::as_array) else {
            continue;
        };
        for item in list {
            let spec = match item {
                Value::String(s) => Some(s.clone()),
                Value::Object(_) => text_field(item, "package"),
                Value::Array(tuple) => tuple.first().and_then(Value::as_str).map(str::to_string),
                _ => None,
            };
            let Some(spec) = spec.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) else {
                continue;
            };
            if spec == "*" {
                continue;
            }
            match spec.strip_prefix('-') {
                Some(id) if !id.is_empty() => out.push(ConfigEntry::Disable(id.to_string())),
                _ => out.push(ConfigEntry::Spec(spec)),
            }
        }
    }
    out
}

fn is_local_spec(spec: &str) -> bool {
    spec.starts_with("./")
        || spec.starts_with("../")
        || spec.starts_with('/')
        || spec.starts_with("~/")
        || spec.starts_with("file:")
        || spec.as_bytes().get(1) == Some(&b':')
}

/// `name@version`, keeping an `@scope/` prefix on the name.
pub(crate) fn split_npm_spec(spec: &str) -> (String, Option<String>) {
    let at = spec
        .char_indices()
        .skip(1)
        .find(|(_, c)| *c == '@')
        .map(|(i, _)| i);
    match at {
        Some(index) => (
            spec[..index].to_string(),
            Some(spec[index + 1..].to_string()).filter(|v| !v.is_empty()),
        ),
        None => (spec.to_string(), None),
    }
}

fn resolve_local(spec: &str, base: &Path, home: Option<&Path>) -> PathBuf {
    let raw = spec
        .strip_prefix("file://")
        .or_else(|| spec.strip_prefix("file:"))
        .unwrap_or(spec);
    if let (Some(rest), Some(home)) = (raw.strip_prefix("~/"), home) {
        return home.join(rest);
    }
    let path = Path::new(raw);
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        base.join(path)
    };
    // Drop `.` segments so `./x.ts` and `x.ts` name one plugin.
    joined.components().collect()
}

fn display_name(path: &Path) -> String {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path_string(path));
    name.rsplit_once('.')
        .filter(|(_, ext)| PLUGIN_FILE_EXTS.contains(ext))
        .map(|(stem, _)| stem.to_string())
        .unwrap_or(name)
}

fn local_package(
    reader: &ScopedReader,
    path: &Path,
    scope: PackageScope,
    spec: String,
    warnings: &mut Vec<String>,
) -> AgentExtensionPackage {
    let id = path_string(path);
    let mut name = display_name(path);
    let mut version = None;
    let mut description = None;
    if reader.is_dir(path) {
        match reader.read_optional(&path.join("package.json"), MANIFEST_CAP) {
            Ok(Some(text)) => match parse_jsonc(&text) {
                Ok(pkg) => {
                    name = text_field(&pkg, "name").unwrap_or(name);
                    version = text_field(&pkg, "version");
                    description = text_field(&pkg, "description");
                }
                Err(error) => warnings.push(format!("{id}: package.json: {error}")),
            },
            Ok(None) => {}
            Err(error) => warnings.push(format!("{id}: {error}")),
        }
    }
    let readable = reader.resolve(path).is_ok();
    package_from_scan(
        id,
        name,
        version,
        description,
        scope,
        Some(true),
        PackageSource {
            kind: "local".to_string(),
            spec,
            marketplace: None,
        },
        Some(path).filter(|_| readable),
        BundleScan::new(reader),
        warnings,
    )
}

pub(super) fn inventory(ctx: &HostContext<'_>) -> HostExtensionInventory {
    let global = HostContext::root(&ctx.roots.opencode_config_dir);
    let project_dot = ctx.project.map(|p| p.join(".opencode"));

    // (file, directory its relative specs resolve against, scope)
    let mut files: Vec<(PathBuf, PathBuf, PackageScope)> = Vec::new();
    if let Some(dir) = global.as_ref() {
        for name in CONFIG_NAMES {
            files.push((dir.join(name), dir.clone(), PackageScope::User));
        }
    }
    if let Some(project) = ctx.project {
        for name in CONFIG_NAMES {
            files.push((
                project.join(name),
                project.to_path_buf(),
                PackageScope::Project,
            ));
        }
    }
    if let Some(dir) = project_dot.as_ref() {
        for name in CONFIG_NAMES {
            files.push((dir.join(name), dir.clone(), PackageScope::Project));
        }
    }
    let config_paths: Vec<String> = files.iter().map(|(f, _, _)| path_string(f)).collect();

    let present = global.as_ref().map(|g| g.is_dir()).unwrap_or(false)
        || project_dot.as_ref().map(|d| d.is_dir()).unwrap_or(false)
        || files
            .iter()
            .any(|(f, _, s)| *s == PackageScope::Project && f.is_file());
    if !present {
        return not_installed(ExtensionHost::Opencode, MANIFEST_KIND, config_paths);
    }

    let mut roots: Vec<PathBuf> = Vec::new();
    roots.extend(global.clone());
    roots.extend(ctx.project.map(Path::to_path_buf));
    let base = ScopedReader::new(roots.clone());
    let mut warnings = Vec::new();
    let mut error: Option<String> = None;

    let mut specs: Vec<(String, PathBuf, PackageScope)> = Vec::new();
    let mut disabled: Vec<String> = Vec::new();
    for (file, dir, scope) in &files {
        match base.read_optional(file, REGISTRY_CAP) {
            Ok(Some(text)) => match parse_jsonc(&text) {
                Ok(value) => {
                    for entry in config_entries(&value) {
                        match entry {
                            ConfigEntry::Spec(spec) => specs.push((spec, dir.clone(), *scope)),
                            ConfigEntry::Disable(id) => disabled.push(id),
                        }
                    }
                }
                Err(parse) => {
                    error.get_or_insert_with(|| format!("{}: {parse}", path_string(file)));
                }
            },
            Ok(None) => {}
            Err(read) => {
                error.get_or_insert_with(|| format!("{}: {read}", path_string(file)));
            }
        }
    }

    // A local plugin path named in config may sit anywhere the user chose;
    // OpenCode loads it from there, so the reader may look at it.
    let mut local_roots = roots;
    for (spec, dir, _) in &specs {
        if is_local_spec(spec) {
            local_roots.push(resolve_local(spec, dir, ctx.home));
        }
    }
    let reader = ScopedReader::new(local_roots);

    let mut packages: Vec<AgentExtensionPackage> = Vec::new();
    let mut seen = BTreeSet::new();
    for (spec, dir, scope) in specs {
        if is_local_spec(&spec) {
            let path = resolve_local(&spec, &dir, ctx.home);
            if !seen.insert((scope.cmp_key(), path_string(&path))) {
                continue;
            }
            packages.push(local_package(&reader, &path, scope, spec, &mut warnings));
        } else {
            let (name, version) = split_npm_spec(&spec);
            if !seen.insert((scope.cmp_key(), name.clone())) {
                continue;
            }
            packages.push(package_from_scan(
                name.clone(),
                name,
                version,
                None,
                scope,
                Some(true),
                PackageSource {
                    kind: "npm".to_string(),
                    spec,
                    marketplace: None,
                },
                None,
                BundleScan::new(&reader),
                &mut warnings,
            ));
        }
    }

    // Plugin directories: every source file or package directory loads.
    let mut dirs: Vec<(PathBuf, PackageScope)> = Vec::new();
    if let Some(dir) = global.as_ref() {
        for name in PLUGIN_DIRS {
            dirs.push((dir.join(name), PackageScope::User));
        }
    }
    if let Some(dir) = project_dot.as_ref() {
        for name in PLUGIN_DIRS {
            dirs.push((dir.join(name), PackageScope::Project));
        }
    }
    for (dir, scope) in dirs {
        for entry in reader.list_dir(&dir) {
            let is_source = !entry.is_dir
                && !entry.name.ends_with(".d.ts")
                && entry
                    .name
                    .rsplit_once('.')
                    .map(|(_, ext)| PLUGIN_FILE_EXTS.contains(&ext))
                    .unwrap_or(false);
            if !(entry.is_dir || is_source) {
                continue;
            }
            if !seen.insert((scope.cmp_key(), path_string(&entry.path))) {
                continue;
            }
            let spec = path_string(&entry.path);
            packages.push(local_package(
                &reader,
                &entry.path,
                scope,
                spec,
                &mut warnings,
            ));
        }
    }

    for pkg in packages.iter_mut() {
        if disabled.iter().any(|id| *id == pkg.id || *id == pkg.name) {
            pkg.enabled = Some(false);
        }
    }

    host_result(
        ExtensionHost::Opencode,
        MANIFEST_KIND,
        config_paths,
        packages,
        warnings,
        error,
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
    fn merges_global_and_project_entries_with_local_dirs_and_disables() {
        let home = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        write(
            home.path(),
            ".config/opencode/opencode.jsonc",
            r#"{
              // global
              "plugins": ["opencode-wakatime@1.2.0", {"package":"@acme/guard","options":{}}, "*", "-@acme/guard"],
            }"#,
        );
        write(
            home.path(),
            ".config/opencode/plugins/notify.ts",
            "export default {}",
        );
        write(home.path(), ".config/opencode/plugins/types.d.ts", "");
        write(
            project.path(),
            "opencode.json",
            r#"{"plugin":[["./tools/lint.js",{"strict":true}], "opencode-wakatime"]}"#,
        );
        write(project.path(), "tools/lint.js", "export default {}");
        write(
            project.path(),
            ".opencode/plugin/pkg/package.json",
            r#"{"name":"my-plugin","version":"0.2.0","description":"Mine"}"#,
        );

        let out = run(home.path(), Some(project.path()));
        assert_eq!(out.status, InventoryStatus::Ok, "{:?}", out.error);
        let summary: Vec<_> = out
            .packages
            .iter()
            .map(|p| (p.name.as_str(), p.scope, p.enabled, p.source.kind.as_str()))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("opencode-wakatime", PackageScope::User, Some(true), "npm"),
                ("@acme/guard", PackageScope::User, Some(false), "npm"),
                ("lint", PackageScope::Project, Some(true), "local"),
                (
                    "opencode-wakatime",
                    PackageScope::Project,
                    Some(true),
                    "npm"
                ),
                ("notify", PackageScope::User, Some(true), "local"),
                ("my-plugin", PackageScope::Project, Some(true), "local"),
            ]
        );
        assert_eq!(out.packages[0].version.as_deref(), Some("1.2.0"));
        assert_eq!(out.packages[5].version.as_deref(), Some("0.2.0"));
        assert!(out.packages[2]
            .path
            .as_deref()
            .unwrap()
            .ends_with("tools/lint.js"));
        assert!(out.packages.iter().all(|p| p.context_chars == 0));
    }

    #[test]
    fn a_broken_config_marks_the_host_unparseable_but_keeps_other_layers() {
        let home = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        write(
            home.path(),
            ".config/opencode/opencode.json",
            "{ \"plugins\": [",
        );
        write(
            project.path(),
            "opencode.json",
            r#"{"plugins":["a-plugin"]}"#,
        );
        let out = run(home.path(), Some(project.path()));
        assert_eq!(out.status, InventoryStatus::Unparseable);
        assert!(out.error.unwrap().contains("opencode.json"));
        assert_eq!(out.packages.len(), 1);
    }

    #[test]
    fn nothing_on_disk_is_not_installed_and_specs_split() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(run(home.path(), None).status, InventoryStatus::NotInstalled);
        assert_eq!(
            split_npm_spec("@scope/pkg@2.0.0"),
            ("@scope/pkg".into(), Some("2.0.0".into()))
        );
        assert_eq!(split_npm_spec("pkg"), ("pkg".into(), None));
        assert_eq!(split_npm_spec("pkg@"), ("pkg".into(), None));
        assert!(is_local_spec("C:\\x"));
        assert!(is_local_spec("file:///x"));
        assert!(!is_local_spec("opencode-x"));
        assert_eq!(
            resolve_local("~/p.ts", Path::new("/b"), Some(Path::new("/h"))),
            PathBuf::from("/h/p.ts")
        );
        assert_eq!(
            resolve_local("file:///abs/p.ts", Path::new("/b"), None),
            PathBuf::from("/abs/p.ts")
        );
    }
}
