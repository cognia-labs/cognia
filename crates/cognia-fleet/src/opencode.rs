//! OpenCode integration for the fleet monitor.
//!
//! The Fleet supports OpenCode 2 only (ADR-0040, 2026-11-24 amendment, D17).
//! OpenCode 2 auto-loads a plugin file from `<config>/plugins/`, where
//! `<config>` is `$OPENCODE_CONFIG_DIR`, `$XDG_CONFIG_HOME/opencode` or
//! `~/.config/opencode` on every OS (`cognia_agents::paths`, the one
//! resolver). The plugin (`assets/opencode-fleet-plugin.js`) is a default
//! export `{ id, setup(ctx) }` on the `@opencode/plugin` promise API, which:
//!   - forwards session activity from OpenCode's event stream to the fleet
//!     `/api/fleet/hook` endpoint (`session-active` / `session-idle`),
//!   - asks the island about each `permission.asked` request (a
//!     `PermissionRequest` long-poll) and answers through `ctx.permission`,
//!   - reports OpenCode forms (its questions) as waiting for input, since the
//!     plugin API has no call that answers one, and
//!   - consumes the durable command outbox for prompts and interrupts,
//!     delivering each prompt under the stable message id the outbox minted.
//!
//! It reaches the monitor over HTTPS and trusts the listener's self-signed
//! certificate explicitly (`caPath` in `agent-monitor.json`). Installation
//! refuses anything but OpenCode 2, since an OpenCode 1 server never runs
//! this plugin shape.

use std::io::Write as _;
use std::path::{Path, PathBuf};

use super::install::MANAGED_MARKER;

/// Bump for wire changes and fixes existing installations must pick up.
///
/// The marker alone is what `classify` used to read, so a plugin written by an
/// older build stayed `Installed` forever and kept calling a URL that no longer
/// exists. It cannot be the marker itself: that string is shared with the
/// Claude hook script and the Codex config, and bumping it would mark those
/// stale for a change that has nothing to do with them.
const OPENCODE_PLUGIN_CONTRACT: &str =
    "cognia-opencode-contract v5 (OpenCode 2 plugin API, leased message ids, explicit CA, bounded waits, form replies)";

/// The plugin, with `{{MARKER}}`, `{{CONTRACT}}` and the `ENV_KEYS` array
/// left for [`opencode_plugin_source`] to fill in.
const PLUGIN_TEMPLATE: &str = include_str!("../assets/opencode-fleet-plugin.js");

/// The plugin file name, in every directory OpenCode has loaded it from.
const PLUGIN_FILE: &str = "cognia-fleet.js";

/// Why an install was refused: the version the probe read is not OpenCode 2,
/// or there was none to read. The renderer maps these codes to its own text.
pub const VERSION_UNKNOWN: &str = "opencode-version-unknown";
pub const VERSION_UNSUPPORTED_PREFIX: &str = "opencode-version-unsupported:";

/// OpenCode's global config directory, from the one resolver.
fn opencode_config_root() -> Option<PathBuf> {
    let dir = cognia_agents::paths::vendor_roots().opencode_config_dir;
    (!dir.is_empty()).then(|| PathBuf::from(dir))
}

/// `<config>/plugins/cognia-fleet.js`, the directory OpenCode 2 auto-loads.
fn opencode_plugin_path_at(root: &Path) -> PathBuf {
    root.join("plugins").join(PLUGIN_FILE)
}

/// Where earlier builds wrote the plugin: the singular `plugin/` directory,
/// and the platform config directory (`~/Library/Application Support/opencode`
/// on macOS, `%APPDATA%\opencode` on Windows) that OpenCode 2 never reads.
fn legacy_plugin_paths(root: &Path, platform_config: Option<&Path>) -> Vec<PathBuf> {
    let mut paths = vec![root.join("plugin").join(PLUGIN_FILE)];
    if let Some(platform) = platform_config {
        let legacy_root = platform.join("opencode");
        if legacy_root != root {
            paths.push(legacy_root.join("plugin").join(PLUGIN_FILE));
            paths.push(legacy_root.join("plugins").join(PLUGIN_FILE));
        }
    }
    paths
}

pub fn opencode_plugin_path() -> Option<PathBuf> {
    opencode_config_root().map(|root| opencode_plugin_path_at(&root))
}

/// The plugin source with this build's marker, contract and env whitelist.
pub fn opencode_plugin_source() -> String {
    PLUGIN_TEMPLATE
        .replace("{{MARKER}}", MANAGED_MARKER)
        .replace("{{CONTRACT}}", OPENCODE_PLUGIN_CONTRACT)
        .replace("/* {{ENV_KEYS}} */ []", &env_keys_js())
}

