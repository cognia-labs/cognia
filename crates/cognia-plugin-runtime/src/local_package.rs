//! Local package preparation for unpacked directories, cogpack members and CLI bundles.
//! Keep review checks and registration identical for desktop and hostless callers.
//! Marketplace transactions own durable promotion and recovery.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use chrono::Utc;
use sha2::{Digest, Sha256};

use crate::managed_ide_dev::DevModeState;
use crate::marketplace::{stage_local_tree_for_state, StagedDownloadPayload};
use crate::{PluginRecord, PluginRuntimeSnapshot, PluginRuntimeState};

/// Preserve the CLI's distinction between mismatched identities and install failures.
#[derive(Debug, thiserror::Error)]
pub enum PackageError {
    #[error(
        "reload expected plugin id `{expected}` but installed artifact declares `{installed}`"
    )]
    IdMismatch { expected: String, installed: String },
    #[error("{0}")]
    Invalid(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Zip(#[from] zip::result::ZipError),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Path(#[from] std::path::StripPrefixError),
    #[error(transparent)]
    Runtime(#[from] crate::PluginError),
}

type Result<T> = std::result::Result<T, PackageError>;

/// Read the renderer's preview without installing or rewriting the package.
/// A file dropped on the validator is also a valid source.
pub fn preview_manifest(source_dir: &str) -> std::result::Result<serde_json::Value, String> {
    let source = Path::new(source_dir);
    if !source.is_absolute() {
        return Err("source_dir must be absolute".to_string());
    }
    if !source.exists() {
        return Err(format!(
            "source directory not found at {}",
            source.display()
        ));
    }
    let manifest_path = if source.is_dir() {
        source.join("plugin.json")
    } else {
        // Allow passing the plugin.json directly (the validator panel
        // surface lets the user drop a single file in).
        source.to_path_buf()
    };
    if !manifest_path.exists() {
        return Err(format!(
            "plugin.json not found at {}",
            manifest_path.display()
        ));
    }
    let bytes = std::fs::read(&manifest_path).map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|e| format!("invalid plugin.json: {e}"))
}

/// What a caller vouched for about a directory before installing it. Every
/// field it sets must hold for the tree actually staged, or nothing installed
/// is touched: the "Load unpacked" review binds the id and manifest it showed,
/// the bundled-plugin seed binds the id and the file inventory of its catalog.
#[derive(Debug, Default, Clone, Copy)]
pub struct DirectoryExpectation<'a> {
    pub plugin_id: Option<&'a str>,
    pub manifest: Option<&'a serde_json::Value>,
    pub files: Option<&'a [crate::plugin_tree::ExpectedPluginFile]>,
    pub installed_version: Option<&'a str>,
}

/// JSON equality that ignores how a number is spelled: a manifest that went
/// through the renderer comes back with `1.0` as `1`.
fn same_manifest_value(a: &serde_json::Value, b: &serde_json::Value) -> bool {
    use serde_json::Value;
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x == y || x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(x, y)| same_manifest_value(x, y))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(key, x)| y.get(key).is_some_and(|y| same_manifest_value(x, y)))
        }
        _ => a == b,
    }
}

fn validate_expected_plugin_id(expected: Option<&str>, installed: &str) -> Result<()> {
    if let Some(expected) = expected.filter(|value| !value.trim().is_empty()) {
        if expected != installed {
            return Err(PackageError::IdMismatch {
                expected: expected.to_string(),
                installed: installed.to_string(),
            });
        }
    }
    Ok(())
}

pub fn artifact_metadata(install_dir: &Path, plugin_id: &str) -> Result<(String, String, String)> {
    let manifest_bytes = std::fs::read(install_dir.join("plugin.json"))?;
    let (manifest, installed_id) = read_manifest_from_bytes(&manifest_bytes)?;
    validate_expected_plugin_id(Some(plugin_id), &installed_id)?;
    let version = manifest
        .get("version")
        .and_then(serde_json::Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| {
            PackageError::Invalid("installed plugin manifest has no valid version".into())
        })?
        .to_string();
    let plugin_type = manifest
        .get("type")
        .and_then(serde_json::Value::as_str)
        .filter(|value| {
            matches!(
                *value,
                "frontend" | "python" | "hybrid" | "wasm" | "vscode-extension"
            )
        })
        .ok_or_else(|| {
            PackageError::Invalid("installed plugin manifest has no supported type".into())
        })?
        .to_string();
    let revision = installed_tree_revision(install_dir)?;
    Ok((version, plugin_type, revision))
}

