//! Endpoints of plugins (ADR-0279): a program, an HTTP address or an MCP
//! service on the user's side that a plugin may use after the user picked it.
//!
//! A manifest can name a program or the shape of a request, but not where they
//! are on this machine. The user supplies that part, and the Host records it
//! here, one file per account and plugin. Everything a plugin does through
//! `ctx.endpoints` is checked against that record in this module. The plugin
//! names an endpoint and never learns its path or address.
//!
//! The record belongs to this machine. It is not synced and not backed up.

use std::collections::{BTreeMap, HashMap};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use cognia_terminal::path_scan::{augmented_user_path, find_programs, is_program};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::oneshot;
use url::Url;

use crate::api_bridge::{payload_str, PluginApiError};
use crate::{PluginError, PluginRuntimeState, Result};

pub const PROGRAM_PERMISSION: &str = "endpoint:program";
pub const HTTP_PERMISSION: &str = "endpoint:http";
pub const MCP_PERMISSION: &str = "endpoint:mcp";

/// Where the Host keeps MCP sign-ins, also those of endpoints. The client that
/// writes them is `cognia-companion-rpc`, which is above this crate.
pub const MCP_OAUTH_SERVICE: &str = "com.cognia.mcp-oauth/v1";

const GRANTS_FILE: &str = "endpoints.json";
const MAX_DECLARATIONS: usize = 16;
const MAX_GRANTS: usize = 64;
const MAX_CANDIDATES: usize = 8;
const MAX_ARGS: usize = 256;
const MAX_LABEL_CHARS: usize = 80;
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS: u64 = 20_000;
const MAX_TIMEOUT_MS: u64 = 120_000;
/// How long a confirmed action may call what it was confirmed for.
const ACTION_TTL: Duration = Duration::from_secs(10 * 60);
/// A cancellation that arrives before its call is kept this long.
const EARLY_CANCEL_TTL: Duration = Duration::from_secs(30);

/// Variables that a program may need to find its own files. None is a secret.
/// Everything else in the Host's environment stays here.
const PASSED_ENV: &[&str] = &[
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_RUNTIME_DIR",
    #[cfg(windows)]
    "SystemRoot",
    #[cfg(windows)]
    "USERPROFILE",
    #[cfg(windows)]
    "APPDATA",
    #[cfg(windows)]
    "LOCALAPPDATA",
    #[cfg(windows)]
    "TEMP",
    #[cfg(windows)]
    "TMP",
    #[cfg(windows)]
    "PATHEXT",
];

// ---------------------------------------------------------------------------
// Declarations
// ---------------------------------------------------------------------------

/// What an operation may change. The order is the order of severity.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Risk {
    Read,
    Write,
    Destructive,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct RequestRule {
    method: String,
    path: String,
    risk: Risk,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct ToolRule {
    name: String,
    risk: Risk,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum DeclaredTarget {
    Program {
        /// Platform to a name of `requires.binaries[]`.
        program: BTreeMap<String, String>,
    },
    #[serde(rename_all = "camelCase")]
    Http {
        requests: Vec<RequestRule>,
        #[serde(default)]
        suggested_ports: Vec<u16>,
    },
    Mcp {
        tools: Vec<ToolRule>,
        #[serde(default)]
        scopes: Vec<String>,
    },
}

#[derive(Debug, Clone, Deserialize)]
struct Declaration {
    id: String,
    label: String,
    #[serde(flatten)]
    target: DeclaredTarget,
}

/// The part of `requires.binaries[]` that tells where a program may be.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeclaredBinary {
    name: String,
    #[serde(default)]
    known_locations: BTreeMap<String, Vec<String>>,
}

/// A declaration as mirrored from the manifest at load.
#[derive(Debug, Clone)]
pub struct MirroredEndpoint {
    declaration: Declaration,
    /// Places to look in after `PATH`, for this platform.
    known_locations: Vec<String>,
    digest: String,
}

fn platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(windows) {
        "windows"
    } else {
        "linux"
    }
}

impl DeclaredTarget {
    fn permission(&self) -> &'static str {
        match self {
            Self::Program { .. } => PROGRAM_PERMISSION,
            Self::Http { .. } => HTTP_PERMISSION,
            Self::Mcp { .. } => MCP_PERMISSION,
        }
    }

    fn kind(&self) -> &'static str {
        match self {
            Self::Program { .. } => "program",
            Self::Http { .. } => "http",
            Self::Mcp { .. } => "mcp",
        }
    }

    /// What the user agrees to besides the target itself. A new label or a new
    /// suggested port changes nothing about what the plugin may do, so neither
    /// is part of it.
    fn digest(&self) -> Result<String> {
        let agreed = match self {
            Self::Program { program } => json!({ "program": program }),
            Self::Http { requests, .. } => json!({ "requests": requests }),
            Self::Mcp { tools, scopes } => json!({ "tools": tools, "scopes": scopes }),
        };
        let bytes = cognia_canonical_json::canonical_bytes(&agreed)
            .map_err(|error| PluginError::InvalidManifest(error.to_string()))?;
        Ok(hex::encode(Sha256::digest(bytes)))
    }

    fn check(&self) -> std::result::Result<(), String> {
        match self {
            Self::Program { program } => {
                if program.is_empty() {
                    return Err("program names no platform".into());
                }
                Ok(())
            }
            Self::Http { requests, .. } => {
                if requests.is_empty() {
                    return Err("requests is empty".into());
                }
                for rule in requests {
                    if !matches!(rule.method.as_str(), "GET" | "HEAD" | "POST") {
                        return Err(format!("method {:?} is not supported", rule.method));
                    }
                    if !rule.path.starts_with('/') {
                        return Err(format!("path {:?} must start with /", rule.path));
                    }
                }
                Ok(())
            }
            Self::Mcp { tools, .. } => {
                if tools.is_empty() || tools.iter().any(|tool| tool.name.trim().is_empty()) {
                    return Err("tools is empty or has an unnamed tool".into());
                }
                Ok(())
            }
        }
    }
}

/// Take over the declarations of a plugin that was loaded. `binaries` is its
/// `requires.binaries[]`, which the program endpoints refer to.
pub fn declare(
    state: &PluginRuntimeState,
    plugin_id: &str,
    endpoints: Vec<Value>,
    binaries: Vec<Value>,
) -> Result<()> {
    crate::validate_plugin_id_path_component(plugin_id)?;
    if endpoints.len() > MAX_DECLARATIONS {
        return Err(PluginError::InvalidManifest(format!(
            "at most {MAX_DECLARATIONS} endpoints are allowed"
        )));
    }
    let binaries: Vec<DeclaredBinary> = binaries
        .into_iter()
        .map(serde_json::from_value)
        .collect::<std::result::Result<_, _>>()
        .map_err(|error| PluginError::InvalidManifest(format!("requires.binaries: {error}")))?;
    let mut mirrored = BTreeMap::new();
    for value in endpoints {
        let declaration: Declaration = serde_json::from_value(value)
            .map_err(|error| PluginError::InvalidManifest(format!("endpoints: {error}")))?;
        let invalid = |reason: String| {
            PluginError::InvalidManifest(format!("endpoints {}: {reason}", declaration.id))
        };
        declaration.target.check().map_err(invalid)?;
        let mut known_locations = Vec::new();
        if let DeclaredTarget::Program { program } = &declaration.target {
            for name in program.values() {
                if !binaries.iter().any(|binary| &binary.name == name) {
                    return Err(invalid(format!("{name:?} is not in requires.binaries")));
                }
            }
            if let Some(binary) = program
                .get(platform())
                .and_then(|name| binaries.iter().find(|binary| &binary.name == name))
            {
                known_locations = binary
                    .known_locations
                    .get(platform())
                    .cloned()
                    .unwrap_or_default();
            }
        }
        let id = declaration.id.clone();
        let endpoint = MirroredEndpoint {
            digest: declaration.target.digest()?,
            declaration,
            known_locations,
        };
        if mirrored.insert(id.clone(), endpoint).is_some() {
            return Err(PluginError::InvalidManifest(format!(
                "endpoints: {id} is declared twice"
            )));
        }
    }
    let mut all = state.endpoint_declarations.write();
    if mirrored.is_empty() {
        all.remove(plugin_id);
    } else {
        all.insert(plugin_id.to_string(), mirrored);
    }
    Ok(())
}

fn declared(
    state: &PluginRuntimeState,
    plugin_id: &str,
    declaration_id: &str,
) -> Option<MirroredEndpoint> {
    state
        .endpoint_declarations
        .read()
        .get(plugin_id)
        .and_then(|endpoints| endpoints.get(declaration_id))
        .cloned()
}

fn require_declared(
    state: &PluginRuntimeState,
    plugin_id: &str,
    declaration_id: &str,
) -> Result<MirroredEndpoint> {
    declared(state, plugin_id, declaration_id).ok_or_else(|| {
        PluginError::InvalidArgument(format!(
            "{plugin_id} declares no endpoint {declaration_id:?}"
        ))
    })
}

// ---------------------------------------------------------------------------
// Grants
// ---------------------------------------------------------------------------

/// What the user picked.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Target {
    /// The path as found, not what it resolves to. A package manager moves the
    /// resolved path with every version, and an upgrade must not ask again.
    #[serde(rename_all = "camelCase")]
    Program {
        entry_path: String,
    },
    Http {
        origin: String,
    },
    Mcp {
        url: String,
    },
}

