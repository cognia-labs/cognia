//! Public browser gateway state and `/ws/browser/{sessionId}` transport.

use std::collections::HashMap;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query};
use axum::response::IntoResponse;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{broadcast, watch};

#[cfg(feature = "workspace-runtime-exec")]
use cognia_external_agent::workspace_runtime_backend::{
    locator_from_env, runtime_error_code, HttpWorkspaceRuntimeClient, WorkspaceRuntimeClient,
    WorkspaceRuntimeEndpoint, WorkspaceRuntimeLocator, WORKSPACE_RUNTIME_PROTOCOL_ERROR,
};

const AGENT_LEASE_MS: i64 = 15_000;
const HUMAN_IDLE_MS: i64 = 30_000;
const HUMAN_RECONNECT_GRACE_MS: i64 = 5_000;
const MAX_SESSIONS_PER_WORKSPACE: usize = 3;
const MAX_VIEWERS_PER_SESSION: usize = 5;
const SESSION_IDLE_MS: i64 = 30 * 60 * 1_000;
const SESSION_MAX_LIFETIME_MS: i64 = 8 * 60 * 60 * 1_000;

/// Named once so the installer's hard failure and the status reason cannot
/// drift apart — a developer reading either one is told about both topologies.
#[cfg(feature = "workspace-runtime-exec")]
const RUNTIME_UNCONFIGURED: &str = "workspace runtime is unconfigured: set \
     COGNIA_WORKSPACE_RUNTIME_URL_TEMPLATE + COGNIA_WORKSPACE_RUNTIME_SECRET_DIR (deployed), or \
     COGNIA_WORKSPACE_RUNTIME_URL + COGNIA_WORKSPACE_RUNTIME_SECRET (loopback runtime)";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum BrowserBackend {
    Embedded,
    RemoteChromium,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserPageSummary {
    pub id: String,
    pub url: String,
    pub title: String,
    pub active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dialog: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserController {
    pub kind: String,
    pub id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserLease {
    pub epoch: u64,
    pub controller: BrowserController,
    pub expires_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserSessionSummary {
    pub id: String,
    pub chat_session_id: String,
    pub workspace_id: String,
    #[serde(skip)]
    member_scope: Option<MemberBrowserScope>,
    pub backend: BrowserBackend,
    pub state: String,
    pub pages: Vec<BrowserPageSummary>,
    pub active_page_id: Option<String>,
    pub profile_id: Option<String>,
    pub controller: Option<BrowserLease>,
    pub capabilities: BrowserCapabilities,
    pub created_at: i64,
    pub last_activity_at: i64,
    pub idle_expires_at: i64,
    pub max_expires_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserCapabilities {
    pub multi_page: bool,
    pub screencast: bool,
    pub file_upload: bool,
    pub downloads: bool,
    pub persistent_profile: bool,
    #[serde(default)]
    pub codecs: Vec<String>,
}

/// Structured remote-browser process status. `healthy` is true only after a
/// live workspace-runtime health request; compile flags and environment
/// presence alone never count as runtime health.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserRuntimeStatus {
    pub compiled: bool,
    pub enabled: bool,
    pub configured: bool,
    pub healthy: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug)]
pub struct EnsureBrowserSession {
    pub tenant_id: String,
    pub device_id: String,
    pub chat_session_id: String,
    pub parent_chat_session_id: Option<String>,
    pub workspace_id: String,
    pub backend: BrowserBackend,
    pub profile_id: Option<String>,
}

/// Per-session egress proxy configuration forwarded to WorkspaceRuntime.
/// Credentials are redacted in `Debug` output and never placed on summaries.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserProxyConfig {
    pub server: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bypass: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
}

impl std::fmt::Debug for BrowserProxyConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BrowserProxyConfig")
            .field("server", &self.server)
            .field("bypass", &self.bypass)
            .field("username", &self.username.as_ref().map(|_| "<redacted>"))
            .field("password", &self.password.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

fn is_blocked_proxy_host(raw_host: &str) -> bool {
    let host = raw_host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty()
        || matches!(
            host.as_str(),
            "metadata.google.internal" | "metadata.goog" | "metadata" | "instance-data"
        )
    {
        return true;
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                let octets = v4.octets();
                octets[0] == 0
                    || (octets[0] == 169 && octets[1] == 254)
                    || octets == [100, 100, 100, 200]
            }
            std::net::IpAddr::V6(v6) => {
                if v6.is_unspecified() {
                    return true;
                }
                if let Some(mapped) = v6.to_ipv4_mapped() {
                    let octets = mapped.octets();
                    return octets[0] == 0
                        || (octets[0] == 169 && octets[1] == 254)
                        || octets == [100, 100, 100, 200];
                }
                (v6.segments()[0] & 0xffc0) == 0xfe80
            }
        };
    }
    false
}

/// Validate and normalize an optional per-session egress proxy from RPC args
/// (`args.proxy`) or the server default (`COGNIA_WORKSPACE_BROWSER_PROXY`).
#[cfg(any(feature = "workspace-runtime-exec", test))]
pub fn parse_proxy_config(
    args: &Value,
    default_proxy_url: Option<&str>,
) -> Result<Option<BrowserProxyConfig>, BrowserGatewayError> {
    let (raw_server, mut username, mut password, bypass) = match args.get("proxy") {
        Some(Value::Null) | None => {
            match default_proxy_url.map(str::trim).filter(|v| !v.is_empty()) {
                Some(url) => (url.to_string(), None, None, None),
                None => return Ok(None),
            }
        }
        Some(Value::String(s)) => {
            if s.trim().is_empty() {
                return Ok(None);
            }
            (s.trim().to_string(), None, None, None)
        }
        Some(Value::Object(map)) => {
            let server = map
                .get("server")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .ok_or_else(|| {
                    BrowserGatewayError::new(
                        "browser_proxy_invalid",
                        "proxy.server must be a non-empty URL string",
                    )
                })?
                .to_string();
            let user = map
                .get("username")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .map(str::to_string);
            let pass = map
                .get("password")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .map(str::to_string);
            let bypass = match map.get("bypass") {
                None | Some(Value::Null) => None,
                Some(Value::String(b)) => {
                    if b.len() > 1024 || b.contains(['\r', '\n', '\0']) {
                        return Err(BrowserGatewayError::new(
                            "browser_proxy_invalid",
                            "proxy.bypass is invalid",
                        ));
                    }
                    let trimmed = b.trim();
                    if trimmed.is_empty() {
                        None
                    } else {
                        Some(trimmed.to_string())
                    }
                }
                _ => {
                    return Err(BrowserGatewayError::new(
                        "browser_proxy_invalid",
                        "proxy.bypass must be a string",
                    ));
                }
            };
            (server, user, pass, bypass)
        }
        _ => {
            return Err(BrowserGatewayError::new(
                "browser_proxy_invalid",
                "proxy must be a URL string or object",
            ));
        }
    };

    if raw_server.contains(['\r', '\n', '\0', ' ']) {
        return Err(BrowserGatewayError::new(
            "browser_proxy_invalid",
            "proxy server URL contains invalid characters",
        ));
    }
    let (scheme, rest) = raw_server.split_once("://").ok_or_else(|| {
        BrowserGatewayError::new(
            "browser_proxy_invalid",
            "proxy server must include scheme://",
        )
    })?;
    let scheme_lower = scheme.to_ascii_lowercase();
    if !matches!(
        scheme_lower.as_str(),
        "http" | "https" | "socks5" | "socks5h"
    ) {
        return Err(BrowserGatewayError::new(
            "browser_proxy_invalid",
            format!("unsupported proxy scheme: {scheme}"),
        ));
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let (userinfo, hostport) = match authority.rsplit_once('@') {
        Some((info, hp)) => (Some(info), hp),
        None => (None, authority),
    };
    if let Some(info) = userinfo {
        let (u, p) = match info.split_once(':') {
            Some((u, p)) => (u, Some(p)),
            None => (info, None),
        };
        if username.is_none() && !u.is_empty() {
            username = Some(u.to_string());
        }
        if password.is_none() {
            if let Some(p) = p.filter(|v| !v.is_empty()) {
                password = Some(p.to_string());
            }
        }
    }
    let host_only = if hostport.starts_with('[') {
        hostport.split_once(']').map(|(h, _)| &h[1..]).unwrap_or("")
    } else {
        hostport.split(':').next().unwrap_or("")
    };
    if hostport.is_empty() || is_blocked_proxy_host(host_only) {
        return Err(BrowserGatewayError::new(
            "browser_proxy_invalid",
            "proxy host is missing or not permitted",
        ));
    }
    Ok(Some(BrowserProxyConfig {
        server: format!("{scheme_lower}://{hostport}"),
        bypass,
        username,
        password,
    }))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BrowserGatewayError {
    pub code: String,
    pub message: String,
}

impl BrowserGatewayError {
    /// How a browser RPC answers this. A runtime that is stopping has not run
    /// the command, so the caller may repeat it. A failure inside the runtime
    /// is not the caller's mistake, and is not repeated for it: the command may
    /// have had an effect.
    pub fn into_rpc(
        self,
    ) -> (
        axum::http::StatusCode,
        axum::Json<crate::rpc_error::RpcError>,
    ) {
        use axum::http::StatusCode;
        let draining = matches!(
            self.code.as_str(),
            "runtime_draining" | "browser_runtime_shutting_down"
        );
        let status = match self.code.as_str() {
            _ if draining => StatusCode::SERVICE_UNAVAILABLE,
            "browser_disabled" | "browser_runtime_unavailable" | "browser_runtime_unhealthy" => {
                StatusCode::SERVICE_UNAVAILABLE
            }
            "browser_session_forbidden" | "browser_control_held_by_human" => StatusCode::FORBIDDEN,
            "browser_session_quota_exceeded" => StatusCode::TOO_MANY_REQUESTS,
            "browser_session_not_found" => StatusCode::NOT_FOUND,
            "browser_runtime_error" | "runtime_error" | "runtime_protocol_error" => {
                StatusCode::INTERNAL_SERVER_ERROR
            }
            _ => StatusCode::BAD_REQUEST,
        };
        let error = crate::rpc_error::RpcError::new(self.code, self.message);
        let error = if draining { error.retryable() } else { error };
        (status, axum::Json(error))
    }

    fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

struct LeaseState {
    epoch: u64,
    controller: BrowserController,
    expires_at: i64,
    disconnected_at: Option<i64>,
}

struct BrowserSessionRecord {
    tenant_id: String,
    device_id: String,
    summary: BrowserSessionSummary,
    viewers: usize,
    had_viewer: bool,
    viewer_notify: Arc<tokio::sync::Notify>,
    frame_tx: watch::Sender<Option<Bytes>>,
    #[cfg(feature = "workspace-runtime-exec")]
    writer: Arc<tokio::sync::Mutex<()>>,
    event_tx: broadcast::Sender<Value>,
    #[cfg(feature = "workspace-runtime-exec")]
    initialization: Arc<tokio::sync::Mutex<()>>,
}

type Clock = dyn Fn() -> i64 + Send + Sync;

pub struct BrowserGateway {
    now: Arc<Clock>,
    /// Serializes every mutation that spans the session map and its secondary indexes.
    session_mutations: Mutex<()>,
    sessions: Mutex<HashMap<String, BrowserSessionRecord>>,
    session_ids_by_chat: Mutex<HashMap<String, String>>,
    profile_owners: Mutex<HashMap<String, String>>,
    leases: Mutex<HashMap<String, LeaseState>>,
}

impl BrowserGateway {
    pub fn with_clock(now: impl Fn() -> i64 + Send + Sync + 'static) -> Self {
        Self {
            now: Arc::new(now),
            session_mutations: Mutex::new(()),
            sessions: Mutex::new(HashMap::new()),
            session_ids_by_chat: Mutex::new(HashMap::new()),
            profile_owners: Mutex::new(HashMap::new()),
            leases: Mutex::new(HashMap::new()),
        }
    }

    pub fn new() -> Self {
        Self::with_clock(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as i64
        })
    }

    pub fn ensure_session(
        &self,
        input: EnsureBrowserSession,
    ) -> Result<BrowserSessionSummary, BrowserGatewayError> {
        if member_browser_mode() {
            return Err(browser_scope_denied());
        }
        self.ensure_scoped_session(input, None)
    }

    fn ensure_scoped_session(
        &self,
        input: EnsureBrowserSession,
        member_scope: Option<MemberBrowserScope>,
    ) -> Result<BrowserSessionSummary, BrowserGatewayError> {
        let runtime_id = member_scope
            .as_ref()
            .map(|scope| scope.partition_key.as_str())
            .unwrap_or(&input.workspace_id);
        let _mutation = self.session_mutations.lock();
        let owner_chat = input
            .parent_chat_session_id
            .as_deref()
            .unwrap_or(&input.chat_session_id);
        let chat_key = format!("{}\0{}\0{}", input.tenant_id, runtime_id, owner_chat);
        let existing_id = self.session_ids_by_chat.lock().get(&chat_key).cloned();
        if let Some(id) = existing_id {
            let existing = self
                .sessions
                .lock()
                .get(&id)
                .map(|record| (record.device_id.clone(), record.summary.clone()));
            if let Some((device_id, summary)) = existing {
                if matches!(
                    summary.state.as_str(),
                    "creating" | "ready" | "recovering" | "closing"
                ) {
                    if device_id != input.device_id || summary.member_scope != member_scope {
                        return Err(BrowserGatewayError::new(
                            "browser_session_forbidden",
                            "browser session belongs to another device",
                        ));
                    }
                    return Ok(summary);
                }
                self.remove_session_locked(&id);
            }
        }
        let active = self
            .sessions
            .lock()
            .values()
            .filter(|record| {
                record.tenant_id == input.tenant_id
                    && record.summary.runtime_id() == runtime_id
                    && !matches!(record.summary.state.as_str(), "closed" | "failed")
            })
            .count();
        if active >= MAX_SESSIONS_PER_WORKSPACE {
            return Err(BrowserGatewayError::new(
                "browser_session_quota_exceeded",
                "browser session quota exceeded",
            ));
        }
        if let Some(profile_id) = input.profile_id.as_deref() {
            let profile_key = format!("{}\0{}\0{}", input.tenant_id, runtime_id, profile_id);
            if self.profile_owners.lock().contains_key(&profile_key) {
                return Err(BrowserGatewayError::new(
                    "browser_profile_in_use",
                    "browser profile is in use",
                ));
            }
        }
        let now = (self.now)();
        let id = uuid::Uuid::now_v7().to_string();
        let summary = BrowserSessionSummary {
            id: id.clone(),
            chat_session_id: owner_chat.to_string(),
            workspace_id: input.workspace_id.clone(),
            member_scope: member_scope.clone(),
            backend: input.backend,
            state: "creating".into(),
            pages: Vec::new(),
            active_page_id: None,
            profile_id: input.profile_id.clone(),
            controller: None,
            capabilities: BrowserCapabilities {
                multi_page: true,
                screencast: true,
                file_upload: true,
                downloads: true,
                persistent_profile: true,
                codecs: vec!["jpeg".into(), "webp".into()],
            },
            created_at: now,
            last_activity_at: now,
            idle_expires_at: now + SESSION_IDLE_MS,
            max_expires_at: now + SESSION_MAX_LIFETIME_MS,
        };
        let (frame_tx, _) = watch::channel(None);
        let (event_tx, _) = broadcast::channel(64);
        self.sessions.lock().insert(
            id.clone(),
            BrowserSessionRecord {
                tenant_id: input.tenant_id.clone(),
                device_id: input.device_id,
                summary: summary.clone(),
                viewers: 0,
                had_viewer: false,
                viewer_notify: Arc::new(tokio::sync::Notify::new()),
                frame_tx,
                #[cfg(feature = "workspace-runtime-exec")]
                writer: Arc::new(tokio::sync::Mutex::new(())),
                event_tx,
                #[cfg(feature = "workspace-runtime-exec")]
                initialization: Arc::new(tokio::sync::Mutex::new(())),
            },
        );
        self.session_ids_by_chat.lock().insert(chat_key, id.clone());
        if let Some(profile_id) = input.profile_id {
            self.profile_owners.lock().insert(
                format!("{}\0{}\0{}", input.tenant_id, runtime_id, profile_id),
                id,
            );
        }
        Ok(summary)
    }

    /// Whether a live session of this account holds `profile_id` in
    /// `workspace_id`. A profile's saved data must not be erased from under a
    /// browser that has it open.
    pub fn profile_in_use(&self, tenant_id: &str, workspace_id: &str, profile_id: &str) -> bool {
        self.profile_owners
            .lock()
            .contains_key(&format!("{tenant_id}\0{workspace_id}\0{profile_id}"))
    }

    pub fn set_ready(
        &self,
        session_id: &str,
        pages: Vec<BrowserPageSummary>,
        active_page_id: Option<String>,
    ) -> Result<BrowserSessionSummary, BrowserGatewayError> {
        let mut sessions = self.sessions.lock();
        let record = sessions.get_mut(session_id).ok_or_else(|| {
            BrowserGatewayError::new("browser_session_not_found", "browser session not found")
        })?;
        if !matches!(
            record.summary.state.as_str(),
            "creating" | "ready" | "recovering"
        ) {
            return Err(BrowserGatewayError::new(
                "browser_session_not_ready",
                "browser session is no longer active",
            ));
        }
        record.summary.state = "ready".into();
        record.summary.pages = pages;
        record.summary.active_page_id = active_page_id;
        let now = (self.now)();
        record.summary.last_activity_at = now;
        record.summary.idle_expires_at = (now + SESSION_IDLE_MS).min(record.summary.max_expires_at);
        let _ = record.event_tx.send(json!({
            "kind": "session.ready",
            "session": record.summary,
        }));
        Ok(record.summary.clone())
    }

    pub fn update_pages(
        &self,
        session_id: &str,
        pages: Vec<BrowserPageSummary>,
    ) -> Result<(), BrowserGatewayError> {
        let mut sessions = self.sessions.lock();
        let record = sessions.get_mut(session_id).ok_or_else(|| {
            BrowserGatewayError::new("browser_session_not_found", "browser session not found")
        })?;
        if record.summary.pages == pages {
            return Ok(());
        }
        record.summary.active_page_id = pages
            .iter()
            .find(|page| page.active)
            .map(|page| page.id.clone());
        record.summary.pages = pages;
        let _ = record.event_tx.send(json!({
            "kind": "pages.changed",
            "pages": record.summary.pages,
            "activePageId": record.summary.active_page_id,
        }));
        Ok(())
    }

    pub fn mark_failed(&self, session_id: &str) {
        let _mutation = self.session_mutations.lock();
        let failed = if let Some(record) = self.sessions.lock().get_mut(session_id) {
            record.summary.state = "failed".into();
            record.summary.controller = None;
            record.frame_tx.send_replace(None);
            record.viewer_notify.notify_waiters();
            let _ = record.event_tx.send(json!({
                "kind": "session.failed",
                "sessionId": session_id,
            }));
            true
        } else {
            false
        };
        if failed {
            self.session_ids_by_chat
                .lock()
                .retain(|_, id| id != session_id);
            self.profile_owners.lock().retain(|_, id| id != session_id);
        }
        self.leases.lock().remove(session_id);
    }

    pub fn close_session(
        &self,
        tenant_id: &str,
        device_id: &str,
        session_id: &str,
    ) -> Result<(), BrowserGatewayError> {
        self.session_for_principal(tenant_id, device_id, session_id)?;
        self.remove_session(session_id).ok_or_else(|| {
            BrowserGatewayError::new("browser_session_not_found", "browser session not found")
        })?;
        Ok(())
    }

    fn remove_session(&self, session_id: &str) -> Option<BrowserSessionSummary> {
        let _mutation = self.session_mutations.lock();
        self.remove_session_locked(session_id)
    }

    fn remove_session_locked(&self, session_id: &str) -> Option<BrowserSessionSummary> {
        let record = self.sessions.lock().remove(session_id)?;
        record.viewer_notify.notify_waiters();
        self.session_ids_by_chat
            .lock()
            .retain(|_, id| id != session_id);
        self.profile_owners.lock().retain(|_, id| id != session_id);
        self.leases.lock().remove(session_id);
        Some(record.summary)
    }

    pub fn touch_session(&self, session_id: &str) {
        let now = (self.now)();
        if let Some(record) = self.sessions.lock().get_mut(session_id) {
            record.summary.last_activity_at = now;
            record.summary.idle_expires_at =
                (now + SESSION_IDLE_MS).min(record.summary.max_expires_at);
        }
    }

    pub fn drain_expired(&self) -> Vec<BrowserSessionSummary> {
        let now = (self.now)();
        let expired = self
            .sessions
            .lock()
            .iter()
            .filter(|(_, record)| {
                now > record.summary.idle_expires_at || now > record.summary.max_expires_at
            })
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        expired
            .iter()
            .filter_map(|id| self.remove_session(id))
            .collect()
    }

    pub fn session_for_account(
        &self,
        tenant_id: &str,
        session_id: &str,
    ) -> Result<BrowserSessionSummary, BrowserGatewayError> {
        let sessions = self.sessions.lock();
        let record = sessions.get(session_id).ok_or_else(|| {
            BrowserGatewayError::new("browser_session_not_found", "browser session not found")
        })?;
        if record.tenant_id != tenant_id {
            return Err(BrowserGatewayError::new(
                "browser_session_forbidden",
                "browser session belongs to another account",
            ));
        }
        Ok(record.summary.clone())
    }

    pub fn session_for_principal(
        &self,
        tenant_id: &str,
        device_id: &str,
        session_id: &str,
    ) -> Result<BrowserSessionSummary, BrowserGatewayError> {
        let sessions = self.sessions.lock();
        let record = sessions.get(session_id).ok_or_else(|| {
            BrowserGatewayError::new("browser_session_not_found", "browser session not found")
        })?;
        if record.tenant_id != tenant_id || record.device_id != device_id {
            return Err(BrowserGatewayError::new(
                "browser_session_forbidden",
                "browser session belongs to another principal",
            ));
        }
        Ok(record.summary.clone())
    }

    #[cfg(feature = "workspace-runtime-exec")]
    fn is_stream_active(&self, session_id: &str) -> bool {
        self.sessions.lock().get(session_id).is_some_and(|record| {
            record.summary.scope_active()
                && !matches!(record.summary.state.as_str(), "closed" | "failed")
        })
    }

    #[cfg(feature = "workspace-runtime-exec")]
    fn viewer_state(&self, session_id: &str) -> Option<(usize, bool, Arc<tokio::sync::Notify>)> {
        self.sessions.lock().get(session_id).map(|record| {
            (
                record.viewers,
                record.had_viewer,
                Arc::clone(&record.viewer_notify),
            )
        })
    }

    #[cfg(feature = "workspace-runtime-exec")]
    fn publish_event(&self, session_id: &str, event: Value) {
        if let Some(record) = self.sessions.lock().get(session_id) {
            let _ = record.event_tx.send(event);
        }
    }

    fn current_lease(&self, session_id: &str) -> Option<BrowserLease> {
        let now = (self.now)();
        let mut leases = self.leases.lock();
        let lease = leases.get(session_id)?;
        let reconnect_expired = lease
            .disconnected_at
            .is_some_and(|at| now > at + HUMAN_RECONNECT_GRACE_MS);
        if now > lease.expires_at || reconnect_expired {
            leases.remove(session_id);
            if let Some(record) = self.sessions.lock().get_mut(session_id) {
                record.summary.controller = None;
                let _ = record
                    .event_tx
                    .send(json!({"kind":"control.changed","lease":null}));
            }
            return None;
        }
        Some(BrowserLease {
            epoch: lease.epoch,
            controller: lease.controller.clone(),
            expires_at: lease.expires_at,
        })
    }

    pub fn acquire_agent_lease(
        &self,
        session_id: &str,
        agent_id: &str,
    ) -> Result<BrowserLease, BrowserGatewayError> {
        self.lease(session_id, "agent", agent_id, AGENT_LEASE_MS, false)
    }

    pub fn takeover(
        &self,
        session_id: &str,
        device_id: &str,
    ) -> Result<BrowserLease, BrowserGatewayError> {
        self.lease(session_id, "human", device_id, HUMAN_IDLE_MS, true)
    }

    #[cfg(feature = "workspace-runtime-exec")]
    fn writer(&self, id: &str) -> Result<Arc<tokio::sync::Mutex<()>>, BrowserGatewayError> {
        self.sessions
            .lock()
            .get(id)
            .filter(|record| record.summary.state == "ready")
            .map(|record| Arc::clone(&record.writer))
            .ok_or_else(|| {
                BrowserGatewayError::new("browser_session_not_ready", "No active browser session")
            })
    }

    #[cfg(feature = "workspace-runtime-exec")]
    fn human_epoch(&self, id: &str, device: &str, epoch: u64) -> Result<u64, BrowserGatewayError> {
        if self.validate_input(id, epoch, device) {
            Ok(epoch)
        } else {
            Err(BrowserGatewayError::new(
                "browser_stale_lease",
                "Browser control has changed",
            ))
        }
    }

    fn lease(
        &self,
        session_id: &str,
        kind: &str,
        id: &str,
        duration_ms: i64,
        preempt: bool,
    ) -> Result<BrowserLease, BrowserGatewayError> {
        if !self.sessions.lock().contains_key(session_id) {
            return Err(BrowserGatewayError::new(
                "browser_session_not_found",
                "browser session not found",
            ));
        }
        let now = (self.now)();
        let mut leases = self.leases.lock();
        if !preempt {
            if let Some(current) = leases.get(session_id) {
                let reconnect_expired = current
                    .disconnected_at
                    .is_some_and(|at| now > at + HUMAN_RECONNECT_GRACE_MS);
                if matches!(current.controller.kind.as_str(), "human" | "pending")
                    && now <= current.expires_at
                    && !reconnect_expired
                {
                    return Err(BrowserGatewayError::new(
                        "browser_control_held_by_human",
                        "browser control is held by a human",
                    ));
                }
            }
        }
        // Expired leases are removed. Never recycle their epochs on the next takeover.
        static NEXT_EPOCH: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let epoch = NEXT_EPOCH.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let controller = BrowserController {
            kind: kind.to_string(),
            id: id.to_string(),
        };
        let expires_at = now + duration_ms;
        leases.insert(
            session_id.to_string(),
            LeaseState {
                epoch,
                controller: controller.clone(),
                expires_at,
                disconnected_at: None,
            },
        );
        let lease = BrowserLease {
            epoch,
            controller,
            expires_at,
        };
        if let Some(record) = self.sessions.lock().get_mut(session_id) {
            record.summary.controller = Some(lease.clone());
            record.summary.last_activity_at = now;
            record.summary.idle_expires_at =
                (now + SESSION_IDLE_MS).min(record.summary.max_expires_at);
            let _ = record.event_tx.send(json!({
                "kind": "control.changed",
                "lease": lease,
            }));
        }
        Ok(lease)
    }

    pub fn validate_input(&self, session_id: &str, epoch: u64, controller_id: &str) -> bool {
        let now = (self.now)();
        let mut leases = self.leases.lock();
        let Some(lease) = leases.get_mut(session_id) else {
            return false;
        };
        let reconnect_expired = lease
            .disconnected_at
            .is_some_and(|at| now > at + HUMAN_RECONNECT_GRACE_MS);
        if now > lease.expires_at || reconnect_expired {
            leases.remove(session_id);
            if let Some(record) = self.sessions.lock().get_mut(session_id) {
                record.summary.controller = None;
                let _ = record.event_tx.send(json!({
                    "kind": "control.changed",
                    "lease": Value::Null,
                }));
            }
            return false;
        }
        if lease.epoch != epoch
            || lease.controller.id != controller_id
            || lease.controller.kind != "human"
        {
            return false;
        }
        {
            lease.expires_at = now + HUMAN_IDLE_MS;
            lease.disconnected_at = None;
            let updated = BrowserLease {
                epoch: lease.epoch,
                controller: lease.controller.clone(),
                expires_at: lease.expires_at,
            };
            if let Some(record) = self.sessions.lock().get_mut(session_id) {
                record.summary.controller = Some(updated);
                record.summary.last_activity_at = now;
                record.summary.idle_expires_at =
                    (now + SESSION_IDLE_MS).min(record.summary.max_expires_at);
            }
        }
        true
    }

    pub fn disconnect_human(&self, session_id: &str, device_id: &str) {
        if let Some(lease) = self.leases.lock().get_mut(session_id) {
            if lease.controller.kind == "human" && lease.controller.id == device_id {
                lease.disconnected_at = Some((self.now)());
            }
        }
    }

    pub fn is_owner_device(&self, session_id: &str, device_id: &str) -> bool {
        self.sessions
            .lock()
            .get(session_id)
            .is_some_and(|record| record.device_id == device_id)
    }

    fn enter_viewer(&self, session_id: &str) -> Result<usize, BrowserGatewayError> {
        let mut sessions = self.sessions.lock();
        let record = sessions.get_mut(session_id).ok_or_else(|| {
            BrowserGatewayError::new("browser_session_not_found", "browser session not found")
        })?;
        if record.viewers >= MAX_VIEWERS_PER_SESSION {
            return Err(BrowserGatewayError::new(
                "browser_viewer_quota_exceeded",
                "browser viewer quota exceeded",
            ));
        }
        let was_zero = record.viewers == 0;
        record.viewers += 1;
        let viewer_count = record.viewers;
        record.had_viewer = true;
        let now = (self.now)();
        record.summary.last_activity_at = now;
        record.summary.idle_expires_at = (now + SESSION_IDLE_MS).min(record.summary.max_expires_at);
        if was_zero {
            record.viewer_notify.notify_waiters();
        }
        let _ = record.event_tx.send(json!({
            "kind": "viewers.changed",
            "viewerCount": viewer_count,
        }));
        Ok(viewer_count)
    }

    fn leave_viewer(&self, session_id: &str) {
        if let Some(record) = self.sessions.lock().get_mut(session_id) {
            record.viewers = record.viewers.saturating_sub(1);
            let viewer_count = record.viewers;
            if viewer_count == 0 {
                record.viewer_notify.notify_waiters();
            }
            let _ = record.event_tx.send(json!({
                "kind": "viewers.changed",
                "viewerCount": viewer_count,
            }));
        }
    }

    pub fn publish_frame(
        &self,
        session_id: &str,
        frame: Vec<u8>,
    ) -> Result<(), BrowserGatewayError> {
        let sessions = self.sessions.lock();
        let record = sessions.get(session_id).ok_or_else(|| {
            BrowserGatewayError::new("browser_session_not_found", "browser session not found")
        })?;
        // Passive screencast frames must never extend the session's idle TTL;
        // real activity arrives through RPC calls, viewer connections, and human input.
        record.frame_tx.send_replace(Some(Bytes::from(frame)));
        Ok(())
    }

    pub fn subscribe_frames(
        &self,
        session_id: &str,
    ) -> Result<watch::Receiver<Option<Bytes>>, BrowserGatewayError> {
        self.sessions
            .lock()
            .get(session_id)
            .map(|record| {
                let mut receiver = record.frame_tx.subscribe();
                let has_frame = receiver.borrow().is_some();
                if has_frame {
                    // A watch subscription otherwise waits for another paint on an idle page.
                    receiver.mark_changed();
                }
                receiver
            })
            .ok_or_else(|| {
                BrowserGatewayError::new("browser_session_not_found", "browser session not found")
            })
    }

    pub fn subscribe_events(
        &self,
        session_id: &str,
    ) -> Result<broadcast::Receiver<Value>, BrowserGatewayError> {
        self.sessions
            .lock()
            .get(session_id)
            .map(|record| record.event_tx.subscribe())
            .ok_or_else(|| {
                BrowserGatewayError::new("browser_session_not_found", "browser session not found")
            })
    }
}

impl Default for BrowserGateway {
    fn default() -> Self {
        Self::new()
    }
}

static GATEWAY: once_cell::sync::Lazy<BrowserGateway> =
    once_cell::sync::Lazy::new(BrowserGateway::new);

pub fn gateway() -> &'static BrowserGateway {
    &GATEWAY
}

pub const BROWSER_RPC_COMMANDS: &[&str] = &[
    "browser_capability",
    "browser_runtime_status",
    "browser_session_ensure",
    "browser_session_get",
    "browser_session_close",
    "browser_profile_delete",
    "browser_navigate",
    "browser_snapshot",
    "browser_act",
    "browser_act_at",
    "browser_drag",
    "browser_press_key",
    "browser_scroll",
    "browser_evaluate",
    "browser_recording_control",
    "browser_recording_ref",
    "browser_read_console",
    "browser_read_network",
    "browser_network_request",
    "browser_back",
    "browser_forward",
    "browser_reload",
    "browser_stop",
    "browser_get_page",
    "browser_handle_dialog",
    "browser_pages",
    "browser_new_page",
    "browser_switch_page",
    "browser_close_page",
    "browser_wait_for",
    "browser_wait_for_load",
    "browser_screenshot",
    "browser_set_files",
    "browser_downloads",
    "browser_download_save",
    "browser_download_delete",
    "browser_set_zoom",
    "browser_find",
    "browser_find_clear",
    "browser_select_mode",
    "browser_selection_drain",
    "browser_selection_clear",
    "browser_selection_for_ref",
    "browser_adjust",
    "browser_emulate",
    "browser_pdf",
    "browser_cookies_list",
    "browser_cookies_clear",
    "browser_storage_get",
    "browser_storage_set",
    "browser_storage_clear",
    "browser_submission_configure",
    "browser_submission_drain",
    "browser_submission_resolve",
];

pub fn is_browser_rpc(name: &str) -> bool {
    BROWSER_RPC_COMMANDS.contains(&name)
}

#[cfg(feature = "workspace-runtime-exec")]
struct WorkspaceRuntimeBrowserControl {
    locator: Arc<dyn WorkspaceRuntimeLocator>,
    client: Arc<dyn WorkspaceRuntimeClient>,
    endpoints: Mutex<HashMap<String, WorkspaceRuntimeEndpoint>>,
}

/// Parse the 24-byte media frame header (`protocol.mjs`: `[version=1, codec=1..3,
/// headerBytes=24 (u16 BE), sequence (u32 BE), ...]`, or legacy `CB\x01\x01`) and
/// return the embedded `frameSequence` (bytes 4..8, big-endian u32) that
/// `browser.screencast.ack` expects on the workspace runtime.
#[cfg(any(feature = "workspace-runtime-exec", test))]
fn parse_media_frame_sequence(bytes: &[u8]) -> Option<u32> {
    if bytes.len() < 24 {
        return None;
    }
    let is_protocol_v1 = bytes[0] == 1
        && matches!(bytes[1], 1 | 2 | 3)
        && u16::from_be_bytes([bytes[2], bytes[3]]) == 24;
    let is_legacy_magic = bytes[0] == b'C' && bytes[1] == b'B' && bytes[2] == 1 && bytes[3] == 1;
    if !is_protocol_v1 && !is_legacy_magic {
        return None;
    }
    Some(u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]))
}