pub(crate) fn installed_tree_revision(root: &Path) -> Result<String> {
    fn collect_files(root: &Path, current: &Path, files: &mut Vec<PathBuf>) -> Result<()> {
        for entry in std::fs::read_dir(current)? {
            let entry = entry?;
            let path = entry.path();
            let file_type = entry.file_type()?;
            if file_type.is_dir() {
                collect_files(root, &path, files)?;
            } else if file_type.is_file() {
                files.push(path.strip_prefix(root)?.to_path_buf());
            }
        }
        Ok(())
    }

    let mut files = Vec::new();
    collect_files(root, root, &mut files)?;
    files.sort();
    let mut hasher = Sha256::new();
    for relative in files {
        let path_bytes = relative.to_string_lossy();
        let contents = std::fs::read(root.join(&relative))?;
        hasher.update((path_bytes.len() as u64).to_le_bytes());
        hasher.update(path_bytes.as_bytes());
        hasher.update((contents.len() as u64).to_le_bytes());
        hasher.update(contents);
    }
    Ok(format!("sha256:{}", hex::encode(hasher.finalize())))
}

pub struct LocalPackage {
    pub plugin_id: String,
    pub warnings: Vec<String>,
    pub staged: Option<StagedDownloadPayload>,
}

pub fn install_bundle_blocking(
    plugin_state: &PluginRuntimeState,
    bundle_path: &str,
    expected_plugin_id: Option<&str>,
    stage_only: bool,
) -> Result<LocalPackage> {
    let bundle = PathBuf::from(bundle_path);
    if !bundle.is_absolute() {
        return Err(PackageError::Invalid("bundle_path must be absolute".into()));
    }
    if !bundle.exists() {
        return Err(PackageError::Invalid(format!(
            "bundle not found at {}",
            bundle.display()
        )));
    }
    let bytes = std::fs::read(&bundle)?;

    let (manifest, plugin_id) = read_manifest_from_zip(&bytes)?;
    validate_expected_plugin_id(expected_plugin_id, &plugin_id)?;
    let target_dir = plugin_state.plugin_dir(&plugin_id);
    let staged = prepare_local_package(plugin_state, &manifest, stage_only, None, |staging| {
        extract_zip_into(&bytes, staging)?;
        // A bundle cannot vouch for itself.
        crate::marketplace::discard_supplied_receipt(staging)?;
        Ok(())
    })?;

    if !stage_only {
        register_installed_plugin(plugin_state, &plugin_id, &manifest, &target_dir);
        log::info!("cli_bridge installed {plugin_id} from {}", bundle.display());
    }
    Ok(LocalPackage {
        plugin_id,
        warnings: vec![],
        staged,
    })
}

/// Install a plugin a cogpack embeds (ADR-0209) from its files.
///
/// Blocking: the caller runs it on a blocking thread, since the tree is
/// written once to a staging directory and then copied by the directory
/// installer. `expected_plugin_id` is the member id the import review showed;
/// a tree whose `plugin.json` names another plugin is refused before anything
/// installed is touched, so an embedded member can never replace a different
/// plugin.
pub fn install_embedded_files_blocking(
    plugin_state: &PluginRuntimeState,
    files: &[crate::plugin_tree::EmbeddedPluginFile],
    expected_plugin_id: &str,
) -> Result<(String, Vec<String>)> {
    let staging = stage_embedded_files(files, expected_plugin_id)?;
    let package = install_from_directory_blocking(
        plugin_state,
        &staging.path().to_string_lossy(),
        DirectoryExpectation {
            plugin_id: Some(expected_plugin_id),
            ..DirectoryExpectation::default()
        },
        &BTreeMap::new(),
        false,
    )?;
    Ok((package.plugin_id, package.warnings))
}

