//! ADR-0067 Tier C facade — the OpenCode history reader moved to
//! [`cognia_agent_state::session_import`]; only the Tauri command shell stays
//! here, matching the `recovery` / `proxy_config` / `keyring_secrets` pattern.
//!
//! Keeping the shell app-side is what lets `cognia-agent-state` stay tauri-free
//! for `cognia-server` and for the ACP session registry that Batch 4
//! will path-dep onto it.

use cognia_agent_state::session_import::{SessionHistoryFsOperation, SessionHistoryFsResult};
use serde_json::Value;
use std::path::{Path, PathBuf};
use tauri::Manager as _;

/// Native-owned history locations, mirroring the registered desktop adapters.
/// No broad vendor config root is granted; OpenCode uses its SQLite reader and
/// Aider is picker-only. Keep this separate from the writable workspace scope.
fn history_read_roots(
    home: Option<&Path>,
    roots: &crate::agents::paths::VendorRoots,
) -> Vec<PathBuf> {
    let base = |value: &str, fallback: &str| {
        if value.is_empty() {
            home.map(|home| home.join(fallback))
        } else {
            Some(PathBuf::from(value))
        }
    };
    let mut result = Vec::new();
    for (root, children) in [
        (
            base(&roots.claude_config_dir, ".claude"),
            &["projects", "teams", "tasks"][..],
        ),
        (
            base(&roots.codex_home, ".codex"),
            &["sessions", "archived_sessions"][..],
        ),
        (base(&roots.gemini_dir, ".gemini"), &["tmp"][..]),
        (base(&roots.continue_dir, ".continue"), &["sessions"][..]),
        (
            base(&roots.cursor_dir, ".cursor"),
            &["chats", "subagents"][..],
        ),
    ] {
        if let Some(root) = root {
            result.extend(children.iter().map(|child| root.join(child)));
        }
    }
    if !roots.pi_session_dir.is_empty() {
        result.push(PathBuf::from(&roots.pi_session_dir));
    } else if let Some(root) = base(&roots.pi_agent_dir, ".pi/agent") {
        result.push(root.join("sessions"));
    }
    if let Some(agent_dir) = base(&roots.pi_agent_dir, ".pi/agent") {
        // This one file, not the directory: `auth.json` is beside it. The scan
        // reads the user's `sessionDir` from it, and may follow it only to the
        // directory found here.
        result.push(agent_dir.join("settings.json"));
        result.extend(crate::agents::pi_sessions::configured_session_dir(
            &agent_dir,
        ));
    }
    if !roots.omp_session_dir.is_empty() {
        let omp_sessions = PathBuf::from(&roots.omp_session_dir);
        result.push(omp_sessions.clone());
        // Allow OMP's content-addressed image blob store alongside XDG/custom sessions,
        // without granting read access to `auth.json` or `config.yml`.
        if omp_sessions.file_name().and_then(|n| n.to_str()) == Some("sessions") {
            if let Some(parent) = omp_sessions.parent() {
                if parent.file_name().and_then(|n| n.to_str()) == Some("omp") {
                    result.push(parent.join("blobs"));
                } else if parent
                    .parent()
                    .and_then(|gp| gp.file_name())
                    .and_then(|n| n.to_str())
                    == Some("profiles")
                {
                    if let Some(omp_root) = parent.parent().and_then(|gp| gp.parent()) {
                        if omp_root.file_name().and_then(|n| n.to_str()) == Some("omp") {
                            result.push(omp_root.join("blobs"));
                        }
                    }
                }
            }
        }
    }
    if let Some(root) = base(&roots.omp_agent_dir, ".omp/agent") {
        // Keep legacy `<ompAgentDir>/sessions` and `<ompAgentDir>/blobs` readable
        // even when `$XDG_DATA_HOME` redirects `omp_session_dir`, unless
        // `$PI_CODING_AGENT_SESSION_DIR` explicitly pinned a shared session root.
        if roots.omp_session_dir.is_empty() || roots.omp_session_dir != roots.pi_session_dir {
            result.push(root.join("sessions"));
            result.push(root.join("blobs"));
        }
    }
    if let Some(home) = home {
        if roots.omp_session_dir.is_empty() || roots.omp_session_dir != roots.pi_session_dir {
            result.push(home.join(".local/share/omp/sessions"));
            result.push(home.join(".local/share/omp/blobs"));
            let agent_path = Path::new(&roots.omp_agent_dir);
            if agent_path.file_name().and_then(|n| n.to_str()) == Some("agent") {
                if let Some(profile_dir) = agent_path.parent() {
                    if profile_dir
                        .parent()
                        .and_then(|gp| gp.file_name())
                        .and_then(|n| n.to_str())
                        == Some("profiles")
                    {
                        if let Some(profile_name) = profile_dir.file_name() {
                            result.push(
                                home.join(".local/share/omp/profiles")
                                    .join(profile_name)
                                    .join("sessions"),
                            );
                        }
                    }
                }
            }
        }
        for relative in [
            ".cline/sessions",
            ".cline/data",
            ".copilot/session-state",
            ".local/share/goose/sessions",
            "Library/Application Support/Block/goose/sessions",
            ".qwen/sessions",
            ".qwen/tmp",
            ".qwen/projects",
            "Library/Application Support/Cursor/User/workspaceStorage",
            ".config/Cursor/User/workspaceStorage",
            "AppData/Roaming/Cursor/User/workspaceStorage",
            "Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev",
            ".config/Code/User/globalStorage/saoudrizwan.claude-dev",
            "AppData/Roaming/Code/User/globalStorage/saoudrizwan.claude-dev",
        ] {
            result.push(home.join(relative));
        }
    }
    result.retain(|root| root.is_absolute());
    result.sort();
    result.dedup();
    result
}

