//! Persistent per-workspace runtime backend.

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
#[cfg(test)]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::exec_backend::ExecBackend;
use crate::process::{
    ExternalAgentEventSink, ExternalAgentProcessState, ExternalAgentSpawnConfig,
    ExternalAgentStdoutFraming,
};

pub const WORKSPACE_RUNTIME_WORKSPACES_ENV: &str = "COGNIA_WORKSPACE_RUNTIME_WORKSPACES";
pub const WORKSPACE_RUNTIME_URL_TEMPLATE_ENV: &str = "COGNIA_WORKSPACE_RUNTIME_URL_TEMPLATE";
pub const WORKSPACE_RUNTIME_SECRET_DIR_ENV: &str = "COGNIA_WORKSPACE_RUNTIME_SECRET_DIR";
/// Single-runtime override: one base URL and one secret serve every workspace.
/// Loopback only — see [`LoopbackWorkspaceRuntimeLocator`].
pub const WORKSPACE_RUNTIME_URL_ENV: &str = "COGNIA_WORKSPACE_RUNTIME_URL";
/// Shared secret for [`WORKSPACE_RUNTIME_URL_ENV`]. Deliberately the same
/// variable the runtime process itself reads
/// (`services/workspace-runtime/src/main.mjs`), so one value configures both
/// halves of a single-machine topology.
pub const WORKSPACE_RUNTIME_SECRET_ENV: &str = "COGNIA_WORKSPACE_RUNTIME_SECRET";
/// The refusal of an agent whose command the workspace runtime cannot
/// resolve: its image carries no agent CLI, and no bundle was staged into it.
pub const WORKSPACE_RUNTIME_COMMAND_MISSING: &str = "workspace_runtime_command_missing";

fn member_runtime_mode() -> bool {
    use cognia_core::deployment::{deployment_mode, DeploymentMode};
    deployment_mode() == DeploymentMode::MultiTenant
}

/// Wire-compatible with resolveMemberRuntimePartition in workspace-runtime.
/// Only call with a verified person, workspace and live Host volume generation.
pub fn member_runtime_partition_key(
    org: &str,
    member: &str,
    workspace: &str,
    generation: u64,
) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    if !(1..=9_007_199_254_740_991).contains(&generation)
        || [org, member, workspace].iter().any(|value| {
            value.is_empty()
                || value.len() > 128
                || !value
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
    {
        return Err("invalid_partition_coordinate".into());
    }
    let digest = hex::encode(Sha256::digest(format!(
        "{org}\0{member}\0{workspace}\0{generation}"
    )));
    Ok(format!("wrt_{}_g{generation}", &digest[..24]))
}

fn valid_partition_key(key: &str) -> bool {
    key.strip_prefix("wrt_")
        .and_then(|rest| rest.split_once("_g"))
        .is_some_and(|(digest, generation)| {
            digest.len() == 24
                && digest
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                && generation.parse::<u64>().is_ok_and(|n| {
                    (1..=9_007_199_254_740_991).contains(&n) && n.to_string() == generation
                })
        })
}

#[derive(Clone)]
pub struct WorkspaceRuntimeEndpoint {
    pub base_url: String,
    pub secret: String,
    pub partition_key: Option<String>,
}

#[cfg(feature = "workspace-runtime-exec")]
impl WorkspaceRuntimeEndpoint {
    fn partition_headers(&self) -> Result<reqwest::header::HeaderMap, String> {
        let mut headers = reqwest::header::HeaderMap::new();
        match self.partition_key.as_deref() {
            Some(key) if valid_partition_key(key) => {
                let value = reqwest::header::HeaderValue::from_str(key)
                    .map_err(|_| "invalid_partition_coordinate")?;
                headers.insert("x-cognia-partition-key", value);
            }
            None if !member_runtime_mode() => {}
            _ => return Err("runtime_partition_mismatch".into()),
        }
        Ok(headers)
    }
}

/// Hand-written for the same reason as [`LoopbackWorkspaceRuntimeLocator`]'s:
/// this struct carries the runtime's bearer secret, and a derived `Debug`
/// would leak it into the first log line that formatted an endpoint.
impl std::fmt::Debug for WorkspaceRuntimeEndpoint {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("WorkspaceRuntimeEndpoint")
            .field("base_url", &self.base_url)
            .field("secret", &"<redacted>")
            .finish()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRuntimeEvent {
    pub sequence: u64,
    #[serde(default, rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub data: Option<String>,
    #[serde(default)]
    pub code: Option<i32>,
    #[serde(default)]
    pub signal: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// One read of a runtime's event journal.
#[derive(Clone, Debug, Default)]
pub struct WorkspaceRuntimeEvents {
    pub events: Vec<WorkspaceRuntimeEvent>,
    /// Where the next read goes on from.
    pub cursor: u64,
    /// Events this reader never saw are gone: the journal overwrote them, or
    /// the cursor came from an earlier runtime. The reader has to read the
    /// present state before it moves to `cursor`.
    pub gap: bool,
}

impl WorkspaceRuntimeEvents {
    /// An answer without a cursor of its own, as older runtime images send:
    /// the newest event seen is the only place to go on from.
    pub fn without_cursor(after: u64, events: Vec<WorkspaceRuntimeEvent>) -> Self {
        let cursor = events
            .iter()
            .map(|event| event.sequence)
            .fold(after, u64::max);
        Self {
            events,
            cursor,
            gap: false,
        }
    }
}

/// The code a failed [`WorkspaceRuntimeClient`] call carries: the runtime's own
/// (`runtime_draining`, `browser_session_not_found`, ...) or
/// [`WORKSPACE_RUNTIME_PROTOCOL_ERROR`]. `None` when no runtime answered.
pub fn runtime_error_code(error: &str) -> Option<&str> {
    error.strip_prefix("runtime_code=")?.split(';').next()
}

/// The code of an answer that is not one this build understands.
pub const WORKSPACE_RUNTIME_PROTOCOL_ERROR: &str = "runtime_protocol_error";

#[async_trait]
pub trait WorkspaceRuntimeLocator: Send + Sync + 'static {
    async fn locate(&self, workspace_id: &str) -> Result<WorkspaceRuntimeEndpoint, String>;
}

#[async_trait]
pub trait WorkspaceRuntimeClient: Send + Sync + 'static {
    async fn control(
        &self,
        endpoint: &WorkspaceRuntimeEndpoint,
        operation: &str,
        payload: Value,
    ) -> Result<Value, String>;

    /// The journal after `after`, only `session_id`'s events when one is named.
    /// An older runtime image ignores the session and answers with every
    /// session's events, so a caller still checks `WorkspaceRuntimeEvent::session_id`.
    async fn events(
        &self,
        endpoint: &WorkspaceRuntimeEndpoint,
        after: u64,
        session_id: Option<&str>,
    ) -> Result<WorkspaceRuntimeEvents, String>;

    async fn media(
        &self,
        _endpoint: &WorkspaceRuntimeEndpoint,
        _session_id: &str,
        _after: u64,
    ) -> Result<Option<(u64, Vec<u8>)>, String> {
        Ok(None)
    }

    async fn healthy(&self, _endpoint: &WorkspaceRuntimeEndpoint) -> Result<bool, String> {
        Ok(true)
    }
}

pub struct EnvironmentWorkspaceRuntimeLocator {
    url_template: String,
    secret_dir: PathBuf,
}

impl EnvironmentWorkspaceRuntimeLocator {
    pub fn new(url_template: String, secret_dir: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            url_template,
            secret_dir,
        })
    }

    /// URL for this workspace plus the secret files to try, in order.
    ///
    /// `<dir>/<workspace_id>` comes first because it is the name both shipped
    /// deployments actually write: the runtime container's `entrypoint.sh`
    /// writes `/runtime-secrets/$COGNIA_WORKSPACE_ID`, and a k8s Secret built
    /// with `--from-literal=<workspace-id>=…` projects that same bare key.
    /// This locator used to accept only `<workspace_id>.secret`, which matched
    /// neither, so a T2/T3 deployment following the documented steps could
    /// never resolve a runtime. The suffixed name stays as a fallback for
    /// anyone who hand-placed files to satisfy the old code.
    fn endpoint_paths(&self, workspace_id: &str) -> Result<(String, Vec<PathBuf>), String> {
        if member_runtime_mode() {
            return self.member_endpoint_paths(workspace_id);
        }
        let safe = !workspace_id.is_empty()
            && workspace_id.len() <= 128
            && workspace_id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
            && workspace_id != "."
            && workspace_id != "..";
        if !safe {
            return Err("unsafe workspace id for runtime lookup".into());
        }
        if !self.url_template.contains("{workspace_id}") {
            return Err("workspace runtime URL template is missing {workspace_id}".into());
        }
        Ok((
            self.url_template.replace("{workspace_id}", workspace_id),
            vec![
                self.secret_dir.join(workspace_id),
                self.secret_dir.join(format!("{workspace_id}.secret")),
            ],
        ))
    }
    fn member_endpoint_paths(&self, key: &str) -> Result<(String, Vec<PathBuf>), String> {
        if !valid_partition_key(key) || !self.url_template.contains("{workspaceId}") {
            return Err("runtime_partition_required".into());
        }
        let url = url::Url::parse(&self.url_template.replace("{workspaceId}", key))
            .map_err(|_| "runtime_partition_url_invalid")?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || !(url.host_str().is_some_and(|host| host.contains(key)) || url.path().contains(key))
        {
            return Err("runtime_partition_url_invalid".into());
        }
        Ok((
            url.as_str().trim_end_matches('/').into(),
            vec![self.secret_dir.join(key)],
        ))
    }
}

/// A runtime secret is a bearer credential for a process that drives a real
/// browser — anything shorter than the runtime's own floor
/// (`COGNIA_WORKSPACE_RUNTIME_SECRET must be at least 32 chars`) is refused
/// here too, so the two halves cannot disagree about what counts as a secret.
fn validate_secret(secret: &str, source: &str) -> Result<String, String> {
    let secret = secret.trim().to_string();
    if secret.len() < 32 {
        return Err(format!(
            "runtime secret {source} must be at least 32 characters"
        ));
    }
    Ok(secret)
}

