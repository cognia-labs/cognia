//! Keyring-backed OAuth storage and desktop commands for remote MCP servers.
//!
//! Headless attempt state, helper IPC, and callback routing live in focused
//! submodules so the desktop command facade does not own three runtimes.

pub mod endpoint;
mod headless;
mod headless_store;
mod helper;
pub mod loopback;

pub use endpoint::{endpoint_sign_in, EndpointSignInRequest};
pub use headless::{
    headless_authenticate, headless_callback_handler, headless_clear, headless_load_entry,
    headless_refresh, headless_status,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const SERVICE: &str = cognia_plugin_runtime::endpoints::MCP_OAUTH_SERVICE;

/// Persisted OAuth state for one server. Field names mirror the Node helper's
/// JSON (and the CLI `McpAuthEntry`) so stdin/stdout round trips are lossless.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct McpAuthEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens: Option<Value>,
    #[serde(
        rename = "clientInformation",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub client_information: Option<Value>,
    #[serde(
        rename = "codeVerifier",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub code_verifier: Option<String>,
    #[serde(
        rename = "discoveryState",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub discovery_state: Option<Value>,
    #[serde(
        rename = "expiresAtMs",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub expires_at_ms: Option<i64>,
}

impl McpAuthEntry {
    pub fn access_token(&self) -> Option<String> {
        self.tokens
            .as_ref()
            .and_then(|tokens| tokens.get("access_token"))
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty())
            .map(str::to_string)
    }

    fn granted_scope(&self) -> Option<String> {
        self.tokens
            .as_ref()?
            .get("scope")?
            .as_str()
            .map(str::to_owned)
    }

    pub fn has_tokens(&self) -> bool {
        self.access_token().is_some()
    }
}

pub fn save(server_name: &str, entry: &McpAuthEntry) -> Result<(), String> {
    let blob =
        serde_json::to_string(entry).map_err(|error| format!("serialize failed: {error}"))?;
    cognia_secrets::secret_store::set(SERVICE, server_name, &blob)
}

pub fn load(server_name: &str) -> Result<Option<McpAuthEntry>, String> {
    match cognia_secrets::secret_store::get(SERVICE, server_name)? {
        Some(blob) => serde_json::from_str(&blob)
            .map(Some)
            .map_err(|error| format!("parse failed: {error}")),
        None => Ok(None),
    }
}

pub fn clear(server_name: &str) -> Result<(), String> {
    cognia_secrets::secret_store::delete(SERVICE, server_name)
}

#[derive(Serialize)]
pub struct StatusOut {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    pub has_tokens: bool,
    pub expires_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authorization_url: Option<String>,
}

impl StatusOut {
    fn from_entry(entry: Option<&McpAuthEntry>) -> Self {
        Self {
            scope: entry.and_then(McpAuthEntry::granted_scope),
            has_tokens: entry.is_some_and(McpAuthEntry::has_tokens),
            expires_at_ms: entry.and_then(|value| value.expires_at_ms),
            status: None,
            attempt_id: None,
            authorization_url: None,
        }
    }
}

#[derive(Serialize)]
pub struct ProjectionOut {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    pub access_token: Option<String>,
    pub expires_at_ms: Option<i64>,
}

