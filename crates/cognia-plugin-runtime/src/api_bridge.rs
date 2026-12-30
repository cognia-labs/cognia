//! Generic plugin API gateway.
//!
//! `plugin_api_invoke` / `plugin_api_batch_invoke` are the catch-all commands
//! the plugin SDK calls through `lib/plugin/core/transport.ts`
//! (`invokePluginApi(pluginId, api, payload)`). Every dormant `ctx.*` native
//! namespace (`fs`, `secrets`, `clipboard`, `window`, `network`) routes here.
//!
//! ## Contract
//!
//! TS sends `invoke("plugin_api_invoke", { request: PluginApiInvokeRequest })`
//! and expects a `PluginApiInvokeResponse { success, data?, error?, … }` back —
//! the command therefore returns the response struct **directly** (never a
//! rejected promise) so a failed op surfaces as `success:false` with a typed
//! `error.code`, exactly as the TS gateway parses.
//!
//! ## Authorization model
//!
//! This gateway is an **independent host-side permission gate**, not merely a
//! convenience layer behind the renderer's `permission-guard`. Every routed
//! `ctx.*` op whose `required_permission(domain, op)` is `Some(perm)` is checked
//! against the Rust ledger via `state.has_permission(plugin_id, perm)` before it
//! runs — so a plugin that calls `plugin_api_invoke` directly, bypassing the TS
//! guard, is still denied unless it holds the grant. Declared manifest
//! permissions reach the ledger because the manager mirrors silent-tier
//! declarations on enable (`mirrorDeclaredPermissionsToLedger`); dangerous ones
//! land on interactive consent. The hard boundaries enforced HERE are:
//!   * **permission re-check** — `has_permission` per op (fs read/write, secrets
//!     read/write, clipboard read/write, network:fetch). `window:*` is UI-only
//!     and needs none.
//!   * **fs path-scoping** — every `fs:*` path resolves inside the plugin's own
//!     data folder ([`crate::plugin_data`]); `..` / absolute paths are
//!     rejected (mirrors the `files.rs` workspace sandbox).
//!   * **secret namespacing** — `secrets:*` keys live under the keyring
//!     namespace `plugin:<plugin_id>`, so one plugin can't read another's.
//!   * **network egress policy** — `network:fetch` URLs are checked against
//!     `state.network_allowlist` plus optional method/path rules, fail-closed
//!     on a missing declaration or unparseable URL.
//!
//! UI-only operations (`clipboard:*`, `window:*`, `shell:open`, and
//! `shell:showInFolder`) require a desktop `AppHandle`. The headless gateway
//! reports them as typed `NOT_SUPPORTED` capabilities while retaining the
//! canonical filesystem, secrets, network, database, and allowlisted
//! `shell:execute` and `shell:spawn` backends.

// Without `tauri-host` the commands compile out (ADR-0196), leaving imports
// and helpers only they use; the feature build still lints all of them.
#![cfg_attr(not(feature = "tauri-host"), allow(dead_code, unused_imports))]

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension};
use sha2::{Digest, Sha256};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
#[cfg(feature = "tauri-host")]
use tauri::State;
#[cfg(feature = "tauri-host")]
use tauri_plugin_clipboard_manager::ClipboardExt;

/// The desktop app handle the bridge borrows for clipboard, plugin windows
/// and opening paths. Headless hosts always pass `None`. Without `tauri-host`
/// there is no desktop at all, so the type is uninhabited: every `Some` arm
/// is statically unreachable and the `None` handling is the only path
/// (ADR-0196).
#[cfg(feature = "tauri-host")]
pub type AppHandle = tauri::AppHandle;
/// See the `tauri-host` definition above.
#[cfg(not(feature = "tauri-host"))]
pub enum AppHandle {}

use super::{NetworkAccessRule, PluginError, PluginRuntimeState, Result};
#[cfg(test)]
use crate::plugin_db::handle_db;
use crate::plugin_db::StorageCall;

const RUNTIME_VERSION: &str = env!("CARGO_PKG_VERSION");

// ─────────────────────────────────────────────────────────────────────────────
// Wire types — mirror lib/plugin/core/transport.ts:25-42
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginApiInvokeRequest {
    #[serde(default = "default_sdk_version")]
    pub sdk_version: String,
    pub plugin_id: String,
    #[serde(default)]
    pub request_id: String,
    pub api: String,
    #[serde(default)]
    pub payload: Value,
}

fn default_sdk_version() -> String {
    crate::contract::gateway_client_version().to_string()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginApiError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginApiCompat {
    pub sdk_version: String,
    pub min_supported_sdk: String,
    pub compatible: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginApiInvokeResponse {
    pub request_id: String,
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<PluginApiError>,
    pub runtime_version: String,
    pub compat: PluginApiCompat,
}

impl PluginApiError {
    pub(crate) fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
            details: None,
        }
    }
    pub(crate) fn not_supported(api: &str) -> Self {
        Self::new(
            "NOT_SUPPORTED",
            format!("plugin API \"{api}\" has no host backend on this platform yet"),
        )
    }
    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        Self::new("INVALID_REQUEST", message)
    }
    pub(crate) fn internal(message: impl Into<String>) -> Self {
        Self::new("INTERNAL", message)
    }
    pub(crate) fn permission_denied(message: impl Into<String>) -> Self {
        Self::new("PERMISSION_DENIED", message)
    }
    /// The encrypted secret store cannot serve this call yet: it is still
    /// initializing past its wait budget, or locked until the user retries.
    /// Distinct from `INTERNAL` so the renderer can surface "store locked"
    /// (and replay the read after an unlock) instead of an opaque failure;
    /// `details.reason` carries the store's stable code.
    fn secret_store_unavailable(
        reason: cognia_secrets::secret_store::Unavailable,
        message: impl Into<String>,
    ) -> Self {
        Self {
            code: "UNAVAILABLE".to_string(),
            message: message.into(),
            details: Some(json!({ "reason": reason.code() })),
        }
    }
    /// Type a secret-store failure: readiness errors become `UNAVAILABLE`,
    /// everything else stays `INTERNAL`.
    fn from_secret_store(context: &str, error: String) -> Self {
        let message = format!("{context}: {error}");
        match cognia_secrets::secret_store::unavailable_reason(&error) {
            Some(reason) => Self::secret_store_unavailable(reason, message),
            None => Self::internal(message),
        }
    }
    fn incompatible_sdk(sdk_version: &str) -> Self {
        Self::new(
            "INCOMPATIBLE_SDK",
            format!(
                "plugin SDK version {sdk_version} is below the minimum supported {}",
                crate::contract::minimum_gateway_client_version()
            ),
        )
    }
}

/// Parse a `major.minor.patch` string into a comparable tuple. Missing minor
/// or patch components default to 0 (so `"2"` / `"2.0"` / `"2.0.0"` all parse),
/// but an absent or non-numeric major component yields `None`.
fn parse_sdk_semver(s: &str) -> Option<(u32, u32, u32)> {
    let mut parts = s.trim().split('.');
    let major: u32 = parts.next()?.trim().parse().ok()?;
    let minor: u32 = parts
        .next()
        .and_then(|p| p.trim().parse().ok())
        .unwrap_or(0);
    let patch: u32 = parts
        .next()
        .and_then(|p| p.trim().parse().ok())
        .unwrap_or(0);
    Some((major, minor, patch))
}

/// True when `sdk_version` is `>= MIN_SUPPORTED_SDK` by (major, minor, patch)
/// ordering. Fail-closed: an unparseable version is treated as incompatible.
fn sdk_is_compatible(sdk_version: &str) -> bool {
    match (
        parse_sdk_semver(sdk_version),
        parse_sdk_semver(crate::contract::minimum_gateway_client_version()),
    ) {
        (Some(sdk), Some(min)) => sdk >= min,
        _ => false,
    }
}

fn compat_for(sdk_version: &str) -> PluginApiCompat {
    PluginApiCompat {
        sdk_version: sdk_version.to_string(),
        min_supported_sdk: crate::contract::minimum_gateway_client_version().to_string(),
        compatible: sdk_is_compatible(sdk_version),
    }
}

fn ok_response(request_id: &str, sdk_version: &str, data: Value) -> PluginApiInvokeResponse {
    PluginApiInvokeResponse {
        request_id: request_id.to_string(),
        success: true,
        data: Some(data),
        error: None,
        runtime_version: RUNTIME_VERSION.to_string(),
        compat: compat_for(sdk_version),
    }
}

fn err_response(
    request_id: &str,
    sdk_version: &str,
    error: PluginApiError,
) -> PluginApiInvokeResponse {
    PluginApiInvokeResponse {
        request_id: request_id.to_string(),
        success: false,
        data: None,
        error: Some(error),
        runtime_version: RUNTIME_VERSION.to_string(),
        compat: compat_for(sdk_version),
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// fs path-scoping (the hard security boundary)
// ─────────────────────────────────────────────────────────────────────────────

/// Resolve a plugin-supplied path inside the plugin's own data sandbox.
/// Rejects absolute paths and any `..` component so a plugin can never reach
/// outside its data folder.
pub(crate) fn resolve_scoped(
    state: &PluginRuntimeState,
    plugin_id: &str,
    raw: &str,
) -> std::result::Result<PathBuf, PluginApiError> {
    resolve_under(plugin_files_dir(state, plugin_id)?, raw)
}

fn resolve_under(base: PathBuf, raw: &str) -> std::result::Result<PathBuf, PluginApiError> {
    let candidate = crate::contained_path::validate_plugin_relative_path(raw).map_err(|error| {
        PluginApiError::permission_denied(format!("fs path is not contained: {raw}: {error}"))
    })?;
    let mut cursor = base.clone();
    for component in candidate.components() {
        cursor.push(component.as_os_str());
        match std::fs::symlink_metadata(&cursor) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(PluginApiError::permission_denied(format!(
                    "fs path traverses a symbolic link: {}",
                    cursor.display()
                )));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
            Err(error) => {
                return Err(PluginApiError::internal(format!(
                    "fs path validation failed: {error}"
                )));
            }
        }
    }
    Ok(base.join(candidate))
}

/// The folder a plugin's relative paths are resolved in: never a link, and
/// created on first use.
fn plugin_files_dir(
    state: &PluginRuntimeState,
    plugin_id: &str,
) -> std::result::Result<PathBuf, PluginApiError> {
    crate::plugin_data::data_dir(state, plugin_id)
        .map_err(|error| PluginApiError::internal(format!("plugin data folder: {error}")))
}

pub(crate) fn payload_str(
    payload: &Value,
    key: &str,
) -> std::result::Result<String, PluginApiError> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| PluginApiError::invalid(format!("missing string field \"{key}\"")))
}

fn payload_bool(payload: &Value, key: &str, default: bool) -> bool {
    payload.get(key).and_then(Value::as_bool).unwrap_or(default)
}

// ─────────────────────────────────────────────────────────────────────────────
// Domain handlers
// ─────────────────────────────────────────────────────────────────────────────

const MAX_PLUGIN_FS_READ_BYTES: usize = 32 * 1024 * 1024; // 32 MiB hard read ceiling
const MAX_PLUGIN_FS_CHUNK_BYTES: u64 = 4 * 1024 * 1024;
pub(crate) const MAX_SHELL_OUTPUT_BYTES: usize = 4 * 1024 * 1024; // 4 MiB cap per stream
pub(crate) const MAX_SHELL_TIMEOUT_MS: u64 = 600_000; // 10 min hard timeout cap

fn encode_binary_payload(bytes: Vec<u8>, payload: &Value) -> Value {
    if payload.get("encoding").and_then(Value::as_str) == Some("base64") {
        use base64::Engine;
        return json!({
            "encoding": "base64",
            "data": base64::engine::general_purpose::STANDARD.encode(&bytes),
        });
    }
    json!(bytes)
}

fn decode_binary_payload(
    payload: &Value,
    key: &str,
    base64_key: Option<&str>,
    api_label: &str,
) -> std::result::Result<Vec<u8>, PluginApiError> {
    let b64_opt = base64_key
        .and_then(|k| payload.get(k).and_then(Value::as_str))
        .or_else(|| {
            (payload.get("encoding").and_then(Value::as_str) == Some("base64"))
                .then(|| payload.get(key).and_then(Value::as_str))
                .flatten()
        })
        .or_else(|| payload.get(key).and_then(Value::as_str));
    if let Some(b64) = b64_opt {
        use base64::Engine;
        return base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| PluginApiError::invalid(format!("{api_label} base64: {e}")));
    }
    if let Some(arr) = payload.get(key).and_then(Value::as_array) {
        return Ok(arr
            .iter()
            .filter_map(|v| v.as_u64().map(|n| n as u8))
            .collect());
    }
    Err(PluginApiError::invalid(format!(
        "{api_label} requires {key} as base64 string or number[]"
    )))
}

fn handle_fs(
    state: &PluginRuntimeState,
    plugin_id: &str,
    op: &str,
    payload: &Value,
) -> std::result::Result<Value, PluginApiError> {
    match op {
        "readText" => {
            let relative = payload_str(payload, "path")?;
            resolve_scoped(state, plugin_id, &relative)?;
            let bytes = crate::contained_path::read_existing_plugin_file_bounded(
                &plugin_files_dir(state, plugin_id)?,
                &relative,
                MAX_PLUGIN_FS_READ_BYTES,
            )
            .map_err(|e| PluginApiError::internal(format!("fs:readText: {e}")))?;
            let text = String::from_utf8(bytes)
                .map_err(|e| PluginApiError::internal(format!("fs:readText utf8: {e}")))?;
            Ok(Value::String(text))
        }
        "readBinary" => {
            let relative = payload_str(payload, "path")?;
            resolve_scoped(state, plugin_id, &relative)?;
            let bytes = crate::contained_path::read_existing_plugin_file_bounded(
                &plugin_files_dir(state, plugin_id)?,
                &relative,
                MAX_PLUGIN_FS_READ_BYTES,
            )
            .map_err(|e| PluginApiError::internal(format!("fs:readBinary: {e}")))?;
            Ok(encode_binary_payload(bytes, payload))
        }
        "readChunk" => {
            use base64::Engine;
            let relative = payload_str(payload, "path")?;
            resolve_scoped(state, plugin_id, &relative)?;
            let number = |key: &str| {
                payload.get(key).and_then(Value::as_u64).ok_or_else(|| {
                    PluginApiError::invalid(format!("missing number field \"{key}\""))
                })
            };
            let offset = number("offset")?;
            let chunk = crate::contained_path::read_existing_plugin_file_chunk(
                &plugin_files_dir(state, plugin_id)?,
                &relative,
                offset,
                number("length")?.min(MAX_PLUGIN_FS_CHUNK_BYTES) as usize,
            )
            .map_err(|e| PluginApiError::internal(format!("fs:readChunk: {e}")))?;
            let end = offset.saturating_add(chunk.bytes.len() as u64);
            Ok(json!({
                "dataBase64": base64::engine::general_purpose::STANDARD.encode(&chunk.bytes),
                "offset": offset,
                "bytesRead": chunk.bytes.len(),
                "size": chunk.size,
                "eof": end >= chunk.size,
                "version": chunk.version,
            }))
        }
        "resolvePath" => {
            let relative = payload_str(payload, "path")?;
            let path = if crate::contained_path::is_plugin_root_selector(&relative) {
                plugin_files_dir(state, plugin_id)?
            } else {
                resolve_scoped(state, plugin_id, &relative)?
            };
            Ok(json!(path.to_string_lossy()))
        }
        "writeText" => {
            let relative = payload_str(payload, "path")?;
            resolve_scoped(state, plugin_id, &relative)?;
            let content = payload_str(payload, "content")?;
            crate::contained_path::write_plugin_file(
                &plugin_files_dir(state, plugin_id)?,
                &relative,
                content.as_bytes(),
            )
            .map_err(|e| PluginApiError::internal(format!("fs:writeText: {e}")))?;
            Ok(Value::Null)
        }
        "appendText" => {
            let relative = payload_str(payload, "path")?;
            resolve_scoped(state, plugin_id, &relative)?;
            let content = payload_str(payload, "content")?;
            crate::contained_path::append_plugin_file(
                &plugin_files_dir(state, plugin_id)?,
                &relative,
                content.as_bytes(),
            )
            .map_err(|e| PluginApiError::internal(format!("fs:appendText: {e}")))?;
            Ok(Value::Null)
        }
        "writeBinary" => {
            let relative = payload_str(payload, "path")?;
            resolve_scoped(state, plugin_id, &relative)?;
            let content = decode_binary_payload(
                payload,
                "content",
                Some("contentBase64"),
                "fs:writeBinary",
            )?;
            crate::contained_path::write_plugin_file(
                &plugin_files_dir(state, plugin_id)?,
                &relative,
                &content,
            )
            .map_err(|e| PluginApiError::internal(format!("fs:writeBinary: {e}")))?;
            Ok(Value::Null)
        }
        "exists" => {
            let path = resolve_scoped(state, plugin_id, &payload_str(payload, "path")?)?;
            Ok(Value::Bool(path.exists()))
        }
        "mkdir" => {
            let path = resolve_scoped(state, plugin_id, &payload_str(payload, "path")?)?;
            std::fs::create_dir_all(&path)
                .map_err(|e| PluginApiError::internal(format!("fs:mkdir: {e}")))?;
            Ok(Value::Null)
        }
        "remove" => {
            let path = resolve_scoped(state, plugin_id, &payload_str(payload, "path")?)?;
            let recursive = payload_bool(payload, "recursive", false);
            let result = if path.is_dir() {
                if recursive {
                    std::fs::remove_dir_all(&path)
                } else {
                    std::fs::remove_dir(&path)
                }
            } else {
                std::fs::remove_file(&path)
            };
            result.map_err(|e| PluginApiError::internal(format!("fs:remove: {e}")))?;
            Ok(Value::Null)
        }
        "copy" => {
            let src_rel = payload_str(payload, "src")?;
            let dest_rel = payload_str(payload, "dest")?;
            resolve_scoped(state, plugin_id, &src_rel)?;
            resolve_scoped(state, plugin_id, &dest_rel)?;
            let bytes = crate::contained_path::read_existing_plugin_file_bounded(
                &plugin_files_dir(state, plugin_id)?,
                &src_rel,
                MAX_PLUGIN_FS_READ_BYTES,
            )
            .map_err(|e| PluginApiError::internal(format!("fs:copy read: {e}")))?;
            crate::contained_path::write_plugin_file(
                &plugin_files_dir(state, plugin_id)?,
                &dest_rel,
                &bytes,
            )
            .map_err(|e| PluginApiError::internal(format!("fs:copy write: {e}")))?;
            Ok(Value::Null)
        }
        "move" => {
            let src = resolve_scoped(state, plugin_id, &payload_str(payload, "src")?)?;
            let dest = resolve_scoped(state, plugin_id, &payload_str(payload, "dest")?)?;
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| PluginApiError::internal(format!("fs:move mkdir: {e}")))?;
            }
            std::fs::rename(&src, &dest)
                .map_err(|e| PluginApiError::internal(format!("fs:move: {e}")))?;
            Ok(Value::Null)
        }
        "readDir" => {
            let path = resolve_scoped(state, plugin_id, &payload_str(payload, "path")?)?;
            let mut entries: Vec<Value> = Vec::new();
            for dent in std::fs::read_dir(&path)
                .map_err(|e| PluginApiError::internal(format!("fs:readDir: {e}")))?
                .flatten()
            {
                let meta = dent.metadata().ok();
                let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
                entries.push(json!({
                    "name": dent.file_name().to_string_lossy(),
                    "path": dent.path().to_string_lossy(),
                    "isDirectory": is_dir,
                    "isFile": !is_dir,
                    "size": meta.as_ref().map(|m| m.len()).unwrap_or(0),
                }));
            }
            Ok(json!(entries))
        }
        "stat" => {
            let path = resolve_scoped(state, plugin_id, &payload_str(payload, "path")?)?;
            let meta = std::fs::metadata(&path)
                .map_err(|e| PluginApiError::internal(format!("fs:stat: {e}")))?;
            Ok(json!({
                "size": meta.len(),
                "isFile": meta.is_file(),
                "isDirectory": meta.is_dir(),
            }))
        }
        _ => Err(PluginApiError::not_supported(&format!("fs:{op}"))),
    }
}

fn secret_namespace(plugin_id: &str) -> String {
    format!("plugin:{plugin_id}")
}

pub(crate) fn client_secret_namespace(plugin_id: &str) -> String {
    format!("plugin-auth-client:{plugin_id}")
}

// Keep adoption and explicit replacement serialized. This guard is used only
// for synchronous store I/O and is never held during a network await.
static CLIENT_SECRET_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClientSecretBinding {
    client_id: String,
    issuer: String,
}

fn client_secret_key(provider_id: &str, binding: &ClientSecretBinding) -> String {
    // A length-delimited JSON tuple prevents separator collisions. Hashing also
    // keeps client identifiers out of the secret store's account names.
    let tuple = serde_json::to_vec(&(provider_id, &binding.client_id, &binding.issuer))
        .expect("string tuple serialization cannot fail");
    format!("client-v2:{}", hex::encode(Sha256::digest(tuple)))
}

fn client_secret_binding(
    provider: &Value,
    payload: &Value,
) -> std::result::Result<ClientSecretBinding, PluginApiError> {
    let client_id = payload_str(payload, "clientId")?;
    if client_id.trim().is_empty() {
        return Err(PluginApiError::invalid("OAuth clientId must not be empty"));
    }
    let issuers = provider.get("issuers").and_then(Value::as_array);
    let issuer = match payload.get("issuer").filter(|value| !value.is_null()) {
        Some(value) => value
            .as_str()
            .ok_or_else(|| PluginApiError::invalid("invalid OAuth issuer"))?
            .to_owned(),
        None if issuers.is_some_and(|values| values.len() > 1) => {
            return Err(PluginApiError::invalid(
                "OAuth issuer is required for a provider with multiple issuers",
            ));
        }
        None => issuers
            .and_then(|values| values.first())
            .and_then(Value::as_str)
            .or_else(|| {
                provider
                    .pointer("/authorization/issuer")
                    .and_then(Value::as_str)
            })
            .unwrap_or("")
            .to_owned(),
    };
    if !issuer.is_empty() {
        let url = url::Url::parse(&issuer)
            .map_err(|_| PluginApiError::invalid("invalid OAuth issuer"))?;
        if url.scheme() != "https" || url.origin().ascii_serialization() != issuer {
            return Err(PluginApiError::invalid("invalid OAuth issuer"));
        }
    } else if payload.get("issuer").is_some_and(|value| !value.is_null()) {
        return Err(PluginApiError::invalid("invalid OAuth issuer"));
    }
    if issuers.is_some_and(|values| !values.iter().any(|value| value.as_str() == Some(&issuer))) {
        return Err(PluginApiError::permission_denied(
            "OAuth issuer is not declared",
        ));
    }
    Ok(ClientSecretBinding { client_id, issuer })
}

fn client_secret_required(ambiguous: bool) -> PluginApiError {
    PluginApiError {
        code: "NOT_FOUND".into(),
        message: if ambiguous {
            "OAuth client secret ownership is ambiguous; re-enter this client's secret"
        } else {
            "OAuth client secret is not configured for this client; enter its secret"
        }
        .into(),
        details: Some(
            json!({"reason": if ambiguous { "client-secret-ambiguous" } else { "client-secret-missing" }}),
        ),
    }
}

fn read_client_secret(
    state: &PluginRuntimeState,
    plugin_id: &str,
    provider_id: &str,
    provider: &Value,
    binding: &ClientSecretBinding,
    payload: &Value,
) -> std::result::Result<String, PluginApiError> {
    use cognia_secrets::{keyring_secrets, secret_store};
    let _guard = CLIENT_SECRET_LOCK.lock();
    let namespace = client_secret_namespace(plugin_id);
    let key = client_secret_key(provider_id, binding);
    let store_error = |error| PluginApiError::from_secret_store("auth client secret", error);
    if let Some(secret) = keyring_secrets::get(&namespace, &key).map_err(store_error)? {
        return Ok(secret);
    }
    let legacy = keyring_secrets::get(&namespace, provider_id)
        .map_err(store_error)?
        .ok_or_else(|| client_secret_required(false))?;
    // The current configuration names a client even before its first connection
    // exists. Any different installed/stored client makes legacy ownership ambiguous.
    let mut clients = std::collections::HashSet::from([binding.clone()]);
    if let Some(configuration) = provider.get("authorization") {
        clients.insert(
            client_secret_binding(provider, configuration)
                .map_err(|_| client_secret_required(true))?,
        );
    }
    // The renderer/CLI includes its metadata inventory. It can only make
    // adoption more restrictive, never select another client's secret.
    if let Some(known) = payload.get("knownClients") {
        let known: Vec<ClientSecretBinding> = serde_json::from_value(known.clone())
            .map_err(|_| PluginApiError::invalid("invalid Host OAuth client inventory"))?;
        for client in known {
            clients.insert(client_secret_binding(
                provider,
                &json!({
                    "clientId": client.client_id, "issuer": client.issuer
                }),
            )?);
        }
    }
    // Native/headless connections keep protected identity metadata alongside
    // their credentials. Enumerate it as well, including inactive providers.
    let account = state
        .active_account_id()
        .map_err(|_| client_secret_required(true))?;
    let connection_namespace = format!("auth-connections:{account}");
    let connection_service = format!("com.cognia.{connection_namespace}/v1");
    for account in secret_store::list_accounts(&connection_service).map_err(store_error)? {
        if account == "__host_auth_keys__" {
            continue;
        }
        let Some(raw) =
            keyring_secrets::get(&connection_namespace, &account).map_err(store_error)?
        else {
            continue;
        };
        let record: Value = serde_json::from_str(&raw).map_err(|_| client_secret_required(true))?;
        if record.get("tombstoned").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let identity = record
            .pointer("/lineage/identity")
            .ok_or_else(|| client_secret_required(true))?;
        if identity
            .pointer("/provider/ownerPluginId")
            .and_then(Value::as_str)
            != Some(plugin_id)
            || identity
                .pointer("/provider/providerId")
                .and_then(Value::as_str)
                != Some(provider_id)
        {
            continue;
        }
        clients.insert(
            client_secret_binding(provider, identity).map_err(|_| client_secret_required(true))?,
        );
    }
    if clients.len() != 1 || !clients.contains(binding) {
        return Err(client_secret_required(true));
    }
    let service = format!("com.cognia.{namespace}/v1");
    // The old key is consumed once, atomically with creating the client key.
    secret_store::apply_batch_if(
        &[
            secret_store::SecretMutation::Set {
                service: &service,
                account: &key,
                value: &legacy,
            },
            secret_store::SecretMutation::Delete {
                service: &service,
                account: provider_id,
            },
        ],
        secret_store::SecretCondition {
            service: &service,
            account: provider_id,
            expected: Some(&legacy),
        },
    )
    .map_err(store_error)?;
    Ok(legacy)
}

/// Finish a requested data purge even if the renderer lost its key index
/// during a restart. The host owns the authoritative list of stored accounts.
pub fn purge_plugin_keyring(plugin_id: &str) -> std::result::Result<(), String> {
    crate::validate_plugin_id_path_component(plugin_id).map_err(|error| error.to_string())?;
    let namespace = secret_namespace(plugin_id);
    let service = format!("com.cognia.{namespace}/v1");
    for key in cognia_secrets::secret_store::list_accounts(&service)? {
        cognia_secrets::keyring_secrets::clear(&namespace, &key)?;
    }
    Ok(())
}

/// Enumerate the Host namespace, including providers removed by an upgrade.
pub(crate) fn clear_client_secrets(plugin_id: &str) -> std::result::Result<(), String> {
    let _guard = CLIENT_SECRET_LOCK.lock();
    let namespace = client_secret_namespace(plugin_id);
    let service = format!("com.cognia.{namespace}/v1");
    for key in cognia_secrets::secret_store::list_accounts(&service)? {
        cognia_secrets::keyring_secrets::clear(&namespace, &key)?;
    }
    Ok(())
}