#[async_trait]
impl WorkspaceRuntimeLocator for EnvironmentWorkspaceRuntimeLocator {
    async fn locate(&self, workspace_id: &str) -> Result<WorkspaceRuntimeEndpoint, String> {
        let (base_url, secret_paths) = self.endpoint_paths(workspace_id)?;
        let mut last_error = None;
        for secret_path in &secret_paths {
            let partition_key = member_runtime_mode().then(|| workspace_id.to_string());
            let resolved_path = if partition_key.is_some() {
                let root = tokio::fs::canonicalize(&self.secret_dir)
                    .await
                    .map_err(|_| "runtime_secret_unavailable")?;
                let path = tokio::fs::canonicalize(secret_path)
                    .await
                    .map_err(|_| "runtime_secret_unavailable")?;
                // A projected secret may use an internal version directory.
                if !path.starts_with(&root) || path.file_name() != secret_path.file_name() {
                    return Err("runtime_secret_partition_mismatch".into());
                }
                path
            } else {
                secret_path.clone()
            };
            match tokio::fs::read_to_string(resolved_path).await {
                Ok(raw) => {
                    let secret = validate_secret(&raw, &secret_path.display().to_string())?;
                    return Ok(WorkspaceRuntimeEndpoint {
                        base_url,
                        secret,
                        partition_key,
                    });
                }
                Err(error) => last_error = Some(error),
            }
        }
        Err(format!(
            "cannot read runtime secret from {}: {}",
            secret_paths
                .iter()
                .map(|path| path.display().to_string())
                .collect::<Vec<_>>()
                .join(" or "),
            last_error
                .map(|error| error.to_string())
                .unwrap_or_else(|| "no candidate path".into())
        ))
    }
}

/// One runtime, addressed directly, serving every workspace id.
///
/// The templated locator above is the deployment contract: one runtime per
/// workspace, reached by name, each with its own secret file. A single machine
/// cannot satisfy it — `{workspace_id}` has to resolve in DNS, and the
/// workspace id a client sends is a project id minted at runtime, so nothing
/// can pre-place its secret file. This locator is the development topology
/// instead: one runtime process on loopback, one shared secret.
///
/// Loopback is the whole safety argument, so it is enforced rather than
/// documented: a non-loopback host here would hand every workspace in a
/// deployment the same credential and the same browser, which is exactly the
/// isolation the templated locator exists to provide.
pub struct LoopbackWorkspaceRuntimeLocator {
    base_url: String,
    secret: String,
}

impl LoopbackWorkspaceRuntimeLocator {
    pub fn new(base_url: String, secret: String) -> Result<Arc<Self>, String> {
        let host = loopback_host(&base_url)?;
        if !is_loopback_host(host) {
            return Err(format!(
                "{WORKSPACE_RUNTIME_URL_ENV} must address a loopback host (got {host}); use \
                 {WORKSPACE_RUNTIME_URL_TEMPLATE_ENV} for a deployed runtime"
            ));
        }
        let secret = validate_secret(&secret, WORKSPACE_RUNTIME_SECRET_ENV)?;
        Ok(Arc::new(Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            secret,
        }))
    }
}

/// Written by hand, not derived: this type holds a bearer credential, and a
/// derived `Debug` would put it in the first log line or panic message that
/// ever formatted the locator.
impl std::fmt::Debug for LoopbackWorkspaceRuntimeLocator {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("LoopbackWorkspaceRuntimeLocator")
            .field("base_url", &self.base_url)
            .field("secret", &"<redacted>")
            .finish()
    }
}

#[async_trait]
impl WorkspaceRuntimeLocator for LoopbackWorkspaceRuntimeLocator {
    async fn locate(&self, _workspace_id: &str) -> Result<WorkspaceRuntimeEndpoint, String> {
        if member_runtime_mode() {
            return Err("shared_workspace_runtime_forbidden_for_private_run".into());
        }
        Ok(WorkspaceRuntimeEndpoint {
            partition_key: None,
            base_url: self.base_url.clone(),
            secret: self.secret.clone(),
        })
    }
}

/// Host of an `http(s)` URL, with no dependency on a URL parser: this runs in
/// the default build, where `reqwest` is not compiled in.
fn loopback_host(base_url: &str) -> Result<&str, String> {
    let rest = base_url
        .strip_prefix("http://")
        .or_else(|| base_url.strip_prefix("https://"))
        .ok_or_else(|| format!("{WORKSPACE_RUNTIME_URL_ENV} must be an http(s) URL"))?;
    let authority = rest
        .split(['/', '?', '#'])
        .next()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("{WORKSPACE_RUNTIME_URL_ENV} has no host"))?;
    if authority.contains('@') {
        return Err(format!(
            "{WORKSPACE_RUNTIME_URL_ENV} must not carry credentials"
        ));
    }
    // `[::1]:27910` keeps its brackets so the port split below cannot cut an
    // IPv6 address in half.
    if let Some(end) = authority.find(']') {
        return Ok(&authority[..=end]);
    }
    Ok(authority.split(':').next().unwrap_or(authority))
}

fn is_loopback_host(host: &str) -> bool {
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    host.trim_matches(|c| c == '[' || c == ']')
        .parse::<std::net::IpAddr>()
        .is_ok_and(|ip| ip.is_loopback())
}

/// The one place either half of the runtime plane — the browser gateway and
/// the exec backend — decides how a runtime is addressed. `Ok(None)` means
/// "nothing is configured", which is a valid state for both callers; `Err`
/// means a caller asked for a runtime and the configuration is wrong.
pub fn locator_from_env() -> Result<Option<Arc<dyn WorkspaceRuntimeLocator>>, String> {
    let single_url = std::env::var(WORKSPACE_RUNTIME_URL_ENV)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if let Some(base_url) = single_url {
        if member_runtime_mode() {
            return Err("shared_workspace_runtime_forbidden_for_private_run".into());
        }
        let secret = std::env::var(WORKSPACE_RUNTIME_SECRET_ENV).map_err(|_| {
            format!("{WORKSPACE_RUNTIME_SECRET_ENV} is required with {WORKSPACE_RUNTIME_URL_ENV}")
        })?;
        return Ok(Some(LoopbackWorkspaceRuntimeLocator::new(
            base_url, secret,
        )?));
    }
    let url_template = std::env::var(WORKSPACE_RUNTIME_URL_TEMPLATE_ENV)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let secret_dir = std::env::var(WORKSPACE_RUNTIME_SECRET_DIR_ENV)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if member_runtime_mode()
        && url_template
            .as_deref()
            .is_some_and(|template| !template.contains("{workspaceId}"))
    {
        return Err("runtime_partition_required".into());
    }
    match (url_template, secret_dir) {
        (Some(url_template), Some(secret_dir)) => Ok(Some(EnvironmentWorkspaceRuntimeLocator::new(
            url_template,
            PathBuf::from(secret_dir),
        ))),
        (None, None) => Ok(None),
        (Some(_), None) => Err(format!(
            "{WORKSPACE_RUNTIME_SECRET_DIR_ENV} is required with {WORKSPACE_RUNTIME_URL_TEMPLATE_ENV}"
        )),
        (None, Some(_)) => Err(format!(
            "{WORKSPACE_RUNTIME_URL_TEMPLATE_ENV} is required with {WORKSPACE_RUNTIME_SECRET_DIR_ENV}"
        )),
    }
}

/// The private protocol version this build speaks (`PRIVATE_PROTOCOL_VERSION`
/// in `services/workspace-runtime/src/protocol.mjs`).
#[cfg(feature = "workspace-runtime-exec")]
const PROTOCOL_VERSION: u64 = 1;

/// Read one answer: the `kind` envelope of a success, or an error starting
/// `runtime_code=`. A success that is not the envelope asked for is a protocol
/// error, never an empty result.
#[cfg(feature = "workspace-runtime-exec")]
fn decode_envelope(
    what: &str,
    status: u16,
    body: &[u8],
    kind: &str,
) -> Result<serde_json::Map<String, Value>, String> {
    let protocol = |why: String| {
        format!("runtime_code={WORKSPACE_RUNTIME_PROTOCOL_ERROR}; {what} answered {status}: {why}")
    };
    let envelope = match serde_json::from_slice::<Value>(body) {
        Ok(Value::Object(envelope)) => envelope,
        Ok(_) => return Err(protocol("the answer is not an object".into())),
        Err(error) => return Err(protocol(format!("the answer is not JSON: {error}"))),
    };
    if !(200..300).contains(&status) {
        let Some(code) = envelope.get("code").and_then(Value::as_str) else {
            return Err(protocol("the refusal names no code".into()));
        };
        return Err(format!("runtime_code={code}; {what} failed ({status})"));
    }
    if envelope.get("version").and_then(Value::as_u64) != Some(PROTOCOL_VERSION) {
        return Err(protocol(format!(
            "unsupported protocol version {}",
            envelope.get("version").unwrap_or(&Value::Null)
        )));
    }
    if envelope.get("type").and_then(Value::as_str) != Some(kind) {
        return Err(protocol(format!(
            "expected a {kind} envelope, got {}",
            envelope.get("type").unwrap_or(&Value::Null)
        )));
    }
    if !envelope.contains_key("payload") {
        return Err(protocol("the envelope has no payload".into()));
    }
    Ok(envelope)
}

#[cfg(feature = "workspace-runtime-exec")]
fn decode_events(after: u64, status: u16, body: &[u8]) -> Result<WorkspaceRuntimeEvents, String> {
    let mut envelope = decode_envelope("events", status, body, "events")?;
    let events = envelope.remove("payload").unwrap_or_default();
    let events: Vec<WorkspaceRuntimeEvent> = serde_json::from_value(events).map_err(|error| {
        format!("runtime_code={WORKSPACE_RUNTIME_PROTOCOL_ERROR}; events payload: {error}")
    })?;
    let Some(cursor) = envelope.get("cursor").and_then(Value::as_u64) else {
        return Ok(WorkspaceRuntimeEvents::without_cursor(after, events));
    };
    Ok(WorkspaceRuntimeEvents {
        events,
        cursor,
        gap: envelope.get("gap").and_then(Value::as_bool) == Some(true),
    })
}

/// HTTP client for the workspace runtime's control plane.
///
/// Pools `reqwest::Client` instances keyed by `(proxy_policy_revision, target_origin)`
/// while the live proxy policy is `ready`, so hot-path media/ACK/input requests reuse
/// HTTP keep-alive connections without ever leaking a stale proxy policy or bypassing
/// `cognia_net::proxy_config::managed_client`.
#[cfg(feature = "workspace-runtime-exec")]
pub struct HttpWorkspaceRuntimeClient {
    clients: Mutex<HashMap<(String, String), reqwest::Client>>,
}