#[cfg(feature = "workspace-runtime-exec")]
const NO_VIEWER_GRACE_AFTER_DISCONNECT: std::time::Duration = std::time::Duration::from_secs(5);
#[cfg(feature = "workspace-runtime-exec")]
const NO_VIEWER_INITIAL_GRACE: std::time::Duration = std::time::Duration::from_secs(10);

/// A session as its runtime holds it now, read after events were lost.
#[cfg(feature = "workspace-runtime-exec")]
struct PresentState {
    pages: Vec<BrowserPageSummary>,
    downloads: Vec<Value>,
}

#[cfg(feature = "workspace-runtime-exec")]
impl WorkspaceRuntimeBrowserControl {
    /// `None` when the runtime no longer has the session: the lost events
    /// included its close, or the runtime was replaced.
    async fn present_state(
        client: &dyn WorkspaceRuntimeClient,
        endpoint: &WorkspaceRuntimeEndpoint,
        session_id: &str,
    ) -> Result<Option<PresentState>, String> {
        let read = |operation: &'static str| {
            client.control(endpoint, operation, json!({ "sessionId": session_id }))
        };
        let gone =
            |error: &String| runtime_error_code(error) == Some("browser_session_not_found");
        let pages = match read("browser.pages").await {
            Err(error) if gone(&error) => return Ok(None),
            pages => pages?,
        };
        let downloads = match read("browser.downloads").await {
            Err(error) if gone(&error) => return Ok(None),
            downloads => downloads?,
        };
        Ok(Some(PresentState {
            pages: serde_json::from_value(pages).map_err(|error| error.to_string())?,
            downloads: serde_json::from_value(downloads).map_err(|error| error.to_string())?,
        }))
    }

    /// Tell a session's viewers what it holds now, in the events they already
    /// know: each open dialog and each download again, pages if they changed.
    fn publish_present_state(session_id: &str, state: PresentState) {
        let dialogs: Vec<Value> = state
            .pages
            .iter()
            .filter(|page| page.dialog.is_some())
            .map(|page| {
                json!({ "kind": "dialog.opened", "pageId": page.id, "dialog": page.dialog })
            })
            .collect();
        let _ = gateway().update_pages(session_id, state.pages);
        for event in dialogs {
            gateway().publish_event(session_id, event);
        }
        for download in state.downloads {
            gateway().publish_event(
                session_id,
                json!({ "kind": "download.updated", "download": download }),
            );
        }
    }

    async fn refresh_pages(
        client: &dyn WorkspaceRuntimeClient,
        endpoint: &WorkspaceRuntimeEndpoint,
        session_id: &str,
    ) {
        if let Ok(value) = client
            .control(
                endpoint,
                "browser.pages",
                json!({ "sessionId": session_id }),
            )
            .await
        {
            if let Ok(pages) = serde_json::from_value::<Vec<BrowserPageSummary>>(value) {
                let _ = gateway().update_pages(session_id, pages);
            }
        }
    }

    async fn located_endpoint(
        &self,
        workspace_id: &str,
    ) -> Result<WorkspaceRuntimeEndpoint, BrowserGatewayError> {
        if !member_browser_mode() {
            if let Some(endpoint) = self.endpoints.lock().get(workspace_id).cloned() {
                return Ok(endpoint);
            }
        }
        let endpoint = self
            .locator
            .locate(workspace_id)
            .await
            .map_err(|error| BrowserGatewayError::new("browser_runtime_unavailable", error))?;
        if member_browser_mode() {
            if endpoint.partition_key.as_deref() != Some(workspace_id) {
                return Err(browser_scope_denied());
            }
            return Ok(endpoint);
        }
        self.endpoints
            .lock()
            .insert(workspace_id.to_string(), endpoint.clone());
        Ok(endpoint)
    }

    async fn probe(
        &self,
        workspace_id: &str,
    ) -> Result<WorkspaceRuntimeEndpoint, BrowserGatewayError> {
        let endpoint = self.located_endpoint(workspace_id).await?;
        if !self
            .client
            .healthy(&endpoint)
            .await
            .map_err(|error| BrowserGatewayError::new("browser_runtime_unavailable", error))?
        {
            self.endpoints.lock().remove(workspace_id);
            return Err(BrowserGatewayError::new(
                "browser_runtime_unhealthy",
                "workspace runtime health probe failed",
            ));
        }
        Ok(endpoint)
    }

    async fn call(
        &self,
        workspace_id: &str,
        operation: &str,
        payload: Value,
    ) -> Result<Value, BrowserGatewayError> {
        // Use the cached endpoint directly instead of issuing an extra
        // `GET /v1/health` before every control RPC; evict on transport failure.
        let endpoint = self.located_endpoint(workspace_id).await?;
        self.client
            .control(&endpoint, operation, payload)
            .await
            .map_err(|error| {
                let code = runtime_error_code(&error);
                // Nothing answered, or not as the runtime this address named:
                // its replacement may have another secret.
                if matches!(
                    code,
                    None | Some(
                        "runtime_draining" | "unauthorized" | WORKSPACE_RUNTIME_PROTOCOL_ERROR
                    )
                ) {
                    tracing::warn!(operation, %error, "workspace runtime call failed");
                    self.endpoints.lock().remove(workspace_id);
                }
                BrowserGatewayError::new(
                    code.unwrap_or("browser_runtime_error"),
                    if code == Some("runtime_draining") {
                        "workspace runtime is stopping; try again in a moment"
                    } else {
                        "workspace runtime rejected the browser operation"
                    },
                )
            })
    }

    async fn ensure_runtime_session(
        &self,
        summary: BrowserSessionSummary,
        tenant_id: &str,
        device_id: &str,
        grants: Vec<&str>,
        proxy: Option<BrowserProxyConfig>,
    ) -> Result<Value, BrowserGatewayError> {
        let initialization = gateway()
            .sessions
            .lock()
            .get(&summary.id)
            .map(|record| Arc::clone(&record.initialization))
            .ok_or_else(|| {
                BrowserGatewayError::new("browser_session_not_found", "browser session not found")
            })?;
        let _initialization = initialization.lock().await;
        let summary = gateway().session_for_principal(tenant_id, device_id, &summary.id)?;
        if !summary.scope_active() {
            return Err(browser_scope_denied());
        }
        if !matches!(summary.state.as_str(), "creating" | "ready") {
            return Err(BrowserGatewayError::new(
                "browser_session_not_ready",
                "browser session is no longer active",
            ));
        }
        let already_ready = summary.state == "ready";
        let mut create_payload = json!({
            "id": summary.id,
            "profileId": summary.profile_id,
            "grants": grants,
            "reuseExisting": true,
        });
        if let Some(proxy_config) = proxy {
            create_payload["proxy"] = serde_json::to_value(proxy_config).map_err(|error| {
                BrowserGatewayError::new("browser_proxy_invalid", error.to_string())
            })?;
        }
        let created = self
            .call(
                summary.runtime_id(),
                "browser.session.create",
                create_payload,
            )
            .await;
        let created = match created {
            Ok(value) => value,
            Err(error) => {
                if !already_ready {
                    gateway().mark_failed(&summary.id);
                }
                return Err(error);
            }
        };
        if already_ready {
            let current = gateway().session_for_principal(tenant_id, device_id, &summary.id)?;
            if current.state != "ready" {
                return Err(BrowserGatewayError::new(
                    "browser_session_not_ready",
                    "browser session is no longer active",
                ));
            }
            return runtime_session_response(current, &created);
        }
        let pages: Vec<BrowserPageSummary> =
            serde_json::from_value(created.get("pages").cloned().unwrap_or_else(|| json!([])))
                .map_err(|error| {
                    BrowserGatewayError::new("browser_runtime_error", error.to_string())
                })?;
        let ready = gateway().set_ready(
            &summary.id,
            pages,
            created
                .get("activePageId")
                .and_then(Value::as_str)
                .map(str::to_string),
        )?;
        if !already_ready {
            if let Err(error) = self
                .start_streams(ready.runtime_id().to_string(), ready.id.clone())
                .await
            {
                let _ = self
                    .call(
                        ready.runtime_id(),
                        "browser.session.close",
                        json!({ "sessionId": ready.id }),
                    )
                    .await;
                gateway().mark_failed(&ready.id);
                return Err(error);
            }
        }
        runtime_session_response(ready, &created)
    }

    // Invalidate old epochs before waiting for any in-flight command. Cancellation
    // must run outside the writer lock so it can interrupt that very command.
    async fn take_control(
        &self,
        workspace: &str,
        id: &str,
        device: &str,
    ) -> Result<BrowserLease, BrowserGatewayError> {
        let writer = gateway().writer(id)?;
        let pending = gateway().lease(id, "pending", device, HUMAN_IDLE_MS, true)?;
        let result = self
            .call(
                workspace,
                "browser.cancel",
                json!({
                    "sessionId": id, "controlEpoch": pending.epoch
                }),
            )
            .await;
        let _settled = writer.lock().await;
        let mut leases = gateway().leases.lock();
        let current = leases
            .get_mut(id)
            .filter(|lease| lease.epoch == pending.epoch)
            .ok_or_else(|| {
                BrowserGatewayError::new("browser_stale_lease", "Takeover was superseded")
            })?;
        if let Err(error) = result {
            leases.remove(id);
            if let Some(record) = gateway().sessions.lock().get_mut(id) {
                record.summary.controller = None;
                let _ = record
                    .event_tx
                    .send(json!({"kind":"control.changed","lease":null}));
            }
            return Err(error);
        }
        current.controller.kind = "human".into();
        current.expires_at = (gateway().now)() + HUMAN_IDLE_MS;
        let lease = BrowserLease {
            epoch: current.epoch,
            controller: current.controller.clone(),
            expires_at: current.expires_at,
        };
        if let Some(record) = gateway().sessions.lock().get_mut(id) {
            record.summary.controller = Some(lease.clone());
            let _ = record
                .event_tx
                .send(json!({"kind":"control.changed","lease":lease}));
        }
        Ok(lease)
    }

    async fn send_input(
        &self,
        workspace: &str,
        id: &str,
        device: &str,
        epoch: u64,
        input: Value,
    ) -> Result<Value, BrowserGatewayError> {
        let writer = gateway().writer(id)?;
        let _dispatch = writer.lock().await;
        gateway().human_epoch(id, device, epoch)?;
        self.call(
            workspace,
            "browser.input",
            json!({
                "sessionId": id, "controlEpoch": epoch, "input": input
            }),
        )
        .await?;
        Ok(json!({"accepted":true, "epoch":epoch}))
    }

    async fn start_streams(
        &self,
        workspace_id: String,
        session_id: String,
    ) -> Result<(), BrowserGatewayError> {
        let endpoint = self.located_endpoint(&workspace_id).await?;
        let mut stream_id = uuid::Uuid::new_v4().to_string();
        self.client
            .control(
                &endpoint,
                "browser.screencast.start",
                json!({ "sessionId": session_id, "quality": 70, "streamId": stream_id }),
            )
            .await
            .map_err(|error| {
                let code = runtime_error_code(&error).unwrap_or("browser_runtime_error");
                BrowserGatewayError::new(code.to_owned(), error)
            })?;

        if member_browser_mode() {
            let (tenant, device) = gateway()
                .sessions
                .lock()
                .get(&session_id)
                .map(|record| (record.tenant_id.clone(), record.device_id.clone()))
                .ok_or_else(browser_scope_denied)?;
            let client = Arc::clone(&self.client);
            let bound = endpoint.clone();
            let id = session_id.clone();
            // Capture and event pumps can outlive the last viewer. Keep their
            // admission current even when no device is sending browser RPCs.
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                    if !gateway().sessions.lock().contains_key(&id) {
                        break;
                    }
                    if browser_socket_session(
                        &tenant,
                        &device,
                        &id,
                        crate::standing::Freshness::Cached,
                    )
                    .await
                    .is_err()
                    {
                        gateway().mark_failed(&id);
                        let _ = client
                            .control(&bound, "browser.session.close", json!({"sessionId": id}))
                            .await;
                        break;
                    }
                    if !gateway().is_stream_active(&id) {
                        break;
                    }
                }
            });
        }
        let media_client = Arc::clone(&self.client);
        let media_endpoint = endpoint.clone();
        let media_session = session_id.clone();
        tokio::spawn(async move {
            let mut cursor = 0;
            let mut failures = 0;
            // Mirror the runtime's two-frame cloud window. Receipt of a later
            // frame supersedes retries of an older cumulative acknowledgement.
            let mut acks = tokio::task::JoinSet::new();
            let latest = Arc::new(std::sync::atomic::AtomicU64::new(0));
            let mut screencast_running = true;
            let mut no_viewer_since: Option<tokio::time::Instant> =
                Some(tokio::time::Instant::now());
            loop {
                if !gateway().is_stream_active(&media_session) {
                    if screencast_running {
                        let _ = media_client
                            .control(
                                &media_endpoint,
                                "browser.screencast.stop",
                                json!({ "sessionId": media_session, "streamId": stream_id }),
                            )
                            .await;
                    }
                    break;
                }
                if let Some((viewers, had_viewer, notify)) = gateway().viewer_state(&media_session)
                {
                    if viewers > 0 {
                        no_viewer_since = None;
                        if !screencast_running {
                            stream_id = uuid::Uuid::new_v4().to_string();
                            if media_client
                                .control(
                                    &media_endpoint,
                                    "browser.screencast.start",
                                    json!({ "sessionId": media_session, "quality": 70, "streamId": stream_id }),
                                )
                                .await
                                .is_ok()
                            {
                                screencast_running = true;
                            } else {
                                failures += 1;
                                if failures >= 3 {
                                    break;
                                }
                                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                                continue;
                            }
                        }
                    } else {
                        let since = *no_viewer_since.get_or_insert_with(tokio::time::Instant::now);
                        let grace = if had_viewer {
                            NO_VIEWER_GRACE_AFTER_DISCONNECT
                        } else {
                            NO_VIEWER_INITIAL_GRACE
                        };
                        if since.elapsed() >= grace {
                            if screencast_running {
                                // A successful stop retires this exact consumer, even
                                // if an earlier stop succeeded but its reply was lost.
                                let stopped = media_client
                                    .control(
                                        &media_endpoint,
                                        "browser.screencast.stop",
                                        json!({ "sessionId": media_session, "streamId": stream_id }),
                                    )
                                    .await;
                                if let Err(error) = stopped {
                                    tracing::warn!(%error, "Browser capture stop failed");
                                    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                                    continue;
                                }
                                acks.shutdown().await;
                                screencast_running = false;
                            }
                            tokio::select! {
                                _ = notify.notified() => {}
                                _ = tokio::time::sleep(std::time::Duration::from_secs(2)) => {}
                            }
                            continue;
                        }
                    }
                }
                let started = std::time::Instant::now();
                let next = media_client
                    .media(&media_endpoint, &media_session, cursor)
                    .await;
                tracing::trace!(
                    cursor,
                    media_pull_us = started.elapsed().as_micros() as u64,
                    "Browser media poll"
                );
                match next {
                    Ok(Some((sequence, bytes))) => {
                        if !gateway().is_stream_active(&media_session) {
                            break;
                        }
                        cursor = sequence;
                        failures = 0;
                        let frame = parse_media_frame_sequence(&bytes)
                            .map(u64::from)
                            .unwrap_or(sequence);
                        if gateway().publish_frame(&media_session, bytes).is_err() {
                            break;
                        }
                        latest.store(cursor, std::sync::atomic::Ordering::Release);
                        if acks.len() == 2 {
                            acks.join_next().await;
                        }
                        let latest = latest.clone();
                        let client = media_client.clone();
                        let endpoint = media_endpoint.clone();
                        let session = media_session.clone();
                        acks.spawn(async move {
                            // Retry even on a static page. The runtime accepts a
                            // cumulative ACK, so only the newest one needs retries.
                            loop {
                                let started = std::time::Instant::now();
                                let result = client
                                    .control(
                                        &endpoint,
                                        "browser.screencast.ack",
                                        json!({ "sessionId": session, "sequence": frame }),
                                    )
                                    .await;
                                tracing::trace!(
                                    frame,
                                    accepted = result.is_ok(),
                                    ack_us = started.elapsed().as_micros() as u64,
                                    "Browser frame acknowledgement"
                                );
                                if result.is_ok() {
                                    break;
                                }
                                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                                if latest.load(std::sync::atomic::Ordering::Acquire) != sequence
                                    || !gateway().is_stream_active(&session)
                                {
                                    break;
                                }
                            }
                        });
                    }
                    Ok(None) => {
                        failures = 0;
                        if !gateway().is_stream_active(&media_session) {
                            break;
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                    }
                    Err(_) => {
                        failures += 1;
                        if failures >= 3 {
                            break;
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    }
                }
            }
            acks.shutdown().await;
            if gateway().is_stream_active(&media_session) {
                // Do not release the gateway's profile binding while its runtime
                // still owns the profile. Retry transient close failures.
                while gateway().is_stream_active(&media_session) {
                    let closed = media_client
                        .control(
                            &media_endpoint,
                            "browser.session.close",
                            json!({ "sessionId": media_session }),
                        )
                        .await;
                    if closed.as_ref().is_ok()
                        || closed.is_err_and(|e| e.contains("browser_session_not_found"))
                    {
                        gateway().mark_failed(&media_session);
                        break;
                    }
                    gateway().publish_event(&media_session, json!({"kind":"session.failed"}));
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                }
            }
        });

        let input_client = Arc::clone(&self.client);
        let input_session = session_id;
        tokio::spawn(async move {
            let saw_pages_event = Arc::new(std::sync::atomic::AtomicBool::new(false));
            // Tail runtime events (`pages.changed`, `dialog.opened`, `download.updated`,
            // `session.closed`) so viewers see dialogs/downloads/tab changes immediately.
            let events_seen_flag = Arc::clone(&saw_pages_event);
            let events_pump = async {
                let mut event_cursor = 0u64;
                loop {
                    if !gateway().is_stream_active(&input_session) {
                        break;
                    }
                    let started = tokio::time::Instant::now();
                    match input_client
                        .events(&endpoint, event_cursor, Some(&input_session))
                        .await
                    {
                        Ok(batch) => {
                            if !gateway().is_stream_active(&input_session) {
                                break;
                            }
                            // The cursor stays until the present state is read,
                            // so a failed read is repeated. What is left of the
                            // batch is older than that state and goes first.
                            let present = if batch.gap {
                                let client = input_client.as_ref();
                                match Self::present_state(client, &endpoint, &input_session).await {
                                    Ok(Some(state)) => Some(state),
                                    Ok(None) => {
                                        gateway().mark_failed(&input_session);
                                        return;
                                    }
                                    Err(error) => {
                                        tracing::warn!(%error, "browser events were lost and the session could not be read");
                                        tokio::time::sleep(std::time::Duration::from_millis(250))
                                            .await;
                                        continue;
                                    }
                                }
                            } else {
                                None
                            };
                            event_cursor = batch.cursor;
                            let had_events = !batch.events.is_empty() || batch.gap;
                            for event in batch.events {
                                // An older runtime answers with every session's.
                                if event.session_id.as_deref() != Some(input_session.as_str()) {
                                    continue;
                                }
                                match event.kind.as_str() {
                                    "pages.changed" => {
                                        if let Some(pages_val) = event.extra.get("pages") {
                                            if let Ok(pages) =
                                                serde_json::from_value::<Vec<BrowserPageSummary>>(
                                                    pages_val.clone(),
                                                )
                                            {
                                                events_seen_flag.store(
                                                    true,
                                                    std::sync::atomic::Ordering::Relaxed,
                                                );
                                                let _ =
                                                    gateway().update_pages(&input_session, pages);
                                            }
                                        }
                                    }
                                    "dialog.opened" => {
                                        gateway().publish_event(
                                            &input_session,
                                            json!({
                                                "kind": "dialog.opened",
                                                "pageId": event.extra.get("pageId"),
                                                "dialog": event.extra.get("dialog"),
                                            }),
                                        );
                                    }
                                    "download.updated" => {
                                        gateway().publish_event(
                                            &input_session,
                                            json!({
                                                "kind": "download.updated",
                                                "download": event.extra.get("download"),
                                            }),
                                        );
                                    }
                                    "session.closed" => {
                                        gateway().mark_failed(&input_session);
                                        return;
                                    }
                                    _ => {}
                                }
                            }
                            if let Some(state) = present {
                                Self::publish_present_state(&input_session, state);
                            }
                            if !had_events
                                && started.elapsed() < std::time::Duration::from_millis(100)
                            {
                                tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                            }
                        }
                        Err(_) => {
                            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                        }
                    }
                }
            };
            // Fallback page refresh for runtimes/tests that do not emit `pages.changed`
            // on `/v1/events`; stops polling once event-driven `pages.changed` arrives.
            let refresh = async {
                loop {
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                    if !gateway().is_stream_active(&input_session) {
                        break;
                    }
                    if saw_pages_event.load(std::sync::atomic::Ordering::Relaxed) {
                        continue;
                    }
                    Self::refresh_pages(input_client.as_ref(), &endpoint, &input_session).await;
                }
            };
            tokio::pin!(events_pump);
            tokio::pin!(refresh);
            loop {
                tokio::select! {
                    _ = &mut events_pump => break,
                    _ = &mut refresh => break,
                    _ = tokio::time::sleep(std::time::Duration::from_millis(250)) => {
                        if !gateway().is_stream_active(&input_session) {
                            break;
                        }
                    }
                }
            }
        });
        Ok(())
    }
}