/// Clear the keychain entries of `managedIdeSecrets`. Their only index is a
/// table in the state database, so this runs before that file may go. An
/// unreadable index is not an error: it must not make the plugin impossible to
/// uninstall.
pub(crate) fn clear_managed_ide_secrets(
    state: &PluginRuntimeState,
    plugin_id: &str,
) -> std::result::Result<(), String> {
    let database = state
        .plugin_host_state_dir(plugin_id)
        .join(crate::plugin_data::MANAGED_IDE_DB);
    if !database.is_file() {
        return Ok(());
    }
    let index = cognia_core::sqlite::open_configured(
        database,
        cognia_core::sqlite::SqliteOpenProfile::DurableFull,
    )
    .and_then(|connection| {
        let keys = connection
            .prepare("SELECT partition, key FROM managed_ide_secret_keys")?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<Vec<(String, String)>>>()?;
        Ok((connection, keys))
    });
    let (connection, keys) = match index {
        Ok(index) => index,
        Err(error) => {
            log::warn!("managed IDE secret index of {plugin_id} is unreadable: {error}");
            return Ok(());
        }
    };
    for (partition, key) in keys {
        cognia_secrets::keyring_secrets::clear(
            &managed_ide_secret_namespace(plugin_id, &partition),
            &key,
        )?;
    }
    connection
        .execute("DELETE FROM managed_ide_secret_keys", [])
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn managed_ide_secret_namespace(plugin_id: &str, partition: &str) -> String {
    format!("plugin-ide:{plugin_id}:{partition}")
}

fn declared_auth_provider(
    state: &PluginRuntimeState,
    plugin_id: &str,
    provider_id: &str,
) -> std::result::Result<Value, PluginApiError> {
    crate::command_hooks::installed_manifest(state, plugin_id)
        .and_then(|manifest| {
            manifest
                .get("authProviders")?
                .as_array()?
                .iter()
                .find(|provider| provider.get("id").and_then(Value::as_str) == Some(provider_id))
                .cloned()
        })
        .ok_or_else(|| {
            PluginApiError::permission_denied(
                "auth provider is not declared in the installed manifest",
            )
        })
}

fn authorize_token_endpoint(
    state: &PluginRuntimeState,
    plugin_id: &str,
    provider: &Value,
    token_url: &str,
    placement: cognia_net::oauth_exchange::ClientSecretPlacement,
) -> std::result::Result<cognia_net::oauth_exchange::CredentialFields, PluginApiError> {
    let target =
        url::Url::parse(token_url).map_err(|_| PluginApiError::invalid("invalid token URL"))?;
    if !target.username().is_empty() || target.password().is_some() || target.fragment().is_some() {
        return Err(PluginApiError::invalid("invalid token URL"));
    }
    let endpoint = provider
        .get("tokenEndpoints")
        .and_then(Value::as_array)
        .and_then(|endpoints| {
            endpoints.iter().find(|endpoint| {
                let declared = endpoint
                    .get("url")
                    .and_then(Value::as_str)
                    .and_then(|url| url::Url::parse(url).ok());
                let declared_placement = endpoint
                    .get("clientSecret")
                    .cloned()
                    .unwrap_or(json!("none"));
                declared.is_some_and(|url| {
                    url.scheme() == target.scheme()
                && url.host() == target.host()
                && url.port_or_known_default() == target.port_or_known_default()
                && url.path() == target.path()
                // Query fields can change a vendor's exchange target as well.
                && url.query() == target.query()
                && url.username().is_empty() && url.password().is_none() && url.fragment().is_none()
                }) && serde_json::from_value::<cognia_net::oauth_exchange::ClientSecretPlacement>(
                    declared_placement,
                )
                .ok()
                    == Some(placement)
            })
        });
    let endpoint = endpoint.ok_or_else(|| {
        PluginApiError::permission_denied("token endpoint or secret placement is not declared")
    })?;
    if placement == cognia_net::oauth_exchange::ClientSecretPlacement::Basic
        && endpoint.get("credentialFields").is_some()
    {
        return Err(PluginApiError::invalid(
            "credential fields cannot be declared with basic auth",
        ));
    }
    if endpoint
        .get("credentialFields")
        .is_some_and(|fields| !fields.is_object())
    {
        return Err(PluginApiError::invalid(
            "invalid declared credential fields",
        ));
    }
    let fields: cognia_net::oauth_exchange::CredentialFields = serde_json::from_value(
        endpoint
            .get("credentialFields")
            .cloned()
            .unwrap_or(json!({})),
    )
    .map_err(|_| PluginApiError::invalid("invalid declared credential fields"))?;
    fields
        .validate()
        .map_err(|_| PluginApiError::invalid("invalid declared credential fields"))?;
    guard_network_request(state, plugin_id, token_url, "POST")?;
    Ok(fields)
}

async fn handle_auth(
    state: &PluginRuntimeState,
    plugin_id: &str,
    op: &str,
    payload: &Value,
) -> std::result::Result<Value, PluginApiError> {
    use cognia_net::oauth_exchange::{
        confidential_token_exchange, ClientSecretPlacement, ConfidentialExchangeRequest,
        TokenBodyEncoding,
    };
    let provider_id = payload_str(payload, "providerId")?;
    let provider = declared_auth_provider(state, plugin_id, &provider_id)?;
    let namespace = client_secret_namespace(plugin_id);
    let store_error = |error| PluginApiError::from_secret_store("auth client secret", error);
    match op {
        "setClientSecret" => {
            let binding = client_secret_binding(&provider, payload)?;
            let key = client_secret_key(&provider_id, &binding);
            let value = payload_str(payload, "value")?;
            if value.is_empty() {
                return Err(PluginApiError::invalid(
                    "OAuth client secret must not be empty",
                ));
            }
            let _guard = CLIENT_SECRET_LOCK.lock();
            // Explicit re-entry invalidates the unbound legacy value, so it
            // cannot subsequently be guessed for another client.
            cognia_secrets::keyring_secrets::set_if(
                &namespace,
                &key,
                &value,
                &cognia_secrets::keyring_secrets::SecretStoreSetCondition {
                    expected: cognia_secrets::keyring_secrets::get(&namespace, &key)
                        .map_err(store_error)?,
                    changes: vec![cognia_secrets::keyring_secrets::SecretStoreChange {
                        key: provider_id.clone(),
                        value: None,
                    }],
                },
            )
            .map_err(store_error)?;
            Ok(Value::Null)
        }
        "clearClientSecret" => {
            let binding = client_secret_binding(&provider, payload)?;
            let _guard = CLIENT_SECRET_LOCK.lock();
            let service = format!("com.cognia.{namespace}/v1");
            cognia_secrets::secret_store::apply_batch(&[
                cognia_secrets::secret_store::SecretMutation::Delete {
                    service: &service,
                    account: &client_secret_key(&provider_id, &binding),
                },
                cognia_secrets::secret_store::SecretMutation::Delete {
                    service: &service,
                    account: &provider_id,
                },
            ])
            .map_err(store_error)?;
            Ok(Value::Null)
        }
        "hasClientSecret" => {
            let binding = client_secret_binding(&provider, payload)?;
            Ok(Value::Bool(
                cognia_secrets::keyring_secrets::get(
                    &namespace,
                    &client_secret_key(&provider_id, &binding),
                )
                .map_err(store_error)?
                .is_some(),
            ))
        }
        "exchange" => {
            if !state.has_permission(plugin_id, "network:fetch") {
                return Err(PluginApiError::permission_denied(
                    "auth:exchange requires permission network:fetch",
                ));
            }
            if payload.as_object().is_none_or(|object| {
                object.keys().any(|key| {
                    ![
                        "providerId",
                        "tokenUrl",
                        "params",
                        "clientId",
                        "issuer",
                        "placement",
                        "knownClients",
                    ]
                    .contains(&key.as_str())
                })
            }) {
                return Err(PluginApiError::invalid("unexpected OAuth exchange field"));
            }
            let token_url = payload_str(payload, "tokenUrl")?;
            let placement: ClientSecretPlacement =
                serde_json::from_value(payload.get("placement").cloned().unwrap_or(Value::Null))
                    .map_err(|_| PluginApiError::invalid("invalid client secret placement"))?;
            let credential_fields =
                authorize_token_endpoint(state, plugin_id, &provider, &token_url, placement)?;
            let params: std::collections::BTreeMap<String, String> =
                serde_json::from_value(payload.get("params").cloned().unwrap_or(Value::Null))
                    .map_err(|_| PluginApiError::invalid("token params must be a string map"))?;
            if params.contains_key(credential_fields.client_id())
                || params.contains_key(credential_fields.client_secret())
            {
                return Err(PluginApiError::invalid(
                    "token params collide with injected credentials",
                ));
            }
            let binding = client_secret_binding(&provider, payload)?;
            let client_id = binding.client_id.clone();
            let client_secret = if placement == ClientSecretPlacement::None {
                None
            } else {
                Some(read_client_secret(
                    state,
                    plugin_id,
                    &provider_id,
                    &provider,
                    &binding,
                    payload,
                )?)
            };
            let response = confidential_token_exchange(ConfidentialExchangeRequest {
                token_url,
                params,
                client_id,
                client_secret,
                credential_fields,
                placement,
                body_encoding: if placement == ClientSecretPlacement::Json {
                    TokenBodyEncoding::Json
                } else {
                    TokenBodyEncoding::Form
                },
                timeout: std::time::Duration::from_secs(30),
            })
            .await
            .map_err(|error| {
                PluginApiError::new(
                    match error {
                        cognia_net::oauth_exchange::ConfidentialExchangeError::Timeout => "TIMEOUT",
                        cognia_net::oauth_exchange::ConfidentialExchangeError::RateLimited => {
                            "RATE_LIMITED"
                        }
                        _ => "INVALID_REQUEST",
                    },
                    error.to_string(),
                )
            })?;
            Ok(json!({"status": response.status, "body": response.body}))
        }
        _ => Err(PluginApiError::not_supported(&format!("auth:{op}"))),
    }
}

fn handle_secrets(
    plugin_id: &str,
    op: &str,
    payload: &Value,
) -> std::result::Result<Value, PluginApiError> {
    let ns = secret_namespace(plugin_id);
    match op {
        "get" => {
            let key = payload_str(payload, "key")?;
            let value = cognia_secrets::keyring_secrets::get(&ns, &key)
                .map_err(|e| PluginApiError::from_secret_store("secrets:get", e))?;
            Ok(match value {
                Some(v) => Value::String(v),
                None => Value::Null,
            })
        }
        "set" => {
            let key = payload_str(payload, "key")?;
            let value = payload_str(payload, "value")?;
            cognia_secrets::keyring_secrets::set(&ns, &key, &value)
                .map_err(|e| PluginApiError::from_secret_store("secrets:set", e))?;
            Ok(Value::Null)
        }
        "delete" => {
            let key = payload_str(payload, "key")?;
            cognia_secrets::keyring_secrets::clear(&ns, &key)
                .map_err(|e| PluginApiError::from_secret_store("secrets:delete", e))?;
            Ok(Value::Null)
        }
        _ => Err(PluginApiError::not_supported(&format!("secrets:{op}"))),
    }
}

const MAX_MANAGED_IDE_STATE_BYTES: usize = 5 * 1024 * 1024;
const MAX_MANAGED_IDE_KEY_BYTES: usize = 1024;

fn managed_ide_partition(payload: &Value) -> std::result::Result<String, PluginApiError> {
    let scope = payload
        .get("scope")
        .and_then(Value::as_object)
        .ok_or_else(|| PluginApiError::invalid("managed IDE scope must be an object"))?;
    let mut hasher = Sha256::new();
    for field in ["userId", "hostId", "workspaceRoot", "area"] {
        let value = scope
            .get(field)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty() && value.len() <= 16 * 1024)
            .ok_or_else(|| {
                PluginApiError::invalid(format!("managed IDE scope.{field} is invalid"))
            })?;
        hasher.update((value.len() as u64).to_be_bytes());
        hasher.update(value.as_bytes());
    }
    Ok(hex::encode(hasher.finalize()))
}

fn managed_ide_key(payload: &Value) -> std::result::Result<String, PluginApiError> {
    payload_str(payload, "key").and_then(|key| {
        if key.is_empty() || key.len() > MAX_MANAGED_IDE_KEY_BYTES || key.contains('\0') {
            Err(PluginApiError::invalid("managed IDE state key is invalid"))
        } else {
            Ok(key)
        }
    })
}

fn managed_ide_state_connection(
    call: &StorageCall<'_>,
) -> std::result::Result<Arc<Mutex<Connection>>, PluginApiError> {
    call.cached_connection(&call.state.managed_ide_connections, || {
        let data_dir = call.state.plugin_host_state_dir(call.plugin_id);
        std::fs::create_dir_all(&data_dir).map_err(|error| {
            PluginApiError::internal(format!("managed IDE state mkdir: {error}"))
        })?;
        let connection = cognia_core::sqlite::open_configured(
            data_dir.join(crate::plugin_data::MANAGED_IDE_DB),
            cognia_core::sqlite::SqliteOpenProfile::DurableFull,
        )
        .map_err(|error| PluginApiError::internal(format!("managed IDE state open: {error}")))?;
        connection
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS managed_ide_state (
                   partition TEXT NOT NULL,
                   key TEXT NOT NULL,
                   value_json TEXT NOT NULL,
                   updated_at INTEGER NOT NULL,
                   PRIMARY KEY (partition, key)
                 );
                 CREATE TABLE IF NOT EXISTS managed_ide_secret_keys (
                   partition TEXT NOT NULL,
                   key TEXT NOT NULL,
                   PRIMARY KEY (partition, key)
                 );",
            )
            .map_err(|error| {
                PluginApiError::internal(format!("managed IDE state schema: {error}"))
            })?;
        Ok(connection)
    })
}

