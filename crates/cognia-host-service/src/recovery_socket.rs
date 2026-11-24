//! How `cognia-server recovery` reaches the running server (ADR-0260 §7).
//!
//! The CLI writes the startup policy file itself, under the same lock the
//! server takes, so every change works with the server stopped. When the
//! server runs, the CLI then tells it over a Unix socket in the data
//! directory, mode 0600, one JSON line each way:
//!
//! * `status`: what the supervised Brain is doing now: its generation, the
//!   decision it started with, whether it is parked and why, and how much
//!   interrupted work it holds.
//! * `reload`: the policy changed; reread it, and respawn the Brain when asked.
//!   The answer names the policy revision the server applied and the Brain
//!   generation running after the reload.
//!
//! Access is the file permission: only the service account (or root, or
//! `docker exec` into the container) can open the socket.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::line_message::{read_line, write_line};

/// The socket's name in the server's data directory.
pub const SOCKET_FILE: &str = "recovery.sock";

/// Where the server at `data_dir` listens.
pub fn socket_path(data_dir: &Path) -> PathBuf {
    data_dir.join(SOCKET_FILE)
}

/// What the CLI asks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "kebab-case")]
pub enum RecoveryRequest {
    Status,
    #[serde(rename_all = "camelCase")]
    Reload {
        /// Respawn the Brain now, unparking it if it was parked.
        restart_brain: bool,
    },
}

/// Why the supervisor stopped respawning the Brain.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BrainParkReason {
    /// The server refused this Brain build (ADR-0224 A10).
    Refused,
    /// The Brain was unhealthy in safe boot too (ADR-0260 §5).
    SafeBootFailed,
}

/// The running Brain as the server sees it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrainRecoveryStatus {
    /// Brain spawns since the server started; a respawn makes it higher.
    pub generation: u64,
    pub running: bool,
    pub ready: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parked: Option<BrainParkReason>,
    /// The startup decision the current (or last) Brain start claimed, as the
    /// policy layer serializes it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<serde_json::Value>,
    /// Whether that start still holds interrupted work (resuming clears it).
    pub replays_held: bool,
    /// Interrupted work items the Brain reported holding.
    pub held_replays: u64,
    /// Unhealthy Brain starts inside the restart window.
    pub unhealthy_starts: u32,
}

/// The server's answer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "result", rename_all = "kebab-case")]
pub enum RecoveryResponse {
    Status(BrainRecoveryStatus),
    #[serde(rename_all = "camelCase")]
    Reloaded {
        /// The policy revision the server read.
        revision: u64,
        /// The Brain generation running after the reload.
        brain_generation: u64,
    },
    Refused {
        error: String,
    },
}

async fn write_message<W, T>(writer: &mut W, message: &T) -> Result<(), String>
where
    W: tokio::io::AsyncWrite + Unpin,
    T: Serialize,
{
    let value = serde_json::to_value(message).map_err(|error| error.to_string())?;
    write_line(writer, &value).await
}

async fn read_message<R, T>(reader: &mut R) -> Result<Option<T>, String>
where
    R: tokio::io::AsyncBufRead + Unpin,
    T: serde::de::DeserializeOwned,
{
    match read_line(reader).await? {
        Some(value) => serde_json::from_value(value)
            .map(Some)
            .map_err(|error| format!("not a message: {error}")),
        None => Ok(None),
    }
}

/// Ask the server listening at `socket` once, giving up after `timeout`.
/// `Ok(None)` means nothing listens there: the server is not running.
#[cfg(unix)]
pub async fn call(
    socket: &Path,
    request: &RecoveryRequest,
    timeout: Duration,
) -> Result<Option<RecoveryResponse>, String> {
    let stream = match tokio::net::UnixStream::connect(socket).await {
        Ok(stream) => stream,
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
            ) =>
        {
            return Ok(None)
        }
        Err(error) => {
            return Err(format!(
                "the server's recovery socket at {}: {error}",
                socket.display()
            ))
        }
    };
    let exchange = async {
        let (read, mut write) = stream.into_split();
        write_message(&mut write, request).await?;
        let mut reader = tokio::io::BufReader::new(read);
        read_message(&mut reader)
            .await?
            .ok_or_else(|| "the server hung up without answering".to_owned())
    };
    tokio::time::timeout(timeout, exchange)
        .await
        .map_err(|_| "the server did not answer in time".to_owned())?
        .map(Some)
}

/// Windows Hosts have no recovery socket; the CLI's file write still applies
/// at the next start.
#[cfg(not(unix))]
pub async fn call(
    _socket: &Path,
    _request: &RecoveryRequest,
    _timeout: Duration,
) -> Result<Option<RecoveryResponse>, String> {
    Ok(None)
}

/// Bind the recovery socket at `path`, readable and writable by this account
/// only. A socket file left by a server that died is replaced; one another
/// server still answers on is refused.
#[cfg(unix)]
pub async fn bind(path: &Path) -> Result<tokio::net::UnixListener, String> {
    use std::os::unix::fs::{FileTypeExt as _, PermissionsExt as _};

    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_socket() => {
            if tokio::net::UnixStream::connect(path).await.is_ok() {
                return Err(format!(
                    "another server already answers on {}",
                    path.display()
                ));
            }
            std::fs::remove_file(path)
                .map_err(|error| format!("remove the stale socket {}: {error}", path.display()))?;
        }
        Ok(_) => {
            return Err(format!(
                "{} exists and is not a socket; move it aside",
                path.display()
            ))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("inspect {}: {error}", path.display())),
    }
    let listener = tokio::net::UnixListener::bind(path)
        .map_err(|error| format!("bind {}: {error}", path.display()))?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .map_err(|error| format!("restrict {}: {error}", path.display()))?;
    Ok(listener)
}