#[cfg(feature = "workspace-runtime-exec")]
static RUNTIME_CONTROL: once_cell::sync::OnceCell<Arc<WorkspaceRuntimeBrowserControl>> =
    once_cell::sync::OnceCell::new();

#[cfg(feature = "workspace-runtime-exec")]
pub fn install_workspace_runtime_control_from_env() -> Result<bool, String> {
    if !std::env::var("COGNIA_REMOTE_BROWSER_ENABLED")
        .unwrap_or_else(|_| "false".into())
        .eq_ignore_ascii_case("true")
    {
        return Ok(false);
    }
    let locator = locator_from_env()?.ok_or_else(|| RUNTIME_UNCONFIGURED.to_string())?;
    let control = Arc::new(WorkspaceRuntimeBrowserControl {
        locator,
        client: HttpWorkspaceRuntimeClient::new(),
        endpoints: Mutex::new(HashMap::new()),
    });
    let reaper_control = Arc::clone(&control);
    RUNTIME_CONTROL
        .set(control)
        .map_err(|_| "workspace runtime browser control already installed".to_string())?;
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
        interval.tick().await;
        loop {
            interval.tick().await;
            for summary in gateway().drain_expired() {
                let _ = reaper_control
                    .call(
                        summary.runtime_id(),
                        "browser.session.close",
                        json!({ "sessionId": summary.id }),
                    )
                    .await;
            }
        }
    });
    Ok(true)
}