fn handle_managed_ide_state(
    call: &StorageCall<'_>,
    op: &str,
    payload: &Value,
) -> std::result::Result<Value, PluginApiError> {
    let partition = managed_ide_partition(payload)?;
    let connection = managed_ide_state_connection(call)?;
    let mut connection = call.lock(&connection)?;
    match op {
        "get" => {
            let key = managed_ide_key(payload)?;
            let value = connection
                .query_row(
                    "SELECT value_json FROM managed_ide_state WHERE partition = ?1 AND key = ?2",
                    (&partition, &key),
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .map_err(|error| {
                    PluginApiError::internal(format!("managed IDE state get: {error}"))
                })?;
            value
                .map(|raw| {
                    serde_json::from_str(&raw).map_err(|error| {
                        PluginApiError::internal(format!(
                            "managed IDE state contains invalid JSON: {error}"
                        ))
                    })
                })
                .transpose()
                .map(|value| value.unwrap_or(Value::Null))
        }
        "set" => {
            let key = managed_ide_key(payload)?;
            let value = payload.get("value").cloned().unwrap_or(Value::Null);
            let encoded = serde_json::to_string(&value)
                .map_err(|error| PluginApiError::invalid(format!("encode state value: {error}")))?;
            if encoded.len() > MAX_MANAGED_IDE_STATE_BYTES {
                return Err(PluginApiError::invalid(format!(
                    "managed IDE state value exceeds {MAX_MANAGED_IDE_STATE_BYTES} bytes"
                )));
            }
            let transaction = connection.transaction().map_err(|error| {
                PluginApiError::internal(format!("managed IDE state transaction: {error}"))
            })?;
            let current_usage: i64 = transaction
                .query_row(
                    "SELECT COALESCE(SUM(length(value_json)), 0) FROM managed_ide_state
                     WHERE partition = ?1 AND key <> ?2",
                    (&partition, &key),
                    |row| row.get(0),
                )
                .map_err(|error| {
                    PluginApiError::internal(format!("managed IDE state usage: {error}"))
                })?;
            if current_usage.saturating_add(encoded.len() as i64)
                > MAX_MANAGED_IDE_STATE_BYTES as i64
            {
                return Err(PluginApiError::invalid(format!(
                    "managed IDE state partition exceeds {MAX_MANAGED_IDE_STATE_BYTES} bytes"
                )));
            }
            transaction
                .execute(
                    "INSERT INTO managed_ide_state (partition, key, value_json, updated_at)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(partition, key) DO UPDATE SET
                       value_json = excluded.value_json,
                       updated_at = excluded.updated_at",
                    (
                        &partition,
                        &key,
                        &encoded,
                        chrono::Utc::now().timestamp_millis(),
                    ),
                )
                .map_err(|error| {
                    PluginApiError::internal(format!("managed IDE state set: {error}"))
                })?;
            transaction.commit().map_err(|error| {
                PluginApiError::internal(format!("managed IDE state commit: {error}"))
            })?;
            Ok(Value::Null)
        }
        "delete" => {
            let key = managed_ide_key(payload)?;
            connection
                .execute(
                    "DELETE FROM managed_ide_state WHERE partition = ?1 AND key = ?2",
                    (&partition, &key),
                )
                .map_err(|error| {
                    PluginApiError::internal(format!("managed IDE state delete: {error}"))
                })?;
            Ok(Value::Null)
        }
        "keys" => {
            let mut statement = connection
                .prepare("SELECT key FROM managed_ide_state WHERE partition = ?1 ORDER BY key ASC")
                .map_err(|error| {
                    PluginApiError::internal(format!("managed IDE state keys: {error}"))
                })?;
            let keys = statement
                .query_map([partition.as_str()], |row| row.get::<_, String>(0))
                .map_err(|error| {
                    PluginApiError::internal(format!("managed IDE state keys: {error}"))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|error| {
                    PluginApiError::internal(format!("managed IDE state keys: {error}"))
                })?;
            Ok(json!(keys))
        }
        "clear" => {
            connection
                .execute(
                    "DELETE FROM managed_ide_state WHERE partition = ?1",
                    [partition],
                )
                .map_err(|error| {
                    PluginApiError::internal(format!("managed IDE state clear: {error}"))
                })?;
            Ok(Value::Null)
        }
        _ => Err(PluginApiError::not_supported(&format!(
            "managedIdeState:{op}"
        ))),
    }
}

fn handle_managed_ide_secrets(
    call: &StorageCall<'_>,
    op: &str,
    payload: &Value,
) -> std::result::Result<Value, PluginApiError> {
    let partition = managed_ide_partition(payload)?;
    let namespace = managed_ide_secret_namespace(call.plugin_id, &partition);
    // Enforce the account-lock gate before touching either keyring or SQLite,
    // and NEVER hold a SQLite connection mutex across OS keyring I/O.
    call.check()?;
    match op {
        "get" => {
            let key = managed_ide_key(payload)?;
            let _operation = call.lock_storage()?;
            cognia_secrets::keyring_secrets::get(&namespace, &key)
                .map(|value| value.map_or(Value::Null, Value::String))
                .map_err(|error| {
                    PluginApiError::from_secret_store("managed IDE secrets get", error)
                })
        }
        "set" => {
            let key = managed_ide_key(payload)?;
            let value = payload_str(payload, "value")?;
            let connection = managed_ide_state_connection(call)?;
            let _operation = call.lock_storage()?;
            call.lock(&connection)?.execute(
                "INSERT OR IGNORE INTO managed_ide_secret_keys (partition, key) VALUES (?1, ?2)",
                (&partition, &key),
            ).map_err(|error| PluginApiError::internal(format!("managed IDE secret index set: {error}")))?;
            // An incomplete reservation is pruned by keys(). Never clear a
            // previous value to compensate for a failed replacement.
            call.check()?;
            cognia_secrets::keyring_secrets::set(&namespace, &key, &value).map_err(|error| {
                PluginApiError::from_secret_store("managed IDE secrets set", error)
            })?;
            Ok(Value::Null)
        }
        "delete" => {
            let key = managed_ide_key(payload)?;
            let connection = managed_ide_state_connection(call)?;
            let _operation = call.lock_storage()?;
            cognia_secrets::keyring_secrets::clear(&namespace, &key).map_err(|error| {
                PluginApiError::from_secret_store("managed IDE secrets delete", error)
            })?;
            call.lock(&connection)?
                .execute(
                    "DELETE FROM managed_ide_secret_keys WHERE partition = ?1 AND key = ?2",
                    (&partition, &key),
                )
                .map_err(|error| {
                    PluginApiError::internal(format!("managed IDE secret index delete: {error}"))
                })?;
            Ok(Value::Null)
        }
        "keys" => {
            let connection = managed_ide_state_connection(call)?;
            let _operation = call.lock_storage()?;
            let keys = {
                let guard = call.lock(&connection)?;
                let mut statement = guard
                    .prepare(
                        "SELECT key FROM managed_ide_secret_keys WHERE partition = ?1 ORDER BY key ASC",
                    )
                    .map_err(|error| {
                        PluginApiError::internal(format!("managed IDE secret index keys: {error}"))
                    })?;
                let rows = statement
                    .query_map([partition.as_str()], |row| row.get::<_, String>(0))
                    .map_err(|error| {
                        PluginApiError::internal(format!("managed IDE secret index keys: {error}"))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .map_err(|error| {
                        PluginApiError::internal(format!("managed IDE secret index keys: {error}"))
                    })?;
                rows
            };
            let mut live_keys = Vec::with_capacity(keys.len());
            let mut stale_keys = Vec::new();
            for key in keys {
                call.check()?;
                match cognia_secrets::keyring_secrets::get(&namespace, &key) {
                    Ok(Some(_)) => live_keys.push(key),
                    Ok(None) => stale_keys.push(key),
                    Err(error) => {
                        return Err(PluginApiError::from_secret_store(
                            "managed IDE secrets enumerate",
                            error,
                        ));
                    }
                }
            }
            if !stale_keys.is_empty() {
                let mut guard = call.lock(&connection)?;
                let tx = guard.transaction().map_err(|error| {
                    PluginApiError::internal(format!(
                        "managed IDE secret index reconcile tx: {error}"
                    ))
                })?;
                for key in stale_keys {
                    tx.execute(
                        "DELETE FROM managed_ide_secret_keys
                         WHERE partition = ?1 AND key = ?2",
                        (&partition, &key),
                    )
                    .map_err(|error| {
                        PluginApiError::internal(format!(
                            "managed IDE secret index reconcile: {error}"
                        ))
                    })?;
                }
                tx.commit().map_err(|error| {
                    PluginApiError::internal(format!(
                        "managed IDE secret index reconcile commit: {error}"
                    ))
                })?;
            }
            Ok(json!(live_keys))
        }
        _ => Err(PluginApiError::not_supported(&format!(
            "managedIdeSecrets:{op}"
        ))),
    }
}

#[cfg(feature = "tauri-host")]
const MAX_CLIPBOARD_IMAGE_BYTES: usize = 32 * 1024 * 1024;
#[cfg(feature = "tauri-host")]
const MAX_CLIPBOARD_IMAGE_DIM: u32 = 16_384;

#[cfg(feature = "tauri-host")]
fn encode_rgba_png(rgba: &[u8], width: u32, height: u32) -> std::result::Result<Vec<u8>, PluginApiError> {
    use image::ImageEncoder;
    if width == 0 || height == 0 || width > MAX_CLIPBOARD_IMAGE_DIM || height > MAX_CLIPBOARD_IMAGE_DIM {
        return Err(PluginApiError::invalid("clipboard:readImage invalid image dimensions"));
    }
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| PluginApiError::invalid("clipboard:readImage dimensions overflow"))?;
    if rgba.len() != expected {
        return Err(PluginApiError::internal("clipboard:readImage buffer size mismatch"));
    }
    let mut out = Vec::new();
    image::codecs::png::PngEncoder::new(&mut out)
        .write_image(rgba, width, height, image::ExtendedColorType::Rgba8)
        .map_err(|e| PluginApiError::internal(format!("clipboard:readImage encode png: {e}")))?;
    Ok(out)
}

#[cfg(feature = "tauri-host")]
fn decode_image_rgba(
    bytes: &[u8],
    format: Option<&str>,
) -> std::result::Result<(Vec<u8>, u32, u32), PluginApiError> {
    if bytes.is_empty() {
        return Err(PluginApiError::invalid("clipboard:writeImage data must not be empty"));
    }
    if bytes.len() > MAX_CLIPBOARD_IMAGE_BYTES {
        return Err(PluginApiError::invalid(format!(
            "clipboard:writeImage exceeds {MAX_CLIPBOARD_IMAGE_BYTES}-byte limit"
        )));
    }
    let decoded = match format {
        Some("png") => image::load_from_memory_with_format(bytes, image::ImageFormat::Png),
        Some("jpeg") | Some("jpg") => {
            image::load_from_memory_with_format(bytes, image::ImageFormat::Jpeg)
        }
        Some(other) => {
            return Err(PluginApiError::invalid(format!(
                "clipboard:writeImage unsupported format: {other}"
            )));
        }
        None => image::load_from_memory(bytes),
    }
    .map_err(|e| PluginApiError::invalid(format!("clipboard:writeImage decode: {e}")))?;
    let width = decoded.width();
    let height = decoded.height();
    if width == 0 || height == 0 || width > MAX_CLIPBOARD_IMAGE_DIM || height > MAX_CLIPBOARD_IMAGE_DIM {
        return Err(PluginApiError::invalid("clipboard:writeImage invalid image dimensions"));
    }
    let rgba = decoded.into_rgba8().into_raw();
    Ok((rgba, width, height))
}

#[cfg(feature = "tauri-host")]
async fn handle_clipboard(
    app: &AppHandle,
    op: &str,
    payload: &Value,
) -> std::result::Result<Value, PluginApiError> {
    match op {
        "readText" => {
            let text = app
                .clipboard()
                .read_text()
                .map_err(|e| PluginApiError::internal(format!("clipboard:readText: {e}")))?;
            Ok(Value::String(text))
        }
        "writeText" => {
            let text = payload_str(payload, "text")?;
            app.clipboard()
                .write_text(text)
                .map_err(|e| PluginApiError::internal(format!("clipboard:writeText: {e}")))?;
            Ok(Value::Null)
        }
        "readImage" => match app.clipboard().read_image() {
            Ok(img) => {
                let png = encode_rgba_png(img.rgba(), img.width(), img.height())?;
                Ok(encode_binary_payload(png, payload))
            }
            Err(_) => Ok(Value::Null),
        },
        "writeImage" => {
            let data = decode_binary_payload(payload, "data", None, "clipboard:writeImage")?;
            let format = payload.get("format").and_then(Value::as_str);
            let (rgba, width, height) = decode_image_rgba(&data, format)?;
            let image = tauri::image::Image::new_owned(rgba, width, height);
            app.clipboard()
                .write_image(&image)
                .map_err(|e| PluginApiError::internal(format!("clipboard:writeImage: {e}")))?;
            Ok(Value::Null)
        }
        "hasText" => {
            let has = app
                .clipboard()
                .read_text()
                .map(|t| !t.is_empty())
                .unwrap_or(false);
            Ok(Value::Bool(has))
        }
        "hasImage" => {
            let has = app
                .clipboard()
                .read_image()
                .map(|img| !img.rgba().is_empty())
                .unwrap_or(false);
            Ok(Value::Bool(has))
        }
        "clear" => {
            app.clipboard()
                .clear()
                .map_err(|e| PluginApiError::internal(format!("clipboard:clear: {e}")))?;
            Ok(Value::Null)
        }
        _ => Err(PluginApiError::not_supported(&format!("clipboard:{op}"))),
    }
}

#[cfg(feature = "tauri-host")]
async fn handle_window(
    app: &AppHandle,
    state: &PluginRuntimeState,
    plugin_id: &str,
    op: &str,
    payload: &Value,
) -> std::result::Result<Value, PluginApiError> {
    use super::window_ops;
    let into_err = |e: PluginError| match e {
        PluginError::PermissionDenied { permission, .. } => {
            PluginApiError::permission_denied(permission)
        }
        PluginError::InvalidArgument(msg) => PluginApiError::invalid(msg),
        other => PluginApiError::internal(other.to_string()),
    };
    let window_id = payload
        .get("windowId")
        .and_then(Value::as_str)
        .unwrap_or("main");
    match op {
        "create" => {
            let options = payload.get("options").cloned().unwrap_or(Value::Null);
            window_ops::plugin_window_create(app, state, plugin_id, &options)
                .await
                .map(Value::String)
                .map_err(into_err)
        }
        "close" | "show" | "hide" | "focus" | "center" | "setTitle" | "setSize" | "setPosition"
        | "getSize" | "getPosition" | "isMaximized" | "minimize" | "maximize" | "unmaximize"
        | "setAlwaysOnTop" => window_ops::plugin_window_op(app, plugin_id, window_id, op, payload)
            .await
            .map_err(into_err),
        _ => Err(PluginApiError::not_supported(&format!("window:{op}"))),
    }
}

/// Per-plugin egress gate for domain, scheme, port, method and path. A plugin that
/// declared no allowlist is denied by default. Fail-closed on an unparseable
/// URL / host.
pub(crate) fn guard_network_request(
    state: &PluginRuntimeState,
    plugin_id: &str,
    url: &str,
    method: &str,
) -> std::result::Result<(), PluginApiError> {
    let parsed = url::Url::parse(url).ok();
    match parsed
        .as_ref()
        .and_then(|parsed| Some((parsed, parsed.host_str()?)))
    {
        Some((parsed, _)) if state.network_request_allowed(plugin_id, parsed, method) => Ok(()),
        Some((_, host)) => Err(PluginApiError::permission_denied(format!(
            "network policy denied {method} egress to {host} for plugin {plugin_id}"
        ))),
        None => Err(PluginApiError::invalid(format!(
            "network: cannot extract host from URL: {url}"
        ))),
    }
}

fn network_http_client(url: &str) -> std::result::Result<reqwest::Client, PluginApiError> {
    cognia_net::proxy_config::ensure_crypto_provider();
    let builder = reqwest::Client::builder().user_agent("cognia-plugin-network/0.1");
    let (builder, _) = cognia_net::proxy_config::apply_reqwest_policy(builder, url)
        .map_err(|error| PluginApiError::internal(error.to_string()))?;
    builder
        .build()
        .map_err(|e| PluginApiError::internal(format!("network: http client init: {e}")))
}

/// Per-hop egress check for redirects. A redirect is a new request to a new
/// URL, so it passes the same allowlist as the first one; the denial is kept so
/// callers can surface it as PERMISSION_DENIED instead of a transport error.
struct RedirectGuard<'a> {
    state: &'a PluginRuntimeState,
    plugin_id: &'a str,
    denied: std::sync::Mutex<Option<PluginApiError>>,
}

impl<'a> RedirectGuard<'a> {
    fn new(state: &'a PluginRuntimeState, plugin_id: &'a str) -> Self {
        Self {
            state,
            plugin_id,
            denied: std::sync::Mutex::new(None),
        }
    }

    // Only an exact local host declaration grants local access. An ordinary
    // public hostname must still pass the checked DNS path even if listed.
    // A port of the plugin's own persistent process counts as declared too.
    fn explicit_local(&self, url: &url::Url) -> bool {
        if crate::persistent_processes::reaches_own_process(self.state, self.plugin_id, url) {
            return true;
        }
        let Some(host) = url.host_str() else {
            return false;
        };
        let host = host.trim_end_matches('.');
        if host == "169.254.169.254"
            || !(cognia_net::guarded_http::host_is_private(url.as_str())
                || host.ends_with(".local"))
        {
            return false;
        }
        self.state
            .network_allowlist
            .read()
            .get(self.plugin_id)
            .is_some_and(|domains| {
                domains.iter().any(|domain| {
                    domain
                        .trim()
                        .trim_end_matches('.')
                        .eq_ignore_ascii_case(host)
                })
            })
    }

    fn authorize(&self, url: &url::Url, method: &str) -> std::result::Result<(), String> {
        guard_network_request(self.state, self.plugin_id, url.as_str(), method).map_err(|error| {
            let message = error.message.clone();
            *self.denied.lock().unwrap_or_else(|p| p.into_inner()) = Some(error);
            message
        })
    }

    /// The recorded hop denial wins over the transport error it caused.
    fn error(&self, op: &str, error: String) -> PluginApiError {
        self.denied
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
            .unwrap_or_else(|| PluginApiError::internal(format!("{op}: {error}")))
    }
}

/// Send a plugin download/upload request with checked redirects: every hop is
/// re-authorized and a cross-origin hop drops all credential headers.
async fn send_plugin_request(
    guard: &RedirectGuard<'_>,
    op: &str,
    request: reqwest::Request,
) -> std::result::Result<reqwest::Response, PluginApiError> {
    cognia_net::guarded_http::send_with_checked_redirects(
        request,
        |_| {
            Ok(reqwest::Client::builder()
                .timeout(std::time::Duration::from_millis(
                    cognia_net::http_client::MAX_HTTP_TIMEOUT_MS,
                ))
                .user_agent("cognia-plugin-network/0.1"))
        },
        |url| guard.explicit_local(url),
        |next| guard.authorize(next.url(), next.method().as_str()),
    )
    .await
    .map_err(|error| guard.error(op, error))
}

/// Optional `headers` map a plugin may attach to a download/upload request.
fn payload_headers(payload: &Value) -> HashMap<String, String> {
    payload
        .get("headers")
        .and_then(|h| serde_json::from_value::<HashMap<String, String>>(h.clone()).ok())
        .unwrap_or_default()
}

/// Extract a positive bounded timeout from `options.timeout` (milliseconds).
fn extract_network_timeout_ms(options: &Value) -> Option<u64> {
    options
        .get("timeout")
        .and_then(Value::as_u64)
        .filter(|&ms| ms > 0)
        .map(|ms| ms.min(cognia_net::http_client::MAX_HTTP_TIMEOUT_MS))
}

/// Format a text HTTP response body according to `options.responseType` and
/// `content-type`, matching the browser `parseBrowserResponse` contract.
fn decode_network_response_body(
    body: String,
    headers: &HashMap<String, String>,
    response_type: Option<&str>,
) -> std::result::Result<Value, PluginApiError> {
    match response_type {
        Some("text") => Ok(Value::String(body)),
        Some("json") => {
            if body.trim().is_empty() {
                Ok(Value::Null)
            } else {
                serde_json::from_str(&body).map_err(|e| {
                    PluginApiError::invalid(format!("network:fetch invalid json response: {e}"))
                })
            }
        }
        _ => {
            let is_json = headers.iter().any(|(k, v)| {
                k.eq_ignore_ascii_case("content-type")
                    && (v.to_ascii_lowercase().contains("application/json")
                        || v.to_ascii_lowercase().contains("+json"))
            });
            if is_json && !body.trim().is_empty() {
                if let Ok(parsed) = serde_json::from_str::<Value>(&body) {
                    return Ok(parsed);
                }
            }
            Ok(Value::String(body))
        }
    }
}

async fn handle_network(
    state: &PluginRuntimeState,
    plugin_id: &str,
    op: &str,
    payload: &Value,
    binding: Option<&StorageBinding>,
) -> std::result::Result<Value, PluginApiError> {
    use cognia_net::http_client::HttpRequest as TauriHttpRequest;
    match op {
        "fetch" => {
            let url = payload_str(payload, "url")?;
            let options = payload.get("options").cloned().unwrap_or(Value::Null);
            let method = options
                .get("method")
                .and_then(Value::as_str)
                .unwrap_or("GET")
                .to_string();
            guard_network_request(state, plugin_id, &url, &method)?;
            let headers: Option<HashMap<String, String>> = options
                .get("headers")
                .and_then(|h| serde_json::from_value(h.clone()).ok());
            let body = options.get("body").and_then(|b| match b {
                Value::String(s) => Some(s.clone()),
                Value::Null => None,
                other => Some(other.to_string()),
            });
            let timeout_ms = extract_network_timeout_ms(&options);
            let response_type = options.get("responseType").and_then(Value::as_str);

            if matches!(response_type, Some("blob" | "arraybuffer")) {
                use base64::Engine;
                let parsed_method = reqwest::Method::from_bytes(method.to_ascii_uppercase().as_bytes())
                    .map_err(|_| {
                        PluginApiError::invalid(format!("network:fetch bad method: {method}"))
                    })?;
                let client = network_http_client(&url)?;
                let mut req_builder = client.request(parsed_method, &url).timeout(
                    std::time::Duration::from_millis(
                        timeout_ms.unwrap_or(cognia_net::http_client::DEFAULT_HTTP_TIMEOUT_MS),
                    ),
                );
                if let Some(hdrs) = headers {
                    for (k, v) in hdrs {
                        req_builder = req_builder.header(k, v);
                    }
                }
                if let Some(b) = body {
                    req_builder = req_builder.body(b);
                }
                let request = req_builder
                    .build()
                    .map_err(|e| PluginApiError::internal(format!("network:fetch: {e}")))?;
                let guard = RedirectGuard::new(state, plugin_id);
                let resp = send_plugin_request(&guard, "network:fetch", request).await?;
                let status = resp.status();
                let resp_headers: HashMap<String, String> = resp
                    .headers()
                    .iter()
                    .filter_map(|(k, v)| {
                        v.to_str()
                            .ok()
                            .map(|val| (k.as_str().to_string(), val.to_string()))
                    })
                    .collect();
                let bytes = cognia_net::http_download::read_bounded_response(
                    resp,
                    cognia_net::http_client::MAX_PLUGIN_RESPONSE_BYTES,
                )
                .await
                .map_err(|e| PluginApiError::internal(format!("network:fetch body: {e}")))?;
                let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                return Ok(json!({
                    "ok": status.is_success(),
                    "status": status.as_u16(),
                    "statusText": status.canonical_reason().unwrap_or(""),
                    "headers": resp_headers,
                    "data": b64,
                    "bodyEncoding": "base64",
                }));
            }

            let req = TauriHttpRequest {
                url,
                method,
                headers,
                body,
                timeout_ms,
                allow_invalid_certificates: None,
            };
            let guard = RedirectGuard::new(state, plugin_id);
            let resp = cognia_net::http_client::http_request_checked(
                req,
                |url| guard.explicit_local(url),
                |url, method| guard.authorize(url, method),
            )
            .await
            .map_err(|e| guard.error("network:fetch", e))?;
            let ok = (200..300).contains(&resp.status);
            let status_text = reqwest::StatusCode::from_u16(resp.status)
                .ok()
                .and_then(|s| s.canonical_reason())
                .unwrap_or("");
            let data = decode_network_response_body(resp.body, &resp.headers, response_type)?;
            Ok(json!({
                "ok": ok,
                "status": resp.status,
                "statusText": status_text,
                "headers": resp.headers,
                "data": data,
            }))
        }
        "cancelDownload" => {
            crate::endpoints::stop_call(
                state,
                plugin_id,
                "download",
                &payload_str(payload, "callId")?,
            );
            Ok(Value::Null)
        }
        "download" => {
            let url = payload_str(payload, "url")?;
            let dest_rel = payload_str(payload, "destPath")?;
            guard_network_request(state, plugin_id, &url, "GET")?;
            let cancelled = || PluginApiError::new("CANCELLED", "Download cancelled");
            let storage = storage_owner(state, plugin_id, binding)?;
            let permission = binding.and_then(|_| required_permission("network", op));
            let (mut stopped, _call) = {
                let _live = crate::plugin_db::current_opener(state, plugin_id, &storage)?;
                crate::endpoints::register_call(state, plugin_id, "download", payload)
                    .ok_or_else(cancelled)?
            };
            let transfer = async {
                let owner = state.clone();
                let plugin = plugin_id.to_owned();
                let relative = dest_rel.clone();
                tokio::task::spawn_blocking(move || {
                    let root =
                        crate::plugin_data::inspect_data_dir(&owner, &plugin).map_err(|error| {
                            PluginApiError::internal(format!("plugin data folder: {error}"))
                        })?;
                    resolve_under(root, &relative)
                })
                .await
                .map_err(|e| PluginApiError::internal(format!("network:download path: {e}")))??;
                let client = network_http_client(&url)?;
                let mut req = client.get(&url);
                for (k, v) in payload_headers(payload) {
                    req = req.header(k, v);
                }
                let request = req
                    .build()
                    .map_err(|e| PluginApiError::internal(format!("network:download: {e}")))?;
                let guard = RedirectGuard::new(state, plugin_id);
                let resp = send_plugin_request(&guard, "network:download", request).await?;
                if !resp.status().is_success() {
                    return Err(PluginApiError::internal(format!(
                        "network:download: HTTP {}",
                        resp.status().as_u16()
                    )));
                }
                let content_type = resp
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string);
                let bytes = cognia_net::http_download::read_bounded_response(
                    resp,
                    cognia_net::guarded_http::MAX_DOWNLOAD_BYTES,
                )
                .await
                .map_err(|e| PluginApiError::internal(format!("network:download body: {e}")))?;
                Ok::<_, PluginApiError>((bytes, content_type))
            };
            let (bytes, content_type) = tokio::select! {
                biased;
                _ = &mut stopped => return Err(cancelled()),
                result = transfer => result?,
            };
            let size = bytes.len();
            let owner = state.clone();
            let plugin = plugin_id.to_owned();
            let saved = tokio::task::spawn_blocking(move || {
                let call = StorageCall {
                    state: &owner,
                    plugin_id: &plugin,
                    owner: &storage,
                    permission,
                };
                let mut check = || match stopped.try_recv() {
                    Err(tokio::sync::oneshot::error::TryRecvError::Empty) => Ok(()),
                    _ => Err(cancelled()),
                };
                check()?;
                let _saving = call.lock_storage()?;
                check()?;
                let root = plugin_files_dir(&owner, &plugin)?;
                resolve_under(root.clone(), &dest_rel)?;
                check()?;
                crate::contained_path::create_download_file(&root, &dest_rel, &bytes)
                    .map_err(|e| PluginApiError::internal(format!("network:download write: {e}")))
            })
            .await
            .map_err(|e| PluginApiError::internal(format!("network:download worker: {e}")))??;
            Ok(json!({
                "path": saved,
                "confirmation": "written",
                "size": size,
                "contentType": content_type,
            }))
        }
        // Upload a file FROM the plugin sandbox to a remote URL. Raw body by
        // default; multipart/form-data when `fieldName` is supplied.
        "upload" => {
            let url = payload_str(payload, "url")?;
            let file_rel = payload_str(payload, "filePath")?;
            let method_str = payload
                .get("method")
                .and_then(Value::as_str)
                .unwrap_or("POST")
                .to_uppercase();
            let method = reqwest::Method::from_bytes(method_str.as_bytes()).map_err(|_| {
                PluginApiError::invalid(format!("network:upload: bad method {method_str}"))
            })?;
            guard_network_request(state, plugin_id, &url, method.as_str())?;
            let file_content_policy = payload
                .get("fileContentPolicy")
                .and_then(Value::as_str)
                .unwrap_or("block");
            if file_content_policy != "allow" {
                return Err(PluginApiError::permission_denied(
                    "network:upload file content is blocked; set fileContentPolicy=allow and declare dataClassification",
                ));
            }
            if payload
                .get("dataClassification")
                .and_then(Value::as_str)
                .is_none_or(str::is_empty)
            {
                return Err(PluginApiError::permission_denied(
                    "network:upload requires dataClassification when fileContentPolicy=allow",
                ));
            }
            let storage = storage_owner(state, plugin_id, binding)?;
            let permission = binding.and_then(|_| required_permission("network", op));
            let worker = state.clone();
            let plugin = plugin_id.to_owned();
            let source = Arc::clone(&storage);
            let (src, bytes) = tokio::task::spawn_blocking(move || {
                let call = StorageCall {
                    state: &worker,
                    plugin_id: &plugin,
                    owner: &source,
                    permission,
                };
                let _reading = call.lock_storage()?;
                let root = plugin_files_dir(&worker, &plugin)?;
                let src = resolve_under(root.clone(), &file_rel)?;
                let bytes = crate::contained_path::read_existing_plugin_file_bounded(
                    &root,
                    &file_rel,
                    MAX_PLUGIN_FS_READ_BYTES,
                )
                .map_err(|e| {
                    PluginApiError::internal(format!("network:upload read {file_rel}: {e}"))
                })?;
                Ok::<_, PluginApiError>((src, bytes))
            })
            .await
            .map_err(|e| PluginApiError::internal(format!("network:upload worker: {e}")))??;
            drop(crate::plugin_db::current_opener(
                state, plugin_id, &storage,
            )?);

            let client = network_http_client(&url)?;
            let mut req = client.request(method, &url);
            for (k, v) in payload_headers(payload) {
                req = req.header(k, v);
            }
            req = match payload.get("fieldName").and_then(Value::as_str) {
                Some(field) => {
                    let file_name = src
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("upload.bin")
                        .to_string();
                    let part = reqwest::multipart::Part::bytes(bytes).file_name(file_name);
                    req.multipart(reqwest::multipart::Form::new().part(field.to_string(), part))
                }
                None => req.body(bytes),
            };
            let request = req
                .build()
                .map_err(|e| PluginApiError::internal(format!("network:upload: {e}")))?;
            let guard = RedirectGuard::new(state, plugin_id);
            let resp = send_plugin_request(&guard, "network:upload", request).await?;
            let status = resp.status().as_u16();
            let headers: HashMap<String, String> = resp
                .headers()
                .iter()
                .filter_map(|(k, v)| v.to_str().ok().map(|s| (k.to_string(), s.to_string())))
                .collect();
            let bytes = cognia_net::http_download::read_bounded_response(
                resp,
                cognia_net::http_client::MAX_PLUGIN_RESPONSE_BYTES,
            )
            .await
            .map_err(|e| PluginApiError::internal(format!("network:upload body: {e}")))?;
            let data = String::from_utf8_lossy(&bytes);
            let data = data.trim_start_matches('\u{feff}');
            Ok(json!({
                "ok": (200..300).contains(&status),
                "status": status,
                "statusText": "",
                "headers": headers,
                "data": data,
            }))
        }
        _ => Err(PluginApiError::not_supported(&format!("network:{op}"))),
    }
}

const MAX_EXTERNAL_URL_LENGTH: usize = 4096;

const FORBIDDEN_EXTERNAL_URL_SCHEMES: &[&str] = &[
    "http",
    "file",
    "filesystem",
    "javascript",
    "jscript",
    "livescript",
    "ecmascript",
    "data",
    "blob",
    "vbscript",
    "about",
    "view-source",
    "chrome",
    "chrome-extension",
    "moz-extension",
    "edge",
    "devtools",
    "tauri",
    "ipc",
    "asset",
    "cognia",
    "shell",
    "cmd",
    "applescript",
    "ms-msdt",
    "ms-appinstaller",
    "ms-officecmd",
    "ms-word",
    "ms-excel",
    "ms-powerpoint",
    "ms-visio",
    "ms-access",
    "ms-project",
    "ms-publisher",
    "ms-settings",
    "ms-windows-store",
    "ms-cxh",
    "search-ms",
    "mhtml",
    "its",
    "mk",
    "res",
    "hcp",
    "smb",
    "ssh",
    "telnet",
    "ftp",
    "sftp",
    "ldap",
    "ldaps",
    "afp",
    "nfs",
    "dav",
    "davs",
    "webdav",
    "rdp",
    "vnc",
    "jnlp",
    "jar",
    "ws",
    "wss",
];

fn is_valid_external_scheme_name(scheme: &str) -> bool {
    let bytes = scheme.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 || !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'+' | b'.' | b'-'))
}

fn validate_plugin_external_url(
    raw_url: &str,
    declared_schemes: &[String],
) -> std::result::Result<url::Url, PluginApiError> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_EXTERNAL_URL_LENGTH {
        return Err(PluginApiError::invalid(format!(
            "External URL must be non-empty and at most {MAX_EXTERNAL_URL_LENGTH} characters"
        )));
    }
    if trimmed
        .chars()
        .any(|c| (c as u32) <= 0x1f || (c as u32) == 0x7f)
    {
        return Err(PluginApiError::invalid(
            "External URL must not contain control characters",
        ));
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| PluginApiError::invalid("External URL is malformed"))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(PluginApiError::invalid(
            "External URL must not contain embedded credentials",
        ));
    }
    let scheme = parsed.scheme().to_ascii_lowercase();
    if FORBIDDEN_EXTERNAL_URL_SCHEMES.contains(&scheme.as_str()) {
        return Err(PluginApiError::permission_denied(format!(
            "External URL scheme '{scheme}:' is not allowed"
        )));
    }
    let scheme_allowed = scheme == "https"
        || declared_schemes.iter().any(|raw| {
            let trimmed_raw = raw.trim();
            let normalized = trimmed_raw.strip_suffix(':').unwrap_or(trimmed_raw).to_ascii_lowercase();
            is_valid_external_scheme_name(&normalized)
                && !FORBIDDEN_EXTERNAL_URL_SCHEMES.contains(&normalized.as_str())
                && normalized == scheme
        });
    if !scheme_allowed {
        return Err(PluginApiError::permission_denied(format!(
            "External URL scheme '{scheme}:' is not declared in manifest.allowedExternalSchemes"
        )));
    }
    if scheme == "https" && parsed.host_str().is_none_or(|h| h.is_empty()) {
        return Err(PluginApiError::invalid(
            "HTTPS external URL requires a hostname",
        ));
    }
    Ok(parsed)
}

async fn handle_ui(
    app: Option<&AppHandle>,
    state: &PluginRuntimeState,
    plugin_id: &str,
    op: &str,
    payload: &Value,
) -> std::result::Result<Value, PluginApiError> {
    #[cfg(feature = "tauri-host")]
    use tauri::Manager;
    #[cfg(feature = "tauri-host")]
    use tauri_plugin_opener::OpenerExt;
    match op {
        "openExternalUrl" => {
            let raw_url = payload_str(payload, "url")?;
            let declared = {
                // Disabled, uninstalled, or errored local plugins must never open external URLs (F2-4).
                if let Some(status) = state
                    .plugins
                    .read()
                    .get(plugin_id)
                    .map(|record| record.snapshot.status.clone())
                {
                    if matches!(status.as_str(), "disabled" | "uninstalled" | "error") {
                        return Err(PluginApiError::permission_denied(format!(
                            "plugin '{plugin_id}' is not active (status: {status})"
                        )));
                    }
                }
                #[allow(unused_mut)]
                let mut extra_roots: Vec<PathBuf> = Vec::new();
                #[cfg(feature = "tauri-host")]
                if let Some(app_handle) = app {
                    if let Ok(app_data) = app_handle.path().app_data_dir() {
                        extra_roots.push(app_data.join("cognia").join("plugins"));
                    }
                }
                state.allowed_external_schemes_with_extra_dirs(plugin_id, &extra_roots)
            };
            let parsed = validate_plugin_external_url(&raw_url, &declared)?;
            let app = app.ok_or_else(|| PluginApiError::not_supported("ui:openExternalUrl"))?;
            #[cfg(not(feature = "tauri-host"))]
            {
                let _ = parsed;
                match *app {}
            }
            #[cfg(feature = "tauri-host")]
            {
                app.opener()
                    .open_url(parsed.as_str(), None::<&str>)
                    .map_err(|e| PluginApiError::internal(format!("ui:openExternalUrl: {e}")))?;
                Ok(json!({ "opened": true }))
            }
        }
        _ => Err(PluginApiError::not_supported(&format!("ui:{op}"))),
    }
}

/// Both launch modes require a declared `manifest.shellCommands` entry and
/// their own native grant. Run the program directly with a cleared environment.
async fn handle_shell(
    app: Option<&AppHandle>,
    state: &PluginRuntimeState,
    plugin_id: &str,
    op: &str,
    payload: &Value,
) -> std::result::Result<Value, PluginApiError> {
    #[cfg(feature = "tauri-host")]
    use tauri_plugin_opener::OpenerExt;
    match op {
        "read" | "write" | "kill" | "wait" | "release" => {
            let id = payload_str(payload, "id")?;
            crate::process_ops::handle(state, plugin_id, &id, op, payload).await
        }
        "execute" | "spawn" => {
            // `command` is the PROGRAM name (the allowlist key); arguments are
            // passed explicitly via `options.args` and never interpreted by a
            // shell, so a declared `echo` can't smuggle `&& rm -rf` through the
            // command string.
            let command = payload_str(payload, "command")?;
            if !state.shell_command_allowed(plugin_id, &command) {
                return Err(PluginApiError::permission_denied(format!(
                    "shell:{op} denied: '{command}' is not in plugin {plugin_id}'s declared shellCommands allowlist"
                )));
            }
            if op == "spawn" {
                return crate::process_ops::spawn(state, plugin_id, &command, payload);
            }
            let options = payload.get("options").cloned().unwrap_or(Value::Null);
            let args: Vec<String> = options
                .get("args")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let cwd = options.get("cwd").and_then(Value::as_str).map(String::from);
            let env: HashMap<String, String> = options
                .get("env")
                .and_then(|e| serde_json::from_value(e.clone()).ok())
                .unwrap_or_default();
            let timeout_ms = options
                .get("timeout")
                .and_then(Value::as_u64)
                .unwrap_or(30_000);
            run_shell_exec(command, args, cwd, env, timeout_ms, plugin_id.to_string()).await
        }
        "open" => {
            let path = payload_str(payload, "path")?;
            let scoped = resolve_scoped(state, plugin_id, &path)?;
            let app = app.ok_or_else(|| PluginApiError::not_supported("shell:open"))?;
            #[cfg(not(feature = "tauri-host"))]
            {
                let _ = scoped;
                match *app {}
            }
            #[cfg(feature = "tauri-host")]
            {
                let scoped_str = scoped.to_string_lossy().into_owned();
                app.opener()
                    .open_path(scoped_str.clone(), None::<&str>)
                    .map_err(|e| PluginApiError::internal(format!("shell:open: {e}")))?;
                Ok(json!({ "opened": path }))
            }
        }
        "showInFolder" => {
            let path = payload_str(payload, "path")?;
            let scoped = resolve_scoped(state, plugin_id, &path)?;
            let app = app.ok_or_else(|| PluginApiError::not_supported("shell:showInFolder"))?;
            #[cfg(not(feature = "tauri-host"))]
            {
                let _ = scoped;
                match *app {}
            }
            #[cfg(feature = "tauri-host")]
            {
                app.opener()
                    .reveal_item_in_dir(&scoped)
                    .map_err(|e| PluginApiError::internal(format!("shell:showInFolder: {e}")))?;
                Ok(json!({ "revealed": path }))
            }
        }
        _ => Err(PluginApiError::not_supported(&format!("shell:{op}"))),
    }
}

/// Read at most `cap` bytes from `reader`, then drain remaining bytes to EOF
/// without buffering them so the child never blocks on a full OS pipe.
fn read_stream_capped<R: std::io::Read>(mut reader: R, cap: usize) -> Vec<u8> {
    let mut captured = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if captured.len() < cap {
                    let take = n.min(cap - captured.len());
                    captured.extend_from_slice(&buf[..take]);
                }
            }
        }
    }
    captured
}

pub(crate) fn shell_command(
    command: &str,
    args: &[String],
    cwd: Option<&str>,
    env: &HashMap<String, String>,
) -> (
    std::process::Command,
    cognia_net::proxy_config::application::OwnerRegistration,
) {
    let mut cmd = cognia_core::process_probe::background_command(command);
    cmd.args(args);
    if let Some(c) = cwd {
        cmd.current_dir(c);
    }
    cmd.env_clear();
    cmd.envs(crate::process_ops::system_root_env());
    // PATH is not a secret and is needed to resolve bare command names.
    if let Ok(path) = std::env::var("PATH") {
        cmd.env("PATH", path);
    }
    // A shell command grant is a network-capable grant: whatever the
    // plugin runs can open a socket. Give it the Host's proxy so it
    // takes the same route as every other outbound path — and, while
    // the policy is uninitialized or blocked, the same black hole, so
    // this is not the one child that escapes by being early.
    let (proxy_env, proxy) = cognia_net::proxy_config::application::child_network_env_for(
        cognia_net::proxy_config::application::OwnerKind::PluginProcess,
    );
    cmd.envs(proxy_env);
    // The caller's own env last: an explicit override still wins.
    for (k, v) in env {
        cmd.env(k, v);
    }
    (cmd, proxy)
}