#[cfg(feature = "workspace-runtime-exec")]
impl HttpWorkspaceRuntimeClient {
    const MAX_POOLED_CLIENTS: usize = 64;
    const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
    const HEALTH_TIMEOUT: Duration = Duration::from_secs(5);
    const POLL_TIMEOUT: Duration = Duration::from_secs(15);
    const ACK_TIMEOUT: Duration = Duration::from_secs(2);
    const FAST_CONTROL_TIMEOUT: Duration = Duration::from_secs(10);
    const DEFAULT_CONTROL_TIMEOUT: Duration = Duration::from_secs(180);

    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            clients: Mutex::new(HashMap::new()),
        })
    }

    fn origin_key(target: &str) -> String {
        if let Some(scheme_end) = target.find("://") {
            let rest = &target[scheme_end + 3..];
            let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
            target[..scheme_end + 3 + authority_end].to_ascii_lowercase()
        } else {
            target.to_string()
        }
    }

    fn control_timeout(operation: &str) -> Duration {
        match operation {
            "agent.events" => Self::POLL_TIMEOUT,
            "browser.screencast.ack" => Self::ACK_TIMEOUT,
            "browser.screencast.start" | "browser.screencast.stop" | "browser.cancel" => {
                Self::FAST_CONTROL_TIMEOUT
            }
            _ => Self::DEFAULT_CONTROL_TIMEOUT,
        }
    }

    fn client_for(&self, target: &str) -> Result<reqwest::Client, String> {
        let builder = || {
            let builder = reqwest::Client::builder().connect_timeout(Self::CONNECT_TIMEOUT);
            if member_runtime_mode() {
                builder.redirect(reqwest::redirect::Policy::none())
            } else {
                builder
            }
        };
        let status = cognia_net::proxy_config::runtime_status();
        if status.state != "ready" {
            return cognia_net::proxy_config::managed_client(builder(), target)
                .map_err(|error| format!("runtime proxy policy: {error}"));
        }
        let key = (status.revision.clone(), Self::origin_key(target));
        if let Some(client) = self.clients.lock().get(&key).cloned() {
            return Ok(client);
        }
        let client = cognia_net::proxy_config::managed_client(builder(), target)
            .map_err(|error| format!("runtime proxy policy: {error}"))?;
        let mut cache = self.clients.lock();
        cache.retain(|(revision, _), _| revision == &status.revision);
        if cache.len() >= Self::MAX_POOLED_CLIENTS {
            cache.clear();
        }
        cache.insert(key, client.clone());
        Ok(client)
    }
}

#[cfg(feature = "workspace-runtime-exec")]
#[async_trait]
impl WorkspaceRuntimeClient for HttpWorkspaceRuntimeClient {
    async fn control(
        &self,
        endpoint: &WorkspaceRuntimeEndpoint,
        operation: &str,
        payload: Value,
    ) -> Result<Value, String> {
        if (member_runtime_mode() || endpoint.partition_key.is_some())
            && (!operation.starts_with("browser.") || payload.get("partitionTicket").is_some())
        {
            return Err("runtime_member_operation_forbidden".into());
        }
        let url = format!("{}/v1/control", endpoint.base_url.trim_end_matches('/'));
        let response = self
            .client_for(&url)?
            .post(&url)
            .timeout(Self::control_timeout(operation))
            .headers(endpoint.partition_headers()?)
            .bearer_auth(&endpoint.secret)
            .json(&json!({
                "version": 1,
                "type": operation,
                "payload": payload,
            }))
            .send()
            .await
            .map_err(|error| format!("runtime control request failed: {error}"))?;
        let status = response.status().as_u16();
        let body = response
            .bytes()
            .await
            .map_err(|error| format!("runtime control answer was cut short: {error}"))?;
        let what = format!("control {operation}");
        let mut envelope = decode_envelope(&what, status, &body, "result")?;
        Ok(envelope.remove("payload").unwrap_or_default())
    }

    async fn events(
        &self,
        endpoint: &WorkspaceRuntimeEndpoint,
        after: u64,
        session_id: Option<&str>,
    ) -> Result<WorkspaceRuntimeEvents, String> {
        let mut url = format!(
            "{}/v1/events?after={after}&waitMs=500",
            endpoint.base_url.trim_end_matches('/')
        );
        if let Some(session_id) = session_id {
            url.push_str("&sessionId=");
            url.extend(url::form_urlencoded::byte_serialize(session_id.as_bytes()));
        }
        let response = self
            .client_for(&url)?
            .get(&url)
            .timeout(Self::POLL_TIMEOUT)
            .headers(endpoint.partition_headers()?)
            .bearer_auth(&endpoint.secret)
            .send()
            .await
            .map_err(|error| format!("runtime events request failed: {error}"))?;
        let status = response.status().as_u16();
        let body = response
            .bytes()
            .await
            .map_err(|error| format!("runtime events answer was cut short: {error}"))?;
        decode_events(after, status, &body)
    }

    async fn media(
        &self,
        endpoint: &WorkspaceRuntimeEndpoint,
        session_id: &str,
        after: u64,
    ) -> Result<Option<(u64, Vec<u8>)>, String> {
        let url = format!(
            "{}/v1/media/{}?after={after}&waitMs=500",
            endpoint.base_url.trim_end_matches('/'),
            session_id
        );
        let response = self
            .client_for(&url)?
            .get(&url)
            .timeout(Self::POLL_TIMEOUT)
            .headers(endpoint.partition_headers()?)
            .bearer_auth(&endpoint.secret)
            .send()
            .await
            .map_err(|error| format!("runtime media request failed: {error}"))?;
        if response.status().as_u16() == 204 {
            return Ok(None);
        }
        if !response.status().is_success() {
            return Err(format!(
                "runtime media request failed with {}",
                response.status().as_u16()
            ));
        }
        let sequence = response
            .headers()
            .get("x-cognia-media-sequence")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            .ok_or_else(|| "runtime media response omitted sequence".to_string())?;
        let bytes = response
            .bytes()
            .await
            .map_err(|error| format!("runtime media body failed: {error}"))?;
        Ok(Some((sequence, bytes.to_vec())))
    }

    async fn healthy(&self, endpoint: &WorkspaceRuntimeEndpoint) -> Result<bool, String> {
        let url = format!("{}/v1/health", endpoint.base_url.trim_end_matches('/'));
        let response = self
            .client_for(&url)?
            .get(&url)
            .timeout(Self::HEALTH_TIMEOUT)
            .headers(endpoint.partition_headers()?)
            .bearer_auth(&endpoint.secret)
            .send()
            .await
            .map_err(|error| format!("runtime health request failed: {error}"))?;
        Ok(response.status().is_success())
    }
}

struct RuntimeAgentEntry {
    workspace_id: String,
    endpoint: WorkspaceRuntimeEndpoint,
    state: ExternalAgentProcessState,
    config: ExternalAgentSpawnConfig,
    drained: tokio::sync::watch::Sender<()>,
    stream_id: Option<String>,
}

pub struct WorkspaceRuntimeBackend {
    locator: Arc<dyn WorkspaceRuntimeLocator>,
    client: Arc<dyn WorkspaceRuntimeClient>,
    workspaces_root: PathBuf,
    agents: Arc<Mutex<HashMap<String, RuntimeAgentEntry>>>,
    endpoint_cache: Arc<Mutex<HashMap<String, WorkspaceRuntimeEndpoint>>>,
}