/// Answer every connection on `listener` with `handle`, one request each,
/// until `stop` resolves.
#[cfg(unix)]
pub async fn serve<H, F>(
    listener: tokio::net::UnixListener,
    handle: H,
    stop: impl Future<Output = ()>,
) where
    H: Fn(RecoveryRequest) -> F + Clone + Send + Sync + 'static,
    F: Future<Output = RecoveryResponse> + Send + 'static,
{
    tokio::pin!(stop);
    loop {
        let accepted = tokio::select! {
            accepted = listener.accept() => accepted,
            () = &mut stop => break,
        };
        let Ok((stream, _)) = accepted else {
            // A transient accept failure (descriptor pressure): try again
            // shortly instead of spinning.
            tokio::time::sleep(Duration::from_millis(100)).await;
            continue;
        };
        let handle = handle.clone();
        tokio::spawn(async move {
            let (read, mut write) = stream.into_split();
            let mut reader = tokio::io::BufReader::new(read);
            let response = match read_message::<_, RecoveryRequest>(&mut reader).await {
                Ok(Some(request)) => handle(request).await,
                Ok(None) => return,
                Err(error) => RecoveryResponse::Refused { error },
            };
            // A client that hung up before the answer has nothing to read it.
            let _ = write_message(&mut write, &response).await;
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_and_answers_have_one_wire_shape() {
        assert_eq!(
            serde_json::to_value(RecoveryRequest::Reload {
                restart_brain: true
            })
            .unwrap(),
            serde_json::json!({ "op": "reload", "restartBrain": true })
        );
        assert_eq!(
            serde_json::to_value(RecoveryRequest::Status).unwrap(),
            serde_json::json!({ "op": "status" })
        );
        let status = RecoveryResponse::Status(BrainRecoveryStatus {
            generation: 3,
            running: false,
            ready: false,
            parked: Some(BrainParkReason::SafeBootFailed),
            decision: Some(serde_json::json!({ "mode": "safe" })),
            replays_held: true,
            held_replays: 4,
            unhealthy_starts: 2,
        });
        let value = serde_json::to_value(&status).unwrap();
        assert_eq!(value["result"], "status");
        assert_eq!(value["parked"], "safeBootFailed");
        assert_eq!(value["decision"]["mode"], "safe");
        assert_eq!(value["heldReplays"], 4);
        assert_eq!(value["unhealthyStarts"], 2);
        assert_eq!(
            serde_json::to_value(RecoveryResponse::Reloaded {
                revision: 7,
                brain_generation: 4
            })
            .unwrap(),
            serde_json::json!({ "result": "reloaded", "revision": 7, "brainGeneration": 4 })
        );
        // No version field: the CLI and the server ship in one binary.
        assert!(value.get("v").is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_socket_is_private_and_answers_one_request_per_connection() {
        use std::os::unix::fs::PermissionsExt as _;

        let tmp = tempfile::tempdir().unwrap();
        let path = socket_path(tmp.path());
        let listener = bind(&path).await.unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "only the service account may connect");

        let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(serve(
            listener,
            |request| async move {
                match request {
                    RecoveryRequest::Reload { restart_brain } => RecoveryResponse::Reloaded {
                        revision: 9,
                        brain_generation: if restart_brain { 2 } else { 1 },
                    },
                    RecoveryRequest::Status => RecoveryResponse::Refused {
                        error: "not here".into(),
                    },
                }
            },
            async {
                let _ = stop_rx.await;
            },
        ));
        let answer = call(
            &path,
            &RecoveryRequest::Reload {
                restart_brain: true,
            },
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        assert_eq!(
            answer,
            Some(RecoveryResponse::Reloaded {
                revision: 9,
                brain_generation: 2
            })
        );

        // A second server is refused while this one answers.
        assert!(bind(&path).await.unwrap_err().contains("already answers"));
        let _ = stop_tx.send(());
        server.await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_stale_socket_is_replaced_and_a_missing_server_is_not_an_error() {
        let tmp = tempfile::tempdir().unwrap();
        let path = socket_path(tmp.path());
        // A server that died left its socket behind.
        drop(std::os::unix::net::UnixListener::bind(&path).unwrap());
        assert!(path.exists());
        assert_eq!(
            call(&path, &RecoveryRequest::Status, Duration::from_secs(1))
                .await
                .unwrap(),
            None,
            "nothing listens: the server is not running"
        );
        let _listener = bind(&path).await.unwrap();

        let missing = tmp.path().join("none.sock");
        assert_eq!(
            call(&missing, &RecoveryRequest::Status, Duration::from_secs(1))
                .await
                .unwrap(),
            None
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_file_in_the_way_is_never_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let path = socket_path(tmp.path());
        std::fs::write(&path, "not a socket").unwrap();
        assert!(bind(&path).await.unwrap_err().contains("not a socket"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "not a socket");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_malformed_request_is_answered_with_a_refusal() {
        use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _};

        let tmp = tempfile::tempdir().unwrap();
        let path = socket_path(tmp.path());
        let listener = bind(&path).await.unwrap();
        let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(serve(
            listener,
            |_request| async {
                RecoveryResponse::Refused {
                    error: "unused".into(),
                }
            },
            async {
                let _ = stop_rx.await;
            },
        ));
        let mut stream = tokio::net::UnixStream::connect(&path).await.unwrap();
        stream
            .write_all(b"{\"op\":\"format-disk\"}\n")
            .await
            .unwrap();
        let mut reader = tokio::io::BufReader::new(stream);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        let answer: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(answer["result"], "refused");
        assert!(answer["error"].as_str().unwrap().contains("not a message"));
        let _ = stop_tx.send(());
        server.await.unwrap();
    }
}
