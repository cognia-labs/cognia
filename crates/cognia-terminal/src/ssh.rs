//! Native SSH terminal transport.
//!
//! Host metadata arrives from renderer settings, while authentication secrets
//! are resolved from the OS keyring in this process. Server keys use a
//! dedicated OpenSSH `known_hosts` file with TOFU semantics: first use is
//! learned, later connections must match, and changed keys fail closed.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use cognia_secrets::keyring_secrets;
use russh::client;
use russh::client::{ChannelOpenHandle, Msg as ClientMsg};
use russh::keys::agent::client::{AgentClient, AgentStream};
use russh::keys::agent::AgentIdentity;
use russh::keys::key::PrivateKeyWithHashAlg;
use russh::keys::known_hosts::{known_host_keys_path, learn_known_hosts_path};
use russh::keys::{check_known_hosts_path, load_secret_key, ssh_key};
use russh::{Channel, ChannelMsg, ChannelOpenFailure, Disconnect};
use serde::{Deserialize, Serialize};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch, Notify};
use tokio::task::JoinHandle;

use crate::host::HostedTerminalProcess;
use crate::integration::ShellKind;
use crate::osc633::{partition_chunk_events, ChunkSegment, Osc633Parser};
use crate::replay::ReplayBuffer;
use crate::session::{EventSink, TerminalEvent};
use crate::ssh_forward::{
    validate_dynamic_forwards, validate_local_forwards, validate_remote_forwards, DynamicForward,
    ForwardRegistry, ForwardRunState, ForwardStatus, LocalForward, RemoteForward,
    FORWARD_BIND_ADDRESS, MAX_JUMP_DEPTH,
};

const SSH_CREDENTIAL_NAMESPACE: &str = "cognia-ssh";
/// Prefix marking a spawn failure the renderer must render as a security
/// warning rather than a generic connection error. The payload after the colon
/// is a JSON [`HostKeyChange`].
///
/// A prefixed code is how this module already carries machine-readable detail
/// through the host's `String` error channel (see the
/// `ssh_shell_integration_*` degraded reasons), so it needs no wire-protocol
/// change to reach the renderer intact.
pub const HOST_KEY_CHANGED_CODE: &str = "ssh_host_key_changed";
/// Prefix marking a pre-auth refusal when an unknown server host key is
/// presented under [`HostKeyTrustPolicy::Strict`]. No credentials are sent
/// before the user confirms the presented fingerprint.
pub const HOST_KEY_UNKNOWN_CODE: &str = "ssh_host_key_unknown";
/// Prefix marking a `keyboard-interactive` 2FA/OTP challenge the user must
/// answer before retrying with `otpCode` (D1.3).
pub const KEYBOARD_INTERACTIVE_CODE: &str = "ssh_keyboard_interactive_required";
const COMMAND_QUEUE_CAPACITY: usize = 256;

/// Process-wide lock serializing reads and atomic rewrites of `known_hosts`.
static KNOWN_HOSTS_LOCK: StdMutex<()> = StdMutex::new(());

fn atomic_write_file(path: &Path, contents: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("known_hosts directory could not be created: {error}"))?;
    }
    let tmp_name = format!(
        ".{}.tmp.{}",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("known_hosts"),
        uuid::Uuid::new_v4().simple()
    );
    let tmp_path = path.with_file_name(tmp_name);
    let write_res = (|| -> std::io::Result<()> {
        use std::io::Write as _;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp_path)?;
        file.write_all(contents.as_bytes())?;
        file.sync_all()?;
        std::fs::rename(&tmp_path, path)?;
        Ok(())
    })();
    if let Err(error) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!(
            "known_hosts could not be written atomically: {error}"
        ));
    }
    Ok(())
}
const RECONNECT_DELAYS: [Duration; 5] = [
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(5),
    Duration::from_secs(10),
    Duration::from_secs(30),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostKeyStatus {
    Learned,
    Verified,
}

impl HostKeyStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Learned => "learned",
            Self::Verified => "verified",
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SshAuthMethod {
    Password,
    PrivateKey,
    /// Delegate the signature to a running `ssh-agent`. The private key never
    /// leaves the agent, so nothing is read from the keyring for this method.
    Agent,
}

/// One bastion on the way to the target, ordered outermost first.
///
/// A hop is a full SSH endpoint, not a transparent relay: it authenticates on
/// its own account and its host key is verified against the same `known_hosts`
/// file as any other server. Profile ids stay in the renderer — this process
/// only ever sees an address and the keyring reference that unlocks it.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshJumpHop {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: SshAuthMethod,
    #[serde(default)]
    pub credential_ref: Option<String>,
    #[serde(default)]
    pub private_key_path: Option<String>,
}

fn validate_endpoint(
    host: &str,
    port: u16,
    username: &str,
    auth_method: SshAuthMethod,
    private_key_path: Option<&str>,
) -> Result<(), String> {
    if host.trim().is_empty() || host.chars().any(char::is_whitespace) {
        return Err("SSH host is invalid".into());
    }
    if username.trim().is_empty() || username.chars().any(char::is_whitespace) {
        return Err("SSH username is invalid".into());
    }
    if port == 0 {
        return Err("SSH port is invalid".into());
    }
    if auth_method == SshAuthMethod::PrivateKey
        && private_key_path.is_none_or(|path| path.trim().is_empty())
    {
        return Err("SSH private key path is required".into());
    }
    Ok(())
}