fn history_ui_allowed(label: &str, url: &tauri::Url, dev_url: Option<&tauri::Url>) -> bool {
    if label != "main" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let packaged = url.port().is_none()
        && ((url.scheme() == "tauri" && url.host_str() == Some("localhost"))
            || (matches!(url.scheme(), "http" | "https")
                && url.host_str() == Some("tauri.localhost")));
    let development = dev_url.is_some_and(|dev| {
        matches!(url.scheme(), "http" | "https")
            && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
            && url.origin() == dev.origin()
    });
    packaged || development
}

/// Scoped read-only history I/O. Deliberately local UI only: no companion RPC
/// registration and no plugin-fs global scope (which would also widen writes).
#[tauri::command]
pub async fn session_import_fs(
    webview: tauri::Webview,
    operation: SessionHistoryFsOperation,
    path: String,
) -> Result<SessionHistoryFsResult, String> {
    let url = webview.url().map_err(|error| error.to_string())?;
    let dev_url = if cfg!(debug_assertions) {
        webview.app_handle().config().build.dev_url.as_ref()
    } else {
        None
    };
    if !history_ui_allowed(webview.label(), &url, dev_url) {
        return Err("session history reads are restricted to the local main app view".into());
    }
    let roots = history_read_roots(
        dirs::home_dir().as_deref(),
        &crate::agents::paths::vendor_roots(),
    );
    tauri::async_runtime::spawn_blocking(move || {
        cognia_agent_state::session_import::session_history_fs(operation, Path::new(&path), &roots)
    })
    .await
    .map_err(|error| format!("history filesystem task failed: {error}"))?
}

/// Narrow directory-existence probe for native session resume working
/// directories. Deliberately local main UI only and metadata-only: never
/// grants file reads or directory listing, while allowing normal project repos
/// outside agent history roots to pass the pre-handshake `cwd` check.
#[tauri::command]
pub async fn session_resume_cwd_exists(
    webview: tauri::Webview,
    path: String,
) -> Result<bool, String> {
    let url = webview.url().map_err(|error| error.to_string())?;
    let dev_url = if cfg!(debug_assertions) {
        webview.app_handle().config().build.dev_url.as_ref()
    } else {
        None
    };
    if !history_ui_allowed(webview.label(), &url, dev_url) {
        return Err("working directory checks are restricted to the local main app view".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        cognia_agent_state::session_import::check_resume_cwd_exists(Path::new(&path))
    })
    .await
    .map_err(|error| format!("working directory check task failed: {error}"))?
}