impl Target {
    fn kind(&self) -> &'static str {
        match self {
            Self::Program { .. } => "program",
            Self::Http { .. } => "http",
            Self::Mcp { .. } => "mcp",
        }
    }

    /// Whether paths that come from this target are paths of this machine. A
    /// forwarded port looks the same as a local one, so this is no proof.
    fn is_this_host(&self) -> bool {
        match self {
            Self::Program { .. } => true,
            Self::Http { origin: url } | Self::Mcp { url } => {
                Url::parse(url).is_ok_and(|url| is_loopback(&url))
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointGrant {
    pub id: String,
    pub plugin_id: String,
    pub declaration_id: String,
    pub target: Target,
    pub label: String,
    pub declaration_digest: String,
    pub added_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum EndpointState {
    Ready,
    NeedsConfirmation,
    Missing,
}

/// A grant as the Host shows it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantView {
    #[serde(flatten)]
    pub grant: EndpointGrant,
    pub state: EndpointState,
    pub is_this_host: bool,
}

/// A grant as the plugin sees it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PluginEndpoint {
    id: String,
    declaration_id: String,
    kind: &'static str,
    label: String,
    state: EndpointState,
}

fn read_grants(
    state: &PluginRuntimeState,
    plugin_id: &str,
    account_id: &str,
) -> Result<Vec<EndpointGrant>> {
    let Some(bytes) =
        crate::permissions::read_account_file(state, plugin_id, account_id, GRANTS_FILE)?
    else {
        return Ok(Vec::new());
    };
    let grants: Vec<EndpointGrant> = serde_json::from_slice(&bytes)?;
    if grants.iter().any(|grant| grant.plugin_id != plugin_id) {
        return Err(PluginError::InvalidArgument(
            "plugin endpoint file contains a mismatched plugin id".into(),
        ));
    }
    Ok(grants)
}

fn write_grants(
    state: &PluginRuntimeState,
    plugin_id: &str,
    account_id: &str,
    grants: &[EndpointGrant],
) -> Result<()> {
    crate::permissions::write_account_file(
        state,
        plugin_id,
        account_id,
        GRANTS_FILE,
        &serde_json::to_vec_pretty(grants)?,
    )
}

fn state_of(endpoint: Option<&MirroredEndpoint>, grant: &EndpointGrant) -> EndpointState {
    match endpoint {
        Some(endpoint)
            if endpoint.digest == grant.declaration_digest
                && endpoint.declaration.target.kind() == grant.target.kind() => {}
        _ => return EndpointState::NeedsConfirmation,
    }
    match &grant.target {
        Target::Program { entry_path } if !is_program(Path::new(entry_path)) => {
            EndpointState::Missing
        }
        _ => EndpointState::Ready,
    }
}

/// The user's endpoints of one plugin, or of every plugin that declares some.
pub fn grants(state: &PluginRuntimeState, plugin_id: Option<&str>) -> Result<Vec<GrantView>> {
    let account = state.active_account_id()?;
    let declarations = state.endpoint_declarations.read().clone();
    let mut views = Vec::new();
    for (owner, endpoints) in &declarations {
        if plugin_id.is_some_and(|wanted| wanted != owner) {
            continue;
        }
        for grant in read_grants(state, owner, &account)? {
            views.push(GrantView {
                state: state_of(endpoints.get(&grant.declaration_id), &grant),
                is_this_host: grant.target.is_this_host(),
                grant,
            });
        }
    }
    views.sort_by(|a, b| a.grant.added_at.cmp(&b.grant.added_at));
    Ok(views)
}

/// Record what the user confirmed. `replaces` confirms an endpoint again and
/// keeps its id, so a sign-in that belongs to it stays valid.
pub fn grant(
    state: &PluginRuntimeState,
    plugin_id: &str,
    declaration_id: &str,
    target: Target,
    label: &str,
    replaces: Option<&str>,
    expected_account_id: Option<&str>,
) -> Result<EndpointGrant> {
    let endpoint = require_declared(state, plugin_id, declaration_id)?;
    let permission = endpoint.declaration.target.permission();
    if !state.has_permission(plugin_id, permission) {
        return Err(PluginError::PermissionDenied {
            plugin_id: plugin_id.to_owned(),
            permission: permission.to_owned(),
        });
    }
    if endpoint.declaration.target.kind() != target.kind() {
        return Err(PluginError::InvalidArgument(
            "the target has another kind than the declaration".into(),
        ));
    }
    let target = normalize(target).map_err(|reason| {
        PluginError::InvalidArgument(format!("endpoint target refused: {}", reason.code()))
    })?;
    let label = label.trim();
    let label: String = if label.is_empty() {
        endpoint.declaration.label.clone()
    } else {
        label.chars().take(MAX_LABEL_CHARS).collect()
    };
    // Held through the write, so that a switch of accounts cannot slip in.
    let active = state.active_account.read();
    let account = active
        .as_deref()
        .ok_or_else(|| PluginError::Internal("plugin account is locked or unbound".into()))?;
    if expected_account_id.is_some_and(|expected| expected != account) {
        return Err(PluginError::InvalidArgument(
            "plugin endpoint account changed".into(),
        ));
    }
    let _writing = state.endpoint_writes.lock();
    let mut all = read_grants(state, plugin_id, account)?;
    if let Some(existing) = all.iter().find(|grant| {
        grant.declaration_id == declaration_id
            && grant.target == target
            && Some(grant.id.as_str()) != replaces
    }) {
        if replaces.is_none() && existing.declaration_digest == endpoint.digest {
            return Ok(existing.clone());
        }
    }
    let grant = EndpointGrant {
        id: replaces
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        plugin_id: plugin_id.to_owned(),
        declaration_id: declaration_id.to_owned(),
        target,
        label,
        declaration_digest: endpoint.digest,
        added_at: chrono::Utc::now().to_rfc3339(),
    };
    match replaces {
        Some(id) => {
            let slot = all
                .iter_mut()
                .find(|grant| grant.id == id && grant.declaration_id == declaration_id)
                .ok_or_else(|| PluginError::NotFound(format!("endpoint {id}")))?;
            // The token belongs to the server that issued it.
            if slot.target != grant.target {
                forget_sign_ins(account, [&*slot]);
            }
            *slot = grant.clone();
        }
        None => {
            // The same target with an older declaration is the same source.
            all.retain(|other| {
                other.declaration_id != grant.declaration_id || other.target != grant.target
            });
            if all.len() >= MAX_GRANTS {
                return Err(PluginError::InvalidArgument(format!(
                    "at most {MAX_GRANTS} endpoints are kept for one plugin"
                )));
            }
            all.push(grant.clone());
        }
    }
    write_grants(state, plugin_id, account, &all)?;
    Ok(grant)
}

/// The entry of [`MCP_OAUTH_SERVICE`] that belongs to an endpoint. The same on
/// the desktop and on a headless Host.
pub fn sign_in_key(account_id: &str, endpoint_id: &str) -> String {
    let mut hasher = Sha256::new();
    for part in [account_id, endpoint_id] {
        hasher.update((part.len() as u64).to_be_bytes());
        hasher.update(part.as_bytes());
    }
    format!("endpoint-{}", hex::encode(hasher.finalize()))
}

/// Delete the sign-ins of endpoints that are gone. Another endpoint for the
/// same address must sign in again.
fn forget_sign_ins<'a>(account_id: &str, removed: impl IntoIterator<Item = &'a EndpointGrant>) {
    for grant in removed {
        if !matches!(grant.target, Target::Mcp { .. }) {
            continue;
        }
        if let Err(error) = cognia_secrets::secret_store::delete(
            MCP_OAUTH_SERVICE,
            &sign_in_key(account_id, &grant.id),
        ) {
            log::warn!("the sign-in of a removed endpoint could not be deleted: {error}");
        }
    }
}

/// An MCP endpoint as the Host's sign-in needs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpEndpoint {
    pub account_id: String,
    pub url: String,
    pub scopes: Vec<String>,
}

/// The address and scopes that the user agreed to, taken from the record and
/// not from the caller.
pub fn mcp_endpoint(
    state: &PluginRuntimeState,
    plugin_id: &str,
    endpoint_id: &str,
) -> Result<McpEndpoint> {
    let account_id = state.active_account_id()?;
    let grant = read_grants(state, plugin_id, &account_id)?
        .into_iter()
        .find(|grant| grant.id == endpoint_id)
        .ok_or_else(|| PluginError::NotFound(format!("endpoint {endpoint_id}")))?;
    let endpoint = declared(state, plugin_id, &grant.declaration_id);
    if state_of(endpoint.as_ref(), &grant) != EndpointState::Ready {
        return Err(PluginError::InvalidArgument(
            "the endpoint has to be confirmed first".into(),
        ));
    }
    match (
        grant.target,
        endpoint.map(|endpoint| endpoint.declaration.target),
    ) {
        (Target::Mcp { url }, Some(DeclaredTarget::Mcp { scopes, .. })) => Ok(McpEndpoint {
            account_id,
            url,
            scopes,
        }),
        _ => Err(PluginError::InvalidArgument(
            "the endpoint is not of the kind mcp".into(),
        )),
    }
}

/// Forget one endpoint. Returns what was removed.
pub fn remove(
    state: &PluginRuntimeState,
    plugin_id: &str,
    endpoint_id: &str,
) -> Result<Option<EndpointGrant>> {
    crate::validate_plugin_id_path_component(plugin_id)?;
    let active = state.active_account.read();
    let account = active
        .as_deref()
        .ok_or_else(|| PluginError::Internal("plugin account is locked or unbound".into()))?;
    let _writing = state.endpoint_writes.lock();
    let mut all = read_grants(state, plugin_id, account)?;
    let Some(index) = all.iter().position(|grant| grant.id == endpoint_id) else {
        return Ok(None);
    };
    let removed = all.remove(index);
    write_grants(state, plugin_id, account, &all)?;
    forget_sign_ins(account, [&removed]);
    state
        .endpoint_actions
        .lock()
        .retain(|_, action| action.endpoint_id != endpoint_id);
    Ok(Some(removed))
}

/// The user took a permission back: the endpoints it stood for go with it. The
/// caller holds the account lock.
pub(crate) fn forget_permission(
    state: &PluginRuntimeState,
    plugin_id: &str,
    account_id: &str,
    permission: &str,
) -> Result<()> {
    let kind = match permission {
        "network:fetch" | "cli:execute" => {
            let kind = if permission == "network:fetch" {
                "download"
            } else {
                "cli"
            };
            stop_plugin_calls(state, plugin_id, Some(kind));
            return Ok(());
        }
        PROGRAM_PERMISSION => "program",
        HTTP_PERMISSION => "http",
        MCP_PERMISSION => "mcp",
        _ => return Ok(()),
    };
    let _writing = state.endpoint_writes.lock();
    let all = read_grants(state, plugin_id, account_id)?;
    let (removed, kept): (Vec<_>, Vec<_>) = all
        .into_iter()
        .partition(|grant| grant.target.kind() == kind);
    if removed.is_empty() {
        return Ok(());
    }
    write_grants(state, plugin_id, account_id, &kept)?;
    forget_sign_ins(account_id, &removed);
    Ok(())
}