impl SshJumpHop {
    fn validate(&self) -> Result<(), String> {
        validate_endpoint(
            &self.host,
            self.port,
            &self.username,
            self.auth_method,
            self.private_key_path.as_deref(),
        )
        .map_err(|error| format!("{error} (jump host {}:{})", self.host, self.port))
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum HostKeyTrustPolicy {
    /// Prompt before authenticating when a server's key is not yet in
    /// `known_hosts` (`ssh_host_key_unknown:<json>`).
    Strict,
    /// Legacy auto-learn on first contact.
    #[default]
    AutoLearn,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum SshTransportKind {
    /// Built-in in-process `russh` engine (default everywhere).
    #[default]
    Russh,
    /// Opt-in Desktop system OpenSSH binary with `ControlMaster` multiplexing (D1.3).
    OpenSsh,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KeyboardInteractiveChallenge {
    pub name: String,
    pub instructions: String,
    pub prompts: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshSpawnRequest {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: SshAuthMethod,
    pub credential_ref: Option<String>,
    pub private_key_path: Option<String>,
    pub rows: u16,
    pub cols: u16,
    pub project_id: Option<String>,
    pub profile_id: String,
    pub display_name: String,
    /// Bastions to traverse, outermost first. Empty means a direct connection.
    #[serde(default)]
    pub jump_chain: Vec<SshJumpHop>,
    #[serde(default)]
    pub local_forwards: Vec<LocalForward>,
    #[serde(default)]
    pub remote_forwards: Vec<RemoteForward>,
    /// Dynamic SOCKS5 forwards (`-D`, loopback-only `127.0.0.1`, D1.3).
    #[serde(default)]
    pub dynamic_forwards: Vec<DynamicForward>,
    /// Optional OpenSSH `ProxyCommand` template supporting `%h`, `%p`, `%%` (D1.3).
    #[serde(default)]
    pub proxy_command: Option<String>,
    /// Engine selection: `russh` default or opt-in Desktop `openssh` (D1.3).
    #[serde(default)]
    pub transport: SshTransportKind,
    /// Transient one-time 2FA/OTP response for `keyboard-interactive` (never persisted).
    #[serde(default)]
    pub otp_code: Option<String>,
    /// Pre-auth host-key verification mode (`strict` refuses unknown keys
    /// before sending credentials unless `accept_host_key_fingerprint` matches).
    #[serde(default)]
    pub host_key_trust_policy: HostKeyTrustPolicy,
    /// Exact SHA-256 fingerprint explicitly confirmed by the user on first use.
    #[serde(default)]
    pub accept_host_key_fingerprint: Option<String>,
    /// Opt-in OSC 633 shell integration (defaults to `false` to avoid blind
    /// `eval` injection into remote PTY stdin).
    #[serde(default)]
    pub enable_shell_integration: bool,
}

impl SshSpawnRequest {
    pub fn validate(&self) -> Result<(), String> {
        validate_endpoint(
            &self.host,
            self.port,
            &self.username,
            self.auth_method,
            self.private_key_path.as_deref(),
        )?;
        if self.profile_id.trim().is_empty() {
            return Err("SSH profile id is required".into());
        }
        if self.rows == 0 || self.cols == 0 {
            return Err("SSH terminal size is invalid".into());
        }
        if self.jump_chain.len() > MAX_JUMP_DEPTH {
            return Err(format!("SSH jump chain exceeds {MAX_JUMP_DEPTH} hops"));
        }
        for hop in &self.jump_chain {
            hop.validate()?;
        }
        validate_local_forwards(&self.local_forwards)?;
        validate_remote_forwards(&self.remote_forwards)?;
        validate_dynamic_forwards(&self.dynamic_forwards, &self.local_forwards)?;
        if let Some(cmd) = self.proxy_command.as_deref().map(str::trim) {
            if !cmd.is_empty() && (cmd.contains('\n') || cmd.contains('\r') || cmd.contains('\0')) {
                return Err("SSH ProxyCommand contains invalid control characters".into());
            }
        }
        Ok(())
    }

    fn has_forwards(&self) -> bool {
        !self.local_forwards.is_empty()
            || !self.remote_forwards.is_empty()
            || !self.dynamic_forwards.is_empty()
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
struct StoredCredential {
    #[serde(default)]
    password: Option<String>,
    #[serde(default)]
    passphrase: Option<String>,
}

fn parse_stored_credential(raw: &str) -> Result<StoredCredential, String> {
    let credential: StoredCredential =
        serde_json::from_str(raw).map_err(|_| "invalid SSH credential payload".to_string())?;
    if credential.password.as_deref().is_none_or(str::is_empty)
        && credential.passphrase.as_deref().is_none_or(str::is_empty)
    {
        return Err("invalid SSH credential payload".into());
    }
    Ok(credential)
}

fn load_credential_for(
    auth_method: SshAuthMethod,
    credential_ref: Option<&str>,
) -> Result<StoredCredential, String> {
    // The agent owns the key material and signs on our behalf, so there is
    // nothing to resolve. Short-circuit before the keyring lookup so a stale
    // `credential_ref` left behind by an auth-method switch cannot fail the
    // connection with a missing-secret error.
    if auth_method == SshAuthMethod::Agent {
        return Ok(StoredCredential {
            password: None,
            passphrase: None,
        });
    }
    let Some(reference) = credential_ref else {
        if auth_method == SshAuthMethod::Password {
            return Err("SSH password credential is required".into());
        }
        return Ok(StoredCredential {
            password: None,
            passphrase: None,
        });
    };
    let raw = keyring_secrets::get(SSH_CREDENTIAL_NAMESPACE, reference)?
        .ok_or_else(|| "SSH credential was not found in the OS keyring".to_string())?;
    parse_stored_credential(&raw)
}

fn load_stored_credential(request: &SshSpawnRequest) -> Result<StoredCredential, String> {
    load_credential_for(request.auth_method, request.credential_ref.as_deref())
}

/// Every secret a connection needs, resolved once.
///
/// Jump hops each unlock their own keyring entry, and all of them are read in
/// the single blocking task that already wraps the target's lookup — the
/// keyring is a synchronous, occasionally slow OS call, and a reconnect must
/// not go back to it (nor prompt again) for secrets it already holds.
#[derive(Debug, Clone)]
struct SshCredentials {
    target: StoredCredential,
    hops: Vec<StoredCredential>,
}

fn load_all_credentials(request: &SshSpawnRequest) -> Result<SshCredentials, String> {
    let hops = request
        .jump_chain
        .iter()
        .map(|hop| {
            load_credential_for(hop.auth_method, hop.credential_ref.as_deref())
                .map_err(|error| format!("{error} (jump host {}:{})", hop.host, hop.port))
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(SshCredentials {
        target: load_stored_credential(request)?,
        hops,
    })
}

/// What the server presented, when it does not match what we already trust.
///
/// Carried to the renderer so the warning can name both fingerprints. A changed
/// host key is either a re-provisioned server or a machine-in-the-middle, and
/// the user is the only one who can tell those apart.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostKeyChange {
    pub host: String,
    pub port: u16,
    /// Fingerprint recorded on first connect. `None` when the stored entry
    /// cannot be read back — a hand-edited or truncated `known_hosts`.
    pub known_fingerprint: Option<String>,
    pub presented_fingerprint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostKeyUnknown {
    pub host: String,
    pub port: u16,
    pub key_type: String,
    pub presented_fingerprint: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostKeyVerdict {
    Learned,
    Verified,
    Changed(HostKeyChange),
    Unknown(HostKeyUnknown),
}

fn fingerprint_of(key: &ssh_key::PublicKey) -> String {
    key.fingerprint(ssh_key::HashAlg::Sha256).to_string()
}

/// Fingerprint currently recorded for `host:port`, if it can be read back.
fn stored_host_fingerprint(host: &str, port: u16, known_hosts_path: &Path) -> Option<String> {
    known_host_keys_path(host, port, known_hosts_path)
        .ok()?
        .first()
        .map(|(_, key)| fingerprint_of(key))
}

pub fn verify_or_learn_host_key(
    host: &str,
    port: u16,
    key: &ssh_key::PublicKey,
    known_hosts_path: &Path,
) -> Result<HostKeyVerdict, russh::keys::Error> {
    verify_host_key_with_policy(
        host,
        port,
        key,
        known_hosts_path,
        HostKeyTrustPolicy::AutoLearn,
        None,
    )
}

pub fn verify_host_key_with_policy(
    host: &str,
    port: u16,
    key: &ssh_key::PublicKey,
    known_hosts_path: &Path,
    policy: HostKeyTrustPolicy,
    accept_fingerprint: Option<&str>,
) -> Result<HostKeyVerdict, russh::keys::Error> {
    let _lock = KNOWN_HOSTS_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match check_known_hosts_path(host, port, key, known_hosts_path) {
        Ok(true) => Ok(HostKeyVerdict::Verified),
        Ok(false) => {
            let presented = fingerprint_of(key);
            let approved = accept_fingerprint.is_some_and(|fp| fp.trim() == presented);
            if policy == HostKeyTrustPolicy::Strict && !approved {
                return Ok(HostKeyVerdict::Unknown(HostKeyUnknown {
                    host: host.to_string(),
                    port,
                    key_type: key.algorithm().to_string(),
                    presented_fingerprint: presented,
                }));
            }
            learn_known_hosts_path(host, port, key, known_hosts_path)?;
            Ok(HostKeyVerdict::Learned)
        }
        // A mismatch is a verdict, not a malfunction: it still fails the
        // connection closed, but the caller needs both fingerprints to explain
        // why rather than surfacing a bare library error.
        Err(russh::keys::Error::KeyChanged { .. }) => Ok(HostKeyVerdict::Changed(HostKeyChange {
            host: host.to_string(),
            port,
            known_fingerprint: stored_host_fingerprint(host, port, known_hosts_path),
            presented_fingerprint: fingerprint_of(key),
        })),
        Err(other) => Err(other),
    }
}

/// Drop every recorded key for `host:port` so the next connection re-learns it.
///
/// Deliberately narrow: it rewrites `known_hosts` without the matching lines
/// rather than exposing a general edit, and it is only reachable from a
/// local-identity caller (ADR-0082 §8.3 — a remote or mobile client must never
/// be able to re-trust a server on the desktop's behalf).
pub fn forget_host_key(host: &str, port: u16, known_hosts_path: &Path) -> Result<usize, String> {
    let _lock = KNOWN_HOSTS_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let entries = known_host_keys_path(host, port, known_hosts_path)
        .map_err(|error| format!("known_hosts could not be read: {error}"))?;
    if entries.is_empty() {
        return Ok(0);
    }
    let doomed: std::collections::HashSet<usize> = entries.iter().map(|(line, _)| *line).collect();
    let contents = std::fs::read_to_string(known_hosts_path)
        .map_err(|error| format!("known_hosts could not be read: {error}"))?;
    // `known_host_keys_path` reports 1-based line numbers.
    let kept: Vec<&str> = contents
        .lines()
        .enumerate()
        .filter(|(index, _)| !doomed.contains(&(index + 1)))
        .map(|(_, line)| line)
        .collect();
    let mut next = kept.join("\n");
    if !next.is_empty() {
        next.push('\n');
    }
    atomic_write_file(known_hosts_path, &next)?;
    Ok(doomed.len())
}

/// A key learned by this desktop's SSH client. No credential material is exposed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedHostKey {
    pub host: String,
    pub port: u16,
    pub key_type: String,
    pub fingerprint: String,
}

fn known_host_address(address: &str) -> Option<(&str, u16)> {
    // Cognia writes literal names, never wildcard, hashed or marked entries.
    if address.is_empty() || address.contains(['|', '*', '?', '!', '@']) {
        return None;
    }
    if let Some(bracketed) = address.strip_prefix('[') {
        let (host, port) = bracketed.rsplit_once("]:")?;
        let port = port.parse::<u16>().ok()?;
        return (!host.is_empty() && port > 0).then_some((host, port));
    }
    Some((address, 22))
}

/// Read the owner-only TOFU file, including hosts with no remaining saved profile.
pub fn list_host_keys(path: &Path) -> Result<Vec<TrustedHostKey>, String> {
    let _lock = KNOWN_HOSTS_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    list_host_keys_unlocked(path)
}

fn list_host_keys_unlocked(path: &Path) -> Result<Vec<TrustedHostKey>, String> {
    let contents = match std::fs::read_to_string(path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(error) => return Err(format!("known_hosts could not be read: {error}")),
    };
    let mut entries = Vec::new();
    for (index, line) in contents.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let fields: Vec<_> = line.split_whitespace().collect();
        let invalid = || format!("known_hosts has an unsupported entry on line {}", index + 1);
        if fields.len() < 3 {
            return Err(invalid());
        }
        let key = ssh_key::PublicKey::from_openssh(&format!("{} {}", fields[1], fields[2]))
            .map_err(|_| invalid())?;
        for address in fields[0].split(',') {
            // Refuse an imported format we cannot display faithfully rather than
            // presenting a partial trust inventory as if it were complete.
            let (host, port) = known_host_address(address).ok_or_else(invalid)?;
            entries.push(TrustedHostKey {
                host: host.to_string(),
                port,
                key_type: key.algorithm().to_string(),
                fingerprint: fingerprint_of(&key),
            });
        }
    }
    entries.sort_by(|a, b| {
        (&a.host, a.port, &a.key_type, &a.fingerprint).cmp(&(
            &b.host,
            b.port,
            &b.key_type,
            &b.fingerprint,
        ))
    });
    entries.dedup();
    Ok(entries)
}

/// Forget only the displayed key, preserving other algorithms and host aliases.
pub fn forget_host_key_entry(
    host: &str,
    port: u16,
    fingerprint: &str,
    path: &Path,
) -> Result<usize, String> {
    let _lock = KNOWN_HOSTS_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let entries = list_host_keys_unlocked(path)?;
    if !entries
        .iter()
        .any(|entry| entry.host == host && entry.port == port && entry.fingerprint == fingerprint)
    {
        return Ok(0);
    }
    let matches_address = |name: &str| known_host_address(name) == Some((host, port));
    let contents = std::fs::read_to_string(path)
        .map_err(|error| format!("known_hosts could not be read: {error}"))?;
    let mut removed = 0;
    let mut kept = Vec::new();
    for line in contents.lines() {
        let fields: Vec<_> = line.split_whitespace().collect();
        if fields.len() >= 3 && !line.trim_start().starts_with('#') {
            let key = ssh_key::PublicKey::from_openssh(&format!("{} {}", fields[1], fields[2]))
                .map_err(|error| error.to_string())?;
            if fingerprint_of(&key) == fingerprint && fields[0].split(',').any(matches_address) {
                removed += 1;
                let aliases: Vec<_> = fields[0]
                    .split(',')
                    .filter(|name| !matches_address(name))
                    .collect();
                if !aliases.is_empty() {
                    kept.push(format!("{} {}", aliases.join(","), fields[1..].join(" ")));
                }
                continue;
            }
        }
        kept.push(line.to_string());
    }
    let mut next = kept.join("\n");
    if !next.is_empty() {
        next.push('\n');
    }
    atomic_write_file(path, &next)?;
    Ok(removed)
}

#[derive(Debug, Default)]
struct HostObservation {
    status: Option<HostKeyStatus>,
    fingerprint: Option<String>,
    changed: Option<HostKeyChange>,
    unknown: Option<HostKeyUnknown>,
}

#[derive(Clone)]
struct ClientHandler {
    host: String,
    port: u16,
    known_hosts_path: PathBuf,
    trust_policy: HostKeyTrustPolicy,
    accept_fingerprint: Option<String>,
    observation: Arc<StdMutex<HostObservation>>,
    /// Present only on the target connection. Jump hops carry no forwards, so
    /// an inbound channel on a bastion has nowhere to land and is refused.
    forwards: Option<Arc<ForwardRegistry>>,
}

#[derive(Debug, thiserror::Error)]
enum ClientHandlerError {
    #[error(transparent)]
    Russh(#[from] russh::Error),
    #[error(transparent)]
    Key(#[from] russh::keys::Error),
}

impl client::Handler for ClientHandler {
    type Error = ClientHandlerError;

    async fn check_server_key(
        &mut self,
        server_key: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        // The current trust store pins raw host keys, not certificate authorities.
        let russh::keys::PublicKeyOrCertificate::PublicKey {
            key: server_public_key,
            ..
        } = server_key
        else {
            return Ok(false);
        };
        let verdict = verify_host_key_with_policy(
            &self.host,
            self.port,
            server_public_key,
            &self.known_hosts_path,
            self.trust_policy,
            self.accept_fingerprint.as_deref(),
        )?;
        let mut observation = self
            .observation
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        observation.fingerprint = Some(fingerprint_of(server_public_key));
        match verdict {
            HostKeyVerdict::Learned => observation.status = Some(HostKeyStatus::Learned),
            HostKeyVerdict::Verified => observation.status = Some(HostKeyStatus::Verified),
            // Reject rather than erroring so the recorded change survives for
            // `connect_remote` to turn into a message the user can act on.
            HostKeyVerdict::Changed(change) => {
                observation.changed = Some(change);
                return Ok(false);
            }
            // Pre-auth strict TOFU refusal: abort BEFORE sending any password
            // or key signature so the user can inspect the fingerprint first.
            HostKeyVerdict::Unknown(unknown) => {
                observation.unknown = Some(unknown);
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// A `-R` connection arriving from the server.
    ///
    /// The server names only the port it accepted on, so the port is the whole
    /// authorization check: it must belong to a rule this session asked for and
    /// still has switched on. Anything else — a stale forward from before a
    /// toggle, or a server opening a channel we never requested — is rejected
    /// rather than dialled into the user's machine.
    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: Channel<ClientMsg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        let target = u16::try_from(connected_port)
            .ok()
            .and_then(|port| self.forwards.as_ref()?.remote_target(port));
        let (Some(rule), Some(registry)) = (target, self.forwards.clone()) else {
            log::warn!(
                "rejecting unsolicited SSH forwarded-tcpip on {connected_address}:{connected_port}"
            );
            reply
                .reject(ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        };
        reply.accept().await;
        tokio::spawn(serve_remote_forward(channel, rule, registry));
        Ok(())
    }

    /// The server has no business opening a `direct-tcpip` to us; only a server
    /// we are forwarding *to* would, and that is the callback above.
    async fn server_channel_open_direct_tcpip(
        &mut self,
        _channel: Channel<ClientMsg>,
        host_to_connect: &str,
        port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        log::warn!(
            "rejecting server-initiated SSH direct-tcpip to {host_to_connect}:{port_to_connect}"
        );
        reply
            .reject(ChannelOpenFailure::AdministrativelyProhibited)
            .await;
        Ok(())
    }
}

struct RemoteConnection {
    handle: Arc<client::Handle<ClientHandler>>,
    /// Bastions, outermost first. Held for their lifetime alone — never read —
    /// because dropping a hop's handle tears down the SSH session carrying
    /// every hop nested inside it, target included.
    #[allow(dead_code)]
    jump_handles: Vec<Arc<client::Handle<ClientHandler>>>,
    reader: russh::ChannelReadHalf,
    writer: russh::ChannelWriteHalf<client::Msg>,
}

#[derive(Debug, Clone)]
struct SshIntegrationNegotiation {
    enabled: bool,
    degraded_reason: Option<String>,
}

async fn probe_remote_shell(
    handle: &client::Handle<ClientHandler>,
) -> Result<Option<ShellKind>, String> {
    let mut channel = handle
        .channel_open_session()
        .await
        .map_err(|error| format!("SSH shell probe channel failed: {error}"))?;
    channel
        .exec(true, "printf 'COGNIA_SHELL=%s\\n' \"$SHELL\"")
        .await
        .map_err(|error| format!("SSH shell probe was rejected: {error}"))?;
    let output = tokio::time::timeout(Duration::from_secs(3), async {
        let mut bytes = Vec::new();
        while let Some(message) = channel.wait().await {
            match message {
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. }
                    if bytes.len() + data.len() <= 4096 =>
                {
                    bytes.extend_from_slice(&data);
                }
                ChannelMsg::ExitStatus { .. } | ChannelMsg::Close => break,
                _ => {}
            }
        }
        bytes
    })
    .await
    .map_err(|_| "SSH shell probe timed out".to_string())?;
    Ok(classify_remote_shell(&output))
}

/// Offer every identity the agent holds and stop at the first one the server
/// accepts.
///
/// A rejected identity is ordinary rather than exceptional — an agent commonly
/// carries keys for hosts other than this one — so a refusal advances to the
/// next candidate instead of aborting. Only an exhausted list is a failure.
async fn authenticate_via_agent<S>(
    agent: &mut AgentClient<S>,
    handle: &mut client::Handle<ClientHandler>,
    username: &str,
) -> Result<bool, String>
where
    S: AgentStream + Send + Unpin,
{
    let identities = agent
        .request_identities()
        .await
        .map_err(|error| format!("SSH agent did not return identities: {error}"))?;
    if identities.is_empty() {
        return Err("SSH agent holds no identities; add one with `ssh-add`".into());
    }
    let hash = handle
        .best_supported_rsa_hash()
        .await
        .map_err(|error| format!("SSH RSA negotiation failed: {error}"))?
        .flatten();
    for identity in identities {
        let accepted = match identity {
            AgentIdentity::PublicKey { key, .. } => handle
                .authenticate_publickey_with(username, key, hash, agent)
                .await
                .map(|result| result.success()),
            AgentIdentity::Certificate { certificate, .. } => handle
                .authenticate_certificate_with(username, certificate, hash, agent)
                .await
                .map(|result| result.success()),
        };
        if matches!(accepted, Ok(true)) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Reach the platform's agent and run the identity walk against it.
///
/// Unix resolves `SSH_AUTH_SOCK` to a Unix-domain socket. Windows has no such
/// socket: OpenSSH for Windows exposes a named pipe (which `SSH_AUTH_SOCK`
/// names when set, otherwise the well-known path), and PuTTY's Pageant is the
/// other agent in common use, so both are tried before reporting failure.
#[cfg(unix)]
async fn authenticate_with_platform_agent(
    handle: &mut client::Handle<ClientHandler>,
    username: &str,
) -> Result<bool, String> {
    let mut agent = AgentClient::connect_env().await.map_err(|error| {
        format!("SSH agent is unavailable; check that SSH_AUTH_SOCK is set ({error})")
    })?;
    authenticate_via_agent(&mut agent, handle, username).await
}

#[cfg(windows)]
async fn authenticate_with_platform_agent(
    handle: &mut client::Handle<ClientHandler>,
    username: &str,
) -> Result<bool, String> {
    const DEFAULT_AGENT_PIPE: &str = r"\\.\pipe\openssh-ssh-agent";
    let pipe = std::env::var("SSH_AUTH_SOCK").unwrap_or_else(|_| DEFAULT_AGENT_PIPE.to_string());
    match AgentClient::connect_named_pipe(pipe.as_str()).await {
        Ok(mut agent) => authenticate_via_agent(&mut agent, handle, username).await,
        Err(pipe_error) => {
            let mut agent = AgentClient::connect_pageant().await.map_err(|pageant_error| {
                format!(
                    "SSH agent is unavailable (named pipe {pipe}: {pipe_error}; Pageant: {pageant_error})"
                )
            })?;
            authenticate_via_agent(&mut agent, handle, username).await
        }
    }
}

/// Turn a failed handshake into the most specific thing we know.
///
/// A rejected server key surfaces as a plain transport failure, so the handler's
/// observation is consulted first: a changed fingerprint is a security event and
/// must not be reported as "connection failed".
fn describe_connect_failure(
    host: &str,
    port: u16,
    error: &dyn std::fmt::Display,
    observation: &StdMutex<HostObservation>,
) -> String {
    let (changed, unknown) = {
        let guard = observation
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        (guard.changed.clone(), guard.unknown.clone())
    };
    if let Some(change) = changed {
        let payload = serde_json::to_string(&change).unwrap_or_else(|_| "{}".to_string());
        return format!("{HOST_KEY_CHANGED_CODE}:{payload}");
    }
    if let Some(unknown) = unknown {
        let payload = serde_json::to_string(&unknown).unwrap_or_else(|_| "{}".to_string());
        return format!("{HOST_KEY_UNKNOWN_CODE}:{payload}");
    }
    format!("SSH connection to {host}:{port} failed: {error}")
}

fn is_non_retryable_ssh_error(error: &str) -> bool {
    error.starts_with(&format!("{HOST_KEY_CHANGED_CODE}:"))
        || error.starts_with(&format!("{HOST_KEY_UNKNOWN_CODE}:"))
        || error.starts_with(&format!("{KEYBOARD_INTERACTIVE_CODE}:"))
        || error.contains("authentication was rejected")
}

/// How long a connection may go without anything arriving before russh gives
/// up on it (`russh::Error::InactivityTimeout`).
///
/// This is the one dead-peer detector for every phase of a connection. Before
/// authentication it bounds a handshake that stalls (a tarpit that sends a
/// banner and then nothing, a blackholed route mid key exchange). After it, it
/// bounds a peer that stopped answering. russh resets the timer on every loop
/// iteration that did not itself send a russh-generated keepalive: any packet
/// received, and any message this side sends through the handle.
const SSH_INACTIVITY_TIMEOUT: Duration = Duration::from_secs(30);

/// How often an authenticated connection asks the server to prove it is alive.
///
/// Without this an idle shell receives nothing, so the inactivity timer above
/// fires after 30 s of quiet and the reconnect ladder replaces the user's shell
/// with a fresh one, losing its state. The server's reply to
/// `keepalive@openssh.com` (`REQUEST_FAILURE` from OpenSSH, `REQUEST_SUCCESS`
/// from others) is received data, so a live idle session never trips the
/// timer. Kept well under [`SSH_INACTIVITY_TIMEOUT`] so the reply has a full
/// interval of round-trip slack before the timer could fire.
const SSH_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);

/// The liveness policy every dialled SSH connection runs under: target, each
/// jump hop, and the SFTP sessions that share [`dial_authenticated`].
///
/// A struct rather than two free constants so the end-to-end tests can drive the
/// real dial path with millisecond timings instead of waiting out 30 s.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct LinkPolicy {
    inactivity_timeout: Duration,
    heartbeat_interval: Duration,
}

impl LinkPolicy {
    const STANDARD: Self = Self {
        inactivity_timeout: SSH_INACTIVITY_TIMEOUT,
        heartbeat_interval: SSH_HEARTBEAT_INTERVAL,
    };

    /// The russh transport configuration.
    ///
    /// `keepalive_interval` stays `None` on purpose, even though russh's own
    /// keepalive looks like the obvious fix for idle drops. In russh 0.63 the
    /// keepalive timer starts with the session loop, before authentication. When
    /// it fires pre-auth (no packet for one interval during key exchange, or
    /// while an agent waits on a Touch ID approval) russh sends nothing because
    /// the session is not yet `Authenticated`, does not re-arm the timer, and
    /// treats the iteration as "did not send a keepalive", which resets the
    /// inactivity timer. The elapsed `Sleep` is then ready on every poll, so the
    /// loop busy-spins and the inactivity timeout can never fire: a stalled
    /// handshake hangs at 100% CPU until the server hangs up, and if the caller
    /// gives up first the detached session task keeps spinning. Liveness is
    /// therefore driven from outside russh, and only once authenticated, by
    /// [`spawn_heartbeat`]; the pre-auth phase keeps the plain inactivity bound.
    fn client_config(self) -> Arc<client::Config> {
        Arc::new(client::Config {
            inactivity_timeout: Some(self.inactivity_timeout),
            keepalive_interval: None,
            ..Default::default()
        })
    }
}

/// Ping an authenticated connection every `interval` until it closes.
///
/// One `keepalive@openssh.com` with `want_reply` is in flight at a time, and the
/// next is only scheduled after its reply. That keeps russh's inactivity timer
/// the single dead-peer detector: sending the ping resets the timer once, and
/// if no reply arrives nothing else resets it, so a peer that stopped answering
/// is still dropped one inactivity window later (about `interval` +
/// `inactivity_timeout` after the last packet). Firing pings on a fixed clock
/// instead would reset the timer on every send and keep a dead connection open
/// forever.
///
/// The task holds only a weak reference between pings, so it never keeps a
/// handle its owners dropped alive. A strong reference is held while a reply
/// is awaited, which delays teardown by at most one round trip on a live peer,
/// or until the inactivity timeout ends the session on a dead one. The task
/// ends when the handle is dropped or the session has closed.
fn spawn_heartbeat(handle: &Arc<client::Handle<ClientHandler>>, interval: Duration) {
    let weak = Arc::downgrade(handle);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(interval).await;
            let Some(handle) = weak.upgrade() else {
                return;
            };
            if handle.is_closed() || handle.send_ping().await.is_err() || handle.is_closed() {
                return;
            }
        }
    });
}

/// Share an authenticated handle and start its heartbeat.
fn keep_alive(
    handle: client::Handle<ClientHandler>,
    policy: LinkPolicy,
) -> Arc<client::Handle<ClientHandler>> {
    let handle = Arc::new(handle);
    spawn_heartbeat(&handle, policy.heartbeat_interval);
    handle
}

fn make_handler(
    host: &str,
    port: u16,
    known_hosts_path: &Path,
    forwards: Option<Arc<ForwardRegistry>>,
    trust_policy: HostKeyTrustPolicy,
    accept_fingerprint: Option<String>,
) -> (ClientHandler, Arc<StdMutex<HostObservation>>) {
    let observation = Arc::new(StdMutex::new(HostObservation::default()));
    (
        ClientHandler {
            host: host.to_string(),
            port,
            known_hosts_path: known_hosts_path.to_path_buf(),
            trust_policy,
            accept_fingerprint,
            observation: Arc::clone(&observation),
            forwards,
        },
        observation,
    )
}

fn expand_proxy_command(template: &str, host: &str, port: u16) -> Result<String, String> {
    let trimmed = template.trim();
    if trimmed.is_empty() {
        return Err("SSH ProxyCommand is empty".into());
    }
    // Prevent shell metacharacter injection via `%h` expansion.
    if host.is_empty()
        || host.starts_with('-')
        || host.contains(['%', '^', '!'])
        || host.chars().any(|c| {
            c.is_whitespace()
                || c.is_control()
                || matches!(
                    c,
                    ';' | '&' | '|' | '`' | '$' | '(' | ')' | '\'' | '"' | '\\' | '<' | '>'
                )
        })
    {
        return Err("SSH host contains characters not permitted with ProxyCommand".into());
    }
    let mut expanded = String::with_capacity(trimmed.len() + host.len() + 8);
    let mut chars = trimmed.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '%' {
            match chars.next() {
                Some('h') => expanded.push_str(host),
                Some('p') => expanded.push_str(&port.to_string()),
                Some('%') => expanded.push('%'),
                Some(other) => {
                    expanded.push('%');
                    expanded.push(other);
                }
                None => expanded.push('%'),
            }
        } else {
            expanded.push(ch);
        }
    }
    Ok(expanded)
}

/// Bidirectional async stream backed by a `ProxyCommand` child process's
/// stdout/stdin pipes, suitable for `russh::client::connect_stream` (D1.3).
struct ProxyCommandStream {
    _child: tokio::process::Child,
    stdout: tokio::process::ChildStdout,
    stdin: tokio::process::ChildStdin,
}

impl tokio::io::AsyncRead for ProxyCommandStream {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.stdout).poll_read(cx, buf)
    }
}

impl tokio::io::AsyncWrite for ProxyCommandStream {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.stdin).poll_write(cx, buf)
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.stdin).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.stdin).poll_shutdown(cx)
    }
}

fn spawn_proxy_command_stream(
    template: &str,
    host: &str,
    port: u16,
) -> Result<ProxyCommandStream, String> {
    let command = expand_proxy_command(template, host, port)?;
    let mut cmd = if cfg!(windows) {
        let mut c =
            tokio::process::Command::from(cognia_core::process_probe::background_command("cmd"));
        c.args(["/C", &command]);
        c
    } else {
        let mut c = tokio::process::Command::new("/bin/sh");
        c.args(["-c", &command]);
        c
    };
    cmd.stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let mut child = cmd
        .spawn()
        .map_err(|error| format!("SSH ProxyCommand could not start: {error}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "SSH ProxyCommand stdout pipe unavailable".to_string())?;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "SSH ProxyCommand stdin pipe unavailable".to_string())?;
    Ok(ProxyCommandStream {
        _child: child,
        stdout,
        stdin,
    })
}

fn is_password_prompt(prompt: &str) -> bool {
    let lower = prompt.to_ascii_lowercase();
    lower.contains("password") || lower.contains("passphrase")
}

async fn authenticate_keyboard_interactive(
    handle: &mut client::Handle<ClientHandler>,
    username: &str,
    password: Option<&str>,
    otp_code: Option<&str>,
) -> Result<bool, String> {
    use russh::client::KeyboardInteractiveAuthResponse;

    let mut response = handle
        .authenticate_keyboard_interactive_start(username, None)
        .await
        .map_err(|error| format!("SSH keyboard-interactive auth failed: {error}"))?;
    let mut password_used = false;
    let mut otp_used = false;

    for _round in 0..8 {
        match response {
            KeyboardInteractiveAuthResponse::Success => return Ok(true),
            KeyboardInteractiveAuthResponse::Failure { .. } => return Ok(false),
            KeyboardInteractiveAuthResponse::InfoRequest {
                name,
                instructions,
                prompts,
            } => {
                if prompts.is_empty() {
                    response = handle
                        .authenticate_keyboard_interactive_respond(Vec::new())
                        .await
                        .map_err(|error| {
                            format!("SSH keyboard-interactive response failed: {error}")
                        })?;
                    continue;
                }
                let mut answers = Vec::with_capacity(prompts.len());
                let mut missing_prompts = Vec::new();
                for p in &prompts {
                    if is_password_prompt(&p.prompt) && !password_used {
                        if let Some(secret) = password {
                            answers.push(secret.to_string());
                            password_used = true;
                            continue;
                        }
                    }
                    if !otp_used {
                        if let Some(code) = otp_code.map(str::trim).filter(|c| !c.is_empty()) {
                            answers.push(code.to_string());
                            otp_used = true;
                            continue;
                        }
                    }
                    missing_prompts.push(p.prompt.clone());
                }
                if !missing_prompts.is_empty() {
                    let challenge = KeyboardInteractiveChallenge {
                        name,
                        instructions,
                        prompts: missing_prompts,
                    };
                    let payload =
                        serde_json::to_string(&challenge).unwrap_or_else(|_| "{}".to_string());
                    return Err(format!("{KEYBOARD_INTERACTIVE_CODE}:{payload}"));
                }
                response = handle
                    .authenticate_keyboard_interactive_respond(answers)
                    .await
                    .map_err(|error| {
                        format!("SSH keyboard-interactive response failed: {error}")
                    })?;
            }
        }
    }
    Ok(false)
}

async fn authenticate_handle(
    handle: &mut client::Handle<ClientHandler>,
    username: &str,
    auth_method: SshAuthMethod,
    private_key_path: Option<&str>,
    credential: &StoredCredential,
    otp_code: Option<&str>,
) -> Result<(), String> {
    let authenticated = match auth_method {
        SshAuthMethod::Password => {
            let password = credential
                .password
                .as_deref()
                .ok_or_else(|| "SSH password credential is missing".to_string())?;
            let result = handle
                .authenticate_password(username, password)
                .await
                .map_err(|error| format!("SSH password authentication failed: {error}"))?;
            if result.success() {
                true
            } else {
                // Fall back to PAM / 2FA `keyboard-interactive` when the server
                // rejects plain `password` or requires a second factor (D1.3).
                authenticate_keyboard_interactive(handle, username, Some(password), otp_code)
                    .await?
            }
        }
        SshAuthMethod::PrivateKey => {
            let path = expand_home(
                private_key_path.ok_or_else(|| "SSH private key path is missing".to_string())?,
            );
            let key = load_secret_key(path, credential.passphrase.as_deref())
                .map_err(|error| format!("SSH private key could not be loaded: {error}"))?;
            let hash = handle
                .best_supported_rsa_hash()
                .await
                .map_err(|error| format!("SSH RSA negotiation failed: {error}"))?
                .flatten();
            let result = handle
                .authenticate_publickey(username, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
                .await
                .map_err(|error| format!("SSH private-key authentication failed: {error}"))?;
            if result.success() {
                true
            } else if matches!(
                result,
                client::AuthResult::Failure {
                    partial_success: true,
                    ..
                }
            ) {
                authenticate_keyboard_interactive(handle, username, None, otp_code).await?
            } else {
                false
            }
        }
        SshAuthMethod::Agent => {
            if authenticate_with_platform_agent(handle, username).await? {
                true
            } else if otp_code.is_some() {
                authenticate_keyboard_interactive(handle, username, None, otp_code).await?
            } else {
                false
            }
        }
    };
    if !authenticated {
        return Err("SSH authentication was rejected by the server".into());
    }
    Ok(())
}

/// Walk the bastions, innermost handle last.
///
/// Each hop is a full SSH session in its own right — its own key check, its own
/// authentication — tunnelled inside the previous hop's `direct-tcpip` channel.
/// Every handle is returned because dropping one collapses everything nested
/// inside it.
async fn open_jump_chain(
    request: &SshSpawnRequest,
    credentials: &SshCredentials,
    known_hosts_path: &Path,
    policy: LinkPolicy,
) -> Result<Vec<Arc<client::Handle<ClientHandler>>>, String> {
    let mut handles: Vec<Arc<client::Handle<ClientHandler>>> = Vec::new();
    for (index, hop) in request.jump_chain.iter().enumerate() {
        let (handler, observation) = make_handler(
            &hop.host,
            hop.port,
            known_hosts_path,
            None,
            request.host_key_trust_policy,
            request.accept_host_key_fingerprint.clone(),
        );
        let mut handle = match handles.last() {
            None => client::connect(
                policy.client_config(),
                (hop.host.as_str(), hop.port),
                handler,
            )
            .await
            .map_err(|error| describe_connect_failure(&hop.host, hop.port, &error, &observation))?,
            Some(previous) => {
                let channel = previous
                    .channel_open_direct_tcpip(
                        hop.host.clone(),
                        u32::from(hop.port),
                        FORWARD_BIND_ADDRESS,
                        0,
                    )
                    .await
                    .map_err(|error| {
                        format!(
                            "SSH jump host refused to reach {}:{}: {error}",
                            hop.host, hop.port
                        )
                    })?;
                client::connect_stream(policy.client_config(), channel.into_stream(), handler)
                    .await
                    .map_err(|error| {
                        describe_connect_failure(&hop.host, hop.port, &error, &observation)
                    })?
            }
        };
        let credential = credentials
            .hops
            .get(index)
            .ok_or_else(|| "SSH jump host credential is missing".to_string())?;
        authenticate_handle(
            &mut handle,
            &hop.username,
            hop.auth_method,
            hop.private_key_path.as_deref(),
            credential,
            None,
        )
        .await
        .map_err(|error| format!("{error} (jump host {}:{})", hop.host, hop.port))?;
        handles.push(keep_alive(handle, policy));
    }
    Ok(handles)
}

/// A dialled and authenticated SSH connection, before anything is asked of it.
///
/// The split exists because a terminal and an SFTP session (ADR-0162) want the
/// same connection policy and different channels on top of it: a PTY plus a
/// shell for one, the `sftp` subsystem for the other. Sharing this means there
/// is exactly one place a host key is trusted, one place a jump chain is walked
/// and one place a credential leaves the keyring, which is the property that
/// makes "SFTP grants what a shell grants" true by construction rather than by
/// two implementations agreeing.
struct DialedSsh {
    handle: Arc<client::Handle<ClientHandler>>,
    /// Bastions, outermost first. Held for their lifetime alone, never read,
    /// because dropping a hop's handle tears down the SSH session carrying
    /// every hop nested inside it, target included.
    jump_handles: Vec<Arc<client::Handle<ClientHandler>>>,
    /// What the handler recorded while checking the target's host key. The
    /// caller drains it, because a verdict reported twice is a verdict the
    /// second reader cannot trust.
    observation: Arc<StdMutex<HostObservation>>,
}

/// Walk the jump chain, reach the target, prove who we are.
///
/// `forwards` belongs to the target alone. A bastion carries none, so an
/// inbound channel on a hop has nowhere to land and is refused.
async fn dial_authenticated(
    request: &SshSpawnRequest,
    credentials: &SshCredentials,
    known_hosts_path: &Path,
    forwards: Option<Arc<ForwardRegistry>>,
    policy: LinkPolicy,
) -> Result<DialedSsh, String> {
    let jump_handles = open_jump_chain(request, credentials, known_hosts_path, policy).await?;
    let (handler, observation) = make_handler(
        &request.host,
        request.port,
        known_hosts_path,
        forwards.clone(),
        request.host_key_trust_policy,
        request.accept_host_key_fingerprint.clone(),
    );
    let mut handle = match jump_handles.last() {
        None => {
            if let Some(proxy_cmd) = request
                .proxy_command
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let stream = spawn_proxy_command_stream(proxy_cmd, &request.host, request.port)?;
                client::connect_stream(policy.client_config(), stream, handler)
                    .await
                    .map_err(|error| {
                        describe_connect_failure(&request.host, request.port, &error, &observation)
                    })?
            } else {
                client::connect(
                    policy.client_config(),
                    (request.host.as_str(), request.port),
                    handler,
                )
                .await
                .map_err(|error| {
                    describe_connect_failure(&request.host, request.port, &error, &observation)
                })?
            }
        }
        Some(previous) => {
            let channel = previous
                .channel_open_direct_tcpip(
                    request.host.clone(),
                    u32::from(request.port),
                    FORWARD_BIND_ADDRESS,
                    0,
                )
                .await
                .map_err(|error| {
                    format!(
                        "SSH jump host refused to reach {}:{}: {error}",
                        request.host, request.port
                    )
                })?;
            client::connect_stream(policy.client_config(), channel.into_stream(), handler)
                .await
                .map_err(|error| {
                    describe_connect_failure(&request.host, request.port, &error, &observation)
                })?
        }
    };

    authenticate_handle(
        &mut handle,
        &request.username,
        request.auth_method,
        request.private_key_path.as_deref(),
        &credentials.target,
        request.otp_code.as_deref(),
    )
    .await?;
    Ok(DialedSsh {
        handle: keep_alive(handle, policy),
        jump_handles,
        observation,
    })
}

async fn connect_remote(
    request: &SshSpawnRequest,
    credentials: &SshCredentials,
    known_hosts_path: &Path,
    integration_nonce: &str,
    forwards: Option<Arc<ForwardRegistry>>,
) -> Result<(RemoteConnection, HostObservation, SshIntegrationNegotiation), String> {
    let DialedSsh {
        handle,
        jump_handles,
        observation,
    } = dial_authenticated(
        request,
        credentials,
        known_hosts_path,
        forwards,
        LinkPolicy::STANDARD,
    )
    .await?;

    let probed_shell = if request.enable_shell_integration {
        Some(probe_remote_shell(&handle).await)
    } else {
        None
    };

    let channel = handle
        .channel_open_session()
        .await
        .map_err(|error| format!("SSH session channel failed: {error}"))?;
    channel
        .request_pty(
            true,
            "xterm-256color",
            u32::from(request.cols),
            u32::from(request.rows),
            0,
            0,
            &[],
        )
        .await
        .map_err(|error| format!("SSH PTY request failed: {error}"))?;
    channel
        .request_shell(true)
        .await
        .map_err(|error| format!("SSH shell request failed: {error}"))?;
    let (reader, writer) = channel.split();
    let integration = match probed_shell {
        None => SshIntegrationNegotiation {
            enabled: false,
            degraded_reason: Some("ssh_shell_integration_disabled".into()),
        },
        Some(Ok(Some(shell))) => match ssh_integration_command(shell, integration_nonce) {
            Some(command) => match writer.data_bytes(command.into_bytes()).await {
                Ok(()) => SshIntegrationNegotiation {
                    enabled: true,
                    degraded_reason: None,
                },
                Err(error) => SshIntegrationNegotiation {
                    enabled: false,
                    degraded_reason: Some(format!(
                        "ssh_shell_integration_injection_failed:{error}"
                    )),
                },
            },
            None => SshIntegrationNegotiation {
                enabled: false,
                degraded_reason: Some("ssh_shell_integration_unsupported".into()),
            },
        },
        Some(Ok(None)) => SshIntegrationNegotiation {
            enabled: false,
            degraded_reason: Some("ssh_shell_integration_unsupported".into()),
        },
        Some(Err(error)) => SshIntegrationNegotiation {
            enabled: false,
            degraded_reason: Some(format!("ssh_shell_integration_probe_failed:{error}")),
        },
    };
    let observed = {
        let mut guard = observation
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        std::mem::take(&mut *guard)
    };
    Ok((
        RemoteConnection {
            handle,
            jump_handles,
            reader,
            writer,
        },
        observed,
        integration,
    ))
}

fn expand_home(path: &str) -> PathBuf {
    if path == "~" {
        return dirs::home_dir().unwrap_or_else(|| PathBuf::from(path));
    }
    if let Some(rest) = path.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(path)
}

fn classify_remote_shell(output: &[u8]) -> Option<ShellKind> {
    let text = String::from_utf8_lossy(output);
    let value = text
        .lines()
        .rev()
        .find_map(|line| line.trim().strip_prefix("COGNIA_SHELL="))?
        .trim()
        .trim_start_matches('-');
    let kind = ShellKind::from_shell_path(value);
    matches!(kind, ShellKind::Bash | ShellKind::Zsh | ShellKind::Fish).then_some(kind)
}

fn ssh_integration_command(kind: ShellKind, nonce: &str) -> Option<String> {
    if !(16..=64).contains(&nonce.len()) || !nonce.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let script = match kind {
        ShellKind::Bash => format!(
            r#"__cognia_term_emit() {{ printf '\033]633;%s;{nonce}\a' "$1"; }}
__cognia_term_emit_with() {{ printf '\033]633;%s;{nonce};%s\a' "$1" "$2"; }}
__cognia_term_in_prompt=0
__cognia_term_first_prompt=1
__cognia_term_preexec() {{ [ "$__cognia_term_in_prompt" = 1 ] || __cognia_term_emit C; }}
__cognia_term_precmd() {{ local e=$?; __cognia_term_in_prompt=1; if [ "$__cognia_term_first_prompt" = 1 ]; then __cognia_term_first_prompt=0; else __cognia_term_emit_with D "$e"; fi; __cognia_term_emit_with P "Cwd=$PWD"; __cognia_term_in_prompt=0; }}
trap '__cognia_term_preexec' DEBUG
if [ -n "$PROMPT_COMMAND" ]; then PROMPT_COMMAND="__cognia_term_precmd; $PROMPT_COMMAND"; else PROMPT_COMMAND=__cognia_term_precmd; fi
PS1="\[\e]633;A;{nonce}\a\]${{PS1}}\[\e]633;B;{nonce}\a\]""#
        ),
        ShellKind::Zsh => format!(
            r#"__cognia_term_emit() {{ printf '\033]633;%s;{nonce}\a' "$1"; }}
__cognia_term_emit_with() {{ printf '\033]633;%s;{nonce};%s\a' "$1" "$2"; }}
__cognia_term_preexec() {{ __cognia_term_emit C; }}
__cognia_term_first_prompt=1
__cognia_term_precmd() {{ local e=$?; if (( __cognia_term_first_prompt )); then __cognia_term_first_prompt=0; else __cognia_term_emit_with D "$e"; fi; __cognia_term_emit_with P "Cwd=$PWD"; }}
autoload -Uz add-zsh-hook
add-zsh-hook precmd __cognia_term_precmd
add-zsh-hook preexec __cognia_term_preexec
PROMPT=$'%{{\033]633;A;{nonce}\a%}}'${{PROMPT}}$'%{{\033]633;B;{nonce}\a%}}'"#
        ),
        ShellKind::Fish => format!(
            r#"function __cognia_term_emit
  printf '\033]633;%s;{nonce}\a' $argv[1]
end
function __cognia_term_emit_with
  printf '\033]633;%s;{nonce};%s\a' $argv[1] $argv[2]
end
function __cognia_term_preexec --on-event fish_preexec
  __cognia_term_emit C
end
set -g __cognia_term_first_prompt 1
function __cognia_term_render_prompt --on-event fish_prompt
  set -l e $status
  if test "$__cognia_term_first_prompt" = 1; set -g __cognia_term_first_prompt 0; else; __cognia_term_emit_with D $e; end
  __cognia_term_emit_with P "Cwd=$PWD"
  __cognia_term_emit A
end"#
        ),
        _ => return None,
    };
    let quoted = script.replace('\'', "'\"'\"'");
    // Leading space respects bash `HISTCONTROL=ignorespace` / zsh `HIST_IGNORE_SPACE`.
    Some(format!(" eval '{quoted}'\r"))
}

/// The handle currently carrying the session, republished on every reconnect
/// and cleared while the link is down.
type ConnectionSlot = watch::Receiver<Option<Arc<client::Handle<ClientHandler>>>>;

/// How long a caller accepted on a `-L` listener waits for the SSH link to come
/// back before being dropped.
///
/// Long enough to ride out the full reconnect ladder, short enough that a
/// browser tab pointed at a dead tunnel eventually gets an error instead of
/// hanging forever.
const FORWARD_QUEUE_TIMEOUT: Duration = Duration::from_secs(60);

async fn await_connection(slot: &mut ConnectionSlot) -> Option<Arc<client::Handle<ClientHandler>>> {
    loop {
        let current = slot.borrow().clone();
        if current.is_some() {
            return current;
        }
        slot.changed().await.ok()?;
    }
}

async fn wait_rule_cancelled(cancel: &mut watch::Receiver<bool>) {
    while !*cancel.borrow() {
        if cancel.changed().await.is_err() {
            return;
        }
    }
}

/// Carry one inbound caller on a `-L` rule.
///
/// The socket has already been accepted, so the tunnel being down is a wait
/// rather than a refusal: the caller is parked until the link returns. That is
/// what keeps a reconnect invisible to whatever is using the forward. Disabling
/// the rule cancels both queued and active connections immediately.
async fn serve_local_connection(
    mut socket: TcpStream,
    rule: LocalForward,
    registry: Arc<ForwardRegistry>,
    mut slot: ConnectionSlot,
    mut cancel: watch::Receiver<bool>,
) {
    if *cancel.borrow() {
        return;
    }
    registry.connection_queued(&rule.id);
    let waited = tokio::select! {
        _ = wait_rule_cancelled(&mut cancel) => {
            registry.connection_dequeued(&rule.id);
            return;
        }
        res = tokio::time::timeout(FORWARD_QUEUE_TIMEOUT, await_connection(&mut slot)) => res,
    };
    registry.connection_dequeued(&rule.id);
    if *cancel.borrow() {
        return;
    }
    let Ok(Some(handle)) = waited else {
        return;
    };
    let channel = match tokio::select! {
        _ = wait_rule_cancelled(&mut cancel) => return,
        opened = handle.channel_open_direct_tcpip(
            rule.remote_host.clone(),
            u32::from(rule.remote_port),
            FORWARD_BIND_ADDRESS,
            u32::from(rule.local_port),
        ) => opened,
    } {
        Ok(channel) => channel,
        Err(error) => {
            // The listener is healthy; this destination is not. Keep the rule
            // running and report the refusal so the user can see which end
            // is at fault.
            registry.mark(
                &rule.id,
                ForwardRunState::Listening,
                Some(format!(
                    "{}:{} refused the connection: {error}",
                    rule.remote_host, rule.remote_port
                )),
            );
            return;
        }
    };
    registry.connection_opened(&rule.id);
    let mut stream = channel.into_stream();
    tokio::select! {
        _ = wait_rule_cancelled(&mut cancel) => {}
        _ = tokio::io::copy_bidirectional(&mut socket, &mut stream) => {}
    }
    registry.connection_closed(&rule.id);
}

/// Own one `-L` rule's listening socket for as long as the rule is enabled.
async fn run_local_forward(
    rule: LocalForward,
    registry: Arc<ForwardRegistry>,
    slot: ConnectionSlot,
    mut cancel: watch::Receiver<bool>,
) {
    let listener = match TcpListener::bind((FORWARD_BIND_ADDRESS, rule.local_port)).await {
        Ok(listener) => listener,
        Err(error) => {
            registry.mark(
                &rule.id,
                ForwardRunState::Failed,
                Some(format!(
                    "{FORWARD_BIND_ADDRESS}:{} could not be bound: {error}",
                    rule.local_port
                )),
            );
            return;
        }
    };
    registry.mark(&rule.id, ForwardRunState::Listening, None);
    loop {
        tokio::select! {
            _ = wait_rule_cancelled(&mut cancel) => return,
            accepted = listener.accept() => match accepted {
                Ok((socket, _)) => {
                    tokio::spawn(serve_local_connection(
                        socket,
                        rule.clone(),
                        Arc::clone(&registry),
                        slot.clone(),
                        cancel.clone(),
                    ));
                }
                Err(error) => {
                    // Accept failures on an already-bound listener do not clear up
                    // on their own (descriptor exhaustion, a revoked socket), so
                    // report the rule as failed instead of spinning on the error.
                    registry.mark(
                        &rule.id,
                        ForwardRunState::Failed,
                        Some(format!("the listener stopped accepting: {error}")),
                    );
                    return;
                }
            }
        }
    }
}

/// Carry one inbound caller on a `-R` rule, dialling the local destination.
async fn serve_remote_forward(
    channel: Channel<ClientMsg>,
    rule: RemoteForward,
    registry: Arc<ForwardRegistry>,
) {
    let mut cancel = registry.rule_cancel_receiver(&rule.id);
    if *cancel.borrow() {
        let _ = channel.close().await;
        return;
    }
    let mut socket = match tokio::select! {
        _ = wait_rule_cancelled(&mut cancel) => {
            let _ = channel.close().await;
            return;
        }
        conn = TcpStream::connect((rule.local_host.clone(), rule.local_port)) => conn,
    } {
        Ok(socket) => socket,
        Err(error) => {
            registry.mark(
                &rule.id,
                ForwardRunState::Listening,
                Some(format!(
                    "{}:{} is unreachable from this machine: {error}",
                    rule.local_host, rule.local_port
                )),
            );
            let _ = channel.close().await;
            return;
        }
    };
    registry.connection_opened(&rule.id);
    let mut stream = channel.into_stream();
    tokio::select! {
        _ = wait_rule_cancelled(&mut cancel) => {}
        _ = tokio::io::copy_bidirectional(&mut stream, &mut socket) => {}
    }
    registry.connection_closed(&rule.id);
}

/// Loopback-only RFC 1928 SOCKS5 dynamic port forward (`-D`, D1.3).
async fn run_dynamic_forward(
    rule: DynamicForward,
    registry: Arc<ForwardRegistry>,
    connection: ConnectionSlot,
    mut cancel: watch::Receiver<bool>,
) {
    let listener = match TcpListener::bind((FORWARD_BIND_ADDRESS, rule.local_port)).await {
        Ok(listener) => listener,
        Err(error) => {
            registry.mark(
                &rule.id,
                ForwardRunState::Failed,
                Some(format!(
                    "could not listen on {FORWARD_BIND_ADDRESS}:{}: {error}",
                    rule.local_port
                )),
            );
            return;
        }
    };
    registry.mark(
        &rule.id,
        if connection.borrow().is_some() {
            ForwardRunState::Listening
        } else {
            ForwardRunState::Waiting
        },
        None,
    );
    loop {
        let accepted = tokio::select! {
            _ = wait_rule_cancelled(&mut cancel) => break,
            res = listener.accept() => res,
        };
        let (socket, peer) = match accepted {
            Ok(pair) => pair,
            Err(error) => {
                registry.mark(
                    &rule.id,
                    ForwardRunState::Failed,
                    Some(format!("SOCKS5 listener stopped: {error}")),
                );
                return;
            }
        };
        tokio::spawn(serve_socks5_connection(
            socket,
            peer.port(),
            rule.clone(),
            Arc::clone(&registry),
            connection.clone(),
            cancel.clone(),
        ));
    }
}

async fn serve_socks5_connection(
    mut socket: TcpStream,
    peer_port: u16,
    rule: DynamicForward,
    registry: Arc<ForwardRegistry>,
    connection: ConnectionSlot,
    mut cancel: watch::Receiver<bool>,
) {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    // 1. Greeting: VER(0x05), NMETHODS, METHODS...
    let mut header = [0u8; 2];
    if socket.read_exact(&mut header).await.is_err() || header[0] != 0x05 {
        return;
    }
    let mut methods = vec![0u8; usize::from(header[1])];
    if socket.read_exact(&mut methods).await.is_err() {
        return;
    }
    if !methods.contains(&0x00) {
        let _ = socket.write_all(&[0x05, 0xFF]).await;
        return;
    }
    if socket.write_all(&[0x05, 0x00]).await.is_err() {
        return;
    }

    // 2. Request: VER(0x05), CMD(0x01 CONNECT), RSV(0x00), ATYP, DST.ADDR, DST.PORT
    let mut req_head = [0u8; 4];
    if socket.read_exact(&mut req_head).await.is_err() || req_head[0] != 0x05 {
        return;
    }
    if req_head[1] != 0x01 {
        let _ = socket
            .write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await;
        return;
    }
    let dest_host = match req_head[3] {
        0x01 => {
            let mut ip = [0u8; 4];
            if socket.read_exact(&mut ip).await.is_err() {
                return;
            }
            std::net::Ipv4Addr::from(ip).to_string()
        }
        0x03 => {
            let mut len = [0u8; 1];
            if socket.read_exact(&mut len).await.is_err() {
                return;
            }
            let mut name = vec![0u8; usize::from(len[0])];
            if socket.read_exact(&mut name).await.is_err() {
                return;
            }
            match String::from_utf8(name) {
                Ok(domain) => domain,
                Err(_) => return,
            }
        }
        0x04 => {
            let mut ip = [0u8; 16];
            if socket.read_exact(&mut ip).await.is_err() {
                return;
            }
            std::net::Ipv6Addr::from(ip).to_string()
        }
        _ => {
            let _ = socket
                .write_all(&[0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await;
            return;
        }
    };
    let mut port_bytes = [0u8; 2];
    if socket.read_exact(&mut port_bytes).await.is_err() {
        return;
    }
    let dest_port = u16::from_be_bytes(port_bytes);

    let active_handle = connection.borrow().clone();
    let handle = match active_handle {
        Some(handle) => handle,
        None => {
            let _ = socket
                .write_all(&[0x05, 0x03, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await;
            return;
        }
    };
    let channel = match handle
        .channel_open_direct_tcpip(
            dest_host.clone(),
            u32::from(dest_port),
            FORWARD_BIND_ADDRESS,
            u32::from(peer_port),
        )
        .await
    {
        Ok(channel) => channel,
        Err(_) => {
            let _ = socket
                .write_all(&[0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await;
            return;
        }
    };
    if socket
        .write_all(&[0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0])
        .await
        .is_err()
    {
        let _ = channel.close().await;
        return;
    }
    registry.connection_opened(&rule.id);
    let mut stream = channel.into_stream();
    tokio::select! {
        _ = wait_rule_cancelled(&mut cancel) => {}
        _ = tokio::io::copy_bidirectional(&mut socket, &mut stream) => {}
    }
    registry.connection_closed(&rule.id);
}

/// Keep the live tunnels matching the enabled rule set.
///
/// Driven by two edges and nothing else: the user toggling a rule, and the SSH
/// link appearing or disappearing. Local listeners are spawned and aborted here;
/// remote forwards are (re-)requested from the server, which forgets them every
/// time the connection drops.
async fn run_forward_supervisor(
    local_rules: Vec<LocalForward>,
    remote_rules: Vec<RemoteForward>,
    dynamic_rules: Vec<DynamicForward>,
    registry: Arc<ForwardRegistry>,
    mut connection: ConnectionSlot,
) {
    let mut control = registry.subscribe();
    let mut listeners: std::collections::HashMap<String, JoinHandle<()>> =
        std::collections::HashMap::new();
    let mut requested: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut current: Option<Arc<client::Handle<ClientHandler>>> = None;

    loop {
        let latest = connection.borrow().clone();
        let same_link = match (&current, &latest) {
            (Some(held), Some(next)) => Arc::ptr_eq(held, next),
            (None, None) => true,
            _ => false,
        };
        if !same_link {
            // A new session means the server has no memory of our forwards.
            requested.clear();
            current = latest;
        }

        for rule in &local_rules {
            match (
                registry.is_enabled(&rule.id),
                listeners.contains_key(&rule.id),
            ) {
                (true, false) => {
                    let cancel = registry.rule_cancel_receiver(&rule.id);
                    listeners.insert(
                        rule.id.clone(),
                        tokio::spawn(run_local_forward(
                            rule.clone(),
                            Arc::clone(&registry),
                            connection.clone(),
                            cancel,
                        )),
                    );
                }
                (false, true) => {
                    if let Some(task) = listeners.remove(&rule.id) {
                        task.abort();
                    }
                }
                _ => {}
            }
            // A listener that stayed bound through an outage is working again
            // the moment the link returns; one that never bound keeps its error.
            if current.is_some() && listeners.contains_key(&rule.id) {
                registry.resume(&rule.id);
            }
        }

        for rule in &dynamic_rules {
            match (
                registry.is_enabled(&rule.id),
                listeners.contains_key(&rule.id),
            ) {
                (true, false) => {
                    let cancel = registry.rule_cancel_receiver(&rule.id);
                    listeners.insert(
                        rule.id.clone(),
                        tokio::spawn(run_dynamic_forward(
                            rule.clone(),
                            Arc::clone(&registry),
                            connection.clone(),
                            cancel,
                        )),
                    );
                }
                (false, true) => {
                    if let Some(task) = listeners.remove(&rule.id) {
                        task.abort();
                    }
                }
                _ => {}
            }
            if current.is_some() && listeners.contains_key(&rule.id) {
                registry.resume(&rule.id);
            }
        }

        if let Some(handle) = current.clone() {
            for rule in &remote_rules {
                let wanted = registry.is_enabled(&rule.id);
                let held = requested.contains(&rule.id);
                if wanted && !held {
                    match handle
                        .tcpip_forward(FORWARD_BIND_ADDRESS, u32::from(rule.remote_port))
                        .await
                    {
                        Ok(_) => {
                            requested.insert(rule.id.clone());
                            registry.mark(&rule.id, ForwardRunState::Listening, None);
                        }
                        Err(error) => registry.mark(
                            &rule.id,
                            ForwardRunState::Failed,
                            Some(format!(
                                "the server refused to listen on {FORWARD_BIND_ADDRESS}:{}: {error}",
                                rule.remote_port
                            )),
                        ),
                    }
                } else if !wanted && held {
                    let _ = handle
                        .cancel_tcpip_forward(FORWARD_BIND_ADDRESS, u32::from(rule.remote_port))
                        .await;
                    requested.remove(&rule.id);
                }
            }
        }

        let ended = tokio::select! {
            changed = connection.changed() => changed.is_err(),
            changed = control.changed() => changed.is_err(),
        };
        if ended {
            break;
        }
    }

    for (_, task) in listeners {
        task.abort();
    }
    registry.cancel_all();
}

#[derive(Debug)]
enum SessionCommand {
    Write(Vec<u8>),
    Resize { rows: u16, cols: u16 },
    Kill,
}

enum SshSessionTransport {
    Russh {
        command_tx: mpsc::Sender<SessionCommand>,
        /// Flow-control pause, deliberately NOT routed through `command_tx`.
        flow_tx: watch::Sender<bool>,
        alive: Arc<AtomicBool>,
        /// Out-of-band kill signal so kill succeeds immediately even while the
        /// reconnect loop is mid-dial or `command_tx` is full (C09).
        kill_flag: Arc<AtomicBool>,
        kill_notify: Arc<Notify>,
        replay: Arc<ReplayBuffer>,
    },
    OpenSsh {
        pty: Arc<crate::session::PtySession>,
    },
}

pub struct SshTerminalSession {
    transport: SshSessionTransport,
    forwards: Arc<ForwardRegistry>,
}

impl SshTerminalSession {
    pub(crate) fn from_openssh_pty(
        pty: Arc<crate::session::PtySession>,
        forwards: Arc<ForwardRegistry>,
    ) -> Self {
        Self {
            transport: SshSessionTransport::OpenSsh { pty },
            forwards,
        }
    }

    fn write_owned(&self, data: Vec<u8>) -> Result<(), String> {
        match &self.transport {
            SshSessionTransport::Russh { command_tx, .. } => command_tx
                .try_send(SessionCommand::Write(data))
                .map_err(|error| format!("SSH write queue unavailable: {error}")),
            SshSessionTransport::OpenSsh { pty } => {
                pty.write(&data).map_err(|error| error.to_string())
            }
        }
    }

    fn resize_terminal(&self, rows: u16, cols: u16) -> Result<(), String> {
        match &self.transport {
            SshSessionTransport::Russh { command_tx, .. } => command_tx
                .try_send(SessionCommand::Resize { rows, cols })
                .map_err(|error| format!("SSH resize queue unavailable: {error}")),
            SshSessionTransport::OpenSsh { pty } => {
                pty.resize(rows, cols).map_err(|error| error.to_string())
            }
        }
    }

    fn kill_terminal(&self) -> Result<(), String> {
        match &self.transport {
            SshSessionTransport::Russh {
                alive,
                command_tx,
                kill_flag,
                kill_notify,
                ..
            } => {
                if !alive.load(Ordering::Acquire) {
                    return Ok(());
                }
                kill_flag.store(true, Ordering::SeqCst);
                kill_notify.notify_waiters();
                let _ = command_tx.try_send(SessionCommand::Kill);
                Ok(())
            }
            SshSessionTransport::OpenSsh { pty } => pty.kill().map_err(|error| error.to_string()),
        }
    }
}

impl HostedTerminalProcess for SshTerminalSession {
    fn write(&self, bytes: &[u8]) -> Result<(), String> {
        self.write_owned(bytes.to_vec())
    }

    fn resize(&self, rows: u16, cols: u16) -> Result<(), String> {
        self.resize_terminal(rows.max(1), cols.max(1))
    }

    fn kill(&self) -> Result<(), String> {
        self.kill_terminal()
    }

    fn wait_for_exit(&self, timeout: Duration) -> bool {
        match &self.transport {
            SshSessionTransport::OpenSsh { pty } => pty.wait_for_exit(timeout),
            SshSessionTransport::Russh { alive, .. } => {
                let started = std::time::Instant::now();
                while alive.load(Ordering::Acquire) {
                    if started.elapsed() >= timeout {
                        return false;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                true
            }
        }
    }

    fn is_alive(&self) -> bool {
        match &self.transport {
            SshSessionTransport::Russh { alive, .. } => alive.load(Ordering::Acquire),
            SshSessionTransport::OpenSsh { pty } => pty.is_alive(),
        }
    }

    fn replay(&self) -> Arc<ReplayBuffer> {
        match &self.transport {
            SshSessionTransport::Russh { replay, .. } => Arc::clone(replay),
            SshSessionTransport::OpenSsh { pty } => pty.replay(),
        }
    }

    /// russh does its own window-based flow control; the equivalent of "stop
    /// reading" is to stop polling the channel, so russh stops issuing window
    /// adjustments and the remote end backs off.
    fn set_flow_paused(&self, paused: bool) -> Result<(), String> {
        match &self.transport {
            SshSessionTransport::Russh { flow_tx, .. } => flow_tx
                .send(paused)
                .map_err(|_| "SSH session is no longer running".to_string()),
            SshSessionTransport::OpenSsh { pty } => {
                pty.set_flow_paused(paused);
                Ok(())
            }
        }
    }

    fn forward_status(&self) -> Vec<ForwardStatus> {
        self.forwards.status()
    }

    /// Record the user's intent and return.
    ///
    /// Binding a socket or asking the server to listen is asynchronous and can
    /// fail on its own schedule, so this cannot honestly report success. The
    /// rule flips to `starting` immediately and the next status read carries the
    /// outcome — including the reason, when there is one.
    fn set_forward_enabled(&self, id: &str, enabled: bool) -> Result<(), String> {
        self.forwards.set_enabled(id, enabled)
    }
}

fn emit_event(replay: &ReplayBuffer, sink: &EventSink, event: TerminalEvent) {
    let seq = replay.push(event.clone());
    sink(seq, event);
}

fn emit_notice(replay: &ReplayBuffer, sink: &EventSink, notice: &str) {
    emit_event(
        replay,
        sink,
        TerminalEvent::Data {
            bytes: format!("\r\n{notice}\r\n").into_bytes(),
        },
    );
}

enum ConnectionEnd {
    Killed,
    Normal(Option<u32>),
    Lost,
}

async fn wait_for_kill(flag: &AtomicBool, notify: &Notify) {
    let notified = notify.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    if flag.load(Ordering::SeqCst) {
        return;
    }
    notified.await;
}

#[allow(clippy::too_many_arguments)]
async fn drive_connection(
    connection: &mut RemoteConnection,
    request: &mut SshSpawnRequest,
    commands: &mut mpsc::Receiver<SessionCommand>,
    pending: &mut VecDeque<SessionCommand>,
    replay: &ReplayBuffer,
    sink: &EventSink,
    parser: &mut Option<Osc633Parser>,
    flow_rx: &mut watch::Receiver<bool>,
    kill_flag: &AtomicBool,
    kill_notify: &Notify,
) -> ConnectionEnd {
    let mut exit_code = None;
    let mut exited_by_signal = false;
    loop {
        if kill_flag.load(Ordering::SeqCst) {
            let _ = handle_session_command(SessionCommand::Kill, connection, request).await;
            return ConnectionEnd::Killed;
        }
        if let Some(command) = pending.pop_front() {
            if handle_session_command(command, connection, request).await {
                return ConnectionEnd::Killed;
            }
            continue;
        }
        // Read the flag into a plain bool: holding the `watch::Ref` across the
        // `select!` below would keep the channel's lock over an await point.
        let paused = *flow_rx.borrow();
        tokio::select! {
            biased;
            _ = wait_for_kill(kill_flag, kill_notify) => {
                let _ = handle_session_command(SessionCommand::Kill, connection, request).await;
                return ConnectionEnd::Killed;
            }
            _ = flow_rx.changed() => {
                continue;
            }
            message = connection.reader.wait(), if !paused => {
                match message {
                    Some(ChannelMsg::Data { data })
                    | Some(ChannelMsg::ExtendedData { data, .. }) => {
                        if let Some(parser) = parser.as_mut() {
                            for segment in partition_chunk_events(&data, parser) {
                                match segment {
                                    ChunkSegment::Data(bytes) => {
                                        emit_event(replay, sink, TerminalEvent::Data { bytes: bytes.to_vec() });
                                    }
                                    ChunkSegment::Integration(event) => {
                                        emit_event(replay, sink, TerminalEvent::Integration { event });
                                    }
                                }
                            }
                        } else {
                            emit_event(replay, sink, TerminalEvent::Data { bytes: data.to_vec() });
                        }
                    }
                    Some(ChannelMsg::ExitStatus { exit_status }) => {
                        exit_code = Some(exit_status);
                    }
                    Some(ChannelMsg::ExitSignal { .. }) => {
                        exited_by_signal = true;
                    }
                    Some(ChannelMsg::Close) | None => {
                        return if exit_code.is_some() || exited_by_signal {
                            ConnectionEnd::Normal(exit_code)
                        } else {
                            ConnectionEnd::Lost
                        };
                    }
                    _ => {}
                }
            }
            command = commands.recv() => {
                let Some(command) = command else {
                    return ConnectionEnd::Killed;
                };
                if handle_session_command(command, connection, request).await {
                    return ConnectionEnd::Killed;
                }
            }
        }
    }
}

async fn handle_session_command(
    command: SessionCommand,
    connection: &mut RemoteConnection,
    request: &mut SshSpawnRequest,
) -> bool {
    match command {
        SessionCommand::Write(data) => {
            let _ = connection.writer.data_bytes(data).await;
            false
        }
        SessionCommand::Resize { rows, cols } => {
            request.rows = rows.max(1);
            request.cols = cols.max(1);
            let _ = connection
                .writer
                .window_change(u32::from(request.cols), u32::from(request.rows), 0, 0)
                .await;
            false
        }
        SessionCommand::Kill => {
            let _ = connection.writer.close().await;
            let _ = connection
                .handle
                .disconnect(Disconnect::ByApplication, "closed by user", "en")
                .await;
            true
        }
    }
}

/// Drain queued input commands (`Write`) that were typed before or during a
/// disconnect so they are never replayed into a freshly opened remote shell on
/// reconnect; `Resize` is coalesced to the latest geometry and `Kill` aborts (T11).
fn discard_queued_writes(
    commands: &mut mpsc::Receiver<SessionCommand>,
    pending: &mut VecDeque<SessionCommand>,
) -> (bool, bool) {
    let mut dropped_writes = false;
    let mut latest_resize: Option<(u16, u16)> = None;
    while let Some(cmd) = pending.pop_front() {
        match cmd {
            SessionCommand::Kill => return (true, dropped_writes),
            SessionCommand::Write(_) => dropped_writes = true,
            SessionCommand::Resize { rows, cols } => latest_resize = Some((rows, cols)),
        }
    }
    loop {
        match commands.try_recv() {
            Ok(SessionCommand::Kill) => return (true, dropped_writes),
            Ok(SessionCommand::Write(_)) => dropped_writes = true,
            Ok(SessionCommand::Resize { rows, cols }) => latest_resize = Some((rows, cols)),
            Err(mpsc::error::TryRecvError::Empty) => break,
            Err(mpsc::error::TryRecvError::Disconnected) => return (true, dropped_writes),
        }
    }
    if let Some((rows, cols)) = latest_resize {
        pending.push_back(SessionCommand::Resize { rows, cols });
    }
    (false, dropped_writes)
}

async fn wait_before_reconnect(
    delay: Duration,
    commands: &mut mpsc::Receiver<SessionCommand>,
    pending: &mut VecDeque<SessionCommand>,
    kill_flag: &AtomicBool,
    kill_notify: &Notify,
) -> (bool, bool) {
    if kill_flag.load(Ordering::SeqCst) {
        return (true, false);
    }
    let sleep = tokio::time::sleep(delay);
    tokio::pin!(sleep);
    let mut dropped_writes = false;
    loop {
        tokio::select! {
            biased;
            _ = wait_for_kill(kill_flag, kill_notify) => return (true, dropped_writes),
            _ = &mut sleep => return (false, dropped_writes),
            command = commands.recv() => {
                match command {
                    Some(SessionCommand::Kill) | None => return (true, dropped_writes),
                    Some(SessionCommand::Write(_)) => {
                        dropped_writes = true;
                    }
                    Some(SessionCommand::Resize { rows, cols }) => {
                        pending.retain(|item| !matches!(item, SessionCommand::Resize { .. }));
                        pending.push_back(SessionCommand::Resize { rows, cols });
                    }
                }
            }
        }
    }
}

pub type SshCapabilitiesCallback = Arc<dyn Fn(bool, Option<String>) + Send + Sync + 'static>;

#[allow(clippy::too_many_arguments)]
async fn run_ssh_session(
    mut connection: RemoteConnection,
    mut request: SshSpawnRequest,
    credentials: SshCredentials,
    known_hosts_path: PathBuf,
    mut commands: mpsc::Receiver<SessionCommand>,
    mut flow_rx: watch::Receiver<bool>,
    output: SshSessionOutput,
    mut integration_nonce: String,
    integration_enabled: bool,
    forwards: Arc<ForwardRegistry>,
    connection_tx: watch::Sender<Option<Arc<client::Handle<ClientHandler>>>>,
) {
    let mut pending = VecDeque::new();
    let mut parser = integration_enabled.then(|| Osc633Parser::new(integration_nonce.clone()));
    let exit_code = loop {
        match drive_connection(
            &mut connection,
            &mut request,
            &mut commands,
            &mut pending,
            &output.replay,
            &output.sink,
            &mut parser,
            &mut flow_rx,
            &output.kill_flag,
            &output.kill_notify,
        )
        .await
        {
            ConnectionEnd::Killed => break None,
            ConnectionEnd::Normal(code) => break code,
            ConnectionEnd::Lost => {
                let (killed_immediately, mut dropped_writes) =
                    discard_queued_writes(&mut commands, &mut pending);
                if killed_immediately || output.kill_flag.load(Ordering::SeqCst) {
                    break None;
                }
                emit_notice(
                    &output.replay,
                    &output.sink,
                    "[SSH connection lost; reconnecting to a new remote shell — running processes on the previous connection were detached]",
                );
                // Park the tunnels before the first retry: local listeners stay
                // bound and queue their callers, remote forwards are gone until
                // the server is asked again.
                let _ = connection_tx.send(None);
                forwards.connection_lost();
                let mut reconnected = None;
                for (attempt, delay) in RECONNECT_DELAYS.into_iter().enumerate() {
                    let (killed, dropped_during_wait) = wait_before_reconnect(
                        delay,
                        &mut commands,
                        &mut pending,
                        &output.kill_flag,
                        &output.kill_notify,
                    )
                    .await;
                    dropped_writes |= dropped_during_wait;
                    if killed {
                        break;
                    }
                    // Mint a fresh nonce for the replacement remote shell
                    // so stale sequences or waiters from the previous shell
                    // cannot be conflated with the new shell.
                    integration_nonce = uuid::Uuid::new_v4().simple().to_string();
                    // C09: race `connect_remote` against out-of-band kill so
                    // closing/restarting a reconnecting SSH session exits immediately.
                    let connect_result = tokio::select! {
                        biased;
                        _ = wait_for_kill(&output.kill_flag, &output.kill_notify) => None,
                        result = connect_remote(
                            &request,
                            &credentials,
                            &known_hosts_path,
                            &integration_nonce,
                            Some(Arc::clone(&forwards)),
                        ) => Some(result),
                    };
                    let Some(connect_result) = connect_result else {
                        break;
                    };
                    match connect_result {
                        Ok((next, _, integration)) => {
                            let (killed_after_connect, dropped_after_connect) =
                                discard_queued_writes(&mut commands, &mut pending);
                            dropped_writes |= dropped_after_connect;
                            if killed_after_connect || output.kill_flag.load(Ordering::SeqCst) {
                                let _ = next
                                    .handle
                                    .disconnect(Disconnect::ByApplication, "closed by user", "en")
                                    .await;
                                break;
                            }
                            parser = integration
                                .enabled
                                .then(|| Osc633Parser::new(integration_nonce.clone()));
                            if let Some(on_capabilities) = output.on_capabilities_changed.as_ref() {
                                on_capabilities(
                                    integration.enabled,
                                    integration.degraded_reason.clone(),
                                );
                            }
                            let _ = connection_tx.send(Some(Arc::clone(&next.handle)));
                            reconnected = Some(next);
                            let reconnect_msg = if dropped_writes {
                                "[SSH reconnected: opened a new remote shell (buffered input typed while disconnected was discarded)]"
                            } else {
                                "[SSH reconnected: opened a new remote shell]"
                            };
                            emit_notice(&output.replay, &output.sink, reconnect_msg);
                            break;
                        }
                        Err(error) if is_non_retryable_ssh_error(&error) => {
                            emit_notice(
                                &output.replay,
                                &output.sink,
                                &format!(
                                    "[SSH reconnect aborted for security/auth failure: {error}]"
                                ),
                            );
                            break;
                        }
                        Err(error) if attempt + 1 < RECONNECT_DELAYS.len() => {
                            emit_notice(
                                &output.replay,
                                &output.sink,
                                &format!("[SSH reconnect attempt failed: {error}]"),
                            );
                        }
                        Err(error) => {
                            emit_notice(
                                &output.replay,
                                &output.sink,
                                &format!("[SSH reconnect failed: {error}]"),
                            );
                        }
                    }
                }
                match reconnected {
                    Some(next) => connection = next,
                    None => break None,
                }
            }
        }
    };
    output.alive.store(false, Ordering::Release);
    // Dropping the sender is what stops the forward supervisor, which aborts
    // every listener it owns; cancelling all rules also tears down active and
    // queued connections immediately.
    let _ = connection_tx.send(None);
    forwards.connection_lost();
    forwards.cancel_all();
    drop(connection_tx);
    emit_event(
        &output.replay,
        &output.sink,
        TerminalEvent::Exit { code: exit_code },
    );
}

struct SshSessionOutput {
    sink: EventSink,
    replay: Arc<ReplayBuffer>,
    alive: Arc<AtomicBool>,
    kill_flag: Arc<AtomicBool>,
    kill_notify: Arc<Notify>,
    on_capabilities_changed: Option<SshCapabilitiesCallback>,
}

pub struct HostedSshSpawn {
    pub process: SshTerminalSession,
    pub host_key_status: String,
    pub host_key_fingerprint: String,
    pub integration_enabled: bool,
    pub integration_degraded_reason: Option<String>,
}

/// Connect an SSH PTY whose lifetime and replay are owned by the durable
/// terminal host. The caller supplies the canonical event sink so SSH and
/// local PTYs share the same attachment, controller, and backpressure path.
pub async fn spawn_hosted_ssh(
    req: SshSpawnRequest,
    known_hosts_path: PathBuf,
    replay: Arc<ReplayBuffer>,
    sink: EventSink,
) -> Result<HostedSshSpawn, String> {
    spawn_hosted_ssh_with_updates(req, known_hosts_path, replay, sink, None).await
}

pub async fn spawn_hosted_ssh_with_updates(
    req: SshSpawnRequest,
    known_hosts_path: PathBuf,
    replay: Arc<ReplayBuffer>,
    sink: EventSink,
    on_capabilities_changed: Option<SshCapabilitiesCallback>,
) -> Result<HostedSshSpawn, String> {
    req.validate()?;
    if req.transport == SshTransportKind::OpenSsh {
        return crate::ssh_openssh::spawn_openssh_pty(&req, &known_hosts_path, replay, sink);
    }
    let credential_request = req.clone();
    let credentials =
        tokio::task::spawn_blocking(move || load_all_credentials(&credential_request))
            .await
            .map_err(|error| format!("SSH credential task failed: {error}"))??;
    let integration_nonce = uuid::Uuid::new_v4().simple().to_string();
    let forwards = Arc::new(ForwardRegistry::new_with_dynamic(
        &req.local_forwards,
        &req.remote_forwards,
        &req.dynamic_forwards,
    ));
    let (connection, observation, integration) = connect_remote(
        &req,
        &credentials,
        &known_hosts_path,
        &integration_nonce,
        req.has_forwards().then(|| Arc::clone(&forwards)),
    )
    .await?;
    let status = observation
        .status
        .ok_or_else(|| "SSH server did not present a host key".to_string())?;
    let fingerprint = observation
        .fingerprint
        .ok_or_else(|| "SSH host-key fingerprint is unavailable".to_string())?;
    let (command_tx, command_rx) = mpsc::channel(COMMAND_QUEUE_CAPACITY);
    let (flow_tx, flow_rx) = watch::channel(false);
    let (connection_tx, connection_rx) = watch::channel(Some(Arc::clone(&connection.handle)));
    let alive = Arc::new(AtomicBool::new(true));
    let kill_flag = Arc::new(AtomicBool::new(false));
    let kill_notify = Arc::new(Notify::new());
    let process = SshTerminalSession {
        transport: SshSessionTransport::Russh {
            command_tx,
            flow_tx,
            alive: alive.clone(),
            kill_flag: Arc::clone(&kill_flag),
            kill_notify: Arc::clone(&kill_notify),
            replay: Arc::clone(&replay),
        },
        forwards: Arc::clone(&forwards),
    };
    if !forwards.is_empty() {
        tokio::spawn(run_forward_supervisor(
            req.local_forwards.clone(),
            req.remote_forwards.clone(),
            req.dynamic_forwards.clone(),
            Arc::clone(&forwards),
            connection_rx,
        ));
    }
    tokio::spawn(run_ssh_session(
        connection,
        req,
        credentials,
        known_hosts_path,
        command_rx,
        flow_rx,
        SshSessionOutput {
            sink,
            replay,
            alive,
            kill_flag,
            kill_notify,
            on_capabilities_changed,
        },
        integration_nonce,
        integration.enabled,
        forwards,
        connection_tx,
    ));
    Ok(HostedSshSpawn {
        process,
        host_key_status: status.as_str().into(),
        host_key_fingerprint: fingerprint,
        integration_enabled: integration.enabled,
        integration_degraded_reason: integration.degraded_reason,
    })
}

/// An SFTP subsystem riding a freshly dialled SSH connection.
///
/// The handles are held and never read. Dropping the target handle closes the
/// channel the SFTP session speaks over, and dropping a bastion collapses
/// everything nested inside it, so the struct is what keeps the transfer alive.
pub struct HostedSftp {
    pub session: russh_sftp::client::SftpSession,
    pub host_key_status: HostKeyStatus,
    pub host_key_fingerprint: String,
    handle: Arc<client::Handle<ClientHandler>>,
    jump_handles: Vec<Arc<client::Handle<ClientHandler>>>,
}

impl HostedSftp {
    /// Whether the SSH connection underneath is still up.
    ///
    /// A pooled session that has quietly lost its transport would otherwise be
    /// handed to the next caller, who would learn about it one operation later
    /// and with a worse error.
    pub fn is_connected(&self) -> bool {
        !self.handle.is_closed() && self.jump_handles.iter().all(|hop| !hop.is_closed())
    }
}

/// A saved profile dialled and authenticated with no forwards, and the
/// target's host-key verdict drained from the handler.
///
/// Shared by the SFTP and exec entry points: credentials leave the keyring
/// here, natively, exactly as `spawn_hosted_ssh` resolves them, and a caller
/// can supply neither a destination nor a secret of its own.
async fn dial_profile(
    req: &SshSpawnRequest,
    known_hosts_path: &Path,
) -> Result<(DialedSsh, HostKeyStatus, String), String> {
    req.validate()?;
    let credential_request = req.clone();
    let credentials =
        tokio::task::spawn_blocking(move || load_all_credentials(&credential_request))
            .await
            .map_err(|error| format!("SSH credential task failed: {error}"))??;
    let dialed = dial_authenticated(
        req,
        &credentials,
        known_hosts_path,
        None,
        LinkPolicy::STANDARD,
    )
    .await?;
    let observed = {
        let mut guard = dialed
            .observation
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        std::mem::take(&mut *guard)
    };
    let status = observed
        .status
        .ok_or_else(|| "SSH server did not present a host key".to_string())?;
    let fingerprint = observed
        .fingerprint
        .ok_or_else(|| "SSH host-key fingerprint is unavailable".to_string())?;
    Ok((dialed, status, fingerprint))
}

/// Open SFTP against a saved profile.
///
/// Credentials are resolved here, natively, exactly as `spawn_hosted_ssh`
/// resolves them. Nothing about this path lets a caller supply a destination or
/// a secret: it takes the same `SshSpawnRequest` the terminal takes, which the
/// host builds from a profile its own desktop synchronized (ADR-0162).
///
/// Forwarding is deliberately never passed. An SFTP session has no use for a
/// listening socket, and refusing to plumb one is what keeps ADR-0082's
/// forwarding decision true for this path by construction.
pub async fn open_hosted_sftp(
    req: SshSpawnRequest,
    known_hosts_path: PathBuf,
) -> Result<HostedSftp, String> {
    let (
        DialedSsh {
            handle,
            jump_handles,
            ..
        },
        host_key_status,
        host_key_fingerprint,
    ) = dial_profile(&req, &known_hosts_path).await?;
    let session = open_sftp_subsystem(&handle).await?;
    Ok(HostedSftp {
        session,
        host_key_status,
        host_key_fingerprint,
        handle,
        jump_handles,
    })
}

async fn open_sftp_subsystem(
    handle: &client::Handle<ClientHandler>,
) -> Result<russh_sftp::client::SftpSession, String> {
    let channel = handle
        .channel_open_session()
        .await
        .map_err(|error| format!("SFTP session channel failed: {error}"))?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|error| format!("SFTP subsystem request failed: {error}"))?;
    russh_sftp::client::SftpSession::new(channel.into_stream())
        .await
        .map_err(|error| format!("SFTP handshake failed: {error}"))
}

/// What one exec channel produced.
#[derive(Clone, PartialEq, Eq)]
pub struct SshExecOutput {
    /// `None` when the remote process ended on a signal.
    pub exit_code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    /// Output past the caller's bound was dropped.
    pub truncated: bool,
}

/// Output can hold a credential (a pair invitation); only sizes are shown.
impl std::fmt::Debug for SshExecOutput {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SshExecOutput")
            .field("exit_code", &self.exit_code)
            .field("stdout_bytes", &self.stdout.len())
            .field("stderr_bytes", &self.stderr.len())
            .field("truncated", &self.truncated)
            .finish()
    }
}

/// Why an exec did not complete, split by whether the command may have run.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SshExecError {
    /// The command never reached the server: no channel, or the request
    /// could not be sent.
    #[error("the command was not sent: {0}")]
    NotSent(String),
    /// The server declined to run it.
    #[error("the server refused the command: {0}")]
    Rejected(String),
    /// The command was sent and the channel ended or timed out before it
    /// reported an exit. It may or may not have run.
    #[error("the command's outcome is unknown: {0}")]
    Interrupted(String),
}

/// A saved profile's connection for one-shot commands and SFTP (ADR-0235
/// P6), the host-bootstrap counterpart of [`HostedSftp`].
///
/// One connection carries both, so a bootstrap authenticates once. Like the
/// SFTP session it never forwards anything, and it grants exactly what a
/// shell on that machine grants.
pub struct HostedSshExec {
    pub host_key_status: HostKeyStatus,
    pub host_key_fingerprint: String,
    handle: Arc<client::Handle<ClientHandler>>,
    jump_handles: Vec<Arc<client::Handle<ClientHandler>>>,
}

/// Dial a saved profile for commands and SFTP.
pub async fn open_hosted_exec(
    req: SshSpawnRequest,
    known_hosts_path: PathBuf,
) -> Result<HostedSshExec, String> {
    let (
        DialedSsh {
            handle,
            jump_handles,
            ..
        },
        host_key_status,
        host_key_fingerprint,
    ) = dial_profile(&req, &known_hosts_path).await?;
    Ok(HostedSshExec {
        host_key_status,
        host_key_fingerprint,
        handle,
        jump_handles,
    })
}

impl HostedSshExec {
    /// Whether the SSH connection underneath is still up.
    pub fn is_connected(&self) -> bool {
        !self.handle.is_closed() && self.jump_handles.iter().all(|hop| !hop.is_closed())
    }

    /// Run `command` through the remote login shell, as `ssh host command`
    /// does, feed it `stdin` and then end of file, and collect its output up
    /// to `max_output_bytes` per stream.
    ///
    /// The caller owns quoting: the server hands `command` to the user's
    /// shell verbatim. Past `wait` the channel is closed and the outcome is
    /// [`SshExecError::Interrupted`].
    pub async fn exec(
        &self,
        command: &str,
        stdin: &[u8],
        wait: Duration,
        max_output_bytes: usize,
    ) -> Result<SshExecOutput, SshExecError> {
        let mut channel = self.open_exec_channel(command).await?;
        let collected = tokio::time::timeout(wait, async {
            // The command may already be running: a failed write is an
            // unknown outcome, not a refusal.
            if !stdin.is_empty() {
                channel
                    .data(stdin)
                    .await
                    .map_err(|error| SshExecError::Interrupted(error.to_string()))?;
            }
            channel
                .eof()
                .await
                .map_err(|error| SshExecError::Interrupted(error.to_string()))?;
            collect_exec(&mut channel, max_output_bytes).await
        })
        .await;
        match collected {
            Ok(result) => result,
            Err(_) => {
                let _ = channel.close().await;
                Err(SshExecError::Interrupted(format!(
                    "no exit within {}s",
                    wait.as_secs()
                )))
            }
        }
    }

    /// A new SFTP session on this connection.
    pub async fn sftp(&self) -> Result<russh_sftp::client::SftpSession, String> {
        open_sftp_subsystem(&self.handle).await
    }

    /// Open a session channel and ask the server to run `command` on it,
    /// for a caller that reads the channel itself: [`Self::exec`] collects it,
    /// `crate::ssh_exec_job` streams it and can stop it. The server's answer
    /// to the request (`Success` or `Failure`) is the first thing it reads.
    pub async fn open_exec_channel(
        &self,
        command: &str,
    ) -> Result<Channel<ClientMsg>, SshExecError> {
        let channel = self
            .handle
            .channel_open_session()
            .await
            .map_err(|error| SshExecError::NotSent(error.to_string()))?;
        channel
            .exec(true, command)
            .await
            .map_err(|error| SshExecError::NotSent(error.to_string()))?;
        Ok(channel)
    }
}

fn append_bounded(buffer: &mut Vec<u8>, data: &[u8], max: usize, truncated: &mut bool) {
    let room = max.saturating_sub(buffer.len());
    if data.len() > room {
        *truncated = true;
    }
    buffer.extend_from_slice(&data[..data.len().min(room)]);
}

/// Read one exec channel to its close.
async fn collect_exec(
    channel: &mut Channel<ClientMsg>,
    max_output_bytes: usize,
) -> Result<SshExecOutput, SshExecError> {
    let mut output = SshExecOutput {
        exit_code: None,
        stdout: Vec::new(),
        stderr: Vec::new(),
        truncated: false,
    };
    let mut exited = false;
    let mut accepted = false;
    while let Some(message) = channel.wait().await {
        match message {
            ChannelMsg::Success => accepted = true,
            // Only the reply to `exec` can fail here: nothing else was asked
            // of this channel, so the command never started.
            ChannelMsg::Failure if !accepted => {
                return Err(SshExecError::Rejected(
                    "the server would not start the command".into(),
                ));
            }
            ChannelMsg::Data { data } => {
                append_bounded(
                    &mut output.stdout,
                    &data,
                    max_output_bytes,
                    &mut output.truncated,
                );
            }
            ChannelMsg::ExtendedData { data, ext: 1 } => {
                append_bounded(
                    &mut output.stderr,
                    &data,
                    max_output_bytes,
                    &mut output.truncated,
                );
            }
            ChannelMsg::ExitStatus { exit_status } => {
                output.exit_code = Some(i32::try_from(exit_status).unwrap_or(i32::MAX));
                exited = true;
            }
            ChannelMsg::ExitSignal { .. } => {
                output.exit_code = None;
                exited = true;
            }
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    if exited {
        Ok(output)
    } else {
        Err(SshExecError::Interrupted(
            "the channel closed before the command reported an exit".into(),
        ))
    }
}

/// A minimal in-process SSH server, enough of RFC 4254 to exercise the client
/// paths that matter: authentication, a PTY shell, `direct-tcpip` (which serves
/// both `-L` and every jump hop), and `tcpip_forward`.
///
/// Everything runs on `127.0.0.1:0` inside the test process, so the forwarding
/// and jump code is driven by a real SSH handshake over a real socket rather
/// than a stub — which is the only way to cover the parts that can go wrong.
#[cfg(test)]
pub(crate) mod test_server {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    use russh::keys::PrivateKey;
    use russh::server::{self, Auth, ChannelOpenHandle, Msg, Session};
    use russh::{Channel, ChannelId};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    /// Test-only key material. Committed on purpose: a fixed pair keeps the
    /// tests deterministic and there is nothing to protect — these keys guard
    /// a listener that exists for the duration of one test.
    pub const HOST_KEY_A: &str = "-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACA7SqYQ0BbL1dg6FkxIjIyVbtlnXPuXGo4UaFL3kZrKVgAAAJjVTelP1U3p
TwAAAAtzc2gtZWQyNTUxOQAAACA7SqYQ0BbL1dg6FkxIjIyVbtlnXPuXGo4UaFL3kZrKVg
AAAEBw195XP5sA0kc82zlqnn9rteGEtIJtKaUcpqJhBGA1djtKphDQFsvV2DoWTEiMjJVu
2Wdc+5cajhRoUveRmspWAAAAEGNvZ25pYS10ZXN0LWhvc3QBAgMEBQ==
-----END OPENSSH PRIVATE KEY-----
";

    pub const HOST_KEY_B: &str = "-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACCBiia7hhVIM40LIZ/mWK7kCgWL6KWNAR46WW5c6VonFwAAAJh5QTy4eUE8
uAAAAAtzc2gtZWQyNTUxOQAAACCBiia7hhVIM40LIZ/mWK7kCgWL6KWNAR46WW5c6VonFw
AAAEDpzNdHK9OEO2sbzp/Nmp9tzVeM7f5LQhO5A03TYmtPO4GKJruGFUgzjQshn+ZYruQK
BYvopY0BHjpZblzpWicXAAAAEmNvZ25pYS10ZXN0LWhvc3QtYgECAw==
-----END OPENSSH PRIVATE KEY-----
";

    pub const CLIENT_KEY: &str = "-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACCKwOjIlxHhRNLsdSwT6JJzixJFIIPW8jHg7lXfdh/FqgAAAJjlXJNw5VyT
cAAAAAtzc2gtZWQyNTUxOQAAACCKwOjIlxHhRNLsdSwT6JJzixJFIIPW8jHg7lXfdh/Fqg
AAAEAI2vEL2ee/m6utDwpSF3xHQ2HlKngvbj9K89+JEvGa+4rA6MiXEeFE0ux1LBPoknOL
EkUgg9byMeDuVd92H8WqAAAAEmNvZ25pYS10ZXN0LWNsaWVudAECAw==
-----END OPENSSH PRIVATE KEY-----
";

    #[derive(Debug, thiserror::Error)]
    #[error(transparent)]
    pub struct ServerError(#[from] russh::Error);

    #[derive(Clone, Default)]
    pub struct TestServerHandler {
        /// When set, an accepted `tcpip_forward` immediately opens one inbound
        /// channel back to the client, which is how a real server announces a
        /// connection arriving on the forwarded port.
        pub knock_on_forward: bool,
        /// Exec channels running `cat`: input is echoed until end of file.
        pub cat_channels: std::collections::HashSet<ChannelId>,
        /// Exec channels running `stream`: a `signal` request ends them,
        /// reported back as `exit-signal`, the way sshd's `killpg` does.
        pub signalable_channels: std::collections::HashSet<ChannelId>,
    }

    impl server::Server for TestServerHandler {
        type Handler = Self;

        fn new_client(&mut self, _peer: Option<std::net::SocketAddr>) -> Self {
            self.clone()
        }
    }

    impl server::Handler for TestServerHandler {
        type Error = ServerError;

        /// Any key is accepted. Authentication is not what these tests are
        /// about; reaching the code *after* it is.
        async fn auth_publickey(
            &mut self,
            _user: &str,
            _key: &russh::keys::ssh_key::PublicKey,
        ) -> Result<Auth, Self::Error> {
            Ok(Auth::Accept)
        }

        async fn channel_open_session(
            &mut self,
            _channel: Channel<Msg>,
            reply: ChannelOpenHandle,
            _session: &mut Session,
        ) -> Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
        }

        async fn pty_request(
            &mut self,
            channel: ChannelId,
            _term: &str,
            _cols: u32,
            _rows: u32,
            _pix_width: u32,
            _pix_height: u32,
            _modes: &[(russh::Pty, u32)],
            session: &mut Session,
        ) -> Result<(), Self::Error> {
            session.channel_success(channel)?;
            Ok(())
        }

        async fn shell_request(
            &mut self,
            channel: ChannelId,
            session: &mut Session,
        ) -> Result<(), Self::Error> {
            session.channel_success(channel)?;
            let handle = session.handle();
            tokio::spawn(async move {
                let _ = handle
                    .data(channel, b"cognia-test-shell\r\n".to_vec())
                    .await;
            });
            Ok(())
        }

        /// A scripted command runner, enough to drive the exec client:
        /// `refuse` is declined, `hang` is accepted and never answered, `big`
        /// prints 10 000 bytes, `signal` ends without a status, `cat` echoes
        /// its input and exits 0 at end of file, `stream` prints a line to
        /// each stream and runs until a `signal` request ends it, `deaf`
        /// prints a line and runs on whatever it is sent, and anything else
        /// echoes the command line, writes `to-stderr` and exits 7.
        async fn exec_request(
            &mut self,
            channel: ChannelId,
            data: &[u8],
            session: &mut Session,
        ) -> Result<(), Self::Error> {
            let command = data.to_vec();
            if command == b"refuse" {
                session.channel_failure(channel)?;
                return Ok(());
            }
            session.channel_success(channel)?;
            if command == b"hang" {
                return Ok(());
            }
            if command == b"cat" {
                self.cat_channels.insert(channel);
                return Ok(());
            }
            if command == b"stream" || command == b"deaf" {
                if command == b"stream" {
                    self.signalable_channels.insert(channel);
                    session.data(channel, b"tick-1\n".to_vec())?;
                    session.extended_data(channel, 1, b"warn-1\n".to_vec())?;
                } else {
                    session.data(channel, b"deaf\n".to_vec())?;
                }
                return Ok(());
            }
            let handle = session.handle();
            tokio::spawn(async move {
                match command.as_slice() {
                    b"big" => {
                        let _ = handle.data(channel, vec![b'x'; 10_000]).await;
                        let _ = handle.exit_status_request(channel, 0).await;
                    }
                    b"signal" => {}
                    _ => {
                        let _ = handle.data(channel, command).await;
                        let _ = handle
                            .extended_data(channel, 1, b"to-stderr".to_vec())
                            .await;
                        let _ = handle.exit_status_request(channel, 7).await;
                    }
                }
                let _ = handle.eof(channel).await;
                let _ = handle.close(channel).await;
            });
            Ok(())
        }

        async fn data(
            &mut self,
            channel: ChannelId,
            data: &[u8],
            session: &mut Session,
        ) -> Result<(), Self::Error> {
            if self.cat_channels.contains(&channel) {
                session.data(channel, data.to_vec())?;
            }
            Ok(())
        }

        async fn channel_eof(
            &mut self,
            channel: ChannelId,
            session: &mut Session,
        ) -> Result<(), Self::Error> {
            if self.cat_channels.remove(&channel) {
                session.exit_status_request(channel, 0)?;
                session.eof(channel)?;
                session.close(channel)?;
            }
            Ok(())
        }

        /// What OpenSSH 7.9+ does with a `signal` request on a command
        /// session: deliver it, so the command dies of it and the server
        /// reports `exit-signal`. A `deaf` command never hears it.
        async fn signal(
            &mut self,
            channel: ChannelId,
            signal: russh::Sig,
            session: &mut Session,
        ) -> Result<(), Self::Error> {
            if self.signalable_channels.remove(&channel) {
                session.exit_signal_request(channel, signal, false, "", "")?;
                session.eof(channel)?;
                session.close(channel)?;
            }
            Ok(())
        }

        /// Dial what the client asked for and relay.
        ///
        /// This one handler covers both cases the client uses it for: a `-L`
        /// tunnel to some service, and a jump hop, where the "service" is the
        /// next SSH server in the chain.
        async fn channel_open_direct_tcpip(
            &mut self,
            channel: Channel<Msg>,
            host_to_connect: &str,
            port_to_connect: u32,
            _originator_address: &str,
            _originator_port: u32,
            reply: ChannelOpenHandle,
            _session: &mut Session,
        ) -> Result<(), Self::Error> {
            let target = format!("{host_to_connect}:{port_to_connect}");
            match TcpStream::connect(&target).await {
                Ok(mut socket) => {
                    reply.accept().await;
                    tokio::spawn(async move {
                        let mut stream = channel.into_stream();
                        let _ = tokio::io::copy_bidirectional(&mut stream, &mut socket).await;
                        let _ = socket.shutdown().await;
                    });
                }
                Err(_) => {
                    reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
                }
            }
            Ok(())
        }

        async fn tcpip_forward(
            &mut self,
            address: &str,
            port: &mut u32,
            session: &mut Session,
        ) -> Result<bool, Self::Error> {
            let address = address.to_string();
            let port = *port;
            if self.knock_on_forward {
                let handle = session.handle();
                tokio::spawn(async move {
                    if let Ok(channel) = handle
                        .channel_open_forwarded_tcpip(address, port, "127.0.0.1", 65_000)
                        .await
                    {
                        let mut stream = channel.into_stream();
                        let _ = stream.write_all(b"from-remote").await;
                        // Reading the echo back proves the client dialled the
                        // local destination and wired both directions.
                        let mut buffer = [0u8; 32];
                        let _ = tokio::io::AsyncReadExt::read(&mut stream, &mut buffer).await;
                    }
                });
            }
            Ok(true)
        }

        async fn cancel_tcpip_forward(
            &mut self,
            _address: &str,
            _port: u32,
            _session: &mut Session,
        ) -> Result<bool, Self::Error> {
            Ok(true)
        }
    }

    pub struct RunningTestServer {
        pub port: u16,
    }

    /// Start a server on an ephemeral loopback port and leave it running for
    /// the rest of the test.
    pub async fn start(host_key: &str, knock_on_forward: bool) -> RunningTestServer {
        let key = PrivateKey::from_openssh(host_key).expect("test host key");
        let config = Arc::new(server::Config {
            keys: vec![key],
            ..Default::default()
        });
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    return;
                };
                let handler = TestServerHandler {
                    knock_on_forward,
                    ..Default::default()
                };
                let config = Arc::clone(&config);
                tokio::spawn(async move {
                    let _ = server::run_stream(config, socket, handler).await;
                });
            }
        });
        RunningTestServer { port }
    }

    /// A loopback TCP server that echoes back what it is sent, used as the far
    /// end of a tunnel so a round trip can actually be asserted.
    pub async fn start_echo() -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind echo");
        let port = listener.local_addr().expect("addr").port();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                tokio::spawn(async move {
                    let (mut reader, mut writer) = socket.split();
                    let _ = tokio::io::copy(&mut reader, &mut writer).await;
                });
            }
        });
        port
    }

    /// A listener that answers with an SSH banner and then says nothing more,
    /// holding the socket open: a handshake that stalls before key exchange.
    pub async fn start_tarpit() -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind tarpit");
        let port = listener.local_addr().expect("addr").port();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                tokio::spawn(async move {
                    let _ = socket.write_all(b"SSH-2.0-cognia-tarpit\r\n").await;
                    std::future::pending::<()>().await;
                    drop(socket);
                });
            }
        });
        port
    }

    /// A TCP relay in front of `target_port` that can be frozen.
    ///
    /// Once the flag is set, whatever arrives next in either direction is
    /// swallowed and both sockets stay open, which is what a peer that vanished
    /// behind a NAT or a dead route looks like: no reset, no FIN, just silence.
    pub async fn start_freezable_relay(target_port: u16) -> (u16, Arc<AtomicBool>) {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind relay");
        let port = listener.local_addr().expect("addr").port();
        let frozen = Arc::new(AtomicBool::new(false));
        let relay_frozen = Arc::clone(&frozen);
        tokio::spawn(async move {
            loop {
                let Ok((client_side, _)) = listener.accept().await else {
                    return;
                };
                let Ok(server_side) = TcpStream::connect(("127.0.0.1", target_port)).await else {
                    return;
                };
                let (client_read, client_write) = client_side.into_split();
                let (server_read, server_write) = server_side.into_split();
                tokio::spawn(pump(client_read, server_write, Arc::clone(&relay_frozen)));
                tokio::spawn(pump(server_read, client_write, Arc::clone(&relay_frozen)));
            }
        });
        (port, frozen)
    }

    async fn pump(
        mut from: tokio::net::tcp::OwnedReadHalf,
        mut to: tokio::net::tcp::OwnedWriteHalf,
        frozen: Arc<AtomicBool>,
    ) {
        let mut buffer = [0u8; 16 * 1024];
        loop {
            let read = match from.read(&mut buffer).await {
                Ok(0) | Err(_) => return,
                Ok(read) => read,
            };
            if frozen.load(Ordering::SeqCst) {
                // Park with both halves held, so neither side sees a close.
                std::future::pending::<()>().await;
            }
            if to.write_all(&buffer[..read]).await.is_err() {
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use russh::keys::{parse_public_key_base64, ssh_key};

    use super::{
        classify_remote_shell, discard_queued_writes, forget_host_key, learn_known_hosts_path,
        load_stored_credential, mpsc, open_hosted_exec, parse_stored_credential, spawn_hosted_ssh,
        ssh_integration_command, verify_or_learn_host_key, wait_before_reconnect, Arc,
        ForwardStatus, HostKeyChange, HostKeyStatus, HostKeyTrustPolicy, HostKeyVerdict,
        HostedSshExec, HostedSshSpawn, HostedTerminalProcess, LocalForward, PathBuf,
        SessionCommand, ShellKind, SshAuthMethod, SshExecError, SshJumpHop, SshSpawnRequest,
        SshTerminalSession, SshTransportKind, VecDeque, HOST_KEY_CHANGED_CODE, MAX_JUMP_DEPTH,
    };

    const KEY_A: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ";
    const KEY_B: &str = "AAAAC3NzaC1lZDI1NTE5AAAAIA6rWI3G1sz07DnfFlrouTcysQlj2P+jpNSOEWD9OJ3X";

    fn key(encoded: &str) -> ssh_key::PublicKey {
        parse_public_key_base64(encoded).expect("test public key")
    }

    fn fingerprint(encoded: &str) -> String {
        super::fingerprint_of(&key(encoded))
    }

    #[test]
    fn trusted_host_keys_list_ports_algorithms_fingerprints_and_orphans() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        assert!(super::list_host_keys(&path).unwrap().is_empty());
        verify_or_learn_host_key("orphan.example", 22, &key(KEY_A), &path).unwrap();
        verify_or_learn_host_key("::1", 2222, &key(KEY_B), &path).unwrap();
        let listed = super::list_host_keys(&path).unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].host, "::1");
        assert_eq!(listed[0].port, 2222);
        assert_eq!(listed[0].key_type, "ssh-ed25519");
        assert_eq!(listed[0].fingerprint, fingerprint(KEY_B));
        assert_eq!(listed[1].host, "orphan.example");
        assert_eq!(listed[1].port, 22);
        assert_eq!(listed[1].fingerprint, fingerprint(KEY_A));
    }

    #[test]
    fn trusted_host_key_forget_preserves_other_keys_aliases_and_comments() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        let contents = format!("# retained\n\nhost.example,alias.example ssh-ed25519 {KEY_A}\nhost.example ssh-ed25519 {KEY_B}\n[host.example]:2222 ssh-ed25519 {KEY_A}\n");
        fs::write(&path, &contents).unwrap();
        assert_eq!(
            super::forget_host_key_entry("host.example", 22, "SHA256:stale", &path).unwrap(),
            0
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), contents);
        assert_eq!(
            super::forget_host_key_entry("host.example", 22, &fingerprint(KEY_A), &path).unwrap(),
            1
        );
        let listed = super::list_host_keys(&path).unwrap();
        assert_eq!(listed.len(), 3);
        assert!(listed.iter().any(|entry| entry.host == "alias.example"));
        assert!(listed.iter().any(|entry| entry.host == "host.example"
            && entry.port == 22
            && entry.fingerprint == fingerprint(KEY_B)));
        assert!(fs::read_to_string(&path)
            .unwrap()
            .starts_with("# retained\n\n"));
    }

    #[test]
    fn trusted_host_keys_refuse_unreadable_or_malformed_inventory() {
        let dir = tempfile::tempdir().unwrap();
        assert!(super::list_host_keys(dir.path()).is_err());
        let path = dir.path().join("known_hosts");
        for invalid in [
            "broken".to_string(),
            format!("[host]:0 ssh-ed25519 {KEY_A}"),
            format!("*.example ssh-ed25519 {KEY_A}"),
        ] {
            fs::write(&path, invalid).unwrap();
            assert!(super::list_host_keys(&path).is_err());
        }
    }

    #[test]
    fn trusted_host_key_forget_matches_an_explicit_default_port() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        fs::write(
            &path,
            format!(
                "[host.example]:022 ssh-ed25519 {KEY_A}\n[host.example]:22 ssh-ed25519 {KEY_A}\n"
            ),
        )
        .unwrap();
        assert_eq!(super::list_host_keys(&path).unwrap()[0].port, 22);
        assert_eq!(
            super::forget_host_key_entry("host.example", 22, &fingerprint(KEY_A), &path).unwrap(),
            2
        );
        assert!(super::list_host_keys(&path).unwrap().is_empty());
    }

    #[test]
    fn trusted_host_key_commands_are_client_local_only() {
        use cognia_companion_contract::command_manifest::{
            descriptor, CommandTarget, CommandTransport,
        };
        for name in ["ssh_list_host_keys", "ssh_forget_host_key"] {
            let command = descriptor(name).unwrap();
            assert_eq!(command.target, CommandTarget::Client);
            assert_eq!(command.transports, &[CommandTransport::Internal]);
            assert_eq!(command.capability, "client.local");
        }
    }

    #[tokio::test]
    async fn host_key_callback_preserves_tofu_and_rejects_changed_keys() {
        use russh::client::Handler;

        let directory = tempfile::tempdir().unwrap();
        let observation = Arc::new(super::StdMutex::new(super::HostObservation::default()));
        let mut handler = super::ClientHandler {
            host: "host.example".into(),
            port: 22,
            known_hosts_path: directory.path().join("known_hosts"),
            trust_policy: HostKeyTrustPolicy::AutoLearn,
            accept_fingerprint: None,
            observation: observation.clone(),
            forwards: None,
        };
        let first = russh::keys::PublicKeyOrCertificate::from(key(KEY_A));
        let changed = russh::keys::PublicKeyOrCertificate::from(key(KEY_B));
        assert!(handler.check_server_key(&first).await.unwrap());
        assert!(handler.check_server_key(&first).await.unwrap());
        assert!(!handler.check_server_key(&changed).await.unwrap());
        assert!(observation.lock().unwrap().changed.is_some());
    }

    #[test]
    fn tofu_learns_unknown_host_then_verifies_it() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("known_hosts");

        assert_eq!(
            verify_or_learn_host_key("host.example", 22, &key(KEY_A), &path).unwrap(),
            HostKeyVerdict::Learned
        );
        assert_eq!(
            verify_or_learn_host_key("host.example", 22, &key(KEY_A), &path).unwrap(),
            HostKeyVerdict::Verified
        );
        let saved = fs::read_to_string(path).expect("known_hosts written");
        assert!(saved.contains("host.example ssh-ed25519"));
    }

    #[test]
    fn tofu_reports_a_changed_key_with_both_fingerprints() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("known_hosts");
        verify_or_learn_host_key("host.example", 2222, &key(KEY_A), &path).unwrap();

        let verdict = verify_or_learn_host_key("host.example", 2222, &key(KEY_B), &path).unwrap();
        let HostKeyVerdict::Changed(change) = verdict else {
            panic!("expected a changed verdict, got {verdict:?}");
        };
        assert_eq!(change.host, "host.example");
        assert_eq!(change.port, 2222);
        // Both sides are needed for the warning to mean anything: the one the
        // user trusted, and the one the server just presented.
        assert_eq!(
            change.known_fingerprint.as_deref(),
            Some(fingerprint(KEY_A).as_str())
        );
        assert_eq!(change.presented_fingerprint, fingerprint(KEY_B));

        // Fails closed — the presented key is never learned over the top of
        // the trusted one, so the next attempt reports the same mismatch.
        assert_eq!(
            super::stored_host_fingerprint("host.example", 2222, &path).as_deref(),
            Some(fingerprint(KEY_A).as_str())
        );
    }

    #[test]
    fn forgetting_a_host_lets_the_next_connection_relearn_it() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("known_hosts");
        verify_or_learn_host_key("keep.example", 22, &key(KEY_A), &path).unwrap();
        verify_or_learn_host_key("drop.example", 22, &key(KEY_A), &path).unwrap();

        assert_eq!(forget_host_key("drop.example", 22, &path).unwrap(), 1);

        // The untouched host still verifies, and the forgotten one is learned
        // afresh rather than reported as changed.
        assert_eq!(
            verify_or_learn_host_key("keep.example", 22, &key(KEY_A), &path).unwrap(),
            HostKeyVerdict::Verified
        );
        assert_eq!(
            verify_or_learn_host_key("drop.example", 22, &key(KEY_B), &path).unwrap(),
            HostKeyVerdict::Learned
        );
    }

    #[test]
    fn forgetting_an_unknown_host_is_a_no_op() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("known_hosts");
        verify_or_learn_host_key("keep.example", 22, &key(KEY_A), &path).unwrap();
        let before = fs::read_to_string(&path).expect("known_hosts readable");

        assert_eq!(forget_host_key("absent.example", 22, &path).unwrap(), 0);

        assert_eq!(
            fs::read_to_string(&path).expect("known_hosts readable"),
            before
        );
    }

    #[test]
    fn strict_pre_auth_tofu_refuses_unknown_host_until_fingerprint_confirmed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("known_hosts");
        let pub_key = key(KEY_A);
        let fp = super::fingerprint_of(&pub_key);

        let verdict = super::verify_host_key_with_policy(
            "fresh.example",
            22,
            &pub_key,
            &path,
            HostKeyTrustPolicy::Strict,
            None,
        )
        .unwrap();
        assert_eq!(
            verdict,
            HostKeyVerdict::Unknown(super::HostKeyUnknown {
                host: "fresh.example".into(),
                port: 22,
                key_type: pub_key.algorithm().to_string(),
                presented_fingerprint: fp.clone(),
            })
        );
        // Must NOT have been written to known_hosts before confirmation.
        assert!(!path.exists());

        // Mismatched approval fingerprint still refuses.
        assert!(matches!(
            super::verify_host_key_with_policy(
                "fresh.example",
                22,
                &pub_key,
                &path,
                HostKeyTrustPolicy::Strict,
                Some("SHA256:wrong"),
            )
            .unwrap(),
            HostKeyVerdict::Unknown(_)
        ));

        // Exact confirmed fingerprint learns atomically and subsequent connects verify.
        assert_eq!(
            super::verify_host_key_with_policy(
                "fresh.example",
                22,
                &pub_key,
                &path,
                HostKeyTrustPolicy::Strict,
                Some(&fp),
            )
            .unwrap(),
            HostKeyVerdict::Learned
        );
        assert_eq!(
            super::verify_host_key_with_policy(
                "fresh.example",
                22,
                &pub_key,
                &path,
                HostKeyTrustPolicy::Strict,
                None,
            )
            .unwrap(),
            HostKeyVerdict::Verified
        );

        assert!(super::is_non_retryable_ssh_error(&format!(
            "{HOST_KEY_CHANGED_CODE}:{{}}"
        )));
        assert!(super::is_non_retryable_ssh_error(&format!(
            "{}:{{}}",
            super::HOST_KEY_UNKNOWN_CODE
        )));
        assert!(super::is_non_retryable_ssh_error(&format!(
            "{}:{{}}",
            super::KEYBOARD_INTERACTIVE_CODE
        )));
        assert!(super::is_non_retryable_ssh_error(
            "SSH authentication was rejected by the server"
        ));
        assert!(!super::is_non_retryable_ssh_error(
            "connection reset by peer"
        ));
        assert_eq!(
            super::expand_proxy_command(
                "nc -X connect -x 127.0.0.1:7890 %h %p %%",
                "prod.example",
                2222
            )
            .unwrap(),
            "nc -X connect -x 127.0.0.1:7890 prod.example 2222 %"
        );
        for invalid in ["-option", "host%", "host^", "host!", "evil;rm -rf /"] {
            assert!(super::expand_proxy_command("nc %h %p", invalid, 22).is_err());
        }
    }

    fn request() -> SshSpawnRequest {
        SshSpawnRequest {
            host: "host.example".into(),
            port: 22,
            username: "deploy".into(),
            auth_method: SshAuthMethod::Password,
            credential_ref: Some("ssh-1".into()),
            private_key_path: None,
            rows: 24,
            cols: 80,
            project_id: Some("project-1".into()),
            profile_id: "ssh-1".into(),
            display_name: "Production".into(),
            jump_chain: Vec::new(),
            local_forwards: Vec::new(),
            remote_forwards: Vec::new(),
            dynamic_forwards: Vec::new(),
            proxy_command: None,
            transport: SshTransportKind::Russh,
            otp_code: None,
            host_key_trust_policy: HostKeyTrustPolicy::AutoLearn,
            accept_host_key_fingerprint: None,
            enable_shell_integration: false,
        }
    }

    fn hop(host: &str) -> SshJumpHop {
        SshJumpHop {
            host: host.into(),
            port: 22,
            username: "bastion".into(),
            auth_method: SshAuthMethod::Agent,
            credential_ref: None,
            private_key_path: None,
        }
    }

    fn local_rule(id: &str, port: u16) -> LocalForward {
        LocalForward {
            id: id.into(),
            local_port: port,
            remote_host: "db.internal".into(),
            remote_port: 5432,
            enabled: true,
        }
    }

    #[test]
    fn a_jump_chain_is_validated_hop_by_hop_and_capped() {
        let mut request = request();
        request.jump_chain = vec![hop("bastion-a.example"), hop("bastion-b.example")];
        assert!(request.validate().is_ok());

        // A bastion authenticates on its own account, so an incomplete hop is
        // as fatal as an incomplete target — and the message has to say which.
        let mut broken = request.clone();
        broken.jump_chain[1].auth_method = SshAuthMethod::PrivateKey;
        broken.jump_chain[1].private_key_path = None;
        let error = broken.validate().unwrap_err();
        assert!(error.contains("private key"), "{error}");
        assert!(error.contains("bastion-b.example"), "{error}");

        let mut deep = request.clone();
        deep.jump_chain = (0..=MAX_JUMP_DEPTH)
            .map(|index| hop(&format!("bastion-{index}.example")))
            .collect();
        assert!(deep.validate().unwrap_err().contains("jump chain"));
    }

    #[test]
    fn forwarding_rules_are_validated_before_a_socket_is_touched() {
        let mut request = request();
        request.local_forwards = vec![local_rule("l1", 8080), local_rule("l2", 8080)];
        // Two rules on one port is a mistake the user must see, not something
        // to resolve by quietly dropping the second.
        assert!(request.validate().unwrap_err().contains("8080"));

        request.local_forwards = vec![local_rule("l1", 8080)];
        assert!(request.validate().is_ok());
        assert!(request.has_forwards());

        request.local_forwards.clear();
        assert!(!request.has_forwards());
    }

    #[test]
    fn a_request_without_forwarding_fields_parses_as_a_plain_connection() {
        // Profiles synchronized to the host predate these fields and must keep
        // spawning a shell with no tunnels rather than failing to parse.
        let request: SshSpawnRequest = serde_json::from_str(
            r#"{"host":"h.example","port":22,"username":"deploy","authMethod":"agent",
                "credentialRef":null,"privateKeyPath":null,"rows":24,"cols":80,
                "projectId":null,"profileId":"ssh-1","displayName":"Prod"}"#,
        )
        .expect("legacy spawn request parses");
        assert!(request.jump_chain.is_empty());
        assert!(!request.has_forwards());
        assert!(request.validate().is_ok());
    }

    #[test]
    fn spawn_request_validation_rejects_ambiguous_or_incomplete_targets() {
        assert!(request().validate().is_ok());

        let mut invalid = request();
        invalid.host = "bad host".into();
        assert!(invalid.validate().unwrap_err().contains("host"));

        let mut invalid = request();
        invalid.username.clear();
        assert!(invalid.validate().unwrap_err().contains("username"));

        let mut invalid = request();
        invalid.auth_method = SshAuthMethod::PrivateKey;
        invalid.private_key_path = None;
        assert!(invalid.validate().unwrap_err().contains("private key"));

        // Agent auth carries no local key path — the agent holds the material.
        let mut agent = request();
        agent.auth_method = SshAuthMethod::Agent;
        agent.private_key_path = None;
        assert!(agent.validate().is_ok());
    }

    #[test]
    fn agent_auth_resolves_without_consulting_the_keyring() {
        let mut agent = request();
        agent.auth_method = SshAuthMethod::Agent;

        // `request()` still carries the `credential_ref` a password profile
        // would have written. Switching a profile to agent auth must not strand
        // it on a keyring entry that was never created, so the reference is
        // ignored rather than resolved — this returns without a keyring at all.
        assert!(agent.credential_ref.is_some());
        let credential = load_stored_credential(&agent).expect("agent needs no stored secret");
        assert_eq!(credential.password, None);
        assert_eq!(credential.passphrase, None);
    }

    #[test]
    fn stored_credentials_are_typed_and_never_accept_empty_payloads() {
        let password = parse_stored_credential(r#"{"password":"secret"}"#).unwrap();
        assert_eq!(password.password.as_deref(), Some("secret"));
        assert_eq!(password.passphrase, None);

        let passphrase = parse_stored_credential(r#"{"passphrase":"key-secret"}"#).unwrap();
        assert_eq!(passphrase.passphrase.as_deref(), Some("key-secret"));
        assert!(parse_stored_credential("{}").is_err());
        assert!(parse_stored_credential(r#"{"password":42}"#).is_err());
    }

    // ---- End-to-end tests against the in-process server -------------------
    //
    // These drive `spawn_hosted_ssh` through a real handshake on a loopback
    // socket. Private-key auth is used throughout because it is the one method
    // that resolves without touching the OS keyring — a unit test must not
    // prompt for, or depend on, the developer's real keychain.

    use std::time::Duration as StdDuration;

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    use super::test_server;
    use crate::replay::ReplayBuffer;
    use crate::session::EventSink;
    use crate::ssh_forward::{ForwardDirection, ForwardRunState, RemoteForward};

    struct TestClient {
        _dir: tempfile::TempDir,
        known_hosts: PathBuf,
        key_path: String,
    }

    fn test_client() -> TestClient {
        let dir = tempfile::tempdir().expect("tempdir");
        let key_path = dir.path().join("id_ed25519");
        fs::write(&key_path, test_server::CLIENT_KEY).expect("client key");
        TestClient {
            known_hosts: dir.path().join("known_hosts"),
            key_path: key_path.to_string_lossy().into_owned(),
            _dir: dir,
        }
    }

    fn connect_request(client: &TestClient, port: u16) -> SshSpawnRequest {
        SshSpawnRequest {
            host: "127.0.0.1".into(),
            port,
            username: "deploy".into(),
            auth_method: SshAuthMethod::PrivateKey,
            credential_ref: None,
            private_key_path: Some(client.key_path.clone()),
            rows: 24,
            cols: 80,
            project_id: None,
            profile_id: "ssh-test".into(),
            display_name: "Test".into(),
            jump_chain: Vec::new(),
            local_forwards: Vec::new(),
            remote_forwards: Vec::new(),
            dynamic_forwards: Vec::new(),
            proxy_command: None,
            transport: SshTransportKind::Russh,
            otp_code: None,
            host_key_trust_policy: HostKeyTrustPolicy::AutoLearn,
            accept_host_key_fingerprint: None,
            enable_shell_integration: false,
        }
    }

    fn silent_sink() -> (Arc<ReplayBuffer>, EventSink) {
        let replay = Arc::new(ReplayBuffer::durable(64 * 1024));
        (replay, Arc::new(|_, _| {}))
    }

    async fn spawn_test_session(
        request: SshSpawnRequest,
        client: &TestClient,
    ) -> Result<HostedSshSpawn, String> {
        let (replay, sink) = silent_sink();
        spawn_hosted_ssh(request, client.known_hosts.clone(), replay, sink).await
    }

    /// `HostedSshSpawn` holds channel senders and is deliberately not `Debug`,
    /// so `expect`/`unwrap_err` are unavailable — these report the reason instead.
    async fn expect_session(request: SshSpawnRequest, client: &TestClient) -> HostedSshSpawn {
        match spawn_test_session(request, client).await {
            Ok(spawned) => spawned,
            Err(error) => panic!("session should have spawned: {error}"),
        }
    }

    async fn expect_error(request: SshSpawnRequest, client: &TestClient) -> String {
        match spawn_test_session(request, client).await {
            Ok(_) => panic!("session should not have spawned"),
            Err(error) => error,
        }
    }

    /// Poll until `predicate` holds, so a test never depends on how long a
    /// socket takes to bind.
    async fn wait_for(
        session: &SshTerminalSession,
        predicate: impl Fn(&[ForwardStatus]) -> bool,
    ) -> Vec<ForwardStatus> {
        for _ in 0..200 {
            let status = session.forward_status();
            if predicate(&status) {
                return status;
            }
            tokio::time::sleep(StdDuration::from_millis(25)).await;
        }
        panic!(
            "forward never reached the expected state: {:?}",
            session.forward_status()
        );
    }

    #[tokio::test]
    async fn connects_authenticates_and_learns_the_host_key() {
        let server = test_server::start(test_server::HOST_KEY_A, false).await;
        let client = test_client();

        let spawned = expect_session(connect_request(&client, server.port), &client).await;

        assert_eq!(spawned.host_key_status, "learned");
        assert!(spawned.host_key_fingerprint.starts_with("SHA256:"));
        assert!(spawned.process.is_alive());

        // Reconnecting to the same server now verifies against what was learned.
        let spawned = expect_session(connect_request(&client, server.port), &client).await;
        assert_eq!(spawned.host_key_status, "verified");
    }

    async fn exec_connection(client: &TestClient, port: u16) -> HostedSshExec {
        match open_hosted_exec(connect_request(client, port), client.known_hosts.clone()).await {
            Ok(connection) => connection,
            Err(error) => panic!("exec connection should have opened: {error}"),
        }
    }

    #[tokio::test]
    async fn an_exec_returns_the_command_output_streams_and_exit_code() {
        let server = test_server::start(test_server::HOST_KEY_A, false).await;
        let client = test_client();
        let connection = exec_connection(&client, server.port).await;
        assert_eq!(connection.host_key_status, HostKeyStatus::Learned);
        assert!(connection.host_key_fingerprint.starts_with("SHA256:"));
        assert!(connection.is_connected());

        let output = connection
            .exec("sh -c 'exec uname'", b"", StdDuration::from_secs(5), 1024)
            .await
            .expect("exec");
        assert_eq!(output.stdout, b"sh -c 'exec uname'");
        assert_eq!(output.stderr, b"to-stderr");
        assert_eq!(output.exit_code, Some(7));
        assert!(!output.truncated);
        // The output may hold a credential: its Debug shows sizes only.
        assert!(!format!("{output:?}").contains("uname"));

        // Input reaches the command, then end of file ends it.
        let echoed = connection
            .exec("cat", b"exec 'uname' -s\n", StdDuration::from_secs(5), 1024)
            .await
            .expect("cat");
        assert_eq!(echoed.stdout, b"exec 'uname' -s\n");
        assert_eq!(echoed.exit_code, Some(0));

        // The same connection serves more commands; a reconnect verifies.
        assert!(connection
            .exec("again", b"", StdDuration::from_secs(5), 1024)
            .await
            .is_ok());
        let again = exec_connection(&client, server.port).await;
        assert_eq!(again.host_key_status, HostKeyStatus::Verified);
    }

    #[tokio::test]
    async fn an_exec_bounds_output_and_tells_refused_from_unknown() {
        let server = test_server::start(test_server::HOST_KEY_A, false).await;
        let client = test_client();
        let connection = exec_connection(&client, server.port).await;

        let big = connection
            .exec("big", b"", StdDuration::from_secs(5), 4096)
            .await
            .expect("big");
        assert_eq!(big.stdout.len(), 4096);
        assert!(big.truncated);
        assert_eq!(big.exit_code, Some(0));

        assert!(matches!(
            connection
                .exec("refuse", b"", StdDuration::from_secs(5), 64)
                .await,
            Err(SshExecError::Rejected(_))
        ));
        // Sent, and never answered: whether it ran is unknown.
        assert!(matches!(
            connection
                .exec("hang", b"", StdDuration::from_millis(300), 64)
                .await,
            Err(SshExecError::Interrupted(_))
        ));
        // Closed without an exit report: also unknown.
        assert!(matches!(
            connection
                .exec("signal", b"", StdDuration::from_secs(5), 64)
                .await,
            Err(SshExecError::Interrupted(_))
        ));
        assert!(connection.is_connected());
    }

    #[tokio::test]
    async fn a_changed_host_key_fails_closed_with_a_machine_readable_report() {
        let client = test_client();
        // A server whose key is not the one already recorded for its address is
        // what a machine-in-the-middle looks like from here, and is
        // indistinguishable from an honestly rebuilt server — which is exactly
        // why it has to reach the user rather than be resolved in code.
        let server = test_server::start(test_server::HOST_KEY_B, false).await;
        let other_key = russh::keys::PrivateKey::from_openssh(test_server::HOST_KEY_A)
            .expect("host key a")
            .public_key()
            .clone();
        learn_known_hosts_path("127.0.0.1", server.port, &other_key, &client.known_hosts)
            .expect("seed known_hosts");

        let error = expect_error(connect_request(&client, server.port), &client).await;

        assert!(
            error.starts_with(&format!("{HOST_KEY_CHANGED_CODE}:")),
            "expected a host-key-change report, got {error}"
        );
        let payload = error
            .split_once(':')
            .map(|(_, json)| json)
            .expect("payload follows the code");
        let change: HostKeyChange = serde_json::from_str(payload).expect("payload is JSON");
        assert_eq!(change.host, "127.0.0.1");
        assert_eq!(change.port, server.port);
        // Both halves are needed for the warning to mean anything, and they
        // must differ or there was nothing to warn about.
        assert_eq!(
            change.known_fingerprint.as_deref(),
            Some(super::fingerprint_of(&other_key).as_str())
        );
        assert_ne!(
            change.known_fingerprint.as_deref(),
            Some(change.presented_fingerprint.as_str())
        );

        // Fails closed: the presented key is never written over the trusted
        // one, so the next attempt reports the same mismatch rather than
        // quietly succeeding.
        assert_eq!(
            super::stored_host_fingerprint("127.0.0.1", server.port, &client.known_hosts)
                .as_deref(),
            Some(super::fingerprint_of(&other_key).as_str())
        );
    }

    #[tokio::test]
    async fn a_local_forward_carries_bytes_to_the_far_side() {
        let server = test_server::start(test_server::HOST_KEY_A, false).await;
        let echo_port = test_server::start_echo().await;
        let client = test_client();

        let mut request = connect_request(&client, server.port);
        request.local_forwards = vec![LocalForward {
            id: "lfwd-1".into(),
            // Port 0 lets the OS choose, but the rule needs a fixed port to
            // dial, so bind an ephemeral one first and reuse the number.
            local_port: reserve_port().await,
            remote_host: "127.0.0.1".into(),
            remote_port: echo_port,
            enabled: true,
        }];
        let local_port = request.local_forwards[0].local_port;

        let spawned = expect_session(request, &client).await;
        wait_for(&spawned.process, |rules| {
            rules[0].state == ForwardRunState::Listening
        })
        .await;

        let mut socket = TcpStream::connect(("127.0.0.1", local_port))
            .await
            .expect("the forward is listening");
        socket
            .write_all(b"through-the-tunnel")
            .await
            .expect("write");
        let mut buffer = [0u8; 18];
        socket.read_exact(&mut buffer).await.expect("echo returns");
        assert_eq!(&buffer, b"through-the-tunnel");

        let status = &spawned.process.forward_status()[0];
        assert_eq!(status.direction, ForwardDirection::Local);
        assert!(status.enabled);
        assert_eq!(
            status.summary,
            format!("127.0.0.1:{local_port} → 127.0.0.1:{echo_port}")
        );
    }

    #[tokio::test]
    async fn a_remote_forward_dials_the_local_destination_when_the_server_knocks() {
        let echo_port = test_server::start_echo().await;
        let server = test_server::start(test_server::HOST_KEY_A, true).await;
        let client = test_client();

        let mut request = connect_request(&client, server.port);
        request.remote_forwards = vec![RemoteForward {
            id: "rfwd-1".into(),
            remote_port: 9_000,
            local_host: "127.0.0.1".into(),
            local_port: echo_port,
            enabled: true,
        }];

        let spawned = expect_session(request, &client).await;
        // The server accepts the forward and immediately opens one inbound
        // channel; the client must dial the echo server and relay, which is
        // what moves the rule off `starting`.
        let status = wait_for(&spawned.process, |rules| {
            rules[0].state == ForwardRunState::Listening
        })
        .await;
        assert_eq!(status[0].direction, ForwardDirection::Remote);
        assert_eq!(
            status[0].summary,
            format!("remote 127.0.0.1:9000 → 127.0.0.1:{echo_port}")
        );
    }

    #[tokio::test]
    async fn an_unclaimed_inbound_channel_is_refused_rather_than_dialled() {
        // The server opens a `forwarded-tcpip` on a port no rule claims. The
        // client must not connect anything anywhere; it should simply refuse.
        let server = test_server::start(test_server::HOST_KEY_A, true).await;
        let client = test_client();
        let echo_port = test_server::start_echo().await;

        let mut request = connect_request(&client, server.port);
        request.remote_forwards = vec![RemoteForward {
            id: "rfwd-1".into(),
            remote_port: 9_000,
            local_host: "127.0.0.1".into(),
            local_port: echo_port,
            enabled: true,
        }];
        let spawned = expect_session(request, &client).await;
        wait_for(&spawned.process, |rules| {
            rules[0].state == ForwardRunState::Listening
        })
        .await;

        // Switching the rule off revokes the port's authorization, so a later
        // channel on it has nowhere legitimate to land.
        spawned
            .process
            .set_forward_enabled("rfwd-1", false)
            .expect("known rule");
        let status = wait_for(&spawned.process, |rules| !rules[0].enabled).await;
        assert_eq!(status[0].state, ForwardRunState::Stopped);
    }

    #[tokio::test]
    async fn a_port_that_cannot_be_bound_reports_why_instead_of_failing_the_session() {
        let server = test_server::start(test_server::HOST_KEY_A, false).await;
        let client = test_client();

        // Hold the port for the duration of the test so the bind genuinely fails.
        let blocker = TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("blocker binds");
        let taken = blocker.local_addr().expect("addr").port();

        let mut request = connect_request(&client, server.port);
        request.local_forwards = vec![LocalForward {
            id: "lfwd-1".into(),
            local_port: taken,
            remote_host: "127.0.0.1".into(),
            remote_port: 80,
            enabled: true,
        }];

        // The shell still comes up: one unusable tunnel is not a reason to
        // refuse the terminal the user actually asked for.
        let spawned = expect_session(request, &client).await;
        assert!(spawned.process.is_alive());
        let status = wait_for(&spawned.process, |rules| {
            rules[0].state == ForwardRunState::Failed
        })
        .await;
        assert!(
            status[0]
                .error
                .as_deref()
                .is_some_and(|reason| reason.contains(&taken.to_string())),
            "the failure should name the port: {:?}",
            status[0].error
        );
        drop(blocker);
    }

    #[tokio::test]
    async fn a_forward_can_be_stopped_and_started_on_a_live_session() {
        let server = test_server::start(test_server::HOST_KEY_A, false).await;
        let echo_port = test_server::start_echo().await;
        let client = test_client();

        let local_port = reserve_port().await;
        let mut request = connect_request(&client, server.port);
        request.local_forwards = vec![LocalForward {
            id: "lfwd-1".into(),
            local_port,
            remote_host: "127.0.0.1".into(),
            remote_port: echo_port,
            enabled: true,
        }];
        let spawned = expect_session(request, &client).await;
        wait_for(&spawned.process, |rules| {
            rules[0].state == ForwardRunState::Listening
        })
        .await;

        spawned
            .process
            .set_forward_enabled("lfwd-1", false)
            .expect("known rule");
        wait_for(&spawned.process, |rules| {
            rules[0].state == ForwardRunState::Stopped
        })
        .await;
        // Stopping releases the socket, which is the observable difference
        // between "off" and "on but idle". The release is asynchronous —
        // `set_forward_enabled` records intent and the supervisor acts on it —
        // so this waits for it rather than assuming the state flip was the
        // socket closing.
        assert!(
            rebind_eventually_succeeds(local_port).await,
            "the listener should have been released"
        );

        spawned
            .process
            .set_forward_enabled("lfwd-1", true)
            .expect("known rule");
        wait_for(&spawned.process, |rules| {
            rules[0].state == ForwardRunState::Listening
        })
        .await;

        assert!(spawned
            .process
            .set_forward_enabled("nope", true)
            .unwrap_err()
            .contains("nope"));
    }

    #[tokio::test]
    async fn a_two_hop_jump_chain_reaches_the_innermost_server() {
        // Each hop is a full SSH server; the middle one carries the next
        // handshake inside a `direct-tcpip` channel.
        let outer = test_server::start(test_server::HOST_KEY_A, false).await;
        let inner = test_server::start(test_server::HOST_KEY_B, false).await;
        let client = test_client();

        let mut request = connect_request(&client, inner.port);
        request.jump_chain = vec![SshJumpHop {
            host: "127.0.0.1".into(),
            port: outer.port,
            username: "bastion".into(),
            auth_method: SshAuthMethod::PrivateKey,
            credential_ref: None,
            private_key_path: Some(client.key_path.clone()),
        }];

        let spawned = expect_session(request, &client).await;
        assert!(spawned.process.is_alive());
        // Both hops were TOFU-learned in their own right, under their own
        // host:port identity.
        let recorded = fs::read_to_string(&client.known_hosts).expect("known_hosts");
        assert!(
            recorded.contains(&format!("127.0.0.1]:{}", outer.port)),
            "{recorded}"
        );
        assert!(
            recorded.contains(&format!("127.0.0.1]:{}", inner.port)),
            "{recorded}"
        );
    }

    #[tokio::test]
    async fn a_jump_chain_names_the_hop_it_could_not_reach() {
        let client = test_client();
        let unreachable = reserve_port().await;
        let mut request = connect_request(&client, 22);
        request.jump_chain = vec![SshJumpHop {
            host: "127.0.0.1".into(),
            port: unreachable,
            username: "bastion".into(),
            auth_method: SshAuthMethod::PrivateKey,
            credential_ref: None,
            private_key_path: Some(client.key_path.clone()),
        }];

        let error = expect_error(request, &client).await;
        assert!(
            error.contains(&unreachable.to_string()),
            "the failure should name the hop that failed: {error}"
        );
    }

    /// Whether `port` becomes bindable again within a bounded wait.
    async fn rebind_eventually_succeeds(port: u16) -> bool {
        for _ in 0..200 {
            if TcpListener::bind(("127.0.0.1", port)).await.is_ok() {
                return true;
            }
            tokio::time::sleep(StdDuration::from_millis(25)).await;
        }
        false
    }

    /// Bind an ephemeral port, note the number, and release it.
    ///
    /// A forwarding rule needs a concrete port to dial, and this keeps
    /// concurrently running tests off each other's numbers far better than a
    /// hardcoded constant would.
    async fn reserve_port() -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.expect("reserve");
        listener.local_addr().expect("addr").port()
    }

    #[test]
    fn remote_shell_probe_accepts_only_supported_interactive_shells() {
        assert_eq!(
            classify_remote_shell(b"noise\nCOGNIA_SHELL=/bin/bash\n"),
            Some(ShellKind::Bash)
        );
        assert_eq!(
            classify_remote_shell(b"COGNIA_SHELL=-zsh\n"),
            Some(ShellKind::Zsh)
        );
        assert_eq!(
            classify_remote_shell(b"COGNIA_SHELL=/usr/bin/fish\n"),
            Some(ShellKind::Fish)
        );
        assert_eq!(classify_remote_shell(b"COGNIA_SHELL=/bin/tcsh\n"), None);
    }

    #[test]
    fn ssh_integration_is_nonce_bound_and_never_interpolates_unknown_shells() {
        let nonce = "0123456789abcdef";
        for shell in [ShellKind::Bash, ShellKind::Zsh, ShellKind::Fish] {
            let command = ssh_integration_command(shell, nonce).expect("supported shell");
            assert!(command.contains(nonce));
            assert!(command.contains("633"));
            assert!(command.ends_with('\r'));
        }
        assert!(ssh_integration_command(ShellKind::Pwsh, nonce).is_none());
        assert!(ssh_integration_command(ShellKind::Unknown, nonce).is_none());
        assert!(ssh_integration_command(ShellKind::Bash, "unsafe';command").is_none());
    }

    // ---- Connection liveness -------------------------------------------

    /// The shipped policy's shape (heartbeat well inside the inactivity
    /// window) scaled to milliseconds, so the real dial path can be driven
    /// through several windows in well under a second each.
    const FAST_LINK: super::LinkPolicy = super::LinkPolicy {
        inactivity_timeout: StdDuration::from_millis(400),
        heartbeat_interval: StdDuration::from_millis(100),
    };

    /// No heartbeat within the test's lifetime: what the policy was before.
    const NO_HEARTBEAT_LINK: super::LinkPolicy = super::LinkPolicy {
        inactivity_timeout: StdDuration::from_millis(400),
        heartbeat_interval: StdDuration::from_secs(3600),
    };

    async fn dial_with(
        policy: super::LinkPolicy,
        request: SshSpawnRequest,
        client: &TestClient,
    ) -> Result<super::DialedSsh, String> {
        let credentials = super::load_all_credentials(&request)?;
        super::dial_authenticated(&request, &credentials, &client.known_hosts, None, policy).await
    }

    async fn expect_dialed(
        policy: super::LinkPolicy,
        request: SshSpawnRequest,
        client: &TestClient,
    ) -> super::DialedSsh {
        match dial_with(policy, request, client).await {
            Ok(dialed) => dialed,
            Err(error) => panic!("dial should have succeeded: {error}"),
        }
    }

    #[test]
    fn the_shipped_link_policy_heartbeats_well_inside_the_inactivity_window() {
        let policy = super::LinkPolicy::STANDARD;
        let config = policy.client_config();
        assert_eq!(config.inactivity_timeout, Some(policy.inactivity_timeout));
        // russh's built-in keepalive busy-spins before authentication and
        // defeats the inactivity bound (see `LinkPolicy::client_config`), so
        // liveness must come from `spawn_heartbeat`, never from this field.
        assert_eq!(config.keepalive_interval, None);
        assert!(policy.heartbeat_interval > StdDuration::ZERO);
        // A full interval of round-trip slack between a ping and the timer.
        assert!(policy.heartbeat_interval * 2 <= policy.inactivity_timeout);
        assert!(FAST_LINK.heartbeat_interval * 2 <= FAST_LINK.inactivity_timeout);
    }

    #[tokio::test]
    async fn an_idle_session_outlives_the_inactivity_window_only_while_heartbeating() {
        let server = test_server::start(test_server::HOST_KEY_A, false).await;
        let client = test_client();

        let kept = expect_dialed(FAST_LINK, connect_request(&client, server.port), &client).await;
        let unkept = expect_dialed(
            NO_HEARTBEAT_LINK,
            connect_request(&client, server.port),
            &client,
        )
        .await;
        tokio::time::sleep(FAST_LINK.inactivity_timeout * 4).await;

        assert!(
            !kept.handle.is_closed(),
            "a heartbeating idle session must survive several inactivity windows"
        );
        // The control: the same idle connection without a heartbeat is
        // dropped, so the assertion above is not vacuous.
        assert!(unkept.handle.is_closed());
    }

    #[tokio::test]
    async fn every_jump_hop_is_kept_alive_while_idle() {
        let outer = test_server::start(test_server::HOST_KEY_A, false).await;
        let inner = test_server::start(test_server::HOST_KEY_B, false).await;
        let client = test_client();
        let mut request = connect_request(&client, inner.port);
        request.jump_chain = vec![SshJumpHop {
            host: "127.0.0.1".into(),
            port: outer.port,
            username: "bastion".into(),
            auth_method: SshAuthMethod::PrivateKey,
            credential_ref: None,
            private_key_path: Some(client.key_path.clone()),
        }];

        let dialed = expect_dialed(FAST_LINK, request, &client).await;
        tokio::time::sleep(FAST_LINK.inactivity_timeout * 4).await;

        assert!(!dialed.handle.is_closed());
        assert_eq!(dialed.jump_handles.len(), 1);
        assert!(dialed.jump_handles.iter().all(|hop| !hop.is_closed()));
    }

    #[tokio::test]
    async fn a_peer_that_stops_answering_is_still_dropped_while_heartbeating() {
        let server = test_server::start(test_server::HOST_KEY_A, false).await;
        let (relay_port, frozen) = test_server::start_freezable_relay(server.port).await;
        let client = test_client();

        let dialed = expect_dialed(FAST_LINK, connect_request(&client, relay_port), &client).await;
        tokio::time::sleep(FAST_LINK.inactivity_timeout * 2).await;
        assert!(!dialed.handle.is_closed(), "alive before the peer vanishes");

        frozen.store(true, std::sync::atomic::Ordering::SeqCst);
        // Expected after about one heartbeat interval plus one inactivity
        // window; the bound is generous so a loaded CI runner does not flake.
        let mut closed = false;
        for _ in 0..80 {
            if dialed.handle.is_closed() {
                closed = true;
                break;
            }
            tokio::time::sleep(StdDuration::from_millis(50)).await;
        }
        assert!(
            closed,
            "the heartbeat must not keep a silent peer's connection open"
        );
    }

    #[tokio::test]
    async fn a_handshake_that_stalls_before_authentication_is_abandoned() {
        let tarpit = test_server::start_tarpit().await;
        let client = test_client();

        // With russh's own keepalive configured this dial never returns (and
        // spins a core): the inactivity bound must hold before authentication.
        let outcome = tokio::time::timeout(
            StdDuration::from_secs(5),
            dial_with(FAST_LINK, connect_request(&client, tarpit), &client),
        )
        .await
        .expect("a stalled handshake must end within the inactivity window");
        match outcome {
            Ok(_) => panic!("a server that never completes key exchange cannot be dialled"),
            Err(error) => assert!(error.contains("failed"), "{error}"),
        }
    }

    #[tokio::test]
    async fn reconnect_barriers_discard_queued_writes_and_coalesce_resize() {
        let (tx, mut rx) = mpsc::channel(16);
        let mut pending = VecDeque::from([
            SessionCommand::Write(b"rm -rf stale\n".to_vec()),
            SessionCommand::Resize { rows: 24, cols: 80 },
        ]);
        tx.send(SessionCommand::Write(b"queued\n".to_vec()))
            .await
            .unwrap();
        tx.send(SessionCommand::Resize {
            rows: 40,
            cols: 120,
        })
        .await
        .unwrap();

        let (killed, dropped) = discard_queued_writes(&mut rx, &mut pending);
        assert!(!killed);
        assert!(dropped, "pre-disconnect writes must be reported as dropped");
        assert_eq!(pending.len(), 1);
        assert!(matches!(
            pending.front(),
            Some(SessionCommand::Resize {
                rows: 40,
                cols: 120
            })
        ));

        let wait_sender = tx.clone();
        tokio::spawn(async move {
            let _ = wait_sender
                .send(SessionCommand::Write(b"during-backoff\n".to_vec()))
                .await;
            let _ = wait_sender
                .send(SessionCommand::Resize {
                    rows: 52,
                    cols: 160,
                })
                .await;
        });

        let kill_flag = super::AtomicBool::new(false);
        let kill_notify = super::Notify::new();
        let (killed_in_wait, dropped_in_wait) = wait_before_reconnect(
            StdDuration::from_millis(40),
            &mut rx,
            &mut pending,
            &kill_flag,
            &kill_notify,
        )
        .await;
        assert!(!killed_in_wait);
        assert!(
            dropped_in_wait,
            "writes typed during reconnect backoff must not survive into the new shell"
        );
        assert_eq!(pending.len(), 1);
        assert!(matches!(
            pending.front(),
            Some(SessionCommand::Resize {
                rows: 52,
                cols: 160
            })
        ));
    }

    #[tokio::test]
    async fn out_of_band_kill_interrupts_reconnect_immediately_even_when_command_queue_is_full() {
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        // Fill the command queue so `command_tx.try_send(Kill)` fails with Full.
        tx.try_send(SessionCommand::Write(b"blocked".to_vec()))
            .unwrap();
        let (flow_tx, _flow_rx) = tokio::sync::watch::channel(false);
        let alive = Arc::new(super::AtomicBool::new(true));
        let kill_flag = Arc::new(super::AtomicBool::new(false));
        let kill_notify = Arc::new(super::Notify::new());
        let session = SshTerminalSession {
            transport: super::SshSessionTransport::Russh {
                command_tx: tx,
                flow_tx,
                alive: Arc::clone(&alive),
                kill_flag: Arc::clone(&kill_flag),
                kill_notify: Arc::clone(&kill_notify),
                replay: Arc::new(ReplayBuffer::new()),
            },
            forwards: Arc::new(super::ForwardRegistry::new(&[], &[])),
        };

        let mut pending = VecDeque::new();
        let flag_for_wait = Arc::clone(&kill_flag);
        let notify_for_wait = Arc::clone(&kill_notify);
        let started = std::time::Instant::now();
        let waiter = tokio::spawn(async move {
            wait_before_reconnect(
                StdDuration::from_secs(30),
                &mut rx,
                &mut pending,
                &flag_for_wait,
                &notify_for_wait,
            )
            .await
        });

        tokio::time::sleep(StdDuration::from_millis(15)).await;
        session
            .kill()
            .expect("kill must succeed even when command_tx is full");

        let (killed, _) = tokio::time::timeout(StdDuration::from_millis(250), waiter)
            .await
            .expect("kill must wake reconnect wait immediately")
            .unwrap();
        assert!(killed);
        assert!(started.elapsed() < StdDuration::from_secs(1));
    }
}