/// Write an embedded plugin's files into a fresh staging directory and check
/// its manifest names `expected_plugin_id` before any of it is copied again.
/// The directory installer repeats the check on the tree it registers; this
/// one refuses an impostor before that copy and keeps the refusal testable
/// without an `AppHandle`.
fn stage_embedded_files(
    files: &[crate::plugin_tree::EmbeddedPluginFile],
    expected_plugin_id: &str,
) -> Result<tempfile::TempDir> {
    if expected_plugin_id.trim().is_empty() {
        return Err(PackageError::Invalid(
            "an embedded plugin must name the plugin id it installs".into(),
        ));
    }
    let staging = tempfile::Builder::new()
        .prefix(".cognia-plugin-embedded-")
        .tempdir()?;
    crate::plugin_tree::materialize_plugin_tree(files, staging.path())?;
    let (_, plugin_id) =
        read_manifest_from_bytes(&std::fs::read(staging.path().join("plugin.json"))?)?;
    validate_expected_plugin_id(Some(expected_plugin_id), &plugin_id)?;
    Ok(staging)
}

/// Install a plugin directory, optionally overlaying a conversion result.
///
/// `generated_files` is the TS converter's output for a foreign bundle (a
/// Claude Code, Codex or Gemini plugin). When it is empty this behaves exactly
/// as it always has: the source must already carry `plugin.json`.
///
/// When it is NOT empty the validation order has to change, and that is the
/// whole subtlety here. The source of a foreign bundle keeps its manifest at
/// `.claude-plugin/plugin.json`, so asserting `plugin.json` up front would
/// reject every convertible plugin before conversion could be applied. The
/// order becomes: copy the tree into staging, overlay the converted files
/// there, then read and validate the manifest FROM STAGING. The manifest that
/// gets registered is therefore always the one actually on disk, and the
/// overlay is still confined to the allowlist in `crate::generated_files`.
pub fn install_from_directory_blocking(
    plugin_state: &PluginRuntimeState,
    source_dir: &str,
    expected: DirectoryExpectation<'_>,
    generated_files: &BTreeMap<String, String>,
    stage_only: bool,
) -> Result<LocalPackage> {
    let source = PathBuf::from(source_dir);
    if !source.is_absolute() {
        return Err(PackageError::Invalid("source_dir must be absolute".into()));
    }
    if !source.exists() {
        return Err(PackageError::Invalid(format!(
            "source directory not found at {}",
            source.display()
        )));
    }
    if !source.is_dir() {
        return Err(PackageError::Invalid(format!(
            "source path is not a directory: {}",
            source.display()
        )));
    }
    let converting = !generated_files.is_empty();
    let manifest_path = source.join("plugin.json");
    if !converting && !manifest_path.exists() {
        return Err(PackageError::Invalid(format!(
            "plugin.json not found in {} — pass the directory that contains the manifest",
            source.display()
        )));
    }

    // Stage into a scratch directory first so the manifest we register is the
    // post-overlay one, and so a failed conversion never touches a live install.
    let scratch = tempfile::Builder::new()
        .prefix(".cognia-plugin-convert-")
        .tempdir()?;
    copy_dir_recursive(&source, scratch.path())?;
    // The inventory describes the source tree, before any conversion overlay.
    if let Some(files) = expected.files {
        crate::plugin_tree::verify_plugin_tree_inventory(scratch.path(), files)
            .map_err(|e| PackageError::Invalid(format!("{}: {e}", source.display())))?;
    }
    if converting {
        crate::generated_files::apply_generated_files(scratch.path(), generated_files)
            .map_err(|e| PackageError::Invalid(format!("apply conversion overlay: {e}")))?;
    }

    let staged_manifest = scratch.path().join("plugin.json");
    if !staged_manifest.exists() {
        return Err(PackageError::Invalid(format!(
            "conversion produced no plugin.json for {}",
            source.display()
        )));
    }
    let manifest_bytes = std::fs::read(&staged_manifest)?;
    let (manifest, plugin_id) = read_manifest_from_bytes(&manifest_bytes)?;
    validate_expected_plugin_id(expected.plugin_id, &plugin_id)?;
    if let Some(reviewed) = expected.manifest {
        if !same_manifest_value(reviewed, &manifest) {
            return Err(PackageError::Invalid(format!(
                "plugin.json in {} changed after it was reviewed; review it again",
                source.display()
            )));
        }
    }

    let target_dir = plugin_state.plugin_dir(&plugin_id);
    let version = manifest
        .get("version")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default()
        .to_string();
    let seed = expected.files.map(|files| crate::plugin_tree::BundleSeed {
        files,
        previous_version: expected.installed_version,
    });
    let staged = prepare_local_package(plugin_state, &manifest, stage_only, seed, |staging| {
        copy_dir_recursive(scratch.path(), staging)?;
        receipt_for_directory_install(DevModeState::global(), staging, &source, &version)?;
        Ok(())
    })?;

    if !stage_only {
        register_installed_plugin(plugin_state, &plugin_id, &manifest, &target_dir);
        log::info!(
            "cli_bridge installed {plugin_id} from directory {}",
            source.display()
        );
    }
    Ok(LocalPackage {
        plugin_id,
        warnings: vec![],
        staged,
    })
}