impl WorkspaceRuntimeBackend {
    pub fn new(
        locator: Arc<dyn WorkspaceRuntimeLocator>,
        client: Arc<dyn WorkspaceRuntimeClient>,
        workspaces_root: PathBuf,
    ) -> Arc<Self> {
        Arc::new(Self {
            locator,
            client,
            workspaces_root,
            agents: Arc::new(Mutex::new(HashMap::new())),
            endpoint_cache: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    fn workspace_and_runtime_cwd(&self, cwd: &str) -> Result<(String, String), String> {
        let relative = Path::new(cwd)
            .strip_prefix(&self.workspaces_root)
            .map_err(|_| {
                format!(
                    "cwd {cwd} is outside the workspace root {}",
                    self.workspaces_root.display()
                )
            })?;
        let components: Vec<_> = relative.components().collect();
        let workspace_id = match components.first() {
            Some(Component::Normal(value)) => value.to_string_lossy().to_string(),
            _ => return Err("workspace cwd must identify a workspace subpath".into()),
        };
        if components.iter().any(|component| {
            matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        }) {
            return Err("workspace cwd contains unsafe path components".into());
        }
        let nested: PathBuf = components.iter().skip(1).collect();
        let runtime_cwd = if nested.as_os_str().is_empty() {
            "/workspace".to_string()
        } else {
            format!("/workspace/{}", nested.to_string_lossy().replace('\\', "/"))
        };
        Ok((workspace_id, runtime_cwd))
    }

    async fn endpoint(&self, workspace_id: &str) -> Result<WorkspaceRuntimeEndpoint, String> {
        if member_runtime_mode() {
            return Err("runtime_agent_admission_required".into());
        }
        if let Some(endpoint) = self.endpoint_cache.lock().get(workspace_id).cloned() {
            return Ok(endpoint);
        }
        let endpoint = self.locator.locate(workspace_id).await?;
        self.endpoint_cache
            .lock()
            .insert(workspace_id.to_string(), endpoint.clone());
        Ok(endpoint)
    }

    /// Refuse an agent whose command this runtime cannot resolve, before
    /// anything starts. The runtime image carries no agent CLI of its own
    /// (a deployment stages the agent bundle into it), and without this
    /// probe the first sign was `agent.spawn` failing with a bare `ENOENT`.
    async fn ensure_command(
        &self,
        endpoint: &WorkspaceRuntimeEndpoint,
        workspace_id: &str,
        config: &ExternalAgentSpawnConfig,
        runtime_cwd: &str,
    ) -> Result<(), String> {
        let mut probe = json!({ "command": config.command, "cwd": runtime_cwd });
        if let Some(path) = config.env.get("PATH") {
            probe["env"] = json!({ "PATH": path });
        }
        match self.client.control(endpoint, "agent.resolve", probe).await {
            // Only the runtime's explicit `path: null` is a refusal; an answer
            // that says nothing leaves the verdict to `agent.spawn`.
            Ok(answer) if answer.get("path").is_some_and(Value::is_null) => Err(format!(
                "{WORKSPACE_RUNTIME_COMMAND_MISSING}: the workspace runtime for `{workspace_id}` \
                 has no `{}` to run; stage the agent bundle into it \
                 (COGNIA_AGENT_BUNDLE_IMAGE, see deploy/compose/README.md)",
                config.command
            )),
            Ok(_) => Ok(()),
            // A runtime image older than the probe: `agent.spawn` still
            // refuses a missing command itself, only less precisely.
            Err(error) if runtime_error_code(&error) == Some("unknown_operation") => Ok(()),
            Err(error) => Err(error),
        }
    }

    fn start_event_pump(
        &self,
        agent_id: String,
        endpoint: WorkspaceRuntimeEndpoint,
        framing: ExternalAgentStdoutFraming,
        sink: Arc<dyn ExternalAgentEventSink>,
        stream_id: Option<String>,
        mut cancelled: tokio::sync::watch::Receiver<()>,
    ) {
        let client = Arc::clone(&self.client);
        let agents = Arc::clone(&self.agents);
        tokio::spawn(async move {
            let mut cursor = 0;
            let mut stdout_buf = String::new();
            let mut stderr_buf = String::new();
            let poll = |after: u64| {
                let client = &client;
                let endpoint = &endpoint;
                let stream_id = &stream_id;
                let agent_id = &agent_id;
                async move {
                    let Some(stream_id) = stream_id else {
                        // Older runtime images still expose only the shared journal.
                        return client.events(endpoint, after, None).await;
                    };
                    let batch = client
                        .control(
                            endpoint,
                            "agent.events",
                            json!({ "id": agent_id, "streamId": stream_id, "after": after }),
                        )
                        .await?;
                    serde_json::from_value(batch)
                        .map(|events| WorkspaceRuntimeEvents::without_cursor(after, events))
                        .map_err(|e| format!("invalid agent events: {e}"))
                }
            };
            loop {
                let result = tokio::select! {
                    biased;
                    _ = cancelled.changed() => return,
                    result = poll(cursor) => result,
                };
                match result {
                    Ok(batch) => {
                        cursor = batch.cursor;
                        for event in batch.events {
                            if event.agent_id.as_deref() != Some(agent_id.as_str()) {
                                continue;
                            }
                            match event.kind.as_str() {
                                "stdout" => {
                                    let chunk = event.data.as_deref().unwrap_or_default();
                                    match framing {
                                        ExternalAgentStdoutFraming::Raw => {
                                            if event.extra.get("encoding").and_then(Value::as_str)
                                                == Some("base64")
                                            {
                                                sink.stdout_raw(&agent_id, chunk);
                                            } else if !chunk.is_empty() {
                                                sink.stdout_raw(
                                                    &agent_id,
                                                    &BASE64.encode(chunk.as_bytes()),
                                                );
                                            }
                                        }
                                        ExternalAgentStdoutFraming::Line => {
                                            for line in push_lf_lines(&mut stdout_buf, chunk) {
                                                sink.stdout_line(&agent_id, &line);
                                            }
                                        }
                                    }
                                }
                                "stderr" => {
                                    let chunk = event.data.as_deref().unwrap_or_default();
                                    for line in push_lf_lines(&mut stderr_buf, chunk) {
                                        sink.stderr_line(&agent_id, &line);
                                    }
                                }
                                "exit" => {
                                    if framing == ExternalAgentStdoutFraming::Line {
                                        if let Some(line) = flush_lf_line(&mut stdout_buf) {
                                            sink.stdout_line(&agent_id, &line);
                                        }
                                    }
                                    if let Some(line) = flush_lf_line(&mut stderr_buf) {
                                        sink.stderr_line(&agent_id, &line);
                                    }
                                    let finished = agents.lock().remove(&agent_id);
                                    sink.exited(&agent_id, event.code, event.signal);
                                    drop(finished);
                                    if stream_id.is_some() {
                                        // This ACK only releases the old run's retained batch.
                                        let _ = poll(cursor).await;
                                    }
                                    return;
                                }
                                _ => {}
                            }
                        }
                    }
                    Err(error) if runtime_error_code(&error) == Some("agent_stream_gone") => {
                        let finished = agents.lock().remove(&agent_id);
                        sink.stderr_line(&agent_id, "Workspace runtime output stream expired");
                        sink.exited(&agent_id, None, None);
                        drop(finished);
                        return;
                    }
                    Err(error) => {
                        log::warn!("workspace runtime event poll failed: {error}");
                        tokio::time::sleep(Duration::from_millis(500)).await;
                    }
                }
                if stream_id.is_none() {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        });
    }

    fn entry_snapshot(&self, id: &str) -> Result<(WorkspaceRuntimeEndpoint, Option<String>), String> {
        let agents = self.agents.lock();
        let entry = agents
            .get(id)
            .ok_or_else(|| format!("Agent {id} not found"))?;
        Ok((entry.endpoint.clone(), entry.stream_id.clone()))
    }
}

/// Split arbitrary stream chunks on LF (`\n`), stripping one optional trailing
/// CR so CRLF inputs work while Unicode separators (U+2028/U+2029) remain intact.
fn push_lf_lines(buf: &mut String, chunk: &str) -> Vec<String> {
    buf.push_str(chunk);
    let mut lines = Vec::new();
    while let Some(pos) = buf.find('\n') {
        let mut line = buf.drain(..=pos).collect::<String>();
        line.pop(); // remove '\n'
        if line.ends_with('\r') {
            line.pop();
        }
        lines.push(line);
    }
    lines
}

fn flush_lf_line(buf: &mut String) -> Option<String> {
    if buf.is_empty() {
        return None;
    }
    let mut line = std::mem::take(buf);
    if line.ends_with('\r') {
        line.pop();
    }
    Some(line)
}

fn state_from_wire(value: &str) -> ExternalAgentProcessState {
    match value.to_ascii_lowercase().as_str() {
        "starting" => ExternalAgentProcessState::Starting,
        "running" => ExternalAgentProcessState::Running,
        "stopping" => ExternalAgentProcessState::Stopping,
        "stopped" | "not_found" => ExternalAgentProcessState::Stopped,
        _ => ExternalAgentProcessState::Failed,
    }
}

#[async_trait]
impl ExecBackend for WorkspaceRuntimeBackend {
    async fn spawn(
        &self,
        mut config: ExternalAgentSpawnConfig,
        sink: Arc<dyn ExternalAgentEventSink>,
    ) -> Result<String, String> {
        // This backend derives its target from a cwd. It has no person-bound
        // admission, so it cannot enter an organization browser runtime.
        if member_runtime_mode() {
            return Err("runtime_agent_admission_required".into());
        }
        if self.agents.lock().contains_key(&config.id) {
            return Err(format!("Agent {} already exists", config.id));
        }
        let cwd = config
            .cwd
            .as_deref()
            .ok_or_else(|| "workspace runtime requires a workspace cwd".to_string())?;
        let (workspace_id, runtime_cwd) = self.workspace_and_runtime_cwd(cwd)?;
        if let Some(env) = cognia_core::workspace_env::resolve_workspace_env_async(
            cognia_core::workspace_env::WorkspaceEnvQuery {
                cwd: PathBuf::from(cwd),
                // This routing id is not necessarily a registry UUID.
                workspace_id: None,
                namespace: cognia_core::workspace_env::HOST_LOOPBACK_NAMESPACE.into(),
            },
        )
        .await
        .map_err(|reason| format!("workspace runtime environment: {reason}"))?
        {
            config.env.extend(env);
        }
        let endpoint = self.endpoint(&workspace_id).await?;
        self.ensure_command(&endpoint, &workspace_id, &config, &runtime_cwd)
            .await?;
        let spawned = self.client
            .control(
                &endpoint,
                "agent.spawn",
                json!({
                    "id": config.id,
                    "outputStream": true,
                    "rawStdout": config.framing == ExternalAgentStdoutFraming::Raw,
                    "command": config.command,
                    "args": config.args,
                    "env": config.env,
                    "cwd": runtime_cwd,
                }),
            )
            .await?;
        let id = config.id.clone();
        let framing = config.framing;
        let stream_id = spawned["streamId"].as_str().map(str::to_owned);
        let (drained, cancelled) = tokio::sync::watch::channel(());
        self.agents.lock().insert(
            id.clone(),
            RuntimeAgentEntry {
                workspace_id,
                endpoint: endpoint.clone(),
                state: ExternalAgentProcessState::Running,
                config,
                drained,
                stream_id: stream_id.clone(),
            },
        );
        self.start_event_pump(id.clone(), endpoint, framing, sink, stream_id, cancelled);
        Ok(id)
    }

    async fn send(&self, id: &str, message: &str) -> Result<(), String> {
        let (endpoint, stream_id) = self.entry_snapshot(id)?;
        let framed = if message.ends_with('\n') {
            message.to_string()
        } else {
            format!("{message}\n")
        };
        self.client
            .control(
                &endpoint,
                "agent.send",
                json!({ "id": id, "streamId": stream_id, "message": framed }),
            )
            .await?;
        Ok(())
    }

    async fn kill(&self, id: &str) -> Result<(), String> {
        let (endpoint, stream_id, mut drained) = {
            let agents = self.agents.lock();
            let Some(entry) = agents.get(id) else {
                return Ok(());
            };
            (
                entry.endpoint.clone(),
                entry.stream_id.clone(),
                entry.drained.subscribe(),
            )
        };
        self.client
            .control(
                &endpoint,
                "agent.kill",
                json!({ "id": id, "streamId": stream_id }),
            )
            .await?;
        if stream_id.is_some() {
            // The control reply may beat the final batch to the Host. Entry
            // removal drops the sender only once that batch has been consumed.
            let _ = tokio::time::timeout(Duration::from_secs(10), drained.changed())
                .await
                .map_err(|_| format!("Agent {id} output did not drain after stop"))?;
        } else {
            let mut agents = self.agents.lock();
            if drained.has_changed().is_ok() {
                agents.remove(id);
            }
        }
        Ok(())
    }

    async fn kill_all(&self) -> Result<(), String> {
        let ids: Vec<_> = self.agents.lock().keys().cloned().collect();
        for id in ids {
            self.kill(&id).await?;
        }
        Ok(())
    }

    async fn status(&self, id: &str) -> Option<ExternalAgentProcessState> {
        let (endpoint, _) = self.entry_snapshot(id).ok()?;
        match self
            .client
            .control(&endpoint, "agent.status", json!({ "id": id }))
            .await
        {
            Ok(value) => value
                .get("state")
                .and_then(Value::as_str)
                .map(state_from_wire),
            Err(_) => Some(ExternalAgentProcessState::Failed),
        }
    }

    async fn list(&self) -> Vec<String> {
        self.agents.lock().keys().cloned().collect()
    }

    async fn is_running(&self, id: &str) -> Result<bool, String> {
        Ok(matches!(
            self.status(id).await,
            Some(ExternalAgentProcessState::Running)
        ))
    }

    async fn get_info(&self, id: &str) -> Result<Value, String> {
        let agents = self.agents.lock();
        let entry = agents
            .get(id)
            .ok_or_else(|| format!("Agent {id} not found"))?;
        Ok(json!({
            "id": id,
            "workspaceId": entry.workspace_id,
            "state": format!("{:?}", entry.state),
            "command": entry.config.command,
            "args": entry.config.args,
            "cwd": entry.config.cwd,
            "backend": "workspace-runtime",
        }))
    }

    async fn set_running(&self, id: &str) -> Result<(), String> {
        let mut agents = self.agents.lock();
        let entry = agents
            .get_mut(id)
            .ok_or_else(|| format!("Agent {id} not found"))?;
        entry.state = ExternalAgentProcessState::Running;
        Ok(())
    }

    async fn set_failed(&self, id: &str) -> Result<(), String> {
        let mut agents = self.agents.lock();
        let entry = agents
            .get_mut(id)
            .ok_or_else(|| format!("Agent {id} not found"))?;
        entry.state = ExternalAgentProcessState::Failed;
        Ok(())
    }

    fn kind(&self) -> &'static str {
        "workspace-runtime"
    }
}

pub struct WorkspaceRoutingBackend {
    legacy: Arc<dyn ExecBackend>,
    runtime: Arc<WorkspaceRuntimeBackend>,
    workspaces_root: PathBuf,
    enabled_workspaces: HashSet<String>,
}

impl WorkspaceRoutingBackend {
    pub fn new(
        legacy: Arc<dyn ExecBackend>,
        runtime: Arc<WorkspaceRuntimeBackend>,
        workspaces_root: PathBuf,
        enabled_workspaces: HashSet<String>,
    ) -> Arc<Self> {
        Arc::new(Self {
            legacy,
            runtime,
            workspaces_root,
            enabled_workspaces,
        })
    }

    fn use_runtime(&self, config: &ExternalAgentSpawnConfig) -> bool {
        let Some(cwd) = config.cwd.as_deref() else {
            return false;
        };
        workspace_id_from_cwd(&self.workspaces_root, cwd).is_some_and(|id| {
            self.enabled_workspaces.contains("*") || self.enabled_workspaces.contains(&id)
        })
    }

    fn owner(&self, id: &str) -> &dyn ExecBackend {
        // The runtime forgets a run on exit. A separate routing map would
        // retain every historical id, including ones later reused locally.
        if self.runtime.agents.lock().contains_key(id) {
            self.runtime.as_ref()
        } else {
            self.legacy.as_ref()
        }
    }
}

fn workspace_id_from_cwd(root: &Path, cwd: &str) -> Option<String> {
    let relative = Path::new(cwd).strip_prefix(root).ok()?;
    match relative.components().next()? {
        Component::Normal(value) => Some(value.to_string_lossy().to_string()),
        _ => None,
    }
}

#[async_trait]
impl ExecBackend for WorkspaceRoutingBackend {
    async fn spawn(
        &self,
        config: ExternalAgentSpawnConfig,
        sink: Arc<dyn ExternalAgentEventSink>,
    ) -> Result<String, String> {
        if self.use_runtime(&config) {
            self.runtime.spawn(config, sink).await
        } else {
            self.legacy.spawn(config, sink).await
        }
    }

    async fn send(&self, id: &str, message: &str) -> Result<(), String> {
        self.owner(id).send(id, message).await
    }

    async fn kill(&self, id: &str) -> Result<(), String> {
        self.owner(id).kill(id).await
    }

    async fn kill_all(&self) -> Result<(), String> {
        self.legacy.kill_all().await?;
        self.runtime.kill_all().await
    }

    async fn status(&self, id: &str) -> Option<ExternalAgentProcessState> {
        self.owner(id).status(id).await
    }

    async fn list(&self) -> Vec<String> {
        let mut ids = self.legacy.list().await;
        ids.extend(self.runtime.list().await);
        ids.sort();
        ids.dedup();
        ids
    }

    async fn is_running(&self, id: &str) -> Result<bool, String> {
        self.owner(id).is_running(id).await
    }

    async fn get_info(&self, id: &str) -> Result<Value, String> {
        self.owner(id).get_info(id).await
    }

    async fn set_running(&self, id: &str) -> Result<(), String> {
        self.owner(id).set_running(id).await
    }

    async fn set_failed(&self, id: &str) -> Result<(), String> {
        self.owner(id).set_failed(id).await
    }

    fn kind(&self) -> &'static str {
        "workspace-routing"
    }
}

#[cfg(feature = "workspace-runtime-exec")]
pub fn wrap_with_workspace_runtime_from_env(
    legacy: Arc<dyn ExecBackend>,
) -> Result<Arc<dyn ExecBackend>, String> {
    let enabled: HashSet<String> = std::env::var(WORKSPACE_RUNTIME_WORKSPACES_ENV)
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .collect();
    if enabled.is_empty() {
        return Ok(legacy);
    }
    let workspaces_root = std::env::var(super::container_backend::WORKSPACES_DIR_ENV)
        .map(PathBuf::from)
        .map_err(|_| {
            format!(
                "{} is required when {} is set",
                super::container_backend::WORKSPACES_DIR_ENV,
                WORKSPACE_RUNTIME_WORKSPACES_ENV
            )
        })?;
    let locator = locator_from_env()?.ok_or_else(|| {
        format!(
            "{WORKSPACE_RUNTIME_URL_TEMPLATE_ENV} and {WORKSPACE_RUNTIME_SECRET_DIR_ENV} (or \
             {WORKSPACE_RUNTIME_URL_ENV} and {WORKSPACE_RUNTIME_SECRET_ENV} on loopback) are \
             required for workspace runtimes"
        )
    })?;
    let runtime = WorkspaceRuntimeBackend::new(
        locator,
        HttpWorkspaceRuntimeClient::new(),
        workspaces_root.clone(),
    );
    Ok(WorkspaceRoutingBackend::new(
        legacy,
        runtime,
        workspaces_root,
        enabled,
    ))
}

#[cfg(not(feature = "workspace-runtime-exec"))]
pub fn wrap_with_workspace_runtime_from_env(
    legacy: Arc<dyn ExecBackend>,
) -> Result<Arc<dyn ExecBackend>, String> {
    if std::env::var(WORKSPACE_RUNTIME_WORKSPACES_ENV)
        .ok()
        .is_some_and(|value| !value.trim().is_empty())
    {
        return Err(format!(
            "{WORKSPACE_RUNTIME_WORKSPACES_ENV} is set but this binary was built without `workspace-runtime-exec`"
        ));
    }
    Ok(legacy)
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn workspace_env_uses_original_host_cwd_and_host_namespace() {
        for kind in ["some", "none", "error"] {
            let root = crate::workspace_env_fixture(kind);
            let locator = Arc::new(FakeLocator::default());
            let client = Arc::new(FakeClient::default());
            let backend =
                WorkspaceRuntimeBackend::new(locator, client.clone(), root.path().to_path_buf());
            let cwd = root.path().join("workspace-1/subdir");
            let mut request = config("port-agent", cwd.to_str().unwrap());
            request.env.insert("PORT".into(), "user-port".into());
            let result = backend.spawn(request, Arc::new(Sink)).await;
            if kind == "error" {
                assert!(result.unwrap_err().contains("fixture port range exhausted"));
                assert!(client.calls.lock().is_empty());
                continue;
            }
            result.unwrap();
            {
                let calls = client.calls.lock();
                let payload = &calls.iter().find(|call| call.1 == "agent.spawn").unwrap().2;
                assert_eq!(payload["cwd"], "/workspace/subdir");
                assert_eq!(
                    payload["env"]["PORT"],
                    if kind == "some" { "41000" } else { "user-port" }
                );
                if kind == "some" {
                    assert_eq!(payload["env"]["COGNIA_PORT"], "41000");
                    assert_eq!(payload["env"]["COGNIA_PORT_COUNT"], "10");
                } else {
                    assert!(payload["env"].get("COGNIA_PORT").is_none());
                }
            }
            backend.kill("port-agent").await.unwrap();
        }
    }

    #[tokio::test]
    async fn real_provider_frontend_leases_reach_workspace_runtime_unchanged() {
        for kind in ["project-root", "desktop-session"] {
            let (root, expected) = crate::real_workspace_env_fixture(kind);
            let cwd = root.path().join("workspace-1/subdir");
            std::fs::create_dir_all(&cwd).unwrap();
            let client = Arc::new(FakeClient::default());
            let backend = WorkspaceRuntimeBackend::new(
                Arc::new(FakeLocator::default()),
                client.clone(),
                root.path().to_path_buf(),
            );
            let mut request = config("real-port-agent", cwd.to_str().unwrap());
            request.env.insert("PORT".into(), "user-port".into());
            backend.spawn(request, Arc::new(Sink)).await.unwrap();
            {
                let calls = client.calls.lock();
                let payload = &calls.iter().find(|call| call.1 == "agent.spawn").unwrap().2;
                assert_eq!(payload["cwd"], "/workspace/subdir");
                for (key, value) in expected {
                    assert_eq!(payload["env"][key], value);
                }
            }
            backend.kill("real-port-agent").await.unwrap();
        }
    }

    use super::*;
    use crate::process::{ExternalAgentEventSink, ExternalAgentSpawnConfig};
    use async_trait::async_trait;
    use parking_lot::Mutex;
    use serde_json::{json, Value};
    use std::{collections::HashMap, path::PathBuf, sync::Arc};

    /// The HTTP client is stateless by design (see `HttpWorkspaceRuntimeClient`).
    /// This pins the reason, because the obvious "cache one client in a field"
    /// refactor silently reintroduces the bug.
    ///
    /// One test, not two: the proxy policy is process-wide, so separate tests
    /// in the same binary would race each other's `apply`/`block`.
    #[cfg(feature = "workspace-runtime-exec")]
    #[test]
    fn builds_a_client_per_target_and_fails_closed_without_a_policy() {
        use cognia_net::proxy_config::{
            apply_current, block_current, ProxyConfig, ProxyError, ProxyErrorCode,
        };

        use super::HttpWorkspaceRuntimeClient;

        let client = HttpWorkspaceRuntimeClient::new();

        // Fail-closed: a blocked policy must not yield a client that quietly
        // goes direct around the proxy the user configured.
        block_current(ProxyError::new(
            ProxyErrorCode::ProxyCredentialUnavailable,
            "test",
        ));
        let error = client
            .client_for("http://runtime-a:27910/v1/health")
            .expect_err("a blocked policy must not yield a client");
        assert!(error.contains("runtime proxy policy"), "got: {error}");

        apply_current(ProxyConfig::default()).unwrap();
        assert!(client.client_for("http://runtime-a:27910/v1/health").is_ok());
        // A different workspace is a different target origin, so it gets its own
        // pooled entry under the current policy revision.
        assert!(client.client_for("http://runtime-b:27910/v1/health").is_ok());
        assert_eq!(client.clients.lock().len(), 2);

        // A later policy block must never return a previously cached client.
        block_current(ProxyError::new(
            ProxyErrorCode::ProxyCredentialUnavailable,
            "revoked",
        ));
        assert!(client.client_for("http://runtime-a:27910/v1/health").is_err());
        apply_current(ProxyConfig::default()).unwrap();
    }

    #[test]
    fn member_runtime_uses_the_node_partition_vector_and_only_its_own_secret() {
        let key = member_runtime_partition_key("org", "alice", "project_1", 42).unwrap();
        assert_eq!(key, "wrt_0693fb282b9a1d52360a98c6_g42");
        for other in [
            member_runtime_partition_key("org", "bob", "project_1", 42),
            member_runtime_partition_key("org", "alice", "project_1", 43),
            member_runtime_partition_key("other", "alice", "project_1", 42),
        ] {
            assert_ne!(other.unwrap(), key);
        }
        assert!(member_runtime_partition_key("org", "alice", "../project", 42).is_err());
        assert!(member_runtime_partition_key("org", "alice", "project_1", 0).is_err());
        let locator = EnvironmentWorkspaceRuntimeLocator::new(
            "https://runtime.test/{workspaceId}".into(),
            PathBuf::from("/secrets"),
        );
        assert_eq!(
            locator.member_endpoint_paths(&key).unwrap(),
            (
                format!("https://runtime.test/{key}"),
                vec![PathBuf::from("/secrets").join(&key)]
            )
        );
        assert!(locator.member_endpoint_paths("project_1").is_err());
        for template in [
            "https://shared",
            "https://shared/#{workspaceId}",
            "https://shared/{workspaceId}/..",
        ] {
            assert!(EnvironmentWorkspaceRuntimeLocator::new(
                template.into(),
                PathBuf::from("/secrets")
            )
            .member_endpoint_paths(&key)
            .is_err());
        }
    }

    #[derive(Default)]
    struct FakeLocator {
        requested: Mutex<Vec<String>>,
    }

    #[async_trait]
    impl WorkspaceRuntimeLocator for FakeLocator {
        async fn locate(&self, workspace_id: &str) -> Result<WorkspaceRuntimeEndpoint, String> {
            self.requested.lock().push(workspace_id.to_string());
            Ok(WorkspaceRuntimeEndpoint {
                partition_key: None,
                base_url: format!("http://runtime-{workspace_id}:27910"),
                secret: "s".repeat(32),
            })
        }
    }

    #[derive(Default)]
    struct FakeClient {
        calls: Mutex<Vec<(String, String, Value)>>,
        /// Commands `agent.resolve` finds nothing for.
        missing: Mutex<HashSet<String>>,
    }

    #[async_trait]
    impl WorkspaceRuntimeClient for FakeClient {
        async fn control(
            &self,
            endpoint: &WorkspaceRuntimeEndpoint,
            operation: &str,
            payload: Value,
        ) -> Result<Value, String> {
            self.calls.lock().push((
                endpoint.base_url.clone(),
                operation.to_string(),
                payload.clone(),
            ));
            Ok(match operation {
                "agent.resolve" => {
                    let command = payload["command"].as_str().unwrap_or_default();
                    let path = (!self.missing.lock().contains(command))
                        .then(|| format!("/cognia/glibc/bin/{command}"));
                    json!({ "command": command, "path": path })
                }
                "agent.spawn" => json!({ "id": payload["id"], "state": "running" }),
                "agent.status" => json!({ "id": payload["id"], "state": "running" }),
                "agent.list" => json!([]),
                _ => Value::Null,
            })
        }

        async fn events(
            &self,
            _endpoint: &WorkspaceRuntimeEndpoint,
            after: u64,
            _session_id: Option<&str>,
        ) -> Result<WorkspaceRuntimeEvents, String> {
            Ok(WorkspaceRuntimeEvents::without_cursor(after, Vec::new()))
        }
    }

    #[derive(Default)]
    struct Sink;
    impl ExternalAgentEventSink for Sink {
        fn stdout_line(&self, _agent_id: &str, _line: &str) {}
        fn stderr_line(&self, _agent_id: &str, _line: &str) {}
        fn exited(&self, _agent_id: &str, _code: Option<i32>, _signal: Option<String>) {}
    }

    fn config(id: &str, cwd: &str) -> ExternalAgentSpawnConfig {
        ExternalAgentSpawnConfig {
            id: id.into(),
            command: "codex-acp".into(),
            args: vec!["--stdio".into()],
            env: HashMap::from([("TOKEN".into(), "secret".into())]),
            cwd: Some(cwd.into()),
            framing: Default::default(),
            sandbox_policy: Default::default(),
            sandbox: None,
        }
    }

    #[tokio::test]
    async fn routes_full_agent_lifecycle_to_one_persistent_workspace_runtime() {
        let locator = Arc::new(FakeLocator::default());
        let client = Arc::new(FakeClient::default());
        let backend = WorkspaceRuntimeBackend::new(
            locator.clone(),
            client.clone(),
            PathBuf::from("/workspaces"),
        );
        let sink: Arc<dyn ExternalAgentEventSink> = Arc::new(Sink);

        backend
            .spawn(config("agent-1", "/workspaces/ws-a"), sink.clone())
            .await
            .expect("spawn first agent");
        backend
            .spawn(config("agent-2", "/workspaces/ws-a/subdir"), sink)
            .await
            .expect("spawn second agent");
        backend.send("agent-1", "hello").await.expect("send");
        assert_eq!(
            backend.status("agent-1").await,
            Some(crate::process::ExternalAgentProcessState::Running)
        );
        backend.kill("agent-1").await.expect("kill");

        let calls = client.calls.lock();
        let operations: Vec<&str> = calls.iter().map(|call| call.1.as_str()).collect();
        assert_eq!(
            operations[..5],
            ["agent.resolve", "agent.spawn", "agent.resolve", "agent.spawn", "agent.send"]
        );
        assert_eq!(calls[0].2["command"], "codex-acp");
        assert_eq!(calls[0].2["cwd"], "/workspace");
        assert_eq!(calls[1].2["command"], "codex-acp");
        assert!(calls.iter().any(|(_, op, _)| op == "agent.kill"));
        assert!(locator.requested.lock().iter().all(|id| id == "ws-a"));
        assert_eq!(backend.kind(), "workspace-runtime");
    }

    #[tokio::test]
    async fn an_agent_the_runtime_has_no_cli_for_is_refused_before_it_starts() {
        let client = Arc::new(FakeClient::default());
        client.missing.lock().insert("codex-acp".into());
        let backend = WorkspaceRuntimeBackend::new(
            Arc::new(FakeLocator::default()),
            client.clone(),
            PathBuf::from("/workspaces"),
        );
        let mut agent = config("agent-1", "/workspaces/ws-a");
        agent.env.insert("PATH".into(), "/opt/tools/bin".into());
        let error = backend.spawn(agent, Arc::new(Sink)).await.unwrap_err();
        assert!(error.starts_with(WORKSPACE_RUNTIME_COMMAND_MISSING), "{error}");
        assert!(error.contains("`codex-acp`"), "{error}");
        let calls = client.calls.lock();
        assert_eq!(calls.len(), 1, "nothing was spawned");
        assert_eq!(calls[0].1, "agent.resolve");
        // The probe looks the command up along the PATH the agent would get.
        assert_eq!(calls[0].2["env"]["PATH"], "/opt/tools/bin");
        assert!(backend.list().await.is_empty());
    }

    #[tokio::test]
    async fn rejects_cwd_outside_the_workspace_root() {
        let backend = WorkspaceRuntimeBackend::new(
            Arc::new(FakeLocator::default()),
            Arc::new(FakeClient::default()),
            PathBuf::from("/workspaces"),
        );
        let result = backend
            .spawn(config("agent-1", "/tmp/escape"), Arc::new(Sink))
            .await;
        assert!(result.unwrap_err().contains("outside the workspace root"));
    }

    #[tokio::test]
    async fn environment_locator_reads_the_secret_name_deployments_actually_write() {
        // `entrypoint.sh` writes `/runtime-secrets/$COGNIA_WORKSPACE_ID` and a
        // k8s Secret projects `--from-literal=<workspace-id>=…` under that same
        // bare key. Requiring `<id>.secret` — as this locator once did — made
        // both documented deployments unable to resolve a runtime at all.
        let dir = tempfile::tempdir().expect("tempdir");
        let locator = EnvironmentWorkspaceRuntimeLocator::new(
            "http://runtime-{workspace_id}:27910".into(),
            dir.path().to_path_buf(),
        );
        std::fs::write(dir.path().join("ws-a"), format!("{}\n", "s".repeat(40))).expect("write");
        let endpoint = locator.locate("ws-a").await.expect("locate");
        assert_eq!(endpoint.base_url, "http://runtime-ws-a:27910");
        assert_eq!(endpoint.secret, "s".repeat(40));

        // The suffixed name stays readable for anyone who placed files to
        // satisfy the old code.
        std::fs::write(dir.path().join("ws-b.secret"), "t".repeat(40)).expect("write");
        assert_eq!(
            locator.locate("ws-b").await.expect("locate").secret,
            "t".repeat(40)
        );

        let error = locator.locate("ws-c").await.unwrap_err();
        assert!(error.contains("ws-c"), "{error}");
        assert!(error.contains("ws-c.secret"), "{error}");
    }

    #[tokio::test]
    async fn environment_locator_refuses_a_short_secret() {
        let dir = tempfile::tempdir().expect("tempdir");
        let locator = EnvironmentWorkspaceRuntimeLocator::new(
            "http://runtime-{workspace_id}:27910".into(),
            dir.path().to_path_buf(),
        );
        std::fs::write(dir.path().join("ws-a"), "too-short").expect("write");
        let error = locator.locate("ws-a").await.unwrap_err();
        assert!(error.contains("at least 32 characters"), "{error}");
    }

    #[test]
    fn loopback_locator_refuses_anything_a_lan_could_reach() {
        let secret = "s".repeat(40);
        for routable in [
            "http://runtime-a:27910",
            "http://10.0.0.5:27910",
            "http://0.0.0.0:27910",
            "https://runtime.example.com",
            "http://192.168.1.20:27910",
        ] {
            let error = LoopbackWorkspaceRuntimeLocator::new(routable.into(), secret.clone())
                .expect_err(routable);
            assert!(error.contains("loopback"), "{routable}: {error}");
        }
        for loopback in [
            "http://127.0.0.1:27910",
            "http://127.2.3.4:27910",
            "http://localhost:27910",
            "http://LOCALHOST:27910",
            "http://[::1]:27910",
        ] {
            LoopbackWorkspaceRuntimeLocator::new(loopback.into(), secret.clone()).expect(loopback);
        }
        assert!(LoopbackWorkspaceRuntimeLocator::new(
            "ws://127.0.0.1:27910".into(),
            secret.clone()
        )
        .is_err());
        assert!(LoopbackWorkspaceRuntimeLocator::new(
            "http://user:pass@127.0.0.1:27910".into(),
            secret.clone()
        )
        .is_err());
        assert!(LoopbackWorkspaceRuntimeLocator::new(
            "http://127.0.0.1:27910".into(),
            "short".into()
        )
        .is_err());
    }

    #[tokio::test]
    async fn loopback_locator_serves_every_workspace_from_one_runtime() {
        // The single-runtime topology is the point: a dev machine has one
        // browser process and the workspace id is a project id minted at run
        // time, so there is nothing to look up per workspace.
        let locator =
            LoopbackWorkspaceRuntimeLocator::new("http://127.0.0.1:27910/".into(), "s".repeat(40))
                .expect("locator");
        let first = locator.locate("default").await.expect("locate");
        let second = locator
            .locate("019217ab-0000-7000-8000-000000000000")
            .await
            .expect("locate");
        assert_eq!(first.base_url, "http://127.0.0.1:27910");
        assert_eq!(second.base_url, first.base_url);
        assert_eq!(second.secret, first.secret);
    }

    #[tokio::test]
    async fn locator_from_env_prefers_the_single_url_and_reports_half_configurations() {
        let _guard = crate::test_env_lock::env_lock().await;
        // `Arc<dyn WorkspaceRuntimeLocator>` is not `Debug`, so `unwrap_err`
        // is unavailable on this Result.
        fn env_error() -> String {
            match locator_from_env() {
                Err(error) => error,
                Ok(_) => panic!("expected a configuration error"),
            }
        }
        for key in [
            WORKSPACE_RUNTIME_URL_ENV,
            WORKSPACE_RUNTIME_SECRET_ENV,
            WORKSPACE_RUNTIME_URL_TEMPLATE_ENV,
            WORKSPACE_RUNTIME_SECRET_DIR_ENV,
        ] {
            std::env::remove_var(key);
        }
        assert!(matches!(locator_from_env(), Ok(None)));

        std::env::set_var(
            WORKSPACE_RUNTIME_URL_TEMPLATE_ENV,
            "http://rt-{workspace_id}:27910",
        );
        let error = env_error();
        assert!(error.contains(WORKSPACE_RUNTIME_SECRET_DIR_ENV), "{error}");
        std::env::set_var(WORKSPACE_RUNTIME_SECRET_DIR_ENV, "/run/secrets");
        assert!(matches!(locator_from_env(), Ok(Some(_))));

        // The loopback pair wins when both are present: it is the development
        // override, and a dev machine also carries the deployment defaults in
        // its environment more often than not.
        std::env::set_var(WORKSPACE_RUNTIME_URL_ENV, "http://127.0.0.1:27910");
        let error = env_error();
        assert!(error.contains(WORKSPACE_RUNTIME_SECRET_ENV), "{error}");
        std::env::set_var(WORKSPACE_RUNTIME_SECRET_ENV, "s".repeat(40));
        let locator = match locator_from_env() {
            Ok(Some(locator)) => locator,
            _ => panic!("the loopback pair must configure a locator"),
        };
        assert_eq!(
            locator.locate("anything").await.expect("locate").base_url,
            "http://127.0.0.1:27910"
        );

        std::env::set_var(WORKSPACE_RUNTIME_URL_ENV, "http://runtime-a:27910");
        assert!(env_error().contains("loopback"));

        for key in [
            WORKSPACE_RUNTIME_URL_ENV,
            WORKSPACE_RUNTIME_SECRET_ENV,
            WORKSPACE_RUNTIME_URL_TEMPLATE_ENV,
            WORKSPACE_RUNTIME_SECRET_DIR_ENV,
        ] {
            std::env::remove_var(key);
        }
    }

    #[test]
    fn environment_locator_rejects_unsafe_workspace_ids() {
        let locator = EnvironmentWorkspaceRuntimeLocator::new(
            "http://runtime-{workspace_id}:27910".into(),
            PathBuf::from("/run/secrets/workspace-runtimes"),
        );
        assert!(locator.endpoint_paths("../escape").is_err());
        assert!(locator.endpoint_paths("ws-safe_1").is_ok());
    }

    #[test]
    fn gradual_router_selects_only_explicitly_enabled_workspaces() {
        struct KindBackend(&'static str);
        #[async_trait]
        impl crate::exec_backend::ExecBackend for KindBackend {
            async fn spawn(
                &self,
                config: ExternalAgentSpawnConfig,
                _sink: Arc<dyn ExternalAgentEventSink>,
            ) -> Result<String, String> {
                Ok(config.id)
            }
            async fn send(&self, _id: &str, _message: &str) -> Result<(), String> {
                Ok(())
            }
            async fn kill(&self, _id: &str) -> Result<(), String> {
                Ok(())
            }
            async fn kill_all(&self) -> Result<(), String> {
                Ok(())
            }
            async fn status(&self, _id: &str) -> Option<crate::process::ExternalAgentProcessState> {
                Some(crate::process::ExternalAgentProcessState::Running)
            }
            async fn list(&self) -> Vec<String> {
                Vec::new()
            }
            async fn is_running(&self, _id: &str) -> Result<bool, String> {
                Ok(true)
            }
            async fn get_info(&self, _id: &str) -> Result<Value, String> {
                Ok(json!({ "kind": self.0 }))
            }
            async fn set_running(&self, _id: &str) -> Result<(), String> {
                Ok(())
            }
            async fn set_failed(&self, _id: &str) -> Result<(), String> {
                Ok(())
            }
            fn kind(&self) -> &'static str {
                self.0
            }
        }
        let router = WorkspaceRoutingBackend::new(
            Arc::new(KindBackend("legacy")),
            WorkspaceRuntimeBackend::new(
                Arc::new(FakeLocator::default()),
                Arc::new(FakeClient::default()),
                PathBuf::from("/workspaces"),
            ),
            PathBuf::from("/workspaces"),
            HashSet::from(["ws-enabled".to_string()]),
        );
        assert!(router.use_runtime(&config("a", "/workspaces/ws-enabled")));
        assert!(!router.use_runtime(&config("b", "/workspaces/ws-legacy")));
    }

    #[test]
    fn runtime_events_deserialize_browser_and_audit_entries() {
        let parsed: Vec<WorkspaceRuntimeEvent> = serde_json::from_value(json!([
            {
                "sequence": 1,
                "kind": "runtime.operation",
                "operation": "browser.navigate"
            },
            {
                "sequence": 2,
                "kind": "browser.event",
                "type": "dialog.opened",
                "sessionId": "s-1",
                "pageId": "p-1",
                "dialog": { "type": "alert", "message": "hi" }
            }
        ]))
        .expect("deserialize events");
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].kind, "");
        assert_eq!(parsed[1].kind, "dialog.opened");
        assert_eq!(parsed[1].session_id.as_deref(), Some("s-1"));
        assert_eq!(parsed[1].extra["dialog"]["message"], "hi");
    }

    #[cfg(feature = "workspace-runtime-exec")]
    #[test]
    fn an_answer_that_is_not_the_envelope_asked_for_is_a_protocol_error() {
        let decode = |status: u16, body: &str| {
            decode_envelope("control browser.pages", status, body.as_bytes(), "result")
                .map(|mut envelope| envelope.remove("payload").unwrap())
        };
        // An empty result is a result.
        assert_eq!(
            decode(200, r#"{"version":1,"type":"result","payload":null}"#).unwrap(),
            Value::Null
        );
        for (status, body) in [
            (200, r#"{"version":1,"type":"result"}"#),
            (200, r#"{"version":1,"type":"events","payload":[]}"#),
            (200, r#"{"version":2,"type":"result","payload":[]}"#),
            (200, r#"{"type":"result","payload":[]}"#),
            (200, r#"[]"#),
            (200, "<html>"),
            (502, "<html>"),
            (500, r#"{"message":"no code"}"#),
        ] {
            let error = decode(status, body).unwrap_err();
            assert_eq!(
                runtime_error_code(&error),
                Some(WORKSPACE_RUNTIME_PROTOCOL_ERROR),
                "{body}"
            );
        }
        for (status, code) in [
            (400, "browser_option_invalid"),
            (409, "browser_profile_in_use"),
            (500, "runtime_error"),
            (503, "runtime_draining"),
        ] {
            let error = decode(status, &json!({ "code": code }).to_string()).unwrap_err();
            assert_eq!(runtime_error_code(&error), Some(code));
            assert!(error.contains(&status.to_string()));
        }
        assert_eq!(runtime_error_code("runtime control request failed: x"), None);
    }

    #[cfg(feature = "workspace-runtime-exec")]
    #[test]
    fn an_events_answer_carries_its_cursor_and_gap() {
        let decode = |body: Value| decode_events(4, 200, body.to_string().as_bytes());
        let event = json!({ "sequence": 9, "type": "pages.changed", "sessionId": "s" });
        let batch = decode(json!({
            "version": 1, "type": "events", "payload": [event], "cursor": 12, "gap": true
        }))
        .unwrap();
        assert_eq!((batch.events.len(), batch.cursor, batch.gap), (1, 12, true));
        // A restarted runtime numbers its events from 1 again.
        let batch = decode(json!({
            "version": 1, "type": "events", "payload": [], "cursor": 0, "gap": true
        }))
        .unwrap();
        assert_eq!((batch.cursor, batch.gap), (0, true));
        // An image older than the cursor.
        let batch = decode(json!({ "version": 1, "type": "events", "payload": [event] })).unwrap();
        assert_eq!((batch.cursor, batch.gap), (9, false));
        let batch = decode(json!({ "version": 1, "type": "events", "payload": [] })).unwrap();
        assert_eq!((batch.cursor, batch.gap), (4, false));
        for body in [
            json!({ "version": 1, "type": "events" }),
            json!({ "version": 1, "type": "events", "payload": null }),
            json!({ "version": 1, "type": "result", "payload": [] }),
            json!({ "version": 3, "type": "events", "payload": [] }),
        ] {
            let error = decode(body.clone()).unwrap_err();
            assert_eq!(
                runtime_error_code(&error),
                Some(WORKSPACE_RUNTIME_PROTOCOL_ERROR),
                "{body}"
            );
        }
    }

    /// The real runtime server, so the client is checked against what the
    /// service sends rather than against a copy of it.
    #[cfg(feature = "workspace-runtime-exec")]
    #[tokio::test]
    async fn the_client_reads_sessions_gaps_and_a_drain_from_the_real_runtime() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        cognia_net::proxy_config::ensure_crypto_provider();
        let source = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../services/workspace-runtime/src/runtime-server.mjs");
        let program = r#"
            const { createRuntimeServer, RuntimeEventJournal } = await import(process.argv[1])
            const { createInterface } = await import("node:readline")
            const eventJournal = new RuntimeEventJournal(4)
            const browserService = {
              listPages: async () => [],
              getPage: async () => { throw new Error("page crashed") },
              closeAll: () => new Promise(() => {}),
            }
            const runtime = createRuntimeServer({ secret: "x".repeat(32), browserService, eventJournal })
            const { port } = await runtime.listen(0, "127.0.0.1")
            console.log(port)
            createInterface({ input: process.stdin }).on("line", (line) => {
              if (line === "stop") void runtime.close()
              else eventJournal.publish(JSON.parse(line))
              console.log("ok")
            })
        "#;
        let mut node = tokio::process::Command::new("node")
            .args(["--input-type=module", "-e", program, "--"])
            .arg(url::Url::from_file_path(source.canonicalize().unwrap()).unwrap().as_str())
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("node");
        let mut stdin = node.stdin.take().unwrap();
        let mut lines = BufReader::new(node.stdout.take().unwrap()).lines();
        let port = lines.next_line().await.unwrap().expect("port");
        let endpoint = WorkspaceRuntimeEndpoint {
            base_url: format!("http://127.0.0.1:{port}"),
            secret: "x".repeat(32),
            partition_key: None,
        };
        let client = HttpWorkspaceRuntimeClient::new();
        for session in ["a", "b", "a b&c", "b", "b", "b"] {
            let event = json!({ "type": "pages.changed", "sessionId": session });
            stdin.write_all(format!("{event}
").as_bytes()).await.unwrap();
            lines.next_line().await.unwrap();
        }
        let batch = client.events(&endpoint, 2, Some("a b&c")).await.unwrap();
        assert_eq!(
            batch.events.iter().map(|e| e.sequence).collect::<Vec<_>>(),
            [3]
        );
        assert_eq!((batch.cursor, batch.gap), (6, false));
        assert!(client.events(&endpoint, 0, Some("a")).await.unwrap().gap);
        assert!(client.events(&endpoint, 99, None).await.unwrap().gap);
        let code = |result: Result<Value, String>| {
            runtime_error_code(&result.unwrap_err()).map(str::to_owned)
        };
        let control = |operation: &'static str| {
            client.control(&endpoint, operation, json!({ "sessionId": "a" }))
        };
        assert_eq!(control("browser.pages").await.unwrap(), json!([]));
        assert_eq!(code(control("browser.page").await).as_deref(), Some("runtime_error"));
        assert!(client.healthy(&endpoint).await.unwrap());
        stdin.write_all(b"stop
").await.unwrap();
        lines.next_line().await.unwrap();
        assert!(!client.healthy(&endpoint).await.unwrap());
        assert_eq!(code(control("browser.pages").await).as_deref(), Some("runtime_draining"));
    }

    #[cfg(feature = "workspace-runtime-exec")]
    #[test]
    fn http_runtime_client_derives_origin_keys_and_per_op_timeouts() {
        assert_eq!(
            HttpWorkspaceRuntimeClient::origin_key("http://127.0.0.1:27910/v1/media/s1?after=1"),
            "http://127.0.0.1:27910"
        );
        assert_eq!(
            HttpWorkspaceRuntimeClient::control_timeout("browser.screencast.ack"),
            Duration::from_secs(2)
        );
        assert_eq!(
            HttpWorkspaceRuntimeClient::control_timeout("browser.screencast.stop"),
            Duration::from_secs(10)
        );
        assert_eq!(
            HttpWorkspaceRuntimeClient::control_timeout("agent.events"),
            HttpWorkspaceRuntimeClient::POLL_TIMEOUT
        );
        assert_eq!(
            HttpWorkspaceRuntimeClient::control_timeout("browser.navigate"),
            Duration::from_secs(180)
        );
    }

    #[test]
    fn lf_line_buffer_reassembles_split_json_chunks_without_splitting_u2028() {
        let mut buf = String::new();
        assert!(push_lf_lines(&mut buf, "{\"text\":\"a\u{2028}").is_empty());
        assert_eq!(
            push_lf_lines(&mut buf, "b\"}\r\n{\"tail\":1}"),
            vec!["{\"text\":\"a\u{2028}b\"}".to_string()]
        );
        assert_eq!(flush_lf_line(&mut buf), Some("{\"tail\":1}".to_string()));
    }

    #[tokio::test]
    async fn scoped_stream_drains_raw_bytes_before_kill_returns() {
        #[derive(Default)]
        struct Stream {
            stopped: tokio::sync::Notify,
            ack: tokio::sync::Notify,
            output: Mutex<Vec<u8>>,
            exited: AtomicBool,
        }
        #[async_trait]
        impl WorkspaceRuntimeClient for Stream {
            async fn control(
                &self,
                _: &WorkspaceRuntimeEndpoint,
                operation: &str,
                payload: Value,
            ) -> Result<Value, String> {
                match operation {
                    "agent.resolve" => Ok(json!({ "path": "/bin/agent" })),
                    "agent.spawn" => {
                        assert_eq!(payload["outputStream"], true);
                        assert_eq!(payload["rawStdout"], true);
                        Ok(json!({ "streamId": "first-run" }))
                    }
                    "agent.kill" => {
                        assert_eq!(payload["streamId"], "first-run");
                        self.stopped.notify_one();
                        Ok(Value::Null)
                    }
                    "agent.events" => {
                        assert_eq!(payload["streamId"], "first-run");
                        if payload["after"] == 2 {
                            self.ack.notify_one();
                            return Ok(json!([]));
                        }
                        self.stopped.notified().await;
                        Ok(json!([
                            {"type":"stdout","sequence":1,"agentId":"a","encoding":"base64","data":"/wAK"},
                            {"type":"exit","sequence":2,"agentId":"a","code":0}
                        ]))
                    }
                    _ => panic!("unexpected operation {operation}"),
                }
            }
            async fn events(
                &self,
                _: &WorkspaceRuntimeEndpoint,
                _: u64,
                _: Option<&str>,
            ) -> Result<WorkspaceRuntimeEvents, String> {
                panic!("scoped stream must not consume the shared journal")
            }
        }
        impl ExternalAgentEventSink for Stream {
            fn stdout_line(&self, _: &str, _: &str) {
                panic!("expected raw bytes")
            }
            fn stdout_raw(&self, _: &str, data: &str) {
                self.output.lock().extend(BASE64.decode(data).unwrap());
            }
            fn stderr_line(&self, _: &str, _: &str) {}
            fn exited(&self, _: &str, _: Option<i32>, _: Option<String>) {
                assert_eq!(*self.output.lock(), [255, 0, 10]);
                self.exited.store(true, Ordering::SeqCst);
            }
        }
        let stream = Arc::new(Stream::default());
        let backend = WorkspaceRuntimeBackend::new(
            Arc::new(FakeLocator::default()),
            stream.clone(),
            PathBuf::from("/workspaces"),
        );
        let mut cfg = config("a", "/workspaces/ws-a");
        cfg.framing = ExternalAgentStdoutFraming::Raw;
        backend.spawn(cfg, stream.clone()).await.unwrap();
        backend.kill("a").await.unwrap();
        assert!(stream.exited.load(Ordering::SeqCst));
        tokio::time::timeout(Duration::from_secs(1), stream.ack.notified())
            .await
            .unwrap();
        assert!(backend.list().await.is_empty());
    }

    #[tokio::test]
    async fn send_terminates_frames_with_newline_and_raw_framing_emits_stdout_raw() {
        struct RecordingClient {
            calls: Mutex<Vec<(String, Value)>>,
            events: Mutex<Vec<WorkspaceRuntimeEvent>>,
        }
        #[async_trait]
        impl WorkspaceRuntimeClient for RecordingClient {
            async fn control(
                &self,
                _endpoint: &WorkspaceRuntimeEndpoint,
                operation: &str,
                payload: Value,
            ) -> Result<Value, String> {
                self.calls.lock().push((operation.to_string(), payload));
                Ok(json!({ "ok": true }))
            }
            async fn events(
                &self,
                _endpoint: &WorkspaceRuntimeEndpoint,
                since: u64,
                _session_id: Option<&str>,
            ) -> Result<WorkspaceRuntimeEvents, String> {
                let all = self.events.lock();
                let fresh = all.iter().filter(|e| e.sequence > since).cloned();
                Ok(WorkspaceRuntimeEvents::without_cursor(since, fresh.collect()))
            }
        }
        #[derive(Default)]
        struct CaptureSink {
            raw: Mutex<Vec<String>>,
            lines: Mutex<Vec<String>>,
            exited: AtomicBool,
        }
        impl ExternalAgentEventSink for CaptureSink {
            fn stdout_line(&self, _agent_id: &str, line: &str) {
                self.lines.lock().push(line.to_string());
            }
            fn stdout_raw(&self, _agent_id: &str, base64: &str) {
                self.raw.lock().push(base64.to_string());
            }
            fn stderr_line(&self, _agent_id: &str, _line: &str) {}
            fn exited(&self, _agent_id: &str, _code: Option<i32>, _signal: Option<String>) {
                self.exited.store(true, Ordering::SeqCst);
            }
        }

        let client = Arc::new(RecordingClient {
            calls: Mutex::new(Vec::new()),
            events: Mutex::new(vec![
                WorkspaceRuntimeEvent {
                    sequence: 1,
                    kind: "stdout".into(),
                    agent_id: Some("pi-raw".into()),
                    data: Some("{\"a\":1}\n".into()),
                    code: None,
                    signal: None,
                    state: None,
                    session_id: None,
                    extra: serde_json::Map::new(),
                },
                WorkspaceRuntimeEvent {
                    sequence: 2,
                    kind: "exit".into(),
                    agent_id: Some("pi-raw".into()),
                    data: None,
                    code: Some(0),
                    signal: None,
                    state: None,
                    session_id: None,
                    extra: serde_json::Map::new(),
                },
            ]),
        });
        let backend = WorkspaceRuntimeBackend::new(
            Arc::new(FakeLocator::default()),
            client.clone(),
            PathBuf::from("/workspaces"),
        );
        let sink = Arc::new(CaptureSink::default());
        let mut spawn_cfg = config("pi-raw", "/workspaces/ws-a");
        spawn_cfg.framing = ExternalAgentStdoutFraming::Raw;
        backend.spawn(spawn_cfg, sink.clone()).await.expect("spawn");
        backend
            .send("pi-raw", "{\"type\":\"get_state\"}")
            .await
            .expect("send");

        let send_call = client
            .calls
            .lock()
            .iter()
            .find(|(op, _)| op == "agent.send")
            .cloned()
            .expect("agent.send call");
        assert_eq!(send_call.1["message"], "{\"type\":\"get_state\"}\n");

        for _ in 0..20 {
            if sink.exited.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        assert!(sink.lines.lock().is_empty());
        let decoded = sink
            .raw
            .lock()
            .iter()
            .map(|b64| String::from_utf8(BASE64.decode(b64).unwrap()).unwrap())
            .collect::<String>();
        assert_eq!(decoded, "{\"a\":1}\n");
        assert!(backend.list().await.is_empty());
        backend
            .spawn(config("pi-raw", "/workspaces/ws-a"), sink)
            .await
            .expect("a drained run releases its id");
    }
}