/// The plugin was uninstalled. Its endpoints go in every account, also when its
/// data stays: a later plugin with the same id must ask again.
pub(crate) fn forget_plugin(state: &PluginRuntimeState, plugin_id: &str) -> Result<()> {
    crate::validate_plugin_id_path_component(plugin_id)?;
    state.endpoint_declarations.write().remove(plugin_id);
    let _writing = state.endpoint_writes.lock();
    let accounts = match std::fs::read_dir(
        state
            .plugin_state_dir
            .join(crate::permissions::ACCOUNT_STATE_DIR),
    ) {
        Ok(accounts) => accounts,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    for account in accounts {
        let account = account?;
        let Ok(account_id) = account.file_name().into_string() else {
            continue;
        };
        let kept =
            crate::permissions::read_account_file(state, plugin_id, &account_id, GRANTS_FILE);
        if matches!(kept, Ok(Some(_))) {
            // A file that cannot be read names no sign-in to delete, and must
            // not stop the uninstall.
            let removed = read_grants(state, plugin_id, &account_id).unwrap_or_default();
            write_grants(state, plugin_id, &account_id, &[])?;
            forget_sign_ins(&account_id, &removed);
        }
    }
    Ok(())
}

/// The plugin was disabled or unloaded: its calls end, its endpoints stay.
pub(crate) fn release_plugin(state: &PluginRuntimeState, plugin_id: &str) {
    state.endpoint_declarations.write().remove(plugin_id);
    release_plugin_actions(state, plugin_id);
}

pub(crate) fn release_plugin_actions(state: &PluginRuntimeState, plugin_id: &str) {
    state
        .endpoint_actions
        .lock()
        .retain(|_, action| action.plugin_id != plugin_id);
    stop_plugin_calls(state, plugin_id, None);
}

fn stop_plugin_calls(state: &PluginRuntimeState, plugin_id: &str, kind: Option<&str>) {
    stop_matching_calls(state, |owner, operation| {
        owner == plugin_id && kind.is_none_or(|wanted| operation == wanted)
    });
}

fn stop_matching_calls(state: &PluginRuntimeState, matches: impl Fn(&str, &str) -> bool) {
    state
        .cancellable_calls
        .lock()
        .retain(|(owner, operation, _), slot| {
            if let CallSlot::Stopped(at) = slot {
                return at.elapsed() < EARLY_CANCEL_TTL;
            }
            if !matches(owner, operation) {
                return true;
            }
            if let CallSlot::Running(_, stop) =
                std::mem::replace(slot, CallSlot::Stopped(Instant::now()))
            {
                let _ = stop.send(());
            }
            false
        });
}

/// The account was locked or changed: nothing that it confirmed goes on.
pub(crate) fn release_actions(state: &PluginRuntimeState) {
    state.endpoint_actions.lock().clear();
    stop_matching_calls(state, |_, _| true);
}

pub(crate) fn release_all(state: &PluginRuntimeState) {
    state.endpoint_declarations.write().clear();
    release_actions(state);
}

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

/// Why a target that the user typed cannot be used.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Refusal {
    NotAbsolute,
    NotAProgram,
    NotAUrl,
    CredentialsInUrl,
    HttpsRequired,
    MetadataAddress,
}

impl Refusal {
    fn code(self) -> &'static str {
        match self {
            Self::NotAbsolute => "not-absolute",
            Self::NotAProgram => "not-a-program",
            Self::NotAUrl => "not-a-url",
            Self::CredentialsInUrl => "credentials-in-url",
            Self::HttpsRequired => "https-required",
            Self::MetadataAddress => "metadata-address",
        }
    }
}

fn host_ip(url: &Url) -> Option<IpAddr> {
    url.host_str()?
        .trim_start_matches('[')
        .trim_end_matches(']')
        .parse()
        .ok()
}

fn is_loopback(url: &Url) -> bool {
    url.host_str().is_some_and(|host| {
        cognia_net::listeners::is_loopback_bind(host.trim_start_matches('[').trim_end_matches(']'))
    })
}

fn is_metadata(url: &Url) -> bool {
    host_ip(url).is_some_and(|ip| is_metadata_ip(ip))
        || url
            .host_str()
            .is_some_and(|host| host.trim_end_matches('.') == "metadata.google.internal")
}

fn is_metadata_ip(ip: IpAddr) -> bool {
    let ip = match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ip, IpAddr::V4),
        v4 => v4,
    };
    cognia_net::egress::is_metadata_ip(&ip)
}

fn normalize_url(raw: &str) -> std::result::Result<Url, Refusal> {
    let raw = raw.trim();
    // `localhost:11434` is what people type. Without this it parses as a URL
    // with the scheme `localhost`.
    let url = if raw.contains("://") {
        Url::parse(raw)
    } else {
        Url::parse(&format!("http://{raw}"))
    }
    .map_err(|_| Refusal::NotAUrl)?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none_or(str::is_empty) {
        return Err(Refusal::NotAUrl);
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(Refusal::CredentialsInUrl);
    }
    if is_metadata(&url) {
        return Err(Refusal::MetadataAddress);
    }
    Ok(url)
}

/// Bring a target into the one form that is stored and compared.
fn normalize(target: Target) -> std::result::Result<Target, Refusal> {
    match target {
        Target::Program { entry_path } => {
            let path = expand_home(entry_path.trim());
            if !path.is_absolute() {
                return Err(Refusal::NotAbsolute);
            }
            if !is_program(&path) {
                return Err(Refusal::NotAProgram);
            }
            Ok(Target::Program {
                entry_path: path.to_string_lossy().into_owned(),
            })
        }
        Target::Http { origin } => Ok(Target::Http {
            origin: normalize_url(&origin)?.origin().ascii_serialization(),
        }),
        Target::Mcp { url } => {
            let mut url = normalize_url(&url)?;
            if url.scheme() != "https" && !is_loopback(&url) {
                return Err(Refusal::HttpsRequired);
            }
            url.set_fragment(None);
            Ok(Target::Mcp { url: url.into() })
        }
    }
}

fn expand_home(path: &str) -> PathBuf {
    match path.strip_prefix("~/").zip(dirs::home_dir()) {
        Some((rest, home)) => home.join(rest),
        None => PathBuf::from(path),
    }
}

fn search_path() -> String {
    augmented_user_path(&std::env::var("PATH").unwrap_or_default())
}

/// Where the declared program is on this machine. It is not started.
fn locate(name: &str, known_locations: &[String], path: &str) -> Vec<String> {
    let known = known_locations.iter().map(|path| expand_home(path));
    let mut found: Vec<String> = Vec::new();
    for candidate in find_programs(name, path).into_iter().chain(known) {
        let text = candidate.to_string_lossy().into_owned();
        if candidate.is_absolute() && !found.contains(&text) && is_program(&candidate) {
            found.push(text);
            if found.len() == MAX_CANDIDATES {
                break;
            }
        }
    }
    found
}

/// Something the user can pick.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub target: Target,
    /// The program that listens on a suggested port.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process: Option<String>,
}

/// Look for what the declaration describes. Nothing is started and nothing is
/// sent: programs are looked up, and ports come from the system's own list.
pub async fn candidates(
    state: &PluginRuntimeState,
    plugin_id: &str,
    declaration_id: &str,
) -> Result<Vec<Candidate>> {
    let endpoint = require_declared(state, plugin_id, declaration_id)?;
    match endpoint.declaration.target {
        DeclaredTarget::Program { program } => {
            let Some(name) = program.get(platform()).cloned() else {
                return Ok(Vec::new());
            };
            let known = endpoint.known_locations;
            let found = tokio::task::spawn_blocking(move || locate(&name, &known, &search_path()))
                .await
                .map_err(|error| {
                    PluginError::Internal(format!("program lookup failed: {error}"))
                })?;
            Ok(found
                .into_iter()
                .map(|entry_path| Candidate {
                    target: Target::Program { entry_path },
                    process: None,
                })
                .collect())
        }
        DeclaredTarget::Http {
            suggested_ports, ..
        } => {
            if suggested_ports.is_empty() {
                return Ok(Vec::new());
            }
            // Without a listing tool there is nothing to suggest. The user can
            // still type the address.
            let listeners = cognia_net::listeners::list_listeners()
                .await
                .unwrap_or_default();
            Ok(suggest(&suggested_ports, &listeners))
        }
        DeclaredTarget::Mcp { .. } => Ok(Vec::new()),
    }
}

fn suggest(ports: &[u16], listeners: &[cognia_net::listeners::Listener]) -> Vec<Candidate> {
    ports
        .iter()
        .filter_map(|port| {
            // Only what this machine itself can reach over loopback: bound to
            // it, or to every address.
            let listener = listeners.iter().find(|listener| {
                listener.port == *port && cognia_net::listeners::is_local_bind(&listener.host)
            })?;
            let host = if listener.host.trim_matches(['[', ']']) == "::1" {
                "[::1]"
            } else {
                "127.0.0.1"
            };
            Some(Candidate {
                target: Target::Http {
                    origin: format!("http://{host}:{port}"),
                },
                process: listener.process.clone(),
            })
        })
        .take(MAX_CANDIDATES)
        .collect()
}

/// The outcome of checking what the user typed.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "outcome", rename_all = "lowercase")]
pub enum Checked {
    Usable {
        target: Target,
        #[serde(rename = "isThisHost")]
        is_this_host: bool,
    },
    Refused {
        reason: &'static str,
    },
}

/// Check what the user typed, without starting it or connecting to it.
pub fn check(
    state: &PluginRuntimeState,
    plugin_id: &str,
    declaration_id: &str,
    value: &str,
) -> Result<Checked> {
    let endpoint = require_declared(state, plugin_id, declaration_id)?;
    let target = match endpoint.declaration.target {
        DeclaredTarget::Program { .. } => Target::Program {
            entry_path: value.into(),
        },
        DeclaredTarget::Http { .. } => Target::Http {
            origin: value.into(),
        },
        DeclaredTarget::Mcp { .. } => Target::Mcp { url: value.into() },
    };
    Ok(match normalize(target) {
        Ok(target) => Checked::Usable {
            is_this_host: target.is_this_host(),
            target,
        },
        Err(refusal) => Checked::Refused {
            reason: refusal.code(),
        },
    })
}