/// The receipt a directory install leaves: never one the folder carried, and
/// a `local-dev` one only for a folder registered during Managed IDE Dev Mode.
fn receipt_for_directory_install(
    dev_mode: &DevModeState,
    staging: &Path,
    source: &Path,
    version: &str,
) -> std::io::Result<bool> {
    crate::marketplace::discard_supplied_receipt(staging)?;
    dev_mode.mint_local_dev_receipt(staging, source, version)
}

/// Populate scratch first, then use the runtime's existing durable update
/// transaction. Startup recovery handles process death between tree renames.
fn prepare_local_package(
    state: &PluginRuntimeState,
    manifest: &serde_json::Value,
    stage_only: bool,
    seed: Option<crate::plugin_tree::BundleSeed<'_>>,
    populate: impl FnOnce(&Path) -> Result<()>,
) -> Result<Option<StagedDownloadPayload>> {
    let parent = &state.plugin_install_dir;
    std::fs::create_dir_all(parent)?;
    let staging = tempfile::Builder::new()
        .prefix(".cognia-plugin-staging-")
        .tempdir_in(parent)?;
    populate(staging.path())?;
    if stage_only {
        return Ok(Some(stage_local_tree_for_state(
            state,
            staging.path(),
            manifest,
        )?));
    }
    crate::marketplace::install_local_tree(state, staging.path(), manifest, seed)?;
    Ok(None)
}

/// Shared between the zip and directory install paths. Builds the runtime
/// snapshot and inserts the plugin row, so the two surfaces can never drift
/// on what counts as an "installed" record.
pub(crate) fn register_installed_plugin(
    plugin_state: &PluginRuntimeState,
    plugin_id: &str,
    manifest: &serde_json::Value,
    target_dir: &Path,
) {
    let version = manifest
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or("0.0.0")
        .to_string();
    let snapshot = PluginRuntimeSnapshot {
        plugin_id: plugin_id.to_string(),
        version,
        status: "installed".into(),
        last_error: None,
        loaded_at: Some(Utc::now().to_rfc3339()),
        install_path: target_dir.to_string_lossy().into_owned(),
    };
    plugin_state.plugins.write().insert(
        plugin_id.to_string(),
        PluginRecord {
            snapshot,
            runtime_state: serde_json::Value::Null,
        },
    );
}

/// Read `plugin.json` from the bundle and return (manifest, plugin_id).
fn read_manifest_from_zip(bytes: &[u8]) -> Result<(serde_json::Value, String)> {
    let reader = std::io::Cursor::new(bytes);
    let mut archive = zip::ZipArchive::new(reader)?;
    let mut entry = archive
        .by_name("plugin.json")
        .map_err(|e| PackageError::Invalid(format!("plugin.json not found in bundle: {e}")))?;
    let mut buf = String::new();
    entry.read_to_string(&mut buf)?;
    read_manifest_from_bytes(buf.as_bytes())
}

/// Parse a raw `plugin.json` byte buffer into (manifest, plugin_id). Shared
/// by the zip-based install (after the entry is extracted) and the
/// directory-based install (which reads `plugin.json` straight off disk).
fn read_manifest_from_bytes(bytes: &[u8]) -> Result<(serde_json::Value, String)> {
    let parsed: serde_json::Value = serde_json::from_slice(bytes)?;
    let id = parsed
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| PackageError::Invalid("plugin.json missing `id`".into()))?
        .to_string();
    if id.trim().is_empty() {
        return Err(PackageError::Invalid("plugin.json `id` is empty".into()));
    }
    Ok((parsed, id))
}