/// Spawn an allow-listed command on a blocking pool, enforce a wall-clock
/// timeout, drain stdout/stderr concurrently with a memory cap (preventing OS
/// pipe deadlocks and OOM), and reap the child on timeout.
async fn run_shell_exec(
    command: String,
    args: Vec<String>,
    cwd: Option<String>,
    env: HashMap<String, String>,
    timeout_ms: u64,
    plugin_id: String,
) -> std::result::Result<Value, PluginApiError> {
    let bounded_timeout_ms = timeout_ms.clamp(1, MAX_SHELL_TIMEOUT_MS);
    let out = tokio::task::spawn_blocking(
        move || -> std::result::Result<(i32, String, String), String> {
            let (mut cmd, _proxy) = shell_command(&command, &args, cwd.as_deref(), &env);
            let mut child = cmd
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .map_err(|e| format!("spawn {command}: {e}"))?;

            // Take stdout/stderr and drain them concurrently BEFORE waiting so
            // output larger than the 64 KiB OS pipe buffer cannot deadlock.
            let stdout_handle = child
                .stdout
                .take()
                .map(|s| std::thread::spawn(move || read_stream_capped(s, MAX_SHELL_OUTPUT_BYTES)));
            let stderr_handle = child
                .stderr
                .take()
                .map(|s| std::thread::spawn(move || read_stream_capped(s, MAX_SHELL_OUTPUT_BYTES)));

            let dur = std::time::Duration::from_millis(bounded_timeout_ms);
            match wait_timeout::ChildExt::wait_timeout(&mut child, dur)
                .map_err(|e| format!("wait_timeout: {e}"))?
            {
                Some(status) => {
                    let so = stdout_handle
                        .and_then(|h| h.join().ok())
                        .unwrap_or_default();
                    let se = stderr_handle
                        .and_then(|h| h.join().ok())
                        .unwrap_or_default();
                    Ok((
                        status.code().unwrap_or(-1),
                        String::from_utf8_lossy(&so).into_owned(),
                        String::from_utf8_lossy(&se).into_owned(),
                    ))
                }
                None => {
                    let _ = child.kill();
                    // Reap child to avoid leaking zombie processes on Unix.
                    let _ = child.wait();
                    if let Some(h) = stdout_handle {
                        let _ = h.join();
                    }
                    if let Some(h) = stderr_handle {
                        let _ = h.join();
                    }
                    Err(format!(
                        "shell:execute timed out after {bounded_timeout_ms}ms (plugin {plugin_id})"
                    ))
                }
            }
        },
    )
    .await
    .map_err(|e| PluginApiError::internal(format!("shell:execute join: {e}")))?
    .map_err(PluginApiError::internal)?;
    // Mirror the SDK `ShellResult` shape ({ code, stdout, stderr, success }).
    Ok(json!({
        "code": out.0,
        "stdout": out.1,
        "stderr": out.2,
        "success": out.0 == 0,
    }))
}

/// True when an operation requires a desktop Tauri `AppHandle` and is therefore
/// unavailable on headless hosts (mirrors `plugin_get_capabilities_for_host(false)`).
fn is_desktop_ui_only_op(domain: &str, op: &str) -> bool {
    matches!(domain, "clipboard" | "window")
        || (domain == "shell" && matches!(op, "open" | "showInFolder"))
}

/// The `PluginPermission` a supported `domain:op` requires, or `None` when the
/// op needs no permission or has no host backend. Mirrors the first
/// `required_permissions` entry of [`capability_table`]; an in-Rust parity test
/// keeps the two in lockstep.
fn required_permission(domain: &str, op: &str) -> Option<&'static str> {
    match (domain, op) {
        ("nodeRuntime", "status") => Some("filesystem:read"),
        ("nodeRuntime", "prepare" | "cancel" | "probe" | "remove") => Some("shell:execute"),
        (
            "fs",
            "readText" | "readBinary" | "readChunk" | "resolvePath" | "exists" | "readDir" | "stat",
        ) => Some("filesystem:read"),
        ("fs", "writeText" | "appendText" | "writeBinary" | "mkdir" | "copy" | "move" | "remove") => {
            Some("filesystem:write")
        }
        ("secrets", "get") => Some("secrets:read"),
        ("secrets", "set" | "delete") => Some("secrets:write"),
        ("auth", "exchange" | "setClientSecret" | "clearClientSecret" | "hasClientSecret") => {
            Some("auth:provide")
        }
        ("managedIdeSecrets", "get" | "keys") => Some("secrets:read"),
        ("managedIdeSecrets", "set" | "delete") => Some("secrets:write"),
        ("clipboard", "readText" | "readImage" | "hasText" | "hasImage") => {
            Some("clipboard:read")
        }
        ("clipboard", "writeText" | "writeImage" | "clear") => Some("clipboard:write"),
        (
            "window",
            "create" | "close" | "show" | "hide" | "focus" | "center" | "setTitle" | "setSize"
            | "setPosition" | "getSize" | "getPosition" | "isMaximized" | "minimize"
            | "maximize" | "unmaximize" | "setAlwaysOnTop",
        ) => Some("extension:ui"),
        ("network", "fetch" | "download") => Some("network:fetch"),
        ("network", "upload") => Some("network:upload"),
        ("db", "query" | "tableExists" | "txQuery") => Some("database:read"),
        (
            "db",
            "execute" | "createTable" | "dropTable" | "beginTransaction" | "txExecute" | "commit"
            | "rollback",
        ) => Some("database:write"),
        ("shell", "spawn" | "read" | "write" | "kill" | "wait" | "release") => {
            Some("process:spawn")
        }
        ("shell", "execute" | "open" | "showInFolder") => Some("shell:execute"),
        ("endpoint", "run") => Some(crate::endpoints::PROGRAM_PERMISSION),
        ("endpoint", "fetch") => Some(crate::endpoints::HTTP_PERMISSION),
        ("endpoint", "authorizeTool") => Some(crate::endpoints::MCP_PERMISSION),
        // process:* has no backend.
        _ => None,
    }
}

fn should_dispatch(
    state: &PluginRuntimeState,
    plugin_id: &str,
    domain: &str,
    op: &str,
    payload: &Value,
) -> std::result::Result<bool, PluginApiError> {
    if domain == "db" {
        crate::plugin_db::end_stale_transactions(state, plugin_id);
    }
    // Host-side permission gate — independent of the renderer guard. A plugin
    // reaching this command directly is still denied without the grant.
    if let Some(perm) = required_permission(domain, op) {
        if !state.has_permission(plugin_id, perm) {
            // Revocation removes owned children and expiry stops them at their
            // deadline. A late release can acknowledge cleanup without looking
            // up a handle or acting on any live process.
            if domain == "shell" && op == "release" {
                payload_str(payload, "id")?;
                return Ok(false);
            }
            // The transaction was rolled back above, so its rollback has
            // nothing left to do; its commit is refused.
            if domain == "db" && op == "rollback" {
                payload_str(payload, "txId")?;
                return Ok(false);
            }
            return Err(PluginApiError::permission_denied(format!(
                "{domain}:{op} requires permission {perm}"
            )));
        }
    }
    Ok(true)
}

type StorageHandler =
    fn(&StorageCall<'_>, &str, &Value) -> std::result::Result<Value, PluginApiError>;

fn storage_handler(domain: &str) -> Option<StorageHandler> {
    match domain {
        "fs" => Some(|call, op, payload| {
            let _active = call.lock_storage()?;
            handle_fs(call.state, call.plugin_id, op, payload)
        }),
        "db" => Some(crate::plugin_db::execute_db),
        "managedIdeState" => Some(handle_managed_ide_state),
        "managedIdeSecrets" => Some(handle_managed_ide_secrets),
        _ => None,
    }
}

#[cfg(test)]
async fn dispatch(
    app: Option<&AppHandle>,
    state: &PluginRuntimeState,
    plugin_id: &str,
    api: &str,
    payload: &Value,
) -> std::result::Result<Value, PluginApiError> {
    dispatch_with_storage(app, state, plugin_id, api, payload, None).await
}

type StorageBinding = std::result::Result<Arc<crate::plugin_db::StorageOwner>, PluginApiError>;

fn storage_owner(
    state: &PluginRuntimeState,
    plugin_id: &str,
    binding: Option<&StorageBinding>,
) -> StorageBinding {
    match binding {
        Some(owner) => owner.clone(),
        None => crate::plugin_db::bind_worker(state, plugin_id),
    }
}

fn prepare_dispatch<'a>(
    state: &PluginRuntimeState,
    plugin_id: &str,
    mut apis: impl Iterator<Item = &'a str>,
) -> (bool, Option<StorageBinding>) {
    let needs_storage = apis.any(|api| {
        matches!(api, "network:download" | "network:upload")
            || api
                .split_once(':')
                .is_some_and(|(domain, _)| storage_handler(domain).is_some())
    });
    let plugins = state.plugins.read();
    let loaded = plugins.contains_key(plugin_id);
    let binding =
        (loaded && needs_storage).then(|| crate::plugin_db::bind_worker(state, plugin_id));
    (loaded, binding)
}