/// Read every OpenCode session from the local SQLite store. A missing install
/// returns []; existing corrupt, unreadable or unsupported stores return errors.
#[tauri::command]
pub async fn opencode_sessions_read(home: String) -> Result<Vec<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        cognia_agent_state::session_import::read_opencode_sessions(home)
    })
    .await
    .map_err(|error| format!("opencode session reader task failed: {error}"))?
}

/// Lightweight OpenCode session summary scan skipping the `part` table.
#[tauri::command]
pub async fn opencode_sessions_list(home: String) -> Result<Vec<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        cognia_agent_state::session_import::read_opencode_session_summaries(home)
    })
    .await
    .map_err(|error| format!("opencode session summary task failed: {error}"))?
}

/// Targeted OpenCode session read for selected session IDs and their descendants.
#[tauri::command]
pub async fn opencode_sessions_read_by_ids(
    home: String,
    session_ids: Vec<String>,
) -> Result<Vec<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        cognia_agent_state::session_import::read_opencode_sessions_by_ids(home, session_ids)
    })
    .await
    .map_err(|error| format!("opencode targeted session reader task failed: {error}"))?
}

/// Read-only SQLite projection for Cursor, Cline, and Copilot CLI histories.
#[tauri::command]
pub fn external_agent_sessions_read(source: String, home: String) -> Result<Vec<Value>, String> {
    let actual_home =
        dirs::home_dir().ok_or_else(|| "user home directory unavailable".to_string())?;
    if std::path::Path::new(&home) != actual_home {
        return Err("external session store root must match the current user home".into());
    }
    cognia_agent_state::session_import::read_external_agent_sessions(source, home)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_roots_match_history_only_and_honor_relocation_without_globs() {
        use crate::agents::paths::{vendor_roots_from, RootEnv};
        let home = Path::new("/home/user");
        let roots = vendor_roots_from(
            RootEnv {
                claude_config_dir: Some("/relocated/claude[*?]".into()),
                codex_home: Some("/relocated/codex".into()),
                pi_coding_agent_session_dir: Some("/relocated/pi-history".into()),
                ..Default::default()
            },
            Some(home.into()),
            None,
            false,
        );
        let allowed = history_read_roots(Some(home), &roots);
        for path in [
            "/relocated/claude[*?]/projects",
            "/relocated/claude[*?]/teams",
            "/relocated/claude[*?]/tasks",
            "/relocated/codex/sessions",
            "/relocated/codex/archived_sessions",
            "/relocated/pi-history",
            "/home/user/.qwen/projects",
            "/home/user/.copilot/session-state",
            "/home/user/.local/share/goose/sessions",
            "/home/user/Library/Application Support/Block/goose/sessions",
            "/home/user/.gemini/tmp",
            "/home/user/.continue/sessions",
        ] {
            assert!(allowed.contains(&PathBuf::from(path)), "missing {path}");
        }
        for path in [
            "/home/user",
            "/relocated/claude[*?]/credentials.json",
            "/relocated/codex/auth.json",
            "/home/user/.ssh/id_rsa",
            "/home/user/.pi/agent/auth.json",
            "/home/user/.qwen/settings.json",
            "/home/user/.cline/auth.json",
            "/home/user/.config/goose/secrets.yaml",
        ] {
            assert!(
                !allowed.iter().any(|root| Path::new(path).starts_with(root)),
                "overbroad root for {path}"
            );
        }
        assert!(!allowed.contains(&home.join(".claude/projects")));
    }

    #[test]
    fn history_roots_do_not_invent_relative_roots_without_home() {
        use crate::agents::paths::{vendor_roots_from, RootEnv};
        let roots = vendor_roots_from(RootEnv::default(), None, None, false);
        assert!(history_read_roots(None, &roots).is_empty());
        let roots = vendor_roots_from(
            RootEnv {
                pi_coding_agent_session_dir: Some("/custom/sessions".into()),
                ..Default::default()
            },
            None,
            None,
            false,
        );
        assert_eq!(
            history_read_roots(None, &roots),
            [PathBuf::from("/custom/sessions")]
        );
        let omp_roots = vendor_roots_from(
            RootEnv {
                xdg_data_home: Some("/xdg/data".into()),
                omp_profile: Some("team".into()),
                ..Default::default()
            },
            Some(PathBuf::from("/home/u")),
            None,
            false,
        );
        let omp_allowed = history_read_roots(Some(Path::new("/home/u")), &omp_roots);
        assert!(omp_allowed.contains(&PathBuf::from("/xdg/data/omp/profiles/team/sessions")));
        assert!(omp_allowed.contains(&PathBuf::from("/xdg/data/omp/blobs")));
        assert!(omp_allowed.contains(&PathBuf::from("/home/u/.omp/profiles/team/agent/sessions")));
        assert!(omp_allowed.contains(&PathBuf::from(
            "/home/u/.local/share/omp/profiles/team/sessions"
        )));
        assert!(!omp_allowed.iter().any(|root| {
            Path::new("/home/u/.omp/profiles/team/agent/auth.json").starts_with(root)
        }));
    }

    #[test]
    fn history_roots_follow_the_session_directory_of_pi_settings() {
        use crate::agents::paths::{vendor_roots_from, RootEnv};
        let tmp = tempfile::tempdir().unwrap();
        let agent_dir = tmp.path().join("agent");
        let sessions = tmp.path().join("pi-sessions");
        std::fs::create_dir_all(&agent_dir).unwrap();
        std::fs::write(
            agent_dir.join("settings.json"),
            serde_json::json!({ "sessionDir": sessions }).to_string(),
        )
        .unwrap();
        let roots = vendor_roots_from(
            RootEnv {
                pi_coding_agent_dir: Some(agent_dir.to_string_lossy().into_owned()),
                ..Default::default()
            },
            None,
            None,
            false,
        );
        let allowed = history_read_roots(None, &roots);
        for root in [
            &sessions,
            &agent_dir.join("sessions"),
            &agent_dir.join("settings.json"),
        ] {
            assert!(allowed.contains(root), "missing {}", root.display());
        }
        assert!(!allowed
            .iter()
            .any(|root| agent_dir.join("auth.json").starts_with(root)));
    }

    #[test]
    fn history_ui_gate_excludes_remote_and_embedded_views() {
        let dev: tauri::Url = "http://localhost:3000".parse().unwrap();
        for url in [
            "tauri://localhost/",
            "http://tauri.localhost/",
            "https://tauri.localhost/",
        ] {
            assert!(history_ui_allowed("main", &url.parse().unwrap(), None));
            assert!(!history_ui_allowed(
                "browser-tab",
                &url.parse().unwrap(),
                None
            ));
        }
        assert!(history_ui_allowed("main", &dev, Some(&dev)));
        assert!(!history_ui_allowed("main", &dev, None));
        for url in [
            "https://example.com/",
            "http://localhost:3001/",
            "https://tauri.localhost.evil.com/",
            "file:///private/data",
        ] {
            assert!(!history_ui_allowed(
                "main",
                &url.parse().unwrap(),
                Some(&dev)
            ));
        }
    }

    /// The command shell is the only thing left in this module, so the thing
    /// worth pinning is that it still forwards to the extracted reader
    /// (ADR-0067 Tier C) and preserves its never-error-on-missing-install
    /// contract.
    #[tokio::test]
    async fn command_forwards_to_the_extracted_reader_and_tolerates_a_missing_install() {
        let out = opencode_sessions_read("/nonexistent-home-xyz".to_string())
            .await
            .expect("a missing OpenCode install must not be an error");
        assert!(out.is_empty());
    }

    #[test]
    fn external_store_command_rejects_renderer_supplied_roots() {
        let error = external_agent_sessions_read("cursor".into(), "/nonexistent-home-xyz".into())
            .unwrap_err();
        assert!(error.contains("current user home"));
    }
}