/// Copy regular files in a picked local directory. Unlike marketplace staging,
/// local import skips symbolic links instead of rejecting the whole source.
fn copy_dir_recursive(src: &Path, dst: &Path) -> std::io::Result<()> {
    if !dst.exists() {
        std::fs::create_dir_all(dst)?;
    }
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let entry_path = entry.path();
        let file_name = entry.file_name();
        let target = dst.join(&file_name);
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            copy_dir_recursive(&entry_path, &target)?;
        } else if file_type.is_file() {
            std::fs::copy(&entry_path, &target)?;
        }
        // Symlinks deliberately skipped — we don't want a "Load unpacked"
        // affordance to walk out of the source tree via a stale link.
    }
    Ok(())
}

/// Extract all regular entries of `bytes` into `target_dir`.
/// Unsafe names and symbolic-link entries reject the whole archive.
fn extract_zip_into(bytes: &[u8], target_dir: &Path) -> Result<()> {
    let reader = std::io::Cursor::new(bytes);
    let mut archive = zip::ZipArchive::new(reader)?;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        let entry_name = entry.name()?;
        let entry_path = entry
            .enclosed_name()
            .ok_or_else(|| PackageError::Invalid(format!("unsafe zip entry path: {}", entry_name)))?
            .to_path_buf();
        if entry
            .unix_mode()
            .is_some_and(|mode| mode & 0o170000 == 0o120000)
        {
            return Err(PackageError::Invalid(format!(
                "symbolic-link zip entries are not allowed: {}",
                entry_name
            )));
        }
        let dest = target_dir.join(&entry_path);
        if entry.is_dir() {
            std::fs::create_dir_all(&dest)?;
            continue;
        }
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut out = std::fs::File::create(&dest)?;
        std::io::copy(&mut entry, &mut out)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    #[test]
    fn preview_reads_a_dropped_file_without_installing_or_requiring_an_id() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("draft.json");
        let path = file.to_str().unwrap();
        assert_eq!(
            preview_manifest(path).unwrap_err(),
            format!("source directory not found at {path}")
        );
        std::fs::write(&file, r#"{"name":"draft"}"#).unwrap();
        assert_eq!(preview_manifest(path).unwrap(), json!({"name":"draft"}));
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
    }

    fn make_test_bundle(manifest: &str, files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut buf = Vec::new();
        {
            let cursor = std::io::Cursor::new(&mut buf);
            let mut w = zip::ZipWriter::new(cursor);
            let opts: zip::write::SimpleFileOptions = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            w.start_file("plugin.json", opts).unwrap();
            w.write_all(manifest.as_bytes()).unwrap();
            for (name, bytes) in files {
                w.start_file(*name, opts).unwrap();
                w.write_all(bytes).unwrap();
            }
            w.finish().unwrap();
        }
        buf
    }

    #[test]
    fn read_manifest_from_zip_extracts_id() {
        let bundle = make_test_bundle(
            r#"{"id":"hello","name":"H","version":"0.1.0","type":"frontend"}"#,
            &[("dist/index.js", b"x")],
        );
        let (m, id) = read_manifest_from_zip(&bundle).unwrap();
        assert_eq!(id, "hello");
        assert_eq!(m["name"], serde_json::Value::String("H".into()));
    }

    #[test]
    fn read_manifest_from_zip_errors_when_missing() {
        // bundle with no plugin.json
        let mut buf = Vec::new();
        {
            let cursor = std::io::Cursor::new(&mut buf);
            let mut w = zip::ZipWriter::new(cursor);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file::<_, ()>("other.txt", opts).unwrap();
            w.write_all(b"x").unwrap();
            w.finish().unwrap();
        }
        let err = read_manifest_from_zip(&buf).unwrap_err();
        assert!(err.to_string().contains("plugin.json"));
    }

    #[test]
    fn read_manifest_from_zip_errors_when_id_missing() {
        let bundle = make_test_bundle(r#"{"name":"H","version":"0.1.0"}"#, &[]);
        let err = read_manifest_from_zip(&bundle).unwrap_err();
        assert!(err.to_string().contains("missing `id`"));
    }

    #[test]
    fn extract_zip_into_writes_all_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let bundle = make_test_bundle(
            r#"{"id":"x","version":"0.1.0"}"#,
            &[
                ("dist/index.js", b"console.log(1)"),
                ("README.md", b"hi"),
                ("assets/说明.txt", b"notes"),
            ],
        );
        extract_zip_into(&bundle, tmp.path()).unwrap();
        assert!(tmp.path().join("plugin.json").exists());
        assert!(tmp.path().join("dist/index.js").exists());
        assert!(tmp.path().join("README.md").exists());
        assert_eq!(
            std::fs::read(tmp.path().join("assets/说明.txt")).unwrap(),
            b"notes"
        );
        let content = std::fs::read_to_string(tmp.path().join("dist/index.js")).unwrap();
        assert!(content.contains("console.log"));
    }

    #[test]
    fn atomic_directory_replace_preserves_existing_install_on_population_failure() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("demo");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("old.txt"), "old").unwrap();

        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        let result = prepare_local_package(&state, &json!({"id":"demo"}), false, None, |staging| {
            std::fs::write(staging.join("partial.txt"), "partial")?;
            Err(PackageError::Invalid("rejected archive".into()))
        });

        assert!(result.is_err());
        assert_eq!(
            std::fs::read_to_string(target.join("old.txt")).unwrap(),
            "old"
        );
        assert!(!target.join("partial.txt").exists());
    }

    fn embedded(path: &str, bytes: &[u8]) -> crate::plugin_tree::EmbeddedPluginFile {
        use base64::Engine as _;
        serde_json::from_value(serde_json::json!({
            "path": path,
            "base64": base64::engine::general_purpose::STANDARD.encode(bytes),
        }))
        .unwrap()
    }

    #[test]
    fn stage_embedded_files_installs_only_the_reviewed_plugin_id() {
        let manifest = br#"{"id":"notes","name":"Notes","version":"1.0.0"}"#;
        let files = vec![
            embedded("plugin.json", manifest),
            embedded("dist/a.js", b"x"),
        ];
        let staged = stage_embedded_files(&files, "notes").unwrap();
        assert!(staged.path().join("dist/a.js").is_file());

        // A tree whose manifest is another plugin cannot replace that plugin.
        let error = stage_embedded_files(&files, "other").unwrap_err();
        assert!(
            matches!(error, PackageError::IdMismatch { .. }),
            "{error:#}"
        );
        assert!(stage_embedded_files(&files, " ").is_err());
        // Path checks run first: nothing outside staging, no case twins.
        let twin = vec![
            embedded("plugin.json", manifest),
            embedded("PLUGIN.JSON", manifest),
        ];
        assert!(stage_embedded_files(&twin, "notes").is_err());
        let escape = vec![embedded("plugin.json", manifest), embedded("../x", b"x")];
        assert!(stage_embedded_files(&escape, "notes").is_err());
    }

    #[test]
    fn read_manifest_from_bytes_round_trips_a_plain_plugin_json() {
        let bytes = br#"{"id":"loose","name":"Loose","version":"0.2.0","type":"frontend"}"#;
        let (m, id) = read_manifest_from_bytes(bytes).unwrap();
        assert_eq!(id, "loose");
        assert_eq!(m["version"], serde_json::Value::String("0.2.0".into()));
    }

    #[test]
    fn read_manifest_from_bytes_rejects_empty_id() {
        let err =
            read_manifest_from_bytes(br#"{"id":"","name":"X","version":"0.1.0"}"#).unwrap_err();
        assert!(err.to_string().contains("empty"));
    }

    #[test]
    fn reviewed_manifest_comparison_ignores_number_spelling_only() {
        let reviewed = json!({"id": "a", "version": "1.0.0", "weight": 1, "tags": ["x"]});
        let staged: serde_json::Value =
            serde_json::from_str(r#"{"tags":["x"],"weight":1.0,"version":"1.0.0","id":"a"}"#)
                .unwrap();
        assert!(same_manifest_value(&reviewed, &staged));
        let widened = json!({"id": "a", "version": "1.0.0", "weight": 1, "tags": ["x"],
            "permissions": ["network:fetch"]});
        assert!(!same_manifest_value(&reviewed, &widened));
        assert!(!same_manifest_value(
            &reviewed,
            &json!({"id": "a", "version": "1.0.1", "weight": 1, "tags": ["x"]})
        ));
    }

    #[test]
    fn expected_plugin_id_rejects_a_different_installed_artifact() {
        let error =
            validate_expected_plugin_id(Some("expected.plugin"), "actual.plugin").unwrap_err();
        assert!(matches!(error, PackageError::IdMismatch { .. }));
        assert!(error.to_string().contains("expected.plugin"));
        assert!(error.to_string().contains("actual.plugin"));
    }

    #[test]
    fn installed_tree_revision_is_stable_and_changes_with_content() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("dist")).unwrap();
        std::fs::write(tmp.path().join("plugin.json"), br#"{"id":"demo.plugin"}"#).unwrap();
        std::fs::write(tmp.path().join("dist/index.js"), b"one").unwrap();

        let first = installed_tree_revision(tmp.path()).unwrap();
        let second = installed_tree_revision(tmp.path()).unwrap();
        assert_eq!(first, second);
        assert!(first.starts_with("sha256:"));

        std::fs::write(tmp.path().join("dist/index.js"), b"two").unwrap();
        let changed = installed_tree_revision(tmp.path()).unwrap();
        assert_ne!(first, changed);
    }

    #[test]
    fn a_directory_install_drops_the_folder_receipt_and_mints_local_dev_only_when_registered() {
        use crate::managed_ide_dev::LOCAL_DEV_VERIFICATION;
        let dev_mode = DevModeState::default();
        let workspace = tempfile::tempdir().unwrap();
        let source = workspace.path().join("acme");
        std::fs::create_dir_all(&source).unwrap();
        let staging = tempfile::tempdir().unwrap();
        let receipt = staging.path().join(".cognia-verification.json");
        std::fs::write(
            &receipt,
            r#"{"verifiedVia":"signature","version":"1","verifiedAt":"x"}"#,
        )
        .unwrap();

        // Dev Mode off (the default): the folder's own receipt is dropped and
        // nothing replaces it.
        assert!(
            !receipt_for_directory_install(&dev_mode, staging.path(), &source, "1.0.0").unwrap()
        );
        assert!(!receipt.exists());

        dev_mode.set_enabled(true);
        dev_mode.register_dev_path(workspace.path()).unwrap();
        let minted = receipt_for_directory_install(&dev_mode, staging.path(), &source, "1.0.0");
        dev_mode.set_enabled(false);
        assert!(minted.unwrap());
        let written: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&receipt).unwrap()).unwrap();
        assert_eq!(written["verifiedVia"], LOCAL_DEV_VERIFICATION);
    }

    #[test]
    fn copy_dir_recursive_copies_nested_layout() {
        let src = tempfile::tempdir().unwrap();
        let dst = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(src.path().join("nested")).unwrap();
        std::fs::write(
            src.path().join("plugin.json"),
            r#"{"id":"x","version":"0.1.0"}"#,
        )
        .unwrap();
        std::fs::write(src.path().join("nested").join("inner.js"), b"hi").unwrap();

        copy_dir_recursive(src.path(), dst.path()).unwrap();

        assert!(dst.path().join("plugin.json").exists());
        assert!(dst.path().join("nested").join("inner.js").exists());
        assert_eq!(
            std::fs::read(dst.path().join("nested").join("inner.js")).unwrap(),
            b"hi"
        );
    }

    #[test]
    fn extract_zip_into_rejects_path_traversal_entries() {
        // A traversal entry rejects the whole archive.
        let mut buf = Vec::new();
        {
            let cursor = std::io::Cursor::new(&mut buf);
            let mut w = zip::ZipWriter::new(cursor);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file::<_, ()>("../escape.txt", opts).unwrap();
            w.write_all(b"pwned").unwrap();
            w.start_file::<_, ()>("legit.txt", opts).unwrap();
            w.write_all(b"safe").unwrap();
            w.finish().unwrap();
        }
        let root = tempfile::tempdir().unwrap();
        let tmp = tempfile::tempdir_in(root.path()).unwrap();
        let error = extract_zip_into(&buf, tmp.path()).unwrap_err();
        assert!(error.to_string().contains("unsafe zip entry path"));
        // ../escape.txt would have ended up at the parent of tmp.path() —
        // confirm it didn't.
        let parent_escape = tmp.path().parent().unwrap().join("escape.txt");
        assert!(
            !parent_escape.exists(),
            "zip-slip should be blocked but {} exists",
            parent_escape.display()
        );
    }

    #[test]
    fn extract_zip_into_rejects_symlink_entries() {
        let mut buf = Vec::new();
        {
            let cursor = std::io::Cursor::new(&mut buf);
            let mut writer = zip::ZipWriter::new(cursor);
            writer
                .add_symlink(
                    "link.js",
                    "../../outside.js",
                    zip::write::SimpleFileOptions::default(),
                )
                .unwrap();
            writer.finish().unwrap();
        }
        let tmp = tempfile::tempdir().unwrap();
        let error = extract_zip_into(&buf, tmp.path()).unwrap_err();
        assert!(error.to_string().contains("symbolic-link"));
        assert!(!tmp.path().join("link.js").exists());
    }

    #[test]
    fn directory_install_checks_the_reviewed_manifest_before_replacing_an_existing_plugin() {
        let root = tempfile::tempdir().unwrap();
        let state = PluginRuntimeState::new(root.path().join("installed"));
        let source = root.path().join("source");
        std::fs::create_dir_all(&source).unwrap();
        let source_dir = source.to_str().unwrap();
        let manifest =
            json!({"id":"demo.plugin","version":"1.0.0","type":"frontend","main":"index.js"});
        let expected = DirectoryExpectation {
            plugin_id: Some("demo.plugin"),
            manifest: Some(&manifest),
            files: None,
            installed_version: None,
        };
        std::fs::write(source.join("plugin.json"), manifest.to_string()).unwrap();
        std::fs::write(source.join("index.js"), b"old").unwrap();
        let installed =
            install_from_directory_blocking(&state, source_dir, expected, &BTreeMap::new(), false)
                .unwrap();
        assert_eq!(installed.plugin_id, "demo.plugin");
        assert!(installed.staged.is_none());
        let mut changed = manifest.clone();
        changed["version"] = json!("2.0.0");
        std::fs::write(source.join("plugin.json"), changed.to_string()).unwrap();
        std::fs::write(source.join("index.js"), b"new").unwrap();
        let result =
            install_from_directory_blocking(&state, source_dir, expected, &BTreeMap::new(), false);
        assert!(
            matches!(result, Err(PackageError::Invalid(reason)) if reason.contains("changed after it was reviewed"))
        );
        let live = state.plugin_dir("demo.plugin");
        assert_eq!(std::fs::read(live.join("index.js")).unwrap(), b"old");
        assert_eq!(
            state.plugins.read()["demo.plugin"].snapshot.version,
            "1.0.0"
        );
        let (version, kind, revision) = artifact_metadata(&live, "demo.plugin").unwrap();
        assert_eq!(version, "1.0.0");
        assert_eq!(kind, "frontend");
        assert_eq!(revision, installed_tree_revision(&live).unwrap());
    }

    #[test]
    fn staging_a_bundle_keeps_the_runtime_unmodified_until_commit() {
        let root = tempfile::tempdir().unwrap();
        let state = PluginRuntimeState::new(root.path().join("installed"));
        let bundle = root.path().join("demo.zip");
        let bytes = make_test_bundle(
            r#"{"id":"demo.plugin","version":"1.0.0","type":"frontend","main":"index.js"}"#,
            &[("index.js", b"export default {};")],
        );
        std::fs::write(&bundle, bytes).unwrap();
        let path = bundle.to_str().unwrap();
        let error = install_bundle_blocking(&state, path, Some("other.plugin"), true);
        assert!(matches!(error, Err(PackageError::IdMismatch { .. })));
        let staged = install_bundle_blocking(&state, path, Some("demo.plugin"), true)
            .unwrap()
            .staged
            .unwrap();
        assert!(Path::new(&staged.staged_path).join("index.js").is_file());
        assert!(!state.plugin_dir("demo.plugin").exists());
        assert!(state.plugins.read().is_empty());
        crate::marketplace::discard_staged_update_for_state(
            &state,
            "demo.plugin",
            &staged.transaction_id,
        )
        .unwrap();
        assert!(!Path::new(&staged.staged_path).exists());
    }
}
