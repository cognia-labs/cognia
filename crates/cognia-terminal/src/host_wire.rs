//! Length-delimited terminal-host stream dispatcher.
//!
//! Local sockets, named pipes, WebSockets, and WebRTC adapters all terminate
//! in the same [`TerminalFrame`] command loop. Authentication happens before
//! entering this module; this layer owns command validation and host calls.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use uuid::Uuid;

use crate::host::{
    ClientIdentity, HostError, HostEvent, HostSessionInfo, TerminalHost, TerminalHostConfig,
};
use crate::host_capabilities::{host_capabilities, TerminalHostCapabilities};
use crate::protocol::{FrameKind, TerminalFrame, HEADER_LEN, MAX_FRAME_PAYLOAD};
use crate::session::{PathInjection, SpawnRequest};
use crate::ssh::SshSpawnRequest;
use crate::ssh_forward::ForwardStatus;

const MAX_WIRE_FRAME: usize = HEADER_LEN + MAX_FRAME_PAYLOAD;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpawnPayload {
    profile_id: String,
    #[serde(default)]
    request_id: Option<String>,
    request: Option<SpawnRequest>,
    ssh_request: Option<SshSpawnRequest>,
    workspace_env: Option<crate::session::WorkspaceEnvResolution>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttachPayload {
    resume_after: u64,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HelloPayload {
    config: Option<TerminalHostConfig>,
    profiles: Option<Vec<ProfilePayload>>,
    ssh_profiles: Option<Vec<SshProfilePayload>>,
    path_injection: Option<PathInjectionPayload>,
    /// Install `profiles` as the set owned by this paired device instead of
    /// replacing the shared one.
    ///
    /// Only the host process sends this, servicing an authenticated
    /// `terminal_host_sync_profiles` RPC — the frame is still refused unless
    /// the connection is local, so a paired client cannot reach it by talking
    /// to the socket itself. It exists because a remote spawn names a profile
    /// and nothing else, which used to leave a headless host with only its
    /// bootstrap `default` and every configured profile id unknown.
    on_behalf_of_device: Option<String>,
}

/// Wire form of [`PathInjection`].
///
/// Directories travel as `String`, not `PathBuf`: serde's `PathBuf` impl
/// *errors* on a non-UTF-8 path, which would fail the whole hello — config,
/// profiles and all — because of one odd `$HOME`. The sender drops
/// unrepresentable entries instead, so everything else still syncs.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PathInjectionPayload {
    #[serde(default)]
    prepend: Vec<String>,
    #[serde(default)]
    append: Vec<String>,
}

impl From<PathInjectionPayload> for PathInjection {
    fn from(payload: PathInjectionPayload) -> Self {
        Self {
            prepend: payload.prepend.into_iter().map(PathBuf::from).collect(),
            append: payload.append.into_iter().map(PathBuf::from).collect(),
        }
    }
}

/// Capabilities this host build understands, advertised in the hello ack.
///
/// The bridge reuses an already-running host, which may be an older binary
/// installed as a login service — clients check this list before sending a
/// command that an older host would reject as an unknown frame kind.
const PROTOCOL_FEATURES: &[&str] = &[
    "pathInjection",
    "flowControl",
    "history",
    "sshForwarding",
    "workspaceEnvBridge",
    "idempotentSpawn",
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProfilePayload {
    profile_id: String,
    request: SpawnRequest,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SshProfilePayload {
    profile_id: String,
    request: SshSpawnRequest,
}

#[derive(Debug, Deserialize)]
struct ResizePayload {
    rows: u16,
    cols: u16,
}

#[derive(Debug, Deserialize)]
struct FlowControlPayload {
    paused: bool,
}

/// Read the forwards, or change one and read them back.
///
/// A toggle answers with the same snapshot a plain read would, so the UI never
/// has to guess what its own change did — it gets the post-change truth in the
/// reply it was already waiting for.
#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum SshForwardControlPayload {
    Status,
    #[serde(rename_all = "camelCase")]
    SetEnabled {
        forward_id: String,
        enabled: bool,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SshForwardSnapshotPayload {
    forwards: Vec<ForwardStatus>,
}

/// Client to host, frame 26. Host-local only (ADR-0162).
///
/// `onBehalfOfDevice` is the attribution the RPC layer supplies after it has
/// authorized the caller. It is safe as an argument precisely because
/// `TerminalHost::sftp_actor` refuses this frame on a non-local connection, so
/// nothing a paired device can send ever reaches it.
#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum SftpControlPayload {
    Sessions,
    #[serde(rename_all = "camelCase")]
    ListDir {
        profile_id: String,
        path: String,
        on_behalf_of_device: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Stat {
        profile_id: String,
        path: String,
        on_behalf_of_device: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Realpath {
        profile_id: String,
        path: String,
        on_behalf_of_device: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    CreateDir {
        profile_id: String,
        path: String,
        on_behalf_of_device: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Rename {
        profile_id: String,
        from: String,
        to: String,
        on_behalf_of_device: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Remove {
        profile_id: String,
        path: String,
        #[serde(default)]
        is_dir: bool,
        on_behalf_of_device: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ReadChunk {
        profile_id: String,
        path: String,
        offset: u64,
        length: usize,
        on_behalf_of_device: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    TruncateOrCreate {
        profile_id: String,
        path: String,
        on_behalf_of_device: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    WriteChunk {
        profile_id: String,
        path: String,
        offset: u64,
        /// Base64. JSON has no byte string, and a number array would cost
        /// roughly four bytes on the wire per byte transferred.
        data: String,
        on_behalf_of_device: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    CloseProfile {
        profile_id: String,
    },
}

/// Host to client, frame 27.
///
/// An SFTP failure comes back as `failed` rather than as an error frame. A
/// server answering "permission denied" for `/etc/shadow` is a *result*: the
/// call reached the machine and the machine said no. Reporting it as a protocol
/// error would merge it with "this frame is malformed", and the RPC layer needs
/// the code to tell a caller which of the two happened.
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum SftpSnapshotPayload {
    Entries {
        entries: Vec<crate::sftp::SftpEntry>,
    },
    Entry {
        entry: crate::sftp::SftpEntry,
    },
    Path {
        path: String,
    },
    Chunk {
        /// Base64, and shorter than requested at end of file.
        data: String,
        eof: bool,
    },
    #[serde(rename_all = "camelCase")]
    Written {
        /// The host's write head after this chunk, which is the client's
        /// resume point.
        write_head: u64,
    },
    Sessions {
        sessions: Vec<crate::sftp::SftpSessionInfo>,
    },
    Closed {
        closed: usize,
    },
    Ok,
    Failed {
        code: &'static str,
        message: String,
    },
}

impl SftpSnapshotPayload {
    fn from_failure(error: crate::sftp::SftpError) -> Self {
        Self::Failed {
            code: error.code(),
            message: error.to_string(),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TransportStatePayload {
    state: crate::host::HostTransportState,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AckPayload<'a> {
    ok: bool,
    host_id: String,
    protocol_features: &'static [&'static str],
    /// Present on the hello ack and the host snapshot only.
    ///
    /// Every other ack answers a hot command (`Resize` fires on each window
    /// drag), and a remote client only needs this once per connection — so it
    /// rides the two frames it is already guaranteed to see before it can
    /// spawn anything, and nowhere else.
    #[serde(skip_serializing_if = "Option::is_none")]
    host: Option<&'a TerminalHostCapabilities>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HostSnapshotPayload<'a, T> {
    host_id: String,
    sessions: T,
    /// See [`AckPayload::host`]. Carried here too because reattaching after a
    /// page reload lists before it spawns, and that path never sends a hello.
    host: Option<&'a TerminalHostCapabilities>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorPayload {
    code: crate::protocol::TerminalErrorCode,
    message: String,
}

pub async fn serve_host_stream<S>(
    mut stream: S,
    host: TerminalHost,
    identity: ClientIdentity,
    script_dir: PathBuf,
    known_hosts_path: PathBuf,
) -> Result<(), String>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let workspace_env_bridge = identity.workspace_env_bridge && !identity.local;
    let mut client = host.connect(identity).map_err(|error| error.to_string())?;
    loop {
        tokio::select! {
            incoming = read_frame(&mut stream) => {
                let Some(frame) = incoming? else {
                    return Ok(());
                };
                let response = if workspace_env_bridge && frame.kind == FrameKind::Spawn {
                    dispatch_workspace_spawn(&mut stream, &host, &client.connection_id, frame, &script_dir, &known_hosts_path).await
                } else {
                    dispatch_command(&host, &client.connection_id, frame, &script_dir, &known_hosts_path).await
                };
                match response {
                    Ok(frames) => {
                        for frame in frames {
                            write_frame(&mut stream, &frame).await?;
                        }
                    }
                    Err((sequence, session_id, error)) => {
                        write_frame(&mut stream, &error_frame(sequence, session_id, error)).await?;
                    }
                }
            }
            event = client.events.recv() => {
                let Some(event) = event else {
                    return Ok(());
                };
                write_frame(&mut stream, &host_event_frame(event)?).await?;
            }
        }
    }
}

const IN_FLIGHT_SPAWN_WAIT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

async fn await_in_flight_spawn(
    host: &TerminalHost,
    connection_id: &str,
    mut rx: tokio::sync::watch::Receiver<Option<Result<String, HostError>>>,
) -> Result<HostSessionInfo, HostError> {
    let waited =
        tokio::time::timeout(IN_FLIGHT_SPAWN_WAIT_TIMEOUT, rx.wait_for(|v| v.is_some())).await;
    match waited {
        Ok(Ok(guard)) => match guard.as_ref() {
            Some(Ok(session_id)) => host.claim_spawned_session(connection_id, session_id),
            Some(Err(error)) => Err(error.clone()),
            None => Err(HostError::Process("spawn failed".into())),
        },
        Ok(Err(_)) => Err(HostError::Process(
            "concurrent terminal spawn was cancelled".into(),
        )),
        Err(_) => Err(HostError::Process(
            "timed out waiting for concurrent terminal spawn".into(),
        )),
    }
}

async fn execute_spawn_payload(
    host: &TerminalHost,
    connection_id: &str,
    payload: SpawnPayload,
    script_dir: &Path,
    known_hosts_path: &Path,
) -> Result<HostSessionInfo, HostError> {
    match (payload.request, payload.ssh_request) {
        (Some(request), None) => {
            let host = host.clone();
            let connection_id = connection_id.to_owned();
            let script_dir = script_dir.to_owned();
            tokio::task::spawn_blocking(move || {
                host.spawn_local_with_workspace_env(
                    &connection_id,
                    payload.profile_id,
                    request,
                    &script_dir,
                    payload.workspace_env,
                )
            })
            .await
            .unwrap_or_else(|error| {
                Err(HostError::Process(format!(
                    "terminal spawn task failed: {error}"
                )))
            })
        }
        (None, Some(request)) => {
            match host.sync_ssh_profile(connection_id, payload.profile_id.clone(), request) {
                Ok(()) => {
                    host.spawn_synchronized_profile(
                        connection_id,
                        payload.profile_id,
                        script_dir,
                        known_hosts_path,
                    )
                    .await
                }
                Err(error) => Err(error),
            }
        }
        (None, None) if payload.workspace_env.is_some() => Err(HostError::PermissionDenied),
        (None, None) => {
            host.spawn_synchronized_profile(
                connection_id,
                payload.profile_id,
                script_dir,
                known_hosts_path,
            )
            .await
        }
        (Some(_), Some(_)) => Err(HostError::InvalidRequest(
            "spawn accepts either a local PTY request or an SSH request".into(),
        )),
    }
}

fn settle_spawn_guard(
    host: &TerminalHost,
    connection_id: &str,
    request_id: Option<&str>,
    guard: Option<crate::host::InFlightSpawnGuard>,
    result: &Result<HostSessionInfo, HostError>,
) {
    match (result, guard) {
        (Ok(session), Some(guard)) => guard.complete_ok(&session.id),
        (Err(error), Some(guard)) => guard.complete_err(error.clone()),
        (Ok(session), None) => {
            if let Some(req_id) = request_id {
                let _ = host.record_spawn_request(connection_id, req_id, &session.id);
            }
        }
        (Err(_), None) => {}
    }
}

/// Resolve a pinned profile through the owning native app immediately before
/// spawn. The socket identity negotiated this exchange before any renderer
/// frames arrive; only the native proxy ever sees these two internal kinds.
async fn dispatch_workspace_spawn<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    host: &TerminalHost,
    connection_id: &str,
    frame: TerminalFrame,
    script_dir: &Path,
    known_hosts_path: &Path,
) -> Result<Vec<TerminalFrame>, (u64, Uuid, HostError)> {
    let sequence = frame.sequence;
    let session_id = frame.session_id;
    let failure = |error| (sequence, session_id, error);
    let payload = parse_json::<SpawnPayload>(&frame.payload).map_err(failure)?;
    let request_id = payload.request_id.clone();
    // A04: reserve atomically on the workspace-env bridge path too so concurrent
    // remote streams sharing `request_id` join one PTY instead of spawning two.
    let reservation = match request_id.as_deref() {
        Some(req_id) => host
            .reserve_spawn_request(connection_id, req_id)
            .map_err(failure)?,
        None => None,
    };
    let session = match reservation {
        Some(crate::host::SpawnReservation::Existing(existing)) => existing,
        Some(crate::host::SpawnReservation::Waiter(rx)) => {
            await_in_flight_spawn(host, connection_id, rx)
                .await
                .map_err(failure)?
        }
        leader_opt => {
            let guard = match leader_opt {
                Some(crate::host::SpawnReservation::Leader(guard)) => Some(guard),
                _ => None,
            };
            let spawned: Result<HostSessionInfo, HostError> = if payload.request.is_some()
                || payload.ssh_request.is_some()
                || payload.workspace_env.is_some()
            {
                execute_spawn_payload(host, connection_id, payload, script_dir, known_hosts_path)
                    .await
            } else {
                match host.workspace_spawn_request(connection_id, &payload.profile_id) {
                    Ok(None) => {
                        execute_spawn_payload(
                            host,
                            connection_id,
                            payload,
                            script_dir,
                            known_hosts_path,
                        )
                        .await
                    }
                    Err(error) => Err(error),
                    Ok(Some(mut request)) => {
                        let correlation = Uuid::new_v4();
                        let bridge_result: Result<HostSessionInfo, HostError> = async {
                            let query = json_frame(
                                FrameKind::WorkspaceEnvQuery,
                                correlation,
                                sequence,
                                &request,
                            )
                            .map_err(HostError::InvalidRequest)?;
                            write_frame(stream, &query)
                                .await
                                .map_err(HostError::Process)?;
                            let reply = tokio::time::timeout(
                                crate::host_client::REQUEST_TIMEOUT,
                                read_frame(stream),
                            )
                            .await
                            .map_err(|_| {
                                HostError::Process("workspace environment bridge timed out".into())
                            })?
                            .map_err(HostError::Process)?
                            .ok_or_else(|| {
                                HostError::Process(
                                    "workspace environment bridge disconnected".into(),
                                )
                            })?;
                            if reply.kind != FrameKind::WorkspaceEnvResult
                                || reply.sequence != sequence
                                || reply.session_id != correlation
                            {
                                return Err(HostError::PermissionDenied);
                            }
                            let resolved = parse_json::<
                                Result<crate::session::WorkspaceEnvResolution, String>,
                            >(&reply.payload)?
                            .map_err(HostError::Process)?;
                            resolved.apply(&mut request).map_err(HostError::Process)?;
                            let spawn_host = host.clone();
                            let spawn_connection = connection_id.to_owned();
                            let spawn_scripts = script_dir.to_owned();
                            tokio::task::spawn_blocking(move || {
                                spawn_host.spawn_resolved_remote_profile(
                                    &spawn_connection,
                                    payload.profile_id,
                                    request,
                                    &spawn_scripts,
                                )
                            })
                            .await
                            .map_err(|error| {
                                HostError::Process(format!("terminal spawn task failed: {error}"))
                            })?
                        }
                        .await;
                        bridge_result
                    }
                }
            };
            settle_spawn_guard(host, connection_id, request_id.as_deref(), guard, &spawned);
            spawned.map_err(failure)?
        }
    };
    let response = json_frame(
        FrameKind::SessionSnapshot,
        Uuid::parse_str(&session.id).unwrap_or(Uuid::nil()),
        sequence,
        &session,
    )
    .map_err(|reason| failure(HostError::InvalidRequest(reason)))?;
    Ok(vec![response])
}

async fn dispatch_command(
    host: &TerminalHost,
    connection_id: &str,
    frame: TerminalFrame,
    script_dir: &Path,
    known_hosts_path: &Path,
) -> Result<Vec<TerminalFrame>, (u64, Uuid, HostError)> {
    let sequence = frame.sequence;
    let session_id = frame.session_id;
    let result: Result<TerminalFrame, HostError> = match frame.kind {
        FrameKind::Hello => {
            let payload = if frame.payload.is_empty() {
                Ok(HelloPayload::default())
            } else {
                parse_json::<HelloPayload>(&frame.payload)
            };
            payload.and_then(|payload| {
                if let Some(config) = payload.config {
                    host.update_config(connection_id, config)?;
                }
                if let Some(path) = payload.path_injection {
                    host.set_path_injection(connection_id, path.into())?;
                }
                match payload.on_behalf_of_device.as_deref() {
                    // A device's set is replaced within its own namespace, so a
                    // phone syncing cannot erase the desktop user's profiles —
                    // which folding both into the shared map would do on every
                    // sync, because that map is replaced wholesale.
                    Some(device_id) => {
                        if payload.ssh_profiles.is_some() {
                            return Err(HostError::InvalidRequest(
                                "SSH profiles cannot be synchronized on behalf of a device".into(),
                            ));
                        }
                        host.replace_device_profiles(
                            connection_id,
                            device_id,
                            payload
                                .profiles
                                .unwrap_or_default()
                                .into_iter()
                                .map(|profile| (profile.profile_id, profile.request))
                                .collect::<HashMap<_, _>>(),
                        )?;
                    }
                    None => {
                        if payload.profiles.is_some() {
                            host.replace_synchronized_profiles(
                                connection_id,
                                payload
                                    .profiles
                                    .unwrap_or_default()
                                    .into_iter()
                                    .map(|profile| (profile.profile_id, profile.request))
                                    .collect::<HashMap<_, _>>(),
                                payload
                                    .ssh_profiles
                                    .unwrap_or_default()
                                    .into_iter()
                                    .map(|profile| (profile.profile_id, profile.request))
                                    .collect::<HashMap<_, _>>(),
                            )?;
                        } else if let Some(ssh_profiles) = payload.ssh_profiles {
                            host.replace_synchronized_ssh_profiles(
                                connection_id,
                                ssh_profiles
                                    .into_iter()
                                    .map(|profile| (profile.profile_id, profile.request))
                                    .collect::<HashMap<_, _>>(),
                            )?;
                        }
                    }
                }
                hello_ack_frame(host, session_id, sequence)
            })
        }
        FrameKind::List => host.list(connection_id).and_then(|sessions| {
            json_frame(
                FrameKind::HostSnapshot,
                session_id,
                sequence,
                &HostSnapshotPayload {
                    host_id: host.host_id().to_string(),
                    sessions,
                    host: Some(host_capabilities()),
                },
            )
            .map_err(HostError::InvalidRequest)
        }),
        FrameKind::Spawn => match parse_json::<SpawnPayload>(&frame.payload) {
            Ok(payload) => {
                let request_id = payload.request_id.clone();
                // A04: atomically reserve the `request_id` slot before spawning
                // so concurrent streams with the same id join one PTY instead
                // of spawning duplicates.
                let reservation = match request_id.as_deref() {
                    Some(req_id) => host.reserve_spawn_request(connection_id, req_id),
                    None => Ok(None),
                };
                let outcome = match reservation {
                    Err(error) => Err(error),
                    Ok(Some(crate::host::SpawnReservation::Existing(session))) => Ok(session),
                    Ok(Some(crate::host::SpawnReservation::Waiter(rx))) => {
                        await_in_flight_spawn(host, connection_id, rx).await
                    }
                    Ok(leader_opt) => {
                        let guard = match leader_opt {
                            Some(crate::host::SpawnReservation::Leader(guard)) => Some(guard),
                            _ => None,
                        };
                        let spawned = execute_spawn_payload(
                            host,
                            connection_id,
                            payload,
                            script_dir,
                            known_hosts_path,
                        )
                        .await;
                        settle_spawn_guard(
                            host,
                            connection_id,
                            request_id.as_deref(),
                            guard,
                            &spawned,
                        );
                        spawned
                    }
                };
                outcome.and_then(|session| {
                    json_frame(
                        FrameKind::SessionSnapshot,
                        Uuid::parse_str(&session.id).unwrap_or(Uuid::nil()),
                        sequence,
                        &session,
                    )
                    .map_err(HostError::InvalidRequest)
                })
            }
            Err(error) => Err(error),
        },
        FrameKind::Attach => parse_json::<AttachPayload>(&frame.payload).and_then(|payload| {
            host.attach(connection_id, &session_id.to_string(), payload.resume_after)
                .and_then(|session| {
                    json_frame(FrameKind::SessionSnapshot, session_id, sequence, &session)
                        .map_err(HostError::InvalidRequest)
                })
        }),
        FrameKind::Detach => host
            .detach(connection_id, &session_id.to_string())
            .and_then(|()| ack_frame(host, session_id, sequence)),
        FrameKind::TakeControl => host
            .take_control(connection_id, &session_id.to_string())
            .and_then(|()| ack_frame(host, session_id, sequence)),
        FrameKind::ReleaseControl => host
            .release_control(connection_id, &session_id.to_string())
            .and_then(|()| ack_frame(host, session_id, sequence)),
        FrameKind::Resize => parse_json::<ResizePayload>(&frame.payload).and_then(|payload| {
            host.resize(
                connection_id,
                &session_id.to_string(),
                payload.rows,
                payload.cols,
            )
            .and_then(|()| ack_frame(host, session_id, sequence))
        }),
        FrameKind::Kill => {
            match host.kill_and_get_process(connection_id, &session_id.to_string()) {
                Ok(process) => {
                    // C09: wait for the child to actually exit (bounded) before
                    // ACKing Kill so Restart does not overlap old and new processes.
                    let exited = tokio::task::spawn_blocking(move || {
                        process.wait_for_exit(Duration::from_secs(3))
                    })
                    .await
                    .unwrap_or(false);
                    if exited {
                        ack_frame(host, session_id, sequence)
                    } else {
                        Err(HostError::Process(
                            "terminal process did not exit within kill timeout".into(),
                        ))
                    }
                }
                Err(error) => Err(error),
            }
        }
        FrameKind::Stdin => host
            .write(connection_id, &session_id.to_string(), &frame.payload)
            .and_then(|()| ack_frame(host, session_id, sequence)),
        FrameKind::FlowControl => {
            parse_json::<FlowControlPayload>(&frame.payload).and_then(|payload| {
                host.set_flow_control(connection_id, &session_id.to_string(), payload.paused)
                    .and_then(|()| ack_frame(host, session_id, sequence))
            })
        }
        FrameKind::SshForwardControl => parse_json::<SshForwardControlPayload>(&frame.payload)
            .and_then(|payload| match payload {
                SshForwardControlPayload::Status => {
                    host.forward_status(connection_id, &session_id.to_string())
                }
                SshForwardControlPayload::SetEnabled {
                    forward_id,
                    enabled,
                } => host.set_forward_enabled(
                    connection_id,
                    &session_id.to_string(),
                    &forward_id,
                    enabled,
                ),
            })
            .and_then(|forwards| {
                json_frame(
                    FrameKind::SshForwardSnapshot,
                    session_id,
                    sequence,
                    &SshForwardSnapshotPayload { forwards },
                )
                .map_err(HostError::InvalidRequest)
            }),
        FrameKind::SftpControl => match parse_json::<SftpControlPayload>(&frame.payload) {
            Ok(payload) => match sftp_command(host, connection_id, payload, known_hosts_path).await
            {
                Ok(snapshot) => {
                    json_frame(FrameKind::SftpSnapshot, session_id, sequence, &snapshot)
                        .map_err(HostError::InvalidRequest)
                }
                Err(error) => Err(error),
            },
            Err(error) => Err(error),
        },
        _ => Err(HostError::InvalidRequest(format!(
            "frame kind {:?} is not a client command",
            frame.kind
        ))),
    };
    result
        .map(|frame| vec![frame])
        .map_err(|error| (sequence, session_id, error))
}

fn parse_json<T: for<'de> Deserialize<'de>>(payload: &[u8]) -> Result<T, HostError> {
    serde_json::from_slice(payload)
        .map_err(|error| HostError::InvalidRequest(format!("invalid command payload: {error}")))
}

fn ack_frame(
    host: &TerminalHost,
    session_id: Uuid,
    sequence: u64,
) -> Result<TerminalFrame, HostError> {
    ack_frame_with(host, session_id, sequence, None)
}

/// The hello ack — the one ack that also describes the host, so a remote
/// client learns which platform and shells it is about to spawn on.
fn hello_ack_frame(
    host: &TerminalHost,
    session_id: Uuid,
    sequence: u64,
) -> Result<TerminalFrame, HostError> {
    ack_frame_with(host, session_id, sequence, Some(host_capabilities()))
}

fn ack_frame_with(
    host: &TerminalHost,
    session_id: Uuid,
    sequence: u64,
    capabilities: Option<&TerminalHostCapabilities>,
) -> Result<TerminalFrame, HostError> {
    json_frame(
        FrameKind::Ack,
        session_id,
        sequence,
        &AckPayload {
            ok: true,
            host_id: host.host_id().to_string(),
            protocol_features: PROTOCOL_FEATURES,
            host: capabilities,
        },
    )
    .map_err(HostError::InvalidRequest)
}

fn json_frame<T: Serialize>(
    kind: FrameKind,
    session_id: Uuid,
    sequence: u64,
    payload: &T,
) -> Result<TerminalFrame, String> {
    let payload = serde_json::to_vec(payload).map_err(|error| error.to_string())?;
    if payload.len() > MAX_FRAME_PAYLOAD {
        return Err("terminal JSON response exceeds frame limit".into());
    }
    Ok(TerminalFrame::command(kind, session_id, sequence, payload))
}

/// Run one SFTP command, refusing a non-local connection before anything else.
///
/// The two error channels are deliberately different. A caller that is not
/// entitled to this frame at all, or that named a profile this host has never
/// been given, gets a `HostError` and therefore an error frame. A caller that
/// reached the remote machine and was refused by it gets a `Failed` snapshot
/// carrying the server's own words, because that is an answer rather than a
/// protocol fault.
async fn sftp_command(
    host: &TerminalHost,
    connection_id: &str,
    payload: SftpControlPayload,
    known_hosts_path: &Path,
) -> Result<SftpSnapshotPayload, HostError> {
    use base64::Engine as _;
    const B64: base64::engine::general_purpose::GeneralPurpose =
        base64::engine::general_purpose::STANDARD;

    // `Sessions` and `CloseProfile` carry no device attribution: one is a read
    // of this host's own state and the other is the host tidying up after
    // itself, and neither is an operation on somebody's remote machine.
    let device = match &payload {
        SftpControlPayload::Sessions | SftpControlPayload::CloseProfile { .. } => None,
        SftpControlPayload::ListDir {
            on_behalf_of_device,
            ..
        }
        | SftpControlPayload::Stat {
            on_behalf_of_device,
            ..
        }
        | SftpControlPayload::Realpath {
            on_behalf_of_device,
            ..
        }
        | SftpControlPayload::CreateDir {
            on_behalf_of_device,
            ..
        }
        | SftpControlPayload::Rename {
            on_behalf_of_device,
            ..
        }
        | SftpControlPayload::Remove {
            on_behalf_of_device,
            ..
        }
        | SftpControlPayload::ReadChunk {
            on_behalf_of_device,
            ..
        }
        | SftpControlPayload::TruncateOrCreate {
            on_behalf_of_device,
            ..
        }
        | SftpControlPayload::WriteChunk {
            on_behalf_of_device,
            ..
        } => on_behalf_of_device.clone(),
    };
    let actor = host.sftp_actor(connection_id, device.as_deref())?;

    let outcome = match payload {
        SftpControlPayload::Sessions => {
            return Ok(SftpSnapshotPayload::Sessions {
                sessions: host.sftp_sessions(connection_id)?,
            })
        }
        SftpControlPayload::CloseProfile { profile_id } => {
            return Ok(SftpSnapshotPayload::Closed {
                closed: host.sftp_close_profile(connection_id, &profile_id)?,
            })
        }
        SftpControlPayload::ListDir {
            profile_id, path, ..
        } => host
            .sftp_list_dir(&actor, &profile_id, &path, known_hosts_path)
            .await
            .map(|entries| SftpSnapshotPayload::Entries { entries }),
        SftpControlPayload::Stat {
            profile_id, path, ..
        } => host
            .sftp_stat(&actor, &profile_id, &path, known_hosts_path)
            .await
            .map(|entry| SftpSnapshotPayload::Entry { entry }),
        SftpControlPayload::Realpath {
            profile_id, path, ..
        } => host
            .sftp_realpath(&actor, &profile_id, &path, known_hosts_path)
            .await
            .map(|path| SftpSnapshotPayload::Path { path }),
        SftpControlPayload::CreateDir {
            profile_id, path, ..
        } => host
            .sftp_create_dir(&actor, &profile_id, &path, known_hosts_path)
            .await
            .map(|()| SftpSnapshotPayload::Ok),
        SftpControlPayload::Rename {
            profile_id,
            from,
            to,
            ..
        } => host
            .sftp_rename(&actor, &profile_id, &from, &to, known_hosts_path)
            .await
            .map(|()| SftpSnapshotPayload::Ok),
        SftpControlPayload::Remove {
            profile_id,
            path,
            is_dir,
            ..
        } => host
            .sftp_remove(&actor, &profile_id, &path, is_dir, known_hosts_path)
            .await
            .map(|()| SftpSnapshotPayload::Ok),
        SftpControlPayload::ReadChunk {
            profile_id,
            path,
            offset,
            length,
            ..
        } => host
            .sftp_read_chunk(&actor, &profile_id, &path, offset, length, known_hosts_path)
            .await
            .map(|bytes| SftpSnapshotPayload::Chunk {
                // Short means end of file, and the caller stops. `read_chunk_on`
                // loops over partial reads precisely so this stays true.
                eof: bytes.len() < length,
                data: B64.encode(&bytes),
            }),
        SftpControlPayload::TruncateOrCreate {
            profile_id, path, ..
        } => host
            .sftp_truncate_or_create(&actor, &profile_id, &path, known_hosts_path)
            .await
            .map(|()| SftpSnapshotPayload::Ok),
        SftpControlPayload::WriteChunk {
            profile_id,
            path,
            offset,
            data,
            ..
        } => match B64.decode(data.as_bytes()) {
            Ok(bytes) => host
                .sftp_write_chunk(&actor, &profile_id, &path, offset, &bytes, known_hosts_path)
                .await
                .map(|write_head| SftpSnapshotPayload::Written { write_head }),
            Err(error) => Err(crate::sftp::SftpError::InvalidRequest(format!(
                "chunk is not valid base64: {error}"
            ))),
        },
    };
    Ok(outcome.unwrap_or_else(SftpSnapshotPayload::from_failure))
}

fn error_frame(sequence: u64, session_id: Uuid, error: HostError) -> TerminalFrame {
    let payload = serde_json::to_vec(&ErrorPayload {
        code: error.code(),
        message: error.to_string(),
    })
    .unwrap_or_else(|_| b"{\"code\":\"invalid_request\",\"message\":\"terminal error\"}".to_vec());
    TerminalFrame::command(FrameKind::Error, session_id, sequence, payload)
}

fn host_event_frame(event: HostEvent) -> Result<TerminalFrame, String> {
    match event {
        HostEvent::Output {
            session_id,
            sequence,
            bytes,
        } => Ok(TerminalFrame::command(
            FrameKind::Stdout,
            parse_session_id(&session_id)?,
            sequence,
            bytes,
        )),
        HostEvent::Integration {
            session_id,
            sequence,
            event,
        } => json_frame(
            FrameKind::Integration,
            parse_session_id(&session_id)?,
            sequence,
            &event,
        ),
        HostEvent::ControllerChanged {
            session_id,
            controller,
        } => json_frame(
            FrameKind::ControllerChanged,
            parse_session_id(&session_id)?,
            0,
            &serde_json::json!({ "controller": controller }),
        ),
        HostEvent::TransportState {
            session_id,
            state,
            message,
        } => json_frame(
            FrameKind::TransportState,
            parse_session_id(&session_id)?,
            0,
            &TransportStatePayload { state, message },
        ),
        HostEvent::ReplayGap {
            session_id,
            requested_after,
            first_available,
            last_available,
        } => json_frame(
            FrameKind::ReplayGap,
            parse_session_id(&session_id)?,
            0,
            &serde_json::json!({
                "requestedAfter": requested_after,
                "firstAvailable": first_available,
                "lastAvailable": last_available,
            }),
        ),
        HostEvent::Exit {
            session_id,
            sequence,
            code,
        } => json_frame(
            FrameKind::Exit,
            parse_session_id(&session_id)?,
            sequence,
            &serde_json::json!({ "code": code }),
        ),
        HostEvent::SessionSnapshot { session } => json_frame(
            FrameKind::SessionSnapshot,
            parse_session_id(&session.id)?,
            0,
            &session,
        ),
        HostEvent::Error {
            code,
            message,
            session_id,
        } => {
            let id = session_id
                .as_deref()
                .map(parse_session_id)
                .transpose()?
                .unwrap_or(Uuid::nil());
            json_frame(FrameKind::Error, id, 0, &ErrorPayload { code, message })
        }
    }
}

fn parse_session_id(value: &str) -> Result<Uuid, String> {
    Uuid::parse_str(value).map_err(|_| "host emitted an invalid terminal session id".into())
}

pub async fn read_frame<S: AsyncRead + Unpin>(
    stream: &mut S,
) -> Result<Option<TerminalFrame>, String> {
    let length = match stream.read_u32().await {
        Ok(length) => length as usize,
        Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(format!("terminal frame length read failed: {error}")),
    };
    if !(HEADER_LEN..=MAX_WIRE_FRAME).contains(&length) {
        return Err(format!(
            "terminal frame length {length} is outside allowed bounds"
        ));
    }
    let mut bytes = vec![0; length];
    stream
        .read_exact(&mut bytes)
        .await
        .map_err(|error| format!("terminal frame read failed: {error}"))?;
    TerminalFrame::decode(&bytes)
        .map(Some)
        .map_err(|error| error.to_string())
}

pub async fn write_frame<S: AsyncWrite + Unpin>(
    stream: &mut S,
    frame: &TerminalFrame,
) -> Result<(), String> {
    let bytes = frame.encode().map_err(|error| error.to_string())?;
    stream
        .write_u32(bytes.len() as u32)
        .await
        .map_err(|error| format!("terminal frame length write failed: {error}"))?;
    stream
        .write_all(&bytes)
        .await
        .map_err(|error| format!("terminal frame write failed: {error}"))?;
    stream
        .flush()
        .await
        .map_err(|error| format!("terminal frame flush failed: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::TerminalHostConfig;
    use crate::protocol::FrameKind;

    fn test_config() -> TerminalHostConfig {
        TerminalHostConfig {
            replay_bytes_per_session: 64 * 1024,
            total_replay_bytes: 128 * 1024,
            ..TerminalHostConfig::default()
        }
    }

    fn ssh_profile_request() -> crate::ssh::SshSpawnRequest {
        crate::ssh::SshSpawnRequest {
            host: "prod.example".into(),
            port: 22,
            username: "deploy".into(),
            auth_method: crate::ssh::SshAuthMethod::Password,
            credential_ref: Some("production".into()),
            private_key_path: None,
            rows: 24,
            cols: 80,
            project_id: None,
            profile_id: "production".into(),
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

    #[tokio::test]
    async fn list_round_trip_uses_the_canonical_host_dispatcher() {
        let host = TerminalHost::new("host-test", test_config()).unwrap();
        let (mut client, server) = tokio::io::duplex(16 * 1024);
        let serve = tokio::spawn(serve_host_stream(
            server,
            host,
            ClientIdentity::local("desktop"),
            PathBuf::from("."),
            PathBuf::from("known_hosts"),
        ));

        write_frame(
            &mut client,
            &TerminalFrame::command(FrameKind::List, Uuid::nil(), 7, Vec::new()),
        )
        .await
        .unwrap();
        let response = read_frame(&mut client).await.unwrap().unwrap();
        assert_eq!(response.kind, FrameKind::HostSnapshot);
        assert_eq!(response.sequence, 7);
        let payload: serde_json::Value = serde_json::from_slice(&response.payload).unwrap();
        assert_eq!(payload["hostId"], "host-test");
        assert_eq!(payload["sessions"], serde_json::json!([]));
        drop(client);
        serve.await.unwrap().unwrap();
    }

    /// A reattaching remote client lists before it spawns and never sends a
    /// hello, so the snapshot is its only chance to learn which shell exists
    /// on the host it is about to spawn on.
    #[tokio::test]
    async fn the_host_snapshot_describes_the_host_it_snapshots() {
        let host = TerminalHost::new("host-test", test_config()).unwrap();
        let (mut client, server) = tokio::io::duplex(16 * 1024);
        let serve = tokio::spawn(serve_host_stream(
            server,
            host,
            ClientIdentity::local("desktop"),
            PathBuf::from("."),
            PathBuf::from("known_hosts"),
        ));

        write_frame(
            &mut client,
            &TerminalFrame::command(FrameKind::List, Uuid::nil(), 1, Vec::new()),
        )
        .await
        .unwrap();
        let response = read_frame(&mut client).await.unwrap().unwrap();
        let payload: serde_json::Value = serde_json::from_slice(&response.payload).unwrap();
        assert_eq!(
            payload["host"]["defaultShell"],
            serde_json::Value::String(host_capabilities().default_shell.clone())
        );
        assert!(payload["host"]["platform"].is_string());
        drop(client);
        serve.await.unwrap().unwrap();
    }

    /// The RPC path: the host process connects to itself as a local client and
    /// installs a paired device's profiles on its behalf. Without this a remote
    /// spawn could only ever name a profile the host already had.
    #[tokio::test]
    async fn a_hello_can_install_profiles_on_behalf_of_a_device() {
        let host = TerminalHost::new("host-test", test_config()).unwrap();
        let (mut client, server) = tokio::io::duplex(16 * 1024);
        let serve = tokio::spawn(serve_host_stream(
            server,
            host.clone(),
            ClientIdentity::local("companion-rpc"),
            PathBuf::from("."),
            PathBuf::from("known_hosts"),
        ));

        write_frame(
            &mut client,
            &TerminalFrame::command(
                FrameKind::Hello,
                Uuid::nil(),
                1,
                serde_json::to_vec(&serde_json::json!({
                    "onBehalfOfDevice": "device-a",
                    "profiles": [{
                        "profileId": "build",
                        "request": {
                            "shell": "/bin/bash",
                            "rows": 24,
                            "cols": 80,
                            "cwd": null,
                            "projectId": null,
                            "extensionId": null,
                        },
                    }],
                }))
                .unwrap(),
            ),
        )
        .await
        .unwrap();
        let response = read_frame(&mut client).await.unwrap().unwrap();
        assert_eq!(response.kind, FrameKind::Ack);
        assert_eq!(host.device_profile_count("device-a"), 1);
        drop(client);
        serve.await.unwrap().unwrap();
    }

    /// An SSH profile names a destination and a credential; installing one for
    /// a paired device would let it drive outbound connections from the host.
    #[tokio::test]
    async fn a_device_hello_refuses_ssh_profiles() {
        let host = TerminalHost::new("host-test", test_config()).unwrap();
        let (mut client, server) = tokio::io::duplex(16 * 1024);
        let serve = tokio::spawn(serve_host_stream(
            server,
            host.clone(),
            ClientIdentity::local("companion-rpc"),
            PathBuf::from("."),
            PathBuf::from("known_hosts"),
        ));

        write_frame(
            &mut client,
            &TerminalFrame::command(
                FrameKind::Hello,
                Uuid::nil(),
                1,
                serde_json::to_vec(&serde_json::json!({
                    "onBehalfOfDevice": "device-a",
                    "sshProfiles": [],
                }))
                .unwrap(),
            ),
        )
        .await
        .unwrap();
        let response = read_frame(&mut client).await.unwrap().unwrap();
        assert_eq!(response.kind, FrameKind::Error);
        drop(client);
        serve.await.unwrap().unwrap();
    }

    /// Hot commands must not pay for the host description. `Resize` fires on
    /// every window drag and `Stdin` on every keystroke; carrying a
    /// filesystem-derived shell list on each one would put that blob in the
    /// middle of the interactive path.
    #[test]
    fn only_the_hello_ack_carries_the_host_description() {
        let host = TerminalHost::new("host-test", test_config()).unwrap();

        let hello = hello_ack_frame(&host, Uuid::nil(), 1).unwrap();
        let hello_payload: serde_json::Value = serde_json::from_slice(&hello.payload).unwrap();
        assert!(
            hello_payload["host"]["defaultShell"].is_string(),
            "the hello ack is where a connecting client learns the host"
        );

        let plain = ack_frame(&host, Uuid::nil(), 2).unwrap();
        let plain_payload: serde_json::Value = serde_json::from_slice(&plain.payload).unwrap();
        assert!(
            plain_payload.get("host").is_none(),
            "resize/stdin acks must stay lean"
        );
        assert_eq!(plain_payload["ok"], serde_json::json!(true));
    }

    #[tokio::test]
    async fn hello_updates_path_injection_and_advertises_protocol_features() {
        let host = TerminalHost::new("host-test", test_config()).unwrap();
        let observed = host.clone();
        let (mut client, server) = tokio::io::duplex(16 * 1024);
        let serve = tokio::spawn(serve_host_stream(
            server,
            host,
            ClientIdentity::local("desktop"),
            PathBuf::from("."),
            PathBuf::from("known_hosts"),
        ));

        let payload = serde_json::to_vec(&serde_json::json!({
            "pathInjection": {
                "prepend": ["/opt/cognia/bin"],
                "append": ["/home/dev/.cargo/bin"],
            },
        }))
        .unwrap();
        write_frame(
            &mut client,
            &TerminalFrame::command(FrameKind::Hello, Uuid::nil(), 1, payload),
        )
        .await
        .unwrap();

        let response = read_frame(&mut client).await.unwrap().unwrap();
        assert_eq!(response.kind, FrameKind::Ack);
        let ack: serde_json::Value = serde_json::from_slice(&response.payload).unwrap();
        assert_eq!(ack["ok"], true);
        assert_eq!(
            ack["protocolFeatures"],
            serde_json::json!([
                "pathInjection",
                "flowControl",
                "history",
                "sshForwarding",
                "workspaceEnvBridge",
                "idempotentSpawn"
            ])
        );

        let applied = observed.path_injection();
        assert_eq!(applied.prepend, vec![PathBuf::from("/opt/cognia/bin")]);
        assert_eq!(applied.append, vec![PathBuf::from("/home/dev/.cargo/bin")]);

        drop(client);
        serve.await.unwrap().unwrap();
    }

    /// Forward compatibility: a client newer than the host sends fields this
    /// build has never heard of. `HelloPayload` must ignore them rather than
    /// failing the handshake — otherwise upgrading the app would break every
    /// already-installed login-service host.
    #[tokio::test]
    async fn hello_ignores_unknown_fields_from_a_newer_client() {
        let host = TerminalHost::new("host-test", test_config()).unwrap();
        let (mut client, server) = tokio::io::duplex(16 * 1024);
        let serve = tokio::spawn(serve_host_stream(
            server,
            host,
            ClientIdentity::local("desktop"),
            PathBuf::from("."),
            PathBuf::from("known_hosts"),
        ));

        let payload = serde_json::to_vec(&serde_json::json!({
            "somethingFromTheFuture": { "nested": [1, 2, 3] },
            "pathInjection": { "prepend": ["/opt/cognia/bin"] },
        }))
        .unwrap();
        write_frame(
            &mut client,
            &TerminalFrame::command(FrameKind::Hello, Uuid::nil(), 4, payload),
        )
        .await
        .unwrap();

        let response = read_frame(&mut client).await.unwrap().unwrap();
        assert_eq!(response.kind, FrameKind::Ack);
        assert_eq!(response.sequence, 4);

        drop(client);
        serve.await.unwrap().unwrap();
    }

    /// A remote client may not rewrite the host's PATH; the hello must fail
    /// loudly rather than silently ignoring the field.
    #[tokio::test]
    async fn hello_rejects_a_path_injection_from_a_remote_client() {
        let host = TerminalHost::new("host-test", test_config()).unwrap();
        let observed = host.clone();
        let (mut client, server) = tokio::io::duplex(16 * 1024);
        let serve = tokio::spawn(serve_host_stream(
            server,
            host,
            ClientIdentity::remote("phone", "device-a", true),
            PathBuf::from("."),
            PathBuf::from("known_hosts"),
        ));

        let payload = serde_json::to_vec(&serde_json::json!({
            "pathInjection": { "prepend": ["/tmp/evil"] },
        }))
        .unwrap();
        write_frame(
            &mut client,
            &TerminalFrame::command(FrameKind::Hello, Uuid::nil(), 2, payload),
        )
        .await
        .unwrap();

        let response = read_frame(&mut client).await.unwrap().unwrap();
        assert_eq!(response.kind, FrameKind::Error);
        assert!(observed.path_injection().prepend.is_empty());

        drop(client);
        serve.await.unwrap().unwrap();
    }

    /// The security property that lets frames 26 and 27 exist at all.
    ///
    /// `/ws/terminal` is a transparent byte pipe, so any frame a paired device
    /// may send is one every device holding `terminal.open` may send. SFTP is
    /// authorized by `ssh.files` at the RPC layer instead, and this refusal is
    /// what stops the frame from being a way around that. Without it, the
    /// separate grant ADR-0162 spends a section justifying would be decorative.
    #[tokio::test]
    async fn a_device_connection_cannot_reach_the_sftp_frame() {
        let host = TerminalHost::new("host-test", test_config()).unwrap();
        let (mut client, server) = tokio::io::duplex(16 * 1024);
        let serve = tokio::spawn(serve_host_stream(
            server,
            host,
            ClientIdentity::remote("phone", "device-a", true),
            PathBuf::from("."),
            PathBuf::from("known_hosts"),
        ));

        write_frame(
            &mut client,
            &TerminalFrame::command(
                FrameKind::SftpControl,
                Uuid::nil(),
                3,
                serde_json::to_vec(&serde_json::json!({
                    "kind": "listDir",
                    "profileId": "production",
                    "path": "/etc",
                }))
                .unwrap(),
            ),
        )
        .await
        .unwrap();
        let response = read_frame(&mut client).await.unwrap().unwrap();
        assert_eq!(response.kind, FrameKind::Error);
        let payload: serde_json::Value = serde_json::from_slice(&response.payload).unwrap();
        assert_eq!(payload["code"], "permission_denied");
        drop(client);
        serve.await.unwrap().unwrap();
    }

    /// Even the read that names no machine. Listing the host's live transfers
    /// tells a caller which production boxes this desktop is talking to, which
    /// is not a device's business either.
    #[tokio::test]
    async fn a_device_connection_cannot_list_the_hosts_transfers() {
        let host = TerminalHost::new("host-test", test_config()).unwrap();
        let (mut client, server) = tokio::io::duplex(16 * 1024);
        let serve = tokio::spawn(serve_host_stream(
            server,
            host,
            ClientIdentity::remote("phone", "device-a", true),
            PathBuf::from("."),
            PathBuf::from("known_hosts"),
        ));

        write_frame(
            &mut client,
            &TerminalFrame::command(
                FrameKind::SftpControl,
                Uuid::nil(),
                1,
                serde_json::to_vec(&serde_json::json!({ "kind": "sessions" })).unwrap(),
            ),
        )
        .await
        .unwrap();
        let response = read_frame(&mut client).await.unwrap().unwrap();
        assert_eq!(response.kind, FrameKind::Error);
        drop(client);
        serve.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn a_local_client_reads_an_empty_transfer_list() {
        let host = TerminalHost::new("host-test", test_config()).unwrap();
        let (mut client, server) = tokio::io::duplex(16 * 1024);
        let serve = tokio::spawn(serve_host_stream(
            server,
            host,
            ClientIdentity::local("desktop"),
            PathBuf::from("."),
            PathBuf::from("known_hosts"),
        ));

        write_frame(
            &mut client,
            &TerminalFrame::command(
                FrameKind::SftpControl,
                Uuid::nil(),
                9,
                serde_json::to_vec(&serde_json::json!({ "kind": "sessions" })).unwrap(),
            ),
        )
        .await
        .unwrap();
        let response = read_frame(&mut client).await.unwrap().unwrap();
        assert_eq!(response.kind, FrameKind::SftpSnapshot);
        assert_eq!(response.sequence, 9);
        let payload: serde_json::Value = serde_json::from_slice(&response.payload).unwrap();
        assert_eq!(payload["kind"], "sessions");
        assert_eq!(payload["sessions"], serde_json::json!([]));
        drop(client);
        serve.await.unwrap().unwrap();
    }

    /// A profile the desktop never synchronized is refused before any network
    /// call, and the refusal names a code the RPC layer can classify.
    ///
    /// This is ADR-0082 decision 8 restated for files: the device names an
    /// identifier, the desktop decides what it points at, and an identifier
    /// that points at nothing is not an invitation to dial anything.
    #[tokio::test]
    async fn an_unsynchronized_profile_fails_without_dialling() {
        let host = TerminalHost::new("host-test", test_config()).unwrap();
        let (mut client, server) = tokio::io::duplex(16 * 1024);
        let serve = tokio::spawn(serve_host_stream(
            server,
            host,
            ClientIdentity::local("desktop"),
            PathBuf::from("."),
            PathBuf::from("known_hosts"),
        ));

        write_frame(
            &mut client,
            &TerminalFrame::command(
                FrameKind::SftpControl,
                Uuid::nil(),
                4,
                serde_json::to_vec(&serde_json::json!({
                    "kind": "listDir",
                    "profileId": "never-synchronized",
                    "path": "/var/log",
                    "onBehalfOfDevice": "device-a",
                }))
                .unwrap(),
            ),
        )
        .await
        .unwrap();
        let response = read_frame(&mut client).await.unwrap().unwrap();
        assert_eq!(response.kind, FrameKind::SftpSnapshot);
        let payload: serde_json::Value = serde_json::from_slice(&response.payload).unwrap();
        assert_eq!(payload["kind"], "failed");
        assert_eq!(payload["code"], "sftp_invalid_request");
        assert!(payload["message"]
            .as_str()
            .unwrap()
            .contains("never-synchronized"));
        drop(client);
        serve.await.unwrap().unwrap();
    }

    /// A chunk that is not base64 is a client bug, and it must not be reported
    /// as the remote machine refusing the write.
    #[tokio::test]
    async fn a_malformed_chunk_is_refused_as_an_invalid_request() {
        let host = TerminalHost::new("host-test", test_config()).unwrap();
        let mut ssh_profiles = HashMap::new();
        ssh_profiles.insert("production".to_string(), ssh_profile_request());
        let local = host.connect(ClientIdentity::local("seed")).unwrap();
        host.replace_synchronized_profiles(&local.connection_id, HashMap::new(), ssh_profiles)
            .unwrap();

        let (mut client, server) = tokio::io::duplex(16 * 1024);
        let serve = tokio::spawn(serve_host_stream(
            server,
            host,
            ClientIdentity::local("desktop"),
            PathBuf::from("."),
            PathBuf::from("known_hosts"),
        ));

        write_frame(
            &mut client,
            &TerminalFrame::command(
                FrameKind::SftpControl,
                Uuid::nil(),
                5,
                serde_json::to_vec(&serde_json::json!({
                    "kind": "writeChunk",
                    "profileId": "production",
                    "path": "/tmp/upload.bin",
                    "offset": 0,
                    "data": "not base64!!",
                }))
                .unwrap(),
            ),
        )
        .await
        .unwrap();
        let response = read_frame(&mut client).await.unwrap().unwrap();
        let payload: serde_json::Value = serde_json::from_slice(&response.payload).unwrap();
        assert_eq!(payload["kind"], "failed");
        assert_eq!(payload["code"], "sftp_invalid_request");
        drop(client);
        serve.await.unwrap().unwrap();
    }

    /// Closing a profile nobody opened is a no-op rather than an error, so a
    /// client tidying up after a failed browse does not have to know whether
    /// the connection ever came up.
    #[tokio::test]
    async fn closing_an_unopened_profile_closes_nothing() {
        let host = TerminalHost::new("host-test", test_config()).unwrap();
        let (mut client, server) = tokio::io::duplex(16 * 1024);
        let serve = tokio::spawn(serve_host_stream(
            server,
            host,
            ClientIdentity::local("desktop"),
            PathBuf::from("."),
            PathBuf::from("known_hosts"),
        ));

        write_frame(
            &mut client,
            &TerminalFrame::command(
                FrameKind::SftpControl,
                Uuid::nil(),
                2,
                serde_json::to_vec(&serde_json::json!({
                    "kind": "closeProfile",
                    "profileId": "production",
                }))
                .unwrap(),
            ),
        )
        .await
        .unwrap();
        let response = read_frame(&mut client).await.unwrap().unwrap();
        let payload: serde_json::Value = serde_json::from_slice(&response.payload).unwrap();
        assert_eq!(payload["kind"], "closed");
        assert_eq!(payload["closed"], 0);
        drop(client);
        serve.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn duplicate_spawn_request_id_reattaches_instead_of_spawning_second_pty() {
        let host = TerminalHost::new("host-test", test_config()).unwrap();
        let shell = host_capabilities().default_shell.clone();
        let local_admin = host.connect(ClientIdentity::local("desktop")).unwrap();
        host.replace_device_profiles(
            &local_admin.connection_id,
            "phone-a",
            std::collections::HashMap::from([(
                "launch-1".to_string(),
                SpawnRequest {
                    shell,
                    args: Vec::new(),
                    cwd: None,
                    env: std::collections::HashMap::new(),
                    rows: 24,
                    cols: 80,
                    project_id: None,
                    extension_id: None,
                    enable_shell_integration: false,
                    force_utf8: true,
                    origin: crate::session::SessionOrigin::Remote,
                    skip_user_profile: false,
                    sandboxed: false,
                    sandbox_network: Some(true),
                },
            )]),
        )
        .unwrap();

        let (mut client_ws, server_ws) = tokio::io::duplex(16 * 1024);
        let serve_ws = tokio::spawn(serve_host_stream(
            server_ws,
            host.clone(),
            ClientIdentity::remote("Phone A", "phone-a", true),
            PathBuf::from("."),
            PathBuf::from("known_hosts"),
        ));

        let spawn_payload = serde_json::to_vec(&serde_json::json!({
            "profileId": "launch-1",
            "requestId": "req-dedup-1",
        }))
        .unwrap();
        write_frame(
            &mut client_ws,
            &TerminalFrame::command(FrameKind::Spawn, Uuid::nil(), 1, spawn_payload.clone()),
        )
        .await
        .unwrap();
        let first_resp = read_frame(&mut client_ws).await.unwrap().unwrap();
        assert_eq!(first_resp.kind, FrameKind::SessionSnapshot);
        let first_info: serde_json::Value = serde_json::from_slice(&first_resp.payload).unwrap();
        let first_session_id = first_info["id"].as_str().unwrap().to_string();

        // Simulate lost ACK / WebSocket drop before client processed the reply.
        drop(client_ws);
        serve_ws.await.unwrap().unwrap();

        // Fallback transport (e.g. WebRTC) retries with the exact same `requestId`.
        let (mut client_wan, server_wan) = tokio::io::duplex(16 * 1024);
        let serve_wan = tokio::spawn(serve_host_stream(
            server_wan,
            host.clone(),
            ClientIdentity::remote("Phone A", "phone-a", true),
            PathBuf::from("."),
            PathBuf::from("known_hosts"),
        ));
        write_frame(
            &mut client_wan,
            &TerminalFrame::command(FrameKind::Spawn, Uuid::nil(), 1, spawn_payload),
        )
        .await
        .unwrap();
        let second_resp = read_frame(&mut client_wan).await.unwrap().unwrap();
        assert_eq!(second_resp.kind, FrameKind::SessionSnapshot);
        let second_info: serde_json::Value = serde_json::from_slice(&second_resp.payload).unwrap();
        assert_eq!(second_info["id"].as_str().unwrap(), first_session_id);
        assert_eq!(second_info["currentController"], "Phone A");

        write_frame(
            &mut client_wan,
            &TerminalFrame::command(FrameKind::List, Uuid::nil(), 2, Vec::new()),
        )
        .await
        .unwrap();
        let mut list_resp = read_frame(&mut client_wan).await.unwrap().unwrap();
        while list_resp.kind != FrameKind::HostSnapshot {
            list_resp = read_frame(&mut client_wan).await.unwrap().unwrap();
        }
        let snapshot: serde_json::Value = serde_json::from_slice(&list_resp.payload).unwrap();
        assert_eq!(snapshot["sessions"].as_array().unwrap().len(), 1);

        // Clean up the spawned PTY.
        write_frame(
            &mut client_wan,
            &TerminalFrame::command(
                FrameKind::Kill,
                Uuid::parse_str(&first_session_id).unwrap(),
                3,
                Vec::new(),
            ),
        )
        .await
        .unwrap();
        let _ = read_frame(&mut client_wan).await;
        drop(client_wan);
        let _ = serve_wan.await;
    }

    #[tokio::test]
    async fn concurrent_workspace_env_bridge_spawns_share_one_pty_and_preserve_error() {
        let host = TerminalHost::new("host-test", test_config()).unwrap();
        let owner = host.connect(ClientIdentity::local("desktop")).unwrap();
        let mut profiles = HashMap::new();
        profiles.insert(
            "default".to_string(),
            SpawnRequest {
                shell: crate::session::default_platform_shell(),
                args: Vec::new(),
                cwd: None,
                env: HashMap::new(),
                rows: 24,
                cols: 80,
                project_id: None,
                extension_id: None,
                enable_shell_integration: false,
                force_utf8: true,
                origin: crate::session::SessionOrigin::Local,
                skip_user_profile: true,
                sandboxed: false,
                sandbox_network: None,
            },
        );
        host.replace_synchronized_profiles(&owner.connection_id, profiles, HashMap::new())
            .unwrap();

        let make_remote_identity = |client_id: &str| {
            let mut id = ClientIdentity::remote(client_id, "phone-1", true);
            id.workspace_env_bridge = true;
            id
        };

        // Two concurrent remote streams with workspace_env_bridge = true and
        // identical requestId must deduplicate into one PTY (A04).
        let (mut client_a, server_a) = tokio::io::duplex(32 * 1024);
        let (mut client_b, server_b) = tokio::io::duplex(32 * 1024);
        let serve_a = tokio::spawn(serve_host_stream(
            server_a,
            host.clone(),
            make_remote_identity("phone-lan"),
            PathBuf::from("."),
            PathBuf::from("known_hosts"),
        ));
        let serve_b = tokio::spawn(serve_host_stream(
            server_b,
            host.clone(),
            make_remote_identity("phone-wan"),
            PathBuf::from("."),
            PathBuf::from("known_hosts"),
        ));

        let spawn_payload = serde_json::to_vec(&serde_json::json!({
            "profileId": "default",
            "requestId": "req-bridge-dedup-1",
        }))
        .unwrap();
        // Stream A starts and blocks waiting for WorkspaceEnvResult.
        write_frame(
            &mut client_a,
            &TerminalFrame::command(FrameKind::Spawn, Uuid::nil(), 1, spawn_payload.clone()),
        )
        .await
        .unwrap();
        let query = read_frame(&mut client_a).await.unwrap().unwrap();
        assert_eq!(query.kind, FrameKind::WorkspaceEnvQuery);

        // Stream B sends the SAME requestId while stream A is still in flight.
        write_frame(
            &mut client_b,
            &TerminalFrame::command(FrameKind::Spawn, Uuid::nil(), 1, spawn_payload),
        )
        .await
        .unwrap();
        tokio::task::yield_now().await;

        // Reply to stream A's WorkspaceEnvQuery so stream A spawns once.
        let resolved_payload = serde_json::to_vec(&Result::<
            crate::session::WorkspaceEnvResolution,
            String,
        >::Ok(
            crate::session::WorkspaceEnvResolution {
                cwd: None,
                env: None,
            },
        ))
        .unwrap();
        write_frame(
            &mut client_a,
            &TerminalFrame::command(
                FrameKind::WorkspaceEnvResult,
                query.session_id,
                query.sequence,
                resolved_payload,
            ),
        )
        .await
        .unwrap();

        let mut resp_a = read_frame(&mut client_a).await.unwrap().unwrap();
        while resp_a.kind != FrameKind::SessionSnapshot {
            resp_a = read_frame(&mut client_a).await.unwrap().unwrap();
        }
        let mut resp_b = read_frame(&mut client_b).await.unwrap().unwrap();
        while resp_b.kind != FrameKind::SessionSnapshot {
            resp_b = read_frame(&mut client_b).await.unwrap().unwrap();
        }
        let snap_a: HostSessionInfo = serde_json::from_slice(&resp_a.payload).unwrap();
        let snap_b: HostSessionInfo = serde_json::from_slice(&resp_b.payload).unwrap();
        assert_eq!(snap_a.id, snap_b.id);
        assert_eq!(host.list(&owner.connection_id).unwrap().len(), 1);

        // Clean up the single spawned PTY.
        let _ = host.kill(&owner.connection_id, &snap_a.id);

        // Also verify leader HostError variant (PermissionDenied) is preserved
        // to waiters rather than flattened to InvalidRequest.
        let bad_payload = serde_json::to_vec(&serde_json::json!({
            "profileId": "default",
            "requestId": "req-bridge-err-1",
        }))
        .unwrap();
        write_frame(
            &mut client_a,
            &TerminalFrame::command(FrameKind::Spawn, Uuid::nil(), 2, bad_payload.clone()),
        )
        .await
        .unwrap();
        let mut query2 = read_frame(&mut client_a).await.unwrap().unwrap();
        while query2.kind != FrameKind::WorkspaceEnvQuery {
            query2 = read_frame(&mut client_a).await.unwrap().unwrap();
        }

        write_frame(
            &mut client_b,
            &TerminalFrame::command(FrameKind::Spawn, Uuid::nil(), 2, bad_payload),
        )
        .await
        .unwrap();
        tokio::task::yield_now().await;

        // Send a mismatched correlation id so stream A fails with PermissionDenied.
        write_frame(
            &mut client_a,
            &TerminalFrame::command(
                FrameKind::WorkspaceEnvResult,
                Uuid::new_v4(),
                query2.sequence,
                Vec::new(),
            ),
        )
        .await
        .unwrap();

        let mut err_a = read_frame(&mut client_a).await.unwrap().unwrap();
        while err_a.kind != FrameKind::Error {
            err_a = read_frame(&mut client_a).await.unwrap().unwrap();
        }
        let mut err_b = read_frame(&mut client_b).await.unwrap().unwrap();
        while err_b.kind != FrameKind::Error {
            err_b = read_frame(&mut client_b).await.unwrap().unwrap();
        }
        let json_a: serde_json::Value = serde_json::from_slice(&err_a.payload).unwrap();
        let json_b: serde_json::Value = serde_json::from_slice(&err_b.payload).unwrap();
        assert_eq!(json_a["code"], "permission_denied");
        assert_eq!(json_b["code"], "permission_denied");

        drop(client_a);
        drop(client_b);
        let _ = serve_a.await;
        let _ = serve_b.await;
    }
}