/// Route one `domain:operation` api string to its handler.
async fn dispatch_with_storage(
    app: Option<&AppHandle>,
    state: &PluginRuntimeState,
    plugin_id: &str,
    api: &str,
    payload: &Value,
    batch: Option<&StorageBinding>,
) -> std::result::Result<Value, PluginApiError> {
    let (domain, op) = api
        .split_once(':')
        .ok_or_else(|| PluginApiError::invalid(format!("malformed api string: {api}")))?;
    // Headless hosts cannot service desktop-UI-only backends; report
    // NOT_SUPPORTED directly to stay aligned with `plugin_get_capabilities`.
    if app.is_none() && is_desktop_ui_only_op(domain, op) {
        return Err(PluginApiError::not_supported(api));
    }
    if let Some(handler) = storage_handler(domain) {
        let owner = storage_owner(state, plugin_id, batch)?;
        let state = state.clone();
        let plugin_id = plugin_id.to_owned();
        let domain = domain.to_owned();
        let op = op.to_owned();
        let payload = payload.clone();
        return tokio::task::spawn_blocking(move || {
            drop(crate::plugin_db::current_opener(
                &state, &plugin_id, &owner,
            )?);
            if !should_dispatch(&state, &plugin_id, &domain, &op, &payload)? {
                return Ok(Value::Null);
            }
            drop(crate::plugin_db::current_opener(
                &state, &plugin_id, &owner,
            )?);
            let call = StorageCall {
                state: &state,
                plugin_id: &plugin_id,
                owner: &owner,
                permission: required_permission(&domain, &op),
            };
            handler(&call, &op, &payload)
        })
        .await
        .map_err(|error| PluginApiError::internal(format!("{api} worker panicked: {error}")))?;
    }
    if !should_dispatch(state, plugin_id, domain, op, payload)? {
        return Ok(Value::Null);
    }
    match domain {
        "nodeRuntime" => crate::node_runtime::handle(state, plugin_id, op, payload)
            .await
            .map_err(|error| PluginApiError::new(&error.code, error.message)),
        "secrets" => {
            let plugin_id = plugin_id.to_owned();
            let op = op.to_owned();
            let payload = payload.clone();
            tokio::task::spawn_blocking(move || handle_secrets(&plugin_id, &op, &payload))
                .await
                .map_err(|error| {
                    PluginApiError::internal(format!("secrets worker panicked: {error}"))
                })?
        }
        "auth" => handle_auth(state, plugin_id, op, payload).await,
        "clipboard" => match app {
            #[cfg(feature = "tauri-host")]
            Some(app) => handle_clipboard(app, op, payload).await,
            #[cfg(not(feature = "tauri-host"))]
            Some(app) => match *app {},
            None => Err(PluginApiError::not_supported(api)),
        },
        "window" => match app {
            #[cfg(feature = "tauri-host")]
            Some(app) => handle_window(app, state, plugin_id, op, payload).await,
            #[cfg(not(feature = "tauri-host"))]
            Some(app) => match *app {},
            None => Err(PluginApiError::not_supported(api)),
        },
        "network" => handle_network(state, plugin_id, op, payload, batch).await,
        "ui" => handle_ui(app, state, plugin_id, op, payload).await,
        "shell" => handle_shell(app, state, plugin_id, op, payload).await,
        "endpoint" => crate::endpoints::handle(state, plugin_id, op, payload).await,
        _ => Err(PluginApiError::not_supported(api)),
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Commands
// ─────────────────────────────────────────────────────────────────────────────

async fn plugin_api_invoke_for_host(
    app: Option<&AppHandle>,
    state: &PluginRuntimeState,
    request: PluginApiInvokeRequest,
) -> Result<PluginApiInvokeResponse> {
    let PluginApiInvokeRequest {
        sdk_version,
        plugin_id,
        request_id,
        api,
        payload,
    } = request;

    if !sdk_is_compatible(&sdk_version) {
        return Ok(err_response(
            &request_id,
            &sdk_version,
            PluginApiError::incompatible_sdk(&sdk_version),
        ));
    }

    let (loaded, storage) = prepare_dispatch(state, &plugin_id, std::iter::once(api.as_str()));
    if !loaded {
        return Ok(err_response(
            &request_id,
            &sdk_version,
            PluginApiError::new("NOT_FOUND", format!("plugin not loaded: {plugin_id}")),
        ));
    }

    Ok(
        match dispatch_with_storage(app, state, &plugin_id, &api, &payload, storage.as_ref()).await
        {
            Ok(data) => ok_response(&request_id, &sdk_version, data),
            Err(error) => err_response(&request_id, &sdk_version, error),
        },
    )
}

/// Invoke the canonical gateway without a desktop UI host. Filesystem,
/// secrets, network, database, and allowlisted process execution keep their
/// existing backends and permission gates; UI-only namespaces return the same
/// typed `NOT_SUPPORTED` response as any unavailable capability.
pub async fn plugin_api_invoke_for_state(
    state: &PluginRuntimeState,
    request: PluginApiInvokeRequest,
) -> Result<PluginApiInvokeResponse> {
    plugin_api_invoke_for_host(None, state, request).await
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_api_invoke(
    app: AppHandle,
    state: State<'_, PluginRuntimeState>,
    request: PluginApiInvokeRequest,
) -> Result<PluginApiInvokeResponse> {
    plugin_api_invoke_for_host(Some(&app), &state, request).await
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchRequestItem {
    #[serde(default)]
    pub request_id: String,
    pub api: String,
    #[serde(default)]
    pub payload: Value,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchInvokeRequest {
    #[serde(default = "default_sdk_version")]
    pub sdk_version: String,
    pub plugin_id: String,
    #[serde(default)]
    pub strategy: Option<String>,
    pub requests: Vec<BatchRequestItem>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchInvokeResponse {
    pub success: bool,
    pub results: Vec<PluginApiInvokeResponse>,
}

async fn plugin_api_batch_invoke_for_host(
    app: Option<&AppHandle>,
    state: &PluginRuntimeState,
    request: BatchInvokeRequest,
) -> Result<BatchInvokeResponse> {
    let BatchInvokeRequest {
        sdk_version,
        plugin_id,
        strategy,
        requests,
    } = request;

    if !sdk_is_compatible(&sdk_version) {
        let results = requests
            .iter()
            .map(|item| {
                err_response(
                    &item.request_id,
                    &sdk_version,
                    PluginApiError::incompatible_sdk(&sdk_version),
                )
            })
            .collect();
        return Ok(BatchInvokeResponse {
            success: false,
            results,
        });
    }

    let abort_on_error = strategy.as_deref() == Some("abortOnError");
    let (loaded, storage) = prepare_dispatch(
        state,
        &plugin_id,
        requests.iter().map(|item| item.api.as_str()),
    );

    let mut results: Vec<PluginApiInvokeResponse> = Vec::with_capacity(requests.len());
    let mut all_ok = true;
    for item in requests {
        let response = if !loaded {
            err_response(
                &item.request_id,
                &sdk_version,
                PluginApiError::new("NOT_FOUND", format!("plugin not loaded: {plugin_id}")),
            )
        } else {
            match dispatch_with_storage(
                app,
                state,
                &plugin_id,
                &item.api,
                &item.payload,
                storage.as_ref(),
            )
            .await
            {
                Ok(data) => ok_response(&item.request_id, &sdk_version, data),
                Err(error) => err_response(&item.request_id, &sdk_version, error),
            }
        };
        if !response.success {
            all_ok = false;
            if abort_on_error {
                results.push(response);
                break;
            }
        }
        results.push(response);
    }

    Ok(BatchInvokeResponse {
        success: all_ok,
        results,
    })
}

pub async fn plugin_api_batch_invoke_for_state(
    state: &PluginRuntimeState,
    request: BatchInvokeRequest,
) -> Result<BatchInvokeResponse> {
    plugin_api_batch_invoke_for_host(None, state, request).await
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_api_batch_invoke(
    app: AppHandle,
    state: State<'_, PluginRuntimeState>,
    request: BatchInvokeRequest,
) -> Result<BatchInvokeResponse> {
    plugin_api_batch_invoke_for_host(Some(&app), &state, request).await
}

// ─────────────────────────────────────────────────────────────────────────────
// Workspace acquisition — where a plugin's checkouts live
// ─────────────────────────────────────────────────────────────────────────────

/// One path segment of a repository cache key (`github.com`, `owner`, `repo`).
///
/// Sanitized here rather than by the caller: a plugin that could pick the
/// destination could steer a clone anywhere the desktop can write, and `..`
/// through a host name is the obvious first attempt.
fn sanitize_repo_segment(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err(PluginError::InvalidArgument(format!(
            "invalid repository path segment: {raw:?}"
        )));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return Err(PluginError::InvalidArgument(format!(
            "repository path segment has unsupported characters: {raw:?}"
        )));
    }
    Ok(trimmed.to_ascii_lowercase())
}

pub fn plugin_workspace_repo_dir_for_state(
    state: &PluginRuntimeState,
    plugin_id: &str,
    segments: &[String],
) -> Result<String> {
    if segments.is_empty() {
        return Err(PluginError::InvalidArgument(
            "a repository cache path needs at least one segment".into(),
        ));
    }
    let mut relative = String::from("repos");
    for segment in segments {
        relative.push('/');
        relative.push_str(&sanitize_repo_segment(segment)?);
    }
    let resolved = resolve_scoped(state, plugin_id, &relative)
        .map_err(|error| PluginError::InvalidArgument(error.message))?;
    if let Some(parent) = resolved.parent() {
        std::fs::create_dir_all(parent).map_err(|error| {
            PluginError::Internal(format!(
                "create repository cache parent {}: {error}",
                parent.display()
            ))
        })?;
    }
    Ok(resolved.to_string_lossy().into_owned())
}

pub fn plugin_workspace_repo_remove_for_state(
    state: &PluginRuntimeState,
    plugin_id: &str,
    segments: &[String],
) -> Result<bool> {
    let path = plugin_workspace_repo_dir_for_state(state, plugin_id, segments)?;
    match std::fs::remove_dir_all(&path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(PluginError::Internal(format!(
            "remove repository cache {path}: {error}"
        ))),
    }
}

/// Delete a plugin's checkout of one repository.
///
/// Resolves through the same containment as
/// [`plugin_workspace_repo_dir`], so a plugin cannot aim the delete anywhere
/// but its own cache. `Ok(false)` means there was nothing there — releasing
/// twice is not an error.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub fn plugin_workspace_repo_remove(
    state: State<'_, PluginRuntimeState>,
    plugin_id: String,
    segments: Vec<String>,
) -> Result<bool> {
    plugin_workspace_repo_remove_for_state(&state, &plugin_id, &segments)
}

/// Absolute path a plugin's checkout of one repository belongs at.
///
/// Under the plugin's own data directory, so uninstalling it reclaims the
/// disk, and so one plugin cannot read another's checkouts. The directory
/// itself is not created — `git clone` wants to make it — but its parent is.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub fn plugin_workspace_repo_dir(
    state: State<'_, PluginRuntimeState>,
    plugin_id: String,
    segments: Vec<String>,
) -> Result<String> {
    plugin_workspace_repo_dir_for_state(&state, &plugin_id, &segments)
}

// ─────────────────────────────────────────────────────────────────────────────
// Capability advertisement — backs transport.ts:getPluginCapabilities()
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginApiCapability {
    pub api: String,
    pub supported: bool,
    pub high_risk: bool,
    pub required_permissions: Vec<String>,
}

/// Single source of truth for which `api` strings the gateway actually
/// services. [`plugin_get_capabilities_for_host`] adjusts desktop-UI-only
/// entries for a headless process so SDK authors can branch before invocation.
fn capability_table() -> Vec<PluginApiCapability> {
    let cap = |api: &str, supported: bool, high_risk: bool, perms: &[&str]| PluginApiCapability {
        api: api.to_string(),
        supported,
        high_risk,
        required_permissions: perms.iter().map(|p| p.to_string()).collect(),
    };
    vec![
        cap("nodeRuntime:status", true, false, &["filesystem:read"]),
        cap(
            "nodeRuntime:prepare",
            true,
            true,
            &[
                "shell:execute",
                "filesystem:read",
                "filesystem:write",
                "network:fetch",
            ],
        ),
        cap(
            "nodeRuntime:cancel",
            true,
            true,
            &["shell:execute", "filesystem:read", "filesystem:write"],
        ),
        cap(
            "nodeRuntime:probe",
            true,
            true,
            &["shell:execute", "filesystem:read", "filesystem:write"],
        ),
        cap(
            "nodeRuntime:remove",
            true,
            true,
            &["shell:execute", "filesystem:read", "filesystem:write"],
        ),
        cap("fs:readText", true, false, &["filesystem:read"]),
        cap("fs:readBinary", true, false, &["filesystem:read"]),
        cap("fs:readChunk", true, false, &["filesystem:read"]),
        cap("fs:resolvePath", true, false, &["filesystem:read"]),
        cap("fs:writeText", true, true, &["filesystem:write"]),
        cap("fs:appendText", true, true, &["filesystem:write"]),
        cap("fs:writeBinary", true, true, &["filesystem:write"]),
        cap("fs:exists", true, false, &["filesystem:read"]),
        cap("fs:mkdir", true, true, &["filesystem:write"]),
        cap("fs:remove", true, true, &["filesystem:write"]),
        cap("fs:copy", true, true, &["filesystem:write"]),
        cap("fs:move", true, true, &["filesystem:write"]),
        cap("fs:readDir", true, false, &["filesystem:read"]),
        cap("fs:stat", true, false, &["filesystem:read"]),
        cap("secrets:get", true, true, &["secrets:read"]),
        cap("secrets:set", true, true, &["secrets:write"]),
        cap("secrets:delete", true, true, &["secrets:write"]),
        cap(
            "auth:exchange",
            true,
            true,
            &["auth:provide", "network:fetch"],
        ),
        cap("auth:setClientSecret", true, true, &["auth:provide"]),
        cap("auth:clearClientSecret", true, true, &["auth:provide"]),
        cap("auth:hasClientSecret", true, true, &["auth:provide"]),
        cap("managedIdeState:get", true, false, &[]),
        cap("managedIdeState:set", true, false, &[]),
        cap("managedIdeState:delete", true, false, &[]),
        cap("managedIdeState:keys", true, false, &[]),
        cap("managedIdeState:clear", true, false, &[]),
        cap("managedIdeSecrets:get", true, true, &["secrets:read"]),
        cap("managedIdeSecrets:set", true, true, &["secrets:write"]),
        cap("managedIdeSecrets:delete", true, true, &["secrets:write"]),
        cap("managedIdeSecrets:keys", true, true, &["secrets:read"]),
        cap("clipboard:readText", true, false, &["clipboard:read"]),
        cap("clipboard:writeText", true, false, &["clipboard:write"]),
        cap("clipboard:readImage", true, false, &["clipboard:read"]),
        cap("clipboard:writeImage", true, false, &["clipboard:write"]),
        cap("clipboard:hasText", true, false, &["clipboard:read"]),
        cap("clipboard:hasImage", true, false, &["clipboard:read"]),
        cap("clipboard:clear", true, false, &["clipboard:write"]),
        cap("window:create", true, true, &["extension:ui"]),
        cap("window:close", true, false, &["extension:ui"]),
        cap("window:show", true, false, &["extension:ui"]),
        cap("window:hide", true, false, &["extension:ui"]),
        cap("window:focus", true, false, &["extension:ui"]),
        cap("window:center", true, false, &["extension:ui"]),
        cap("window:setTitle", true, false, &["extension:ui"]),
        cap("window:setSize", true, false, &["extension:ui"]),
        cap("window:setPosition", true, false, &["extension:ui"]),
        cap("window:getSize", true, false, &["extension:ui"]),
        cap("window:getPosition", true, false, &["extension:ui"]),
        cap("window:isMaximized", true, false, &["extension:ui"]),
        cap("window:minimize", true, false, &["extension:ui"]),
        cap("window:maximize", true, false, &["extension:ui"]),
        cap("window:unmaximize", true, false, &["extension:ui"]),
        cap("window:setAlwaysOnTop", true, false, &["extension:ui"]),
        cap("network:fetch", true, false, &["network:fetch"]),
        cap("network:download", true, false, &["network:fetch"]),
        cap("network:cancelDownload", true, false, &[]),
        cap("network:upload", true, true, &["network:upload"]),
        cap("db:query", true, false, &["database:read"]),
        cap("db:tableExists", true, false, &["database:read"]),
        cap("db:execute", true, true, &["database:write"]),
        cap("db:createTable", true, true, &["database:write"]),
        cap("db:dropTable", true, true, &["database:write"]),
        cap("db:beginTransaction", true, true, &["database:write"]),
        cap("db:txQuery", true, false, &["database:read"]),
        cap("db:txExecute", true, true, &["database:write"]),
        cap("db:commit", true, true, &["database:write"]),
        cap("db:rollback", true, false, &["database:write"]),
        cap("shell:spawn", true, true, &["process:spawn"]),
        cap("shell:execute", true, true, &["shell:execute"]),
        cap("shell:open", true, true, &["shell:execute"]),
        cap("shell:showInFolder", true, true, &["shell:execute"]),
        cap("endpoint:list", true, false, &[]),
        cap("endpoint:cancel", true, false, &[]),
        cap("endpoint:run", true, true, &["endpoint:program"]),
        cap("endpoint:fetch", true, false, &["endpoint:http"]),
        cap("endpoint:authorizeTool", true, false, &["endpoint:mcp"]),
        cap("ui:openExternalUrl", true, false, &[]),
    ]
}

pub fn plugin_get_capabilities_for_host(has_desktop_ui: bool) -> Vec<PluginApiCapability> {
    let mut capabilities = capability_table();
    if !has_desktop_ui {
        for capability in &mut capabilities {
            if capability.api.starts_with("clipboard:")
                || capability.api.starts_with("window:")
                || capability.api.starts_with("ui:")
                || matches!(capability.api.as_str(), "shell:open" | "shell:showInFolder")
            {
                capability.supported = false;
            }
        }
    }
    capabilities
}

#[cfg_attr(feature = "tauri-host", tauri::command)]
pub async fn plugin_get_capabilities() -> Result<Vec<PluginApiCapability>> {
    Ok(plugin_get_capabilities_for_host(true))
}

/// Push a plugin's declared `manifest.shellCommands` into the host so the
/// `shell:execute` gate can enforce its deny-by-default allowlist. Called by
/// the renderer at plugin load; an empty list (or never calling this) leaves
/// the plugin unable to run any command.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_set_shell_allowlist(
    state: State<'_, PluginRuntimeState>,
    plugin_id: String,
    commands: Vec<String>,
) -> Result<()> {
    state.set_shell_allowlist(&plugin_id, commands);
    Ok(())
}

/// Push a plugin's declared `manifest.networkAccess.allowedDomains` into the
/// host so the `network:*` egress gate enforces it. Called by the renderer at
/// plugin load. A plugin that never calls this (declares no allowlist) is
/// denied all egress by default — declaring an allowlist (or `["*"]` to opt
/// into unrestricted egress) is required to reach any host.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_set_network_allowlist(
    state: State<'_, PluginRuntimeState>,
    plugin_id: String,
    domains: Vec<String>,
    rules: Option<Vec<NetworkAccessRule>>,
) -> Result<()> {
    state.set_network_allowlist(&plugin_id, domains);
    if let Some(rules) = rules {
        state.set_network_rules(&plugin_id, rules);
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::plugin_db::plugin_db_connection;
    use crate::{PermissionGrant, PluginRecord, PluginRuntimeSnapshot, PluginRuntimeState};
    use tempfile::TempDir;

    fn managed_ide_state_connection(
        state: &PluginRuntimeState,
        plugin_id: &str,
    ) -> std::result::Result<Arc<Mutex<Connection>>, PluginApiError> {
        let owner = crate::plugin_db::bind_worker(state, plugin_id)?;
        super::managed_ide_state_connection(&StorageCall {
            state,
            plugin_id,
            owner: &owner,
            permission: None,
        })
    }

    fn handle_managed_ide_state(
        state: &PluginRuntimeState,
        plugin_id: &str,
        op: &str,
        payload: &Value,
    ) -> std::result::Result<Value, PluginApiError> {
        let owner = crate::plugin_db::bind_worker(state, plugin_id)?;
        super::handle_managed_ide_state(
            &StorageCall {
                state,
                plugin_id,
                owner: &owner,
                permission: None,
            },
            op,
            payload,
        )
    }

    fn handle_managed_ide_secrets(
        state: &PluginRuntimeState,
        plugin_id: &str,
        op: &str,
        payload: &Value,
    ) -> std::result::Result<Value, PluginApiError> {
        let owner = crate::plugin_db::bind_worker(state, plugin_id)?;
        super::handle_managed_ide_secrets(
            &StorageCall {
                state,
                plugin_id,
                owner: &owner,
                permission: None,
            },
            op,
            payload,
        )
    }

    async fn handle_network(
        state: &PluginRuntimeState,
        plugin_id: &str,
        op: &str,
        payload: &Value,
    ) -> std::result::Result<Value, PluginApiError> {
        super::handle_network(state, plugin_id, op, payload, None).await
    }

    fn seeded_state(tmp: &TempDir) -> PluginRuntimeState {
        let state = PluginRuntimeState::new(PathBuf::from(tmp.path()));
        state.activate_account("acct_test").unwrap();
        std::fs::create_dir_all(state.plugin_dir("demo")).unwrap();
        state.plugins.write().insert(
            "demo".into(),
            PluginRecord {
                snapshot: PluginRuntimeSnapshot {
                    plugin_id: "demo".into(),
                    version: "1.0.0".into(),
                    status: "loaded".into(),
                    last_error: None,
                    loaded_at: None,
                    install_path: tmp.path().join("demo").to_string_lossy().into_owned(),
                },
                runtime_state: serde_json::Value::Null,
            },
        );
        state
    }

    fn auth_state(tmp: &TempDir) -> PluginRuntimeState {
        let state = seeded_state(tmp);
        std::fs::write(
            state.plugin_dir("demo").join("manifest.json"),
            json!({
                "authProviders": [{"id": "oauth", "tokenEndpoints": [
                    {"url": "https://vendor.test/token", "clientSecret": "basic"},
                    {"url": "https://vendor.test/public", "clientSecret": "none"},
                    {"url": "https://vendor.test/mapped", "clientSecret": "json",
                     "credentialFields": {"clientId": "app_id", "clientSecret": "app_secret"}}
                ]}]
            })
            .to_string(),
        )
        .unwrap();
        state.permissions.write().insert(
            "demo".into(),
            ["auth:provide", "network:fetch", "secrets:read"]
                .into_iter()
                .map(|permission| PermissionGrant {
                    plugin_id: "demo".into(),
                    permission: permission.into(),
                    granted_by: "test".into(),
                    granted_at: chrono::Utc::now().to_rfc3339(),
                    expires_at: None,
                })
                .collect(),
        );
        state.set_network_allowlist("demo", vec!["vendor.test".into()]);
        state
    }

    fn client_secret_state(tmp: &TempDir, plugin_id: &str) -> PluginRuntimeState {
        let state = auth_state(tmp);
        let mut record = state.plugins.read().get("demo").unwrap().clone();
        record.snapshot.plugin_id = plugin_id.into();
        record.snapshot.install_path = state.plugin_dir(plugin_id).to_string_lossy().into_owned();
        state.plugins.write().insert(plugin_id.into(), record);
        std::fs::create_dir_all(state.plugin_dir(plugin_id)).unwrap();
        std::fs::copy(
            state.plugin_dir("demo").join("manifest.json"),
            state.plugin_dir(plugin_id).join("manifest.json"),
        )
        .unwrap();
        let grants = state.permissions.read().get("demo").unwrap().clone();
        state.permissions.write().insert(plugin_id.into(), grants);
        state.set_network_allowlist(plugin_id, vec!["vendor.test".into()]);
        state
    }

    #[tokio::test]
    async fn client_secret_is_selected_by_client_not_provider() {
        let tmp = TempDir::new().unwrap();
        let state = client_secret_state(&tmp, "isolated-clients");
        for client in ["one", "two"] {
            dispatch(
                None,
                &state,
                "isolated-clients",
                "auth:setClientSecret",
                &json!({
                    "providerId": "oauth", "clientId": client, "value": format!("secret-{client}")
                }),
            )
            .await
            .unwrap();
        }
        for client in ["one", "two"] {
            let binding = ClientSecretBinding {
                client_id: client.into(),
                issuer: "".into(),
            };
            assert_eq!(
                read_client_secret(
                    &state,
                    "isolated-clients",
                    "oauth",
                    &json!({}),
                    &binding,
                    &json!({})
                )
                .unwrap(),
                format!("secret-{client}")
            );
        }
        assert_eq!(
            dispatch(
                None,
                &state,
                "isolated-clients",
                "auth:hasClientSecret",
                &json!({
                    "providerId": "oauth", "clientId": "unconfigured"
                })
            )
            .await
            .unwrap(),
            false
        );
        dispatch(
            None,
            &state,
            "isolated-clients",
            "auth:clearClientSecret",
            &json!({
                "providerId": "oauth", "clientId": "one"
            }),
        )
        .await
        .unwrap();
        assert_eq!(
            dispatch(
                None,
                &state,
                "isolated-clients",
                "auth:hasClientSecret",
                &json!({
                    "providerId": "oauth", "clientId": "two"
                })
            )
            .await
            .unwrap(),
            true
        );
        let error = dispatch(
            None,
            &state,
            "isolated-clients",
            "auth:exchange",
            &json!({
                "providerId": "oauth", "clientId": "one", "placement": "basic",
                "tokenUrl": "https://vendor.test/token", "params": {"grant_type": "refresh_token"}
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "NOT_FOUND");
        clear_client_secrets("isolated-clients").unwrap();
    }

    #[tokio::test]
    async fn client_secret_requires_client_id_and_separates_deployments() {
        let tmp = TempDir::new().unwrap();
        let plugin = "client-deployments";
        let state = client_secret_state(&tmp, plugin);
        std::fs::write(state.plugin_dir(plugin).join("manifest.json"), json!({
            "authProviders": [{"id": "oauth", "issuers": ["https://one.test", "https://two.test"]}]
        }).to_string()).unwrap();
        for payload in [
            json!({"providerId": "oauth", "value": "secret"}),
            json!({"providerId": "oauth", "clientId": "same", "value": "secret"}),
        ] {
            assert_eq!(
                dispatch(None, &state, plugin, "auth:setClientSecret", &payload)
                    .await
                    .unwrap_err()
                    .code,
                "INVALID_REQUEST"
            );
        }
        for (issuer, value) in [
            ("https://one.test", "first"),
            ("https://two.test", "second"),
        ] {
            dispatch(
                None,
                &state,
                plugin,
                "auth:setClientSecret",
                &json!({
                    "providerId": "oauth", "clientId": "same", "issuer": issuer, "value": value
                }),
            )
            .await
            .unwrap();
        }
        dispatch(
            None,
            &state,
            plugin,
            "auth:clearClientSecret",
            &json!({
                "providerId": "oauth", "clientId": "same", "issuer": "https://one.test"
            }),
        )
        .await
        .unwrap();
        assert_eq!(
            dispatch(
                None,
                &state,
                plugin,
                "auth:hasClientSecret",
                &json!({
                    "providerId": "oauth", "clientId": "same", "issuer": "https://two.test"
                })
            )
            .await
            .unwrap(),
            true
        );
        clear_client_secrets(plugin).unwrap();
    }

    #[test]
    fn client_secret_keys_are_opaque_and_separator_safe() {
        let binding = |client_id: &str, issuer: &str| ClientSecretBinding {
            client_id: client_id.into(),
            issuer: issuer.into(),
        };
        let one = client_secret_key("provider:one", &binding("two", "https://issuer"));
        let two = client_secret_key("provider", &binding("one:two", "https://issuer"));
        assert_ne!(one, two);
        assert_ne!(
            one,
            client_secret_key("provider:one", &binding("two", "https://other"))
        );
        assert!(!one.contains("provider"));
        assert!(!one.contains("issuer"));
    }

    #[test]
    fn client_secret_adopts_legacy_configuration_once_and_removes_old_key() {
        let tmp = TempDir::new().unwrap();
        let plugin = "legacy-config-client";
        let state = client_secret_state(&tmp, plugin);
        let provider =
            json!({"authorization": {"clientId": "configured", "issuer": "https://issuer.test"}});
        let namespace = client_secret_namespace(plugin);
        cognia_secrets::keyring_secrets::set(&namespace, "oauth", "legacy-secret").unwrap();
        let request = json!({"clientId": "configured", "issuer": "https://issuer.test"});
        let binding = client_secret_binding(&provider, &request).unwrap();
        assert_eq!(
            read_client_secret(&state, plugin, "oauth", &provider, &binding, &request).unwrap(),
            "legacy-secret"
        );
        assert_eq!(
            cognia_secrets::keyring_secrets::get(&namespace, "oauth").unwrap(),
            None
        );
        let other = ClientSecretBinding {
            client_id: "another".into(),
            issuer: binding.issuer,
        };
        assert_eq!(
            read_client_secret(&state, plugin, "oauth", &provider, &other, &request)
                .unwrap_err()
                .code,
            "NOT_FOUND"
        );
        clear_client_secrets(plugin).unwrap();
    }

    #[test]
    fn client_secret_adopts_existing_connection_but_refuses_ambiguous_clients() {
        let tmp = TempDir::new().unwrap();
        let plugin = "legacy-connection-clients";
        let state = client_secret_state(&tmp, plugin);
        let namespace = client_secret_namespace(plugin);
        let connection_namespace = "auth-connections:acct_test";
        let binding = ClientSecretBinding {
            client_id: "one".into(),
            issuer: "https://issuer.test".into(),
        };
        let provider = json!({});
        for (key, client) in [
            ("legacy-connection-one", "one"),
            ("legacy-connection-two", "two"),
        ] {
            cognia_secrets::keyring_secrets::set(connection_namespace, key, &json!({
                "lineage": {"identity": {"provider": {"providerId": "oauth", "ownerPluginId": plugin},
                    "clientId": client, "issuer": "https://issuer.test"}}
            }).to_string()).unwrap();
        }
        cognia_secrets::keyring_secrets::set(&namespace, "oauth", "unbound-secret").unwrap();
        let error = read_client_secret(&state, plugin, "oauth", &provider, &binding, &json!({}))
            .unwrap_err();
        assert_eq!(error.code, "NOT_FOUND");
        assert_eq!(
            error.details,
            Some(json!({"reason": "client-secret-ambiguous"}))
        );
        assert_eq!(
            cognia_secrets::keyring_secrets::get(&namespace, "oauth")
                .unwrap()
                .as_deref(),
            Some("unbound-secret")
        );
        assert_eq!(
            cognia_secrets::keyring_secrets::get(&namespace, &client_secret_key("oauth", &binding))
                .unwrap(),
            None
        );
        cognia_secrets::keyring_secrets::clear(connection_namespace, "legacy-connection-two")
            .unwrap();
        assert_eq!(
            read_client_secret(&state, plugin, "oauth", &provider, &binding, &json!({})).unwrap(),
            "unbound-secret"
        );
        assert_eq!(
            cognia_secrets::keyring_secrets::get(&namespace, "oauth").unwrap(),
            None
        );
        cognia_secrets::keyring_secrets::clear(connection_namespace, "legacy-connection-one")
            .unwrap();
        clear_client_secrets(plugin).unwrap();
    }

    #[test]
    fn client_secret_host_inventory_prevents_ambiguous_cli_adoption() {
        let tmp = TempDir::new().unwrap();
        let plugin = "legacy-cli-clients";
        let state = client_secret_state(&tmp, plugin);
        let namespace = client_secret_namespace(plugin);
        let provider =
            json!({"authorization": {"clientId": "one", "issuer": "https://issuer.test"}});
        let request = json!({"clientId": "one", "issuer": "https://issuer.test", "knownClients": [
            {"clientId": "one", "issuer": "https://issuer.test"},
            {"clientId": "two", "issuer": "https://issuer.test"}
        ]});
        let binding = client_secret_binding(&provider, &request).unwrap();
        cognia_secrets::keyring_secrets::set(&namespace, "oauth", "unbound-secret").unwrap();
        assert_eq!(
            read_client_secret(&state, plugin, "oauth", &provider, &binding, &request)
                .unwrap_err()
                .code,
            "NOT_FOUND"
        );
        clear_client_secrets(plugin).unwrap();
    }

    #[tokio::test]
    async fn confidential_auth_permissions_and_missing_secret_are_typed() {
        let tmp = TempDir::new().unwrap();
        let state = auth_state(&tmp);
        let payload = json!({"providerId": "oauth", "tokenUrl": "https://vendor.test/token", "params": {}, "clientId": "id", "placement": "basic"});
        let error = dispatch(None, &state, "demo", "auth:exchange", &payload)
            .await
            .unwrap_err();
        assert_eq!(error.code, "NOT_FOUND");
        assert_eq!(
            error.details,
            Some(json!({"reason": "client-secret-missing"}))
        );
        for permission in ["auth:provide", "network:fetch"] {
            let saved = state.permissions.read().get("demo").unwrap().clone();
            state
                .permissions
                .write()
                .get_mut("demo")
                .unwrap()
                .retain(|grant| grant.permission != permission);
            assert_eq!(
                dispatch(None, &state, "demo", "auth:exchange", &payload)
                    .await
                    .unwrap_err()
                    .code,
                "PERMISSION_DENIED"
            );
            state.permissions.write().insert("demo".into(), saved);
        }
        for op in ["setClientSecret", "clearClientSecret", "hasClientSecret"] {
            state.permissions.write().insert("demo".into(), vec![]);
            assert_eq!(
                dispatch(None, &state, "demo", &format!("auth:{op}"), &payload)
                    .await
                    .unwrap_err()
                    .code,
                "PERMISSION_DENIED"
            );
        }
    }

    #[tokio::test]
    async fn confidential_auth_secret_is_write_only_and_uninstall_clears_removed_providers() {
        let tmp = TempDir::new().unwrap();
        let state = auth_state(&tmp);
        let input =
            json!({"providerId": "oauth", "clientId": "app", "value": "private-client-secret"});
        let key = client_secret_key(
            "oauth",
            &ClientSecretBinding {
                client_id: "app".into(),
                issuer: "".into(),
            },
        );
        assert!(
            dispatch(None, &state, "demo", "auth:setClientSecret", &input)
                .await
                .unwrap()
                .is_null()
        );
        assert_eq!(
            dispatch(None, &state, "demo", "auth:hasClientSecret", &input)
                .await
                .unwrap(),
            true
        );
        assert!(handle_secrets("demo", "get", &json!({"key": "oauth"}))
            .unwrap()
            .is_null());
        assert_eq!(
            cognia_secrets::keyring_secrets::get(&client_secret_namespace("demo"), &key)
                .unwrap()
                .as_deref(),
            Some("private-client-secret")
        );
        for op in ["setClientSecret", "clearClientSecret", "hasClientSecret"] {
            assert_eq!(
                dispatch(
                    None,
                    &state,
                    "demo",
                    &format!("auth:{op}"),
                    &json!({"providerId": "foreign", "value": "secret"})
                )
                .await
                .unwrap_err()
                .code,
                "PERMISSION_DENIED"
            );
        }
        dispatch(None, &state, "demo", "auth:clearClientSecret", &input)
            .await
            .unwrap();
        assert_eq!(
            dispatch(None, &state, "demo", "auth:hasClientSecret", &input)
                .await
                .unwrap(),
            false
        );
        dispatch(None, &state, "demo", "auth:setClientSecret", &input)
            .await
            .unwrap();
        dispatch(
            None,
            &state,
            "demo",
            "auth:setClientSecret",
            &json!({
                "providerId": "oauth", "clientId": "other-app", "value": "second-client-secret"
            }),
        )
        .await
        .unwrap();
        // A removed provider is still erased, while another plugin is untouched.
        cognia_secrets::keyring_secrets::set(
            &client_secret_namespace("demo"),
            "removed-provider",
            "old-secret",
        )
        .unwrap();
        cognia_secrets::keyring_secrets::set(
            &client_secret_namespace("other"),
            "oauth",
            "other-secret",
        )
        .unwrap();
        crate::lifecycle::plugin_uninstall_for_state(&state, "demo".into(), false)
            .await
            .unwrap();
        assert_eq!(
            cognia_secrets::keyring_secrets::get(&client_secret_namespace("demo"), &key).unwrap(),
            None
        );
        assert_eq!(
            cognia_secrets::keyring_secrets::get(
                &client_secret_namespace("demo"),
                "removed-provider"
            )
            .unwrap(),
            None
        );
        assert!(cognia_secrets::secret_store::list_accounts(&format!(
            "com.cognia.{}/v1",
            client_secret_namespace("demo")
        ))
        .unwrap()
        .is_empty());
        assert_eq!(
            cognia_secrets::keyring_secrets::get(&client_secret_namespace("other"), "oauth")
                .unwrap()
                .as_deref(),
            Some("other-secret")
        );
        clear_client_secrets("other").unwrap();
    }

    #[test]
    fn confidential_auth_matches_installed_endpoint_placement_and_egress() {
        use cognia_net::oauth_exchange::ClientSecretPlacement as Placement;
        let tmp = TempDir::new().unwrap();
        let state = auth_state(&tmp);
        let provider = declared_auth_provider(&state, "demo", "oauth").unwrap();
        assert!(authorize_token_endpoint(
            &state,
            "demo",
            &provider,
            "https://vendor.test/token",
            Placement::Basic
        )
        .is_ok());
        for (url, placement) in [
            ("http://vendor.test/token", Placement::Basic),
            ("https://vendor.test:444/token", Placement::Basic),
            ("https://evil.test/token", Placement::Basic),
            ("https://vendor.test/other", Placement::Basic),
            ("https://vendor.test/token", Placement::Form),
            ("https://vendor.test/token?target=other", Placement::Basic),
        ] {
            assert_eq!(
                authorize_token_endpoint(&state, "demo", &provider, url, placement)
                    .unwrap_err()
                    .code,
                "PERMISSION_DENIED"
            );
        }
        state.set_network_allowlist("demo", vec![]);
        assert_eq!(
            authorize_token_endpoint(
                &state,
                "demo",
                &provider,
                "https://vendor.test/token",
                Placement::Basic
            )
            .unwrap_err()
            .code,
            "PERMISSION_DENIED"
        );
        state.set_network_allowlist("demo", vec!["vendor.test".into()]);
        state.set_network_rules(
            "demo",
            vec![NetworkAccessRule {
                domain: "vendor.test".into(),
                methods: vec!["GET".into()],
                paths: vec!["/token".into()],
                protocols: None,
                ports: None,
            }],
        );
        assert_eq!(
            authorize_token_endpoint(
                &state,
                "demo",
                &provider,
                "https://vendor.test/token",
                Placement::Basic
            )
            .unwrap_err()
            .code,
            "PERMISSION_DENIED"
        );
        assert_eq!(
            authorize_token_endpoint(
                &state,
                "demo",
                &json!({"id": "oauth"}),
                "https://vendor.test/token",
                Placement::Basic
            )
            .unwrap_err()
            .code,
            "PERMISSION_DENIED"
        );
    }

    #[test]
    fn confidential_auth_capability_and_permission_contract() {
        let capabilities = capability_table();
        let exchange = capabilities
            .iter()
            .find(|cap| cap.api == "auth:exchange")
            .unwrap();
        assert!(exchange.supported && exchange.high_risk);
        assert_eq!(
            exchange.required_permissions,
            ["auth:provide", "network:fetch"]
        );
        for op in [
            "exchange",
            "setClientSecret",
            "clearClientSecret",
            "hasClientSecret",
        ] {
            assert_eq!(required_permission("auth", op), Some("auth:provide"));
        }
    }

    #[tokio::test]
    async fn exchange_refuses_request_overrides_and_undeclared_endpoints() {
        let tmp = TempDir::new().unwrap();
        let state = auth_state(&tmp);
        let payload = json!({"providerId": "oauth", "tokenUrl": "https://vendor.test/token",
            "params": {}, "clientId": "app", "placement": "basic"});
        for field in [
            "credentialFields",
            "clientIdField",
            "clientSecretField",
            "clientSecret",
        ] {
            let mut overridden = payload.clone();
            overridden[field] = json!({"clientId": "evil_id", "clientSecret": "evil_secret"});
            assert_eq!(
                dispatch(None, &state, "demo", "auth:exchange", &overridden)
                    .await
                    .unwrap_err()
                    .code,
                "INVALID_REQUEST"
            );
        }
        let mut undeclared = payload;
        undeclared["tokenUrl"] = json!("https://vendor.test/other");
        assert_eq!(
            dispatch(None, &state, "demo", "auth:exchange", &undeclared)
                .await
                .unwrap_err()
                .code,
            "PERMISSION_DENIED"
        );
        for key in ["app_id", "app_secret"] {
            let collision = json!({"providerId": "oauth", "tokenUrl": "https://vendor.test/mapped",
                "params": {key: "plugin-value"}, "clientId": "app", "placement": "json"});
            assert_eq!(
                dispatch(None, &state, "demo", "auth:exchange", &collision)
                    .await
                    .unwrap_err()
                    .code,
                "INVALID_REQUEST"
            );
        }
    }

    #[tokio::test]
    async fn exchange_uses_installed_mapping_and_each_clients_secret_on_refresh() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        init_proxy();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let token_url = format!("http://{}/token", listener.local_addr().unwrap());
        let tmp = TempDir::new().unwrap();
        let state = auth_state(&tmp);
        // Use a distinct plugin namespace so parallel secret-store tests cannot clear it.
        let plugin_id = "mapped-exchange";
        let mut record = state.plugins.write().get("demo").unwrap().clone();
        record.snapshot.plugin_id = plugin_id.into();
        record.snapshot.install_path = state.plugin_dir(plugin_id).to_string_lossy().into_owned();
        state.plugins.write().insert(plugin_id.into(), record);
        std::fs::create_dir_all(state.plugin_dir(plugin_id)).unwrap();
        let grants = state.permissions.read().get("demo").unwrap().clone();
        state.permissions.write().insert(plugin_id.into(), grants);
        state.set_network_allowlist(plugin_id, vec!["127.0.0.1".into()]);
        std::fs::write(
            state.plugin_dir(plugin_id).join("manifest.json"),
            json!({
                "authProviders": [{"id": "oauth", "tokenEndpoints": [{
                    "url": token_url, "clientSecret": "json",
                    "credentialFields": {"clientId": "app_id", "clientSecret": "app_secret"}
                }]}]
            })
            .to_string(),
        )
        .unwrap();
        let payload = json!({"providerId": "oauth", "tokenUrl": token_url,
            "params": {"grant_type": "refresh_token", "refresh_token": "refresh-app"}, "clientId": "app", "placement": "json"});
        dispatch(
            None,
            &state,
            plugin_id,
            "auth:setClientSecret",
            &json!({"providerId": "oauth", "clientId": "app", "value": "host-secret"}),
        )
        .await
        .unwrap();
        dispatch(
            None,
            &state,
            plugin_id,
            "auth:setClientSecret",
            &json!({
                "providerId": "oauth", "clientId": "second-app", "value": "second-host-secret"
            }),
        )
        .await
        .unwrap();
        for key in ["app_id", "app_secret"] {
            let mut collision = payload.clone();
            collision["params"][key] = json!("plugin-value");
            let error = dispatch(None, &state, plugin_id, "auth:exchange", &collision)
                .await
                .unwrap_err();
            assert_eq!(error.code, "INVALID_REQUEST");
            assert!(!error.message.contains("host-secret"));
        }
        let server = tokio::spawn(async move {
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                let mut bodies = Vec::new();
                for _ in 0..2 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut bytes = Vec::new();
                let mut chunk = [0; 1024];
                loop {
                    let n = stream.read(&mut chunk).await.unwrap();
                    assert!(n > 0);
                    bytes.extend_from_slice(&chunk[..n]);
                    if let Some(end) = bytes.windows(4).position(|part| part == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&bytes[..end]).to_ascii_lowercase();
                        let length: usize = headers.lines().find_map(|line|
                            line.strip_prefix("content-length: ")).unwrap().parse().unwrap();
                        if bytes.len() >= end + 4 + length {
                            let body: Value = serde_json::from_slice(&bytes[end + 4..]).unwrap();
                            let response = json!({"ok": true, "echo": body["app_secret"]}).to_string();
                            stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", response.len()).as_bytes()).await.unwrap();
                            stream.write_all(response.as_bytes()).await.unwrap();
                            bodies.push(body);
                            break;
                        }
                    }
                }
                }
                bodies
            }).await.unwrap()
        });
        let result = dispatch(None, &state, plugin_id, "auth:exchange", &payload).await;
        let mut second = payload.clone();
        second["clientId"] = json!("second-app");
        second["params"]["refresh_token"] = json!("refresh-second-app");
        let second_result = dispatch(None, &state, plugin_id, "auth:exchange", &second).await;
        let body = server.await.unwrap();
        clear_client_secrets(plugin_id).unwrap();
        assert_eq!(
            result.unwrap(),
            json!({"status": 200, "body": {"ok": true, "echo": "[REDACTED]"}})
        );
        assert_eq!(
            second_result.unwrap(),
            json!({"status": 200, "body": {"ok": true, "echo": "[REDACTED]"}})
        );
        assert_eq!(
            body,
            vec![
                json!({"app_id": "app", "app_secret": "host-secret", "grant_type": "refresh_token", "refresh_token": "refresh-app"}),
                json!({"app_id": "second-app", "app_secret": "second-host-secret", "grant_type": "refresh_token", "refresh_token": "refresh-second-app"})
            ]
        );
    }

    #[test]
    fn exchange_rejects_invalid_installed_credential_fields() {
        use cognia_net::oauth_exchange::ClientSecretPlacement as Placement;
        let tmp = TempDir::new().unwrap();
        let state = auth_state(&tmp);
        let provider = json!({"tokenEndpoints": [{"url": "https://vendor.test/token", "clientSecret": "json", "credentialFields": {"clientId": "app_id", "clientSecret": "app_secret"}}]});
        let fields = authorize_token_endpoint(
            &state,
            "demo",
            &provider,
            "https://vendor.test/token",
            Placement::Json,
        )
        .unwrap();
        assert_eq!(fields.client_id(), "app_id");
        assert_eq!(fields.client_secret(), "app_secret");
        for fields in [
            json!(null),
            json!([]),
            json!({"clientId": null}),
            json!({"clientId": "1bad"}),
            json!({"clientSecret": "client_id"}),
            json!({"clientId": "same", "clientSecret": "same"}),
            json!({"other": "name"}),
        ] {
            let provider = json!({"tokenEndpoints": [{"url": "https://vendor.test/token", "clientSecret": "json", "credentialFields": fields}]});
            assert_eq!(
                authorize_token_endpoint(
                    &state,
                    "demo",
                    &provider,
                    "https://vendor.test/token",
                    Placement::Json
                )
                .unwrap_err()
                .code,
                "INVALID_REQUEST"
            );
        }
        let provider = json!({"tokenEndpoints": [{"url": "https://vendor.test/token", "clientSecret": "basic", "credentialFields": {}}]});
        assert_eq!(
            authorize_token_endpoint(
                &state,
                "demo",
                &provider,
                "https://vendor.test/token",
                Placement::Basic
            )
            .unwrap_err()
            .code,
            "INVALID_REQUEST"
        );
    }

    fn ide_scope(user_id: &str, host_id: &str, workspace_root: &str, area: &str) -> Value {
        json!({
            "scope": {
                "userId": user_id,
                "hostId": host_id,
                "workspaceRoot": workspace_root,
                "area": area,
            }
        })
    }

    #[test]
    fn secret_store_readiness_failures_are_typed_unavailable_not_internal() {
        let locked = PluginApiError::from_secret_store(
            "secrets:get",
            "SECRET_STORE_LOCKED: master key read: denied".into(),
        );
        assert_eq!(locked.code, "UNAVAILABLE");
        assert_eq!(
            locked.details,
            Some(json!({ "reason": "SECRET_STORE_LOCKED" }))
        );
        assert!(locked
            .message
            .starts_with("secrets:get: SECRET_STORE_LOCKED"));

        let initializing = PluginApiError::from_secret_store(
            "secrets:set",
            format!(
                "{}: in progress",
                cognia_secrets::secret_store::INITIALIZING_CODE
            ),
        );
        assert_eq!(initializing.code, "UNAVAILABLE");
        assert_eq!(
            initializing.details,
            Some(json!({ "reason": "SECRET_STORE_INITIALIZING" }))
        );

        // Real per-entry failures keep their existing classification.
        let other = PluginApiError::from_secret_store("secrets:get", "persist failed".into());
        assert_eq!(other.code, "INTERNAL");
        assert_eq!(other.details, None);
        let wire = serde_json::to_value(&locked).unwrap();
        assert_eq!(wire["code"], "UNAVAILABLE");
        assert_eq!(wire["details"]["reason"], "SECRET_STORE_LOCKED");
    }

    #[test]
    fn managed_ide_state_connection_is_shared_but_separate_from_plugin_sql() {
        use std::sync::Barrier;
        use std::thread;

        let tmp = TempDir::new().unwrap();
        let state = Arc::new(seeded_state(&tmp));
        let barrier = Arc::new(Barrier::new(16));
        let workers: Vec<_> = (0..16)
            .map(|_| {
                let state = Arc::clone(&state);
                let barrier = Arc::clone(&barrier);
                thread::spawn(move || {
                    barrier.wait();
                    managed_ide_state_connection(&state, "demo").unwrap()
                })
            })
            .collect();
        let connections: Vec<_> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect();
        let cached = managed_ide_state_connection(&state, "demo").unwrap();
        assert!(connections
            .iter()
            .all(|connection| Arc::ptr_eq(connection, &cached)));
        let plugin = plugin_db_connection(&state, "demo").unwrap();
        assert!(!Arc::ptr_eq(&plugin, &cached));
        assert!(!plugin
            .lock()
            .table_exists(None, "managed_ide_state")
            .unwrap());
        let other = managed_ide_state_connection(&state, "other").unwrap();
        assert!(!Arc::ptr_eq(&cached, &other));
    }

    #[test]
    fn managed_calls_keep_the_original_owner_until_the_database_is_used() {
        for (domain, area, op) in [
            ("managedIdeState", "workspace", "set"),
            ("managedIdeSecrets", "secrets", "keys"),
        ] {
            let tmp = TempDir::new().unwrap();
            let state = seeded_state(&tmp);
            let scope = ide_scope("acct_test", "local", "/workspace/a", area);
            let payload =
                json!({"scope": scope["scope"], "key": "selection", "value": {"line": 3}});
            let owner = crate::plugin_db::bind_worker(&state, "demo").unwrap();
            let call = StorageCall {
                state: &state,
                plugin_id: "demo",
                owner: &owner,
                permission: None,
            };
            let handler = storage_handler(domain).unwrap();
            state.clear_account();
            state.activate_account("acct_test").unwrap();
            let result = handler(&call, op, &payload);
            assert_eq!(result.unwrap_err().code, "PERMISSION_DENIED", "{domain}");
            assert!(state.managed_ide_connections.read().is_empty());
            assert_eq!(
                handle_managed_ide_state(&state, "demo", "get", &payload).unwrap(),
                Value::Null
            );
        }
    }

    #[test]
    fn queued_managed_ide_writes_stop_at_database_close() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let scope = ide_scope("acct_test", "local", "/workspace/a", "workspace");
        let payload = json!({"scope": scope["scope"], "key": "selection", "value": {"line": 3}});
        let connection = managed_ide_state_connection(&state, "demo").unwrap();
        let result = std::thread::scope(|threads| {
            let locked = connection.lock();
            let write = threads.spawn(|| handle_managed_ide_state(&state, "demo", "set", &payload));
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while Arc::strong_count(&connection) <= 2 {
                assert!(std::time::Instant::now() < deadline);
                std::thread::yield_now();
            }
            state.close_databases("demo");
            drop(locked);
            write.join().unwrap()
        });
        assert_eq!(
            handle_managed_ide_state(&state, "demo", "get", &payload).unwrap(),
            Value::Null
        );
        assert!(result.is_err());
    }

    #[test]
    fn managed_ide_state_open_failure_retries_and_reopened_state_keeps_data() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let directory = state.plugin_host_state_dir("demo");
        std::fs::create_dir_all(directory.parent().unwrap()).unwrap();
        std::fs::write(&directory, "blocked").unwrap();
        assert!(managed_ide_state_connection(&state, "demo").is_err());
        assert!(state.managed_ide_connections.read().is_empty());
        std::fs::remove_file(&directory).unwrap();
        let scope = ide_scope("acct_test", "local", "/workspace/a", "workspace");
        let payload = json!({"scope": scope["scope"], "key": "selection", "value": {"line": 3}});
        handle_managed_ide_state(&state, "demo", "set", &payload).unwrap();
        drop(state);
        let reopened = seeded_state(&tmp);
        assert_eq!(
            handle_managed_ide_state(&reopened, "demo", "get", &payload).unwrap(),
            json!({"line": 3})
        );
    }

    #[test]
    fn db_caches_require_an_active_account_and_refresh_after_account_changes() {
        let tmp = TempDir::new().unwrap();
        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        for error in [
            plugin_db_connection(&state, "demo").unwrap_err(),
            managed_ide_state_connection(&state, "demo").unwrap_err(),
        ] {
            assert_eq!(error.code, "PERMISSION_DENIED");
        }
        assert!(state.db_connections.read().is_empty());
        assert!(state.managed_ide_connections.read().is_empty());
        state.activate_account("acct_a").unwrap();
        let plugin_a = plugin_db_connection(&state, "demo").unwrap();
        let ide_a = managed_ide_state_connection(&state, "demo").unwrap();
        state.clear_account();
        assert!(state.db_connections.read().is_empty());
        assert!(state.managed_ide_connections.read().is_empty());
        assert!(state.db_openers.lock().is_empty());
        assert!(plugin_db_connection(&state, "demo").is_err());
        assert!(managed_ide_state_connection(&state, "demo").is_err());
        state.activate_account("acct_b").unwrap();
        assert!(state.db_connections.read().is_empty());
        assert!(state.managed_ide_connections.read().is_empty());
        let plugin_b = plugin_db_connection(&state, "demo").unwrap();
        let ide_b = managed_ide_state_connection(&state, "demo").unwrap();
        assert!(!Arc::ptr_eq(&plugin_a, &plugin_b));
        assert!(!Arc::ptr_eq(&ide_a, &ide_b));
        state.activate_account("acct_b").unwrap();
        assert!(Arc::ptr_eq(
            &plugin_b,
            &plugin_db_connection(&state, "demo").unwrap()
        ));
        assert!(Arc::ptr_eq(
            &ide_b,
            &managed_ide_state_connection(&state, "demo").unwrap()
        ));
        state.clear_account();
        state.db_connections.write().clear();
        state.managed_ide_connections.write().clear();
        assert!(plugin_db_connection(&state, "demo").is_err());
        assert!(managed_ide_state_connection(&state, "demo").is_err());
        assert!(state.db_connections.read().is_empty());
        assert!(state.managed_ide_connections.read().is_empty());
    }

    #[test]
    fn managed_ide_state_is_host_owned_and_partitioned() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let workspace_a = ide_scope("acct_a", "local", "/workspace/a", "workspace");
        let workspace_b = ide_scope("acct_a", "local", "/workspace/b", "workspace");
        let set_a = json!({
            "scope": workspace_a["scope"],
            "key": "selection",
            "value": { "line": 7 }
        });
        handle_managed_ide_state(&state, "demo", "set", &set_a).unwrap();

        let get_a = json!({ "scope": workspace_a["scope"], "key": "selection" });
        let get_b = json!({ "scope": workspace_b["scope"], "key": "selection" });
        assert_eq!(
            handle_managed_ide_state(&state, "demo", "get", &get_a).unwrap(),
            json!({ "line": 7 })
        );
        assert_eq!(
            handle_managed_ide_state(&state, "demo", "get", &get_b).unwrap(),
            Value::Null
        );
        assert!(state
            .plugin_host_state_dir("demo")
            .join("managed-ide-state.db")
            .is_file());
        assert!(!state
            .plugin_dir("demo")
            .join("data/managed-ide-state.db")
            .exists());
    }

    #[test]
    fn managed_ide_state_validates_keys_and_enforces_partition_quota() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let scope = ide_scope("acct_a", "local", "/workspace/a", "global");
        let invalid = json!({ "scope": scope["scope"], "key": "", "value": true });
        assert!(handle_managed_ide_state(&state, "demo", "set", &invalid).is_err());

        let oversized = json!({
            "scope": scope["scope"],
            "key": "large",
            "value": "x".repeat(MAX_MANAGED_IDE_STATE_BYTES + 1)
        });
        assert!(handle_managed_ide_state(&state, "demo", "set", &oversized).is_err());
    }

    #[test]
    fn secret_enumeration_cannot_prune_a_pending_first_write() {
        use std::sync::mpsc::channel;
        use std::time::Duration;
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let plugin = "ide-index-race";
        crate::permissions::grant_permission_for_state(
            &state,
            plugin.into(),
            "secrets:write".into(),
            "test".into(),
            None,
            None,
        )
        .unwrap();
        let scope = ide_scope("acct_test", "local", "workspace", "secrets");
        let key = uuid::Uuid::new_v4().to_string();
        let entry = json!({ "scope": scope["scope"], "key": key, "value": "fixture" });
        let owner = crate::plugin_db::bind_worker(&state, plugin).unwrap();
        let connection = managed_ide_state_connection(&state, plugin).unwrap();
        let (inserted, wait_insert) = channel();
        let (resume, wait_resume) = channel();
        connection
            .lock()
            .update_hook(Some(move |op, _: &str, table: &str, _: i64| {
                if op == rusqlite::hooks::Action::SQLITE_INSERT
                    && table == "managed_ide_secret_keys"
                {
                    inserted.send(()).unwrap();
                    wait_resume.recv_timeout(Duration::from_secs(10)).unwrap();
                }
            }))
            .unwrap();
        let write = StorageCall {
            state: &state,
            plugin_id: plugin,
            owner: &owner,
            permission: Some("secrets:write"),
        };
        let read = StorageCall {
            permission: None,
            ..write
        };
        let (done, wait_done) = channel();
        std::thread::scope(|threads| {
            let setter = threads.spawn(|| super::handle_managed_ide_secrets(&write, "set", &entry));
            wait_insert.recv_timeout(Duration::from_secs(5)).unwrap();
            let account = state.active_account.write();
            resume.send(()).unwrap();
            let list = threads.spawn(|| {
                let result = super::handle_managed_ide_secrets(&read, "keys", &scope);
                done.send(()).unwrap();
                result
            });
            let _ = wait_done.recv_timeout(Duration::from_millis(250));
            drop(account);
            setter.join().unwrap().unwrap();
            list.join().unwrap().unwrap();
        });
        assert_eq!(
            handle_managed_ide_secrets(&state, plugin, "keys", &scope).unwrap(),
            json!([key])
        );
        clear_managed_ide_secrets(&state, plugin).unwrap();
        assert_eq!(
            handle_managed_ide_secrets(&state, plugin, "get", &entry).unwrap(),
            Value::Null
        );
    }

    #[test]
    fn managed_ide_secrets_are_keyring_backed_indexed_and_partitioned() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let workspace_a = ide_scope("acct_a", "local", "/workspace/a", "secrets");
        let workspace_b = ide_scope("acct_a", "local", "/workspace/b", "secrets");
        let key = format!("token-{}", uuid::Uuid::new_v4());
        let set = json!({ "scope": workspace_a["scope"], "key": key.clone(), "value": "secret" });
        handle_managed_ide_secrets(&state, "demo", "set", &set).unwrap();

        let get_a = json!({ "scope": workspace_a["scope"], "key": key.clone() });
        let get_b = json!({ "scope": workspace_b["scope"], "key": key.clone() });
        assert_eq!(
            handle_managed_ide_secrets(&state, "demo", "get", &get_a).unwrap(),
            Value::String("secret".into())
        );
        assert_eq!(
            handle_managed_ide_secrets(&state, "demo", "get", &get_b).unwrap(),
            Value::Null
        );
        assert_eq!(
            handle_managed_ide_secrets(
                &state,
                "demo",
                "keys",
                &json!({ "scope": workspace_a["scope"] })
            )
            .unwrap(),
            json!([key.clone()])
        );
        handle_managed_ide_secrets(&state, "demo", "delete", &get_a).unwrap();
        assert_eq!(
            handle_managed_ide_secrets(
                &state,
                "demo",
                "keys",
                &json!({ "scope": workspace_a["scope"] })
            )
            .unwrap(),
            json!([])
        );
    }

    #[test]
    fn resolve_scoped_blocks_traversal_and_absolute() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        assert!(resolve_scoped(&state, "demo", "../../etc/passwd").is_err());
        assert!(resolve_scoped(&state, "demo", "a/../../b").is_err());
        #[cfg(windows)]
        assert!(resolve_scoped(&state, "demo", "C:/Windows/system32").is_err());
        #[cfg(not(windows))]
        assert!(resolve_scoped(&state, "demo", "/etc/passwd").is_err());
        // A clean relative path resolves inside the sandbox.
        let ok = resolve_scoped(&state, "demo", "notes/today.txt").unwrap();
        assert!(ok.starts_with(state.plugin_host_state_dir("demo").join("data")));
    }

    #[test]
    fn plugin_file_reads_and_copies_enforce_the_byte_ceiling() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let root = state.plugin_host_state_dir("demo").join("data");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::File::create(root.join("large.txt"))
            .unwrap()
            .set_len(MAX_PLUGIN_FS_READ_BYTES as u64 + 1)
            .unwrap();
        let args = json!({"path":"large.txt","src":"large.txt","dest":"copy.txt"});
        for op in ["readText", "readBinary", "copy"] {
            assert!(handle_fs(&state, "demo", op, &args)
                .unwrap_err()
                .message
                .contains("exceeds"));
        }
        assert!(!root.join("copy.txt").exists());
    }

    #[test]
    fn a_program_gets_an_absolute_path_and_its_file_is_read_in_slices() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let call = |op: &str, payload: Value| handle_fs(&state, "demo", op, &payload);
        let folder = call("resolvePath", json!({ "path": "." })).unwrap();
        let folder = PathBuf::from(folder.as_str().unwrap());
        assert!(folder.is_absolute() && folder.is_dir());

        // Nothing is there yet: the program makes the file.
        call("mkdir", json!({ "path": "clips" })).unwrap();
        let target = call("resolvePath", json!({ "path": "clips/run.mp4" })).unwrap();
        let target = PathBuf::from(target.as_str().unwrap());
        assert_eq!(target, folder.join("clips").join("run.mp4"));
        std::fs::write(&target, b"abcdef").unwrap();

        let chunk = |offset: u64| {
            call(
                "readChunk",
                json!({ "path": "clips/run.mp4", "offset": offset, "length": 4 }),
            )
            .unwrap()
        };
        let first = chunk(0);
        assert_eq!(first["dataBase64"], "YWJjZA==");
        assert_eq!((&first["size"], &first["eof"]), (&json!(6), &json!(false)));
        let last = chunk(4);
        assert_eq!(
            (&last["bytesRead"], &last["eof"]),
            (&json!(2), &json!(true))
        );
        assert_eq!(last["version"], first["version"]);

        for path in ["../other", "/etc/hosts", ""] {
            assert!(
                call("resolvePath", json!({ "path": path })).is_err(),
                "{path}"
            );
        }
        assert!(call("readChunk", json!({ "path": "clips/run.mp4" })).is_err());
    }

    #[tokio::test]
    async fn upload_authorizes_actual_method_before_opening_the_file() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        state.set_network_allowlist("demo", vec!["observability.test".into()]);
        state.set_network_rules(
            "demo",
            vec![NetworkAccessRule {
                domain: "observability.test".into(),
                methods: vec!["POST".into()],
                paths: vec!["/api/logs/*".into()],
                protocols: None,
                ports: None,
            }],
        );
        let denied = handle_network(
            &state,
            "demo",
            "upload",
            &json!({
                "url": "https://observability.test/api/logs/recent",
                "filePath": "missing.txt", "method": "put",
                "fileContentPolicy": "allow", "dataClassification": "public"
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(denied.code, "PERMISSION_DENIED");
    }

    #[test]
    fn fs_write_then_read_roundtrips_in_sandbox() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let write = handle_fs(
            &state,
            "demo",
            "writeText",
            &json!({ "path": "sub/file.txt", "content": "hello" }),
        )
        .unwrap();
        assert_eq!(write, Value::Null);
        let read = handle_fs(
            &state,
            "demo",
            "readText",
            &json!({ "path": "sub/file.txt" }),
        )
        .unwrap();
        assert_eq!(read, Value::String("hello".into()));
        let exists =
            handle_fs(&state, "demo", "exists", &json!({ "path": "sub/file.txt" })).unwrap();
        assert_eq!(exists, Value::Bool(true));
    }

    #[cfg(unix)]
    #[test]
    fn fs_rejects_symlinked_segments_inside_the_data_sandbox() {
        use std::os::unix::fs::symlink;

        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let data = state.plugin_host_state_dir("demo").join("data");
        let outside = tmp.path().join("outside");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "secret").unwrap();
        symlink(&outside, data.join("link")).unwrap();

        let error = handle_fs(
            &state,
            "demo",
            "readText",
            &json!({ "path": "link/secret.txt" }),
        )
        .unwrap_err();
        assert_eq!(error.code, "PERMISSION_DENIED");
    }

    #[test]
    fn fs_write_outside_sandbox_is_permission_denied() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let err = handle_fs(
            &state,
            "demo",
            "writeText",
            &json!({ "path": "../escape.txt", "content": "x" }),
        )
        .unwrap_err();
        assert_eq!(err.code, "PERMISSION_DENIED");
    }

    #[test]
    fn fs_missing_path_field_is_invalid_request() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let err = handle_fs(&state, "demo", "readText", &json!({})).unwrap_err();
        assert_eq!(err.code, "INVALID_REQUEST");
    }

    #[test]
    fn unknown_fs_op_is_not_supported() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let err = handle_fs(&state, "demo", "chmod", &json!({ "path": "x" })).unwrap_err();
        assert_eq!(err.code, "NOT_SUPPORTED");
    }

    #[test]
    fn purge_plugin_keyring_clears_only_the_requested_plugin_and_can_be_retried() {
        let namespace = secret_namespace("purge-demo");
        let other = secret_namespace("purge-other");
        cognia_secrets::keyring_secrets::set(&namespace, "example", "value").unwrap();
        cognia_secrets::keyring_secrets::set(&other, "example", "other").unwrap();
        purge_plugin_keyring("purge-demo").unwrap();
        purge_plugin_keyring("purge-demo").unwrap();
        assert!(cognia_secrets::keyring_secrets::get(&namespace, "example")
            .unwrap()
            .is_none());
        assert_eq!(
            cognia_secrets::keyring_secrets::get(&other, "example")
                .unwrap()
                .as_deref(),
            Some("other")
        );
        purge_plugin_keyring("purge-other").unwrap();
    }

    #[test]
    fn secret_namespace_is_plugin_scoped() {
        assert_eq!(secret_namespace("my-plugin"), "plugin:my-plugin");
        assert_ne!(secret_namespace("a"), secret_namespace("b"));
    }

    #[test]
    fn response_serializes_with_camel_case_success_shape() {
        let resp = ok_response("req-1", "2.0.0", json!({ "x": 1 }));
        let s = serde_json::to_string(&resp).unwrap();
        assert!(s.contains("\"success\":true"));
        assert!(s.contains("\"requestId\":\"req-1\""));
        assert!(s.contains("\"runtimeVersion\""));
        assert!(s.contains("\"compat\""));
    }

    #[test]
    fn error_response_carries_typed_code() {
        let resp = err_response("req-2", "2.0.0", PluginApiError::not_supported("db:query"));
        assert!(!resp.success);
        let s = serde_json::to_string(&resp).unwrap();
        assert!(s.contains("\"code\":\"NOT_SUPPORTED\""));
        assert!(s.contains("\"success\":false"));
    }

    #[test]
    fn sdk_is_compatible_enforces_minimum() {
        // Wire default ("2.0.0") and the floor itself are compatible.
        assert!(sdk_is_compatible("2.0.0"));
        assert!(sdk_is_compatible("1.0.0"));
        assert!(sdk_is_compatible("1.5.3"));
        assert!(sdk_is_compatible("2")); // lenient on missing minor/patch
        assert!(sdk_is_compatible("2.0"));
        // Below the floor, or unparseable → incompatible (fail-closed).
        assert!(!sdk_is_compatible("0.9.0"));
        assert!(!sdk_is_compatible("0.0.1"));
        assert!(!sdk_is_compatible("garbage"));
        assert!(!sdk_is_compatible(""));
    }

    #[test]
    fn compat_for_reports_real_compatibility() {
        let ok = compat_for("2.0.0");
        assert!(ok.compatible);
        assert_eq!(ok.min_supported_sdk, "1.0.0");
        let bad = compat_for("0.9.0");
        assert!(!bad.compatible);
        assert_eq!(bad.min_supported_sdk, "1.0.0");
    }

    #[test]
    fn incompatible_sdk_error_has_typed_code() {
        let resp = err_response("req-3", "0.9.0", PluginApiError::incompatible_sdk("0.9.0"));
        assert!(!resp.success);
        let s = serde_json::to_string(&resp).unwrap();
        assert!(s.contains("\"code\":\"INCOMPATIBLE_SDK\""));
        assert!(s.contains("\"compatible\":false"));
    }

    #[test]
    fn capability_table_marks_db_supported_and_shell_unsupported() {
        let caps = capability_table();
        // db now has a real per-plugin SQLite backend.
        let db = caps.iter().find(|c| c.api == "db:query").unwrap();
        assert!(db.supported);
        assert!(db
            .required_permissions
            .contains(&"database:read".to_string()));
        let db_exec = caps.iter().find(|c| c.api == "db:execute").unwrap();
        assert!(db_exec.supported && db_exec.high_risk);
        // shell:execute now has a real, allowlist-gated host backend.
        let shell = caps.iter().find(|c| c.api == "shell:execute").unwrap();
        assert!(shell.supported && shell.high_risk);
        assert!(shell
            .required_permissions
            .contains(&"shell:execute".to_string()));
        let fs_write = caps.iter().find(|c| c.api == "fs:writeText").unwrap();
        assert!(fs_write.supported && fs_write.high_risk);
        assert!(fs_write
            .required_permissions
            .contains(&"filesystem:write".to_string()));
    }

    #[test]
    fn network_download_and_upload_are_advertised_supported() {
        let caps = capability_table();
        let dl = caps.iter().find(|c| c.api == "network:download").unwrap();
        assert!(dl.supported);
        let cancel = caps
            .iter()
            .find(|c| c.api == "network:cancelDownload")
            .unwrap();
        assert!(cancel.supported && cancel.required_permissions.is_empty());
        assert!(dl
            .required_permissions
            .contains(&"network:fetch".to_string()));
        let up = caps.iter().find(|c| c.api == "network:upload").unwrap();
        assert!(up.supported && up.high_risk);
        assert!(up
            .required_permissions
            .contains(&"network:upload".to_string()));
    }

    #[test]
    fn required_permission_covers_network_download_and_upload() {
        assert_eq!(
            required_permission("network", "download"),
            Some("network:fetch")
        );
        assert_eq!(
            required_permission("network", "upload"),
            Some("network:upload")
        );
    }

    #[test]
    fn network_guard_enforces_method_and_path_rules() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        state.set_network_allowlist("demo", vec!["observability.test".into()]);
        state.set_network_rules(
            "demo",
            vec![NetworkAccessRule {
                domain: "observability.test".into(),
                methods: vec!["GET".into()],
                paths: vec!["/api/logs/*".into()],
                protocols: None,
                ports: None,
            }],
        );

        assert!(guard_network_request(
            &state,
            "demo",
            "https://observability.test/api/logs/recent?limit=10",
            "GET"
        )
        .is_ok());
        assert_eq!(
            guard_network_request(
                &state,
                "demo",
                "https://observability.test/api/logs/recent",
                "DELETE"
            )
            .unwrap_err()
            .code,
            "PERMISSION_DENIED"
        );
        assert_eq!(
            guard_network_request(
                &state,
                "demo",
                "https://observability.test/api/admin",
                "GET"
            )
            .unwrap_err()
            .code,
            "PERMISSION_DENIED"
        );
    }

    /// The proxy policy fails closed until hydrated; production does that at
    /// startup, these loopback tests establish it once (same as Open VSX).
    pub(crate) fn init_proxy() {
        static INIT: std::sync::Once = std::sync::Once::new();
        INIT.call_once(|| {
            cognia_net::proxy_config::apply_current(
                cognia_net::proxy_config::ProxyConfig::default(),
            )
            .expect("initialize proxy policy for plugin network tests");
        });
    }

    /// One-shot loopback HTTP server: answers each connection with `response`
    /// (connection closed) and records the raw request text it received.
    pub(crate) async fn loopback_server(response: String) -> (std::net::SocketAddr, Arc<Mutex<Vec<String>>>) {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let record = Arc::clone(&seen);
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut raw = Vec::new();
                let mut buf = [0_u8; 4096];
                loop {
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&buf[..n]);
                    let text = String::from_utf8_lossy(&raw).to_string();
                    if let Some(head_end) = text.find("\r\n\r\n") {
                        let length = text[..head_end]
                            .lines()
                            .find_map(|line| {
                                let (name, value) = line.split_once(':')?;
                                name.eq_ignore_ascii_case("content-length")
                                    .then(|| value.trim().parse::<usize>().ok())?
                            })
                            .unwrap_or(0);
                        if raw.len() >= head_end + 4 + length {
                            break;
                        }
                    }
                }
                record
                    .lock()
                    .push(String::from_utf8_lossy(&raw).to_string());
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });
        (addr, seen)
    }

    pub(crate) fn redirect_to(status: u16, location: &str) -> String {
        format!(
            "HTTP/1.1 {status} Redirect\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
    }

    pub(crate) fn ok_text(body: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    fn credential_headers() -> Value {
        json!({
            "Authorization": "Bearer secret-token",
            "X-Api-Key": "secret-key",
            "Api-Key": "secret-key",
            "Access-Token": "secret-token",
            "X-Goog-Api-Key": "secret-key",
            "Accept": "text/plain"
        })
    }

    fn assert_no_credentials(raw_request: &str) {
        let lower = raw_request.to_ascii_lowercase();
        for header in [
            "authorization:",
            "x-api-key:",
            "api-key:",
            "access-token:",
            "x-goog-api-key:",
            "referer:",
        ] {
            assert!(
                !lower.contains(header),
                "{header} followed the redirect: {raw_request}"
            );
        }
        assert!(
            !raw_request.contains("secret-"),
            "a credential value leaked: {raw_request}"
        );
        assert!(lower.contains("accept: text/plain"));
    }

    #[tokio::test]
    async fn plugin_network_limits_buffered_results_and_preserves_files_on_refusal() {
        init_proxy();
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        state.set_network_allowlist("demo", vec!["127.0.0.1".into()]);
        let (address, _) = loopback_server(
            "HTTP/1.1 200 OK\r\nContent-Length: 999999999\r\nConnection: close\r\n\r\n".into(),
        )
        .await;
        let path = "out.bin";
        let dir = plugin_files_dir(&state, "demo").unwrap();
        crate::contained_path::write_plugin_file(&dir, path, b"original").unwrap();
        for op in ["fetch", "download", "upload"] {
            let error = handle_network(
                &state,
                "demo",
                op,
                &json!({
                    "url": format!("http://{address}/file"),
                    "destPath": "out.bin",
                    "filePath": "out.bin",
                    "fileContentPolicy": "allow",
                    "dataClassification": "internal",
                }),
            )
            .await
            .unwrap_err();
            assert!(
                error.message.contains("download_body_too_large"),
                "{error:?}"
            );
        }
        assert_eq!(std::fs::read(dir.join(path)).unwrap(), b"original");
    }

    #[tokio::test]
    async fn local_plugin_network_requires_an_explicit_host() {
        init_proxy();
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        state.set_network_allowlist("demo", vec!["*".into()]);
        let (address, seen) = loopback_server(ok_text("local")).await;
        let payload = json!({
            "url": format!("http://{address}/file?key=synthetic-query-value"),
            "destPath": "out.bin"
        });
        for op in ["fetch", "download"] {
            let error = handle_network(&state, "demo", op, &payload)
                .await
                .unwrap_err();
            assert!(!error.message.contains("http://"));
            assert!(!error.message.contains("synthetic-query-value"));
            assert!(error.message.contains("destination denied"));
        }
        assert!(seen.lock().is_empty());
        state.set_network_allowlist("demo", vec!["127.0.0.1".into()]);
        let result = handle_network(&state, "demo", "fetch", &payload)
            .await
            .unwrap();
        assert_eq!(result["data"], "local");
    }

    #[tokio::test]
    async fn fetch_redirects_drop_credentials_across_origins() {
        init_proxy();
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        state.set_network_allowlist("demo", vec!["127.0.0.1".into()]);
        let (second, second_seen) = loopback_server(ok_text("done")).await;
        let (first, first_seen) =
            loopback_server(redirect_to(302, &format!("http://{second}/end"))).await;
        let response = handle_network(
            &state,
            "demo",
            "fetch",
            &json!({
                "url": format!("http://{first}/start"),
                "options": { "method": "GET", "headers": credential_headers() }
            }),
        )
        .await
        .unwrap();
        assert_eq!(response["status"], 200);
        assert_eq!(response["data"], "done");
        assert!(first_seen.lock()[0]
            .to_ascii_lowercase()
            .contains("x-api-key: secret-key"));
        assert_no_credentials(&second_seen.lock()[0]);
    }

    #[tokio::test]
    async fn fetch_refuses_a_redirect_outside_the_allowlist_without_contacting_it() {
        init_proxy();
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        state.set_network_allowlist("demo", vec!["127.0.0.1".into()]);
        let (second, second_seen) = loopback_server(ok_text("never")).await;
        // `localhost` reaches the same loopback server but is not allowlisted.
        let (first, _) = loopback_server(redirect_to(
            307,
            &format!("http://localhost:{}/end", second.port()),
        ))
        .await;
        let error = handle_network(
            &state,
            "demo",
            "fetch",
            &json!({
                "url": format!("http://{first}/start"),
                "options": { "method": "GET", "headers": credential_headers() }
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "PERMISSION_DENIED");
        assert!(error.message.contains("localhost"));
        assert!(second_seen.lock().is_empty());
    }

    #[tokio::test]
    async fn fetch_refuses_a_redirect_to_an_undeclared_local_port() {
        init_proxy();
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let (second, second_seen) = loopback_server(ok_text("never")).await;
        let (first, _) =
            loopback_server(redirect_to(302, &format!("http://{second}/helper/end"))).await;
        state.set_network_allowlist("demo", vec!["127.0.0.1".into()]);
        state.set_network_rules(
            "demo",
            vec![NetworkAccessRule {
                domain: "127.0.0.1".into(),
                methods: vec!["GET".into()],
                paths: vec!["/helper/*".into()],
                protocols: Some(vec!["http".into()]),
                ports: Some(vec![first.port()]),
            }],
        );
        let error = handle_network(
            &state,
            "demo",
            "fetch",
            &json!({ "url": format!("http://{first}/helper/start") }),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "PERMISSION_DENIED");
        assert!(second_seen.lock().is_empty());
    }

    #[tokio::test]
    async fn download_cancelled_while_receiving_never_opens_the_destination() {
        interrupted_download(DownloadStop::Caller).await;
    }

    #[tokio::test]
    async fn download_in_progress_is_cancelled_by_the_renderer_disable_command() {
        interrupted_download(DownloadStop::Disable).await;
    }

    #[tokio::test]
    async fn download_in_progress_is_cancelled_on_network_revocation() {
        interrupted_download(DownloadStop::Revoke).await;
    }

    enum DownloadStop {
        Caller,
        Disable,
        Revoke,
    }

    async fn interrupted_download(reason: DownloadStop) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        init_proxy();
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        state.set_network_allowlist("demo", vec!["127.0.0.1".into()]);
        let root = plugin_files_dir(&state, "demo").unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/file", listener.local_addr().unwrap());
        let payload = json!({"url":url, "destPath":"cancelled.txt","callId":"during-body"});
        crate::permissions::grant_permission_for_state(
            &state,
            "demo".into(),
            "network:fetch".into(),
            "user".into(),
            None,
            None,
        )
        .unwrap();
        let receive = dispatch(None, &state, "demo", "network:download", &payload);
        let cancel = async {
            let (mut conn, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            assert!(conn.read(&mut request).await.unwrap() > 0);
            conn.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\na")
                .await
                .unwrap();
            match reason {
                DownloadStop::Caller => {
                    dispatch(
                        None,
                        &state,
                        "demo",
                        "network:cancelDownload",
                        &json!({"callId":"during-body"}),
                    )
                    .await
                    .unwrap();
                }
                DownloadStop::Disable => crate::lifecycle::plugin_set_status_for_state(
                    &state,
                    "demo".into(),
                    "disabled".into(),
                )
                .unwrap(),
                DownloadStop::Revoke => crate::permissions::revoke_permission_for_state(
                    &state,
                    "demo".into(),
                    "network:fetch".into(),
                    None,
                )
                .unwrap(),
            }
            let _ = conn.write_all(b"bc").await;
        };
        let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::join!(receive, cancel)
        })
        .await
        .expect("a cancelled transfer releases both sides");
        assert!(!root.join("cancelled.txt").exists());
        assert_eq!(result.unwrap_err().code, "CANCELLED");
        assert!(state.cancellable_calls.lock().is_empty());
    }

    #[tokio::test]
    async fn deferred_batch_storage_cannot_outlive_uninstall_or_rebind() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        init_proxy();
        for uninstall in [true, false] {
            let tmp = TempDir::new().unwrap();
            let state = seeded_state(&tmp);
            state.set_network_allowlist("demo", vec!["127.0.0.1".into()]);
            for permission in ["network:fetch", "filesystem:write"] {
                crate::permissions::grant_permission_for_state(
                    &state,
                    "demo".into(),
                    permission.into(),
                    "user".into(),
                    None,
                    None,
                )
                .unwrap();
            }
            let first = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let (next, observed) = loopback_server(ok_text("late")).await;
            let batch = BatchInvokeRequest {
                sdk_version: "2.0.0".into(),
                plugin_id: "demo".into(),
                strategy: None,
                requests: [
                    (
                        "network:fetch",
                        json!({"url": format!("http://{}/start", first.local_addr().unwrap())}),
                    ),
                    ("fs:writeText", json!({"path":"late.txt","content":"late"})),
                    (
                        "network:download",
                        json!({"url": format!("http://{next}/late"),"destPath":"late.bin"}),
                    ),
                ]
                .into_iter()
                .map(|(api, payload)| BatchRequestItem {
                    request_id: api.into(),
                    api: api.into(),
                    payload,
                })
                .collect(),
            };
            let replace = async {
                let (mut socket, _) = first.accept().await.unwrap();
                let mut request = [0; 2048];
                assert!(socket.read(&mut request).await.unwrap() > 0);
                if uninstall {
                    crate::lifecycle::plugin_uninstall_for_state(&state, "demo".into(), true)
                        .await
                        .unwrap();
                } else {
                    state.clear_account();
                    state.activate_account("acct_test").unwrap();
                }
                socket.write_all(ok_text("first").as_bytes()).await.unwrap();
            };
            let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(6), async {
                tokio::join!(plugin_api_batch_invoke_for_state(&state, batch), replace)
            })
            .await
            .unwrap();
            let items = result.unwrap().results;
            assert_eq!(items.len(), 3);
            assert!(items[0].success, "{items:?}");
            assert!(
                observed.lock().is_empty(),
                "late request after uninstall={uninstall}: {items:?}"
            );
            assert!(!state.plugin_host_state_dir("demo").join("data").exists());
            for item in &items[1..] {
                assert_eq!(item.error.as_ref().unwrap().code, "PERMISSION_DENIED");
            }
        }
    }

    #[test]
    fn cancelled_download_in_the_blocking_queue_leaves_no_data_folder() {
        init_proxy();
        let tmp = TempDir::new().unwrap();
        let state = PluginRuntimeState::new(tmp.path().join("plugins"));
        state.activate_account("acct_test").unwrap();
        state.set_network_allowlist("demo", vec!["127.0.0.1".into()]);
        tokio::runtime::Builder::new_current_thread()
            .max_blocking_threads(1)
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let payload = json!({
                    "url": format!("http://{}/file", listener.local_addr().unwrap()),
                    "destPath": "queued.txt",
                    "callId": "queued"
                });
                let (release, blocked) = std::sync::mpsc::channel();
                let blocker = tokio::task::spawn_blocking(move || {
                    blocked
                        .recv_timeout(std::time::Duration::from_secs(5))
                        .unwrap();
                });
                let download = handle_network(&state, "demo", "download", &payload);
                tokio::pin!(download);
                tokio::select! {
                    biased;
                    out = &mut download => panic!("download bypassed the queue: {out:?}"),
                    _ = std::future::ready(()) => {}
                }
                state.cleanup_plugin_resources("demo");
                let error = tokio::time::timeout(std::time::Duration::from_secs(2), download)
                    .await
                    .unwrap()
                    .unwrap_err();
                assert_eq!(error.code, "CANCELLED");
                release.send(()).unwrap();
                blocker.await.unwrap();
                tokio::task::spawn_blocking(|| {}).await.unwrap();
                assert!(!state.plugin_host_state_dir("demo").exists());
            });
    }

    #[tokio::test]
    async fn download_cancellation_before_ipc_delivery_skips_the_request() {
        init_proxy();
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        state.set_network_allowlist("demo", vec!["127.0.0.1".into()]);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let payload = json!({"url":format!("http://{}/file", listener.local_addr().unwrap()),"destPath":"early.txt","callId":"early"});
        handle_network(&state, "demo", "cancelDownload", &json!({"callId":"early"}))
            .await
            .unwrap();
        tokio::select! {
            outcome = handle_network(&state, "demo", "download", &payload) => {
                assert_eq!(outcome.unwrap_err().code, "CANCELLED");
            },
            _ = listener.accept() => panic!("an already cancelled call started a transfer"),
            _ = tokio::time::sleep(std::time::Duration::from_secs(3)) => panic!("cancellation stalled"),
        }
    }

    #[tokio::test]
    async fn download_preserves_the_previous_file_and_returns_the_new_name() {
        init_proxy();
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        state.set_network_allowlist("demo", vec!["127.0.0.1".into()]);
        let root = plugin_files_dir(&state, "demo").unwrap();
        std::fs::create_dir_all(root.join("reports")).unwrap();
        let old = root.join("reports/report.csv");
        std::fs::write(&old, b"original").unwrap();
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let server = listener.local_addr().unwrap();
        let payload =
            json!({"url":format!("http://{server}/file"), "destPath":"reports/report.csv"});
        let download = handle_network(&state, "demo", "download", &payload);
        let serve = async {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            assert!(socket.read(&mut request).await.unwrap() > 0);
            socket.write_all(ok_text("new").as_bytes()).await.unwrap();
        };
        let (result, ()) = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            tokio::join!(download, serve)
        })
        .await
        .unwrap();
        let result = result.unwrap();
        assert!(state.cancellable_calls.lock().is_empty());
        assert_eq!(std::fs::read(old).unwrap(), b"original");
        assert_eq!(result["confirmation"], "written");
        assert_eq!(result["path"], "reports/report (1).csv");
        assert_eq!(
            std::fs::read(root.join(result["path"].as_str().unwrap())).unwrap(),
            b"new"
        );
    }

    #[tokio::test]
    async fn download_redirects_drop_credentials_and_recheck_the_allowlist() {
        init_proxy();
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        state.set_network_allowlist("demo", vec!["127.0.0.1".into()]);
        let (second, second_seen) = loopback_server(ok_text("file-bytes")).await;
        let (first, _) = loopback_server(redirect_to(302, &format!("http://{second}/file"))).await;
        let result = handle_network(
            &state,
            "demo",
            "download",
            &json!({
                "url": format!("http://{first}/file"),
                "destPath": "out.bin",
                "headers": credential_headers()
            }),
        )
        .await
        .unwrap();
        assert_eq!(result["size"], "file-bytes".len());
        assert_no_credentials(&second_seen.lock()[0]);

        let (blocked, blocked_seen) = loopback_server(ok_text("never")).await;
        let (first, _) = loopback_server(redirect_to(
            302,
            &format!("http://localhost:{}/file", blocked.port()),
        ))
        .await;
        let error = handle_network(
            &state,
            "demo",
            "download",
            &json!({ "url": format!("http://{first}/file"), "destPath": "out2.bin" }),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "PERMISSION_DENIED");
        assert!(blocked_seen.lock().is_empty());
    }

    #[tokio::test]
    async fn upload_307_replays_the_body_without_credentials_across_origins() {
        init_proxy();
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        state.set_network_allowlist("demo", vec!["127.0.0.1".into()]);
        crate::contained_path::write_plugin_file(
            &plugin_files_dir(&state, "demo").unwrap(),
            "payload.bin",
            b"upload-body",
        )
        .unwrap();
        let (second, second_seen) = loopback_server(ok_text("stored")).await;
        let (first, _) = loopback_server(redirect_to(307, &format!("http://{second}/store"))).await;
        let response = handle_network(
            &state,
            "demo",
            "upload",
            &json!({
                "url": format!("http://{first}/upload"),
                "filePath": "payload.bin",
                "headers": credential_headers(),
                "fileContentPolicy": "allow",
                "dataClassification": "internal"
            }),
        )
        .await
        .unwrap();
        assert_eq!(response["status"], 200);
        let received = second_seen.lock()[0].clone();
        assert!(received.starts_with("POST /store "));
        assert!(received.ends_with("upload-body"));
        assert_no_credentials(&received);
    }

    #[tokio::test]
    async fn download_rejects_a_dest_path_escaping_the_sandbox() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        // No allowlist declared, so the egress gate itself denies the host —
        // either that or the sandbox-scope check would reject the traversal;
        // both fail closed with the same PERMISSION_DENIED error code.
        let err = handle_network(
            &state,
            "demo",
            "download",
            &json!({ "url": "https://files.test/a.bin", "destPath": "../escape.bin" }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "PERMISSION_DENIED");
    }

    #[tokio::test]
    async fn download_denies_a_non_allowlisted_host() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        state.set_network_allowlist("demo", vec!["allowed.test".into()]);
        let err = handle_network(
            &state,
            "demo",
            "download",
            &json!({ "url": "https://evil.test/a.bin", "destPath": "out.bin" }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "PERMISSION_DENIED");
    }

    #[tokio::test]
    async fn upload_reports_a_missing_sandbox_file() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        // A declared allowlist passes the egress gate; the read of a
        // nonexistent sandbox file fails before any network call.
        state.set_network_allowlist("demo", vec!["files.test".into()]);
        let err = handle_network(
            &state,
            "demo",
            "upload",
            &json!({
                "url": "https://files.test/u",
                "filePath": "nope.bin",
                "fileContentPolicy": "allow",
                "dataClassification": "internal"
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "INTERNAL");
    }

    #[tokio::test]
    async fn upload_blocks_file_content_by_default() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        state.set_network_allowlist("demo", vec!["files.test".into()]);
        let err = handle_network(
            &state,
            "demo",
            "upload",
            &json!({ "url": "https://files.test/u", "filePath": "payload.bin" }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "PERMISSION_DENIED");
        assert!(err.message.contains("file content is blocked"));
    }

    #[tokio::test]
    async fn upload_allow_requires_data_classification() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        state.set_network_allowlist("demo", vec!["files.test".into()]);
        let err = handle_network(
            &state,
            "demo",
            "upload",
            &json!({
                "url": "https://files.test/u",
                "filePath": "payload.bin",
                "fileContentPolicy": "allow"
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "PERMISSION_DENIED");
        assert!(err.message.contains("requires dataClassification"));
    }

    #[tokio::test]
    async fn download_allows_a_declared_domain_but_denies_others() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        state.set_network_allowlist("demo", vec!["allowed.test".into()]);
        // A declared but non-matching host is denied before any fetch.
        let err = handle_network(
            &state,
            "demo",
            "download",
            &json!({ "url": "https://evil.test/a.bin", "destPath": "x.bin" }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "PERMISSION_DENIED");
        // A different plugin that declared nothing is denied by default too
        // (fail-closed) — an undeclared allowlist is no longer unrestricted.
        let other = handle_network(
            &state,
            "undeclared",
            "download",
            &json!({ "url": "https://evil.test/a.bin", "destPath": "x.bin" }),
        )
        .await
        .unwrap_err();
        assert_eq!(other.code, "PERMISSION_DENIED");
    }

    #[test]
    fn shell_command_allowed_is_deny_by_default_and_stem_matched() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        // Deny-by-default: a plugin that declared nothing runs nothing.
        assert!(!state.shell_command_allowed("demo", "git"));
        state.set_shell_allowlist("demo", vec!["git".into(), "node".into()]);
        assert!(state.shell_command_allowed("demo", "git"));
        assert!(state.shell_command_allowed("demo", "git.exe")); // .exe stem tolerated
        assert!(state.shell_command_allowed("demo", "/usr/bin/git")); // absolute-path stem
        assert!(!state.shell_command_allowed("demo", "rm")); // undeclared → denied
        assert!(!state.shell_command_allowed("other", "git")); // wrong plugin → denied
    }

    #[tokio::test]
    async fn shell_spawn_requires_separate_grant_and_manifest() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let payload = json!({"command": "cat"});
        state.set_shell_allowlist("demo", vec!["other".into()]);
        for permission in ["shell:execute", "process:spawn"] {
            crate::permissions::grant_permission_for_state(
                &state,
                "demo".into(),
                permission.into(),
                "test".into(),
                None,
                None,
            )
            .unwrap();
            let err = dispatch(None, &state, "demo", "shell:spawn", &payload)
                .await
                .unwrap_err();
            assert_eq!(err.code, "PERMISSION_DENIED", "{err:?}");
            assert!(err.message.contains(if permission == "shell:execute" {
                "process:spawn"
            } else {
                "shellCommands"
            }));
        }
        assert!(capability_table().iter().any(|cap| cap.api == "shell:spawn"
            && cap.high_risk
            && cap.supported
            && cap.required_permissions == ["process:spawn"]));
        for op in ["spawn", "read", "write", "wait", "kill", "release"] {
            assert_eq!(required_permission("shell", op), Some("process:spawn"));
        }
    }

    #[cfg(unix)]
    fn shell_state(tmp: &TempDir) -> PluginRuntimeState {
        let state = seeded_state(tmp);
        state.set_shell_allowlist("demo", vec!["cat".into()]);
        for plugin in ["demo", "other"] {
            crate::permissions::grant_permission_for_state(
                &state,
                plugin.into(),
                "process:spawn".into(),
                "test".into(),
                None,
                None,
            )
            .unwrap();
        }
        state
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shell_spawn_release_after_revocation_is_a_noop() {
        let tmp = TempDir::new().unwrap();
        let state = shell_state(&tmp);
        state.set_shell_allowlist("other", vec!["cat".into()]);
        let launch = json!({"command": "cat"});
        let owned = dispatch(None, &state, "demo", "shell:spawn", &launch)
            .await
            .unwrap();
        let other = dispatch(None, &state, "other", "shell:spawn", &launch)
            .await
            .unwrap();
        crate::permissions::revoke_permission_for_state(
            &state,
            "demo".into(),
            "process:spawn".into(),
            None,
        )
        .unwrap();
        assert!(!state.has_permission("demo", "process:spawn"));
        assert!(!state
            .shell_processes
            .read()
            .contains_key(owned["id"].as_str().unwrap()));
        for handle in [&owned, &owned, &other, &json!({"id": "unknown"})] {
            assert_eq!(
                dispatch(None, &state, "demo", "shell:release", handle)
                    .await
                    .unwrap(),
                Value::Null
            );
        }
        assert!(state
            .shell_processes
            .read()
            .contains_key(other["id"].as_str().unwrap()));
        for op in [
            "shell:spawn",
            "shell:read",
            "shell:write",
            "shell:wait",
            "shell:kill",
        ] {
            let error = dispatch(None, &state, "demo", op, &owned)
                .await
                .unwrap_err();
            assert_eq!(error.code, "PERMISSION_DENIED");
        }
        dispatch(None, &state, "other", "shell:release", &other)
            .await
            .unwrap();
        assert!(state.shell_processes.read().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shell_spawn_streams_bytes_closes_stdin_and_scopes_handles() {
        let tmp = TempDir::new().unwrap();
        let state = shell_state(&tmp);
        let child = dispatch(
            None,
            &state,
            "demo",
            "shell:spawn",
            &json!({"command": "cat"}),
        )
        .await
        .unwrap();
        assert!(child["pid"].as_u64().unwrap() > 0);
        let id = child["id"].as_str().unwrap();
        let handle = json!({"id": id});
        let read = json!({"id": id, "stream": "stdout"});
        for api in [
            "shell:read",
            "shell:write",
            "shell:kill",
            "shell:wait",
            "shell:release",
        ] {
            assert!(dispatch(None, &state, "other", api, &read).await.is_err());
        }
        let input = "hello 你好\n";
        dispatch(
            None,
            &state,
            "demo",
            "shell:write",
            &json!({"id": id, "data": input}),
        )
        .await
        .unwrap();
        assert_eq!(
            dispatch(None, &state, "demo", "shell:read", &read)
                .await
                .unwrap(),
            json!(input.as_bytes())
        );
        dispatch(
            None,
            &state,
            "demo",
            "shell:write",
            &json!({"id": id, "data": null}),
        )
        .await
        .unwrap();
        assert_eq!(
            dispatch(None, &state, "demo", "shell:wait", &handle)
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            dispatch(None, &state, "demo", "shell:read", &read)
                .await
                .unwrap(),
            Value::Null
        );
        dispatch(None, &state, "demo", "shell:release", &handle)
            .await
            .unwrap();
        assert!(dispatch(None, &state, "demo", "shell:wait", &handle)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn run_shell_exec_captures_stdout_and_exit_code() {
        let (cmd, args) = if cfg!(windows) {
            (
                "cmd".to_string(),
                vec!["/C".to_string(), "echo".to_string(), "hello".to_string()],
            )
        } else {
            ("printf".to_string(), vec!["hello".to_string()])
        };
        let out = run_shell_exec(cmd, args, None, HashMap::new(), 30_000, "demo".into())
            .await
            .unwrap();
        assert_eq!(out.get("code").and_then(Value::as_i64), Some(0));
        assert_eq!(out.get("success").and_then(Value::as_bool), Some(true));
        assert!(out
            .get("stdout")
            .and_then(Value::as_str)
            .unwrap()
            .contains("hello"));
    }

    #[tokio::test]
    async fn run_shell_exec_times_out_on_a_long_command() {
        // A command that sleeps past the deadline must be killed and error.
        let (cmd, args) = if cfg!(windows) {
            (
                "cmd".to_string(),
                vec![
                    "/C".to_string(),
                    "ping".to_string(),
                    "-n".to_string(),
                    "5".to_string(),
                    "127.0.0.1".to_string(),
                ],
            )
        } else {
            ("sleep".to_string(), vec!["5".to_string()])
        };
        let err = run_shell_exec(cmd, args, None, HashMap::new(), 200, "demo".into())
            .await
            .unwrap_err();
        assert!(err.message.contains("timed out"), "got: {}", err.message);
    }

    #[tokio::test]
    async fn uninstall_keeps_stored_data_and_drops_credentials_unless_purged() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let host_state = state.plugin_host_state_dir("demo");
        let secret_key = format!("token-{}", uuid::Uuid::new_v4());
        let secret = json!({
            "scope": ide_scope("acct_a", "local", "/workspace/a", "secrets")["scope"],
            "key": secret_key,
            "value": "secret",
        });
        let selection = json!({
            "scope": ide_scope("acct_a", "local", "/workspace/a", "workspace")["scope"],
            "key": "selection",
            "value": 7,
        });
        // The purge runs without a package: what the first uninstall kept can
        // still be deleted.
        for purge_data in [false, true] {
            for sql in [
                "CREATE TABLE IF NOT EXISTS kept (id INTEGER)",
                "INSERT INTO kept VALUES (1)",
            ] {
                handle_db(&state, "demo", "execute", &json!({ "sql": sql })).unwrap();
            }
            let note = json!({ "path": "notes/today.txt", "content": "mine" });
            handle_fs(&state, "demo", "writeText", &note).unwrap();
            handle_managed_ide_state(&state, "demo", "set", &selection).unwrap();
            handle_managed_ide_secrets(&state, "demo", "set", &secret).unwrap();
            let node_runtime = host_state.join("node-runtime");
            std::fs::create_dir_all(&node_runtime).unwrap();

            crate::lifecycle::plugin_uninstall_for_state(&state, "demo".into(), purge_data)
                .await
                .unwrap();
            assert!(!state.plugin_dir("demo").exists());
            assert!(!node_runtime.exists());
            assert_eq!(host_state.exists(), !purge_data);
            // With the state database gone, nothing could find these again.
            assert_eq!(
                handle_managed_ide_secrets(&state, "demo", "get", &secret).unwrap(),
                Value::Null
            );
            if purge_data {
                break;
            }
            assert_eq!(
                handle_managed_ide_secrets(&state, "demo", "keys", &secret).unwrap(),
                json!([])
            );
            assert_eq!(
                handle_db(
                    &state,
                    "demo",
                    "query",
                    &json!({ "sql": "SELECT id FROM kept" })
                )
                .unwrap(),
                json!([{ "id": 1 }])
            );
            assert_eq!(
                handle_fs(&state, "demo", "readText", &note).unwrap(),
                json!("mine")
            );
            assert_eq!(
                handle_managed_ide_state(&state, "demo", "get", &selection).unwrap(),
                json!(7)
            );
        }
    }

    #[test]
    fn db_concurrent_first_access_uses_one_cached_connection() {
        use std::sync::Barrier;
        use std::thread;

        let tmp = TempDir::new().unwrap();
        let state = Arc::new(seeded_state(&tmp));
        let barrier = Arc::new(Barrier::new(16));
        let workers: Vec<_> = (0..16)
            .map(|_| {
                let state = Arc::clone(&state);
                let barrier = Arc::clone(&barrier);
                thread::spawn(move || {
                    barrier.wait();
                    plugin_db_connection(&state, "demo")
                })
            })
            .collect();
        let connections: Vec<_> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap().expect("open plugin database"))
            .collect();
        let cached = state.db_connections.read().get("demo").cloned().unwrap();
        assert!(
            connections
                .iter()
                .all(|connection| Arc::ptr_eq(connection, &cached)),
            "concurrent first calls must share the transaction connection"
        );
    }

    #[test]
    fn db_failed_open_is_retryable_and_plugin_connections_are_isolated() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let data = state.plugin_host_state_dir("demo").join("data");
        std::fs::create_dir_all(data.parent().unwrap()).unwrap();
        std::fs::write(&data, "blocked").unwrap();
        assert!(plugin_db_connection(&state, "demo").is_err());
        assert!(!state.db_connections.read().contains_key("demo"));
        std::fs::remove_file(&data).unwrap();
        let demo = plugin_db_connection(&state, "demo").unwrap();
        let again = plugin_db_connection(&state, "demo").unwrap();
        assert!(Arc::ptr_eq(&demo, &again));
        demo.lock()
            .execute_batch("CREATE TABLE only_demo (id INTEGER);")
            .unwrap();
        let other = plugin_db_connection(&state, "other").unwrap();
        assert!(!Arc::ptr_eq(&demo, &other));
        assert!(!other.lock().table_exists(None, "only_demo").unwrap());
        assert!(state
            .plugin_host_state_dir("demo")
            .join("data/plugin.db")
            .is_file());
        assert!(state
            .plugin_host_state_dir("other")
            .join("data/plugin.db")
            .is_file());
    }

    #[test]
    fn db_create_insert_query_roundtrips_in_the_plugin_sandbox() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        handle_db(
            &state,
            "demo",
            "createTable",
            &json!({
                "name": "notes",
                "schema": {
                    "columns": [
                        { "name": "id", "type": "integer" },
                        { "name": "body", "type": "text", "nullable": false }
                    ],
                    "primaryKey": "id"
                }
            }),
        )
        .unwrap();

        assert_eq!(
            handle_db(&state, "demo", "tableExists", &json!({ "name": "notes" })).unwrap(),
            Value::Bool(true)
        );

        let exec = handle_db(
            &state,
            "demo",
            "execute",
            &json!({ "sql": "INSERT INTO notes (id, body) VALUES (?1, ?2)", "params": [1, "hello"] }),
        )
        .unwrap();
        assert_eq!(exec.get("rowsAffected").and_then(Value::as_i64), Some(1));

        let rows = handle_db(
            &state,
            "demo",
            "query",
            &json!({ "sql": "SELECT id, body FROM notes WHERE id = ?1", "params": [1] }),
        )
        .unwrap();
        assert_eq!(
            rows,
            json!([{ "id": 1, "body": "hello" }]),
            "query returns column-keyed JSON rows"
        );

        // The file lives inside the plugin's own data sandbox.
        assert!(state
            .plugin_host_state_dir("demo")
            .join("data")
            .join("plugin.db")
            .exists());
    }

    #[test]
    fn db_transaction_rollback_discards_writes() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        handle_db(
            &state,
            "demo",
            "createTable",
            &json!({ "name": "t", "schema": { "columns": [{ "name": "v", "type": "integer" }] } }),
        )
        .unwrap();
        handle_db(&state, "demo", "beginTransaction", &json!({ "txId": "x" })).unwrap();
        handle_db(
            &state,
            "demo",
            "txExecute",
            &json!({ "txId": "x", "sql": "INSERT INTO t (v) VALUES (1)" }),
        )
        .unwrap();
        handle_db(&state, "demo", "rollback", &json!({ "txId": "x" })).unwrap();

        let rows = handle_db(
            &state,
            "demo",
            "query",
            &json!({ "sql": "SELECT v FROM t" }),
        )
        .unwrap();
        assert_eq!(rows, json!([]), "rolled-back insert must not persist");
    }

    #[test]
    fn db_create_table_rejects_identifiers_with_embedded_quotes() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let err = handle_db(
            &state,
            "demo",
            "createTable",
            &json!({ "name": "ev\"il", "schema": { "columns": [{ "name": "a", "type": "text" }] } }),
        )
        .unwrap_err();
        assert_eq!(err.code, "INVALID_REQUEST");
    }

    #[test]
    fn db_unknown_op_is_not_supported() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let err = handle_db(&state, "demo", "vacuum", &json!({})).unwrap_err();
        assert_eq!(err.code, "NOT_SUPPORTED");
    }

    #[test]
    fn plugin_and_managed_ide_databases_use_durable_wal_pragmas() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        state.activate_account("acct-pragmas").unwrap();

        handle_db(&state, "demo", "tableExists", &json!({ "name": "notes" })).unwrap();
        let db_conn = state
            .db_connections
            .read()
            .get("demo")
            .cloned()
            .expect("plugin.db opened");
        {
            let guard = db_conn.lock();
            let mode: String = guard
                .query_row("PRAGMA journal_mode", [], |r| r.get(0))
                .unwrap();
            let sync: i64 = guard
                .query_row("PRAGMA synchronous", [], |r| r.get(0))
                .unwrap();
            let busy: i64 = guard
                .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
                .unwrap();
            let fk: i64 = guard
                .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
                .unwrap();
            assert_eq!(mode.to_ascii_lowercase(), "wal");
            assert_eq!(sync, 2);
            assert!(busy >= 5_000);
            assert_eq!(fk, 1);
        }

        let ide_conn = managed_ide_state_connection(&state, "demo").expect("managed-ide-state.db opened");
        {
            let guard = ide_conn.lock();
            let mode: String = guard
                .query_row("PRAGMA journal_mode", [], |r| r.get(0))
                .unwrap();
            let sync: i64 = guard
                .query_row("PRAGMA synchronous", [], |r| r.get(0))
                .unwrap();
            let busy: i64 = guard
                .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
                .unwrap();
            let fk: i64 = guard
                .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
                .unwrap();
            assert_eq!(mode.to_ascii_lowercase(), "wal");
            assert_eq!(sync, 2);
            assert!(busy >= 5_000);
            assert_eq!(fk, 1);
        }
    }

    #[test]
    fn request_deserializes_camel_case_envelope() {
        let req: PluginApiInvokeRequest = serde_json::from_value(json!({
            "sdkVersion": "2.0.0",
            "pluginId": "demo",
            "requestId": "r1",
            "api": "fs:readText",
            "payload": { "path": "x.txt" }
        }))
        .unwrap();
        assert_eq!(req.plugin_id, "demo");
        assert_eq!(req.api, "fs:readText");
    }

    #[test]
    fn required_permission_maps_each_op_family() {
        assert_eq!(
            required_permission("fs", "readText"),
            Some("filesystem:read")
        );
        assert_eq!(
            required_permission("fs", "writeText"),
            Some("filesystem:write")
        );
        assert_eq!(
            required_permission("fs", "remove"),
            Some("filesystem:write")
        );
        assert_eq!(required_permission("secrets", "get"), Some("secrets:read"));
        assert_eq!(required_permission("secrets", "set"), Some("secrets:write"));
        assert_eq!(
            required_permission("clipboard", "readText"),
            Some("clipboard:read")
        );
        assert_eq!(
            required_permission("clipboard", "clear"),
            Some("clipboard:write")
        );
        assert_eq!(
            required_permission("network", "fetch"),
            Some("network:fetch")
        );
        // window:* requires extension:ui; unbacked domains need no permission.
        assert_eq!(
            required_permission("window", "minimize"),
            Some("extension:ui")
        );
        assert_eq!(
            required_permission("window", "create"),
            Some("extension:ui")
        );
        assert_eq!(
            required_permission("fs", "appendText"),
            Some("filesystem:write")
        );
        assert_eq!(
            required_permission("clipboard", "readImage"),
            Some("clipboard:read")
        );
        assert_eq!(
            required_permission("clipboard", "writeImage"),
            Some("clipboard:write")
        );
        assert_eq!(
            required_permission("clipboard", "hasImage"),
            Some("clipboard:read")
        );
        assert_eq!(required_permission("db", "query"), Some("database:read"));
        assert_eq!(required_permission("db", "execute"), Some("database:write"));
        assert_eq!(
            required_permission("db", "createTable"),
            Some("database:write")
        );
    }

    /// N09: authors read the permissions of `ctx.db` in the contract catalog.
    #[test]
    fn database_permissions_match_the_contract_catalog() {
        let catalog: Value = serde_json::from_str(include_str!(
            "../../../packages/plugin-contract/contract/catalog.json"
        ))
        .unwrap();
        let methods = catalog["apiNamespaces"]
            .as_array()
            .unwrap()
            .iter()
            .find(|namespace| namespace["id"] == "db")
            .unwrap()["methods"]
            .as_array()
            .unwrap();
        let mut checked = 0;
        for declared in methods.iter().chain(catalog["wireOps"].as_array().unwrap()) {
            let id = declared["id"].as_str().unwrap();
            // `db.transaction` is the wire operations it is made of.
            let op = match id.strip_prefix("db.").or_else(|| id.strip_prefix("db:")) {
                Some("transaction") => "beginTransaction",
                Some(op) => op,
                None => continue,
            };
            assert_eq!(
                declared["requiredPermissions"],
                json!([required_permission("db", op).unwrap()]),
                "{id}"
            );
            assert!(
                capability_table()
                    .iter()
                    .any(|c| c.api == format!("db:{op}")),
                "{id}"
            );
            checked += 1;
        }
        assert_eq!(checked, 11);
    }

    #[test]
    fn required_permission_matches_capability_table() {
        // In-Rust parity: every supported, permissioned capability's first
        // required permission equals what the gate enforces.
        for c in capability_table() {
            if !c.supported {
                continue;
            }
            let (domain, op) = c.api.split_once(':').unwrap();
            let gate = required_permission(domain, op);
            match c.required_permissions.first() {
                Some(first) => assert_eq!(
                    gate,
                    Some(first.as_str()),
                    "gate/table mismatch for {}",
                    c.api
                ),
                None => assert_eq!(gate, None, "gate should be None for {}", c.api),
            }
        }
    }

    #[test]
    fn capability_table_uses_only_canonical_permissions() {
        // No phantom permission strings (filesystem:delete, network:download,
        // database:query/execute) outside the PluginPermission union.
        let phantom = [
            "filesystem:delete",
            "network:download",
            "database:query",
            "database:execute",
        ];
        for c in capability_table() {
            for p in &c.required_permissions {
                assert!(
                    !phantom.contains(&p.as_str()),
                    "capability {} advertises non-union permission {}",
                    c.api,
                    p
                );
            }
        }
    }

    #[tokio::test]
    async fn handle_network_denies_non_allowlisted_host() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        state.set_network_allowlist("demo", vec!["example.com".into()]);
        let err = handle_network(
            &state,
            "demo",
            "fetch",
            &json!({ "url": "https://evil.test/x" }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "PERMISSION_DENIED");
    }

    #[tokio::test]
    async fn handle_network_rejects_malformed_url() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let err = handle_network(&state, "demo", "fetch", &json!({ "url": "not a url" }))
            .await
            .unwrap_err();
        assert_eq!(err.code, "INVALID_REQUEST");
    }

    #[test]
    fn has_permission_reflects_a_written_manifest_grant() {
        use crate::{permissions::read_ledger, PermissionGrant};
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        assert!(!state.has_permission("demo", "filesystem:read"));
        // Write a manifest grant directly to the ledger (mirrors the manager).
        let grant = PermissionGrant {
            plugin_id: "demo".into(),
            permission: "filesystem:read".into(),
            granted_by: "manifest".into(),
            granted_at: chrono::Utc::now().to_rfc3339(),
            expires_at: None,
        };
        state.permissions.write().insert("demo".into(), vec![grant]);
        assert!(state.has_permission("demo", "filesystem:read"));
        assert!(!state.has_permission("demo", "filesystem:write"));
        let _ = read_ledger(&state, "demo");
    }

    #[tokio::test]
    async fn headless_invoke_reuses_the_permission_gate_and_plugin_sandbox() {
        use crate::PermissionGrant;

        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let now = chrono::Utc::now().to_rfc3339();
        state.permissions.write().insert(
            "demo".into(),
            ["filesystem:read", "filesystem:write"]
                .into_iter()
                .map(|permission| PermissionGrant {
                    plugin_id: "demo".into(),
                    permission: permission.into(),
                    granted_by: "test".into(),
                    granted_at: now.clone(),
                    expires_at: None,
                })
                .collect(),
        );

        let write = plugin_api_invoke_for_state(
            &state,
            PluginApiInvokeRequest {
                sdk_version: "2.0.0".into(),
                plugin_id: "demo".into(),
                request_id: "write".into(),
                api: "fs:writeText".into(),
                payload: json!({ "path": "remote/note.txt", "content": "headless" }),
            },
        )
        .await
        .unwrap();
        assert!(write.success);

        let read = plugin_api_invoke_for_state(
            &state,
            PluginApiInvokeRequest {
                sdk_version: "2.0.0".into(),
                plugin_id: "demo".into(),
                request_id: "read".into(),
                api: "fs:readText".into(),
                payload: json!({ "path": "remote/note.txt" }),
            },
        )
        .await
        .unwrap();
        assert!(read.success);
        assert_eq!(read.data, Some(Value::String("headless".into())));
    }

    #[tokio::test]
    async fn headless_invoke_reports_ui_only_apis_as_unavailable() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        for op in ["minimize", "maximize", "unmaximize", "setAlwaysOnTop"] {
            let response = plugin_api_invoke_for_state(
                &state,
                PluginApiInvokeRequest {
                    sdk_version: "2.0.0".into(),
                    plugin_id: "demo".into(),
                    request_id: format!("window-{op}"),
                    api: format!("window:{op}"),
                    payload: json!({ "windowId": "child", "flag": false }),
                },
            )
            .await
            .unwrap();
            assert!(
                !response.success,
                "headless window:{op} must be unavailable"
            );
            assert_eq!(response.error.unwrap().code, "NOT_SUPPORTED");
        }
    }

    #[test]
    fn headless_capabilities_hide_only_desktop_ui_backends() {
        let caps = plugin_get_capabilities_for_host(false);
        let supported = |api: &str| caps.iter().find(|cap| cap.api == api).unwrap().supported;
        assert!(supported("fs:readText"));
        assert!(supported("secrets:get"));
        assert!(supported("network:fetch"));
        assert!(supported("db:query"));
        assert!(supported("shell:execute"));
        assert!(!supported("clipboard:readText"));
        assert!(!supported("window:minimize"));
        assert!(!supported("shell:open"));
    }

    #[test]
    fn repo_cache_dir_is_confined_to_the_plugin_and_rejects_traversal() {
        let tmp = tempfile::TempDir::new().unwrap();
        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        let base = state.plugin_host_state_dir("demo").join("data");
        std::fs::create_dir_all(&base).unwrap();

        let path = plugin_workspace_repo_dir_for_state(
            &state,
            "demo",
            &["GitHub.com".into(), "Owner".into(), "Repo".into()],
        )
        .unwrap();
        // Case-folded so two spellings of one remote share a checkout.
        assert!(path.ends_with("repos/github.com/owner/repo"), "{path}");
        assert!(
            path.starts_with(&base.to_string_lossy().to_string()),
            "{path}"
        );
        // The parent exists so `git clone` can create the leaf itself.
        assert!(std::path::Path::new(&path).parent().unwrap().is_dir());

        // A plugin picking the destination is the whole risk; every escape
        // shape is refused rather than sanitized into something surprising.
        for bad in ["..", ".", "", "a/b", "a\\b", "own er", "o;wner", "$(id)"] {
            assert!(
                plugin_workspace_repo_dir_for_state(&state, "demo", &[bad.into()]).is_err(),
                "{bad:?} must be refused"
            );
        }
        assert!(plugin_workspace_repo_dir_for_state(&state, "demo", &[]).is_err());
    }

    #[test]
    fn repo_cache_dirs_do_not_collide_across_plugins() {
        let tmp = tempfile::TempDir::new().unwrap();
        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        for id in ["one", "two"] {
            std::fs::create_dir_all(state.plugin_dir(id).join("data")).unwrap();
        }
        let segments = vec!["github.com".to_string(), "o".to_string(), "r".to_string()];
        let first = plugin_workspace_repo_dir_for_state(&state, "one", &segments).unwrap();
        let second = plugin_workspace_repo_dir_for_state(&state, "two", &segments).unwrap();
        assert_ne!(
            first, second,
            "one plugin must not read another's checkouts"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_shell_exec_drains_large_stdout_without_pipe_deadlock() {
        // Emit >128 KiB to stdout (larger than macOS/Linux 64 KiB pipe buffer).
        // Previously `wait_timeout` ran before draining stdout, deadlocking here.
        let args = vec![
            "-c".to_string(),
            "yes 0123456789abcdef | head -c 140000".to_string(),
        ];
        let out = run_shell_exec(
            "/bin/sh".to_string(),
            args,
            None,
            HashMap::new(),
            5_000,
            "demo".to_string(),
        )
        .await
        .unwrap();
        assert_eq!(out["code"], 0);
        let stdout = out["stdout"].as_str().unwrap();
        assert!(stdout.len() >= 140_000, "got {} bytes", stdout.len());
    }

    #[test]
    fn validate_plugin_external_url_allows_https_and_declared_schemes_and_blocks_dangerous() {
        assert!(validate_plugin_external_url("https://vc.feishu.cn/j/123456", &[]).is_ok());
        assert!(
            validate_plugin_external_url(
                "feishu://applink.feishu.cn/client/vc/join",
                &["feishu".to_string()]
            )
            .is_ok()
        );
        // Undeclared custom scheme fails closed.
        assert!(
            validate_plugin_external_url("feishu://applink.feishu.cn/client/vc/join", &[]).is_err()
        );
        // Forbidden schemes fail closed even if listed in declared_schemes.
        for bad in [
            "http://example.com",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,hi",
            "tauri://localhost",
            "cognia://oauth/callback",
            "https://user:pass@example.com/",
        ] {
            let declared = vec![
                "http".to_string(),
                "file".to_string(),
                "javascript".to_string(),
                "data".to_string(),
                "tauri".to_string(),
                "cognia".to_string(),
            ];
            assert!(
                validate_plugin_external_url(bad, &declared).is_err(),
                "expected {bad} to be rejected"
            );
        }
    }

    #[tokio::test]
    async fn handle_ui_open_external_url_reads_manifest_schemes_and_reports_not_supported_headless() {
        let tmp = tempfile::tempdir().unwrap();
        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        let dir = state.plugin_dir("feishu-vc");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("plugin.json"),
            r#"{"id":"feishu-vc","allowedExternalSchemes":["feishu"]}"#,
        )
        .unwrap();
        // Valid declared scheme passes validation and hits headless `not_supported` when app=None.
        let err = handle_ui(
            None,
            &state,
            "feishu-vc",
            "openExternalUrl",
            &json!({ "url": "feishu://applink.feishu.cn/client/vc/join" }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "NOT_SUPPORTED");

        // Undeclared scheme fails with PERMISSION_DENIED before app check.
        let err = handle_ui(
            None,
            &state,
            "feishu-vc",
            "openExternalUrl",
            &json!({ "url": "zoommtg://zoom.us/join" }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "PERMISSION_DENIED");

        // Double-colon declaration `"feishu::"` must NOT normalize to `"feishu"` (F2-7).
        assert!(
            validate_plugin_external_url(
                "feishu://applink.feishu.cn/client/vc/join",
                &["feishu::".to_string()]
            )
            .is_err()
        );

        // Dangerous Office / LDAP / AppleScript schemes rejected even if declared (F2-4).
        for bad in [
            "ms-word:ofe|u|https://evil.test/a.docx",
            "ldap://evil.test/cn=user",
            "applescript://com.apple.scripteditor",
            "rdp://evil.test",
        ] {
            assert!(
                validate_plugin_external_url(
                    bad,
                    &[
                        "ms-word".to_string(),
                        "ldap".to_string(),
                        "applescript".to_string(),
                        "rdp".to_string()
                    ]
                )
                .is_err(),
                "expected {bad} to be rejected"
            );
        }

        // Disabled plugin must be denied even for https:// (F2-4).
        crate::lifecycle::plugin_set_status_for_state(
            &state,
            "feishu-vc".to_string(),
            "disabled".to_string(),
        )
        .unwrap();
        let err = handle_ui(
            None,
            &state,
            "feishu-vc",
            "openExternalUrl",
            &json!({ "url": "https://vc.feishu.cn/j/123" }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "PERMISSION_DENIED");

        // Headless (app=None) must ignore payload.remoteHostAllowedSchemes and fail closed.
        let err = handle_ui(
            None,
            &state,
            "feishu-vc",
            "openExternalUrl",
            &json!({
                "url": "feishu://applink.feishu.cn/client/vc/join",
                "remoteHostAllowedSchemes": ["feishu"]
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, "PERMISSION_DENIED");

        // Host-neutral plugin_set_status_with_schemes_for_state registers and clears schemes.
        crate::lifecycle::plugin_set_status_with_schemes_for_state(
            &state,
            "remote-only".into(),
            "installed".into(),
            Some(vec!["lark".into()]),
        )
        .unwrap();
        assert_eq!(
            state.allowed_external_schemes_with_extra_dirs("remote-only", &[]),
            vec!["lark".to_string()]
        );
        crate::lifecycle::plugin_set_status_for_state(
            &state,
            "remote-only".into(),
            "disabled".into(),
        )
        .unwrap();
        assert!(state
            .allowed_external_schemes_with_extra_dirs("remote-only", &[])
            .is_empty());
    }

    #[test]
    fn fs_append_text_appends_without_read_permission_or_truncation() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        // Write initial content.
        handle_fs(
            &state,
            "demo",
            "writeText",
            &json!({ "path": "log.txt", "content": "line1\n" }),
        )
        .unwrap();
        // Append preserves existing content and adds new text atomically.
        handle_fs(
            &state,
            "demo",
            "appendText",
            &json!({ "path": "log.txt", "content": "line2\n" }),
        )
        .unwrap();
        let text = handle_fs(&state, "demo", "readText", &json!({ "path": "log.txt" })).unwrap();
        assert_eq!(text, json!("line1\nline2\n"));
        // Appending to a nonexistent file creates it.
        handle_fs(
            &state,
            "demo",
            "appendText",
            &json!({ "path": "nested/new.txt", "content": "hello" }),
        )
        .unwrap();
        let created = handle_fs(
            &state,
            "demo",
            "readText",
            &json!({ "path": "nested/new.txt" }),
        )
        .unwrap();
        assert_eq!(created, json!("hello"));
    }

    #[test]
    fn fs_binary_supports_compact_base64_wire_encoding_and_legacy_arrays() {
        use base64::Engine;
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        let raw = vec![0u8, 1, 2, 254, 255];
        let b64 = base64::engine::general_purpose::STANDARD.encode(&raw);

        handle_fs(
            &state,
            "demo",
            "writeBinary",
            &json!({ "path": "bin.dat", "contentBase64": b64 }),
        )
        .unwrap();

        let encoded = handle_fs(
            &state,
            "demo",
            "readBinary",
            &json!({ "path": "bin.dat", "encoding": "base64" }),
        )
        .unwrap();
        assert_eq!(encoded, json!({ "encoding": "base64", "data": b64 }));

        let legacy = handle_fs(&state, "demo", "readBinary", &json!({ "path": "bin.dat" })).unwrap();
        assert_eq!(legacy, json!(raw));
    }

    #[test]
    fn db_transactions_isolate_concurrent_tx_ids_and_ordinary_queries() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        handle_db(
            &state,
            "demo",
            "execute",
            &json!({ "sql": "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)" }),
        )
        .unwrap();

        // Start two concurrent transactions on distinct txIds.
        handle_db(&state, "demo", "beginTransaction", &json!({ "txId": "tx-1" })).unwrap();
        handle_db(&state, "demo", "beginTransaction", &json!({ "txId": "tx-2" })).unwrap();
        // Duplicate txId is rejected.
        assert!(handle_db(&state, "demo", "beginTransaction", &json!({ "txId": "tx-1" })).is_err());

        // Write inside tx-1; ordinary query must NOT see uncommitted rows yet.
        handle_db(
            &state,
            "demo",
            "txExecute",
            &json!({ "txId": "tx-1", "sql": "INSERT INTO items (id, name) VALUES (1, 'a')" }),
        )
        .unwrap();
        let outside = handle_db(&state, "demo", "query", &json!({ "sql": "SELECT * FROM items" }))
            .unwrap();
        assert_eq!(outside, json!([]));

        // tx-2 can read independently and roll back without affecting tx-1.
        let inside_tx2 = handle_db(
            &state,
            "demo",
            "txQuery",
            &json!({ "txId": "tx-2", "sql": "SELECT * FROM items" }),
        )
        .unwrap();
        assert_eq!(inside_tx2, json!([]));
        handle_db(&state, "demo", "rollback", &json!({ "txId": "tx-2" })).unwrap();

        // Commit tx-1; now ordinary query sees row 1.
        handle_db(&state, "demo", "commit", &json!({ "txId": "tx-1" })).unwrap();
        let committed = handle_db(
            &state,
            "demo",
            "query",
            &json!({ "sql": "SELECT id, name FROM items" }),
        )
        .unwrap();
        assert_eq!(committed, json!([{ "id": 1, "name": "a" }]));
        assert!(state.db_transactions.read().is_empty());

        // Using a closed txId fails cleanly.
        assert!(handle_db(
            &state,
            "demo",
            "txQuery",
            &json!({ "txId": "tx-1", "sql": "SELECT 1" })
        )
        .is_err());
    }

    #[test]
    fn network_helpers_parse_timeout_and_response_type() {
        assert_eq!(extract_network_timeout_ms(&json!({})), None);
        assert_eq!(extract_network_timeout_ms(&json!({ "timeout": 0 })), None);
        assert_eq!(
            extract_network_timeout_ms(&json!({ "timeout": 5000 })),
            Some(5000)
        );
        assert_eq!(
            extract_network_timeout_ms(&json!({ "timeout": 999_999 })),
            Some(cognia_net::http_client::MAX_HTTP_TIMEOUT_MS)
        );

        let mut json_hdr = HashMap::new();
        json_hdr.insert("Content-Type".into(), "application/json; charset=utf-8".into());
        assert_eq!(
            decode_network_response_body(r#"{"ok":true}"#.into(), &json_hdr, None).unwrap(),
            json!({ "ok": true })
        );
        assert_eq!(
            decode_network_response_body(r#"{"ok":true}"#.into(), &json_hdr, Some("text")).unwrap(),
            json!(r#"{"ok":true}"#)
        );
        assert!(decode_network_response_body("not-json".into(), &HashMap::new(), Some("json")).is_err());
    }

    #[tokio::test]
    async fn shell_open_and_show_in_folder_reject_escaping_paths() {
        let tmp = TempDir::new().unwrap();
        let state = seeded_state(&tmp);
        for op in ["open", "showInFolder"] {
            for bad in ["/etc/passwd", "../outside.txt", "C:\\Windows\\cmd.exe"] {
                let err = handle_shell(None, &state, "demo", op, &json!({ "path": bad }))
                    .await
                    .unwrap_err();
                assert_eq!(err.code, "PERMISSION_DENIED", "op={op} path={bad}");
            }
            // Valid in-sandbox relative path passes containment and hits NOT_SUPPORTED headless.
            let err = handle_shell(None, &state, "demo", op, &json!({ "path": "report.txt" }))
                .await
                .unwrap_err();
            assert_eq!(err.code, "NOT_SUPPORTED", "op={op}");
        }
    }

    #[cfg(feature = "tauri-host")]
    #[test]
    fn clipboard_image_png_roundtrip_works() {
        let rgba = vec![255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255];
        let png = encode_rgba_png(&rgba, 2, 2).unwrap();
        assert!(png.starts_with(&[0x89, b'P', b'N', b'G']));
        let (decoded, w, h) = decode_image_rgba(&png, Some("png")).unwrap();
        assert_eq!((w, h), (2, 2));
        assert_eq!(decoded, rgba);
        // Empty and invalid payloads fail cleanly.
        assert!(decode_image_rgba(&[], Some("png")).is_err());
        assert!(decode_image_rgba(b"not-a-png", Some("png")).is_err());
    }

}