#[cfg(feature = "workspace-runtime-exec")]
pub async fn browser_runtime_status(workspace_id: Option<&str>) -> BrowserRuntimeStatus {
    let enabled = std::env::var("COGNIA_REMOTE_BROWSER_ENABLED")
        .ok()
        .is_some_and(|value| value.eq_ignore_ascii_case("true"));
    // One reader for "how is a runtime addressed", shared with the installer
    // and the exec backend: a status that answered from its own copy of the
    // env rules would report `configured` for a configuration the installer
    // then rejects.
    let configuration = locator_from_env();
    let configured = matches!(configuration, Ok(Some(_)));
    let base = BrowserRuntimeStatus {
        compiled: true,
        enabled,
        configured,
        healthy: false,
        workspace_id: workspace_id.map(str::to_string),
        reason: None,
    };
    if !enabled {
        return BrowserRuntimeStatus {
            reason: Some("COGNIA_REMOTE_BROWSER_ENABLED is not true".into()),
            ..base
        };
    }
    if !configured {
        return BrowserRuntimeStatus {
            reason: Some(match configuration {
                Err(error) => error,
                _ => RUNTIME_UNCONFIGURED.to_string(),
            }),
            ..base
        };
    }
    let Some(control) = RUNTIME_CONTROL.get() else {
        return BrowserRuntimeStatus {
            reason: Some("workspace runtime browser control is not initialized".into()),
            ..base
        };
    };
    let Some(workspace_id) = workspace_id.filter(|value| !value.trim().is_empty()) else {
        return BrowserRuntimeStatus {
            reason: Some("workspaceId is required for a dynamic health probe".into()),
            ..base
        };
    };
    match control.probe(workspace_id).await {
        Ok(_) => BrowserRuntimeStatus {
            healthy: true,
            ..base
        },
        Err(error) => BrowserRuntimeStatus {
            reason: Some(format!("{}: {}", error.code, error.message)),
            ..base
        },
    }
}

#[cfg(not(feature = "workspace-runtime-exec"))]
pub fn install_workspace_runtime_control_from_env() -> Result<bool, String> {
    if std::env::var("COGNIA_REMOTE_BROWSER_ENABLED")
        .ok()
        .is_some_and(|value| value.eq_ignore_ascii_case("true"))
    {
        return Err(
            "COGNIA_REMOTE_BROWSER_ENABLED=true but workspace-runtime-exec is not compiled".into(),
        );
    }
    Ok(false)
}

#[cfg(not(feature = "workspace-runtime-exec"))]
pub async fn browser_runtime_status(workspace_id: Option<&str>) -> BrowserRuntimeStatus {
    let enabled = std::env::var("COGNIA_REMOTE_BROWSER_ENABLED")
        .ok()
        .is_some_and(|value| value.eq_ignore_ascii_case("true"));
    BrowserRuntimeStatus {
        compiled: false,
        enabled,
        configured: false,
        healthy: false,
        workspace_id: workspace_id.map(str::to_string),
        reason: Some("workspace-runtime-exec is not compiled".into()),
    }
}

#[cfg(feature = "workspace-runtime-exec")]
fn required_string(args: &Value, key: &str) -> Result<String, BrowserGatewayError> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .ok_or_else(|| {
            BrowserGatewayError::new("browser_invalid_request", format!("missing {key}"))
        })
}

#[cfg(any(feature = "workspace-runtime-exec", test))]
fn browser_operation(
    name: &str,
    args: &Value,
) -> Result<(&'static str, bool), BrowserGatewayError> {
    match name {
        "browser_navigate" => Ok(("browser.navigate", true)),
        "browser_snapshot" => Ok(("browser.snapshot", false)),
        "browser_act" => Ok(("browser.act", true)),
        "browser_act_at" => Ok(("browser.act-at", true)),
        "browser_drag" => Ok(("browser.drag", true)),
        "browser_press_key" => Ok(("browser.press-key", true)),
        "browser_scroll" => Ok(("browser.scroll", true)),
        "browser_evaluate" => Ok(("browser.evaluate", true)),
        // Recording observes human actions; it must not acquire the agent lease.
        "browser_recording_control" => Ok(("browser.recording.control", false)),
        "browser_recording_ref" => Ok(("browser.recording.ref", false)),
        "browser_read_console" => Ok(("browser.console", false)),
        "browser_read_network" => Ok(("browser.network", false)),
        "browser_network_request" => Ok(("browser.network.request", false)),
        "browser_back" => Ok(("browser.back", true)),
        "browser_forward" => Ok(("browser.forward", true)),
        "browser_reload" => Ok(("browser.reload", true)),
        "browser_stop" => Ok(("browser.stop", true)),
        "browser_get_page" => Ok(("browser.page", false)),
        "browser_handle_dialog" => Ok(("browser.dialog.handle", true)),
        "browser_pages" => Ok(("browser.pages", false)),
        "browser_new_page" => Ok(("browser.page.create", true)),
        "browser_switch_page" => Ok(("browser.page.activate", true)),
        "browser_close_page" => Ok(("browser.page.close", true)),
        "browser_wait_for_load" => Ok(("browser.wait.load", false)),
        "browser_screenshot" => Ok(("browser.screenshot", false)),
        "browser_set_files" => Ok(("browser.files.set", true)),
        "browser_downloads" => Ok(("browser.downloads", false)),
        "browser_download_save" => Ok(("browser.download.save", false)),
        "browser_download_delete" => Ok(("browser.download.delete", false)),
        "browser_set_zoom" => Ok(("browser.set-zoom", true)),
        "browser_find" => Ok(("browser.find", false)),
        "browser_find_clear" => Ok(("browser.find.clear", false)),
        "browser_select_mode" => Ok(("browser.select-mode", false)),
        "browser_selection_drain" => Ok(("browser.selection.drain", false)),
        "browser_selection_clear" => Ok(("browser.selection.clear", false)),
        "browser_selection_for_ref" => Ok(("browser.selection.for-ref", false)),
        "browser_adjust" => Ok(("browser.adjust", true)),
        "browser_emulate" => Ok(("browser.emulate", true)),
        "browser_pdf" => Ok(("browser.pdf", false)),
        "browser_cookies_list" => Ok(("browser.cookies.list", false)),
        "browser_cookies_clear" => Ok(("browser.cookies.clear", true)),
        "browser_storage_get" => Ok(("browser.storage.get", false)),
        "browser_storage_set" => Ok(("browser.storage.set", true)),
        "browser_storage_clear" => Ok(("browser.storage.clear", true)),
        // The submission guard (ADR-0239) takes no agent lease: the
        // host answers held submissions even while a person holds the page,
        // and a lease would make a takeover strand them until they time out.
        "browser_submission_configure" => Ok(("browser.submission.configure", false)),
        "browser_submission_drain" => Ok(("browser.submission.drain", false)),
        "browser_submission_resolve" => Ok(("browser.submission.resolve", false)),
        "browser_wait_for" => {
            let operation = if args.get("networkIdle").and_then(Value::as_bool) == Some(true) {
                "browser.wait.network-idle"
            } else if args.get("selector").is_some() {
                "browser.wait.selector"
            } else {
                "browser.wait.text"
            };
            Ok((operation, false))
        }
        _ => Err(BrowserGatewayError::new(
            "browser_command_unknown",
            "unknown browser command",
        )),
    }
}

#[cfg(any(feature = "workspace-runtime-exec", test))]
fn browser_operation_refreshes_pages(name: &str) -> bool {
    matches!(
        name,
        "browser_navigate"
            | "browser_act"
            | "browser_act_at"
            | "browser_drag"
            | "browser_back"
            | "browser_forward"
            | "browser_reload"
            | "browser_switch_page"
            | "browser_close_page"
            | "browser_new_page"
            | "browser_handle_dialog"
    )
}

#[cfg(any(feature = "workspace-runtime-exec", test))]
fn runtime_session_response(
    summary: BrowserSessionSummary,
    runtime: &Value,
) -> Result<Value, BrowserGatewayError> {
    let mut response = serde_json::to_value(summary)
        .map_err(|error| BrowserGatewayError::new("browser_runtime_error", error.to_string()))?;
    if let Some(grants) = runtime.get("domainGrants").and_then(Value::as_array) {
        response["domainGrants"] = json!(grants);
    }
    Ok(response)
}

fn member_browser_mode() -> bool {
    crate::deployment::deployment_mode() == crate::deployment::DeploymentMode::MultiTenant
}