// ---------------------------------------------------------------------------
// Confirmed actions
// ---------------------------------------------------------------------------

/// An action that the user confirmed. Until it ends, the plugin may use the
/// endpoint up to this risk. Without one it may only read.
#[derive(Debug, Clone)]
pub struct ConfirmedAction {
    plugin_id: String,
    endpoint_id: String,
    risk: Risk,
    until: Instant,
}

pub fn begin_action(
    state: &PluginRuntimeState,
    plugin_id: &str,
    endpoint_id: &str,
    risk: Risk,
) -> Result<String> {
    let known = grants(state, Some(plugin_id))?;
    if !known
        .iter()
        .any(|view| view.grant.id == endpoint_id && view.state == EndpointState::Ready)
    {
        return Err(PluginError::NotFound(format!("endpoint {endpoint_id}")));
    }
    let id = uuid::Uuid::new_v4().to_string();
    let mut actions = state.endpoint_actions.lock();
    let now = Instant::now();
    actions.retain(|_, action| action.until > now);
    actions.insert(
        id.clone(),
        ConfirmedAction {
            plugin_id: plugin_id.to_owned(),
            endpoint_id: endpoint_id.to_owned(),
            risk,
            until: now + ACTION_TTL,
        },
    );
    Ok(id)
}

pub fn end_action(state: &PluginRuntimeState, action_run_id: &str) {
    state.endpoint_actions.lock().remove(action_run_id);
}

fn allowed_risk(
    state: &PluginRuntimeState,
    plugin_id: &str,
    endpoint_id: &str,
    action_run_id: Option<&str>,
) -> std::result::Result<Risk, PluginApiError> {
    let Some(action_run_id) = action_run_id else {
        return Ok(Risk::Read);
    };
    state
        .endpoint_actions
        .lock()
        .get(action_run_id)
        .filter(|action| {
            action.plugin_id == plugin_id
                && action.endpoint_id == endpoint_id
                && action.until > Instant::now()
        })
        .map(|action| action.risk)
        .ok_or_else(|| PluginApiError::permission_denied("this action is not running"))
}

// ---------------------------------------------------------------------------
// Calls of the plugin
// ---------------------------------------------------------------------------

/// A running call that can be stopped, or a stop that came first.
pub enum CallSlot {
    Running(Arc<()>, oneshot::Sender<()>),
    Stopped(Instant),
}

type CallKey = (String, &'static str, String);
pub(crate) type Calls = Arc<Mutex<HashMap<CallKey, CallSlot>>>;

pub(crate) struct RunningCall {
    calls: Calls,
    key: CallKey,
    registration: Arc<()>,
}

impl Drop for RunningCall {
    fn drop(&mut self) {
        let mut calls = self.calls.lock();
        if matches!(
            calls.get(&self.key),
            Some(CallSlot::Running(registration, _)) if Arc::ptr_eq(registration, &self.registration)
        ) {
            calls.remove(&self.key);
        }
    }
}

pub(crate) fn register_call(
    state: &PluginRuntimeState,
    plugin_id: &str,
    kind: &'static str,
    payload: &Value,
) -> Option<(oneshot::Receiver<()>, RunningCall)> {
    let call_id = payload
        .get("callId")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let key = (plugin_id.to_owned(), kind, call_id);
    let (stop, stopped) = oneshot::channel();
    let mut calls = state.cancellable_calls.lock();
    match calls.get(&key) {
        Some(CallSlot::Running(..)) => return None,
        Some(CallSlot::Stopped(at)) if at.elapsed() < EARLY_CANCEL_TTL => {
            calls.remove(&key);
            return None;
        }
        _ => {}
    }
    let registration = Arc::new(());
    calls.insert(key.clone(), CallSlot::Running(registration.clone(), stop));
    Some((
        stopped,
        RunningCall {
            calls: state.cancellable_calls.clone(),
            key,
            registration,
        },
    ))
}

pub(crate) fn stop_call(
    state: &PluginRuntimeState,
    plugin_id: &str,
    kind: &'static str,
    call_id: &str,
) {
    let mut calls = state.cancellable_calls.lock();
    calls.retain(|_, slot| match slot {
        CallSlot::Running(..) => true,
        CallSlot::Stopped(at) => at.elapsed() < EARLY_CANCEL_TTL,
    });
    let key = (plugin_id.to_owned(), kind, call_id.to_owned());
    if let Some(CallSlot::Running(_, stop)) = calls.remove(&key) {
        let _ = stop.send(());
    } else {
        calls.insert(key, CallSlot::Stopped(Instant::now()));
    }
}

fn refused(code: &str, message: impl Into<String>) -> PluginApiError {
    PluginApiError::new(code, message)
}

fn cancelled() -> PluginApiError {
    refused("CANCELLED", "the call was cancelled")
}

/// The endpoint a call names, if the plugin may use it now.
fn usable(
    state: &PluginRuntimeState,
    plugin_id: &str,
    endpoint_id: &str,
) -> std::result::Result<(EndpointGrant, MirroredEndpoint), PluginApiError> {
    let account = state
        .active_account_id()
        .map_err(|error| PluginApiError::permission_denied(error.to_string()))?;
    let grant = read_grants(state, plugin_id, &account)
        .map_err(|error| PluginApiError::internal(error.to_string()))?
        .into_iter()
        .find(|grant| grant.id == endpoint_id)
        .ok_or_else(|| refused("TARGET_NOT_ALLOWED", "the user has not added this endpoint"))?;
    let endpoint = declared(state, plugin_id, &grant.declaration_id);
    match state_of(endpoint.as_ref(), &grant) {
        EndpointState::Ready => {}
        EndpointState::Missing => {
            return Err(refused("DEPENDENCY_MISSING", "the program is gone"));
        }
        EndpointState::NeedsConfirmation => {
            return Err(refused(
                "CONFIRMATION_REQUIRED",
                "the user has to confirm this endpoint again",
            ));
        }
    }
    let endpoint = endpoint.expect("a ready endpoint is declared");
    Ok((grant, endpoint))
}

fn wrong_kind(wanted: &str) -> PluginApiError {
    PluginApiError::invalid(format!("this endpoint is not of the kind {wanted}"))
}

fn timeout_of(payload: &Value) -> Duration {
    Duration::from_millis(
        payload
            .get("timeoutMs")
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .clamp(1, MAX_TIMEOUT_MS),
    )
}

fn optional_str<'a>(payload: &'a Value, key: &str) -> Option<&'a str> {
    payload.get(key).and_then(Value::as_str)
}

/// `endpoint:*` of the plugin API bridge.
pub(crate) async fn handle(
    state: &PluginRuntimeState,
    plugin_id: &str,
    op: &str,
    payload: &Value,
) -> std::result::Result<Value, PluginApiError> {
    match op {
        "list" => {
            let views = grants(state, Some(plugin_id))
                .map_err(|error| PluginApiError::permission_denied(error.to_string()))?;
            let endpoints: Vec<PluginEndpoint> = views
                .into_iter()
                .filter(|view| {
                    optional_str(payload, "declarationId")
                        .is_none_or(|wanted| wanted == view.grant.declaration_id)
                })
                .map(|view| PluginEndpoint {
                    kind: view.grant.target.kind(),
                    id: view.grant.id,
                    declaration_id: view.grant.declaration_id,
                    label: view.grant.label,
                    state: view.state,
                })
                .collect();
            Ok(json!(endpoints))
        }
        "cancel" => {
            stop_call(
                state,
                plugin_id,
                "endpoint",
                &payload_str(payload, "callId")?,
            );
            Ok(Value::Null)
        }
        "run" => run(state, plugin_id, payload).await,
        "fetch" => fetch(state, plugin_id, payload).await,
        "authorizeTool" => authorize_tool(state, plugin_id, payload),
        _ => Err(PluginApiError::not_supported(&format!("endpoint:{op}"))),
    }
}

