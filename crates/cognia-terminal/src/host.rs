//! Durable, transport-neutral terminal session ownership.
//!
//! `TerminalHost` is intentionally independent of Tauri, WebSocket, and
//! WebRTC. Adapters authenticate a client, open a bounded host connection,
//! and translate [`HostEvent`] values to the shared terminal protocol. PTY reader
//! threads never wait for a viewer: a full attachment queue is disconnected
//! and can resume from the bounded replay ring later.

use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::sync::{mpsc, watch};
use uuid::Uuid;

use crate::osc633::IntegrationEvent;
use crate::protocol::TerminalErrorCode;
use crate::replay::{ReplayBounds, ReplayBuffer, ReplayGap};
use crate::session::{
    detached_desk_channel, spawn_session_with_identity, EventSink, PathInjection, PtySession,
    SessionOrigin, SpawnRequest, TerminalEvent,
};
use crate::sftp::{SftpCall, SftpEntry, SftpError, SftpRegistry, SftpSessionInfo};
use crate::ssh::{spawn_hosted_ssh_with_updates, SshSpawnRequest};
use crate::ssh_forward::ForwardStatus;

pub const DEFAULT_MAX_SESSIONS: usize = 32;
pub const DEFAULT_MAX_REMOTE_SESSIONS_PER_DEVICE: usize = 8;
pub const DEFAULT_REPLAY_BYTES_PER_SESSION: usize = 8 * 1024 * 1024;
pub const DEFAULT_TOTAL_REPLAY_BYTES: usize = 128 * 1024 * 1024;
pub const DEFAULT_CONTROLLER_GRACE_MS: u64 = 10_000;
pub const RECENT_COMMAND_LIMIT: usize = 50;
const DEFAULT_ATTACHMENT_QUEUE: usize = 256;
const AUDIT_EVENT_LIMIT: usize = 10_000;
const AUDIT_RETENTION: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const SHELL_INTEGRATION_READY_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalHostConfig {
    pub max_sessions: usize,
    pub max_remote_sessions_per_device: usize,
    pub replay_bytes_per_session: usize,
    pub total_replay_bytes: usize,
    pub controller_grace_ms: u64,
}

impl Default for TerminalHostConfig {
    fn default() -> Self {
        Self {
            max_sessions: DEFAULT_MAX_SESSIONS,
            max_remote_sessions_per_device: DEFAULT_MAX_REMOTE_SESSIONS_PER_DEVICE,
            replay_bytes_per_session: DEFAULT_REPLAY_BYTES_PER_SESSION,
            total_replay_bytes: DEFAULT_TOTAL_REPLAY_BYTES,
            controller_grace_ms: DEFAULT_CONTROLLER_GRACE_MS,
        }
    }
}