fn browser_scope_denied() -> BrowserGatewayError {
    BrowserGatewayError::new(
        "browser_session_forbidden",
        "browser session requires current person and workspace authorization",
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct MemberBrowserScope {
    partition_key: String,
    account_id: String,
    volume: (u64, u64),
}

impl MemberBrowserScope {
    fn current(&self) -> bool {
        cognia_external_agent::person_workspace::person_volume_generation(&self.account_id)
            == Some(self.volume)
    }
}

impl BrowserSessionSummary {
    fn runtime_id(&self) -> &str {
        self.member_scope
            .as_ref()
            .map(|scope| scope.partition_key.as_str())
            .unwrap_or(&self.workspace_id)
    }

    fn scope_active(&self) -> bool {
        match &self.member_scope {
            Some(scope) => member_browser_mode() && scope.current(),
            None => !member_browser_mode(),
        }
    }
}

fn reject_client_authority(args: &Value) -> Result<(), BrowserGatewayError> {
    if [
        "authority",
        "targetPartitionKey",
        "partition",
        "expectedRunId",
        "expectedSessionGeneration",
        "presentedRunId",
        "presentedSessionGeneration",
        "sessionGeneration",
        "memberId",
        "orgId",
        "ticketAudience",
        "partitionTicket",
        "partitionKey",
        "usingSingletonFallback",
    ]
    .iter()
    .any(|field| args.get(*field).is_some())
    {
        return Err(browser_scope_denied());
    }
    Ok(())
}

/// Bind the endpoint to the device's active OIDC person. The workspace in
/// an existing session always wins over routing hints from the renderer.
async fn authorize_browser_workspace(
    tenant_id: &str,
    device_id: &str,
    workspace: &str,
    session: Option<&BrowserSessionSummary>,
    freshness: crate::standing::Freshness,
) -> Result<MemberBrowserScope, BrowserGatewayError> {
    let flags = cognia_core::deployment::OrgCapabilitySwitches::from_env();
    if !flags.org_data || !flags.workspace_execution {
        return Err(BrowserGatewayError::new(
            "browser_disabled",
            "organization workspace execution is disabled",
        ));
    }
    let store = crate::security_store::security_store().ok_or_else(browser_scope_denied)?;
    let binding = store
        .active_oidc_device_person(tenant_id, device_id)
        .ok()
        .flatten()
        .ok_or_else(browser_scope_denied)?;
    let partition = crate::person_partition::PersonPartition::of(&binding);
    if crate::person_partition::current().is_some_and(|active| active != partition) {
        return Err(browser_scope_denied());
    }
    let volume = cognia_external_agent::person_workspace::person_volume_generation(
        &partition.local_account_id,
    )
    .ok_or_else(browser_scope_denied)?;
    let partition_key =
        cognia_external_agent::workspace_runtime_backend::member_runtime_partition_key(
            &partition.org_id,
            &partition.user_id,
            workspace,
            volume.1,
        )
        .map_err(|_| browser_scope_denied())?;
    let scope = MemberBrowserScope {
        partition_key,
        account_id: partition.local_account_id,
        volume,
    };
    if session.is_some_and(|session| {
        session.workspace_id != workspace || session.member_scope.as_ref() != Some(&scope)
    }) {
        return Err(browser_scope_denied());
    }
    let person = crate::host_surface_gate::Person {
        org: partition.org_id,
        user: partition.user_id,
    };
    let actions = crate::standing::authority()
        .actions(&person, Some(workspace), freshness)
        .await
        .map_err(|_| browser_scope_denied())?;
    if !actions.iter().any(|a| a == "workspace.read")
        || !actions.iter().any(|a| a == "execution.request")
        || !scope.current()
        || store
            .active_oidc_device_person(tenant_id, device_id)
            .ok()
            .flatten()
            != Some(binding)
    {
        return Err(browser_scope_denied());
    }
    Ok(scope)
}

#[cfg(feature = "workspace-runtime-exec")]
async fn browser_rpc_scope(
    name: &str,
    args: &Value,
    tenant_id: &str,
    device_id: &str,
) -> Result<Option<MemberBrowserScope>, BrowserGatewayError> {
    if !member_browser_mode() {
        return Ok(None);
    }
    reject_client_authority(args)?;
    if matches!(name, "browser_recording_control" | "browser_recording_ref") {
        return Err(browser_scope_denied());
    }
    let session = match name {
        "browser_runtime_status"
        | "browser_capability"
        | "browser_session_ensure"
        | "browser_profile_delete" => None,
        _ => Some(gateway().session_for_principal(
            tenant_id,
            device_id,
            &required_string(args, "browserSessionId")?,
        )?),
    };
    let workspace = match session.as_ref() {
        Some(session) if args.get("workspaceId").is_none() => session.workspace_id.clone(),
        _ => required_string(args, "workspaceId")?,
    };
    authorize_browser_workspace(
        tenant_id,
        device_id,
        &workspace,
        session.as_ref(),
        crate::standing::Freshness::Fresh,
    )
    .await
    .map(Some)
}

pub(crate) async fn browser_socket_session(
    tenant_id: &str,
    device_id: &str,
    session_id: &str,
    freshness: crate::standing::Freshness,
) -> Result<BrowserSessionSummary, BrowserGatewayError> {
    if !member_browser_mode() {
        return gateway().session_for_account(tenant_id, session_id);
    }
    let session = gateway().session_for_principal(tenant_id, device_id, session_id)?;
    authorize_browser_workspace(
        tenant_id,
        device_id,
        &session.workspace_id,
        Some(&session),
        freshness,
    )
    .await?;
    Ok(session)
}

#[cfg(feature = "workspace-runtime-exec")]
pub async fn dispatch_browser_rpc(
    name: &str,
    args: Value,
    tenant_id: &str,
    device_id: &str,
) -> Result<Value, BrowserGatewayError> {
    if name == "browser_runtime_status" {
        let scope = browser_rpc_scope(name, &args, tenant_id, device_id).await?;
        let workspace_id = args.get("workspaceId").and_then(Value::as_str);
        let mut status = browser_runtime_status(
            scope
                .as_ref()
                .map(|s| s.partition_key.as_str())
                .or(workspace_id),
        )
        .await;
        status.workspace_id = workspace_id.map(str::to_string);
        return serde_json::to_value(status).map_err(|error| {
            BrowserGatewayError::new("browser_status_serialize", error.to_string())
        });
    }
    let control = RUNTIME_CONTROL.get().ok_or_else(|| {
        BrowserGatewayError::new(
            "browser_disabled",
            "remote browser server gate is disabled or runtime is unavailable",
        )
    })?;
    dispatch_workspace_browser_rpc(control, name, args, tenant_id, device_id).await
}

#[cfg(feature = "workspace-runtime-exec")]
async fn dispatch_workspace_browser_rpc(
    control: &WorkspaceRuntimeBrowserControl,
    name: &str,
    args: Value,
    tenant_id: &str,
    device_id: &str,
) -> Result<Value, BrowserGatewayError> {
    let scope = browser_rpc_scope(name, &args, tenant_id, device_id).await?;
    if name == "browser_capability" {
        if args.get("userEnabled").and_then(Value::as_bool) != Some(true) {
            return Ok(json!({ "capabilities": [] }));
        }
        let workspace_id = required_string(&args, "workspaceId")?;
        control
            .probe(
                scope
                    .as_ref()
                    .map(|s| s.partition_key.as_str())
                    .unwrap_or(&workspace_id),
            )
            .await?;
        return Ok(json!({
            "capabilities": ["browser"],
            "backend": "remote-chromium",
            "operations": BROWSER_RPC_COMMANDS.iter().filter(|&&name| {
                crate::command_manifest::descriptor(name).is_some()
                    && (scope.is_none() || !matches!(name, "browser_recording_control" | "browser_recording_ref"))
            }).collect::<Vec<_>>(),
            "runtimeHealthy": true
        }));
    }
    if name == "browser_session_ensure" {
        if args.get("userEnabled").and_then(Value::as_bool) != Some(true) {
            return Err(BrowserGatewayError::new(
                "browser_disabled",
                "remote browser experiment is disabled for this user",
            ));
        }
        let backend = match args.get("backendPreference").and_then(Value::as_str) {
            Some("embedded") => BrowserBackend::Embedded,
            _ => BrowserBackend::RemoteChromium,
        };
        if backend != BrowserBackend::RemoteChromium {
            return Err(BrowserGatewayError::new(
                "browser_backend_invalid",
                "cognia-server only hosts remote-chromium sessions",
            ));
        }
        let grants = args
            .get("domainGrants")
            .and_then(Value::as_array)
            .map(|values| values.iter().filter_map(Value::as_str).collect::<Vec<_>>())
            .unwrap_or_default();
        let default_proxy = std::env::var("COGNIA_WORKSPACE_BROWSER_PROXY").ok();
        let proxy = parse_proxy_config(&args, default_proxy.as_deref())?;
        let summary = gateway().ensure_scoped_session(
            EnsureBrowserSession {
                tenant_id: tenant_id.to_string(),
                device_id: device_id.to_string(),
                chat_session_id: required_string(&args, "chatSessionId")?,
                parent_chat_session_id: args
                    .get("parentChatSessionId")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                workspace_id: required_string(&args, "workspaceId")?,
                backend,
                profile_id: args
                    .get("profileId")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            },
            scope,
        )?;
        return control
            .ensure_runtime_session(summary, tenant_id, device_id, grants, proxy)
            .await;
    }

    if name == "browser_profile_delete" {
        // A persistent profile is a user-data directory on the runtime: the
        // sign-ins and site storage the cloud browser kept for it. Forgetting
        // the profile on the client without this left all of it on the server.
        let workspace_id = required_string(&args, "workspaceId")?;
        let workspace_id = scope.map(|s| s.partition_key).unwrap_or(workspace_id);
        let profile_id = required_string(&args, "profileId")?;
        if gateway().profile_in_use(tenant_id, &workspace_id, &profile_id) {
            return Err(BrowserGatewayError::new(
                "browser_profile_in_use",
                "browser profile is in use",
            ));
        }
        control
            .call(
                &workspace_id,
                "browser.profile.delete",
                json!({ "profileId": profile_id }),
            )
            .await?;
        return Ok(json!({ "deleted": true }));
    }

    let session_id = required_string(&args, "browserSessionId")?;
    let summary = gateway().session_for_principal(tenant_id, device_id, &session_id)?;
    if summary.member_scope != scope || !summary.scope_active() {
        return Err(browser_scope_denied());
    }
    if !matches!(
        name,
        "browser_read_console" | "browser_read_network" | "browser_pages" | "browser_session_get"
    ) {
        gateway().touch_session(&session_id);
    }
    if name == "browser_session_get" {
        return serde_json::to_value(gateway().session_for_principal(
            tenant_id,
            device_id,
            &session_id,
        )?)
        .map_err(|error| BrowserGatewayError::new("browser_runtime_error", error.to_string()));
    }
    if name == "browser_session_close" {
        let initialization = gateway()
            .sessions
            .lock()
            .get(&session_id)
            .map(|record| Arc::clone(&record.initialization))
            .ok_or_else(|| {
                BrowserGatewayError::new("browser_session_not_found", "browser session not found")
            })?;
        let _initialization = initialization.lock().await;
        control
            .call(
                summary.runtime_id(),
                "browser.session.close",
                json!({ "sessionId": session_id }),
            )
            .await?;
        gateway().close_session(tenant_id, device_id, &session_id)?;
        return Ok(json!({ "closed": true }));
    }

    let mut payload = args.clone();
    if let Some(object) = payload.as_object_mut() {
        object.insert("sessionId".into(), Value::String(session_id.clone()));
        object.remove("browserSessionId");
    }
    let (operation, mutating) = browser_operation(name, &args)?;
    let writer = if mutating {
        let writer = gateway().writer(&session_id)?;
        let (guard, epoch) = if let Some(epoch) = args.get("humanEpoch").and_then(Value::as_u64) {
            let guard = writer.lock_owned().await;
            (guard, gateway().human_epoch(&session_id, device_id, epoch)?)
        } else {
            let guard = writer.try_lock_owned().map_err(|_| {
                BrowserGatewayError::new(
                    "browser_action_in_progress",
                    "Another browser action is in progress",
                )
            })?;
            (
                guard,
                gateway()
                    .acquire_agent_lease(&session_id, &format!("agent:{device_id}"))?
                    .epoch,
            )
        };
        payload["controlEpoch"] = json!(epoch);
        Some(guard)
    } else {
        None
    };
    if !summary.scope_active() {
        return Err(browser_scope_denied());
    }
    let result = control
        .call(summary.runtime_id(), operation, payload)
        .await?;
    drop(writer);
    if browser_operation_refreshes_pages(name) {
        if let Ok(endpoint) = control.located_endpoint(summary.runtime_id()).await {
            WorkspaceRuntimeBrowserControl::refresh_pages(
                control.client.as_ref(),
                &endpoint,
                &session_id,
            )
            .await;
        }
    }
    Ok(result)
}

#[cfg(not(feature = "workspace-runtime-exec"))]
pub async fn dispatch_browser_rpc(
    name: &str,
    args: Value,
    _account_id: &str,
    _device_id: &str,
) -> Result<Value, BrowserGatewayError> {
    if member_browser_mode() {
        reject_client_authority(&args)?;
    }
    if name == "browser_runtime_status" {
        let workspace_id = args.get("workspaceId").and_then(Value::as_str);
        return serde_json::to_value(browser_runtime_status(workspace_id).await).map_err(|error| {
            BrowserGatewayError::new("browser_status_serialize", error.to_string())
        });
    }
    Err(BrowserGatewayError::new(
        "browser_disabled",
        "remote browser support is not compiled",
    ))
}

#[derive(Deserialize)]
pub struct StreamQuery {
    ticket: String,
}

pub async fn browser_ws_handler(
    Path(session_id): Path<String>,
    Query(query): Query<StreamQuery>,
    ws: WebSocketUpgrade,
    headers: axum::http::HeaderMap,
) -> impl IntoResponse {
    let origin = super::web_origin::cross_origin_header(&headers);
    let path = format!("/ws/browser/{session_id}");
    let Some(store) = super::security_store::security_store() else {
        return super::api::public_error_response(
            axum::http::StatusCode::SERVICE_UNAVAILABLE,
            "security_store_unavailable",
            "the security database is unavailable",
            true,
            json!({}),
        );
    };
    let identity =
        match store.redeem_socket_ticket(&query.ticket, &path, "browser", unix_time_secs()) {
            Ok(identity) => identity,
            Err(_) => {
                return super::api::public_error_response(
                    axum::http::StatusCode::UNAUTHORIZED,
                    "invalid_socket_ticket",
                    "the browser socket ticket is invalid, expired, or already used",
                    false,
                    json!({}),
                );
            }
        };
    // Same-account multi-device viewing: any authorized device belonging to the
    // session's account may subscribe to live frames/events and explicitly take
    // over human control; cross-account requests still fail with forbidden.
    match browser_socket_session(
        &identity.tenant_id,
        &identity.device_id,
        &session_id,
        crate::standing::Freshness::Fresh,
    )
    .await
    {
        Ok(_) => ws
            .max_frame_size(MAX_BROWSER_WS_FRAME_BYTES)
            .max_message_size(MAX_BROWSER_WS_FRAME_BYTES)
            .on_upgrade(move |socket| {
                handle_browser_socket(
                    socket,
                    session_id,
                    identity.tenant_id,
                    identity.device_id,
                    origin,
                )
            })
            .into_response(),
        Err(error) => super::api::public_error_response(
            axum::http::StatusCode::UNAUTHORIZED,
            error.code,
            error.message,
            false,
            json!({}),
        ),
    }
}

const MAX_BROWSER_WS_FRAME_BYTES: usize = 4 * 1024 * 1024;

fn unix_time_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

async fn handle_browser_socket(
    mut socket: WebSocket,
    session_id: String,
    tenant_id: String,
    device_id: String,
    origin: Option<String>,
) {
    // Subscribe BEFORE checking live origin and entering the viewer pool so an
    // origin removal during upgrade cannot slip through (B08).
    let mut closures = super::standing::authority().closures();
    if !super::web_origin::allows_live_origin(origin.as_deref()) {
        let _ = socket
            .send(Message::Close(Some(axum::extract::ws::CloseFrame {
                code: 1008,
                reason: "browser_origin_removed".into(),
            })))
            .await;
        return;
    }
    let Ok(authorized) = browser_socket_session(
        &tenant_id,
        &device_id,
        &session_id,
        crate::standing::Freshness::Cached,
    )
    .await
    else {
        let _ = socket
            .send(super::ws_common::close_policy("browser_session_forbidden"))
            .await;
        return;
    };
    let viewer_count = match gateway().enter_viewer(&session_id) {
        Ok(count) => count,
        Err(_) => {
            let _ = socket
                .send(Message::Text(
                    json!({ "version": 1, "type": "error", "payload": { "code": "browser_viewer_quota_exceeded" } })
                        .to_string()
                        .into(),
                ))
                .await;
            return;
        }
    };
    let mut frames = match gateway().subscribe_frames(&session_id) {
        Ok(receiver) => receiver,
        Err(_) => {
            gateway().leave_viewer(&session_id);
            return;
        }
    };
    let mut events = match gateway().subscribe_events(&session_id) {
        Ok(receiver) => receiver,
        Err(_) => {
            gateway().leave_viewer(&session_id);
            return;
        }
    };
    let connected = json!({
        "version": 1,
        "type": "connected",
        "payload": {
            "sessionId": session_id,
            "lease": gateway().current_lease(&session_id),
            "viewerCount": viewer_count,
            "isOwnerDevice": gateway().is_owner_device(&session_id, &device_id),
            "deviceId": device_id,
        }
    });
    if socket
        .send(Message::Text(connected.to_string().into()))
        .await
        .is_err()
    {
        gateway().leave_viewer(&session_id);
        return;
    }
    // Re-check authorization once a second. Until this existed the browser
    // stream was authorized exactly once, at ticket redemption, and then ran
    // for as long as the client kept it open — so suspending or revoking a
    // device left its live screen share running. Matches the cadence
    // `/ws/terminal` and `/ws/worker` already use.
    let mut authorization = tokio::time::interval(std::time::Duration::from_secs(1));
    authorization.tick().await;
    let mut closures_open = origin.is_some();
    let mut heartbeat = super::ws_common::WsHeartbeat::canonical();
    loop {
        tokio::select! {
            ping = heartbeat.next_tick() => {
                match ping {
                    Ok(frame) => {
                        if socket.send(frame).await.is_err() {
                            break;
                        }
                    }
                    Err(()) => {
                        let _ = socket.send(super::ws_common::close_message(1001, "idle_timeout")).await;
                        break;
                    }
                }
            }
            closure = closures.recv(), if closures_open => {
                if matches!(closure, Err(tokio::sync::broadcast::error::RecvError::Closed)) {
                    closures_open = false;
                } else if super::web_origin::origin_closure_triggered(closure, origin.as_deref()) {
                    let _ = socket
                        .send(super::ws_common::close_policy("browser_origin_removed"))
                        .await;
                    break;
                }
            }
            _ = authorization.tick() => {
                if member_browser_mode() && browser_socket_session(
                    &tenant_id, &device_id, &session_id, crate::standing::Freshness::Cached,
                ).await.is_err() {
                    let _ = socket.send(super::ws_common::close_policy("browser_session_forbidden")).await;
                    break;
                }
                // Expiration also broadcasts a lease change to idle viewers.
                gateway().current_lease(&session_id);
                if !super::web_origin::allows_live_origin(origin.as_deref()) {
                    let _ = socket
                        .send(super::ws_common::close_policy("browser_origin_removed"))
                        .await;
                    break;
                }
                if !super::device_lifecycle::still_authorized(&tenant_id, &device_id) {
                    let reason = super::device_lifecycle::close_reason(&tenant_id, &device_id);
                    let _ = socket
                        .send(super::ws_common::close_policy(reason))
                        .await;
                    break;
                }
            }
            event = events.recv() => {
                if !authorized.scope_active() { break; }
                match event {
                    Ok(payload) => {
                        let outgoing = json!({ "version": 1, "type": "event", "payload": payload });
                        if socket.send(Message::Text(outgoing.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let sync=json!({"version":1,"type":"event","payload":{"kind":"control.changed","lease":gateway().current_lease(&session_id)}});
                        if socket.send(Message::Text(sync.to_string().into())).await.is_err(){break;}
                    },
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            changed = frames.changed() => {
                if changed.is_err() || !authorized.scope_active() { break; }
                let frame = frames.borrow_and_update().clone();
                if let Some(frame) = frame {
                    if socket.send(Message::Binary(frame)).await.is_err() {
                        break;
                    }
                }
            }
            message = socket.recv() => {
                let Some(Ok(message)) = message else { break; };
                heartbeat.note_activity();
                match message {
                    Message::Text(text) => {
                        let Ok(envelope) = serde_json::from_str::<Value>(&text) else { continue; };
                        if envelope.get("version").and_then(Value::as_u64) != Some(1) { continue; }
                        let kind = envelope.get("type").and_then(Value::as_str).unwrap_or_default();
                        if kind == "frame.ack" {
                            // Runtime ACKs happen on the HTTP media pull; avoid sending
                            // redundant JSON acks back over the WebSocket on every frame.
                            continue;
                        }
                        let payload = envelope.get("payload").cloned().unwrap_or(Value::Null);
                        let response: Result<Value, BrowserGatewayError> = match kind {
                            #[cfg(feature = "workspace-runtime-exec")]
                            "control.takeover" | "input" => async {
                                let control = RUNTIME_CONTROL.get().ok_or_else(|| BrowserGatewayError::new(
                                    "browser_disabled","Workspace runtime is unavailable"))?;
                                if member_browser_mode() { reject_client_authority(&payload)?; }
                                let session = browser_socket_session(
                                    &tenant_id, &device_id, &session_id, crate::standing::Freshness::Fresh,
                                ).await?;
                                if kind == "control.takeover" {
                                    control.take_control(session.runtime_id(), &session_id, &device_id).await.map(|lease| json!({"lease":lease}))
                                } else {
                                    let epoch = payload.get("epoch").and_then(Value::as_u64).unwrap_or_default();
                                    control.send_input(session.runtime_id(),&session_id,&device_id,epoch,payload.get("input").cloned().unwrap_or(Value::Null)).await
                                }
                            }.await,
                            _ => Err(BrowserGatewayError::new("browser_message_unknown", "unknown browser message")),
                        };
                        let mut outgoing = match response {
                            Ok(payload) => json!({ "version": 1, "type": "result", "payload": payload }),
                            Err(error) => json!({ "version": 1, "type": "error", "payload": { "code": error.code, "message": error.message } }),
                        };
                        if let Some(id) = payload.get("inputId").and_then(Value::as_u64) { outgoing["payload"]["inputId"] = json!(id); }
                        if socket.send(Message::Text(outgoing.to_string().into())).await.is_err() { break; }
                    }
                    Message::Ping(bytes) => match socket.send(Message::Pong(bytes)).await {
                        Ok(()) => {}
                        Err(_) => break,
                    },
                    Message::Close(_) => break,
                    _ => {}
                }
            }
        }
    }
    gateway().disconnect_human(&session_id, &device_id);
    gateway().leave_viewer(&session_id);
}

/// Scoped multi-tenant browser gateway key replacing workspace-wide singleton URLs
/// and legacy shared secret fallback (ADR-0272 §4.2 #7, A08/A14).
#[derive(Clone, Debug, Hash, Eq, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedBrowserEndpointKey {
    pub org_id: String,
    pub member_id: String,
    pub workspace_id: String,
    pub run_id: String,
    pub session_generation: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserTicketAudience {
    Observe,
    Control,
    AgentTurn,
}

/// Gate multi-tenant browser gateway actions: forbids singleton URL fallback,
/// cross-member/stale-generation endpoints, observe-to-control escalation,
/// and `agent.kill-all`.
pub fn validate_scoped_browser_gateway_call(
    expected: &ScopedBrowserEndpointKey,
    presented: &ScopedBrowserEndpointKey,
    audience: BrowserTicketAudience,
    action: &str,
    using_singleton_fallback: bool,
) -> Result<(), &'static str> {
    if using_singleton_fallback {
        return Err("singleton_browser_endpoint_forbidden_in_multi_tenant");
    }
    if expected != presented {
        return Err("browser_endpoint_scope_mismatch");
    }
    if action == "agent.kill-all" {
        return Err("agent_kill_all_forbidden_in_multi_tenant");
    }
    if audience == BrowserTicketAudience::Observe && action != "frame.read" && action != "status.read" {
        return Err("browser_observe_ticket_cannot_control");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(feature = "workspace-runtime-exec")]
    use cognia_external_agent::workspace_runtime_backend::WorkspaceRuntimeEvents;
    use std::sync::atomic::{AtomicI64, Ordering};
    use std::sync::Barrier;

    #[test]
    fn submission_guard_commands_take_no_agent_lease() {
        // ADR-0239: the host must answer a held submission even while
        // a person holds the page, so none of these may wait for the lease.
        for (command, operation) in [
            (
                "browser_submission_configure",
                "browser.submission.configure",
            ),
            ("browser_submission_drain", "browser.submission.drain"),
            ("browser_submission_resolve", "browser.submission.resolve"),
        ] {
            assert!(is_browser_rpc(command));
            assert_eq!(
                browser_operation(command, &Value::Null).unwrap(),
                (operation, false)
            );
            assert!(!browser_operation_refreshes_pages(command));
        }
    }

    #[test]
    fn browser_rpc_catalog_includes_advanced_control_commands() {
        for (command, operation) in [
            ("browser_recording_control", "browser.recording.control"),
            ("browser_recording_ref", "browser.recording.ref"),
        ] {
            assert!(is_browser_rpc(command));
            // Human recording must not steal or wait for the agent lease.
            assert_eq!(
                browser_operation(command, &Value::Null).unwrap(),
                (operation, false)
            );
        }
        for (command, operation) in [
            ("browser_new_page", "browser.page.create"),
            ("browser_drag", "browser.drag"),
            ("browser_handle_dialog", "browser.dialog.handle"),
        ] {
            assert!(
                is_browser_rpc(command),
                "missing browser RPC command: {command}"
            );
            assert_eq!(
                browser_operation(command, &Value::Null).unwrap(),
                (operation, true)
            );
            assert!(browser_operation_refreshes_pages(command));
        }
        assert_eq!(
            browser_operation("browser_evaluate", &Value::Null).unwrap(),
            ("browser.evaluate", true)
        );
    }

    #[cfg(feature = "workspace-runtime-exec")]
    use std::sync::atomic::AtomicUsize;

    fn fixture() -> (BrowserGateway, Arc<AtomicI64>) {
        let now = Arc::new(AtomicI64::new(1_000));
        let clock = Arc::clone(&now);
        (
            BrowserGateway::with_clock(move || clock.load(Ordering::Relaxed)),
            now,
        )
    }

    #[test]
    fn member_sessions_do_not_reuse_chat_profiles_or_serialize_runtime_coordinates() {
        let (gateway, _) = fixture();
        let input = EnsureBrowserSession {
            tenant_id: "tenant".into(),
            device_id: "device".into(),
            chat_session_id: "chat".into(),
            parent_chat_session_id: None,
            workspace_id: "project".into(),
            backend: BrowserBackend::RemoteChromium,
            profile_id: Some("profile".into()),
        };
        let create = |key: &str| {
            gateway
                .ensure_scoped_session(
                    input.clone(),
                    Some(MemberBrowserScope {
                        partition_key: key.into(),
                        account_id: "private".into(),
                        volume: (1, 1),
                    }),
                )
                .unwrap()
        };
        let a = create("partition-a");
        assert_eq!(a, create("partition-a"));
        assert_ne!(a.id, create("partition-b").id);
        assert!(gateway.profile_in_use("tenant", "partition-a", "profile"));
        assert!(!gateway.profile_in_use("tenant", "project", "profile"));
        let wire = serde_json::to_value(&a).unwrap();
        assert_eq!(wire["workspaceId"], "project");
        assert!(!wire.to_string().contains("partition-a"));
        assert!(!a.scope_active());
        for field in [
            "authority",
            "partitionTicket",
            "expectedRunId",
            "ticketAudience",
            "partitionKey",
            "sessionGeneration",
        ] {
            assert!(reject_client_authority(&json!({(field): "forged"})).is_err());
        }
    }

    #[tokio::test]
    async fn late_frame_subscriber_receives_the_cached_frame() {
        let (gateway, _) = fixture();
        let session = gateway
            .ensure_session(EnsureBrowserSession {
                tenant_id: "account".into(),
                device_id: "device".into(),
                chat_session_id: "chat".into(),
                parent_chat_session_id: None,
                workspace_id: "workspace".into(),
                backend: BrowserBackend::RemoteChromium,
                profile_id: None,
            })
            .unwrap();
        let mut early = gateway.subscribe_frames(&session.id).unwrap();
        assert!(!early.has_changed().unwrap());
        gateway.publish_frame(&session.id, vec![1, 2, 3]).unwrap();
        early.changed().await.unwrap();
        let mut late = gateway.subscribe_frames(&session.id).unwrap();
        tokio::time::timeout(std::time::Duration::from_millis(100), late.changed())
            .await
            .expect("an idle page must replay its current frame to a new viewer")
            .unwrap();
        assert_eq!(late.borrow_and_update().as_deref(), Some(&[1u8, 2, 3][..]));
        assert!(!late.has_changed().unwrap());
        gateway.publish_frame(&session.id, vec![4]).unwrap();
        late.changed().await.unwrap();
        assert_eq!(late.borrow_and_update().as_deref(), Some(&[4u8][..]));
    }

    #[test]
    fn runtime_session_response_reports_applied_grants() {
        let (gateway, _) = fixture();
        let summary = gateway
            .ensure_session(EnsureBrowserSession {
                tenant_id: "account".into(),
                device_id: "device".into(),
                chat_session_id: "chat".into(),
                parent_chat_session_id: None,
                workspace_id: "workspace".into(),
                backend: BrowserBackend::RemoteChromium,
                profile_id: Some("saved-login".into()),
            })
            .unwrap();
        let response = runtime_session_response(
            summary,
            &json!({ "domainGrants": ["original.example.com"] }),
        )
        .unwrap();
        assert_eq!(response["domainGrants"], json!(["original.example.com"]));
        assert_eq!(response["profileId"], "saved-login");
    }

    #[cfg(feature = "workspace-runtime-exec")]
    struct MockRuntimeLocator;

    #[cfg(feature = "workspace-runtime-exec")]
    #[derive(Default)]
    struct EnsureRuntimeClient {
        operations: Mutex<Vec<(String, Value)>>,
        pages: Mutex<Vec<BrowserPageSummary>>,
        downloads: Mutex<Vec<Value>>,
        /// Answers to the next `browser.pages` calls, before `pages`.
        page_errors: Mutex<std::collections::VecDeque<String>>,
        event_batches: Mutex<std::collections::VecDeque<WorkspaceRuntimeEvents>>,
        event_reads: Mutex<Vec<(u64, Option<String>)>>,
        stall_pages: std::sync::atomic::AtomicBool,
        delay_ack: bool,
        ack_started: tokio::sync::Notify,
        fail_stop_once: std::sync::atomic::AtomicBool,
        pages_started: tokio::sync::Notify,
        pages_cancelled: Arc<tokio::sync::Notify>,
        input_forwarded: tokio::sync::Notify,
        stall_input: std::sync::atomic::AtomicBool,
        input_done: tokio::sync::Notify,
        cancel_called: tokio::sync::Notify,
        reject: std::sync::atomic::AtomicBool,
        fail_during_reuse: std::sync::atomic::AtomicBool,
    }

    #[cfg(feature = "workspace-runtime-exec")]
    struct PendingPageRead(Arc<tokio::sync::Notify>);

    #[cfg(feature = "workspace-runtime-exec")]
    impl Drop for PendingPageRead {
        fn drop(&mut self) {
            self.0.notify_one();
        }
    }

    #[cfg(feature = "workspace-runtime-exec")]
    #[async_trait::async_trait]
    impl WorkspaceRuntimeClient for EnsureRuntimeClient {
        async fn control(
            &self,
            _endpoint: &WorkspaceRuntimeEndpoint,
            operation: &str,
            payload: Value,
        ) -> Result<Value, String> {
            self.operations
                .lock()
                .push((operation.to_string(), payload.clone()));
            tokio::task::yield_now().await;
            if operation == "browser.screencast.ack" && self.delay_ack {
                self.ack_started.notify_one();
                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
            }
            if operation == "browser.screencast.stop" {
                if self.fail_stop_once.swap(false, Ordering::SeqCst) {
                    return Err("stop not delivered".into());
                }
                return Ok(json!({"stopped": true}));
            }
            if operation == "browser.session.create" {
                assert_eq!(payload["reuseExisting"], true);
                if self.reject.load(Ordering::SeqCst) {
                    return Err("unavailable".into());
                }
                if self.fail_during_reuse.load(Ordering::SeqCst) {
                    gateway().mark_failed(payload["id"].as_str().unwrap());
                }
                return Ok(
                    json!({ "pages": [], "activePageId": null, "domainGrants": ["original.example.com"] }),
                );
            }
            if operation == "browser.pages" {
                if self.stall_pages.load(Ordering::SeqCst) {
                    let _pending = PendingPageRead(self.pages_cancelled.clone());
                    self.pages_started.notify_one();
                    std::future::pending::<()>().await;
                }
                if let Some(error) = self.page_errors.lock().pop_front() {
                    return Err(error);
                }
                return serde_json::to_value(self.pages.lock().clone())
                    .map_err(|error| error.to_string());
            }
            if operation == "browser.downloads" {
                return Ok(Value::Array(self.downloads.lock().clone()));
            }
            if operation == "browser.input" {
                self.input_forwarded.notify_one();
                if self.stall_input.load(Ordering::SeqCst) {
                    self.input_done.notified().await;
                }
            }
            if operation == "browser.cancel" {
                self.cancel_called.notify_one();
            }
            Ok(Value::Null)
        }
        async fn events(
            &self,
            _endpoint: &WorkspaceRuntimeEndpoint,
            after: u64,
            session_id: Option<&str>,
        ) -> Result<WorkspaceRuntimeEvents, String> {
            self.event_reads
                .lock()
                .push((after, session_id.map(str::to_owned)));
            Ok(self.event_batches.lock().pop_front().unwrap_or_else(|| {
                WorkspaceRuntimeEvents::without_cursor(after, Vec::new())
            }))
        }
        async fn media(
            &self,
            _endpoint: &WorkspaceRuntimeEndpoint,
            _session_id: &str,
            _after: u64,
        ) -> Result<Option<(u64, Vec<u8>)>, String> {
            if self.delay_ack && _after < 2 {
                if _after == 1 {
                    self.ack_started.notified().await;
                }
                return Ok(Some((_after + 1, vec![(_after + 1) as u8])));
            }
            Ok(None)
        }
    }

    #[cfg(feature = "workspace-runtime-exec")]
    async fn start_media_test(client: Arc<EnsureRuntimeClient>) -> (String, String) {
        let id = uuid::Uuid::new_v4().to_string();
        let session = gateway()
            .ensure_session(EnsureBrowserSession {
                tenant_id: id.clone(),
                device_id: id.clone(),
                chat_session_id: id.clone(),
                parent_chat_session_id: None,
                workspace_id: id.clone(),
                backend: BrowserBackend::RemoteChromium,
                profile_id: None,
            })
            .unwrap();
        let control = WorkspaceRuntimeBrowserControl {
            locator: Arc::new(MockRuntimeLocator),
            client,
            endpoints: Mutex::new(HashMap::new()),
        };
        control
            .start_streams(id.clone(), session.id.clone())
            .await
            .unwrap();
        (id, session.id)
    }

    #[cfg(feature = "workspace-runtime-exec")]
    #[tokio::test(start_paused = true)]
    async fn ready_frame_is_published_while_the_previous_ack_is_outstanding() {
        let (owner, session) = start_media_test(Arc::new(EnsureRuntimeClient {
            delay_ack: true,
            ..Default::default()
        }))
        .await;
        let mut frames = gateway().subscribe_frames(&session).unwrap();
        tokio::time::timeout(std::time::Duration::from_millis(100), async {
            loop {
                frames.changed().await.unwrap();
                if frames.borrow_and_update().as_deref() == Some(&[2u8][..]) {
                    break;
                }
            }
        })
        .await
        .expect("a ready second frame must not wait for the 150ms ACK response");
        gateway().close_session(&owner, &owner, &session).unwrap();
    }

    #[cfg(feature = "workspace-runtime-exec")]
    #[tokio::test(start_paused = true)]
    async fn idle_capture_stops_its_own_stream_and_resumes_with_a_fresh_id() {
        let client = Arc::new(EnsureRuntimeClient::default());
        client.fail_stop_once.store(true, Ordering::SeqCst);
        let (owner, session) = start_media_test(client.clone()).await;
        let casts = || {
            client
                .operations
                .lock()
                .iter()
                .filter(|(op, _)| {
                    op == "browser.screencast.start" || op == "browser.screencast.stop"
                })
                .cloned()
                .collect::<Vec<_>>()
        };
        tokio::time::sleep(NO_VIEWER_INITIAL_GRACE + std::time::Duration::from_secs(3)).await;
        let ops = casts();
        let stream = ops[0].1["streamId"]
            .as_str()
            .expect("start names the stream");
        assert!(!stream.is_empty());
        assert_eq!(ops.len(), 3, "retry the failed stop before sleeping");
        for (op, args) in &ops[1..] {
            assert_eq!(op, "browser.screencast.stop");
            assert_eq!(args["streamId"], stream);
        }
        gateway().enter_viewer(&session).unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let resumed = casts();
        assert_eq!(resumed[3].0, "browser.screencast.start");
        let next = resumed[3].1["streamId"].as_str().unwrap();
        assert_ne!(next, stream);
        gateway().leave_viewer(&session);
        tokio::time::sleep(NO_VIEWER_GRACE_AFTER_DISCONNECT + std::time::Duration::from_secs(1))
            .await;
        assert_eq!(casts()[4].1["streamId"], next);
        gateway().close_session(&owner, &owner, &session).unwrap();
    }

    #[cfg(feature = "workspace-runtime-exec")]
    #[tokio::test]
    async fn takeover_waits_for_old_input_and_fences_queued_input_and_toolbar_actions() {
        let unique = uuid::Uuid::new_v4().to_string();
        let session = gateway()
            .ensure_session(EnsureBrowserSession {
                tenant_id: unique.clone(),
                device_id: unique.clone(),
                chat_session_id: unique.clone(),
                workspace_id: unique.clone(),
                parent_chat_session_id: None,
                profile_id: None,
                backend: BrowserBackend::RemoteChromium,
            })
            .unwrap();
        let client = Arc::new(EnsureRuntimeClient::default());
        let control = WorkspaceRuntimeBrowserControl {
            locator: Arc::new(MockRuntimeLocator),
            client: client.clone(),
            endpoints: Mutex::new(HashMap::new()),
        };
        let id = &session.id;
        gateway().set_ready(id, vec![], None).unwrap();
        let old = gateway().takeover(id, "first").unwrap();
        client.stall_input.store(true, Ordering::SeqCst);
        let delayed = control.send_input(
            &unique,
            id,
            "first",
            old.epoch,
            json!({"kind":"mouse","payload":{"type":"mousePressed"}}),
        );
        let queued = control.send_input(
            &unique,
            id,
            "first",
            old.epoch,
            json!({"kind":"mouse","payload":{"type":"mouseReleased"}}),
        );
        let takeover = control.take_control(&unique, id, &unique);
        let release = async {
            client.input_forwarded.notified().await;
            client.cancel_called.notified().await;
            tokio::task::yield_now().await;
            let pending = gateway().current_lease(id).unwrap();
            assert_eq!(pending.controller.kind, "pending");
            assert!(!gateway().validate_input(id, pending.epoch, &unique));
            client.input_done.notify_one();
        };
        let (first, late, new, ()) =
            tokio::time::timeout(std::time::Duration::from_secs(3), async {
                tokio::join!(biased; delayed,queued,takeover,release)
            })
            .await
            .unwrap();
        first.unwrap();
        assert_eq!(late.unwrap_err().code, "browser_stale_lease");
        let human = new.unwrap();
        assert_eq!(
            client
                .operations
                .lock()
                .iter()
                .filter(|(op, _)| op == "browser.input")
                .count(),
            1
        );
        let rpc =
            |name, args| dispatch_workspace_browser_rpc(&control, name, args, &unique, &unique);
        for (name, operation) in [
            ("browser_navigate", "browser.navigate"),
            ("browser_switch_page", "browser.page.activate"),
            ("browser_set_zoom", "browser.set-zoom"),
            ("browser_handle_dialog", "browser.dialog.handle"),
        ] {
            let args = json!({"browserSessionId":id,"humanEpoch":human.epoch});
            rpc(name, args).await.unwrap();
            assert!(client
                .operations
                .lock()
                .iter()
                .any(|(op, args)| op == operation && args["controlEpoch"] == human.epoch));
        }
        assert_eq!(
            rpc("browser_navigate", json!({"browserSessionId":id}))
                .await
                .unwrap_err()
                .code,
            "browser_control_held_by_human"
        );
        for (name, operation) in [
            ("browser_selection_for_ref", "browser.selection.for-ref"),
            ("browser_download_save", "browser.download.save"),
            ("browser_download_delete", "browser.download.delete"),
        ] {
            rpc(
                name,
                json!({"browserSessionId":id,"ref":"e1","downloadId":"d1","targetPath":"doc.pdf"}),
            )
            .await
            .unwrap();
            assert!(client
                .operations
                .lock()
                .iter()
                .any(|(op, args)| op == operation && args["sessionId"] == *id));
        }
        gateway().close_session(&unique, &unique, id).unwrap();
    }

    #[cfg(feature = "workspace-runtime-exec")]
    #[tokio::test]
    async fn stalled_page_refresh_does_not_block_input_or_session_shutdown() {
        let unique = uuid::Uuid::new_v4().to_string();
        let session = gateway()
            .ensure_session(EnsureBrowserSession {
                tenant_id: unique.clone(),
                device_id: unique.clone(),
                chat_session_id: unique.clone(),
                parent_chat_session_id: None,
                workspace_id: unique.clone(),
                backend: BrowserBackend::RemoteChromium,
                profile_id: None,
            })
            .unwrap();
        let client = Arc::new(EnsureRuntimeClient::default());
        client.stall_pages.store(true, Ordering::SeqCst);
        let control = WorkspaceRuntimeBrowserControl {
            locator: Arc::new(MockRuntimeLocator),
            client: client.clone(),
            endpoints: Mutex::new(HashMap::new()),
        };
        control
            .ensure_runtime_session(session.clone(), &unique, &unique, vec![], None)
            .await
            .unwrap();
        tokio::time::timeout(
            std::time::Duration::from_secs(1),
            client.pages_started.notified(),
        )
        .await
        .unwrap();
        let human = control
            .take_control(&unique, &session.id, &unique)
            .await
            .unwrap();
        control
            .send_input(
                &unique,
                &session.id,
                &unique,
                human.epoch,
                json!({ "kind": "mouse", "payload": { "type": "mousePressed" } }),
            )
            .await
            .unwrap();
        assert!(client
            .operations
            .lock()
            .iter()
            .any(|(op, payload)| op == "browser.cancel" && payload["controlEpoch"] == human.epoch));
        assert!(client
            .operations
            .lock()
            .iter()
            .any(|(op, payload)| op == "browser.input" && payload["controlEpoch"] == human.epoch));
        let forwarded = tokio::time::timeout(
            std::time::Duration::from_millis(200),
            client.input_forwarded.notified(),
        )
        .await;
        gateway().mark_failed(&session.id);
        let cancelled = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            client.pages_cancelled.notified(),
        )
        .await;
        gateway()
            .close_session(&unique, &unique, &session.id)
            .unwrap();
        assert!(
            forwarded.is_ok(),
            "metadata reads must not block human input"
        );
        assert!(
            cancelled.is_ok(),
            "session failure must cancel pending metadata reads"
        );
    }

    #[cfg(feature = "workspace-runtime-exec")]
    #[tokio::test]
    async fn streamed_navigation_refreshes_pages_without_a_browser_rpc() {
        let unique = uuid::Uuid::new_v4().to_string();
        let session = gateway()
            .ensure_session(EnsureBrowserSession {
                tenant_id: unique.clone(),
                device_id: unique.clone(),
                chat_session_id: unique.clone(),
                parent_chat_session_id: None,
                workspace_id: unique.clone(),
                backend: BrowserBackend::RemoteChromium,
                profile_id: None,
            })
            .unwrap();
        let client = Arc::new(EnsureRuntimeClient::default());
        let control = WorkspaceRuntimeBrowserControl {
            locator: Arc::new(MockRuntimeLocator),
            client: client.clone(),
            endpoints: Mutex::new(HashMap::new()),
        };
        control
            .ensure_runtime_session(session.clone(), &unique, &unique, vec![], None)
            .await
            .unwrap();
        let mut events = gateway().subscribe_events(&session.id).unwrap();
        *client.pages.lock() = vec![BrowserPageSummary {
            id: "page".into(),
            url: "https://example.com/dashboard".into(),
            title: "Dashboard".into(),
            active: true,
            dialog: None,
        }];
        let changed = tokio::time::timeout(std::time::Duration::from_secs(1), events.recv()).await;
        let unchanged =
            tokio::time::timeout(std::time::Duration::from_millis(600), events.recv()).await;
        gateway()
            .close_session(&unique, &unique, &session.id)
            .unwrap();
        let event = changed
            .expect("streamed navigation must publish its pages")
            .unwrap();
        assert_eq!(event["kind"], "pages.changed");
        assert_eq!(event["pages"][0]["url"], "https://example.com/dashboard");
        assert_eq!(event["activePageId"], "page");
        assert!(
            unchanged.is_err(),
            "unchanged pages must not be broadcast repeatedly"
        );
    }

    #[cfg(feature = "workspace-runtime-exec")]
    fn lost_events(cursor: u64) -> WorkspaceRuntimeEvents {
        WorkspaceRuntimeEvents {
            events: serde_json::from_value(json!([
                { "sequence": cursor, "type": "pages.changed", "sessionId": "other", "pages": [] }
            ]))
            .unwrap(),
            cursor,
            gap: true,
        }
    }

    #[cfg(feature = "workspace-runtime-exec")]
    #[tokio::test(start_paused = true)]
    async fn a_gap_in_the_events_is_filled_from_the_sessions_present_state() {
        let client = Arc::new(EnsureRuntimeClient::default());
        *client.pages.lock() = vec![BrowserPageSummary {
            id: "page".into(),
            url: "https://example.com/".into(),
            title: "Example".into(),
            active: true,
            dialog: Some(json!({ "type": "confirm", "message": "Leave?" })),
        }];
        *client.downloads.lock() = vec![json!({ "id": "d1", "state": "quarantined" })];
        // The first read of the present state fails: nothing was read, so the
        // same cursor has to be asked again.
        client.page_errors.lock().push_back("unavailable".into());
        client
            .event_batches
            .lock()
            .extend([lost_events(900), lost_events(901)]);
        let unique = uuid::Uuid::new_v4().to_string();
        let session = gateway()
            .ensure_session(EnsureBrowserSession {
                tenant_id: unique.clone(),
                device_id: unique.clone(),
                chat_session_id: unique.clone(),
                parent_chat_session_id: None,
                workspace_id: unique.clone(),
                backend: BrowserBackend::RemoteChromium,
                profile_id: None,
            })
            .unwrap();
        let mut events = gateway().subscribe_events(&session.id).unwrap();
        let control = WorkspaceRuntimeBrowserControl {
            locator: Arc::new(MockRuntimeLocator),
            client: client.clone(),
            endpoints: Mutex::new(HashMap::new()),
        };
        control
            .start_streams(unique.clone(), session.id.clone())
            .await
            .unwrap();
        let mut seen = Vec::new();
        while seen.len() < 3 {
            seen.push(events.recv().await.unwrap());
        }
        let reads = loop {
            let reads = client.event_reads.lock().clone();
            if reads.len() >= 3 {
                break reads;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        };
        gateway()
            .close_session(&unique, &unique, &session.id)
            .unwrap();
        assert_eq!(seen[0]["kind"], "pages.changed");
        assert_eq!(seen[0]["pages"][0]["url"], "https://example.com/");
        assert_eq!(seen[1]["kind"], "dialog.opened");
        assert_eq!(seen[1]["pageId"], "page");
        assert_eq!(seen[1]["dialog"]["message"], "Leave?");
        assert_eq!(seen[2]["kind"], "download.updated");
        assert_eq!(seen[2]["download"]["id"], "d1");
        let cursors: Vec<u64> = reads.iter().map(|(after, _)| *after).collect();
        assert_eq!(cursors[..3], [0, 0, 901]);
        assert!(reads.iter().all(|(_, scope)| scope.as_deref() == Some(&session.id)));
    }

    #[cfg(feature = "workspace-runtime-exec")]
    #[tokio::test(start_paused = true)]
    async fn a_session_whose_close_was_lost_is_reported_failed() {
        let client = Arc::new(EnsureRuntimeClient::default());
        client.page_errors.lock().extend(std::iter::repeat_n(
            "runtime_code=browser_session_not_found; control browser.pages failed (400)".into(),
            50,
        ));
        client.event_batches.lock().push_back(lost_events(900));
        let (owner, session) = start_media_test(client.clone()).await;
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while gateway()
                .session_for_account(&owner, &session)
                .is_ok_and(|summary| summary.state != "failed")
            {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the lost close must still end the session");
        gateway().close_session(&owner, &owner, &session).unwrap();
    }

    #[test]
    fn a_stopping_runtime_and_a_failing_one_answer_differently_from_bad_input() {
        let answer = |code: &str| {
            let (status, axum::Json(error)) = BrowserGatewayError::new(code, "x").into_rpc();
            assert_eq!(error.code, code);
            (status.as_u16(), error.retryable)
        };
        assert_eq!(answer("runtime_draining"), (503, true));
        assert_eq!(answer("browser_runtime_shutting_down"), (503, true));
        assert_eq!(answer("browser_runtime_unhealthy"), (503, false));
        assert_eq!(answer("runtime_error"), (500, false));
        assert_eq!(answer("browser_runtime_error"), (500, false));
        assert_eq!(answer("runtime_protocol_error"), (500, false));
        assert_eq!(answer("browser_session_quota_exceeded"), (429, false));
        assert_eq!(answer("browser_session_not_found"), (404, false));
        assert_eq!(answer("browser_control_held_by_human"), (403, false));
        assert_eq!(answer("browser_option_invalid"), (400, false));
    }

    #[cfg(feature = "workspace-runtime-exec")]
    #[tokio::test]
    async fn concurrent_runtime_ensures_start_one_stream_and_never_revive_failed_sessions() {
        let unique = uuid::Uuid::new_v4().to_string();
        let tenant = format!("ensure-account-{unique}");
        let device = format!("ensure-device-{unique}");
        let session = gateway()
            .ensure_session(EnsureBrowserSession {
                tenant_id: tenant.clone(),
                device_id: device.clone(),
                chat_session_id: unique.clone(),
                parent_chat_session_id: None,
                workspace_id: unique.clone(),
                backend: BrowserBackend::RemoteChromium,
                profile_id: Some("saved-login".into()),
            })
            .unwrap();
        let client = Arc::new(EnsureRuntimeClient::default());
        let control = WorkspaceRuntimeBrowserControl {
            locator: Arc::new(MockRuntimeLocator),
            client: client.clone(),
            endpoints: Mutex::new(HashMap::new()),
        };
        let (first, second) = tokio::join!(
            control.ensure_runtime_session(
                session.clone(),
                &tenant,
                &device,
                vec!["original.example.com"],
                None,
            ),
            control.ensure_runtime_session(
                session.clone(),
                &tenant,
                &device,
                vec!["new.example.com"],
                None,
            ),
        );
        assert_eq!(first.unwrap()["id"], second.unwrap()["id"]);
        assert_eq!(
            client
                .operations
                .lock()
                .iter()
                .filter(|(name, _)| name == "browser.screencast.start")
                .count(),
            1
        );
        client.reject.store(true, Ordering::SeqCst);
        assert!(control
            .ensure_runtime_session(session.clone(), &tenant, &device, vec![], None)
            .await
            .is_err());
        assert_eq!(
            gateway()
                .session_for_account(&tenant, &session.id)
                .unwrap()
                .state,
            "ready"
        );
        client.reject.store(false, Ordering::SeqCst);
        client.fail_during_reuse.store(true, Ordering::SeqCst);
        assert_eq!(
            control
                .ensure_runtime_session(session.clone(), &tenant, &device, vec![], None)
                .await
                .unwrap_err()
                .code,
            "browser_session_not_ready"
        );
        assert_eq!(
            gateway()
                .session_for_account(&tenant, &session.id)
                .unwrap()
                .state,
            "failed"
        );
        gateway()
            .close_session(&tenant, &device, &session.id)
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while Arc::strong_count(&client) != 2 {
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("stream pumps terminate after failure");
    }

    #[cfg(feature = "workspace-runtime-exec")]
    #[async_trait::async_trait]
    impl WorkspaceRuntimeLocator for MockRuntimeLocator {
        async fn locate(&self, workspace_id: &str) -> Result<WorkspaceRuntimeEndpoint, String> {
            Ok(WorkspaceRuntimeEndpoint {
                partition_key: None,
                base_url: format!("http://runtime/{workspace_id}"),
                secret: "test-secret".into(),
            })
        }
    }

    #[cfg(feature = "workspace-runtime-exec")]
    #[derive(Default)]
    struct MockRuntimeClient {
        media_calls: AtomicUsize,
        operations: Mutex<Vec<String>>,
        lost_acks: AtomicUsize,
        static_page: bool,
    }

    #[cfg(feature = "workspace-runtime-exec")]
    #[async_trait::async_trait]
    impl WorkspaceRuntimeClient for MockRuntimeClient {
        async fn control(
            &self,
            _endpoint: &WorkspaceRuntimeEndpoint,
            operation: &str,
            _payload: Value,
        ) -> Result<Value, String> {
            self.operations.lock().push(operation.to_string());
            if operation == "browser.screencast.ack"
                && self.lost_acks.fetch_add(1, Ordering::SeqCst)
                    < if self.static_page { 6 } else { 3 }
            {
                return Err("ACK did not arrive".to_owned());
            }
            Ok(Value::Null)
        }

        async fn events(
            &self,
            _endpoint: &WorkspaceRuntimeEndpoint,
            after: u64,
            _session_id: Option<&str>,
        ) -> Result<WorkspaceRuntimeEvents, String> {
            Ok(WorkspaceRuntimeEvents::without_cursor(after, Vec::new()))
        }

        async fn media(
            &self,
            _endpoint: &WorkspaceRuntimeEndpoint,
            _session_id: &str,
            _after: u64,
        ) -> Result<Option<(u64, Vec<u8>)>, String> {
            match self.media_calls.fetch_add(1, Ordering::SeqCst) {
                0 => Ok(Some((1, vec![1, 2, 3]))),
                1 if self.static_page => Ok(None),
                // Polls now progress independently of acknowledgements. The
                // producer releases its next frame only after the ACK arrives.
                _ if self.static_page
                    && _after == 1
                    && self.lost_acks.load(Ordering::SeqCst) >= 7 =>
                {
                    Ok(Some((2, vec![4, 5, 6])))
                }
                _ if self.static_page => Ok(None),
                _ if self.lost_acks.load(Ordering::SeqCst) < 4 => Ok(None),
                _ => Err("stream failed".into()),
            }
        }
    }

    #[cfg(feature = "workspace-runtime-exec")]
    #[tokio::test]
    async fn empty_poll_keeps_a_lost_ack_and_late_subscriber_gets_the_next_frame() {
        let unique = uuid::Uuid::new_v4().to_string();
        let session = gateway()
            .ensure_session(EnsureBrowserSession {
                tenant_id: unique.clone(),
                device_id: unique.clone(),
                chat_session_id: unique.clone(),
                parent_chat_session_id: None,
                workspace_id: unique.clone(),
                backend: BrowserBackend::RemoteChromium,
                profile_id: None,
            })
            .unwrap();
        let client = Arc::new(MockRuntimeClient {
            static_page: true,
            ..Default::default()
        });
        let control = WorkspaceRuntimeBrowserControl {
            locator: Arc::new(MockRuntimeLocator),
            client: client.clone(),
            endpoints: Mutex::new(HashMap::new()),
        };
        let mut frames = gateway().subscribe_frames(&session.id).unwrap();
        control
            .start_streams(unique.clone(), session.id.clone())
            .await
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            frames.changed().await.unwrap();
            assert_eq!(
                frames.borrow_and_update().as_deref(),
                Some(&[1u8, 2, 3][..])
            );
            frames.changed().await.unwrap();
            assert_eq!(
                frames.borrow_and_update().as_deref(),
                Some(&[4u8, 5, 6][..])
            );
        })
        .await
        .unwrap();
        let late = gateway().subscribe_frames(&session.id).unwrap();
        assert_eq!(late.borrow().as_deref(), Some(&[4u8, 5, 6][..]));
        assert!(client.lost_acks.load(Ordering::SeqCst) >= 7);
        gateway()
            .close_session(&unique, &unique, &session.id)
            .unwrap();
    }

    #[cfg(feature = "workspace-runtime-exec")]
    #[tokio::test]
    async fn workspace_runtime_stream_failure_marks_failed_and_stops_pumps() {
        let unique = uuid::Uuid::new_v4().to_string();
        let session = gateway()
            .ensure_session(EnsureBrowserSession {
                tenant_id: format!("acct-{unique}"),
                device_id: format!("device-{unique}"),
                chat_session_id: format!("chat-{unique}"),
                parent_chat_session_id: None,
                workspace_id: format!("workspace-{unique}"),
                backend: BrowserBackend::RemoteChromium,
                profile_id: None,
            })
            .expect("seed global browser session");
        let mut frames = gateway()
            .subscribe_frames(&session.id)
            .expect("subscribe before stream starts");
        let client = Arc::new(MockRuntimeClient::default());
        let control = WorkspaceRuntimeBrowserControl {
            locator: Arc::new(MockRuntimeLocator),
            client: client.clone(),
            endpoints: Mutex::new(HashMap::new()),
        };

        control
            .start_streams(session.workspace_id.clone(), session.id.clone())
            .await
            .expect("start mocked streams");
        tokio::time::timeout(std::time::Duration::from_secs(2), frames.changed())
            .await
            .expect("frame timeout")
            .expect("frame channel");
        assert_eq!(frames.borrow().as_deref(), Some(&[1u8, 2, 3][..]));

        tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                let failed = gateway()
                    .session_for_account(&format!("acct-{unique}"), &session.id)
                    .is_ok_and(|summary| summary.state == "failed");
                if failed && Arc::strong_count(&client) == 2 {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        })
        .await
        .expect("media and input pumps must terminate after failure");
        let operations = client.operations.lock().clone();
        assert!(operations.contains(&"browser.screencast.start".to_string()));
        assert!(operations.contains(&"browser.screencast.ack".to_string()));
        assert!(operations.contains(&"browser.session.close".to_string()));
        assert_eq!(client.lost_acks.load(Ordering::SeqCst), 4);
    }

    #[test]
    fn concurrent_session_creation_atomically_enforces_workspace_quota() {
        let (gateway, _) = fixture();
        let gateway = Arc::new(gateway);
        let barrier = Arc::new(Barrier::new(12));
        let handles = (0..12)
            .map(|index| {
                let gateway = Arc::clone(&gateway);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    gateway.ensure_session(EnsureBrowserSession {
                        tenant_id: "acct-1".into(),
                        device_id: format!("device-{index}"),
                        chat_session_id: format!("chat-{index}"),
                        parent_chat_session_id: None,
                        workspace_id: "workspace-1".into(),
                        backend: BrowserBackend::RemoteChromium,
                        profile_id: None,
                    })
                })
            })
            .collect::<Vec<_>>();
        let results = handles
            .into_iter()
            .map(|handle| handle.join().expect("worker"))
            .collect::<Vec<_>>();

        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 3);
        assert!(results
            .iter()
            .filter_map(|result| result.as_ref().err())
            .all(|error| error.code == "browser_session_quota_exceeded"));
        assert_eq!(gateway.sessions.lock().len(), 3);
    }

    // A persistent profile's data is erased on the runtime; the gateway must
    // refuse while one of the account's live sessions has that profile open,
    // and only for that account and workspace.
    #[test]
    fn profile_in_use_tracks_the_owning_session_only() {
        let (gateway, _) = fixture();
        assert!(!gateway.profile_in_use("acct-1", "workspace-1", "profile-1"));
        let summary = gateway
            .ensure_session(EnsureBrowserSession {
                tenant_id: "acct-1".into(),
                device_id: "device-1".into(),
                chat_session_id: "chat-1".into(),
                parent_chat_session_id: None,
                workspace_id: "workspace-1".into(),
                backend: BrowserBackend::RemoteChromium,
                profile_id: Some("profile-1".into()),
            })
            .expect("session");
        assert!(gateway.profile_in_use("acct-1", "workspace-1", "profile-1"));
        assert!(!gateway.profile_in_use("acct-2", "workspace-1", "profile-1"));
        assert!(!gateway.profile_in_use("acct-1", "workspace-2", "profile-1"));
        assert!(!gateway.profile_in_use("acct-1", "workspace-1", "profile-2"));

        gateway
            .close_session("acct-1", "device-1", &summary.id)
            .expect("close");
        assert!(!gateway.profile_in_use("acct-1", "workspace-1", "profile-1"));
    }

    #[test]
    fn profile_delete_is_a_browser_rpc() {
        assert!(is_browser_rpc("browser_profile_delete"));
    }

    #[test]
    fn concurrent_same_chat_and_profile_creation_reuses_or_rejects_atomically() {
        let (gateway, _) = fixture();
        let gateway = Arc::new(gateway);
        let barrier = Arc::new(Barrier::new(8));
        let handles = (0..8)
            .map(|_| {
                let gateway = Arc::clone(&gateway);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    gateway.ensure_session(EnsureBrowserSession {
                        tenant_id: "acct-1".into(),
                        device_id: "device-shared".into(),
                        chat_session_id: "chat-shared".into(),
                        parent_chat_session_id: None,
                        workspace_id: "workspace-1".into(),
                        backend: BrowserBackend::RemoteChromium,
                        profile_id: Some("profile-1".into()),
                    })
                })
            })
            .collect::<Vec<_>>();
        let session_ids = handles
            .into_iter()
            .map(|handle| handle.join().expect("worker").expect("reused session").id)
            .collect::<std::collections::HashSet<_>>();

        assert_eq!(session_ids.len(), 1);
        assert_eq!(gateway.sessions.lock().len(), 1);
        assert_eq!(gateway.profile_owners.lock().len(), 1);
    }

    #[test]
    fn browser_session_is_bound_to_its_creating_principal() {
        let (gateway, _) = fixture();
        let session = gateway
            .ensure_session(EnsureBrowserSession {
                tenant_id: "acct-1".into(),
                device_id: "device-1".into(),
                chat_session_id: "chat-1".into(),
                parent_chat_session_id: None,
                workspace_id: "workspace-1".into(),
                backend: BrowserBackend::RemoteChromium,
                profile_id: None,
            })
            .expect("session");
        assert!(gateway
            .session_for_principal("acct-1", "device-1", &session.id)
            .is_ok());
        assert_eq!(
            gateway
                .session_for_principal("acct-2", "device-1", &session.id)
                .unwrap_err()
                .code,
            "browser_session_forbidden"
        );
        assert_eq!(
            gateway
                .session_for_principal("acct-1", "device-2", &session.id)
                .unwrap_err()
                .code,
            "browser_session_forbidden"
        );
    }

    #[test]
    fn active_session_cannot_be_reused_by_another_device() {
        let (gateway, _) = fixture();
        let session = gateway
            .ensure_session(EnsureBrowserSession {
                tenant_id: "acct-1".into(),
                device_id: "device-1".into(),
                chat_session_id: "chat-1".into(),
                parent_chat_session_id: None,
                workspace_id: "workspace-1".into(),
                backend: BrowserBackend::RemoteChromium,
                profile_id: None,
            })
            .unwrap();
        let reused = gateway.ensure_session(EnsureBrowserSession {
            tenant_id: "acct-1".into(),
            device_id: "device-2".into(),
            chat_session_id: "chat-1".into(),
            parent_chat_session_id: None,
            workspace_id: "workspace-1".into(),
            backend: BrowserBackend::RemoteChromium,
            profile_id: None,
        });

        assert_eq!(reused.unwrap_err().code, "browser_session_forbidden");
        assert_eq!(
            gateway
                .session_for_principal("acct-1", "device-1", &session.id)
                .unwrap()
                .id,
            session.id
        );
    }

    #[test]
    fn human_takeover_preempts_agent_and_stale_epochs_are_rejected() {
        let (gateway, now) = fixture();
        let session = gateway
            .ensure_session(EnsureBrowserSession {
                tenant_id: "acct-1".into(),
                device_id: "device-1".into(),
                chat_session_id: "chat-1".into(),
                parent_chat_session_id: None,
                workspace_id: "workspace-1".into(),
                backend: BrowserBackend::RemoteChromium,
                profile_id: None,
            })
            .unwrap();
        let mut events = gateway.subscribe_events(&session.id).unwrap();
        let agent = gateway.acquire_agent_lease(&session.id, "agent-1").unwrap();
        assert_eq!(events.try_recv().unwrap()["kind"], "control.changed");
        let human = gateway.takeover(&session.id, "device-1").unwrap();
        assert!(human.epoch > agent.epoch);
        let control_event = events.try_recv().unwrap();
        assert_eq!(control_event["kind"], "control.changed");
        assert_eq!(control_event["lease"]["epoch"], human.epoch);
        assert!(!gateway.validate_input(&session.id, agent.epoch, "agent-1"));
        assert!(gateway.validate_input(&session.id, human.epoch, "device-1"));

        now.store(31_001, Ordering::Relaxed);
        assert!(!gateway.validate_input(&session.id, human.epoch, "device-1"));
    }

    #[test]
    fn parent_chat_reuses_binding_and_workspace_quota_is_enforced() {
        let (gateway, _) = fixture();
        let base = EnsureBrowserSession {
            tenant_id: "acct-1".into(),
            device_id: "device-1".into(),
            chat_session_id: "chat-parent".into(),
            parent_chat_session_id: None,
            workspace_id: "workspace-1".into(),
            backend: BrowserBackend::RemoteChromium,
            profile_id: None,
        };
        let parent = gateway.ensure_session(base.clone()).unwrap();
        let child = gateway
            .ensure_session(EnsureBrowserSession {
                chat_session_id: "chat-child".into(),
                parent_chat_session_id: Some("chat-parent".into()),
                ..base.clone()
            })
            .unwrap();
        assert_eq!(child.id, parent.id);

        for chat in ["chat-2", "chat-3"] {
            gateway
                .ensure_session(EnsureBrowserSession {
                    chat_session_id: chat.into(),
                    ..base.clone()
                })
                .unwrap();
        }
        assert_eq!(
            gateway
                .ensure_session(EnsureBrowserSession {
                    chat_session_id: "chat-4".into(),
                    ..base
                })
                .unwrap_err()
                .code,
            "browser_session_quota_exceeded"
        );
    }

    #[test]
    fn runtime_failure_releases_profile_and_parent_binding() {
        let (gateway, _) = fixture();
        let input = EnsureBrowserSession {
            tenant_id: "acct-1".into(),
            device_id: "device-1".into(),
            chat_session_id: "chat-1".into(),
            parent_chat_session_id: None,
            workspace_id: "workspace-1".into(),
            backend: BrowserBackend::RemoteChromium,
            profile_id: Some("qa-login".into()),
        };
        let failed = gateway.ensure_session(input.clone()).unwrap();
        gateway.mark_failed(&failed.id);

        let replacement = gateway.ensure_session(input).unwrap();
        assert_ne!(replacement.id, failed.id);
    }

    #[test]
    fn session_activity_renews_idle_ttl_but_never_exceeds_max_lifetime() {
        let (gateway, now) = fixture();
        let session = gateway
            .ensure_session(EnsureBrowserSession {
                tenant_id: "acct-1".into(),
                device_id: "device-1".into(),
                chat_session_id: "chat-1".into(),
                parent_chat_session_id: None,
                workspace_id: "workspace-1".into(),
                backend: BrowserBackend::RemoteChromium,
                profile_id: Some("profile-1".into()),
            })
            .unwrap();

        now.store(1_700_000, Ordering::Relaxed);
        gateway.touch_session(&session.id);
        now.store(1_801_001, Ordering::Relaxed);
        assert!(gateway.drain_expired().is_empty());

        now.store(28_801_001, Ordering::Relaxed);
        let expired = gateway.drain_expired();
        assert_eq!(expired.len(), 1);
        assert_eq!(expired[0].id, session.id);

        let replacement = gateway
            .ensure_session(EnsureBrowserSession {
                tenant_id: "acct-1".into(),
                device_id: "device-1".into(),
                chat_session_id: "chat-1".into(),
                parent_chat_session_id: None,
                workspace_id: "workspace-1".into(),
                backend: BrowserBackend::RemoteChromium,
                profile_id: Some("profile-1".into()),
            })
            .unwrap();
        assert_ne!(replacement.id, session.id);
    }

    #[tokio::test]
    async fn runtime_status_never_claims_health_without_a_live_probe() {
        let status = browser_runtime_status(Some("workspace-status-test")).await;
        assert_eq!(status.compiled, cfg!(feature = "workspace-runtime-exec"));
        assert!(!status.healthy);
        assert_eq!(
            status.workspace_id.as_deref(),
            Some("workspace-status-test")
        );
        assert!(status.reason.is_some());
    }

    #[test]
    fn parses_media_frame_header_sequence_and_rejects_invalid_headers() {
        // Real protocol.mjs 24-byte header: [version=1, codec=1|2|3, headerBytes=24, seq...]
        for codec in [1u8, 2u8, 3u8] {
            let mut proto_frame = vec![0u8; 32];
            proto_frame[0] = 1;
            proto_frame[1] = codec;
            proto_frame[2..4].copy_from_slice(&24u16.to_be_bytes());
            proto_frame[4..8].copy_from_slice(&99u32.to_be_bytes());
            assert_eq!(parse_media_frame_sequence(&proto_frame), Some(99));
        }

        // Legacy CB\x01\x01 header still parses cleanly.
        let mut frame = vec![0u8; 32];
        frame[0] = b'C';
        frame[1] = b'B';
        frame[2] = 1;
        frame[3] = 1;
        frame[4..8].copy_from_slice(&42u32.to_be_bytes());
        assert_eq!(parse_media_frame_sequence(&frame), Some(42));
        assert_eq!(parse_media_frame_sequence(&frame[..10]), None);
        frame[0] = b'X';
        assert_eq!(parse_media_frame_sequence(&frame), None);
    }

    #[test]
    fn same_account_multi_device_viewing_and_takeover_isolation() {
        let (gateway, _) = fixture();
        let session = gateway
            .ensure_session(EnsureBrowserSession {
                tenant_id: "acct-1".into(),
                device_id: "device-1".into(),
                chat_session_id: "chat-multi".into(),
                parent_chat_session_id: None,
                workspace_id: "workspace-1".into(),
                backend: BrowserBackend::RemoteChromium,
                profile_id: None,
            })
            .unwrap();

        // Same account, second device can view via session_for_account; other account cannot.
        assert!(gateway.session_for_account("acct-1", &session.id).is_ok());
        assert_eq!(
            gateway
                .session_for_account("acct-2", &session.id)
                .unwrap_err()
                .code,
            "browser_session_forbidden"
        );
        assert!(gateway.is_owner_device(&session.id, "device-1"));
        assert!(!gateway.is_owner_device(&session.id, "device-2"));

        let mut events = gateway.subscribe_events(&session.id).unwrap();
        assert_eq!(gateway.enter_viewer(&session.id).unwrap(), 1);
        assert_eq!(events.try_recv().unwrap()["viewerCount"], 1);
        assert_eq!(gateway.enter_viewer(&session.id).unwrap(), 2);
        assert_eq!(events.try_recv().unwrap()["viewerCount"], 2);

        // Device 1 takes control, then Device 2 explicitly takes over and preempts Device 1.
        let d1_lease = gateway.takeover(&session.id, "device-1").unwrap();
        assert!(gateway.validate_input(&session.id, d1_lease.epoch, "device-1"));
        assert!(!gateway.validate_input(&session.id, d1_lease.epoch, "device-2"));

        let d2_lease = gateway.takeover(&session.id, "device-2").unwrap();
        assert!(d2_lease.epoch > d1_lease.epoch);
        assert!(!gateway.validate_input(&session.id, d1_lease.epoch, "device-1"));
        assert!(gateway.validate_input(&session.id, d2_lease.epoch, "device-2"));

        gateway.leave_viewer(&session.id);
        let mut saw_one = false;
        while let Ok(evt) = events.try_recv() {
            if evt["kind"] == "viewers.changed" && evt["viewerCount"] == 1 {
                saw_one = true;
            }
        }
        assert!(saw_one, "leave_viewer must broadcast updated viewerCount");
    }

    #[test]
    fn passive_frames_never_extend_idle_expiry_and_human_lease_renews_and_releases_on_grace() {
        let (gateway, now) = fixture();
        let session = gateway
            .ensure_session(EnsureBrowserSession {
                tenant_id: "acct-1".into(),
                device_id: "device-1".into(),
                chat_session_id: "chat-1".into(),
                parent_chat_session_id: None,
                workspace_id: "workspace-1".into(),
                backend: BrowserBackend::RemoteChromium,
                profile_id: None,
            })
            .unwrap();
        let mut events = gateway.subscribe_events(&session.id).unwrap();
        let human = gateway.takeover(&session.id, "device-1").unwrap();
        let _ = events.try_recv();

        // Active human input at t = 20_000 extends expiry to 50_000 (sliding 30s).
        now.store(20_000, Ordering::Relaxed);
        assert!(gateway.validate_input(&session.id, human.epoch, "device-1"));
        now.store(45_000, Ordering::Relaxed);
        assert!(gateway.validate_input(&session.id, human.epoch, "device-1"));

        // Human disconnects at t = 45_000; after 5s grace, agent can acquire immediately.
        gateway.disconnect_human(&session.id, "device-1");
        now.store(50_001, Ordering::Relaxed);
        assert!(gateway.acquire_agent_lease(&session.id, "agent-1").is_ok());

        // Passive screencast frames must NOT extend idle_expires_at.
        let initial_idle = gateway
            .session_for_principal("acct-1", "device-1", &session.id)
            .unwrap()
            .idle_expires_at;
        now.store(initial_idle - 1_000, Ordering::Relaxed);
        gateway.publish_frame(&session.id, vec![1, 2, 3]).unwrap();
        now.store(initial_idle + 1, Ordering::Relaxed);
        assert_eq!(gateway.drain_expired().len(), 1);
    }

    #[test]
    fn newly_exposed_cloud_browser_ops_are_registered() {
        for (command, operation, mutating) in [
            ("browser_select_mode", "browser.select-mode", false),
            ("browser_selection_drain", "browser.selection.drain", false),
            ("browser_selection_clear", "browser.selection.clear", false),
            (
                "browser_selection_for_ref",
                "browser.selection.for-ref",
                false,
            ),
            ("browser_adjust", "browser.adjust", true),
            ("browser_download_save", "browser.download.save", false),
            ("browser_download_delete", "browser.download.delete", false),
            ("browser_emulate", "browser.emulate", true),
            ("browser_pdf", "browser.pdf", false),
            ("browser_cookies_list", "browser.cookies.list", false),
            ("browser_cookies_clear", "browser.cookies.clear", true),
            ("browser_storage_get", "browser.storage.get", false),
            ("browser_storage_set", "browser.storage.set", true),
            ("browser_storage_clear", "browser.storage.clear", true),
            ("browser_network_request", "browser.network.request", false),
        ] {
            assert!(is_browser_rpc(command), "missing rpc: {command}");
            assert_eq!(
                browser_operation(command, &Value::Null).unwrap(),
                (operation, mutating)
            );
        }
    }

    #[test]
    fn parse_proxy_config_validates_redacts_and_blocks_metadata_hosts() {
        assert_eq!(parse_proxy_config(&json!({}), None).unwrap(), None);

        let parsed = parse_proxy_config(
            &json!({ "proxy": "http://alice:super-secret@proxy.corp.example:8080" }),
            None,
        )
        .unwrap()
        .unwrap();
        assert_eq!(parsed.server, "http://proxy.corp.example:8080");
        assert_eq!(parsed.username.as_deref(), Some("alice"));
        assert_eq!(parsed.password.as_deref(), Some("super-secret"));
        let debug_str = format!("{parsed:?}");
        assert!(!debug_str.contains("super-secret"));
        assert!(debug_str.contains("<redacted>"));

        let from_default = parse_proxy_config(&json!({}), Some("socks5h://egress.internal:1080"))
            .unwrap()
            .unwrap();
        assert_eq!(from_default.server, "socks5h://egress.internal:1080");

        for bad in [
            json!({ "proxy": "ftp://proxy.example:21" }),
            json!({ "proxy": "http://169.254.169.254:80" }),
            json!({ "proxy": "http://100.100.100.200:80" }),
            json!({ "proxy": "http://metadata.google.internal:80" }),
            json!({ "proxy": "http://[fe80::1]:8080" }),
            json!({ "proxy": { "server": "http://proxy.example:8080", "bypass": "a\nb" } }),
        ] {
            let err = parse_proxy_config(&bad, None).unwrap_err();
            assert_eq!(err.code, "browser_proxy_invalid");
        }
    }

    #[test]
    fn multi_tenant_browser_gateway_forbids_singleton_fallback_cross_member_and_kill_all() {
        let key_a = ScopedBrowserEndpointKey {
            org_id: "org_acme".into(),
            member_id: "usr_a".into(),
            workspace_id: "ws_1".into(),
            run_id: "run_1".into(),
            session_generation: 2,
        };
        let key_b = ScopedBrowserEndpointKey {
            member_id: "usr_b".into(),
            ..key_a.clone()
        };
        assert_eq!(
            validate_scoped_browser_gateway_call(&key_a, &key_a, BrowserTicketAudience::Control, "input.send", true),
            Err("singleton_browser_endpoint_forbidden_in_multi_tenant")
        );
        assert_eq!(
            validate_scoped_browser_gateway_call(&key_a, &key_b, BrowserTicketAudience::Control, "input.send", false),
            Err("browser_endpoint_scope_mismatch")
        );
        assert_eq!(
            validate_scoped_browser_gateway_call(&key_a, &key_a, BrowserTicketAudience::AgentTurn, "agent.kill-all", false),
            Err("agent_kill_all_forbidden_in_multi_tenant")
        );
        assert_eq!(
            validate_scoped_browser_gateway_call(&key_a, &key_a, BrowserTicketAudience::Observe, "input.send", false),
            Err("browser_observe_ticket_cannot_control")
        );
        assert_eq!(
            validate_scoped_browser_gateway_call(&key_a, &key_a, BrowserTicketAudience::Observe, "frame.read", false),
            Ok(())
        );
    }
}