/// Render the captured-env whitelist as a JS array literal (single source of
/// truth shared with the classifier via `terminal::CAPTURED_ENV_VARS`).
fn env_keys_js() -> String {
    let items = super::terminal::CAPTURED_ENV_VARS
        .iter()
        .map(|k| format!("\"{k}\""))
        .collect::<Vec<_>>()
        .join(", ");
    format!("[{items}]")
}

/// The first `MAJOR.MINOR.PATCH` in a version probe's output, as the
/// catalog's `semver-anywhere` parser reads it (`opencode --version` prints
/// `opencode v2.0.5`).
fn semver_anywhere(text: &str) -> Option<(u64, String)> {
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if !bytes[i].is_ascii_digit() || (i > 0 && bytes[i - 1].is_ascii_digit()) {
            i += 1;
            continue;
        }
        let rest = &text[i..];
        let end = rest
            .find(|c: char| !(c.is_ascii_digit() || c == '.'))
            .unwrap_or(rest.len());
        let parts: Vec<&str> = rest[..end].split('.').collect();
        if parts.len() >= 3 && parts[..3].iter().all(|part| !part.is_empty()) {
            let major = parts[0].parse().ok()?;
            return Some((major, parts[..3].join(".")));
        }
        i += end.max(1);
    }
    None
}

/// Accept only OpenCode 2. `version` is what the version probe printed.
fn require_opencode_2(version: Option<&str>) -> Result<(), String> {
    match version.and_then(semver_anywhere) {
        Some((2, _)) => Ok(()),
        Some((_, found)) => Err(format!("{VERSION_UNSUPPORTED_PREFIX}{found}")),
        None => Err(VERSION_UNKNOWN.to_string()),
    }
}

/// Install state of the OpenCode plugin.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum OpencodeStatus {
    Installed,
    /// Present but the marker differs (older version / user-edited), or only
    /// an earlier build's copy is left in a directory OpenCode 2 never loads.
    Stale,
    NotInstalled,
    /// No OpenCode config directory: OpenCode isn't installed.
    Unavailable,
}

/// Whether `path` holds a plugin this app wrote.
fn is_managed(path: &Path) -> bool {
    std::fs::read_to_string(path).is_ok_and(|contents| contents.contains(MANAGED_MARKER))
}

fn classify(root: &Path, legacy: &[PathBuf]) -> OpencodeStatus {
    if !root.exists() {
        return OpencodeStatus::Unavailable;
    }
    match std::fs::read_to_string(opencode_plugin_path_at(root)) {
        // An older managed plugin reads as Stale so Settings offers a reinstall.
        Ok(contents)
            if contents.contains(MANAGED_MARKER) && contents.contains(OPENCODE_PLUGIN_CONTRACT) =>
        {
            OpencodeStatus::Installed
        }
        Ok(_) => OpencodeStatus::Stale,
        Err(_) if legacy.iter().any(|path| is_managed(path)) => OpencodeStatus::Stale,
        Err(_) => OpencodeStatus::NotInstalled,
    }
}