impl ProjectionOut {
    pub(super) fn from_entry(entry: &McpAuthEntry) -> Self {
        Self {
            scope: entry.granted_scope(),
            access_token: entry.access_token(),
            expires_at_ms: entry.expires_at_ms,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct AuthResultOut {
    pub ok: bool,
    pub status: String,
    pub message: String,
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn mcp_oauth_status(server_name: String) -> Result<StatusOut, String> {
    Ok(StatusOut::from_entry(load(&server_name)?.as_ref()))
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn mcp_oauth_load_entry(server_name: String) -> Result<Option<ProjectionOut>, String> {
    Ok(load(&server_name)?.map(|entry| ProjectionOut::from_entry(&entry)))
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn mcp_oauth_clear(server_name: String) -> Result<(), String> {
    clear(&server_name)
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn mcp_oauth_authenticate(
    server_name: String,
    server: Value,
    helper_path: String,
) -> Result<AuthResultOut, String> {
    run_helper(&server_name, &server, &helper_path, "authenticate")
        .await
        .map(|(result, _)| result)
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn mcp_oauth_refresh(
    server_name: String,
    server: Value,
    helper_path: String,
) -> Result<Option<ProjectionOut>, String> {
    let (_, entry) = run_helper(&server_name, &server, &helper_path, "refresh").await?;
    Ok(entry.map(|entry| ProjectionOut::from_entry(&entry)))
}

async fn run_helper(
    server_name: &str,
    server: &Value,
    helper_path: &str,
    mode: &str,
) -> Result<(AuthResultOut, Option<McpAuthEntry>), String> {
    let input = serde_json::json!({
        "serverName": server_name,
        "server": server,
        "entry": load(server_name)?.unwrap_or_default(),
    });
    let output = helper::run_helper_input(&input, helper_path, mode).await?;
    if let Some(entry) = &output.entry {
        save(server_name, entry)?;
    }
    Ok((output.result, output.entry))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry_with_token(token: &str) -> McpAuthEntry {
        McpAuthEntry {
            tokens: Some(serde_json::json!({ "access_token": token, "token_type": "Bearer" })),
            expires_at_ms: Some(1_800_000_000_000),
            ..Default::default()
        }
    }

    #[test]
    fn access_token_and_projection_track_usable_tokens() {
        assert_eq!(
            entry_with_token("abc").access_token(),
            Some("abc".to_string())
        );
        assert!(!entry_with_token("").has_tokens());
        let projection = ProjectionOut::from_entry(&entry_with_token("xyz"));
        assert_eq!(projection.access_token, Some("xyz".to_string()));
        assert_eq!(projection.expires_at_ms, Some(1_800_000_000_000));
    }

    #[tokio::test]
    async fn status_and_projection_report_granted_scope_without_exposing_refresh_data() {
        let key = "test-scope-projection";
        let entry = McpAuthEntry {
            tokens: Some(serde_json::json!({
                "access_token": "fixture", "scope": "catalog read", "refresh_token": "unused"
            })),
            ..Default::default()
        };
        save(key, &entry).unwrap();
        let status = serde_json::to_value(mcp_oauth_status(key.into()).await.unwrap()).unwrap();
        let access = serde_json::to_value(mcp_oauth_load_entry(key.into()).await.unwrap()).unwrap();
        clear(key).unwrap();
        assert_eq!(status["scope"], "catalog read");
        assert!(status.get("access_token").is_none());
        assert!(status.get("refresh_token").is_none());
        assert_eq!(access["scope"], "catalog read");
        assert!(access.get("refresh_token").is_none());
        let old =
            serde_json::to_value(ProjectionOut::from_entry(&entry_with_token("old"))).unwrap();
        assert!(old.get("scope").is_none());
    }

    #[tokio::test]
    async fn rejected_refresh_keeps_previous_grant_and_returns_no_projection() {
        let key = "__cognia_test_failed_refresh__";
        let previous = entry_with_token("previous");
        save(key, &previous).unwrap();
        let path = std::env::temp_dir().join(format!("mcp-refresh-{}.mjs", uuid::Uuid::new_v4()));
        std::fs::write(
            &path,
            r#"process.stdin.resume()
console.log(JSON.stringify({
  result: { ok: false, status: "error", message: "refresh failed" },
  entry: { tokens: { access_token: "discarded" } }
}))"#,
        )
        .unwrap();
        let result = mcp_oauth_refresh(
            key.into(),
            serde_json::json!({}),
            path.to_str().unwrap().into(),
        )
        .await;
        let _ = std::fs::remove_file(path);
        let stored = load(key).unwrap();
        clear(key).unwrap();
        assert!(result.unwrap().is_none());
        assert_eq!(stored, Some(previous));
    }

    #[test]
    fn entry_serde_round_trips_camel_case() {
        let entry = McpAuthEntry {
            tokens: Some(serde_json::json!({ "access_token": "t" })),
            client_information: Some(serde_json::json!({ "client_id": "c" })),
            code_verifier: Some("v".into()),
            expires_at_ms: Some(42),
            discovery_state: Some(serde_json::json!({ "authorizationServerUrl": "https://a" })),
        };
        let json = serde_json::to_string(&entry).unwrap();
        assert!(json.contains("clientInformation"));
        assert!(json.contains("codeVerifier"));
        assert!(json.contains("expiresAtMs"));
        assert!(json.contains("discoveryState"));
        assert_eq!(serde_json::from_str::<McpAuthEntry>(&json).unwrap(), entry);
    }

    #[test]
    fn keyring_save_load_clear_round_trip() {
        let name = "__cognia_test_mcp_oauth__";
        let _ = clear(name);
        assert!(load(name).unwrap().is_none());
        save(name, &entry_with_token("round-trip")).unwrap();
        assert_eq!(
            load(name).unwrap().and_then(|entry| entry.access_token()),
            Some("round-trip".to_string())
        );
        clear(name).unwrap();
        assert!(load(name).unwrap().is_none());
        clear(name).unwrap();
    }
}

pub const MCP_SIDECAR_PATH_ENV: &str = "COGNIA_MCP_SIDECAR_PATH";

pub fn resolve_mcp_sidecar_path() -> std::path::PathBuf {
    resolve_mcp_sidecar_path_from(
        std::env::var_os(MCP_SIDECAR_PATH_ENV),
        std::env::var_os("COGNIA_BRAIN_ENTRY"),
        std::env::current_dir().unwrap_or_default(),
    )
}

fn resolve_mcp_sidecar_path_from(
    explicit: Option<std::ffi::OsString>,
    brain_entry: Option<std::ffi::OsString>,
    current_dir: std::path::PathBuf,
) -> std::path::PathBuf {
    if let Some(explicit) = explicit {
        return explicit.into();
    }
    if let Some(brain_entry) = brain_entry {
        if let Some(parent) = std::path::Path::new(&brain_entry).parent() {
            return parent.join("sidecar").join("cognia-mcp.mjs");
        }
    }
    current_dir.join("sidecar").join("cognia-mcp.mjs")
}

#[cfg(test)]
mod host_paths_tests {
    use super::*;
    #[test]
    fn mcp_sidecar_path_prefers_override_then_packaged_brain_layout() {
        let explicit = resolve_mcp_sidecar_path_from(
            Some("/srv/custom/mcp.mjs".into()),
            Some("/srv/layout/cli.mjs".into()),
            "/work".into(),
        );
        assert_eq!(explicit, std::path::PathBuf::from("/srv/custom/mcp.mjs"));

        let packaged =
            resolve_mcp_sidecar_path_from(None, Some("/srv/layout/cli.mjs".into()), "/work".into());
        assert_eq!(
            packaged,
            std::path::PathBuf::from("/srv/layout/sidecar/cognia-mcp.mjs")
        );

        let source_tree = resolve_mcp_sidecar_path_from(None, None, "/repo".into());
        assert_eq!(
            source_tree,
            std::path::PathBuf::from("/repo/sidecar/cognia-mcp.mjs")
        );
    }
}