impl TerminalHostConfig {
    pub fn validate(&self) -> Result<(), HostError> {
        if self.max_sessions == 0 || self.max_sessions > 256 {
            return Err(HostError::InvalidRequest(
                "maxSessions must be between 1 and 256".into(),
            ));
        }
        if self.max_remote_sessions_per_device == 0
            || self.max_remote_sessions_per_device > self.max_sessions
        {
            return Err(HostError::InvalidRequest(
                "maxRemoteSessionsPerDevice must be between 1 and maxSessions".into(),
            ));
        }
        if !(64 * 1024..=64 * 1024 * 1024).contains(&self.replay_bytes_per_session) {
            return Err(HostError::InvalidRequest(
                "replayBytesPerSession must be between 64 KiB and 64 MiB".into(),
            ));
        }
        if self.total_replay_bytes < self.replay_bytes_per_session
            || self.total_replay_bytes > 1024 * 1024 * 1024
        {
            return Err(HostError::InvalidRequest(
                "totalReplayBytes must be at least one session budget and at most 1 GiB".into(),
            ));
        }
        if !(1_000..=60_000).contains(&self.controller_grace_ms) {
            return Err(HostError::InvalidRequest(
                "controllerGraceMs must be between 1000 and 60000".into(),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientIdentity {
    pub client_id: String,
    pub device_id: Option<String>,
    pub local: bool,
    pub allow_remote_terminal: bool,
    /// Set only in the authenticated owner-socket handshake by the native proxy.
    pub workspace_env_bridge: bool,
}

impl ClientIdentity {
    pub fn local(client_id: impl Into<String>) -> Self {
        Self {
            client_id: client_id.into(),
            device_id: None,
            local: true,
            allow_remote_terminal: true,
            workspace_env_bridge: false,
        }
    }

    pub fn remote(
        client_id: impl Into<String>,
        device_id: impl Into<String>,
        allow_remote_terminal: bool,
    ) -> Self {
        Self {
            client_id: client_id.into(),
            device_id: Some(device_id.into()),
            local: false,
            allow_remote_terminal,
            workspace_env_bridge: false,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SessionKind {
    LocalPty,
    Ssh,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IntegrationCapabilities {
    pub osc633: bool,
    pub command_status: bool,
    pub cwd_tracking: bool,
    pub degraded_reason: Option<String>,
}

impl IntegrationCapabilities {
    /// `configured` describes the applied setup, never the request toggle.
    pub fn local_pty(configured: bool) -> Self {
        Self {
            osc633: configured,
            command_status: configured,
            cwd_tracking: configured,
            degraded_reason: None,
        }
    }

    pub(crate) fn from_local_setup(
        kind: crate::integration::ShellKind,
        requested: bool,
        setup: &std::io::Result<crate::integration::IntegrationSetup>,
    ) -> Self {
        use crate::integration::ShellKind;
        if !requested {
            return Self::local_pty(false);
        }
        let reason = if matches!(kind, ShellKind::Unknown | ShellKind::Cmd) {
            format!("shell_integration_unsupported:{kind:?}").to_ascii_lowercase()
        } else {
            match setup {
                // Encoding-only setup (PowerShell/cmd) is nonempty too; the
                // nonce env is installed only with the actual OSC 633 hooks.
                Ok(setup) if setup.env_overrides.contains_key("COGNIA_TERM_NONCE") => {
                    return Self::local_pty(true);
                }
                Ok(_) => "shell_integration_setup_failed:script_missing".into(),
                Err(error) => format!("shell_integration_setup_failed:{:?}", error.kind())
                    .to_ascii_lowercase(),
            }
        };
        Self {
            degraded_reason: Some(reason),
            ..Self::local_pty(false)
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostReplayBounds {
    pub first_sequence: u64,
    pub last_sequence: u64,
    pub retained_bytes: usize,
    pub truncated: bool,
}

impl From<ReplayBounds> for HostReplayBounds {
    fn from(value: ReplayBounds) -> Self {
        Self {
            first_sequence: value.first_seq,
            last_sequence: value.last_seq,
            retained_bytes: value.retained_bytes,
            truncated: value.truncated,
        }
    }
}

/// One attached client of a session, as seen by every other attachment — the
/// roster behind terminal session sharing (ADR-0133). `role` mirrors the
/// controller lease: exactly one attachment may be `controller`; the rest are
/// read-only `viewer`s (the host enforces this via `NotController`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionParticipant {
    pub client_id: String,
    /// Paired device id for remote clients (`companion:<deviceId>`); `None` for
    /// the local desktop.
    pub device_id: Option<String>,
    pub local: bool,
    pub role: ParticipantRole,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ParticipantRole {
    Controller,
    Viewer,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostSessionInfo {
    pub id: String,
    pub host_id: String,
    pub kind: SessionKind,
    pub profile_id: String,
    pub project_id: Option<String>,
    pub extension_id: Option<String>,
    pub origin: SessionOrigin,
    pub shell: String,
    /// OS process id of a local PTY's child, captured at spawn (VS Code
    /// extensions read it as `Terminal.processId`). Absent for SSH sessions
    /// and from hosts that predate it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process_id: Option<u32>,
    pub created_at: u64,
    pub last_activity_at: u64,
    pub current_controller: Option<String>,
    pub attached_clients: usize,
    /// Every attached client with its lease role. Additive: older clients
    /// ignore it, newer ones render the participant list from it.
    #[serde(default)]
    pub participants: Vec<SessionParticipant>,
    pub alive: bool,
    pub sandboxed: bool,
    pub integration_capabilities: IntegrationCapabilities,
    /// True once at least one nonce-valid OSC 633 integration event has been
    /// observed on the current shell generation.
    #[serde(default)]
    pub integration_ready: bool,
    /// Incremented whenever the backing shell process is replaced in place
    /// (for example on SSH reconnect — A28).
    #[serde(default)]
    pub shell_generation: u64,
    pub replay: HostReplayBounds,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_host_key_status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssh_host_key_fingerprint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum HostEvent {
    SessionSnapshot {
        session: Box<HostSessionInfo>,
    },
    Output {
        session_id: String,
        sequence: u64,
        bytes: Vec<u8>,
    },
    Integration {
        session_id: String,
        sequence: u64,
        event: IntegrationEvent,
    },
    ControllerChanged {
        session_id: String,
        controller: Option<String>,
    },

    ReplayGap {
        session_id: String,
        requested_after: u64,
        first_available: u64,
        last_available: u64,
    },
    Exit {
        session_id: String,
        sequence: u64,
        code: Option<u32>,
    },
    Error {
        code: TerminalErrorCode,
        message: String,
        session_id: Option<String>,
    },
    /// Transport health for one session. Currently reports flow-control
    /// transitions so *other* attached clients learn why output stalled
    /// instead of assuming the session hung.
    TransportState {
        session_id: String,
        state: HostTransportState,
        message: Option<String>,
    },
}

/// Coarse transport health, carried by [`HostEvent::TransportState`].
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum HostTransportState {
    Online,
    FlowPaused,
    Reconnecting,
    Offline,
}

/// How long a flow pause may stand before the host releases it on its own.
///
/// The backstop for "connected but wedged" — a backgrounded phone, a hung JS
/// main thread. Without it a client that pauses and then stops running would
/// park someone's PTY indefinitely.
pub const FLOW_PAUSE_MAX: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AuditKind {
    SessionSpawned,
    SessionAttached,
    SessionDetached,
    SessionTerminated,
    SessionExited,
    ControllerTaken {
        previous: Option<String>,
    },
    ControllerReleased,
    DeviceRevoked,
    AttachmentOverflow,
    /// A file-transfer connection was opened to a synchronized SSH profile
    /// (ADR-0162). Recorded on the first operation of a pooled session rather
    /// than on every one: a 100 MB download is thousands of chunk reads, and
    /// a row per chunk would push every other event out of the ring.
    SftpConnected {
        host: String,
        username: String,
    },
    /// A remote file or directory was created, renamed, removed or written.
    ///
    /// Reads are deliberately not here, for the reason above. What a device
    /// read is answered by the live session list, which names the profile and
    /// moves its `lastUsedAt`; what a device CHANGED is answered here, because
    /// it is not recoverable from any later observation.
    SftpMutated {
        operation: String,
        path: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostAuditEvent {
    pub timestamp: u64,
    pub session_id: String,
    pub client_id: Option<String>,
    pub device_id: Option<String>,
    pub event: AuditKind,
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum HostError {
    #[error("client is not the terminal controller")]
    NotController,
    #[error("remote terminal permission denied")]
    PermissionDenied,
    #[error(
        "terminal replay gap: requested after {requested_after}, first available {first_available}"
    )]
    ReplayGap {
        requested_after: u64,
        first_available: u64,
        last_available: u64,
    },
    #[error("terminal resource limit reached: {0}")]
    ResourceLimit(String),
    #[error("terminal session not found")]
    SessionNotFound,
    #[error("terminal client connection not found")]
    ConnectionNotFound,
    #[error("invalid terminal request: {0}")]
    InvalidRequest(String),
    #[error("terminal process error: {0}")]
    Process(String),
}

impl HostError {
    pub fn code(&self) -> TerminalErrorCode {
        match self {
            Self::NotController => TerminalErrorCode::NotController,
            Self::PermissionDenied => TerminalErrorCode::PermissionDenied,
            Self::ReplayGap { .. } => TerminalErrorCode::ReplayGap,
            Self::ResourceLimit(_) => TerminalErrorCode::ResourceLimit,
            Self::SessionNotFound => TerminalErrorCode::SessionNotFound,
            Self::ConnectionNotFound | Self::InvalidRequest(_) | Self::Process(_) => {
                TerminalErrorCode::InvalidRequest
            }
        }
    }
}

pub trait HostedTerminalProcess: Send + Sync {
    fn write(&self, bytes: &[u8]) -> Result<(), String>;
    fn resize(&self, rows: u16, cols: u16) -> Result<(), String>;
    fn kill(&self) -> Result<(), String>;
    /// Wait up to `timeout` for the process to actually exit after kill (C09).
    fn wait_for_exit(&self, timeout: Duration) -> bool {
        let started = Instant::now();
        while self.is_alive() {
            if started.elapsed() >= timeout {
                return false;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        true
    }
    fn is_alive(&self) -> bool;
    fn replay(&self) -> Arc<ReplayBuffer>;
    /// Park or resume the producer. Implementations that cannot actually stop
    /// their source say so by returning `Err`, which the host surfaces rather
    /// than pretending the pause took.
    fn set_flow_paused(&self, paused: bool) -> Result<(), String>;

    /// OS process id of what runs in the session, when that is a process on
    /// this machine. `None` otherwise: an SSH session's shell runs on the
    /// remote machine.
    fn process_id(&self) -> Option<u32> {
        None
    }

    /// Live state of this session's SSH port forwards.
    ///
    /// Empty for anything that cannot forward — a local PTY has no tunnels, and
    /// an SSH session configured without rules has none either, which is the
    /// same answer from the caller's point of view.
    fn forward_status(&self) -> Vec<ForwardStatus> {
        Vec::new()
    }

    /// Start or stop one forward on a running session.
    fn set_forward_enabled(&self, _id: &str, _enabled: bool) -> Result<(), String> {
        Err("this session does not support port forwarding".into())
    }
}

impl HostedTerminalProcess for PtySession {
    fn write(&self, bytes: &[u8]) -> Result<(), String> {
        self.write(bytes).map_err(|error| error.to_string())
    }

    fn resize(&self, rows: u16, cols: u16) -> Result<(), String> {
        self.resize(rows, cols).map_err(|error| error.to_string())
    }

    fn kill(&self) -> Result<(), String> {
        self.kill().map_err(|error| error.to_string())
    }

    fn wait_for_exit(&self, timeout: Duration) -> bool {
        PtySession::wait_for_exit(self, timeout)
    }

    fn set_flow_paused(&self, paused: bool) -> Result<(), String> {
        PtySession::set_flow_paused(self, paused);
        Ok(())
    }

    fn is_alive(&self) -> bool {
        self.is_alive()
    }

    fn replay(&self) -> Arc<ReplayBuffer> {
        self.replay()
    }

    fn process_id(&self) -> Option<u32> {
        self.pid()
    }
}

struct ClientRecord {
    identity: ClientIdentity,
    sender: mpsc::Sender<HostEvent>,
}

struct ControllerLease {
    connection_id: Uuid,
    client_id: String,
    disconnected_at: Option<Instant>,
}

struct HostedSession {
    process: Arc<dyn HostedTerminalProcess>,
    kind: SessionKind,
    profile_id: String,
    project_id: Option<String>,
    extension_id: Option<String>,
    shell: String,
    created_at: u64,
    last_activity_at: u64,
    created_by_device: Option<String>,
    sandboxed: bool,
    capabilities: IntegrationCapabilities,
    integration_readiness: Option<IntegrationReadiness>,
    /// True once at least one nonce-valid OSC 633 event has been observed on
    /// the current shell generation. Never flips to true merely because
    /// `integration_readiness` is cleared on exit.
    integration_observed: bool,
    shell_generation: u64,
    ssh_host_key_status: Option<String>,
    ssh_host_key_fingerprint: Option<String>,
    /// Attached connections mapped to the static `replayed_up_to` watermark
    /// established by `attach()` (C03: strict replay-to-live fence without
    /// dropping out-of-order live events such as `Data` vs `Exit`).
    attachments: HashMap<Uuid, u64>,
    controller: Option<ControllerLease>,
    recent_commands: VecDeque<String>,
    capture: CommandCapture,
    /// Connections currently asking for this session to be paused, and when
    /// they asked. Slowest-consumer-wins: the PTY stays parked while ANY
    /// attachment has an outstanding pause. The timestamps back
    /// [`TerminalHost::reap_flow_pauses`], the backstop against a client that
    /// paused and then died without detaching.
    flow_paused_by: HashMap<Uuid, Instant>,
}

struct IntegrationReadiness {
    /// Set by the nonce-valid event sink even before host registration.
    first_event: Arc<OnceLock<Instant>>,
    deadline: Instant,
}

impl IntegrationReadiness {
    fn new(first_event: Arc<OnceLock<Instant>>) -> Self {
        Self {
            first_event,
            deadline: Instant::now() + SHELL_INTEGRATION_READY_TIMEOUT,
        }
    }
}

#[derive(Default)]
struct CommandCapture {
    line: Vec<u8>,
}

impl CommandCapture {
    fn feed(&mut self, bytes: &[u8]) -> Vec<String> {
        let mut commands = Vec::new();
        for &byte in bytes {
            match byte {
                b'\r' | b'\n' => {
                    let command = String::from_utf8_lossy(&self.line).trim().to_string();
                    self.line.clear();
                    if !command.is_empty() {
                        commands.push(command);
                    }
                }
                0x08 | 0x7f => {
                    self.line.pop();
                }
                0x15 => self.line.clear(),
                0x20..=0x7e | 0x80..=0xff if self.line.len() < 64 * 1024 => {
                    self.line.push(byte);
                }
                _ => {}
            }
        }
        commands
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SpawnRequestKey {
    local: bool,
    device_id: Option<String>,
    request_id: String,
}

const MAX_RECENT_SPAWN_REQUESTS: usize = 256;

struct HostState {
    clients: HashMap<Uuid, ClientRecord>,
    sessions: HashMap<String, HostedSession>,
    profiles: HashMap<String, SpawnRequest>,
    ssh_profiles: HashMap<String, SshSpawnRequest>,
    /// Profiles a *paired device* owns, keyed by device id.
    ///
    /// Remote clients cannot send a `SpawnRequest` — [`TerminalHost::spawn_local`]
    /// refuses non-local identities, so a remote spawn names a profile and
    /// nothing else. That left a headless host with only the bootstrap
    /// `default` profile: every configured profile id failed as "unknown
    /// terminal profile", and the shell a browser picked was silently
    /// discarded. Devices can now have their profile set pushed in on their
    /// behalf (see `replace_device_profiles`).
    ///
    /// Kept out of `profiles` on purpose. That map is one shared namespace, and
    /// `replace_synchronized_profiles` *replaces* it — so folding a phone's
    /// profiles into it would erase the desktop user's on every sync. Per
    /// device, replace stays the right verb and cannot reach anyone else.
    device_profiles: HashMap<String, HashMap<String, SpawnRequest>>,
    /// Ephemeral per-launch slots (`__launch:*` / `__adhoc:*`) preserved across
    /// concurrent persistent profile syncs for the same device.
    device_launch_profiles: HashMap<String, HashMap<String, (SpawnRequest, Instant)>>,
    /// Cross-transport idempotency map for `Spawn` retries (T15): when a LAN
    /// WebSocket creates a PTY and drops before its `SessionSnapshot` reply
    /// reaches the client, the WebRTC fallback carrying the same `request_id`
    /// reattaches to that session instead of spawning a duplicate process.
    spawn_requests: HashMap<SpawnRequestKey, String>,
    spawn_request_order: VecDeque<SpawnRequestKey>,
    /// In-flight `Spawn` reservations keyed by `(local, device_id, request_id)`
    /// so concurrent streams carrying the same `request_id` never spawn two
    /// PTYs.
    in_flight_spawns: HashMap<SpawnRequestKey, watch::Receiver<Option<Result<String, HostError>>>>,
    audit: VecDeque<HostAuditEvent>,
}

const EPHEMERAL_LAUNCH_PROFILE_TTL: Duration = Duration::from_secs(5 * 60);
const MAX_EPHEMERAL_LAUNCH_PROFILES_PER_DEVICE: usize = 128;

fn is_ephemeral_launch_profile_id(profile_id: &str) -> bool {
    profile_id == "__adhoc"
        || profile_id.starts_with("__launch:")
        || profile_id.starts_with("__adhoc:")
}

pub enum SpawnReservation {
    Existing(HostSessionInfo),
    Waiter(watch::Receiver<Option<Result<String, HostError>>>),
    Leader(InFlightSpawnGuard),
}

pub struct InFlightSpawnGuard {
    inner: Arc<TerminalHostInner>,
    key: SpawnRequestKey,
    sender: Option<watch::Sender<Option<Result<String, HostError>>>>,
    settled: bool,
}

impl InFlightSpawnGuard {
    pub fn complete_ok(mut self, session_id: &str) {
        self.settled = true;
        {
            let mut state = self.inner.state.lock();
            if !state.spawn_requests.contains_key(&self.key) {
                while state.spawn_request_order.len() >= MAX_RECENT_SPAWN_REQUESTS {
                    if let Some(evicted) = state.spawn_request_order.pop_front() {
                        state.spawn_requests.remove(&evicted);
                    }
                }
                state.spawn_request_order.push_back(self.key.clone());
            }
            state
                .spawn_requests
                .insert(self.key.clone(), session_id.to_owned());
            state.in_flight_spawns.remove(&self.key);
        }
        if let Some(sender) = self.sender.take() {
            let _ = sender.send(Some(Ok(session_id.to_owned())));
        }
    }

    pub fn complete_err(mut self, error: HostError) {
        self.settled = true;
        {
            let mut state = self.inner.state.lock();
            state.in_flight_spawns.remove(&self.key);
        }
        if let Some(sender) = self.sender.take() {
            let _ = sender.send(Some(Err(error)));
        }
    }
}

impl Drop for InFlightSpawnGuard {
    fn drop(&mut self) {
        if self.settled {
            return;
        }
        {
            let mut state = self.inner.state.lock();
            state.in_flight_spawns.remove(&self.key);
        }
        if let Some(sender) = self.sender.take() {
            let _ = sender.send(Some(Err(HostError::Process(
                "spawn cancelled before completion".into(),
            ))));
        }
    }
}

struct TerminalHostInner {
    host_id: String,
    config: Mutex<TerminalHostConfig>,
    /// PATH woven into every local PTY this host spawns.
    ///
    /// Host-owned rather than connection-owned on purpose. Remote spawns
    /// (Companion WebSocket, WebRTC) arrive on connections that never send a
    /// `pathInjection` hello, so per-connection state would leave exactly the
    /// transports the durable host exists to serve with an empty PATH. Sessions
    /// belong to the host, so their PATH does too. Only a *local* client may
    /// write it; see [`TerminalHost::set_path_injection`].
    path: Mutex<PathInjection>,
    attachment_queue: usize,
    state: Mutex<HostState>,
    /// Pooled SFTP connections (ADR-0162).
    ///
    /// Host-owned for the same reason `path` is: the connections outlive the
    /// client that opened them, and a browse from a phone must not have to
    /// re-authenticate a machine this host is already talking to. Keyed on a
    /// configuration fingerprint rather than a profile identifier, so a
    /// profile repointed at another machine cannot be served the old one.
    sftp: SftpRegistry,
}

#[derive(Clone)]
pub struct TerminalHost {
    inner: Arc<TerminalHostInner>,
}

pub struct HostClient {
    pub connection_id: String,
    pub events: mpsc::Receiver<HostEvent>,
    host: Weak<TerminalHostInner>,
    id: Uuid,
}

impl Drop for HostClient {
    fn drop(&mut self) {
        if let Some(host) = self.host.upgrade() {
            disconnect_inner(&host, self.id, Instant::now());
        }
    }
}

impl TerminalHost {
    pub fn new(host_id: impl Into<String>, config: TerminalHostConfig) -> Result<Self, HostError> {
        Self::with_path_injection(host_id, config, PathInjection::default())
    }

    /// Same as [`TerminalHost::new`] but seeds the PATH injection the host
    /// applies before any client has said hello. The service uses this so a
    /// start-at-login host serving a paired phone still resolves the bundled
    /// CLI, even when the desktop app has never run.
    pub fn with_path_injection(
        host_id: impl Into<String>,
        config: TerminalHostConfig,
        path: PathInjection,
    ) -> Result<Self, HostError> {
        config.validate()?;
        Ok(Self::with_attachment_queue(
            host_id,
            config,
            path,
            DEFAULT_ATTACHMENT_QUEUE,
        ))
    }

    fn with_attachment_queue(
        host_id: impl Into<String>,
        config: TerminalHostConfig,
        path: PathInjection,
        attachment_queue: usize,
    ) -> Self {
        Self {
            inner: Arc::new(TerminalHostInner {
                host_id: host_id.into(),
                config: Mutex::new(config),
                path: Mutex::new(path),
                attachment_queue: attachment_queue.max(1),
                state: Mutex::new(HostState {
                    clients: HashMap::new(),
                    sessions: HashMap::new(),
                    profiles: HashMap::new(),
                    ssh_profiles: HashMap::new(),
                    device_profiles: HashMap::new(),
                    device_launch_profiles: HashMap::new(),
                    spawn_requests: HashMap::new(),
                    spawn_request_order: VecDeque::new(),
                    in_flight_spawns: HashMap::new(),
                    audit: VecDeque::new(),
                }),
                sftp: SftpRegistry::new(),
            }),
        }
    }

    pub fn host_id(&self) -> &str {
        &self.inner.host_id
    }

    /// Atomically reserve an in-flight `Spawn` slot for `request_id`, or join
    /// an existing completed / in-flight spawn for the same caller device.
    pub fn reserve_spawn_request(
        &self,
        connection_id: &str,
        request_id: &str,
    ) -> Result<Option<SpawnReservation>, HostError> {
        let trimmed = request_id.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        let connection = parse_connection_id(connection_id)?;
        let identity = self.identity(connection)?;
        let key = SpawnRequestKey {
            local: identity.local,
            device_id: identity.device_id.clone(),
            request_id: trimmed.to_owned(),
        };
        loop {
            let existing_id = {
                let mut state = self.inner.state.lock();
                if let Some(session_id) = state.spawn_requests.get(&key).cloned() {
                    if let Some(session) = state.sessions.get_mut(&session_id) {
                        let should_claim_controller = match session.controller.as_ref() {
                            None => true,
                            Some(controller) => {
                                controller.client_id == identity.client_id
                                    || controller.disconnected_at.is_some()
                            }
                        };
                        if should_claim_controller {
                            session.controller = Some(ControllerLease {
                                connection_id: connection,
                                client_id: identity.client_id.clone(),
                                disconnected_at: None,
                            });
                        }
                        Some(session_id)
                    } else {
                        state.spawn_requests.remove(&key);
                        state
                            .spawn_request_order
                            .retain(|existing| existing != &key);
                        None
                    }
                } else {
                    if let Some(rx) = state.in_flight_spawns.get(&key).cloned() {
                        return Ok(Some(SpawnReservation::Waiter(rx)));
                    }
                    let (tx, rx) = watch::channel(None);
                    state.in_flight_spawns.insert(key.clone(), rx);
                    return Ok(Some(SpawnReservation::Leader(InFlightSpawnGuard {
                        inner: Arc::clone(&self.inner),
                        key,
                        sender: Some(tx),
                        settled: false,
                    })));
                }
            };
            let Some(session_id) = existing_id else {
                // Expired spawn_requests entry was pruned; loop to re-check both
                // `spawn_requests` and `in_flight_spawns` under one lock.
                continue;
            };
            match self.attach(connection_id, &session_id, 0) {
                Ok(info) => return Ok(Some(SpawnReservation::Existing(info))),
                Err(HostError::SessionNotFound) => {
                    let mut state = self.inner.state.lock();
                    if state.spawn_requests.get(&key).map(String::as_str)
                        == Some(session_id.as_str())
                    {
                        state.spawn_requests.remove(&key);
                        state
                            .spawn_request_order
                            .retain(|existing| existing != &key);
                    }
                    continue;
                }
                Err(error) => return Err(error),
            }
        }
    }

    /// Attach a waiter directly to the session id returned by an in-flight
    /// leader without relying on the bounded `spawn_requests` LRU.
    pub fn claim_spawned_session(
        &self,
        connection_id: &str,
        session_id: &str,
    ) -> Result<HostSessionInfo, HostError> {
        let connection = parse_connection_id(connection_id)?;
        let identity = self.identity(connection)?;
        {
            let mut state = self.inner.state.lock();
            let session = state
                .sessions
                .get_mut(session_id)
                .ok_or(HostError::SessionNotFound)?;
            let should_claim_controller = match session.controller.as_ref() {
                None => true,
                Some(controller) => {
                    controller.client_id == identity.client_id
                        || controller.disconnected_at.is_some()
                }
            };
            if should_claim_controller {
                session.controller = Some(ControllerLease {
                    connection_id: connection,
                    client_id: identity.client_id.clone(),
                    disconnected_at: None,
                });
            }
        }
        self.attach(connection_id, session_id, 0)
    }

    /// Reattach to an already-spawned session if this caller previously sent a
    /// `Spawn` with the same `request_id` (for example over LAN WebSocket before
    /// falling back to WebRTC after a lost ACK — T15).
    pub fn claim_existing_spawn_request(
        &self,
        connection_id: &str,
        request_id: &str,
    ) -> Result<Option<HostSessionInfo>, HostError> {
        let trimmed = request_id.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        let connection = parse_connection_id(connection_id)?;
        let identity = self.identity(connection)?;
        let key = SpawnRequestKey {
            local: identity.local,
            device_id: identity.device_id.clone(),
            request_id: trimmed.to_owned(),
        };
        let existing_id = {
            let mut state = self.inner.state.lock();
            let Some(session_id) = state.spawn_requests.get(&key).cloned() else {
                return Ok(None);
            };
            let Some(session) = state.sessions.get_mut(&session_id) else {
                state.spawn_requests.remove(&key);
                return Ok(None);
            };
            // Transfer the controller lease from the abandoned stream of this
            // same client identity even if the old TCP/WS half-close has not
            // completed yet.
            let should_claim_controller = match session.controller.as_ref() {
                None => true,
                Some(controller) => {
                    controller.client_id == identity.client_id
                        || controller.disconnected_at.is_some()
                }
            };
            if should_claim_controller {
                session.controller = Some(ControllerLease {
                    connection_id: connection,
                    client_id: identity.client_id.clone(),
                    disconnected_at: None,
                });
            }
            session_id
        };
        self.attach(connection_id, &existing_id, 0).map(Some)
    }

    /// Record the session created for `request_id` under the caller's device scope.
    pub fn record_spawn_request(
        &self,
        connection_id: &str,
        request_id: &str,
        session_id: &str,
    ) -> Result<(), HostError> {
        let trimmed = request_id.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let connection = parse_connection_id(connection_id)?;
        let identity = self.identity(connection)?;
        let key = SpawnRequestKey {
            local: identity.local,
            device_id: identity.device_id,
            request_id: trimmed.to_owned(),
        };
        let mut state = self.inner.state.lock();
        if !state.spawn_requests.contains_key(&key) {
            while state.spawn_request_order.len() >= MAX_RECENT_SPAWN_REQUESTS {
                if let Some(evicted) = state.spawn_request_order.pop_front() {
                    state.spawn_requests.remove(&evicted);
                }
            }
            state.spawn_request_order.push_back(key.clone());
        }
        state.spawn_requests.insert(key, session_id.to_owned());
        Ok(())
    }

    pub fn update_config(
        &self,
        connection_id: &str,
        config: TerminalHostConfig,
    ) -> Result<(), HostError> {
        config.validate()?;
        let connection = parse_connection_id(connection_id)?;
        if !self.identity(connection)?.local {
            return Err(HostError::PermissionDenied);
        }
        *self.inner.config.lock() = config;
        enforce_global_replay_budget(&self.inner);
        Ok(())
    }

    /// Replace the PATH woven into subsequently spawned local PTYs.
    ///
    /// Local clients only: the directories come from the desktop app's managed
    /// CLI registry, and letting a paired phone rewrite the host's PATH would
    /// let it decide which binaries the desktop user's shells resolve.
    ///
    /// Already-running shells keep their old PATH — a PTY's environment is
    /// fixed at `execve` and rewriting it would mean injecting `export PATH=`
    /// into the user's live shell.
    pub fn set_path_injection(
        &self,
        connection_id: &str,
        path: PathInjection,
    ) -> Result<(), HostError> {
        let connection = parse_connection_id(connection_id)?;
        if !self.identity(connection)?.local {
            return Err(HostError::PermissionDenied);
        }
        *self.inner.path.lock() = path;
        Ok(())
    }

    /// The PATH injection currently applied to new local PTYs.
    pub fn path_injection(&self) -> PathInjection {
        self.inner.path.lock().clone()
    }

    pub fn connect(&self, identity: ClientIdentity) -> Result<HostClient, HostError> {
        if !identity.local && !identity.allow_remote_terminal {
            return Err(HostError::PermissionDenied);
        }
        if identity.client_id.trim().is_empty()
            || (!identity.local && identity.device_id.as_deref().unwrap_or("").is_empty())
        {
            return Err(HostError::InvalidRequest(
                "client and remote device identifiers are required".into(),
            ));
        }
        let id = Uuid::new_v4();
        let (sender, events) = mpsc::channel(self.inner.attachment_queue);
        self.inner
            .state
            .lock()
            .clients
            .insert(id, ClientRecord { identity, sender });
        Ok(HostClient {
            connection_id: id.to_string(),
            events,
            host: Arc::downgrade(&self.inner),
            id,
        })
    }

    pub fn spawn_local(
        &self,
        connection_id: &str,
        profile_id: String,
        request: SpawnRequest,
        script_dir: &Path,
    ) -> Result<HostSessionInfo, HostError> {
        self.spawn_local_with_workspace_env(connection_id, profile_id, request, script_dir, None)
    }

    pub(crate) fn spawn_local_with_workspace_env(
        &self,
        connection_id: &str,
        profile_id: String,
        mut request: SpawnRequest,
        script_dir: &Path,
        workspace_env: Option<crate::session::WorkspaceEnvResolution>,
    ) -> Result<HostSessionInfo, HostError> {
        let connection = parse_connection_id(connection_id)?;
        let identity = self.identity(connection)?;
        if !identity.local {
            return Err(HostError::PermissionDenied);
        }
        if profile_id.trim().is_empty() {
            return Err(HostError::InvalidRequest("profileId is required".into()));
        }
        // Store the profile's original env, never an execution-time lease.
        self.sync_profile(connection_id, profile_id.clone(), request.clone())?;
        let workspace_resolved = workspace_env.is_some();
        if let Some(env) = workspace_env {
            env.apply(&mut request).map_err(HostError::Process)?;
        }
        self.spawn_request(
            connection,
            identity,
            profile_id,
            request,
            script_dir,
            workspace_resolved,
        )
    }

    pub fn sync_profile(
        &self,
        connection_id: &str,
        profile_id: String,
        request: SpawnRequest,
    ) -> Result<(), HostError> {
        let connection = parse_connection_id(connection_id)?;
        let identity = self.identity(connection)?;
        if !identity.local {
            return Err(HostError::PermissionDenied);
        }
        if profile_id.trim().is_empty() {
            return Err(HostError::InvalidRequest("profileId is required".into()));
        }
        self.inner.state.lock().profiles.insert(profile_id, request);
        Ok(())
    }

    pub fn sync_ssh_profile(
        &self,
        connection_id: &str,
        profile_id: String,
        request: SshSpawnRequest,
    ) -> Result<(), HostError> {
        let connection = parse_connection_id(connection_id)?;
        let identity = self.identity(connection)?;
        if !identity.local {
            return Err(HostError::PermissionDenied);
        }
        request.validate().map_err(HostError::InvalidRequest)?;
        if profile_id.trim().is_empty() || request.profile_id != profile_id {
            return Err(HostError::InvalidRequest(
                "SSH profile identifier does not match its request".into(),
            ));
        }
        let mut state = self.inner.state.lock();
        if state.profiles.contains_key(&profile_id) {
            return Err(HostError::InvalidRequest(
                "terminal and SSH profile identifiers must be unique".into(),
            ));
        }
        state.ssh_profiles.insert(profile_id, request);
        Ok(())
    }

    pub fn replace_synchronized_profiles(
        &self,
        connection_id: &str,
        local_profiles: HashMap<String, SpawnRequest>,
        ssh_profiles: HashMap<String, SshSpawnRequest>,
    ) -> Result<(), HostError> {
        let connection = parse_connection_id(connection_id)?;
        let identity = self.identity(connection)?;
        if !identity.local {
            return Err(HostError::PermissionDenied);
        }
        if local_profiles
            .keys()
            .chain(ssh_profiles.keys())
            .any(|profile_id| profile_id.trim().is_empty())
        {
            return Err(HostError::InvalidRequest("profileId is required".into()));
        }
        if ssh_profiles
            .keys()
            .any(|profile_id| local_profiles.contains_key(profile_id))
        {
            return Err(HostError::InvalidRequest(
                "terminal and SSH profile identifiers must be unique".into(),
            ));
        }
        for (profile_id, request) in &ssh_profiles {
            request.validate().map_err(HostError::InvalidRequest)?;
            if request.profile_id != *profile_id {
                return Err(HostError::InvalidRequest(
                    "SSH profile identifier does not match its request".into(),
                ));
            }
        }
        let mut state = self.inner.state.lock();
        state.profiles = local_profiles;
        state.ssh_profiles = ssh_profiles;
        Ok(())
    }

    /// Atomically replace only the Host's synchronized SSH profiles without
    /// disturbing local shell launch profiles (e.g. `default` on headless Hosts).
    pub fn replace_synchronized_ssh_profiles(
        &self,
        connection_id: &str,
        ssh_profiles: HashMap<String, SshSpawnRequest>,
    ) -> Result<(), HostError> {
        let connection = parse_connection_id(connection_id)?;
        let identity = self.identity(connection)?;
        if !identity.local {
            return Err(HostError::PermissionDenied);
        }
        if ssh_profiles
            .keys()
            .any(|profile_id| profile_id.trim().is_empty())
        {
            return Err(HostError::InvalidRequest("profileId is required".into()));
        }
        for (profile_id, request) in &ssh_profiles {
            request.validate().map_err(HostError::InvalidRequest)?;
            if request.profile_id != *profile_id {
                return Err(HostError::InvalidRequest(
                    "SSH profile identifier does not match its request".into(),
                ));
            }
        }
        let mut state = self.inner.state.lock();
        if ssh_profiles
            .keys()
            .any(|profile_id| state.profiles.contains_key(profile_id))
        {
            return Err(HostError::InvalidRequest(
                "terminal and SSH profile identifiers must be unique".into(),
            ));
        }
        state.ssh_profiles = ssh_profiles;
        Ok(())
    }

    /// Replace the profile set owned by one paired device.
    ///
    /// Local connections only, and the device is named by the caller rather
    /// than taken from the connection: the only caller is the host process
    /// itself, servicing an authenticated `terminal_host_sync_profiles` RPC on
    /// behalf of the device that made it. Keeping the frame-level rule intact
    /// ("only a local connection mutates host state") means a paired client
    /// still cannot rewrite anything by talking to the socket directly — it has
    /// to come through the capability-gated RPC.
    ///
    /// SSH profiles are deliberately not accepted here. An SSH profile carries
    /// a destination and credential reference, and letting a remote device
    /// install one would let it drive outbound connections from the host. SSH
    /// stays local-only, which is what the dock's own picker already assumes.
    pub fn replace_device_profiles(
        &self,
        connection_id: &str,
        device_id: &str,
        profiles: HashMap<String, SpawnRequest>,
    ) -> Result<(), HostError> {
        let connection = parse_connection_id(connection_id)?;
        if !self.identity(connection)?.local {
            return Err(HostError::PermissionDenied);
        }
        if device_id.trim().is_empty() {
            return Err(HostError::InvalidRequest("deviceId is required".into()));
        }
        if profiles
            .keys()
            .any(|profile_id| profile_id.trim().is_empty())
        {
            return Err(HostError::InvalidRequest("profileId is required".into()));
        }
        let mut persistent = HashMap::new();
        let mut ephemeral = Vec::new();
        for (profile_id, request) in profiles {
            if is_ephemeral_launch_profile_id(&profile_id) {
                ephemeral.push((profile_id, request));
            } else {
                persistent.insert(profile_id, request);
            }
        }
        let now = Instant::now();
        let mut state = self.inner.state.lock();
        if persistent.is_empty() {
            state.device_profiles.remove(device_id);
        } else {
            state
                .device_profiles
                .insert(device_id.to_string(), persistent);
        }
        // Merge ephemeral `__launch:*` / `__adhoc:*` entries instead of
        // replacing them wholesale so concurrent full-table syncs from another
        // tab/window on the same device never erase an in-flight launch slot.
        let launch_map = state
            .device_launch_profiles
            .entry(device_id.to_string())
            .or_default();
        launch_map.retain(|_, (_, created_at)| {
            now.saturating_duration_since(*created_at) < EPHEMERAL_LAUNCH_PROFILE_TTL
        });
        for (profile_id, request) in ephemeral {
            launch_map.insert(profile_id, (request, now));
        }
        while launch_map.len() > MAX_EPHEMERAL_LAUNCH_PROFILES_PER_DEVICE {
            if let Some(oldest_key) = launch_map
                .iter()
                .min_by_key(|(_, (_, created_at))| *created_at)
                .map(|(k, _)| k.clone())
            {
                launch_map.remove(&oldest_key);
            } else {
                break;
            }
        }
        if launch_map.is_empty() {
            state.device_launch_profiles.remove(device_id);
        }
        Ok(())
    }

    /// How many profiles a device currently owns. Used by the RPC to report
    /// what a sync actually installed.
    pub fn device_profile_count(&self, device_id: &str) -> usize {
        let now = Instant::now();
        let state = self.inner.state.lock();
        let persistent = state.device_profiles.get(device_id).map_or(0, HashMap::len);
        let ephemeral = state
            .device_launch_profiles
            .get(device_id)
            .map_or(0, |launches| {
                launches
                    .values()
                    .filter(|(_, created_at)| {
                        now.saturating_duration_since(*created_at) < EPHEMERAL_LAUNCH_PROFILE_TTL
                    })
                    .count()
            });
        persistent + ephemeral
    }

    /// The profile a connection means by `profile_id`.
    ///
    /// A device's own profiles shadow the shared set, so two devices can each
    /// have a profile called `"default"` without colliding — and a device that
    /// synced nothing still resolves the host's shared profiles, which is what
    /// keeps the bootstrap `"default"` working for a client that has never
    /// synced.
    fn resolve_profile(&self, identity: &ClientIdentity, profile_id: &str) -> Option<SpawnRequest> {
        let now = Instant::now();
        let state = self.inner.state.lock();
        if let Some(device_id) = identity.device_id.as_deref() {
            if let Some((request, created_at)) = state
                .device_launch_profiles
                .get(device_id)
                .and_then(|launches| launches.get(profile_id))
            {
                if now.saturating_duration_since(*created_at) < EPHEMERAL_LAUNCH_PROFILE_TTL {
                    return Some(request.clone());
                }
            }
            if let Some(request) = state
                .device_profiles
                .get(device_id)
                .and_then(|profiles| profiles.get(profile_id))
            {
                return Some(request.clone());
            }
        }
        state.profiles.get(profile_id).cloned()
    }

    pub(crate) fn workspace_spawn_request(
        &self,
        connection_id: &str,
        profile_id: &str,
    ) -> Result<Option<SpawnRequest>, HostError> {
        let identity = self.identity(parse_connection_id(connection_id)?)?;
        if !identity.workspace_env_bridge || identity.local {
            return Err(HostError::PermissionDenied);
        }
        if self
            .inner
            .state
            .lock()
            .ssh_profiles
            .contains_key(profile_id)
        {
            return Ok(None);
        }
        self.resolve_profile(&identity, profile_id)
            .map(Some)
            .ok_or_else(|| HostError::InvalidRequest("unknown terminal profile".into()))
    }

    pub(crate) fn spawn_resolved_remote_profile(
        &self,
        connection_id: &str,
        profile_id: String,
        mut request: SpawnRequest,
        script_dir: &Path,
    ) -> Result<HostSessionInfo, HostError> {
        let connection = parse_connection_id(connection_id)?;
        let identity = self.identity(connection)?;
        if !identity.workspace_env_bridge || identity.local {
            return Err(HostError::PermissionDenied);
        }
        request.origin = SessionOrigin::Remote;
        self.spawn_request(connection, identity, profile_id, request, script_dir, true)
    }

    /// Spawn a host-synchronized local PTY or SSH profile. Remote callers can
    /// only select the stable identifier; credentials and connection metadata
    /// remain inside the host process.
    pub async fn spawn_synchronized_profile(
        &self,
        connection_id: &str,
        profile_id: String,
        script_dir: &Path,
        known_hosts_path: &Path,
    ) -> Result<HostSessionInfo, HostError> {
        let connection = parse_connection_id(connection_id)?;
        let identity = self.identity(connection)?;
        let ssh_request = self
            .inner
            .state
            .lock()
            .ssh_profiles
            .get(&profile_id)
            .cloned();
        let Some(request) = ssh_request else {
            let host = self.clone();
            let connection_id = connection_id.to_owned();
            let script_dir = script_dir.to_owned();
            return tokio::task::spawn_blocking(move || {
                host.spawn_profile(&connection_id, profile_id, &script_dir)
            })
            .await
            .map_err(|error| HostError::Process(format!("terminal spawn task failed: {error}")))?;
        };
        self.check_spawn_limit(&identity)?;
        let request = narrow_ssh_request_for(&identity, request);

        let session_id = Uuid::new_v4().to_string();
        let replay_bytes_per_session = self.inner.config.lock().replay_bytes_per_session;
        let replay = Arc::new(ReplayBuffer::durable(replay_bytes_per_session));
        let first_integration_event = Arc::new(OnceLock::new());
        let current_readiness_event = Arc::new(Mutex::new(Arc::clone(&first_integration_event)));
        let sink_readiness_event = Arc::clone(&current_readiness_event);
        let weak = Arc::downgrade(&self.inner);
        let callback_session_id = session_id.clone();
        let sink: EventSink = Arc::new(move |sequence, event| {
            if matches!(event, TerminalEvent::Integration { .. }) {
                sink_readiness_event.lock().get_or_init(Instant::now);
            }
            if let Some(inner) = weak.upgrade() {
                publish_terminal_event(&inner, &callback_session_id, sequence, event);
            }
        });
        let weak_caps = Arc::downgrade(&self.inner);
        let caps_session_id = session_id.clone();
        let caps_readiness_slot = Arc::clone(&current_readiness_event);
        let on_capabilities_changed =
            Arc::new(move |enabled: bool, degraded_reason: Option<String>| {
                let fresh_event = Arc::new(OnceLock::new());
                *caps_readiness_slot.lock() = Arc::clone(&fresh_event);
                if let Some(inner) = weak_caps.upgrade() {
                    {
                        let mut state = inner.state.lock();
                        if let Some(session) = state.sessions.get_mut(&caps_session_id) {
                            session.shell_generation = session.shell_generation.saturating_add(1);
                            session.integration_observed = false;
                            session.capabilities = IntegrationCapabilities {
                                osc633: enabled,
                                command_status: enabled,
                                cwd_tracking: enabled,
                                degraded_reason,
                            };
                            session.integration_readiness =
                                enabled.then(|| IntegrationReadiness::new(fresh_event));
                        } else {
                            return;
                        }
                    }
                    broadcast_participants(&inner, &caps_session_id);
                }
            });
        let hosted = spawn_hosted_ssh_with_updates(
            request.clone(),
            known_hosts_path.to_path_buf(),
            replay,
            sink,
            Some(on_capabilities_changed),
        )
        .await
        .map_err(HostError::Process)?;
        let readiness = hosted
            .integration_enabled
            .then(|| IntegrationReadiness::new(first_integration_event));
        let process: Arc<dyn HostedTerminalProcess> = Arc::new(hosted.process);
        let result = self.register_process(
            connection,
            session_id,
            SessionKind::Ssh,
            profile_id,
            request.project_id,
            None,
            format!("ssh {}@{}", request.username, request.host),
            false,
            IntegrationCapabilities {
                osc633: hosted.integration_enabled,
                command_status: hosted.integration_enabled,
                cwd_tracking: hosted.integration_enabled,
                degraded_reason: hosted.integration_degraded_reason.clone(),
            },
            readiness,
            Some(hosted.host_key_status),
            Some(hosted.host_key_fingerprint),
            Arc::clone(&process),
        );
        if result.is_err() {
            let _ = process.kill();
        }
        result
    }

    /// Spawn from a profile already synchronized by a trusted local client.
    /// Remote callers provide only the stable profile identifier; shell,
    /// environment, cwd, sandbox, and integration settings are resolved here.
    pub fn spawn_profile(
        &self,
        connection_id: &str,
        profile_id: String,
        script_dir: &Path,
    ) -> Result<HostSessionInfo, HostError> {
        let connection = parse_connection_id(connection_id)?;
        let identity = self.identity(connection)?;
        let mut request = self
            .resolve_profile(&identity, &profile_id)
            .ok_or_else(|| HostError::InvalidRequest("unknown terminal profile".into()))?;
        if !identity.local {
            request.origin = SessionOrigin::Remote;
        }
        self.spawn_request(connection, identity, profile_id, request, script_dir, false)
    }

    fn spawn_request(
        &self,
        connection: Uuid,
        identity: ClientIdentity,
        profile_id: String,
        request: SpawnRequest,
        script_dir: &Path,
        workspace_resolved: bool,
    ) -> Result<HostSessionInfo, HostError> {
        self.check_spawn_limit(&identity)?;

        // Clone the injection out and release the guard before the (blocking)
        // spawn below — never hold a parking_lot lock across process creation.
        let path = self.inner.path.lock().clone();
        let session_id = Uuid::new_v4().to_string();
        let replay_bytes_per_session = self.inner.config.lock().replay_bytes_per_session;
        let replay = Arc::new(ReplayBuffer::durable(replay_bytes_per_session));
        let weak = Arc::downgrade(&self.inner);
        let callback_session_id = session_id.clone();
        let first_integration_event = Arc::new(OnceLock::new());
        let observed_integration_event = Arc::clone(&first_integration_event);
        let sink: EventSink = Arc::new(move |sequence, event| {
            // The PTY reader only publishes events accepted by Osc633Parser.
            // Record before looking up the host row: startup can win that race.
            if matches!(event, TerminalEvent::Integration { .. }) {
                observed_integration_event.get_or_init(Instant::now);
            }
            if let Some(inner) = weak.upgrade() {
                publish_terminal_event(&inner, &callback_session_id, sequence, event);
            }
        });
        let project_id = request.project_id.clone();
        let extension_id = request.extension_id.clone();
        let sandboxed = request.sandboxed;
        let spawn = if workspace_resolved {
            super::session::spawn_session_with_resolved_identity
        } else {
            spawn_session_with_identity
        };
        let process = spawn(
            request,
            script_dir,
            &path,
            session_id.clone(),
            replay,
            sink,
            detached_desk_channel(),
        )
        .map_err(HostError::Process)?;
        // C13: record the resolved shell binary after spawn (so empty shell
        // requests report the inherited platform default instead of "").
        let shell = process.shell.clone();
        let capabilities = process.integration_capabilities.clone();
        let readiness = capabilities
            .command_status
            .then(|| IntegrationReadiness::new(first_integration_event));
        self.register_process(
            connection,
            session_id,
            SessionKind::LocalPty,
            profile_id,
            project_id,
            extension_id,
            shell,
            sandboxed,
            capabilities,
            readiness,
            None,
            None,
            Arc::new(process),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn register_process(
        &self,
        connection_id: Uuid,
        session_id: String,
        kind: SessionKind,
        profile_id: String,
        project_id: Option<String>,
        extension_id: Option<String>,
        shell: String,
        sandboxed: bool,
        capabilities: IntegrationCapabilities,
        integration_readiness: Option<IntegrationReadiness>,
        ssh_host_key_status: Option<String>,
        ssh_host_key_fingerprint: Option<String>,
        process: Arc<dyn HostedTerminalProcess>,
    ) -> Result<HostSessionInfo, HostError> {
        let now = unix_millis();
        let mut state = self.inner.state.lock();
        let client = state
            .clients
            .get(&connection_id)
            .ok_or(HostError::ConnectionNotFound)?;
        let identity = client.identity.clone();
        let mut attachments = HashMap::new();
        attachments.insert(connection_id, 0);
        state.sessions.insert(
            session_id.clone(),
            HostedSession {
                process,
                kind,
                profile_id,
                project_id,
                extension_id,
                shell,
                created_at: now,
                last_activity_at: now,
                created_by_device: identity.device_id.clone(),
                sandboxed,
                capabilities,
                integration_observed: integration_readiness
                    .as_ref()
                    .is_some_and(|r| r.first_event.get().is_some()),
                integration_readiness,
                shell_generation: 0,
                ssh_host_key_status,
                ssh_host_key_fingerprint,
                attachments,
                controller: Some(ControllerLease {
                    connection_id,
                    client_id: identity.client_id.clone(),
                    disconnected_at: None,
                }),
                recent_commands: VecDeque::new(),
                capture: CommandCapture::default(),
                flow_paused_by: HashMap::new(),
            },
        );
        push_audit(
            &mut state,
            &session_id,
            Some(&identity),
            AuditKind::SessionSpawned,
        );
        let info = session_info(&self.inner, &state, &session_id)?;
        if let Some(sender) = state
            .clients
            .get(&connection_id)
            .map(|client| client.sender.clone())
        {
            let _ = sender.try_send(HostEvent::SessionSnapshot {
                session: Box::new(info.clone()),
            });
        }
        Ok(info)
    }

    fn check_spawn_limit(&self, identity: &ClientIdentity) -> Result<(), HostError> {
        let state = self.inner.state.lock();
        let live = state
            .sessions
            .values()
            .filter(|session| session.process.is_alive())
            .count();
        let config = self.inner.config.lock().clone();
        if live >= config.max_sessions {
            return Err(HostError::ResourceLimit("host session limit".into()));
        }
        if let Some(device_id) = &identity.device_id {
            let remote_live = state
                .sessions
                .values()
                .filter(|session| {
                    session.process.is_alive()
                        && session.created_by_device.as_ref() == Some(device_id)
                })
                .count();
            if remote_live >= config.max_remote_sessions_per_device {
                return Err(HostError::ResourceLimit(
                    "remote device session limit".into(),
                ));
            }
        }
        Ok(())
    }

    pub fn list(&self, connection_id: &str) -> Result<Vec<HostSessionInfo>, HostError> {
        let connection = parse_connection_id(connection_id)?;
        self.identity(connection)?;
        let state = self.inner.state.lock();
        let mut sessions = state
            .sessions
            .keys()
            .map(|id| session_info(&self.inner, &state, id))
            .collect::<Result<Vec<_>, _>>()?;
        sessions.sort_by_key(|session| session.created_at);
        Ok(sessions)
    }

    pub fn attach(
        &self,
        connection_id: &str,
        session_id: &str,
        resume_after: u64,
    ) -> Result<HostSessionInfo, HostError> {
        let connection = parse_connection_id(connection_id)?;
        let info = {
            let mut state = self.inner.state.lock();
            let client = state
                .clients
                .get(&connection)
                .ok_or(HostError::ConnectionNotFound)?;
            let sender = client.sender.clone();
            let identity = client.identity.clone();
            let replay = state
                .sessions
                .get(session_id)
                .ok_or(HostError::SessionNotFound)?
                .process
                .replay();

            // A07 + C03: atomically snapshot and enqueue the coalesced replay
            // BEFORE registering `connection` in `session.attachments` (all
            // while holding the state lock with non-blocking `try_send`), so
            // live events can never interleave ahead of replay and large
            // retained outputs coalesce while preserving live queue headroom.
            let (raw_events, bounds, mut gap) = replay.snapshot_since_checked(resume_after);
            let mut coalesced = coalesce_replay_events(raw_events);
            let mut delivered_up_to = resume_after;

            // Reserve slots for ReplayGap + SessionSnapshot + live headroom
            // based on currently free capacity (`sender.capacity()`). Small
            // test queues (< 4) still exercise explicit overflow behavior.
            if self.inner.attachment_queue >= 4 {
                let live_headroom = if self.inner.attachment_queue >= 16 {
                    8
                } else {
                    2
                };
                let max_replay_events = sender.capacity().saturating_sub(2 + live_headroom);
                if coalesced.len() > max_replay_events {
                    let drop_count = coalesced.len() - max_replay_events;
                    let dropped_last_seq = coalesced
                        .drain(..drop_count)
                        .last()
                        .map(|(_, last_seq, _)| last_seq)
                        .unwrap_or(bounds.last_seq);
                    delivered_up_to = delivered_up_to.max(dropped_last_seq);
                    let (first_available, last_available) =
                        match (coalesced.first(), coalesced.last()) {
                            (Some((first_seq, _, _)), Some((_, last_seq, _))) => {
                                (*first_seq, *last_seq)
                            }
                            _ => (bounds.last_seq.saturating_add(1), bounds.last_seq),
                        };
                    gap = Some(ReplayGap {
                        requested_after: resume_after,
                        first_available,
                        last_available,
                    });
                }
            }

            if let Some(gap) = gap {
                if sender.try_send(replay_gap_event(session_id, gap)).is_err() {
                    drop(state);
                    self.drop_overflowing_attachment(connection, session_id, &identity);
                    return Err(HostError::ResourceLimit(
                        "attachment event queue overflow".into(),
                    ));
                }
            }

            for (_first_seq, sequence, event) in coalesced {
                if sender
                    .try_send(host_event(session_id, sequence, event))
                    .is_err()
                {
                    drop(state);
                    self.drop_overflowing_attachment(connection, session_id, &identity);
                    return Err(HostError::ResourceLimit(
                        "attachment event queue overflow".into(),
                    ));
                }
                delivered_up_to = delivered_up_to.max(sequence);
            }

            let session = state
                .sessions
                .get_mut(session_id)
                .ok_or(HostError::SessionNotFound)?;
            session.attachments.insert(connection, delivered_up_to);
            if let Some(controller) = session.controller.as_mut() {
                if controller.client_id == identity.client_id
                    && controller.disconnected_at.is_some()
                {
                    controller.connection_id = connection;
                    controller.disconnected_at = None;
                }
            }
            push_audit(
                &mut state,
                session_id,
                Some(&identity),
                AuditKind::SessionAttached,
            );
            let info = session_info(&self.inner, &state, session_id)?;
            let _ = sender.try_send(HostEvent::SessionSnapshot {
                session: Box::new(info.clone()),
            });
            info
        };
        // Every attachment (the new one included) learns the roster changed.
        broadcast_participants(&self.inner, session_id);
        Ok(info)
    }

    pub fn detach(&self, connection_id: &str, session_id: &str) -> Result<(), HostError> {
        let connection = parse_connection_id(connection_id)?;
        let mut state = self.inner.state.lock();
        let identity = state
            .clients
            .get(&connection)
            .ok_or(HostError::ConnectionNotFound)?
            .identity
            .clone();
        let session = state
            .sessions
            .get_mut(session_id)
            .ok_or(HostError::SessionNotFound)?;
        session.attachments.remove(&connection);
        // A detaching client's pause must not outlive its attachment.
        let flow_release = release_flow_for(session, connection);
        let released = session
            .controller
            .as_ref()
            .is_some_and(|controller| controller.connection_id == connection);
        if released {
            session.controller = None;
        }
        push_audit(
            &mut state,
            session_id,
            Some(&identity),
            AuditKind::SessionDetached,
        );
        if released {
            push_audit(
                &mut state,
                session_id,
                Some(&identity),
                AuditKind::ControllerReleased,
            );
        }
        drop(state);
        if released {
            broadcast_controller(&self.inner, session_id, None);
        }
        broadcast_participants(&self.inner, session_id);
        if let Some(process) = flow_release {
            let _ = apply_flow_state(&self.inner, session_id, &process, false);
        }
        Ok(())
    }

    pub fn take_control(&self, connection_id: &str, session_id: &str) -> Result<(), HostError> {
        let connection = parse_connection_id(connection_id)?;
        let mut state = self.inner.state.lock();
        let identity = state
            .clients
            .get(&connection)
            .ok_or(HostError::ConnectionNotFound)?
            .identity
            .clone();
        let session = state
            .sessions
            .get_mut(session_id)
            .ok_or(HostError::SessionNotFound)?;
        if !session.attachments.contains_key(&connection) {
            return Err(HostError::PermissionDenied);
        }
        let previous = session
            .controller
            .replace(ControllerLease {
                connection_id: connection,
                client_id: identity.client_id.clone(),
                disconnected_at: None,
            })
            .map(|controller| controller.client_id);
        push_audit(
            &mut state,
            session_id,
            Some(&identity),
            AuditKind::ControllerTaken { previous },
        );
        drop(state);
        broadcast_controller(&self.inner, session_id, Some(identity.client_id));
        broadcast_participants(&self.inner, session_id);
        Ok(())
    }

    pub fn release_control(&self, connection_id: &str, session_id: &str) -> Result<(), HostError> {
        self.require_controller(connection_id, session_id)?;
        let connection = parse_connection_id(connection_id)?;
        let mut state = self.inner.state.lock();
        let identity = state
            .clients
            .get(&connection)
            .map(|record| record.identity.clone());
        let session = state
            .sessions
            .get_mut(session_id)
            .ok_or(HostError::SessionNotFound)?;
        session.controller = None;
        push_audit(
            &mut state,
            session_id,
            identity.as_ref(),
            AuditKind::ControllerReleased,
        );
        drop(state);
        broadcast_controller(&self.inner, session_id, None);
        broadcast_participants(&self.inner, session_id);
        Ok(())
    }

    pub fn write(
        &self,
        connection_id: &str,
        session_id: &str,
        bytes: &[u8],
    ) -> Result<(), HostError> {
        self.require_controller(connection_id, session_id)?;
        let process = self.process(session_id)?;
        // C07: record typed commands only AFTER the backing process accepts the
        // bytes so failed writes never pollute recent_commands.
        process.write(bytes).map_err(HostError::Process)?;
        let mut state = self.inner.state.lock();
        if let Some(session) = state.sessions.get_mut(session_id) {
            for command in session.capture.feed(bytes) {
                session.recent_commands.push_back(command);
                while session.recent_commands.len() > RECENT_COMMAND_LIMIT {
                    session.recent_commands.pop_front();
                }
            }
            session.last_activity_at = unix_millis();
        }
        Ok(())
    }

    pub fn resize(
        &self,
        connection_id: &str,
        session_id: &str,
        rows: u16,
        cols: u16,
    ) -> Result<(), HostError> {
        self.require_controller(connection_id, session_id)?;
        let process = self.process(session_id)?;
        process
            .resize(rows.max(1), cols.max(1))
            .map_err(HostError::Process)
    }

    pub fn kill(&self, connection_id: &str, session_id: &str) -> Result<(), HostError> {
        let _ = self.kill_and_get_process(connection_id, session_id)?;
        Ok(())
    }

    /// Signal the session process to exit and return its handle so async
    /// adapters (`host_wire`) can wait for actual exit before ACKing (C09).
    pub fn kill_and_get_process(
        &self,
        connection_id: &str,
        session_id: &str,
    ) -> Result<Arc<dyn HostedTerminalProcess>, HostError> {
        self.require_controller(connection_id, session_id)?;
        let connection = parse_connection_id(connection_id)?;
        let (process, identity) = {
            let state = self.inner.state.lock();
            let identity = state
                .clients
                .get(&connection)
                .ok_or(HostError::ConnectionNotFound)?
                .identity
                .clone();
            let process = Arc::clone(
                &state
                    .sessions
                    .get(session_id)
                    .ok_or(HostError::SessionNotFound)?
                    .process,
            );
            (process, identity)
        };
        {
            // Clear every claim and resume before signalling: a parked reader
            // would never see the child's final output nor reach EOF.
            let mut state = self.inner.state.lock();
            if let Some(session) = state.sessions.get_mut(session_id) {
                session.flow_paused_by.clear();
            }
        }
        let _ = process.set_flow_paused(false);
        process.kill().map_err(HostError::Process)?;
        let mut state = self.inner.state.lock();
        push_audit(
            &mut state,
            session_id,
            Some(&identity),
            AuditKind::SessionTerminated,
        );
        Ok(process)
    }

    pub fn recent_commands(
        &self,
        connection_id: &str,
        session_id: &str,
    ) -> Result<Vec<String>, HostError> {
        let connection = parse_connection_id(connection_id)?;
        self.identity(connection)?;
        let state = self.inner.state.lock();
        Ok(state
            .sessions
            .get(session_id)
            .ok_or(HostError::SessionNotFound)?
            .recent_commands
            .iter()
            .cloned()
            .collect())
    }

    pub fn revoke_device(&self, device_id: &str) {
        let connections = {
            let state = self.inner.state.lock();
            state
                .clients
                .iter()
                .filter_map(|(id, client)| {
                    (client.identity.device_id.as_deref() == Some(device_id)).then_some(*id)
                })
                .collect::<Vec<_>>()
        };
        for connection in connections {
            disconnect_inner(&self.inner, connection, Instant::now());
        }
        let mut state = self.inner.state.lock();
        state.device_launch_profiles.remove(device_id);
        let session_ids = state.sessions.keys().cloned().collect::<Vec<_>>();
        for session_id in session_ids {
            push_audit(&mut state, &session_id, None, AuditKind::DeviceRevoked);
        }
    }

    pub fn reap_controller_leases(&self, now: Instant) {
        let grace = Duration::from_millis(self.inner.config.lock().controller_grace_ms);
        let mut released = Vec::new();
        let mut state = self.inner.state.lock();
        for (session_id, session) in &mut state.sessions {
            if session.controller.as_ref().is_some_and(|controller| {
                controller
                    .disconnected_at
                    .is_some_and(|at| now.saturating_duration_since(at) >= grace)
            }) {
                session.controller = None;
                released.push(session_id.clone());
            }
        }
        for session_id in &released {
            push_audit(&mut state, session_id, None, AuditKind::ControllerReleased);
        }
        drop(state);
        for session_id in released {
            broadcast_controller(&self.inner, &session_id, None);
        }
    }

    /// Bound configured-but-silent local integration on the existing 1 Hz tick,
    /// and restore a timed-out session when its first nonce-valid event arrives.
    pub fn reap_integration_readiness(&self, now: Instant) {
        let mut changed = Vec::new();
        let mut state = self.inner.state.lock();
        for (id, session) in &mut state.sessions {
            let Some(readiness) = &session.integration_readiness else {
                continue;
            };
            if !session.process.is_alive() {
                session.integration_readiness = None;
            } else if readiness.first_event.get().is_some() {
                let became_ready = !session.integration_observed;
                session.integration_observed = true;
                if session.capabilities.degraded_reason.as_deref()
                    == Some("shell_integration_ready_timeout")
                {
                    session.capabilities = IntegrationCapabilities::local_pty(true);
                    changed.push(id.clone());
                } else if became_ready && session.capabilities.command_status {
                    changed.push(id.clone());
                }
                session.integration_readiness = None;
            } else if now >= readiness.deadline
                && session.capabilities.command_status
                && session.capabilities.degraded_reason.is_none()
            {
                session.capabilities = IntegrationCapabilities {
                    degraded_reason: Some("shell_integration_ready_timeout".into()),
                    ..IntegrationCapabilities::local_pty(false)
                };
                // Keep observing the same first-event slot after timeout: a
                // slow startup can recover on a later tick without adding
                // locks or snapshot broadcasts to the PTY reader's event sink.
                changed.push(id.clone());
            }
        }
        drop(state);
        for id in changed {
            // This already broadcasts the complete SessionSnapshot, including
            // capabilities; no new event kind is needed.
            broadcast_participants(&self.inner, &id);
        }
    }

    /// Ask the host to park (or release) a session's producer on this
    /// connection's behalf.
    ///
    /// Reference-counted, slowest-consumer-wins: the process stays parked while
    /// any attachment has an outstanding pause and resumes only when the last
    /// one clears. Deliberately NOT controller-gated — a viewer that cannot
    /// keep up is exactly who needs to pause, and a read-only client asking the
    /// producer to slow down cannot affect anyone's session contents.
    /// Live forwarding state for a session the caller is attached to.
    pub fn forward_status(
        &self,
        connection_id: &str,
        session_id: &str,
    ) -> Result<Vec<ForwardStatus>, HostError> {
        let connection = parse_connection_id(connection_id)?;
        self.identity(connection)?;
        let state = self.inner.state.lock();
        let session = state
            .sessions
            .get(session_id)
            .ok_or(HostError::SessionNotFound)?;
        if !session.attachments.contains_key(&connection) {
            return Err(HostError::PermissionDenied);
        }
        Ok(session.process.forward_status())
    }

    /// Start or stop one forward on a running session.
    ///
    /// Local-identity only. Enabling a rule opens a listening socket on the
    /// desktop, or asks the remote server to open one pointing back at it —
    /// neither is a decision a phone or LAN client gets to make on the
    /// desktop's behalf (ADR-0082 §8.3).
    pub fn set_forward_enabled(
        &self,
        connection_id: &str,
        session_id: &str,
        forward_id: &str,
        enabled: bool,
    ) -> Result<Vec<ForwardStatus>, HostError> {
        let connection = parse_connection_id(connection_id)?;
        let identity = self.identity(connection)?;
        if !identity.local {
            return Err(HostError::PermissionDenied);
        }
        let state = self.inner.state.lock();
        let session = state
            .sessions
            .get(session_id)
            .ok_or(HostError::SessionNotFound)?;
        if !session.attachments.contains_key(&connection) {
            return Err(HostError::PermissionDenied);
        }
        session
            .process
            .set_forward_enabled(forward_id, enabled)
            .map_err(HostError::InvalidRequest)?;
        Ok(session.process.forward_status())
    }

    pub fn set_flow_control(
        &self,
        connection_id: &str,
        session_id: &str,
        paused: bool,
    ) -> Result<(), HostError> {
        let connection = parse_connection_id(connection_id)?;
        self.identity(connection)?;
        let mut state = self.inner.state.lock();
        let session = state
            .sessions
            .get_mut(session_id)
            .ok_or(HostError::SessionNotFound)?;
        if !session.attachments.contains_key(&connection) {
            return Err(HostError::PermissionDenied);
        }
        let was_paused = !session.flow_paused_by.is_empty();
        if paused {
            session.flow_paused_by.insert(connection, Instant::now());
        } else {
            session.flow_paused_by.remove(&connection);
        }
        let now_paused = !session.flow_paused_by.is_empty();
        let process = Arc::clone(&session.process);
        // Compute the transition under the lock, then release it before
        // touching the process or broadcasting — same discipline as
        // `broadcast_controller`.
        drop(state);
        if was_paused != now_paused {
            apply_flow_state(&self.inner, session_id, &process, now_paused)?;
        }
        Ok(())
    }

    /// Close pooled SFTP connections that have sat idle past `IDLE_TTL`.
    ///
    /// Every SFTP operation already reaps on its way in, which was enough while
    /// an idle SSH transport dropped itself after 30 s. It no longer does: the
    /// link heartbeat keeps a live connection up indefinitely, so a Files panel
    /// opened once and forgotten would hold an authenticated session on
    /// somebody's server until the next unrelated SFTP call. The host's
    /// maintenance tick calls this so the TTL is a promise, not a hint.
    pub fn reap_idle_sftp(&self) -> usize {
        self.inner
            .sftp
            .reap_idle(crate::sftp::IDLE_TTL, unix_millis())
    }

    /// Release flow pauses older than [`FLOW_PAUSE_MAX`]. Runs on the host's
    /// 1 Hz maintenance tick alongside the controller-lease reaper.
    pub fn reap_flow_pauses(&self, now: Instant) {
        let mut resumed = Vec::new();
        let mut state = self.inner.state.lock();
        for (session_id, session) in &mut state.sessions {
            if session.flow_paused_by.is_empty() {
                continue;
            }
            session
                .flow_paused_by
                .retain(|_, at| now.saturating_duration_since(*at) < FLOW_PAUSE_MAX);
            if session.flow_paused_by.is_empty() {
                resumed.push((session_id.clone(), Arc::clone(&session.process)));
            }
        }
        drop(state);
        for (session_id, process) in resumed {
            let _ = apply_flow_state(&self.inner, &session_id, &process, false);
        }
    }

    pub fn audit_events(&self) -> Vec<HostAuditEvent> {
        self.inner.state.lock().audit.iter().cloned().collect()
    }

    fn identity(&self, connection_id: Uuid) -> Result<ClientIdentity, HostError> {
        self.inner
            .state
            .lock()
            .clients
            .get(&connection_id)
            .map(|client| client.identity.clone())
            .ok_or(HostError::ConnectionNotFound)
    }

    fn require_controller(&self, connection_id: &str, session_id: &str) -> Result<(), HostError> {
        let connection = parse_connection_id(connection_id)?;
        let state = self.inner.state.lock();
        let session = state
            .sessions
            .get(session_id)
            .ok_or(HostError::SessionNotFound)?;
        if session
            .controller
            .as_ref()
            .is_some_and(|controller| controller.connection_id == connection)
        {
            Ok(())
        } else {
            Err(HostError::NotController)
        }
    }

    fn process(&self, session_id: &str) -> Result<Arc<dyn HostedTerminalProcess>, HostError> {
        self.inner
            .state
            .lock()
            .sessions
            .get(session_id)
            .map(|session| Arc::clone(&session.process))
            .ok_or(HostError::SessionNotFound)
    }

    fn drop_overflowing_attachment(
        &self,
        connection_id: Uuid,
        session_id: &str,
        identity: &ClientIdentity,
    ) {
        let mut state = self.inner.state.lock();
        let mut flow_release = None;
        if let Some(session) = state.sessions.get_mut(session_id) {
            session.attachments.remove(&connection_id);
            // The dropped client's pause goes with it — otherwise an overflow
            // would leave the PTY parked with nobody left to unpark it.
            flow_release = release_flow_for(session, connection_id);
            if let Some(controller) = session.controller.as_mut() {
                if controller.connection_id == connection_id {
                    controller.disconnected_at = Some(Instant::now());
                }
            }
        }
        push_audit(
            &mut state,
            session_id,
            Some(identity),
            AuditKind::AttachmentOverflow,
        );
        drop(state);
        if let Some(process) = flow_release {
            let _ = apply_flow_state(&self.inner, session_id, &process, false);
        }
    }

    #[cfg(test)]
    fn register_test_process(
        &self,
        connection_id: &str,
        session_id: &str,
        process: Arc<dyn HostedTerminalProcess>,
    ) -> Result<HostSessionInfo, HostError> {
        self.register_process(
            parse_connection_id(connection_id)?,
            session_id.to_string(),
            SessionKind::LocalPty,
            "test-profile".into(),
            Some("test-project".into()),
            None,
            "/bin/test".into(),
            false,
            IntegrationCapabilities::local_pty(true),
            None,
            None,
            None,
            process,
        )
    }
}

// ---------------------------------------------------------------------------
// SFTP over a synchronized SSH profile (ADR-0162)
// ---------------------------------------------------------------------------

/// File transfer, on the same terms as a shell.
///
/// Every method here takes the connection that asked and refuses one that is
/// not local, exactly as [`TerminalHost::update_config`] does. That refusal is
/// the whole reason frames 26 and 27 can exist at all: `/ws/terminal` is a
/// transparent byte pipe, so a frame a device may send is a frame every device
/// holding `terminal.open` may send. The device-facing surface is the `sftp_*`
/// RPC family, which checks its own `ssh.files` capability, obtains the
/// approval, writes the audit ledger, and only then talks to this frame as a
/// local client. `terminal_host_remote_configure` reaches `update_config` the
/// same way and for the same reason.
///
/// Attribution therefore arrives as an argument rather than from the
/// connection: a local client is by definition not a device, and an audit row
/// reading "a local client read the production box" would answer the wrong
/// question. Nothing a device can send reaches these methods, so nothing a
/// device can send can forge that argument either.
impl TerminalHost {
    /// The identity to attribute an SFTP operation to, refusing a non-local
    /// connection.
    pub(crate) fn sftp_actor(
        &self,
        connection_id: &str,
        on_behalf_of_device: Option<&str>,
    ) -> Result<ClientIdentity, HostError> {
        let connection = parse_connection_id(connection_id)?;
        let mut identity = self.identity(connection)?;
        if !identity.local {
            return Err(HostError::PermissionDenied);
        }
        if let Some(device_id) = on_behalf_of_device {
            identity.device_id = Some(device_id.to_string());
        }
        Ok(identity)
    }

    /// The synchronized profile behind `profile_id`.
    ///
    /// Only the shared map, never `device_profiles`: a device's own profiles
    /// are local PTY spawns it uploaded, and letting one name a destination for
    /// a file transfer would be the device choosing which machine to reach.
    /// ADR-0082 decision 8 says the desktop chooses, and this is that.
    fn sftp_profile(&self, profile_id: &str) -> Result<SshSpawnRequest, SftpError> {
        self.inner
            .state
            .lock()
            .ssh_profiles
            .get(profile_id)
            .cloned()
            .ok_or_else(|| {
                SftpError::InvalidRequest(format!(
                    "no SSH profile named {profile_id} is synchronized on this host"
                ))
            })
    }

    /// Resolve, reap, and record. The preamble every operation shares.
    ///
    /// Returns the profile and whether a connection for it was already pooled,
    /// so the caller can tell "used the connection that was already open" from
    /// "opened a new one to somebody's machine". Only the second is worth an
    /// audit row, and only the second is what the grant actually authorized.
    fn sftp_preamble(&self, profile_id: &str) -> Result<(SshSpawnRequest, bool), SftpError> {
        self.inner
            .sftp
            .reap_idle(crate::sftp::IDLE_TTL, unix_millis());
        let request = self.sftp_profile(profile_id)?;
        let pooled = self.inner.sftp.is_pooled(&request);
        Ok((request, pooled))
    }

    fn record_sftp_connection(
        &self,
        actor: &ClientIdentity,
        profile_id: &str,
        request: &SshSpawnRequest,
    ) {
        push_audit(
            &mut self.inner.state.lock(),
            &sftp_audit_subject(profile_id),
            Some(actor),
            AuditKind::SftpConnected {
                host: request.host.clone(),
                username: request.username.clone(),
            },
        );
    }

    fn record_sftp_mutation(
        &self,
        actor: &ClientIdentity,
        profile_id: &str,
        operation: &str,
        path: &str,
    ) {
        push_audit(
            &mut self.inner.state.lock(),
            &sftp_audit_subject(profile_id),
            Some(actor),
            AuditKind::SftpMutated {
                operation: operation.to_string(),
                path: path.to_string(),
            },
        );
    }

    pub async fn sftp_list_dir(
        &self,
        actor: &ClientIdentity,
        profile_id: &str,
        path: &str,
        known_hosts_path: &Path,
    ) -> Result<Vec<SftpEntry>, SftpError> {
        let (request, pooled) = self.sftp_preamble(profile_id)?;
        let entries = self
            .inner
            .sftp
            .list_dir(
                SftpCall {
                    request: &request,
                    known_hosts_path,
                },
                path,
            )
            .await?;
        if !pooled {
            self.record_sftp_connection(actor, profile_id, &request);
        }
        Ok(entries)
    }

    pub async fn sftp_stat(
        &self,
        actor: &ClientIdentity,
        profile_id: &str,
        path: &str,
        known_hosts_path: &Path,
    ) -> Result<SftpEntry, SftpError> {
        let (request, pooled) = self.sftp_preamble(profile_id)?;
        let entry = self
            .inner
            .sftp
            .stat(
                SftpCall {
                    request: &request,
                    known_hosts_path,
                },
                path,
            )
            .await?;
        if !pooled {
            self.record_sftp_connection(actor, profile_id, &request);
        }
        Ok(entry)
    }

    pub async fn sftp_realpath(
        &self,
        actor: &ClientIdentity,
        profile_id: &str,
        path: &str,
        known_hosts_path: &Path,
    ) -> Result<String, SftpError> {
        let (request, pooled) = self.sftp_preamble(profile_id)?;
        let resolved = self
            .inner
            .sftp
            .realpath(
                SftpCall {
                    request: &request,
                    known_hosts_path,
                },
                path,
            )
            .await?;
        if !pooled {
            self.record_sftp_connection(actor, profile_id, &request);
        }
        Ok(resolved)
    }

    pub async fn sftp_create_dir(
        &self,
        actor: &ClientIdentity,
        profile_id: &str,
        path: &str,
        known_hosts_path: &Path,
    ) -> Result<(), SftpError> {
        let (request, pooled) = self.sftp_preamble(profile_id)?;
        self.inner
            .sftp
            .create_dir(
                SftpCall {
                    request: &request,
                    known_hosts_path,
                },
                path,
            )
            .await?;
        if !pooled {
            self.record_sftp_connection(actor, profile_id, &request);
        }
        self.record_sftp_mutation(actor, profile_id, "createDir", path);
        Ok(())
    }

    pub async fn sftp_rename(
        &self,
        actor: &ClientIdentity,
        profile_id: &str,
        from: &str,
        to: &str,
        known_hosts_path: &Path,
    ) -> Result<(), SftpError> {
        let (request, pooled) = self.sftp_preamble(profile_id)?;
        self.inner
            .sftp
            .rename(
                SftpCall {
                    request: &request,
                    known_hosts_path,
                },
                from,
                to,
            )
            .await?;
        if !pooled {
            self.record_sftp_connection(actor, profile_id, &request);
        }
        self.record_sftp_mutation(actor, profile_id, "rename", &format!("{from} -> {to}"));
        Ok(())
    }

    pub async fn sftp_remove(
        &self,
        actor: &ClientIdentity,
        profile_id: &str,
        path: &str,
        is_dir: bool,
        known_hosts_path: &Path,
    ) -> Result<(), SftpError> {
        let (request, pooled) = self.sftp_preamble(profile_id)?;
        self.inner
            .sftp
            .remove(
                SftpCall {
                    request: &request,
                    known_hosts_path,
                },
                path,
                is_dir,
            )
            .await?;
        if !pooled {
            self.record_sftp_connection(actor, profile_id, &request);
        }
        self.record_sftp_mutation(
            actor,
            profile_id,
            if is_dir { "removeDir" } else { "remove" },
            path,
        );
        Ok(())
    }

    pub async fn sftp_read_chunk(
        &self,
        actor: &ClientIdentity,
        profile_id: &str,
        path: &str,
        offset: u64,
        len: usize,
        known_hosts_path: &Path,
    ) -> Result<Vec<u8>, SftpError> {
        let (request, pooled) = self.sftp_preamble(profile_id)?;
        let bytes = self
            .inner
            .sftp
            .read_chunk(
                SftpCall {
                    request: &request,
                    known_hosts_path,
                },
                path,
                offset,
                len,
            )
            .await?;
        if !pooled {
            self.record_sftp_connection(actor, profile_id, &request);
        }
        Ok(bytes)
    }

    /// Create an empty file or truncate an existing file to zero bytes for a
    /// fresh upload.
    pub async fn sftp_truncate_or_create(
        &self,
        actor: &ClientIdentity,
        profile_id: &str,
        path: &str,
        known_hosts_path: &Path,
    ) -> Result<(), SftpError> {
        let (request, pooled) = self.sftp_preamble(profile_id)?;
        self.inner
            .sftp
            .truncate_or_create(
                SftpCall {
                    request: &request,
                    known_hosts_path,
                },
                path,
            )
            .await?;
        if !pooled {
            self.record_sftp_connection(actor, profile_id, &request);
        }
        self.record_sftp_mutation(actor, profile_id, "write", path);
        Ok(())
    }

    /// Append `bytes` at `offset`, answering with the host's new write head.
    ///
    /// The answer is the resume point a client records. It is the host's
    /// arithmetic rather than the client's on purpose: a client that believed
    /// it had written more than the server accepted would resume past a hole
    /// and produce a file that is the right length and wrong.
    pub async fn sftp_write_chunk(
        &self,
        actor: &ClientIdentity,
        profile_id: &str,
        path: &str,
        offset: u64,
        bytes: &[u8],
        known_hosts_path: &Path,
    ) -> Result<u64, SftpError> {
        let (request, pooled) = self.sftp_preamble(profile_id)?;
        let written = self
            .inner
            .sftp
            .write_chunk(
                SftpCall {
                    request: &request,
                    known_hosts_path,
                },
                path,
                offset,
                bytes,
            )
            .await?;
        if !pooled {
            self.record_sftp_connection(actor, profile_id, &request);
        }
        // One row per transfer, not one per chunk: the first chunk of a file
        // is the one that says a write started, and the ring has 10,000 slots
        // for every event this host records.
        if offset == 0 {
            self.record_sftp_mutation(actor, profile_id, "write", path);
        }
        Ok(written)
    }

    /// Every live file-transfer connection, for the host's session list.
    ///
    /// ADR-0162 requires this: a pooled connection with an idle timeout that
    /// nobody can see would be the one real asymmetry with a shell, which
    /// appears in `list` and in the audit ring.
    pub fn sftp_sessions(&self, connection_id: &str) -> Result<Vec<SftpSessionInfo>, HostError> {
        self.sftp_actor(connection_id, None)?;
        self.inner
            .sftp
            .reap_idle(crate::sftp::IDLE_TTL, unix_millis());
        Ok(self.inner.sftp.sessions())
    }

    /// Drop every pooled connection for a profile.
    ///
    /// Called when a profile is edited or deleted, and by a client that is done
    /// browsing. Keyed on the identifier rather than the fingerprint, because
    /// the caller means "nothing for this profile survives".
    pub fn sftp_close_profile(
        &self,
        connection_id: &str,
        profile_id: &str,
    ) -> Result<usize, HostError> {
        self.sftp_actor(connection_id, None)?;
        Ok(self.inner.sftp.close_profile(profile_id))
    }
}

/// What an SFTP audit row is about.
///
/// The audit ring keys on a session identifier, and a transfer has no terminal
/// session. Naming the profile keeps the field answering the same question it
/// answers for a shell: which of the host's things did this happen to.
/// Narrow a stored SSH profile to what `identity` may make this host do.
///
/// `ssh_profiles` is written only by the local desktop, but not only by the
/// forwarding-free profile sync: a local `Spawn` frame carrying an `sshRequest`
/// stores its whole request, `-L`/`-R` rules included, under its profile id.
/// Without this a phone or LAN client naming that id would make the desktop
/// bind a listening port, or ask the server to open one pointing back here,
/// which ADR-0082 §9 rules out: a remote device naming a profile gets a shell
/// and never a port. Forwarding stays a local decision, exactly as starting or
/// stopping a rule on a live session is (`set_forward_enabled`).
///
/// The jump chain is kept on purpose. Routing through a bastion opens no
/// listening socket anywhere, and dropping it would not make the spawn safer,
/// only aim it at a different machine than the profile names (or at nothing,
/// for a target only reachable through the bastion).
///
/// `project_id` is cleared for the same reason as before this helper existed:
/// a device does not get to attribute a session to the desktop's project.
///
/// SFTP needs no counterpart: `open_hosted_sftp` never passes a forward
/// registry to the dial, so a profile's rules are inert on that path for every
/// identity.
fn narrow_ssh_request_for(
    identity: &ClientIdentity,
    mut request: SshSpawnRequest,
) -> SshSpawnRequest {
    if identity.local {
        return request;
    }
    request.project_id = None;
    request.local_forwards.clear();
    request.remote_forwards.clear();
    request.dynamic_forwards.clear();
    request.transport = crate::ssh::SshTransportKind::Russh;
    request.otp_code = None;
    request
}

fn sftp_audit_subject(profile_id: &str) -> String {
    format!("sftp:{profile_id}")
}

fn parse_connection_id(connection_id: &str) -> Result<Uuid, HostError> {
    Uuid::parse_str(connection_id).map_err(|_| HostError::ConnectionNotFound)
}

fn unix_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

fn session_info(
    inner: &TerminalHostInner,
    state: &HostState,
    session_id: &str,
) -> Result<HostSessionInfo, HostError> {
    let session = state
        .sessions
        .get(session_id)
        .ok_or(HostError::SessionNotFound)?;
    Ok(HostSessionInfo {
        id: session_id.to_string(),
        host_id: inner.host_id.clone(),
        kind: session.kind,
        profile_id: session.profile_id.clone(),
        project_id: session.project_id.clone(),
        extension_id: session.extension_id.clone(),
        origin: if session.created_by_device.is_some() {
            SessionOrigin::Remote
        } else {
            SessionOrigin::Local
        },
        shell: session.shell.clone(),
        process_id: session.process.process_id(),
        created_at: session.created_at,
        last_activity_at: session.last_activity_at,
        current_controller: session
            .controller
            .as_ref()
            .map(|controller| controller.client_id.clone()),
        attached_clients: session.attachments.len(),
        participants: session_participants(state, session),
        alive: session.process.is_alive(),
        sandboxed: session.sandboxed,
        integration_capabilities: session.capabilities.clone(),
        integration_ready: session.capabilities.command_status
            && session.capabilities.degraded_reason.is_none()
            && session.integration_observed,
        shell_generation: session.shell_generation,
        replay: session.process.replay().bounds().into(),
        ssh_host_key_status: session.ssh_host_key_status.clone(),
        ssh_host_key_fingerprint: session.ssh_host_key_fingerprint.clone(),
    })
}

const MAX_COALESCED_REPLAY_CHUNK: usize = 64 * 1024;

/// Merge consecutive `TerminalEvent::Data` replay items up to 64 KiB each,
/// preserving exact sequence ordering and tracking both `(first_seq, last_seq)`
/// of every merged span so `ReplayGap.first_available` stays exact.
fn coalesce_replay_events(events: Vec<(u64, TerminalEvent)>) -> Vec<(u64, u64, TerminalEvent)> {
    let mut out: Vec<(u64, u64, TerminalEvent)> = Vec::with_capacity(events.len().min(64));
    for (seq, event) in events {
        match event {
            TerminalEvent::Data { bytes } => {
                if let Some((_, last_seq, TerminalEvent::Data { bytes: prev })) = out.last_mut() {
                    if prev.len() + bytes.len() <= MAX_COALESCED_REPLAY_CHUNK {
                        prev.extend_from_slice(&bytes);
                        *last_seq = seq;
                        continue;
                    }
                }
                out.push((seq, seq, TerminalEvent::Data { bytes }));
            }
            other => out.push((seq, seq, other)),
        }
    }
    out
}

fn host_event(session_id: &str, sequence: u64, event: TerminalEvent) -> HostEvent {
    match event {
        TerminalEvent::Data { bytes } => HostEvent::Output {
            session_id: session_id.into(),
            sequence,
            bytes,
        },
        TerminalEvent::Integration { event } => HostEvent::Integration {
            session_id: session_id.into(),
            sequence,
            event,
        },
        TerminalEvent::Exit { code } => HostEvent::Exit {
            session_id: session_id.into(),
            sequence,
            code,
        },
    }
}

fn replay_gap_event(session_id: &str, gap: ReplayGap) -> HostEvent {
    HostEvent::ReplayGap {
        session_id: session_id.into(),
        requested_after: gap.requested_after,
        first_available: gap.first_available,
        last_available: gap.last_available,
    }
}

fn publish_terminal_event(
    inner: &Arc<TerminalHostInner>,
    session_id: &str,
    sequence: u64,
    event: TerminalEvent,
) {
    let is_integration = matches!(event, TerminalEvent::Integration { .. });
    let is_exit = matches!(event, TerminalEvent::Exit { .. });
    let host_event = host_event(session_id, sequence, event);
    let (overflowed, became_integration_ready) = {
        let mut state = inner.state.lock();
        let Some(session) = state.sessions.get_mut(session_id) else {
            return;
        };
        session.last_activity_at = unix_millis();
        // Flip `integration_observed` on the first nonce-valid OSC 633
        // event of the current shell generation and broadcast one snapshot so
        // attached clients observe `integrationReady: true`.
        let mut became_ready = false;
        if is_integration && !session.integration_observed {
            session.integration_observed = true;
            if session.capabilities.degraded_reason.as_deref()
                == Some("shell_integration_ready_timeout")
            {
                session.capabilities = IntegrationCapabilities::local_pty(true);
            }
            session.integration_readiness = None;
            became_ready = session.capabilities.command_status
                && session.capabilities.degraded_reason.is_none();
        }
        // C03: compare against each attachment's static `replayed_up_to`
        // watermark (never bumped by live publishes, so an `Exit` arriving
        // slightly ahead of final `Data` never drops that `Data`), and enqueue
        // via non-blocking `try_send` while holding `state.lock()` so replay
        // and live delivery are strictly serialized.
        let attachment_ids: Vec<Uuid> = session
            .attachments
            .iter()
            .filter_map(|(id, &replayed_up_to)| {
                (sequence == 0 || sequence > replayed_up_to).then_some(*id)
            })
            .collect();
        if is_exit {
            push_audit(&mut state, session_id, None, AuditKind::SessionExited);
        }
        let mut overflowed = Vec::new();
        for connection in attachment_ids {
            if let Some(client) = state.clients.get(&connection) {
                if client.sender.try_send(host_event.clone()).is_err() {
                    overflowed.push((connection, client.identity.clone()));
                }
            }
        }
        (overflowed, became_ready)
    };
    if !overflowed.is_empty() {
        let host = TerminalHost {
            inner: Arc::clone(inner),
        };
        for (connection, identity) in overflowed {
            host.drop_overflowing_attachment(connection, session_id, &identity);
        }
    }
    if became_integration_ready {
        broadcast_participants(inner, session_id);
    }
    enforce_global_replay_budget(inner);
}

fn enforce_global_replay_budget(inner: &TerminalHostInner) {
    loop {
        let (total, largest) = {
            let state = inner.state.lock();
            let mut total = 0usize;
            let mut largest: Option<(usize, Arc<dyn HostedTerminalProcess>)> = None;
            for session in state.sessions.values() {
                let bytes = session.process.replay().retained_bytes();
                total = total.saturating_add(bytes);
                if largest.as_ref().is_none_or(|(current, _)| bytes > *current) {
                    largest = Some((bytes, Arc::clone(&session.process)));
                }
            }
            (total, largest)
        };
        if total <= inner.config.lock().total_replay_bytes {
            break;
        }
        let Some((bytes, process)) = largest else {
            break;
        };
        if bytes == 0 || process.replay().evict_oldest().is_none() {
            break;
        }
    }
}

/// Tell a session's attachments that its transport state changed.
///
/// Best-effort by design: this rides the same bounded per-connection queue as
/// output, and a client too far behind to accept a status frame is already
/// being handled by the overflow path.
fn broadcast_transport_state(
    inner: &TerminalHostInner,
    session_id: &str,
    state_kind: HostTransportState,
) {
    let recipients = {
        let state = inner.state.lock();
        state
            .sessions
            .get(session_id)
            .map(|session| {
                session
                    .attachments
                    .keys()
                    .filter_map(|id| state.clients.get(id).map(|client| client.sender.clone()))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
    };
    for sender in recipients {
        let _ = sender.try_send(HostEvent::TransportState {
            session_id: session_id.into(),
            state: state_kind,
            message: None,
        });
    }
}

/// The roster of one session: every attached connection resolved to its
/// client identity, with the lease role. Deterministic order (by client id)
/// so two attachments render identical lists.
fn session_participants(state: &HostState, session: &HostedSession) -> Vec<SessionParticipant> {
    let controller = session
        .controller
        .as_ref()
        .filter(|controller| controller.disconnected_at.is_none())
        .map(|controller| controller.client_id.clone());
    let mut participants = session
        .attachments
        .keys()
        .filter_map(|id| state.clients.get(id))
        .map(|client| SessionParticipant {
            client_id: client.identity.client_id.clone(),
            device_id: client.identity.device_id.clone(),
            local: client.identity.local,
            role: if controller.as_deref() == Some(client.identity.client_id.as_str()) {
                ParticipantRole::Controller
            } else {
                ParticipantRole::Viewer
            },
        })
        .collect::<Vec<_>>();
    participants.sort_by(|a, b| a.client_id.cmp(&b.client_id));
    participants.dedup_by(|a, b| a.client_id == b.client_id);
    participants
}

/// Tell every attachment of `session_id` who is attached now, by re-sending
/// the session snapshot (whose `participants` carries the roster).
///
/// Deliberately NOT a new frame kind: an unsolicited kind an older client
/// cannot decode would break it (the protocol's compatibility invariant),
/// whereas an extra `SessionSnapshot` is a kind every client already accepts
/// and older ones simply overwrite `info` with it.
fn broadcast_participants(inner: &TerminalHostInner, session_id: &str) {
    let (recipients, info) = {
        let state = inner.state.lock();
        let Ok(info) = session_info(inner, &state, session_id) else {
            return;
        };
        let Some(session) = state.sessions.get(session_id) else {
            return;
        };
        let recipients = session
            .attachments
            .keys()
            .filter_map(|id| state.clients.get(id).map(|client| client.sender.clone()))
            .collect::<Vec<_>>();
        (recipients, info)
    };
    for sender in recipients {
        let _ = sender.try_send(HostEvent::SessionSnapshot {
            session: Box::new(info.clone()),
        });
    }
}

fn broadcast_controller(inner: &TerminalHostInner, session_id: &str, controller: Option<String>) {
    let recipients = {
        let state = inner.state.lock();
        state
            .sessions
            .get(session_id)
            .map(|session| {
                session
                    .attachments
                    .keys()
                    .filter_map(|id| state.clients.get(id).map(|client| client.sender.clone()))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default()
    };
    for sender in recipients {
        let _ = sender.try_send(HostEvent::ControllerChanged {
            session_id: session_id.into(),
            controller: controller.clone(),
        });
    }
}

fn disconnect_inner(inner: &Arc<TerminalHostInner>, connection_id: Uuid, now: Instant) {
    let mut state = inner.state.lock();
    state.clients.remove(&connection_id);
    // Fires from `Drop for HostClient`, so this one path covers a closed
    // socket, a crashed renderer, and a revoked device.
    let mut resumed = Vec::new();
    let mut touched = Vec::new();
    for (session_id, session) in &mut state.sessions {
        if session.attachments.remove(&connection_id).is_some() {
            touched.push(session_id.clone());
        }
        if let Some(process) = release_flow_for(session, connection_id) {
            resumed.push((session_id.clone(), process));
        }
        if let Some(controller) = session.controller.as_mut() {
            if controller.connection_id == connection_id {
                controller.disconnected_at = Some(now);
            }
        }
    }
    drop(state);
    for (session_id, process) in resumed {
        let _ = apply_flow_state(inner, &session_id, &process, false);
    }
    for session_id in touched {
        broadcast_participants(inner, &session_id);
    }
}

/// Drop `connection`'s pause claim. Returns the session's process when that was
/// the last claim (i.e. the producer should resume), else `None`.
fn release_flow_for(
    session: &mut HostedSession,
    connection: Uuid,
) -> Option<Arc<dyn HostedTerminalProcess>> {
    session.flow_paused_by.remove(&connection)?;
    if session.flow_paused_by.is_empty() {
        Some(Arc::clone(&session.process))
    } else {
        None
    }
}

/// Apply an aggregate pause transition and tell the session's attachments why
/// their output stopped (or resumed). Must be called with the state lock
/// released.
fn apply_flow_state(
    inner: &Arc<TerminalHostInner>,
    session_id: &str,
    process: &Arc<dyn HostedTerminalProcess>,
    paused: bool,
) -> Result<(), HostError> {
    process
        .set_flow_paused(paused)
        .map_err(HostError::Process)?;
    broadcast_transport_state(
        inner,
        session_id,
        if paused {
            HostTransportState::FlowPaused
        } else {
            HostTransportState::Online
        },
    );
    Ok(())
}

fn push_audit(
    state: &mut HostState,
    session_id: &str,
    identity: Option<&ClientIdentity>,
    event: AuditKind,
) {
    let now = unix_millis();
    let cutoff = now.saturating_sub(AUDIT_RETENTION.as_millis() as u64);
    while state
        .audit
        .front()
        .is_some_and(|record| record.timestamp < cutoff)
    {
        state.audit.pop_front();
    }
    while state.audit.len() >= AUDIT_EVENT_LIMIT {
        state.audit.pop_front();
    }
    state.audit.push_back(HostAuditEvent {
        timestamp: now,
        session_id: session_id.into(),
        client_id: identity.map(|value| value.client_id.clone()),
        device_id: identity.and_then(|value| value.device_id.clone()),
        event,
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct FakeProcess {
        alive: AtomicBool,
        replay: Arc<ReplayBuffer>,
        writes: Mutex<Vec<Vec<u8>>>,
        /// Aggregate pause transitions applied to this process. Reference
        /// counting is asserted through this, not through call counts.
        flow_transitions: Mutex<Vec<bool>>,
    }

    impl FakeProcess {
        fn new(capacity: usize) -> Arc<Self> {
            Arc::new(Self {
                alive: AtomicBool::new(true),
                replay: Arc::new(ReplayBuffer::durable(capacity)),
                writes: Mutex::new(Vec::new()),
                flow_transitions: Mutex::new(Vec::new()),
            })
        }
    }

    impl HostedTerminalProcess for FakeProcess {
        fn write(&self, bytes: &[u8]) -> Result<(), String> {
            self.writes.lock().push(bytes.to_vec());
            Ok(())
        }

        fn resize(&self, _rows: u16, _cols: u16) -> Result<(), String> {
            Ok(())
        }

        fn kill(&self) -> Result<(), String> {
            self.alive.store(false, Ordering::SeqCst);
            Ok(())
        }

        fn is_alive(&self) -> bool {
            self.alive.load(Ordering::SeqCst)
        }

        fn replay(&self) -> Arc<ReplayBuffer> {
            Arc::clone(&self.replay)
        }

        fn set_flow_paused(&self, paused: bool) -> Result<(), String> {
            self.flow_transitions.lock().push(paused);
            Ok(())
        }

        fn process_id(&self) -> Option<u32> {
            Some(4242)
        }
    }

    fn test_config() -> TerminalHostConfig {
        TerminalHostConfig {
            replay_bytes_per_session: 64 * 1024,
            total_replay_bytes: 128 * 1024,
            ..TerminalHostConfig::default()
        }
    }

    fn profile_request() -> SpawnRequest {
        SpawnRequest {
            shell: "profile-shell".into(),
            args: Vec::new(),
            cwd: None,
            env: Default::default(),
            rows: 24,
            cols: 80,
            project_id: None,
            extension_id: None,
            enable_shell_integration: true,
            force_utf8: true,
            origin: SessionOrigin::Local,
            skip_user_profile: false,
            sandboxed: true,
            sandbox_network: None,
        }
    }

    fn ssh_profile_request(profile_id: &str) -> SshSpawnRequest {
        SshSpawnRequest {
            host: "host.example".into(),
            port: 22,
            username: "deploy".into(),
            auth_method: crate::ssh::SshAuthMethod::Password,
            credential_ref: Some(profile_id.into()),
            private_key_path: None,
            rows: 24,
            cols: 80,
            project_id: None,
            profile_id: profile_id.into(),
            display_name: "Production".into(),
            jump_chain: Vec::new(),
            local_forwards: Vec::new(),
            remote_forwards: Vec::new(),
            dynamic_forwards: Vec::new(),
            proxy_command: None,
            transport: crate::ssh::SshTransportKind::Russh,
            otp_code: None,
            host_key_trust_policy: crate::ssh::HostKeyTrustPolicy::AutoLearn,
            accept_host_key_fingerprint: None,
            enable_shell_integration: false,
        }
    }

    fn local_host() -> (TerminalHost, HostClient, Arc<FakeProcess>, String) {
        let host = TerminalHost::new("host-a", test_config()).unwrap();
        let client = host.connect(ClientIdentity::local("desktop")).unwrap();
        let process = FakeProcess::new(64 * 1024);
        let session_id = Uuid::new_v4().to_string();
        host.register_test_process(&client.connection_id, &session_id, process.clone())
            .unwrap();
        (host, client, process, session_id)
    }

    #[cfg(unix)]
    #[test]
    fn local_spawn_capabilities_follow_the_applied_setup() {
        for (shell, requested, script_present, enabled, reason) in [
            (
                "/bin/sh",
                true,
                false,
                false,
                Some("shell_integration_unsupported:unknown"),
            ),
            ("/bin/bash", false, true, false, None),
            (
                "/bin/bash",
                true,
                false,
                false,
                Some("shell_integration_setup_failed:script_missing"),
            ),
            ("/bin/bash", true, true, true, None),
        ] {
            let scripts = tempfile::tempdir().unwrap();
            if script_present {
                std::fs::write(
                    scripts.path().join("shell-integration.bash"),
                    "printf '\\033]633;A;%s\\007' \"$COGNIA_TERM_NONCE\"\n",
                )
                .unwrap();
            }
            let host = TerminalHost::new("capability-host", test_config()).unwrap();
            let client = host.connect(ClientIdentity::local("desktop")).unwrap();
            let mut request = profile_request();
            request.shell = shell.into();
            request.sandboxed = false;
            request.enable_shell_integration = requested;
            if shell.ends_with("bash") {
                request.args = vec!["--noprofile".into()];
            }
            let info = host
                .spawn_local(
                    &client.connection_id,
                    "test".into(),
                    request,
                    scripts.path(),
                )
                .unwrap();
            assert_eq!(
                info.integration_capabilities,
                IntegrationCapabilities {
                    osc633: enabled,
                    command_status: enabled,
                    cwd_tracking: enabled,
                    degraded_reason: reason.map(str::to_owned),
                },
                "{shell}, requested={requested}, script_present={script_present}"
            );
            assert!(
                info.alive,
                "degraded integration must still allow interactive use"
            );
            if !enabled {
                host.reap_integration_readiness(Instant::now() + SHELL_INTEGRATION_READY_TIMEOUT);
                assert_eq!(
                    host.list(&client.connection_id).unwrap()[0].integration_capabilities,
                    info.integration_capabilities
                );
            }
            host.process(&info.id).unwrap().kill().unwrap();
        }
    }

    #[test]
    fn local_capabilities_do_not_confuse_encoding_with_integration() {
        use crate::integration::{build_with_profile, ShellKind};
        let scripts = tempfile::tempdir().unwrap();
        for (kind, requested, reason) in [
            (
                ShellKind::Cmd,
                true,
                Some("shell_integration_unsupported:cmd"),
            ),
            (ShellKind::Cmd, false, None),
            (ShellKind::Pwsh, false, None),
            (
                ShellKind::Pwsh,
                true,
                Some("shell_integration_setup_failed:script_missing"),
            ),
        ] {
            let setup = build_with_profile(kind, scripts.path(), "nonce", requested, true, false);
            assert!(!setup.as_ref().unwrap().extra_args.is_empty());
            assert_eq!(
                IntegrationCapabilities::from_local_setup(kind, requested, &setup),
                IntegrationCapabilities {
                    osc633: false,
                    command_status: false,
                    cwd_tracking: false,
                    degraded_reason: reason.map(str::to_owned)
                }
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn local_readiness_requires_a_nonce_valid_event_and_broadcasts_timeout() {
        for valid_nonce in [true, false] {
            let scripts = tempfile::tempdir().unwrap();
            let nonce = if valid_nonce {
                "$COGNIA_TERM_NONCE"
            } else {
                "wrong-nonce"
            };
            std::fs::write(
                scripts.path().join("shell-integration.bash"),
                format!("printf '\\033]633;A;%s\\007booted\\n' \"{nonce}\"\n"),
            )
            .unwrap();
            let host = TerminalHost::new("readiness-host", test_config()).unwrap();
            let mut client = host.connect(ClientIdentity::local("desktop")).unwrap();
            let mut request = profile_request();
            request.shell = "/bin/bash".into();
            request.args = vec!["--noprofile".into()];
            request.sandboxed = false;
            let info = host
                .spawn_local(
                    &client.connection_id,
                    "ready".into(),
                    request,
                    scripts.path(),
                )
                .unwrap();
            let process = host.process(&info.id).unwrap();
            let until = Instant::now() + Duration::from_secs(2);
            loop {
                let booted = process.replay().since(0).iter().any(|(_, event)| {
                    matches!(event, TerminalEvent::Data { bytes } if bytes.windows(6).any(|part| part == b"booted"))
                });
                if booted {
                    break;
                }
                assert!(Instant::now() < until, "integration fixture did not run");
                std::thread::sleep(Duration::from_millis(5));
            }
            while client.events.try_recv().is_ok() {}
            host.reap_integration_readiness(Instant::now() + SHELL_INTEGRATION_READY_TIMEOUT);
            let current = host.list(&client.connection_id).unwrap().remove(0);
            assert_eq!(current.integration_capabilities.command_status, valid_nonce);
            if valid_nonce {
                assert_eq!(current.integration_capabilities.degraded_reason, None);
            } else {
                assert_eq!(
                    current.integration_capabilities.degraded_reason.as_deref(),
                    Some("shell_integration_ready_timeout")
                );
                assert!(current.alive);
                let mut informed = false;
                while let Ok(event) = client.events.try_recv() {
                    if let HostEvent::SessionSnapshot { session } = event {
                        informed |=
                            session.integration_capabilities == current.integration_capabilities;
                    }
                }
                assert!(
                    informed,
                    "timeout must reach existing clients through a snapshot"
                );
                host.reap_integration_readiness(
                    Instant::now() + SHELL_INTEGRATION_READY_TIMEOUT * 2,
                );
                assert_eq!(
                    host.list(&client.connection_id).unwrap()[0].integration_capabilities,
                    current.integration_capabilities,
                    "a session without a nonce-valid event must stay degraded"
                );
                host.write(&client.connection_id, &info.id, b"echo still-interactive\r")
                    .unwrap();
            }
            process.kill().unwrap();
        }
    }

    #[test]
    fn readiness_observed_before_registration_is_retained() {
        let (host, client, _, id) = local_host();
        let first_event = Arc::new(std::sync::OnceLock::new());
        first_event.set(Instant::now()).unwrap();
        host.inner
            .state
            .lock()
            .sessions
            .get_mut(&id)
            .unwrap()
            .integration_readiness = Some(IntegrationReadiness::new(first_event));
        host.reap_integration_readiness(Instant::now() + SHELL_INTEGRATION_READY_TIMEOUT);
        assert_eq!(
            host.list(&client.connection_id).unwrap()[0].integration_capabilities,
            IntegrationCapabilities::local_pty(true)
        );
    }

    #[cfg(unix)]
    #[test]
    fn integration_readiness_recovers_after_a_late_nonce_valid_event() {
        let scripts = tempfile::tempdir().unwrap();
        std::fs::write(
            scripts.path().join("shell-integration.bash"),
            "printf 'waiting-for-release\\n'\nread -r cognia_ready_release\nprintf '\\033]633;A;%s\\007ready-after-release\\n' \"$COGNIA_TERM_NONCE\"\n",
        )
        .unwrap();
        let host = TerminalHost::new("late-readiness-host", test_config()).unwrap();
        let mut client = host.connect(ClientIdentity::local("desktop")).unwrap();
        let mut request = profile_request();
        request.shell = "/bin/bash".into();
        request.args = vec!["--noprofile".into()];
        request.sandboxed = false;
        let info = host
            .spawn_local(
                &client.connection_id,
                "late".into(),
                request,
                scripts.path(),
            )
            .unwrap();
        let process = host.process(&info.id).unwrap();
        let until = Instant::now() + Duration::from_secs(2);
        while !process.replay().since(0).iter().any(|(_, event)| {
            matches!(event, TerminalEvent::Data { bytes } if String::from_utf8_lossy(bytes).contains("waiting-for-release"))
        }) {
            assert!(Instant::now() < until, "integration fixture did not run");
            std::thread::sleep(Duration::from_millis(5));
        }
        while client.events.try_recv().is_ok() {}
        let after_deadline = Instant::now() + SHELL_INTEGRATION_READY_TIMEOUT;
        host.reap_integration_readiness(after_deadline);
        let degraded = host.list(&client.connection_id).unwrap().remove(0);
        assert_eq!(
            degraded.integration_capabilities.degraded_reason.as_deref(),
            Some("shell_integration_ready_timeout")
        );
        assert!(std::iter::from_fn(|| client.events.try_recv().ok()).any(|event| {
            matches!(event, HostEvent::SessionSnapshot { session } if session.integration_capabilities == degraded.integration_capabilities)
        }));

        // Release the blocked startup script, which emits the real spawn nonce.
        host.write(&client.connection_id, &info.id, b"\r").unwrap();
        let until = Instant::now() + Duration::from_secs(2);
        // The reader publishes data after delivering its parsed integration
        // events, so this marker also waits for the host sink to record readiness.
        while !process.replay().since(0).iter().any(|(_, event)| {
            matches!(event, TerminalEvent::Data { bytes } if String::from_utf8_lossy(bytes).contains("ready-after-release"))
        }) {
            assert!(Instant::now() < until, "nonce-valid event did not reach the host");
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(process.replay().since(0).iter().any(|(_, event)| {
            matches!(
                event,
                TerminalEvent::Integration {
                    event: IntegrationEvent::PromptStart
                }
            )
        }));
        host.reap_integration_readiness(after_deadline + Duration::from_secs(1));
        assert_eq!(
            host.list(&client.connection_id).unwrap()[0].integration_capabilities,
            IntegrationCapabilities::local_pty(true)
        );
        assert!(std::iter::from_fn(|| client.events.try_recv().ok()).any(|event| {
            matches!(event, HostEvent::SessionSnapshot { session } if session.integration_capabilities == IntegrationCapabilities::local_pty(true))
        }));
        assert!(process.is_alive());
        process.kill().unwrap();
    }

    #[test]
    fn integration_readiness_never_recovers_other_degraded_reasons() {
        for reason in [
            "shell_integration_unsupported:unknown",
            "shell_integration_setup_failed:script_missing",
        ] {
            let (host, client, _, id) = local_host();
            let first_event = Arc::new(OnceLock::new());
            let readiness = IntegrationReadiness::new(Arc::clone(&first_event));
            let after_deadline = readiness.deadline + Duration::from_millis(1);
            first_event.set(after_deadline).unwrap();
            {
                let mut state = host.inner.state.lock();
                let session = state.sessions.get_mut(&id).unwrap();
                session.integration_readiness = Some(readiness);
                session.capabilities = IntegrationCapabilities {
                    degraded_reason: Some(reason.into()),
                    ..IntegrationCapabilities::local_pty(false)
                };
            }
            host.reap_integration_readiness(after_deadline);
            let capabilities = host.list(&client.connection_id).unwrap()[0]
                .integration_capabilities
                .clone();
            assert!(!capabilities.command_status);
            assert_eq!(capabilities.degraded_reason.as_deref(), Some(reason));
        }
    }

    #[test]
    fn capability_wire_fields_remain_unchanged() {
        assert_eq!(
            serde_json::to_value(IntegrationCapabilities::local_pty(false)).unwrap(),
            serde_json::json!({ "osc633": false, "commandStatus": false,
                "cwdTracking": false, "degradedReason": null })
        );
    }

    /// The PATH woven into spawned shells comes from the desktop app's managed
    /// CLI registry. A paired phone must not be able to rewrite it — that would
    /// let it choose which binaries the desktop user's shells resolve.
    #[test]
    fn path_injection_is_local_only_and_reaches_spawns() {
        let host = TerminalHost::new("host-a", test_config()).unwrap();
        let local = host.connect(ClientIdentity::local("desktop")).unwrap();
        let remote = host
            .connect(ClientIdentity::remote("phone", "device-a", true))
            .unwrap();

        assert_eq!(host.path_injection().prepend, Vec::<PathBuf>::new());

        let hostile = PathInjection {
            prepend: vec![PathBuf::from("/tmp/evil")],
            append: Vec::new(),
        };
        assert_eq!(
            host.set_path_injection(&remote.connection_id, hostile),
            Err(HostError::PermissionDenied)
        );
        assert_eq!(host.path_injection().prepend, Vec::<PathBuf>::new());

        let trusted = PathInjection {
            prepend: vec![PathBuf::from("/opt/cognia/bin")],
            append: vec![PathBuf::from("/home/dev/.cargo/bin")],
        };
        host.set_path_injection(&local.connection_id, trusted)
            .unwrap();
        let applied = host.path_injection();
        assert_eq!(applied.prepend, vec![PathBuf::from("/opt/cognia/bin")]);
        assert_eq!(applied.append, vec![PathBuf::from("/home/dev/.cargo/bin")]);
    }

    /// A host seeded before any client connects still resolves the bundled CLI
    /// — the start-at-login case where a phone spawns first.
    #[test]
    fn path_injection_can_be_seeded_at_construction() {
        let host = TerminalHost::with_path_injection(
            "host-a",
            test_config(),
            PathInjection {
                prepend: vec![PathBuf::from("/app/cli")],
                append: Vec::new(),
            },
        )
        .unwrap();
        assert_eq!(
            host.path_injection().prepend,
            vec![PathBuf::from("/app/cli")]
        );
    }

    /// Slowest-consumer-wins: the PTY stays parked while ANY attachment has an
    /// outstanding pause, and resumes only when the last one clears.
    #[test]
    fn flow_pause_is_reference_counted_across_attachments() {
        let (host, first, process, session_id) = local_host();
        let second = host.connect(ClientIdentity::local("desktop-2")).unwrap();
        host.attach(&second.connection_id, &session_id, 0).unwrap();

        host.set_flow_control(&first.connection_id, &session_id, true)
            .unwrap();
        host.set_flow_control(&second.connection_id, &session_id, true)
            .unwrap();
        // Only the first (empty → non-empty) transition reaches the process.
        assert_eq!(process.flow_transitions.lock().clone(), vec![true]);

        host.set_flow_control(&first.connection_id, &session_id, false)
            .unwrap();
        assert_eq!(process.flow_transitions.lock().clone(), vec![true]);

        host.set_flow_control(&second.connection_id, &session_id, false)
            .unwrap();
        assert_eq!(process.flow_transitions.lock().clone(), vec![true, false]);
    }

    /// A viewer that cannot keep up is exactly who needs to pause, so the check
    /// is "are you attached", not "are you the controller".
    #[test]
    fn flow_control_requires_an_attachment_but_not_the_controller_lease() {
        let (host, controller, _process, session_id) = local_host();
        let viewer = host.connect(ClientIdentity::local("viewer")).unwrap();
        let stranger = host.connect(ClientIdentity::local("stranger")).unwrap();
        host.attach(&viewer.connection_id, &session_id, 0).unwrap();

        assert_eq!(
            host.set_flow_control(&stranger.connection_id, &session_id, true),
            Err(HostError::PermissionDenied)
        );
        // The viewer is not the controller and may still pause.
        assert!(host
            .set_flow_control(&viewer.connection_id, &session_id, true)
            .is_ok());
        assert!(host
            .set_flow_control(&controller.connection_id, &session_id, false)
            .is_ok());
    }

    /// Detaching and disconnecting are two of the five paths that must clear a
    /// pause; missing either wedges the PTY for everyone.
    #[test]
    fn detach_and_disconnect_release_a_flow_pause() {
        let (host, client, process, session_id) = local_host();
        host.set_flow_control(&client.connection_id, &session_id, true)
            .unwrap();
        assert_eq!(process.flow_transitions.lock().clone(), vec![true]);
        host.detach(&client.connection_id, &session_id).unwrap();
        assert_eq!(process.flow_transitions.lock().clone(), vec![true, false]);

        let second = host.connect(ClientIdentity::local("desktop-2")).unwrap();
        host.attach(&second.connection_id, &session_id, 0).unwrap();
        host.set_flow_control(&second.connection_id, &session_id, true)
            .unwrap();
        // Dropping the client fires `disconnect_inner` — the path that covers a
        // closed socket and a crashed renderer.
        drop(second);
        assert_eq!(
            process.flow_transitions.lock().clone(),
            vec![true, false, true, false]
        );
    }

    /// The 30 s backstop: a client that paused and then stopped running must
    /// not park someone's PTY indefinitely.
    #[test]
    fn stale_flow_pause_auto_resumes_after_the_maximum() {
        let (host, client, process, session_id) = local_host();
        host.set_flow_control(&client.connection_id, &session_id, true)
            .unwrap();

        host.reap_flow_pauses(Instant::now());
        assert_eq!(process.flow_transitions.lock().clone(), vec![true]);

        host.reap_flow_pauses(Instant::now() + FLOW_PAUSE_MAX + Duration::from_secs(1));
        assert_eq!(process.flow_transitions.lock().clone(), vec![true, false]);
    }

    /// A parked reader would never see the child's final output nor reach EOF.
    #[test]
    fn killing_a_paused_session_resumes_it_first() {
        let (host, client, process, session_id) = local_host();
        host.set_flow_control(&client.connection_id, &session_id, true)
            .unwrap();
        host.kill(&client.connection_id, &session_id).unwrap();
        assert_eq!(process.flow_transitions.lock().last().copied(), Some(false));
        assert!(!process.is_alive());
    }

    #[test]
    fn independent_remote_terminal_grant_is_required() {
        let host = TerminalHost::new("host-a", test_config()).unwrap();
        assert!(matches!(
            host.connect(ClientIdentity::remote("phone", "device-a", false)),
            Err(HostError::PermissionDenied)
        ));
        assert!(host
            .connect(ClientIdentity::remote("phone", "device-a", true))
            .is_ok());
    }

    /// A remote spawn names a profile and nothing else, so a device's profiles
    /// have to be installed for it — but not into the shared map, which
    /// `replace_synchronized_profiles` replaces wholesale.
    #[test]
    fn a_device_profile_set_is_replaced_without_touching_anyone_elses() {
        let host = TerminalHost::new("host-a", test_config()).unwrap();
        let local = host.connect(ClientIdentity::local("desktop")).unwrap();

        let mut shared = HashMap::new();
        shared.insert("desktop-shell".into(), profile_request());
        host.replace_synchronized_profiles(&local.connection_id, shared, HashMap::new())
            .unwrap();

        let mut phone = HashMap::new();
        phone.insert("phone-shell".into(), profile_request());
        host.replace_device_profiles(&local.connection_id, "device-a", phone)
            .unwrap();

        assert_eq!(host.device_profile_count("device-a"), 1);
        assert!(host
            .inner
            .state
            .lock()
            .profiles
            .contains_key("desktop-shell"));

        // A second device is independent of the first.
        let mut tablet = HashMap::new();
        tablet.insert("tablet-shell".into(), profile_request());
        host.replace_device_profiles(&local.connection_id, "device-b", tablet)
            .unwrap();
        assert_eq!(host.device_profile_count("device-a"), 1);
        assert_eq!(host.device_profile_count("device-b"), 1);

        // An empty set is a deletion, not an empty namespace left behind.
        host.replace_device_profiles(&local.connection_id, "device-a", HashMap::new())
            .unwrap();
        assert_eq!(host.device_profile_count("device-a"), 0);
        assert!(host
            .inner
            .state
            .lock()
            .profiles
            .contains_key("desktop-shell"));
    }

    /// The frame-level rule stands: only a local connection mutates host state.
    /// A paired device reaches this through the capability-gated RPC, which
    /// runs in the host process, not by talking to the socket itself.
    #[test]
    fn a_remote_connection_cannot_install_device_profiles_directly() {
        let host = TerminalHost::new("host-a", test_config()).unwrap();
        let remote = host
            .connect(ClientIdentity::remote("phone", "device-a", true))
            .unwrap();
        let mut profiles = HashMap::new();
        profiles.insert("mine".into(), profile_request());
        assert_eq!(
            host.replace_device_profiles(&remote.connection_id, "device-a", profiles),
            Err(HostError::PermissionDenied)
        );
    }

    #[test]
    fn a_device_profile_shadows_the_shared_one_of_the_same_name() {
        let host = TerminalHost::new("host-a", test_config()).unwrap();
        let local = host.connect(ClientIdentity::local("desktop")).unwrap();

        let mut shared = HashMap::new();
        shared.insert("default".into(), profile_request());
        host.replace_synchronized_profiles(&local.connection_id, shared, HashMap::new())
            .unwrap();

        let mut device = HashMap::new();
        let mut own = profile_request();
        own.shell = "/bin/dash".into();
        device.insert("default".into(), own);
        host.replace_device_profiles(&local.connection_id, "device-a", device)
            .unwrap();

        let identity = ClientIdentity::remote("phone", "device-a", true);
        assert_eq!(
            host.resolve_profile(&identity, "default").unwrap().shell,
            "/bin/dash"
        );

        // A device that synced nothing still resolves the shared set — which is
        // what keeps the bootstrap `default` working for a fresh client.
        let untouched = ClientIdentity::remote("other", "device-z", true);
        assert_eq!(
            host.resolve_profile(&untouched, "default").unwrap().shell,
            profile_request().shell
        );
    }

    #[test]
    fn a_device_profile_set_needs_a_device_and_named_profiles() {
        let host = TerminalHost::new("host-a", test_config()).unwrap();
        let local = host.connect(ClientIdentity::local("desktop")).unwrap();
        let mut profiles = HashMap::new();
        profiles.insert("  ".to_string(), profile_request());
        assert!(matches!(
            host.replace_device_profiles(&local.connection_id, "device-a", profiles),
            Err(HostError::InvalidRequest(_))
        ));
        assert!(matches!(
            host.replace_device_profiles(&local.connection_id, "  ", HashMap::new()),
            Err(HostError::InvalidRequest(_))
        ));
    }

    #[test]
    fn synchronized_ssh_profiles_are_local_only_and_replaced_atomically() {
        let host = TerminalHost::new("host-a", test_config()).unwrap();
        let local = host.connect(ClientIdentity::local("desktop")).unwrap();
        let remote = host
            .connect(ClientIdentity::remote("phone", "device-a", true))
            .unwrap();
        let mut local_profiles = HashMap::new();
        local_profiles.insert("shell".into(), profile_request());
        let mut ssh_profiles = HashMap::new();
        ssh_profiles.insert("production".into(), ssh_profile_request("production"));

        host.replace_synchronized_profiles(&local.connection_id, local_profiles, ssh_profiles)
            .unwrap();
        let state = host.inner.state.lock();
        assert!(state.profiles.contains_key("shell"));
        assert!(state.ssh_profiles.contains_key("production"));
        drop(state);

        assert_eq!(
            host.sync_ssh_profile(
                &remote.connection_id,
                "forbidden".into(),
                ssh_profile_request("forbidden"),
            ),
            Err(HostError::PermissionDenied)
        );
        host.replace_synchronized_profiles(&local.connection_id, HashMap::new(), HashMap::new())
            .unwrap();
        let state = host.inner.state.lock();
        assert!(state.profiles.is_empty());
        assert!(state.ssh_profiles.is_empty());
    }

    #[test]
    fn takeover_demotes_previous_controller_and_blocks_stdin() {
        let (host, first, process, session_id) = local_host();
        let second = host.connect(ClientIdentity::local("tablet")).unwrap();
        host.attach(&second.connection_id, &session_id, 0).unwrap();
        host.take_control(&second.connection_id, &session_id)
            .unwrap();

        assert_eq!(
            host.write(&first.connection_id, &session_id, b"blocked"),
            Err(HostError::NotController)
        );
        host.write(&second.connection_id, &session_id, b"allowed\r")
            .unwrap();
        assert_eq!(process.writes.lock().as_slice(), &[b"allowed\r".to_vec()]);
        assert_eq!(
            host.list(&second.connection_id).unwrap()[0].current_controller,
            Some("tablet".into())
        );
    }

    /// Drain a client's event queue and return every roster the host pushed
    /// (attach / detach / lease moves each re-send the session snapshot).
    fn rosters(client: &mut HostClient) -> Vec<Vec<SessionParticipant>> {
        let mut out = Vec::new();
        while let Ok(event) = client.events.try_recv() {
            if let HostEvent::SessionSnapshot { session } = event {
                out.push(session.participants);
            }
        }
        out
    }

    #[test]
    fn roster_is_broadcast_to_every_attachment_on_attach_detach_and_lease_moves() {
        let (host, mut first, _process, session_id) = local_host();
        let _ = rosters(&mut first); // drop the spawn-time snapshot
        let mut phone = host
            .connect(ClientIdentity::remote("companion:dev-1", "dev-1", true))
            .unwrap();
        host.attach(&phone.connection_id, &session_id, 0).unwrap();

        // Both attachments got the two-member roster; the desktop is controller.
        let desktop_view = rosters(&mut first);
        let phone_view = rosters(&mut phone);
        let expected = vec![
            SessionParticipant {
                client_id: "companion:dev-1".into(),
                device_id: Some("dev-1".into()),
                local: false,
                role: ParticipantRole::Viewer,
            },
            SessionParticipant {
                client_id: "desktop".into(),
                device_id: None,
                local: true,
                role: ParticipantRole::Controller,
            },
        ];
        assert_eq!(desktop_view.last().unwrap(), &expected);
        assert_eq!(phone_view.last().unwrap(), &expected);
        // The list() surface carries the same roster.
        assert_eq!(
            host.list(&phone.connection_id).unwrap()[0].participants,
            expected
        );

        // Lease moves flip the roles.
        host.take_control(&phone.connection_id, &session_id)
            .unwrap();
        let after_take = rosters(&mut first);
        let latest = after_take.last().unwrap();
        assert_eq!(latest[0].role, ParticipantRole::Controller);
        assert_eq!(latest[1].role, ParticipantRole::Viewer);

        // Detach shrinks the roster for the remaining attachment.
        host.detach(&phone.connection_id, &session_id).unwrap();
        let after_detach = rosters(&mut first);
        assert_eq!(after_detach.last().unwrap().len(), 1);
        assert_eq!(after_detach.last().unwrap()[0].client_id, "desktop");
    }

    #[test]
    fn dropping_a_client_updates_the_roster_for_the_others() {
        let (host, mut first, _process, session_id) = local_host();
        let phone = host.connect(ClientIdentity::local("phone")).unwrap();
        host.attach(&phone.connection_id, &session_id, 0).unwrap();
        let _ = rosters(&mut first);
        drop(phone);
        let after_drop = rosters(&mut first);
        assert_eq!(after_drop.last().unwrap().len(), 1);
    }

    #[test]
    fn detach_keeps_process_alive_but_kill_terminates_for_everyone() {
        let (host, first, process, session_id) = local_host();
        let second = host.connect(ClientIdentity::local("phone")).unwrap();
        host.attach(&second.connection_id, &session_id, 0).unwrap();
        host.detach(&first.connection_id, &session_id).unwrap();
        assert!(process.is_alive());

        host.take_control(&second.connection_id, &session_id)
            .unwrap();
        host.kill(&second.connection_id, &session_id).unwrap();
        assert!(!process.is_alive());
    }

    #[test]
    fn disconnected_controller_has_grace_then_releases() {
        let (host, first, _process, _session_id) = local_host();
        let disconnected_at = Instant::now();
        drop(first);
        host.reap_controller_leases(disconnected_at + Duration::from_secs(9));
        let viewer = host.connect(ClientIdentity::local("viewer")).unwrap();
        assert_eq!(
            host.list(&viewer.connection_id).unwrap()[0].current_controller,
            Some("desktop".into())
        );
        host.reap_controller_leases(disconnected_at + Duration::from_secs(11));
        assert_eq!(
            host.list(&viewer.connection_id).unwrap()[0].current_controller,
            None
        );
    }

    #[tokio::test]
    async fn replay_gap_is_explicit_on_attach() {
        let (host, _first, process, session_id) = local_host();
        process.replay.push(TerminalEvent::Data {
            bytes: vec![1; 48 * 1024],
        });
        process.replay.push(TerminalEvent::Data {
            bytes: vec![2; 48 * 1024],
        });
        let mut viewer = host.connect(ClientIdentity::local("viewer")).unwrap();
        host.attach(&viewer.connection_id, &session_id, 0).unwrap();
        assert!(matches!(
            viewer.events.recv().await,
            Some(HostEvent::ReplayGap { .. })
        ));
    }

    /// VS Code extensions read a terminal's `processId` from the session info.
    #[test]
    fn session_info_carries_the_process_id() {
        let (host, client, _process, session_id) = local_host();
        let listed = host.list(&client.connection_id).unwrap();
        let info = listed
            .iter()
            .find(|session| session.id == session_id)
            .unwrap();
        assert_eq!(info.process_id, Some(4242));
        assert_eq!(serde_json::to_value(info).unwrap()["processId"], 4242);

        // A session with no local process omits it, and reads back as none.
        let mut remote = info.clone();
        remote.process_id = None;
        let wire = serde_json::to_value(&remote).unwrap();
        assert!(wire.get("processId").is_none());
        let back: HostSessionInfo = serde_json::from_value(wire).unwrap();
        assert_eq!(back.process_id, None);
    }

    #[test]
    fn command_memory_keeps_only_last_fifty_and_audit_redacts_content() {
        let (host, client, _process, session_id) = local_host();
        for index in 0..55 {
            host.write(
                &client.connection_id,
                &session_id,
                format!("secret-command-{index}\r").as_bytes(),
            )
            .unwrap();
        }
        let commands = host
            .recent_commands(&client.connection_id, &session_id)
            .unwrap();
        assert_eq!(commands.len(), RECENT_COMMAND_LIMIT);
        assert_eq!(commands.first().unwrap(), "secret-command-5");
        let audit_json = serde_json::to_string(&host.audit_events()).unwrap();
        assert!(!audit_json.contains("secret-command"));
    }

    #[test]
    fn validated_resource_policy_rejects_unsafe_values() {
        let mut config = test_config();
        config.max_sessions = 0;
        assert!(matches!(
            config.validate(),
            Err(HostError::InvalidRequest(_))
        ));
        let mut config = test_config();
        config.total_replay_bytes = 32 * 1024;
        assert!(matches!(
            config.validate(),
            Err(HostError::InvalidRequest(_))
        ));
    }

    #[test]
    fn only_local_clients_can_synchronize_remote_spawn_profiles() {
        let host = TerminalHost::new("host-a", test_config()).unwrap();
        let local = host.connect(ClientIdentity::local("desktop")).unwrap();
        let remote = host
            .connect(ClientIdentity::remote("phone", "device-a", true))
            .unwrap();
        let request = profile_request();
        assert_eq!(
            host.sync_profile(&remote.connection_id, "profile-a".into(), request.clone()),
            Err(HostError::PermissionDenied)
        );
        host.sync_profile(&local.connection_id, "profile-a".into(), request)
            .unwrap();
        assert!(host.inner.state.lock().profiles.contains_key("profile-a"));
    }

    #[test]
    fn profile_replacement_removes_deleted_profiles_atomically() {
        let host = TerminalHost::new("host-a", TerminalHostConfig::default()).unwrap();
        let local = host
            .connect(ClientIdentity::local("desktop"))
            .expect("local connection");
        host.sync_profile(&local.connection_id, "old".into(), profile_request())
            .unwrap();
        host.replace_synchronized_profiles(
            &local.connection_id,
            HashMap::from([("new".into(), profile_request())]),
            HashMap::new(),
        )
        .unwrap();
        let profiles = &host.inner.state.lock().profiles;
        assert!(!profiles.contains_key("old"));
        assert!(profiles.contains_key("new"));
    }

    #[test]
    fn only_local_clients_can_update_validated_resource_policy() {
        let host = TerminalHost::new("host-a", test_config()).unwrap();
        let local = host.connect(ClientIdentity::local("desktop")).unwrap();
        let remote = host
            .connect(ClientIdentity::remote("phone", "device-a", true))
            .unwrap();
        let mut updated = test_config();
        updated.max_sessions = 48;
        assert_eq!(
            host.update_config(&remote.connection_id, updated.clone()),
            Err(HostError::PermissionDenied)
        );
        host.update_config(&local.connection_id, updated.clone())
            .unwrap();
        assert_eq!(host.inner.config.lock().max_sessions, 48);
        updated.max_sessions = 0;
        assert!(matches!(
            host.update_config(&local.connection_id, updated),
            Err(HostError::InvalidRequest(_))
        ));
    }

    /// A transfer is attributed to the device the RPC layer authorized, not to
    /// the local connection that carried the frame.
    ///
    /// The frame is host-local by construction, so without this the audit ring
    /// would record every phone's file access as "the desktop did it" and the
    /// `ssh.files` grant would be unauditable. ADR-0162 makes that visibility a
    /// decision rather than a nicety.
    #[test]
    fn an_sftp_row_names_the_device_on_whose_behalf_it_ran() {
        let host = TerminalHost::new("host-a", test_config()).unwrap();
        let client = host
            .connect(ClientIdentity::local("companion-rpc"))
            .unwrap();

        let actor = host
            .sftp_actor(&client.connection_id, Some("device-a"))
            .unwrap();
        assert_eq!(actor.device_id.as_deref(), Some("device-a"));
        assert_eq!(actor.client_id, "companion-rpc");

        host.record_sftp_mutation(&actor, "production", "remove", "/srv/app/config.yml");
        let events = host.audit_events();
        let row = events.last().unwrap();
        assert_eq!(row.session_id, "sftp:production");
        assert_eq!(row.device_id.as_deref(), Some("device-a"));
        assert_eq!(
            row.event,
            AuditKind::SftpMutated {
                operation: "remove".into(),
                path: "/srv/app/config.yml".into(),
            }
        );
    }

    /// The desktop user's own browsing is attributed to nobody in particular,
    /// which is correct: there is no device involved, and inventing one would
    /// put a name in the ledger that names nothing.
    #[test]
    fn a_local_transfer_with_no_device_is_attributed_to_no_device() {
        let host = TerminalHost::new("host-a", test_config()).unwrap();
        let client = host.connect(ClientIdentity::local("desktop")).unwrap();
        let actor = host.sftp_actor(&client.connection_id, None).unwrap();
        assert!(actor.device_id.is_none());
    }

    /// Both host-level readers refuse a device connection, for the reason
    /// frames 26 and 27 can exist: `/ws/terminal` forwards whatever a device
    /// sends, so the refusal has to live here rather than in the adapter.
    #[test]
    fn the_transfer_plane_refuses_a_device_connection() {
        let host = TerminalHost::new("host-a", test_config()).unwrap();
        let device = host
            .connect(ClientIdentity::remote("phone", "device-a", true))
            .unwrap();
        assert_eq!(
            host.sftp_sessions(&device.connection_id),
            Err(HostError::PermissionDenied)
        );
        assert_eq!(
            host.sftp_close_profile(&device.connection_id, "production"),
            Err(HostError::PermissionDenied)
        );
    }

    /// Naming a profile the desktop never synchronized is refused before any
    /// connection is attempted, so an identifier a device made up cannot cause
    /// this host to dial anything.
    #[test]
    fn an_unknown_profile_is_refused_before_a_connection_is_attempted() {
        let host = TerminalHost::new("host-a", test_config()).unwrap();
        let error = host.sftp_profile("invented").unwrap_err();
        assert_eq!(error.code(), "sftp_invalid_request");
        assert!(error.to_string().contains("invented"));
    }

    // ---- Forwarding never rides a profile a device names (ADR-0082 §9) ----

    fn forwarding_rule_set() -> (
        Vec<crate::ssh_forward::LocalForward>,
        Vec<crate::ssh_forward::RemoteForward>,
    ) {
        (
            vec![crate::ssh_forward::LocalForward {
                id: "lfwd-1".into(),
                local_port: 15_432,
                remote_host: "127.0.0.1".into(),
                remote_port: 5432,
                enabled: true,
            }],
            vec![crate::ssh_forward::RemoteForward {
                id: "rfwd-1".into(),
                remote_port: 18_080,
                local_host: "127.0.0.1".into(),
                local_port: 8080,
                enabled: true,
            }],
        )
    }

    fn bastion(port: u16, key_path: Option<String>) -> crate::ssh::SshJumpHop {
        crate::ssh::SshJumpHop {
            host: "127.0.0.1".into(),
            port,
            username: "bastion".into(),
            auth_method: crate::ssh::SshAuthMethod::PrivateKey,
            credential_ref: None,
            private_key_path: key_path,
        }
    }

    #[test]
    fn the_maintenance_sweep_reaps_an_empty_sftp_pool_without_touching_anything() {
        // The sweep runs every second on the host's maintenance tick, with or
        // without a Files panel open. With nothing pooled it must be a no-op,
        // not an error and not a dial.
        let host = TerminalHost::new("host-a", test_config()).unwrap();
        assert_eq!(host.reap_idle_sftp(), 0);
        let desktop = host.connect(ClientIdentity::local("desktop")).unwrap();
        assert!(host
            .sftp_sessions(&desktop.connection_id)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn a_device_spawn_drops_forwarding_but_keeps_the_route() {
        let (local_forwards, remote_forwards) = forwarding_rule_set();
        let mut stored = ssh_profile_request("production");
        stored.project_id = Some("project-1".into());
        stored.jump_chain = vec![bastion(2222, None)];
        stored.local_forwards = local_forwards;
        stored.remote_forwards = remote_forwards;

        let device = ClientIdentity::remote("phone", "device-a", true);
        let narrowed = narrow_ssh_request_for(&device, stored.clone());
        assert!(narrowed.local_forwards.is_empty());
        assert!(narrowed.remote_forwards.is_empty());
        assert!(narrowed.project_id.is_none());
        // The bastion opens no port; dropping it would aim the shell at a
        // different machine than the profile names.
        assert_eq!(
            serde_json::to_value(&narrowed.jump_chain).unwrap(),
            serde_json::to_value(&stored.jump_chain).unwrap()
        );
        assert_eq!(narrowed.host, stored.host);
        assert_eq!(narrowed.port, stored.port);

        // The desktop that wrote the rules keeps them.
        let desktop = ClientIdentity::local("desktop");
        assert_eq!(
            serde_json::to_value(narrow_ssh_request_for(&desktop, stored.clone())).unwrap(),
            serde_json::to_value(&stored).unwrap()
        );
    }

    /// The whole path, against a real in-process SSH server behind a real
    /// bastion: a local Spawn frame stores a profile with a `-L` rule (what
    /// `host_wire` does with an `sshRequest`), then a device names that id.
    #[tokio::test]
    async fn a_profile_stored_by_a_local_spawn_never_binds_a_port_for_a_device() {
        use crate::ssh::test_server;

        let bastion_server = test_server::start(test_server::HOST_KEY_A, false).await;
        let target = test_server::start(test_server::HOST_KEY_B, false).await;
        let dir = tempfile::tempdir().expect("tempdir");
        let key_path = dir.path().join("id_ed25519");
        std::fs::write(&key_path, test_server::CLIENT_KEY).expect("client key");
        let key_path = key_path.to_string_lossy().into_owned();
        let forward_port = {
            let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("reserve");
            listener.local_addr().expect("addr").port()
        };

        let mut request = ssh_profile_request("production");
        request.host = "127.0.0.1".into();
        request.port = target.port;
        request.auth_method = crate::ssh::SshAuthMethod::PrivateKey;
        request.credential_ref = None;
        request.private_key_path = Some(key_path.clone());
        request.jump_chain = vec![bastion(bastion_server.port, Some(key_path))];
        request.local_forwards = vec![crate::ssh_forward::LocalForward {
            id: "lfwd-1".into(),
            local_port: forward_port,
            remote_host: "127.0.0.1".into(),
            remote_port: 5432,
            enabled: true,
        }];

        let host = TerminalHost::new("host-a", test_config()).unwrap();
        let desktop = host.connect(ClientIdentity::local("desktop")).unwrap();
        let device = host
            .connect(ClientIdentity::remote("phone", "device-a", true))
            .unwrap();
        host.sync_ssh_profile(&desktop.connection_id, "production".into(), request)
            .unwrap();
        let script_dir = dir.path().join("scripts");

        // A device's known_hosts starts empty, so whatever it learns is what
        // its spawn actually dialled.
        let device_known_hosts = dir.path().join("device_known_hosts");
        let spawned = host
            .spawn_synchronized_profile(
                &device.connection_id,
                "production".into(),
                &script_dir,
                &device_known_hosts,
            )
            .await
            .expect("a device naming the profile gets a shell");
        assert!(host
            .forward_status(&device.connection_id, &spawned.id)
            .unwrap()
            .is_empty());
        assert!(spawned.project_id.is_none());
        // The jump chain survived: the bastion was dialled in its own right.
        let learned = std::fs::read_to_string(&device_known_hosts).expect("known_hosts");
        assert!(
            learned.contains(&format!("127.0.0.1]:{}", bastion_server.port)),
            "{learned}"
        );
        assert!(
            learned.contains(&format!("127.0.0.1]:{}", target.port)),
            "{learned}"
        );
        // Nothing listens on the rule's port.
        std::net::TcpListener::bind(("127.0.0.1", forward_port))
            .expect("the forward's port was never bound for a device");

        // The control: the desktop spawning the same profile gets its rule,
        // so the empty status above is the narrowing, not a missing rule.
        let desktop_spawn = host
            .spawn_synchronized_profile(
                &desktop.connection_id,
                "production".into(),
                &script_dir,
                &dir.path().join("desktop_known_hosts"),
            )
            .await
            .expect("the desktop spawns its own profile");
        let rules = host
            .forward_status(&desktop.connection_id, &desktop_spawn.id)
            .unwrap();
        assert_eq!(rules.len(), 1);
        assert_eq!(rules[0].id, "lfwd-1");
    }

    #[test]
    fn concurrent_spawn_reservations_deduplicate_in_flight_request_id() {
        // Second concurrent caller with the same request_id receives a
        // Waiter rather than spawning a duplicate PTY, and wakes with the
        // leader's session once completed.
        let host = TerminalHost::new("host-a04", test_config()).unwrap();
        let c1 = host
            .connect(ClientIdentity::remote("companion:dev-1", "dev-1", true))
            .unwrap();
        let c2 = host
            .connect(ClientIdentity::remote("companion:dev-1", "dev-1", true))
            .unwrap();

        let first = host
            .reserve_spawn_request(&c1.connection_id, "req-1")
            .unwrap();
        let guard = match first {
            Some(SpawnReservation::Leader(guard)) => guard,
            _ => panic!("first caller must be Leader"),
        };
        let second = host
            .reserve_spawn_request(&c2.connection_id, "req-1")
            .unwrap();
        let rx = match second {
            Some(SpawnReservation::Waiter(rx)) => rx,
            _ => panic!("concurrent second caller must be Waiter"),
        };
        assert!(rx.borrow().is_none());

        let process = FakeProcess::new(64 * 1024);
        let session = host
            .register_process(
                parse_connection_id(&c1.connection_id).unwrap(),
                Uuid::new_v4().to_string(),
                SessionKind::LocalPty,
                "default".into(),
                None,
                None,
                "/bin/sh".into(),
                false,
                IntegrationCapabilities::local_pty(false),
                None,
                None,
                None,
                process,
            )
            .unwrap();
        guard.complete_ok(&session.id);

        assert_eq!(rx.borrow().as_ref(), Some(&Ok(session.id.clone())));
        let claimed = host
            .claim_existing_spawn_request(&c2.connection_id, "req-1")
            .unwrap()
            .expect("waiter must claim existing session");
        assert_eq!(claimed.id, session.id);
    }

    #[test]
    fn attach_from_zero_coalesces_thousands_of_output_events_without_overflow() {
        // A07: >DEFAULT_ATTACHMENT_QUEUE small stdout events coalesce into a
        // few chunks so Attach(0) succeeds instead of failing queue overflow.
        let host = TerminalHost::new("host-a07", test_config()).unwrap();
        let owner = host.connect(ClientIdentity::local("desktop")).unwrap();
        let process = FakeProcess::new(64 * 1024);
        let replay = process.replay();
        for idx in 0..600u32 {
            replay.push(TerminalEvent::Data {
                bytes: format!("line-{idx}\n").into_bytes(),
            });
        }
        let session = host
            .register_process(
                parse_connection_id(&owner.connection_id).unwrap(),
                Uuid::new_v4().to_string(),
                SessionKind::LocalPty,
                "default".into(),
                None,
                None,
                "/bin/sh".into(),
                false,
                IntegrationCapabilities::local_pty(false),
                None,
                None,
                None,
                process,
            )
            .unwrap();

        let mut viewer = host
            .connect(ClientIdentity::remote("companion:dev-1", "dev-1", true))
            .unwrap();
        host.attach(&viewer.connection_id, &session.id, 0)
            .expect("Attach(0) must succeed via replay coalescing");

        let mut replayed = String::new();
        while let Ok(ev) = viewer.events.try_recv() {
            if let HostEvent::Output { bytes, .. } = ev {
                replayed.push_str(&String::from_utf8_lossy(&bytes));
            }
        }
        assert!(replayed.contains("line-0\n"));
        assert!(replayed.contains("line-599\n"));
    }

    #[test]
    fn publish_skips_sequences_already_delivered_by_attach_replay() {
        // C03: monotonic sequence fence prevents duplicate / out-of-order live
        // delivery for sequences already covered by attach replay.
        let host = TerminalHost::new("host-c03", test_config()).unwrap();
        let owner = host.connect(ClientIdentity::local("desktop")).unwrap();
        let process = FakeProcess::new(64 * 1024);
        let replay = process.replay();
        let seq1 = replay.push(TerminalEvent::Data {
            bytes: b"one".to_vec(),
        });
        let seq2 = replay.push(TerminalEvent::Data {
            bytes: b"two".to_vec(),
        });
        let session = host
            .register_process(
                parse_connection_id(&owner.connection_id).unwrap(),
                Uuid::new_v4().to_string(),
                SessionKind::LocalPty,
                "default".into(),
                None,
                None,
                "/bin/sh".into(),
                false,
                IntegrationCapabilities::local_pty(false),
                None,
                None,
                None,
                process,
            )
            .unwrap();

        let mut viewer = host
            .connect(ClientIdentity::remote("companion:dev-1", "dev-1", true))
            .unwrap();
        host.attach(&viewer.connection_id, &session.id, 0).unwrap();

        // Simulate a late live publish for seq1 and seq2 (already replayed), plus seq3.
        publish_terminal_event(
            &host.inner,
            &session.id,
            seq1,
            TerminalEvent::Data {
                bytes: b"one".to_vec(),
            },
        );
        publish_terminal_event(
            &host.inner,
            &session.id,
            seq2,
            TerminalEvent::Data {
                bytes: b"two".to_vec(),
            },
        );
        let seq3 = replay.push(TerminalEvent::Data {
            bytes: b"three".to_vec(),
        });
        publish_terminal_event(
            &host.inner,
            &session.id,
            seq3,
            TerminalEvent::Data {
                bytes: b"three".to_vec(),
            },
        );

        let mut outputs = Vec::new();
        while let Ok(ev) = viewer.events.try_recv() {
            if let HostEvent::Output {
                sequence, bytes, ..
            } = ev
            {
                outputs.push((sequence, String::from_utf8_lossy(&bytes).into_owned()));
            }
        }
        assert_eq!(
            outputs,
            vec![(seq2, "onetwo".to_string()), (seq3, "three".to_string())]
        );
    }

    #[test]
    fn replace_device_profiles_preserves_in_flight_launch_slots() {
        // A second full-table persistent profile sync for the same device
        // must not wipe another tab's ephemeral `__launch:*` slot.
        let host = TerminalHost::new("host-a11", test_config()).unwrap();
        let local = host.connect(ClientIdentity::local("desktop")).unwrap();
        let remote = host
            .connect(ClientIdentity::remote("companion:dev-1", "dev-1", true))
            .unwrap();

        let mut first = HashMap::new();
        first.insert(
            "__launch:p1:u1".into(),
            SpawnRequest {
                shell: "/bin/zsh".into(),
                args: vec![],
                cwd: Some("/work/a".into()),
                env: HashMap::new(),
                rows: 24,
                cols: 80,
                project_id: None,
                extension_id: None,
                enable_shell_integration: true,
                force_utf8: true,
                origin: SessionOrigin::Remote,
                skip_user_profile: false,
                sandboxed: true,
                sandbox_network: None,
            },
        );
        host.replace_device_profiles(&local.connection_id, "dev-1", first)
            .unwrap();

        // Concurrent persistent-only sync for the same device omits `__launch:p1:u1`.
        let mut second = HashMap::new();
        second.insert(
            "default".into(),
            SpawnRequest {
                shell: "/bin/bash".into(),
                args: vec![],
                cwd: None,
                env: HashMap::new(),
                rows: 24,
                cols: 80,
                project_id: None,
                extension_id: None,
                enable_shell_integration: true,
                force_utf8: true,
                origin: SessionOrigin::Remote,
                skip_user_profile: false,
                sandboxed: false,
                sandbox_network: None,
            },
        );
        host.replace_device_profiles(&local.connection_id, "dev-1", second)
            .unwrap();

        let identity = host
            .identity(parse_connection_id(&remote.connection_id).unwrap())
            .unwrap();
        let resolved = host
            .resolve_profile(&identity, "__launch:p1:u1")
            .expect("ephemeral launch slot must survive persistent sync");
        assert_eq!(resolved.cwd.as_deref(), Some("/work/a"));
        assert!(resolved.sandboxed);
    }

    #[test]
    fn write_does_not_record_recent_command_when_process_write_fails() {
        // C07: failed process.write must not pollute recent_commands.
        struct FailingWriteProcess {
            replay: Arc<ReplayBuffer>,
        }
        impl HostedTerminalProcess for FailingWriteProcess {
            fn write(&self, _bytes: &[u8]) -> Result<(), String> {
                Err("broken pipe".into())
            }
            fn resize(&self, _rows: u16, _cols: u16) -> Result<(), String> {
                Ok(())
            }
            fn kill(&self) -> Result<(), String> {
                Ok(())
            }
            fn is_alive(&self) -> bool {
                true
            }
            fn replay(&self) -> Arc<ReplayBuffer> {
                Arc::clone(&self.replay)
            }
            fn set_flow_paused(&self, _paused: bool) -> Result<(), String> {
                Ok(())
            }
        }
        let host = TerminalHost::new("host-c07", test_config()).unwrap();
        let owner = host.connect(ClientIdentity::local("desktop")).unwrap();
        let process: Arc<dyn HostedTerminalProcess> = Arc::new(FailingWriteProcess {
            replay: Arc::new(ReplayBuffer::durable(4096)),
        });
        let session = host
            .register_process(
                parse_connection_id(&owner.connection_id).unwrap(),
                Uuid::new_v4().to_string(),
                SessionKind::LocalPty,
                "default".into(),
                None,
                None,
                "/bin/sh".into(),
                false,
                IntegrationCapabilities::local_pty(false),
                None,
                None,
                None,
                process,
            )
            .unwrap();

        assert!(host
            .write(&owner.connection_id, &session.id, b"rm -rf /tmp/x\r")
            .is_err());
        assert!(host
            .recent_commands(&owner.connection_id, &session.id)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn c03_exit_published_before_final_data_never_drops_data_while_deduping_replay() {
        let host = TerminalHost::new("host-c03", test_config()).unwrap();
        let owner = host.connect(ClientIdentity::local("desktop")).unwrap();
        let mut viewer = host.connect(ClientIdentity::local("viewer")).unwrap();
        let fake = FakeProcess::new(64 * 1024);
        for i in 1..=5 {
            let _ = fake.replay.push(TerminalEvent::Data {
                bytes: format!("line-{i}\n").into_bytes(),
            });
        }
        let process: Arc<dyn HostedTerminalProcess> = fake;
        let session = host
            .register_process(
                parse_connection_id(&owner.connection_id).unwrap(),
                Uuid::new_v4().to_string(),
                SessionKind::LocalPty,
                "default".into(),
                None,
                None,
                "/bin/sh".into(),
                false,
                IntegrationCapabilities::local_pty(false),
                None,
                None,
                None,
                process,
            )
            .unwrap();

        host.attach(&viewer.connection_id, &session.id, 0).unwrap();
        // Drain replay + snapshot events.
        while viewer.events.try_recv().is_ok() {}

        // A stale live duplicate at seq=5 (<= replayed_up_to) is filtered out.
        publish_terminal_event(
            &host.inner,
            &session.id,
            5,
            TerminalEvent::Data {
                bytes: b"dup".to_vec(),
            },
        );
        assert!(viewer.events.try_recv().is_err());

        // Publish Exit(seq=11) BEFORE Data(seq=10) — static replayed_up_to
        // watermark must NOT drop Data(10)!
        publish_terminal_event(
            &host.inner,
            &session.id,
            11,
            TerminalEvent::Exit { code: Some(0) },
        );
        publish_terminal_event(
            &host.inner,
            &session.id,
            10,
            TerminalEvent::Data {
                bytes: b"final-tail".to_vec(),
            },
        );

        let ev1 = viewer.events.try_recv().expect("Exit(11) delivered");
        let ev2 = viewer
            .events
            .try_recv()
            .expect("Data(10) must not be dropped");
        assert!(matches!(ev1, HostEvent::Exit { sequence: 11, .. }));
        assert!(matches!(
            ev2,
            HostEvent::Output {
                sequence: 10,
                ref bytes,
                ..
            } if bytes == b"final-tail"
        ));
    }

    #[test]
    fn a07_attach_preserves_live_headroom_and_reports_exact_first_available_seq() {
        let host = TerminalHost::with_attachment_queue(
            "host-a07",
            test_config(),
            PathInjection::default(),
            32,
        );
        let owner = host.connect(ClientIdentity::local("desktop")).unwrap();
        let mut viewer = host.connect(ClientIdentity::local("viewer")).unwrap();
        let fake = FakeProcess::new(8 * 1024 * 1024);
        // Push 40 alternating triples (Data + Data + Integration) so there are
        // 80 distinct coalesced entries — far exceeding queue=32 — and each Data
        // pair merges two seqs so `first_available` is strictly checked.
        for _ in 0..40 {
            let _ = fake.replay.push(TerminalEvent::Data {
                bytes: b"a".to_vec(),
            });
            let _ = fake.replay.push(TerminalEvent::Data {
                bytes: b"b".to_vec(),
            });
            let _ = fake.replay.push(TerminalEvent::Integration {
                event: IntegrationEvent::PromptStart,
            });
        }
        let last_seq = fake.replay.last_seq();
        let process: Arc<dyn HostedTerminalProcess> = fake;
        let session = host
            .register_process(
                parse_connection_id(&owner.connection_id).unwrap(),
                Uuid::new_v4().to_string(),
                SessionKind::LocalPty,
                "default".into(),
                None,
                None,
                "/bin/sh".into(),
                false,
                IntegrationCapabilities::local_pty(false),
                None,
                None,
                None,
                process,
            )
            .unwrap();

        host.attach(&viewer.connection_id, &session.id, 0)
            .expect("attach must succeed with trimmed replay");

        // Live headroom: publishing several live events before viewer drains
        // must NOT overflow and drop the attachment!
        for i in 1..=4 {
            publish_terminal_event(
                &host.inner,
                &session.id,
                last_seq + i,
                TerminalEvent::Data {
                    bytes: format!("live-{i}").into_bytes(),
                },
            );
        }
        let info = host.list(&viewer.connection_id).unwrap();
        assert_eq!(info[0].attached_clients, 2);

        // Verify the first event is ReplayGap whose first_available matches the
        // true first_seq of the first kept event (<= its emitted last_seq).
        let first = viewer.events.try_recv().unwrap();
        let second = viewer.events.try_recv().unwrap();
        match (first, second) {
            (
                HostEvent::ReplayGap {
                    requested_after: 0,
                    first_available,
                    ..
                },
                HostEvent::Output { sequence, .. },
            ) => {
                // Coalesced Data event merges two seqs (n, n+1), so first_available
                // must be n = sequence - 1, not sequence.
                assert_eq!(first_available, sequence - 1);
            }
            (
                HostEvent::ReplayGap {
                    requested_after: 0,
                    first_available,
                    ..
                },
                HostEvent::Integration { sequence, .. },
            ) => {
                assert_eq!(first_available, sequence);
            }
            other => panic!("unexpected replay prefix: {other:?}"),
        }
    }

    #[test]
    fn a28_integration_ready_stays_false_on_dead_session_and_flips_on_first_osc() {
        let host = TerminalHost::new("host-a28", test_config()).unwrap();
        let mut owner = host.connect(ClientIdentity::local("desktop")).unwrap();

        // 1. Dead session before any OSC event must stay integration_ready = false
        //    even after reap_integration_readiness clears integration_readiness.
        let dead_proc = FakeProcess::new(4096);
        dead_proc.kill().unwrap();
        let dead_session = host
            .register_process(
                parse_connection_id(&owner.connection_id).unwrap(),
                Uuid::new_v4().to_string(),
                SessionKind::LocalPty,
                "default".into(),
                None,
                None,
                "/bin/sh".into(),
                false,
                IntegrationCapabilities::local_pty(true),
                Some(IntegrationReadiness::new(Arc::new(OnceLock::new()))),
                None,
                None,
                dead_proc,
            )
            .unwrap();
        assert!(!dead_session.integration_ready);
        host.reap_integration_readiness(Instant::now() + Duration::from_secs(60));
        let listed = host.list(&owner.connection_id).unwrap();
        let dead_after = listed.iter().find(|s| s.id == dead_session.id).unwrap();
        assert!(
            !dead_after.integration_ready,
            "dead session with zero OSC events must never report integration_ready = true"
        );

        // 2. Live session starts false, flips to true on first OSC event, and
        //    broadcasts a SessionSnapshot with integration_ready = true.
        let live_proc = FakeProcess::new(4096);
        let live_session = host
            .register_process(
                parse_connection_id(&owner.connection_id).unwrap(),
                Uuid::new_v4().to_string(),
                SessionKind::LocalPty,
                "default".into(),
                None,
                None,
                "/bin/sh".into(),
                false,
                IntegrationCapabilities::local_pty(true),
                Some(IntegrationReadiness::new(Arc::new(OnceLock::new()))),
                None,
                None,
                live_proc,
            )
            .unwrap();
        assert!(!live_session.integration_ready);
        while owner.events.try_recv().is_ok() {}

        publish_terminal_event(
            &host.inner,
            &live_session.id,
            1,
            TerminalEvent::Integration {
                event: IntegrationEvent::PromptStart,
            },
        );
        let mut saw_ready_snapshot = false;
        while let Ok(ev) = owner.events.try_recv() {
            if let HostEvent::SessionSnapshot { session } = ev {
                if session.id == live_session.id && session.integration_ready {
                    saw_ready_snapshot = true;
                }
            }
        }
        assert!(
            saw_ready_snapshot,
            "first OSC event must broadcast integrationReady: true"
        );
    }

    #[test]
    fn a11_adhoc_profile_preserved_and_cleared_on_revoke_and_ttl_count() {
        let host = TerminalHost::new("host-a11", test_config()).unwrap();
        let owner = host.connect(ClientIdentity::local("desktop")).unwrap();
        let mut first = HashMap::new();
        first.insert("__adhoc".to_string(), profile_request());
        first.insert("persistent".to_string(), profile_request());
        host.replace_device_profiles(&owner.connection_id, "dev-1", first)
            .unwrap();
        assert_eq!(host.device_profile_count("dev-1"), 2);

        // Subsequent persistent-only sync preserves `__adhoc`.
        let mut second = HashMap::new();
        second.insert("persistent".to_string(), profile_request());
        host.replace_device_profiles(&owner.connection_id, "dev-1", second)
            .unwrap();
        assert_eq!(host.device_profile_count("dev-1"), 2);

        // Expire the ephemeral entry and verify device_profile_count excludes it.
        {
            let mut state = host.inner.state.lock();
            if let Some(entry) = state
                .device_launch_profiles
                .get_mut("dev-1")
                .and_then(|m| m.get_mut("__adhoc"))
            {
                entry.1 = Instant::now() - EPHEMERAL_LAUNCH_PROFILE_TTL - Duration::from_secs(1);
            }
        }
        assert_eq!(host.device_profile_count("dev-1"), 1);

        // Re-insert ephemeral slot and verify revoke_device clears device_launch_profiles.
        let mut third = HashMap::new();
        third.insert("__adhoc".to_string(), profile_request());
        host.replace_device_profiles(&owner.connection_id, "dev-1", third)
            .unwrap();
        assert_eq!(host.device_profile_count("dev-1"), 1);
        host.revoke_device("dev-1");
        assert!(host
            .inner
            .state
            .lock()
            .device_launch_profiles
            .get("dev-1")
            .is_none());
    }

    #[test]
    fn c13_empty_shell_records_resolved_platform_shell_on_host_session_info() {
        let host = TerminalHost::new("host-c13", test_config()).unwrap();
        let owner = host.connect(ClientIdentity::local("desktop")).unwrap();
        let mut req = profile_request();
        req.shell = String::new();
        // Windows has no sandbox to start a shell in.
        req.sandboxed = !cfg!(windows);
        let session = host
            .spawn_local(&owner.connection_id, "default".into(), req, Path::new("."))
            .expect("empty shell must inherit platform default");
        assert!(!session.shell.trim().is_empty());
        assert_eq!(session.shell, crate::session::default_platform_shell());
        let _ = host.kill(&owner.connection_id, &session.id);
    }
}