/// Remove every copy an earlier build left behind. Only files carrying the
/// managed marker go; anything else at those paths is the user's.
fn remove_legacy(legacy: &[PathBuf]) {
    for path in legacy {
        if is_managed(path) {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn write_plugin(root: &Path, legacy: &[PathBuf]) -> Result<PathBuf, String> {
    let path = opencode_plugin_path_at(root);
    let dir = path.parent().ok_or("bad plugin path")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    // A file at our path that this app did not write is the user's.
    if path.exists() && !is_managed(&path) {
        return Err(format!(
            "{} exists and was not written by Cognia",
            path.display()
        ));
    }
    let tmp = path.with_extension("js.tmp");
    {
        let mut f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        f.write_all(opencode_plugin_source().as_bytes())
            .map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    remove_legacy(legacy);
    Ok(path)
}

fn remove_plugin(root: &Path, legacy: &[PathBuf]) {
    let path = opencode_plugin_path_at(root);
    if is_managed(&path) {
        let _ = std::fs::remove_file(&path);
    }
    remove_legacy(legacy);
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpencodeIntegrationStatus {
    pub status: OpencodeStatus,
    pub plugin_path: Option<String>,
}

fn legacy_for(root: &Path) -> Vec<PathBuf> {
    legacy_plugin_paths(root, dirs::config_dir().as_deref())
}

fn status_dto() -> OpencodeIntegrationStatus {
    let root = opencode_config_root();
    OpencodeIntegrationStatus {
        status: root
            .as_deref()
            .map(|root| classify(root, &legacy_for(root)))
            .unwrap_or(OpencodeStatus::Unavailable),
        plugin_path: opencode_plugin_path().map(|p| p.to_string_lossy().into_owned()),
    }
}

/// Write the OpenCode plugin. `version` is what the OpenCode version probe
/// printed (`external_agent_probe_runtime_version`); anything but OpenCode 2
/// is refused with a [`VERSION_UNKNOWN`] / [`VERSION_UNSUPPORTED_PREFIX`]
/// code. Requires OpenCode's config directory to exist.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn fleet_opencode_install(
    version: Option<String>,
) -> Result<OpencodeIntegrationStatus, String> {
    require_opencode_2(version.as_deref())?;
    let root = opencode_config_root().ok_or("no home directory")?;
    if !root.exists() {
        return Err(format!(
            "OpenCode is not installed ({} missing)",
            root.display()
        ));
    }
    write_plugin(&root, &legacy_for(&root))?;
    Ok(status_dto())
}

/// Remove the OpenCode plugin, and any copy an earlier build left.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn fleet_opencode_uninstall() -> Result<OpencodeIntegrationStatus, String> {
    if let Some(root) = opencode_config_root() {
        remove_plugin(&root, &legacy_for(&root));
    }
    Ok(status_dto())
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn fleet_opencode_status() -> Result<OpencodeIntegrationStatus, String> {
    Ok(status_dto())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plugin_source_is_an_opencode_2_plugin_on_the_fleet_contract() {
        let src = opencode_plugin_source();
        assert!(src.contains(MANAGED_MARKER));
        // The stamp `classify` reads. Without it in the emitted source, every
        // freshly written plugin would immediately read back as Stale.
        assert!(src.contains(OPENCODE_PLUGIN_CONTRACT));
        assert!(!src.contains("{{"), "every placeholder is filled");
        assert!(src.contains(&env_keys_js()));
        // OpenCode 2's plugin module shape (`PluginModule` decodes a default
        // export with an id and a setup function).
        assert!(src.contains("const fleetPlugin = {"));
        assert!(src.contains("export default fleetPlugin"));
        assert!(src.contains("id: \"cognia.fleet\""));
        assert!(src.contains("setup: async (ctx) =>"));
        assert!(!src.contains("@opencode-ai/sdk"), "no V1 SDK import");
        // OpenCode 2's event stream and APIs.
        for needle in [
            "ctx.event.subscribe({ signal: stop.signal })",
            "\"session.execution.started\"",
            "\"session.tool.input.started\"",
            "\"session.execution.succeeded\"",
            "\"permission.asked\"",
            "\"permission.replied\"",
            "\"form.created\"",
            "ctx.permission.reply(",
            "ctx.session.form.reply(",
            "ctx.session.form.cancel(",
            "ctx.session.prompt(",
            "ctx.session.interrupt(",
            "id: command.messageId",
            "generation: command.leaseGeneration",
            "Session.PromptConflictError",
        ] {
            assert!(src.contains(needle), "missing {needle}");
        }
        // The Fleet wire contract.
        for needle in [
            "/api/fleet/hook",
            "/api/fleet/opencode/commands",
            "/api/fleet/opencode/commands/ack",
            "/api/fleet/opencode/commands/nack",
            "\"session-active\"",
            "\"session-idle\"",
            "\"PermissionRequest\"",
            "\"Capabilities\"",
            "\"Notification\"",
            "answersQuestions: formReply",
        ] {
            assert!(src.contains(needle), "missing {needle}");
        }
        assert!(
            !src.contains("/api/v1/"),
            "runtime paths on this listener are unversioned"
        );
        // The listener's certificate is trusted explicitly, never skipped.
        assert!(src.contains("tls: { ca: cfg.ca }"));
        assert!(src.contains("cfg.caPath"));
        assert!(!src.contains("rejectUnauthorized"));
    }

    #[test]
    fn env_keys_js_is_a_js_array_of_captured_vars() {
        let js = env_keys_js();
        assert!(js.starts_with('[') && js.ends_with(']'));
        assert!(js.contains("\"TERM_PROGRAM\""));
        assert!(js.contains("\"VSCODE_PID\""));
    }

    #[test]
    fn only_opencode_2_installs() {
        assert_eq!(require_opencode_2(Some("opencode v2.0.5\n")), Ok(()));
        assert_eq!(require_opencode_2(Some("2.14.0")), Ok(()));
        assert_eq!(
            require_opencode_2(Some("1.19.6")),
            Err(format!("{VERSION_UNSUPPORTED_PREFIX}1.19.6"))
        );
        assert_eq!(
            require_opencode_2(Some("opencode 3.0.0-beta.1")),
            Err(format!("{VERSION_UNSUPPORTED_PREFIX}3.0.0"))
        );
        assert_eq!(
            require_opencode_2(Some("command not found")),
            Err(VERSION_UNKNOWN.to_string())
        );
        assert_eq!(require_opencode_2(None), Err(VERSION_UNKNOWN.to_string()));
        assert_eq!(semver_anywhere("v10.2"), None);
        assert_eq!(
            semver_anywhere("build 7, version 2.0.5."),
            Some((2, "2.0.5".to_string()))
        );
    }

    #[test]
    fn classify_and_write_round_trip() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("opencode");
        let legacy = legacy_plugin_paths(&root, None);

        // No OpenCode config dir → Unavailable.
        assert_eq!(classify(&root, &legacy), OpencodeStatus::Unavailable);

        // Root exists, no plugin → NotInstalled.
        std::fs::create_dir_all(&root).unwrap();
        assert_eq!(classify(&root, &legacy), OpencodeStatus::NotInstalled);

        // Write → Installed, under `plugins/` (the directory OpenCode 2 loads).
        let path = write_plugin(&root, &legacy).unwrap();
        assert_eq!(path, root.join("plugins").join("cognia-fleet.js"));
        assert_eq!(classify(&root, &legacy), OpencodeStatus::Installed);

        // The old plugin lacked form replies.
        let previous = opencode_plugin_source().replace(
            OPENCODE_PLUGIN_CONTRACT,
            "cognia-opencode-contract v4 (OpenCode 2 plugin API, leased message ids, explicit CA, bounded waits)",
        );
        std::fs::write(&path, previous).unwrap();
        assert_eq!(classify(&root, &legacy), OpencodeStatus::Stale);

        // An older contract → Stale.
        std::fs::write(&path, format!("// {MANAGED_MARKER}\nexport default {{}}\n")).unwrap();
        assert_eq!(classify(&root, &legacy), OpencodeStatus::Stale);

        // Remove → NotInstalled.
        remove_plugin(&root, &legacy);
        assert!(!path.exists());
        assert_eq!(classify(&root, &legacy), OpencodeStatus::NotInstalled);
    }

    #[test]
    fn a_file_the_user_wrote_is_never_replaced_or_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("opencode");
        let path = opencode_plugin_path_at(&root);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, "export default { id: \"mine\", setup() {} }\n").unwrap();
        assert!(write_plugin(&root, &[]).is_err());
        remove_plugin(&root, &[]);
        assert!(path.exists());
        assert_eq!(classify(&root, &[]), OpencodeStatus::Stale);
    }

    #[test]
    fn installing_removes_earlier_builds_copies_but_not_the_users() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("xdg").join("opencode");
        let platform = tmp.path().join("Application Support");
        let legacy = legacy_plugin_paths(&root, Some(&platform));
        assert_eq!(
            legacy,
            vec![
                root.join("plugin").join("cognia-fleet.js"),
                platform
                    .join("opencode")
                    .join("plugin")
                    .join("cognia-fleet.js"),
                platform
                    .join("opencode")
                    .join("plugins")
                    .join("cognia-fleet.js"),
            ]
        );
        std::fs::create_dir_all(&root).unwrap();
        for path in &legacy[..2] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, format!("// {MANAGED_MARKER}\n")).unwrap();
        }
        std::fs::create_dir_all(legacy[2].parent().unwrap()).unwrap();
        std::fs::write(&legacy[2], "// the user's own file\n").unwrap();

        // Only an earlier build's copy: reads as Stale, offering a reinstall.
        assert_eq!(classify(&root, &legacy), OpencodeStatus::Stale);
        write_plugin(&root, &legacy).unwrap();
        assert!(!legacy[0].exists());
        assert!(!legacy[1].exists());
        assert!(legacy[2].exists());
        assert_eq!(classify(&root, &legacy), OpencodeStatus::Installed);

        // A platform dir equal to the XDG root adds nothing twice.
        assert_eq!(
            legacy_plugin_paths(&root, root.parent()),
            vec![root.join("plugin").join("cognia-fleet.js")]
        );
    }
}