async fn run(
    state: &PluginRuntimeState,
    plugin_id: &str,
    payload: &Value,
) -> std::result::Result<Value, PluginApiError> {
    let endpoint_id = payload_str(payload, "endpointId")?;
    let args: Vec<String> = payload
        .get("args")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|error| PluginApiError::invalid(format!("args: {error}")))?
        .unwrap_or_default();
    if args.len() > MAX_ARGS || args.iter().any(|arg| arg.contains('\0')) {
        return Err(PluginApiError::invalid(
            "args has too many or invalid entries",
        ));
    }
    // The Host cannot tell what an argument does, so the risk of an action is
    // what the plugin declared. A run id that names no action is still refused.
    let (grant, _) = usable(state, plugin_id, &endpoint_id)?;
    allowed_risk(
        state,
        plugin_id,
        &endpoint_id,
        optional_str(payload, "actionRunId"),
    )?;
    let Target::Program { entry_path } = grant.target else {
        return Err(wrong_kind("program"));
    };
    let Some((stopped, _call)) = register_call(state, plugin_id, "endpoint", payload) else {
        return Err(cancelled());
    };
    let (network_env, _proxy) = cognia_net::proxy_config::application::child_network_env_for(
        cognia_net::proxy_config::application::OwnerKind::PluginProcess,
    );
    let mut command = tokio::process::Command::new(&entry_path);
    command.args(&args).env_clear().env("PATH", search_path());
    for name in PASSED_ENV {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    command.envs(network_env);
    if let Some(home) = dirs::home_dir() {
        command.current_dir(home);
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    cognia_exec_sandbox::proc_group::apply_process_group(&mut command);
    // The runner reports a stop as exit code 130, which a program can also
    // return by itself. So the stop passes through here and is remembered.
    let mut was_stopped = false;
    let (stop, stop_received) = oneshot::channel();
    let captured = cognia_exec_sandbox::capture_process_group(
        &mut command,
        None,
        timeout_of(payload),
        Some(stop_received),
    );
    tokio::pin!(captured);
    let result = tokio::select! {
        result = &mut captured => result,
        Ok(()) = stopped => {
            was_stopped = true;
            let _ = stop.send(());
            captured.await
        }
    }
    .map_err(|error| PluginApiError::internal(format!("the program did not run: {error}")))?;
    if was_stopped {
        return Err(cancelled());
    }
    if result.timed_out {
        return Err(refused("TIMEOUT", "the program took too long"));
    }
    if result.stdout_truncated {
        return Err(refused("OUTPUT_TRUNCATED", "the program printed too much"));
    }
    Ok(json!({
        "exitCode": result.exit_code,
        "stdout": result.stdout,
        "stderr": result.stderr,
    }))
}

/// Whether the declaration covers a request, up to the allowed risk.
fn request_covered(requests: &[RequestRule], method: &str, url: &Url, risk: Risk) -> bool {
    requests.iter().any(|rule| {
        rule.risk <= risk
            && rule.method == method
            && crate::wildcard_path_matches(url.path(), &rule.path)
    })
}

async fn fetch(
    state: &PluginRuntimeState,
    plugin_id: &str,
    payload: &Value,
) -> std::result::Result<Value, PluginApiError> {
    let endpoint_id = payload_str(payload, "endpointId")?;
    let path = payload_str(payload, "path")?;
    let method = optional_str(payload, "method").unwrap_or("GET").to_owned();
    let body = optional_str(payload, "body").map(str::to_owned);
    let (grant, endpoint) = usable(state, plugin_id, &endpoint_id)?;
    let risk = allowed_risk(
        state,
        plugin_id,
        &endpoint_id,
        optional_str(payload, "actionRunId"),
    )?;
    let (Target::Http { origin }, DeclaredTarget::Http { requests, .. }) =
        (grant.target, endpoint.declaration.target)
    else {
        return Err(wrong_kind("http"));
    };
    let base = Url::parse(&origin).map_err(|error| PluginApiError::internal(error.to_string()))?;
    let url = base
        .join(&path)
        .map_err(|error| PluginApiError::invalid(format!("path: {error}")))?;
    let covered = |url: &Url, method: &str| {
        url.origin() == base.origin() && request_covered(&requests, method, url, risk)
    };
    if !path.starts_with('/') || !covered(&url, &method) {
        return Err(refused(
            "TARGET_NOT_ALLOWED",
            format!("{method} {} is not declared for this", url.path()),
        ));
    }
    let Some((stopped, _call)) = register_call(state, plugin_id, "endpoint", payload) else {
        return Err(cancelled());
    };
    let limit = timeout_of(payload);
    let sent = async {
        let addresses = resolve(&base).await?;
        let mut request = reqwest::Request::new(
            method
                .parse()
                .map_err(|_| PluginApiError::invalid("method"))?,
            url,
        );
        let headers = request.headers_mut();
        headers.insert(
            reqwest::header::ACCEPT,
            reqwest::header::HeaderValue::from_static("application/json, */*;q=0.5"),
        );
        if let Some(body) = body {
            headers.insert(
                reqwest::header::CONTENT_TYPE,
                reqwest::header::HeaderValue::from_static("application/json"),
            );
            *request.body_mut() = Some(body.into());
        }
        let host = base.host_str().unwrap_or_default().to_owned();
        let left_target = std::sync::atomic::AtomicBool::new(false);
        let response = cognia_net::guarded_http::send_with_checked_redirects(
            request,
            |_| {
                let builder = reqwest::Client::builder()
                    .timeout(limit)
                    .user_agent("cognia-plugin-endpoint/0.1");
                Ok(if addresses.is_empty() {
                    builder
                } else {
                    builder.resolve_to_addrs(&host, &addresses)
                })
            },
            |url| url.origin() == base.origin(),
            |next| {
                if covered(next.url(), next.method().as_str()) {
                    return Ok(());
                }
                left_target.store(true, std::sync::atomic::Ordering::Relaxed);
                Err("redirect left the endpoint".into())
            },
        )
        .await
        .map_err(|error| {
            if left_target.load(std::sync::atomic::Ordering::Relaxed) {
                refused("TARGET_NOT_ALLOWED", "the server redirected somewhere else")
            } else {
                refused("UNAVAILABLE", error)
            }
        })?;
        let status = response.status().as_u16();
        let bytes = cognia_net::http_download::read_bounded_response(response, MAX_BODY_BYTES)
            .await
            .map_err(|error| match error.as_str() {
                "download_body_too_large" => {
                    refused("OUTPUT_TRUNCATED", "the response is too large")
                }
                _ => refused("UNAVAILABLE", "the connection broke off"),
            })?;
        Ok(json!({ "status": status, "body": String::from_utf8_lossy(&bytes) }))
    };
    tokio::select! {
        result = sent => result,
        _ = tokio::time::sleep(limit) => Err(refused("TIMEOUT", "the server took too long")),
        Ok(()) = stopped => Err(cancelled()),
    }
}

/// Look a name up once, and refuse it when it leads to a metadata service. The
/// request then goes to these addresses, so a second answer changes nothing.
async fn resolve(base: &Url) -> std::result::Result<Vec<std::net::SocketAddr>, PluginApiError> {
    if host_ip(base).is_some() {
        return Ok(Vec::new());
    }
    let host = base.host_str().unwrap_or_default().to_owned();
    let port = base.port_or_known_default().unwrap_or(80);
    let addresses: Vec<_> = tokio::net::lookup_host((host.as_str(), port))
        .await
        .map_err(|_| refused("UNAVAILABLE", "the address was not found"))?
        .collect();
    if addresses.iter().any(|address| is_metadata_ip(address.ip())) {
        return Err(refused(
            "TARGET_NOT_ALLOWED",
            "the address leads to a metadata service",
        ));
    }
    Ok(addresses)
}

/// The Host's MCP client makes the call. It gets the address from here, so a
/// tool that is not declared never leaves the Host.
fn authorize_tool(
    state: &PluginRuntimeState,
    plugin_id: &str,
    payload: &Value,
) -> std::result::Result<Value, PluginApiError> {
    let endpoint_id = payload_str(payload, "endpointId")?;
    let tool = payload_str(payload, "tool")?;
    let (grant, endpoint) = usable(state, plugin_id, &endpoint_id)?;
    let risk = allowed_risk(
        state,
        plugin_id,
        &endpoint_id,
        optional_str(payload, "actionRunId"),
    )?;
    let (Target::Mcp { url }, DeclaredTarget::Mcp { tools, scopes }) =
        (grant.target, endpoint.declaration.target)
    else {
        return Err(wrong_kind("mcp"));
    };
    let Some(rule) = tools.iter().find(|rule| rule.name == tool) else {
        return Err(refused(
            "TARGET_NOT_ALLOWED",
            format!("the tool {tool:?} is not declared"),
        ));
    };
    if rule.risk > risk {
        return Err(refused(
            "TARGET_NOT_ALLOWED",
            format!("the tool {tool:?} needs an action that the user confirmed"),
        ));
    }
    Ok(json!({
        "url": url,
        "label": grant.label,
        "scopes": scopes,
        "readOnly": rule.risk == Risk::Read,
    }))
}

// ---------------------------------------------------------------------------
// Host command
// ---------------------------------------------------------------------------

/// What the Host's own code may ask. A plugin gets `endpoint:*` instead.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case", rename_all_fields = "camelCase")]
pub enum HostRequest {
    Declare {
        plugin_id: String,
        #[serde(default)]
        endpoints: Vec<Value>,
        #[serde(default)]
        binaries: Vec<Value>,
    },
    Candidates {
        plugin_id: String,
        declaration_id: String,
    },
    Check {
        plugin_id: String,
        declaration_id: String,
        value: String,
    },
    Grants {
        #[serde(default)]
        plugin_id: Option<String>,
    },
    Grant {
        plugin_id: String,
        declaration_id: String,
        target: Target,
        #[serde(default)]
        label: String,
        #[serde(default)]
        replaces: Option<String>,
        #[serde(default)]
        expected_account_id: Option<String>,
    },
    Remove {
        plugin_id: String,
        endpoint_id: String,
    },
    Platform,
    /// The real path of each entry, `null` for one that does not exist.
    Canonicalize {
        paths: Vec<PathBuf>,
    },
    BeginAction {
        plugin_id: String,
        endpoint_id: String,
        risk: Risk,
    },
    EndAction {
        action_run_id: String,
    },
}

/// Answer one [`HostRequest`]. Shared by the desktop command and the headless
/// Host.
pub async fn host_request(state: &PluginRuntimeState, request: HostRequest) -> Result<Value> {
    if let HostRequest::Candidates {
        plugin_id,
        declaration_id,
    } = &request
    {
        return Ok(serde_json::to_value(
            candidates(state, plugin_id, declaration_id).await?,
        )?);
    }
    let state = state.clone();
    tokio::task::spawn_blocking(move || -> Result<Value> {
        Ok(match request {
            HostRequest::Candidates { .. } => unreachable!("answered above"),
            HostRequest::Declare {
                plugin_id,
                endpoints,
                binaries,
            } => {
                declare(&state, &plugin_id, endpoints, binaries)?;
                Value::Null
            }
            HostRequest::Check {
                plugin_id,
                declaration_id,
                value,
            } => serde_json::to_value(check(&state, &plugin_id, &declaration_id, &value)?)?,
            HostRequest::Grants { plugin_id } => {
                serde_json::to_value(grants(&state, plugin_id.as_deref())?)?
            }
            HostRequest::Grant {
                plugin_id,
                declaration_id,
                target,
                label,
                replaces,
                expected_account_id,
            } => serde_json::to_value(grant(
                &state,
                &plugin_id,
                &declaration_id,
                target,
                &label,
                replaces.as_deref(),
                expected_account_id.as_deref(),
            )?)?,
            HostRequest::Remove {
                plugin_id,
                endpoint_id,
            } => serde_json::to_value(remove(&state, &plugin_id, &endpoint_id)?)?,
            HostRequest::BeginAction {
                plugin_id,
                endpoint_id,
                risk,
            } => Value::String(begin_action(&state, &plugin_id, &endpoint_id, risk)?),
            HostRequest::Platform => json!(platform()),
            HostRequest::Canonicalize { paths } => json!(paths
                .into_iter()
                .map(|path| std::fs::canonicalize(path).ok())
                .collect::<Vec<_>>()),
            HostRequest::EndAction { action_run_id } => {
                end_action(&state, &action_run_id);
                Value::Null
            }
        })
    })
    .await
    .map_err(|error| PluginError::Internal(format!("endpoint task failed: {error}")))?
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn plugin_endpoint_host(
    state: tauri::State<'_, PluginRuntimeState>,
    request: HostRequest,
) -> Result<Value> {
    host_request(state.inner(), request).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api_bridge::tests::{init_proxy, loopback_server, ok_text, redirect_to};
    use tempfile::TempDir;

    const PLUGIN: &str = "demo";

    fn state_with(tmp: &TempDir, permissions: &[&str]) -> PluginRuntimeState {
        let state = PluginRuntimeState::new(tmp.path().to_path_buf());
        state.activate_account("acct_a").unwrap();
        state.plugins.write().insert(
            PLUGIN.into(),
            crate::PluginRecord {
                snapshot: crate::PluginRuntimeSnapshot {
                    plugin_id: PLUGIN.into(),
                    version: "1.0.0".into(),
                    status: "enabled".into(),
                    last_error: None,
                    loaded_at: None,
                    install_path: String::new(),
                },
                runtime_state: Value::Null,
            },
        );
        allow(&state, permissions);
        state
    }

    fn allow(state: &PluginRuntimeState, permissions: &[&str]) {
        for permission in permissions {
            crate::permissions::grant_permission_for_state(
                state,
                PLUGIN.into(),
                (*permission).into(),
                "user".into(),
                None,
                None,
            )
            .unwrap();
        }
    }

    fn program_declaration() -> Value {
        json!({
            "id": "tool", "label": "Tool", "kind": "program",
            "program": { "macos": "demo-tool", "linux": "demo-tool", "windows": "demo-tool" },
        })
    }

    fn http_declaration() -> Value {
        json!({
            "id": "server", "label": "Server", "kind": "http", "suggestedPorts": [11434, 8000],
            "requests": [
                { "method": "GET", "path": "/v1/models", "risk": "read" },
                { "method": "POST", "path": "/v1/load/*", "risk": "write" },
            ],
        })
    }

    fn mcp_declaration() -> Value {
        json!({
            "id": "service", "label": "Service", "kind": "mcp", "scopes": ["read"],
            "tools": [
                { "name": "list", "risk": "read" },
                { "name": "delete", "risk": "destructive" },
            ],
        })
    }

    fn declare_one(state: &PluginRuntimeState, endpoint: Value) {
        declare(
            state,
            PLUGIN,
            vec![endpoint],
            vec![json!({ "name": "demo-tool" })],
        )
        .unwrap();
    }

    #[cfg(unix)]
    fn script(tmp: &TempDir, name: &str, body: &str) -> String {
        use std::os::unix::fs::PermissionsExt;
        let path = tmp.path().join(name);
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path.to_string_lossy().into_owned()
    }

    fn add(state: &PluginRuntimeState, declaration_id: &str, target: Target) -> EndpointGrant {
        grant(state, PLUGIN, declaration_id, target, "", None, None).unwrap()
    }

    fn http(origin: &str) -> Target {
        Target::Http {
            origin: origin.into(),
        }
    }

    async fn call(
        state: &PluginRuntimeState,
        op: &str,
        payload: Value,
    ) -> std::result::Result<Value, String> {
        // Through the bridge, so that its permission gate is part of the test.
        let response = crate::api_bridge::plugin_api_invoke_for_state(
            state,
            serde_json::from_value(json!({
                "requestId": "r", "pluginId": PLUGIN, "api": format!("endpoint:{op}"),
                "sdkVersion": "1.7.0", "payload": payload,
            }))
            .unwrap(),
        )
        .await
        .unwrap();
        match response.error {
            Some(error) => Err(error.code),
            None => Ok(response.data.unwrap_or(Value::Null)),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_program_runs_only_after_the_user_added_it() {
        init_proxy();
        let tmp = TempDir::new().unwrap();
        let state = state_with(&tmp, &[PROGRAM_PERMISSION]);
        declare_one(&state, program_declaration());
        let entry_path = script(&tmp, "demo-tool", "printf '%s|' \"$@\"; printf \"$SECRET\"");
        std::env::set_var("SECRET", "leaked");

        assert_eq!(call(&state, "list", json!({})).await.unwrap(), json!([]));
        assert_eq!(
            call(&state, "run", json!({ "endpointId": "nope", "args": [] })).await,
            Err("TARGET_NOT_ALLOWED".into())
        );

        let added = add(
            &state,
            "tool",
            Target::Program {
                entry_path: entry_path.clone(),
            },
        );
        let out = call(
            &state,
            "run",
            json!({ "endpointId": added.id, "args": ["a b", "$HOME;ls"] }),
        )
        .await
        .unwrap();
        assert_eq!(out["stdout"], "a b|$HOME;ls|");
        assert_eq!(out["exitCode"], 0);

        let seen = call(&state, "list", json!({})).await.unwrap();
        assert_eq!(seen[0]["state"], "ready");
        assert!(
            !seen.to_string().contains(&entry_path),
            "the plugin learns no path"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_upgraded_program_goes_on_and_a_removed_one_is_missing() {
        init_proxy();
        let tmp = TempDir::new().unwrap();
        let state = state_with(&tmp, &[PROGRAM_PERMISSION]);
        declare_one(&state, program_declaration());
        // What a package manager does: a stable link to a versioned file.
        let one = script(&tmp, "tool-1", "echo one");
        let two = script(&tmp, "tool-2", "echo two");
        let link = tmp.path().join("demo-tool");
        std::os::unix::fs::symlink(&one, &link).unwrap();
        let added = add(
            &state,
            "tool",
            Target::Program {
                entry_path: link.to_string_lossy().into_owned(),
            },
        );
        std::fs::remove_file(&link).unwrap();
        std::os::unix::fs::symlink(&two, &link).unwrap();
        let out = call(&state, "run", json!({ "endpointId": added.id }))
            .await
            .unwrap();
        assert_eq!(out["stdout"], "two\n");

        std::fs::remove_file(&link).unwrap();
        assert_eq!(
            call(&state, "run", json!({ "endpointId": added.id })).await,
            Err("DEPENDENCY_MISSING".into())
        );
    }

    #[test]
    fn call_cancellation_is_scoped_to_plugin_and_operation() {
        let tmp = TempDir::new().unwrap();
        let state = state_with(&tmp, &[]);
        let args = json!({ "callId": "shared" });
        let (mut download, _download) = register_call(&state, PLUGIN, "download", &args).unwrap();
        let (mut endpoint, _endpoint) = register_call(&state, PLUGIN, "endpoint", &args).unwrap();
        let (mut other, _other) = register_call(&state, "other", "download", &args).unwrap();
        stop_call(&state, PLUGIN, "download", "shared");
        assert_eq!(download.try_recv(), Ok(()));
        assert_eq!(
            endpoint.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        );
        release_plugin(&state, PLUGIN);
        assert_eq!(endpoint.try_recv(), Ok(()));
        assert_eq!(other.try_recv(), Err(oneshot::error::TryRecvError::Empty));
        release_actions(&state);
        assert_eq!(other.try_recv(), Ok(()));
        assert!(state.cancellable_calls.lock().is_empty());
    }

    #[test]
    fn status_updates_retire_only_the_previous_plugins_actions_and_calls() {
        let tmp = TempDir::new().unwrap();
        let state = state_with(&tmp, &[PROGRAM_PERMISSION]);
        declare_one(&state, program_declaration());
        let args = json!({ "callId": "shared" });
        let (mut other, _other) = register_call(&state, "other", "cli", &args).unwrap();
        for status in ["installed", "disabled", "error", "uninstalled"] {
            let (mut cli, _cli) = register_call(&state, PLUGIN, "cli", &args).unwrap();
            let (mut endpoint, _endpoint) =
                register_call(&state, PLUGIN, "endpoint", &args).unwrap();
            for live in ["loaded", "enabled"] {
                crate::lifecycle::plugin_set_status_for_state(&state, PLUGIN.into(), live.into())
                    .unwrap();
                assert_eq!(cli.try_recv(), Err(oneshot::error::TryRecvError::Empty));
                assert_eq!(
                    endpoint.try_recv(),
                    Err(oneshot::error::TryRecvError::Empty)
                );
            }
            crate::lifecycle::plugin_set_status_for_state(&state, PLUGIN.into(), status.into())
                .unwrap();
            assert_eq!(cli.try_recv(), Ok(()), "{status}");
            assert_eq!(endpoint.try_recv(), Ok(()), "{status}");
            assert_eq!(other.try_recv(), Err(oneshot::error::TryRecvError::Empty));
            assert!(state.endpoint_declarations.read().contains_key(PLUGIN));
        }
    }

    #[test]
    fn permission_revocation_stops_only_the_matching_calls() {
        let tmp = TempDir::new().unwrap();
        let state = state_with(&tmp, &["cli:execute", "network:fetch"]);
        let args = json!({ "callId": "shared" });
        let (mut cli, _cli) = register_call(&state, PLUGIN, "cli", &args).unwrap();
        let (mut download, _download) = register_call(&state, PLUGIN, "download", &args).unwrap();
        let (mut other, _other) = register_call(&state, "other", "cli", &args).unwrap();
        crate::permissions::revoke_permission_for_state(
            &state,
            PLUGIN.into(),
            "cli:execute".into(),
            None,
        )
        .unwrap();
        assert_eq!(cli.try_recv(), Ok(()));
        assert_eq!(
            download.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        );
        assert_eq!(other.try_recv(), Err(oneshot::error::TryRecvError::Empty));
        crate::permissions::revoke_permission_for_state(
            &state,
            PLUGIN.into(),
            "network:fetch".into(),
            None,
        )
        .unwrap();
        assert_eq!(download.try_recv(), Ok(()));
    }

    #[test]
    fn earlier_cancellations_survive_plugin_and_account_transitions() {
        for boundary in ["disabled", "permission", "account"] {
            let tmp = TempDir::new().unwrap();
            let state = state_with(&tmp, &["cli:execute", "network:fetch"]);
            let args = json!({ "callId": "in-transit" });
            for kind in ["cli", "download", "endpoint"] {
                stop_call(&state, PLUGIN, kind, "in-transit");
            }
            match boundary {
                "disabled" => release_plugin_actions(&state, PLUGIN),
                "permission" => {
                    for permission in ["cli:execute", "network:fetch"] {
                        crate::permissions::revoke_permission_for_state(
                            &state,
                            PLUGIN.into(),
                            permission.into(),
                            None,
                        )
                        .unwrap();
                    }
                }
                _ => release_actions(&state),
            }
            for kind in ["cli", "download", "endpoint"] {
                assert!(
                    register_call(&state, PLUGIN, kind, &args).is_none(),
                    "{boundary}: {kind}"
                );
                assert!(register_call(&state, "other", kind, &args).is_some());
                assert!(register_call(&state, PLUGIN, kind, &json!({ "callId": "new" })).is_some());
            }
            assert!(state.cancellable_calls.lock().is_empty());
        }
    }

    #[test]
    fn an_old_call_finishing_after_reload_cannot_discard_the_replacement() {
        let tmp = TempDir::new().unwrap();
        let state = state_with(&tmp, &[]);
        let args = json!({ "callId": "reused" });
        let (mut old, finishing) = register_call(&state, PLUGIN, "download", &args).unwrap();
        release_plugin(&state, PLUGIN);
        assert_eq!(old.try_recv(), Ok(()));
        let (mut current, active) = register_call(&state, PLUGIN, "download", &args).unwrap();
        drop(finishing);
        assert_eq!(current.try_recv(), Err(oneshot::error::TryRecvError::Empty));
        assert!(register_call(&state, PLUGIN, "download", &args).is_none());
        stop_call(&state, PLUGIN, "download", "reused");
        assert_eq!(current.try_recv(), Ok(()));
        drop(active);
        assert!(state.cancellable_calls.lock().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_running_program_can_be_stopped_also_before_it_began() {
        init_proxy();
        let tmp = TempDir::new().unwrap();
        let state = state_with(&tmp, &[PROGRAM_PERMISSION]);
        declare_one(&state, program_declaration());
        let entry_path = script(&tmp, "demo-tool", "sleep 30");
        let added = add(&state, "tool", Target::Program { entry_path });

        let running = {
            let state = state.clone();
            let payload = json!({ "endpointId": added.id, "callId": "c1" });
            tokio::spawn(async move { call(&state, "run", payload).await })
        };
        while state.cancellable_calls.lock().is_empty() {
            assert!(!running.is_finished(), "the call did not run");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let started = Instant::now();
        call(&state, "cancel", json!({ "callId": "c1" }))
            .await
            .unwrap();
        assert_eq!(running.await.unwrap(), Err("CANCELLED".into()));
        assert!(started.elapsed() < Duration::from_secs(10));

        call(&state, "cancel", json!({ "callId": "c2" }))
            .await
            .unwrap();
        assert_eq!(
            call(
                &state,
                "run",
                json!({ "endpointId": added.id, "callId": "c2" })
            )
            .await,
            Err("CANCELLED".into())
        );
        assert_eq!(
            call(
                &state,
                "run",
                json!({ "endpointId": added.id, "timeoutMs": 50 })
            )
            .await,
            Err("TIMEOUT".into())
        );
    }

    #[tokio::test]
    async fn requests_stay_on_the_address_and_within_the_declaration() {
        init_proxy();
        let tmp = TempDir::new().unwrap();
        let state = state_with(&tmp, &[HTTP_PERMISSION]);
        declare_one(&state, http_declaration());
        let (addr, seen) = loopback_server(ok_text("{}")).await;
        let added = add(&state, "server", http(&format!("http://{addr}/v1")));
        assert_eq!(added.target, http(&format!("http://{addr}")));

        let id = added.id.as_str();
        let out = call(
            &state,
            "fetch",
            json!({ "endpointId": id, "path": "/v1/models" }),
        )
        .await
        .unwrap();
        assert_eq!(out["status"], 200);
        let request = seen.lock()[0].to_ascii_lowercase();
        // Ollama answers 403 to an unknown Origin, and to a Host it does not know.
        assert!(!request.contains("\r\norigin:"));
        assert!(request.contains(&format!("\r\nhost: {addr}")));

        for (method, path) in [
            ("GET", "/api/tags"),
            ("POST", "/v1/models"),
            ("GET", "/v1/models/../../admin"),
            ("GET", "//example.com/v1/models"),
            ("GET", "http://example.com/v1/models"),
            ("POST", "/v1/load/a"),
        ] {
            assert_eq!(
                call(
                    &state,
                    "fetch",
                    json!({ "endpointId": id, "path": path, "method": method })
                )
                .await,
                Err("TARGET_NOT_ALLOWED".into()),
                "{method} {path}"
            );
        }
        assert_eq!(seen.lock().len(), 1, "a refused request is not sent");
    }

    #[tokio::test]
    async fn a_redirect_off_the_address_fails() {
        init_proxy();
        let tmp = TempDir::new().unwrap();
        let state = state_with(&tmp, &[HTTP_PERMISSION]);
        declare_one(&state, http_declaration());
        let (elsewhere, reached) = loopback_server(ok_text("{}")).await;
        let (addr, _) =
            loopback_server(redirect_to(302, &format!("http://{elsewhere}/v1/models"))).await;
        let added = add(&state, "server", http(&format!("http://{addr}")));
        assert_eq!(
            call(
                &state,
                "fetch",
                json!({ "endpointId": added.id, "path": "/v1/models" })
            )
            .await,
            Err("TARGET_NOT_ALLOWED".into())
        );
        assert!(reached.lock().is_empty());
    }

    #[tokio::test]
    async fn a_confirmed_action_reaches_its_risk_and_no_further() {
        init_proxy();
        let tmp = TempDir::new().unwrap();
        let state = state_with(&tmp, &[HTTP_PERMISSION, MCP_PERMISSION]);
        declare(
            &state,
            PLUGIN,
            vec![http_declaration(), mcp_declaration()],
            vec![],
        )
        .unwrap();
        let (addr, _) = loopback_server(ok_text("{}")).await;
        let server = add(&state, "server", http(&format!("http://{addr}")));
        let service = add(
            &state,
            "service",
            Target::Mcp {
                url: "http://127.0.0.1:1/mcp".into(),
            },
        );
        let load = |run: Option<&str>| {
            json!({
                "endpointId": server.id, "path": "/v1/load/a", "method": "POST",
                "body": "{}", "actionRunId": run,
            })
        };
        let delete = |run: Option<&str>| json!({ "endpointId": service.id, "tool": "delete", "actionRunId": run });

        let read = begin_action(&state, PLUGIN, &server.id, Risk::Read).unwrap();
        let write = begin_action(&state, PLUGIN, &server.id, Risk::Write).unwrap();
        for refused in [None, Some(read.as_str())] {
            assert_eq!(
                call(&state, "fetch", load(refused)).await,
                Err("TARGET_NOT_ALLOWED".into())
            );
        }
        assert!(call(&state, "fetch", load(Some(&write))).await.is_ok());
        // Bound to the endpoint that the user confirmed it for.
        assert_eq!(
            call(&state, "authorizeTool", delete(Some(&write))).await,
            Err("PERMISSION_DENIED".into())
        );
        let write = begin_action(&state, PLUGIN, &service.id, Risk::Write).unwrap();
        assert_eq!(
            call(&state, "authorizeTool", delete(Some(&write))).await,
            Err("TARGET_NOT_ALLOWED".into())
        );
        let destructive = begin_action(&state, PLUGIN, &service.id, Risk::Destructive).unwrap();
        let tool = call(&state, "authorizeTool", delete(Some(&destructive)))
            .await
            .unwrap();
        assert_eq!(tool["url"], "http://127.0.0.1:1/mcp");
        assert_eq!(tool["readOnly"], false);
        end_action(&state, &destructive);
        assert_eq!(
            call(&state, "authorizeTool", delete(Some(&destructive))).await,
            Err("PERMISSION_DENIED".into())
        );
        assert_eq!(
            call(
                &state,
                "authorizeTool",
                json!({ "endpointId": service.id, "tool": "other" })
            )
            .await,
            Err("TARGET_NOT_ALLOWED".into())
        );
    }

    #[tokio::test]
    async fn a_wider_declaration_asks_again_and_a_new_label_does_not() {
        let tmp = TempDir::new().unwrap();
        let state = state_with(&tmp, &[HTTP_PERMISSION]);
        declare_one(&state, http_declaration());
        let added = add(&state, "server", http("127.0.0.1:9"));
        let state_now = || grants(&state, Some(PLUGIN)).unwrap()[0].state;

        let mut relabelled = http_declaration();
        relabelled["label"] = json!("Renamed");
        relabelled["suggestedPorts"] = json!([1]);
        declare_one(&state, relabelled);
        assert_eq!(state_now(), EndpointState::Ready);

        let mut wider = http_declaration();
        wider["requests"][0]["path"] = json!("/*");
        declare_one(&state, wider);
        assert_eq!(state_now(), EndpointState::NeedsConfirmation);
        assert_eq!(
            call(
                &state,
                "fetch",
                json!({ "endpointId": added.id, "path": "/v1/models" })
            )
            .await,
            Err("CONFIRMATION_REQUIRED".into())
        );
        assert!(begin_action(&state, PLUGIN, &added.id, Risk::Read).is_err());

        let again = grant(
            &state,
            PLUGIN,
            "server",
            added.target.clone(),
            "Mine",
            Some(&added.id),
            None,
        )
        .unwrap();
        assert_eq!(again.id, added.id);
        assert_eq!(state_now(), EndpointState::Ready);
        assert_eq!(grants(&state, None).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn accounts_do_not_share_endpoints() {
        let tmp = TempDir::new().unwrap();
        let state = state_with(&tmp, &[HTTP_PERMISSION]);
        declare_one(&state, http_declaration());
        let added = add(&state, "server", http("127.0.0.1:9"));
        let run = begin_action(&state, PLUGIN, &added.id, Risk::Read).unwrap();

        state.activate_account("acct_b").unwrap();
        allow(&state, &[HTTP_PERMISSION]);
        assert!(grants(&state, None).unwrap().is_empty());
        assert_eq!(
            call(
                &state,
                "fetch",
                json!({ "endpointId": added.id, "path": "/v1/models" })
            )
            .await,
            Err("TARGET_NOT_ALLOWED".into())
        );
        let stale = grant(
            &state,
            PLUGIN,
            "server",
            http("127.0.0.1:9"),
            "",
            None,
            Some("acct_a"),
        );
        assert!(stale.is_err());

        state.activate_account("acct_a").unwrap();
        allow(&state, &[HTTP_PERMISSION]);
        assert_eq!(grants(&state, None).unwrap().len(), 1);
        assert!(
            allowed_risk(&state, PLUGIN, &added.id, Some(&run)).is_err(),
            "a switch ends what was confirmed"
        );
    }

    #[tokio::test]
    async fn a_permission_taken_back_or_an_uninstall_forgets_the_endpoints() {
        let tmp = TempDir::new().unwrap();
        let state = state_with(&tmp, &[HTTP_PERMISSION, MCP_PERMISSION]);
        let both = || {
            declare(
                &state,
                PLUGIN,
                vec![http_declaration(), mcp_declaration()],
                vec![],
            )
        };
        both().unwrap();
        add(&state, "server", http("127.0.0.1:9"));
        add(
            &state,
            "service",
            Target::Mcp {
                url: "https://example.com/mcp".into(),
            },
        );
        crate::permissions::revoke_permission_for_state(
            &state,
            PLUGIN.into(),
            HTTP_PERMISSION.into(),
            None,
        )
        .unwrap();
        let left = grants(&state, None).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].grant.target.kind(), "mcp");

        crate::lifecycle::plugin_uninstall_for_state(&state, PLUGIN.into(), false)
            .await
            .unwrap();
        both().unwrap();
        assert!(grants(&state, None).unwrap().is_empty());
    }

    #[tokio::test]
    async fn without_the_permission_nothing_is_added_and_nothing_runs() {
        let tmp = TempDir::new().unwrap();
        let state = state_with(&tmp, &[]);
        declare_one(&state, http_declaration());
        assert!(matches!(
            grant(
                &state,
                PLUGIN,
                "server",
                http("127.0.0.1:9"),
                "",
                None,
                None
            ),
            Err(PluginError::PermissionDenied { .. })
        ));
        for op in ["run", "fetch", "authorizeTool"] {
            assert_eq!(
                call(&state, op, json!({})).await,
                Err("PERMISSION_DENIED".into()),
                "{op}"
            );
        }
    }

    #[test]
    fn typed_addresses_are_brought_into_one_form_or_refused() {
        let http = |raw: &str| normalize(http(raw));
        for (raw, origin) in [
            ("localhost:11434", "http://localhost:11434"),
            (" http://127.0.0.1:8000/v1/ ", "http://127.0.0.1:8000"),
            ("http://[::1]:8000", "http://[::1]:8000"),
            ("https://Gpu.Example.com", "https://gpu.example.com"),
        ] {
            assert_eq!(
                http(raw),
                Ok(Target::Http {
                    origin: origin.into()
                }),
                "{raw}"
            );
        }
        for (raw, refusal) in [
            ("", Refusal::NotAUrl),
            ("ftp://host", Refusal::NotAUrl),
            ("http://user:pass@host", Refusal::CredentialsInUrl),
            ("http://169.254.169.254", Refusal::MetadataAddress),
            ("http://[::ffff:169.254.169.254]", Refusal::MetadataAddress),
            ("http://2852039166", Refusal::MetadataAddress),
            ("metadata.google.internal", Refusal::MetadataAddress),
        ] {
            assert_eq!(http(raw), Err(refusal), "{raw}");
        }
        let mcp = |url: &str| normalize(Target::Mcp { url: url.into() });
        assert_eq!(mcp("http://192.168.1.4/mcp"), Err(Refusal::HttpsRequired));
        assert_eq!(
            mcp("http://127.0.0.1:7001/mcp#x"),
            Ok(Target::Mcp {
                url: "http://127.0.0.1:7001/mcp".into()
            })
        );
        let program = |path: &str| {
            normalize(Target::Program {
                entry_path: path.into(),
            })
        };
        assert_eq!(program("orca"), Err(Refusal::NotAbsolute));
        let nowhere = std::env::temp_dir().join("cognia-no-such-program");
        assert_eq!(
            program(&nowhere.to_string_lossy()),
            Err(Refusal::NotAProgram)
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_program_is_found_on_path_first_then_at_known_places() {
        let (on_path, app) = (TempDir::new().unwrap(), TempDir::new().unwrap());
        let first = script(&on_path, "demo-tool", "exit 9");
        let second = script(&app, "launcher", "exit 9");
        std::fs::write(app.path().join("demo-tool"), "not executable").unwrap();
        let path = std::env::join_paths([app.path(), on_path.path()]).unwrap();
        let path = path.to_str().unwrap();
        assert_eq!(
            locate("demo-tool", &[second.clone(), first.clone()], path),
            [first, second]
        );
        assert!(locate("../demo-tool", &[], path).is_empty());
        assert!(locate("demo-tool", &["relative/demo-tool".into()], "").is_empty());
    }

    #[test]
    fn only_ports_that_something_listens_on_are_suggested() {
        let listener = |host: &str, port, process: &str| cognia_net::listeners::Listener {
            host: host.into(),
            port,
            pid: None,
            process: Some(process.into()),
        };
        let listeners = [
            listener("::1", 8000, "python"),
            listener("192.168.1.9", 8080, "other"),
            listener("*", 11434, "ollama"),
        ];
        let found = suggest(&[11434, 8000, 8080, 1234], &listeners);
        let found: Vec<_> = found
            .iter()
            .map(|c| (c.target.clone(), c.process.as_deref()))
            .collect();
        assert_eq!(
            found,
            [
                (http("http://127.0.0.1:11434"), Some("ollama")),
                (http("http://[::1]:8000"), Some("python")),
            ]
        );
    }

    #[test]
    fn a_declaration_that_the_host_cannot_enforce_is_refused() {
        let tmp = TempDir::new().unwrap();
        let state = state_with(&tmp, &[]);
        let mut no_binary = program_declaration();
        no_binary["program"] = json!({ "linux": "undeclared" });
        let mut bad_method = http_declaration();
        bad_method["requests"][0]["method"] = json!("DELETE");
        let mut no_tools = mcp_declaration();
        no_tools["tools"] = json!([]);
        for bad in [
            no_binary,
            bad_method,
            no_tools,
            json!({ "id": "x", "label": "X", "kind": "ssh" }),
        ] {
            assert!(
                declare(&state, PLUGIN, vec![bad.clone()], vec![]).is_err(),
                "{bad}"
            );
        }
        assert!(declare(
            &state,
            PLUGIN,
            vec![http_declaration(), http_declaration()],
            vec![]
        )
        .is_err());
        assert!(state.endpoint_declarations.read().is_empty());
    }

    #[test]
    fn host_requests_use_the_wire_names() {
        let request: HostRequest = serde_json::from_value(json!({
            "op": "grant", "pluginId": "p", "declarationId": "d",
            "target": { "kind": "program", "entryPath": "/bin/x" }, "expectedAccountId": "a",
        }))
        .unwrap();
        assert!(
            matches!(request, HostRequest::Grant { declaration_id, .. } if declaration_id == "d")
        );
        let request: HostRequest = serde_json::from_value(
            json!({ "op": "begin-action", "pluginId": "p", "endpointId": "e", "risk": "write" }),
        )
        .unwrap();
        assert!(matches!(
            request,
            HostRequest::BeginAction {
                risk: Risk::Write,
                ..
            }
        ));
    }

    #[test]
    fn a_sign_in_goes_with_its_endpoint_and_with_its_server() {
        let tmp = TempDir::new().unwrap();
        let state = state_with(&tmp, &[MCP_PERMISSION]);
        declare_one(&state, mcp_declaration());
        let mcp = |port: u16| Target::Mcp {
            url: format!("http://127.0.0.1:{port}/mcp"),
        };
        let key = |grant: &EndpointGrant| sign_in_key("acct_a", &grant.id);
        let sign_in = |grant: &EndpointGrant| {
            cognia_secrets::secret_store::set(MCP_OAUTH_SERVICE, &key(grant), "{}").unwrap();
        };
        let signed_in = |grant: &EndpointGrant| {
            cognia_secrets::secret_store::get(MCP_OAUTH_SERVICE, &key(grant))
                .unwrap()
                .is_some()
        };
        let again = |id: &str, target: Target| {
            grant(&state, PLUGIN, "service", target, "", Some(id), None).unwrap()
        };

        let first = add(&state, "service", mcp(7001));
        sign_in(&first);
        // Confirming the same address again keeps it, another address does not.
        again(&first.id, mcp(7001));
        assert!(signed_in(&first));
        again(&first.id, mcp(7002));
        assert!(!signed_in(&first));

        sign_in(&first);
        remove(&state, PLUGIN, &first.id).unwrap();
        assert!(!signed_in(&first));

        let second = add(&state, "service", mcp(7003));
        sign_in(&second);
        crate::permissions::revoke_permission_for_state(
            &state,
            PLUGIN.into(),
            MCP_PERMISSION.into(),
            None,
        )
        .unwrap();
        assert!(!signed_in(&second));

        allow(&state, &[MCP_PERMISSION]);
        let third = add(&state, "service", mcp(7004));
        sign_in(&third);
        forget_plugin(&state, PLUGIN).unwrap();
        assert!(!signed_in(&third));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_host_compares_real_paths() {
        let tmp = TempDir::new().unwrap();
        let state = state_with(&tmp, &[]);
        let real = std::fs::canonicalize(tmp.path()).unwrap().join("repo");
        std::fs::create_dir(&real).unwrap();
        let link = tmp.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let request = json!({
            "op": "canonicalize", "paths": [link, tmp.path().join("missing")],
        });
        let answer = host_request(&state, serde_json::from_value(request).unwrap())
            .await
            .unwrap();
        assert_eq!(answer, json!([real, null]));
        let request = serde_json::from_value(json!({ "op": "platform" })).unwrap();
        assert_eq!(host_request(&state, request).await.unwrap(), platform());
    }
}
