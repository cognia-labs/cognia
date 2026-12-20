//! `cognia-docker-proxy`: the always-on host's only door to the Docker daemon
//! (ADR-0224), for the sandbox pool and, in a second instance, for the
//! host-updates agent (ADR-0265). Configuration is in
//! [`cognia_docker_proxy::config`].

use std::path::Path;

use cognia_docker_proxy::config::{Listen, ProxyConfig};
use cognia_docker_proxy::proxy::Proxy;
use cognia_docker_proxy::Role;
use tokio::net::{TcpListener, UnixListener, UnixStream};

/// Enforce `SO_PEERCRED` UID allowlist before accepting any HTTP bytes (ADR-0272 F03).
fn check_peer_uid(stream: &UnixStream, allowed_uids: &[u32]) -> Result<(), String> {
    if allowed_uids.is_empty() {
        return Ok(());
    }
    let uid = stream
        .peer_cred()
        .map_err(|e| format!("cannot read Unix socket peer credentials: {e}"))?
        .uid();
    if !allowed_uids.contains(&uid) {
        return Err(format!(
            "refused Docker proxy connection from unauthorized peer uid {uid}"
        ));
    }
    Ok(())
}

/// Bind the Unix listener, replacing a socket a previous run left behind.
/// Anything else at the path is refused, never deleted: a misconfigured
/// `COGNIA_DOCKER_PROXY_LISTEN` must not remove the file it names.
fn bind_unix(path: &Path, socket_mode: u32) -> Result<UnixListener, String> {
    use std::os::unix::fs::{FileTypeExt, PermissionsExt};
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create socket directory {}: {e}", parent.display()))?;
    }
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_socket() => std::fs::remove_file(path)
            .map_err(|e| format!("cannot replace the stale socket {}: {e}", path.display()))?,
        Ok(_) => {
            return Err(format!(
                "{} exists and is not a socket; refusing to replace it",
                path.display()
            ))
        }
        Err(_) => {}
    }
    let listener =
        UnixListener::bind(path).map_err(|e| format!("cannot listen on {}: {e}", path.display()))?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(socket_mode))
        .map_err(|e| format!("cannot set permissions on {}: {e}", path.display()))?;
    Ok(listener)
}

#[tokio::main]
async fn main() -> Result<(), String> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();
    let config = ProxyConfig::from_lookup(|key| std::env::var(key).ok())?;
    let proxy = Proxy::with_max_concurrent(
        config.role.clone(),
        config.upstream.clone(),
        config.max_concurrent,
    );
    match &config.role {
        Role::Pool(policy) => tracing::info!(
            role = "pool",
            deployment = %policy.deployment_id,
            workspaces = %policy.workspaces_volume,
            upstream = %config.upstream.display(),
            "cognia-docker-proxy starting"
        ),
        Role::ComposeService(policy) => tracing::info!(
            role = "compose-service",
            project = %policy.project,
            service = %policy.service,
            upstream = %config.upstream.display(),
            "cognia-docker-proxy starting"
        ),
    }
    match config.listen {
        Listen::Tcp(addr) => {
            let listener = TcpListener::bind(addr)
                .await
                .map_err(|e| format!("cannot listen on {addr}: {e}"))?;
            tracing::info!(%addr, "listening");
            loop {
                let (stream, _) = listener
                    .accept()
                    .await
                    .map_err(|e| format!("accept failed: {e}"))?;
                let proxy = proxy.clone();
                tokio::spawn(async move {
                    if let Err(error) = proxy.serve_connection(stream).await {
                        tracing::debug!(%error, "client connection ended");
                    }
                });
            }
        }
        Listen::Unix(path) => {
            let listener = bind_unix(&path, config.socket_mode)?;
            let allowed_uids = std::sync::Arc::new(config.allowed_uids.clone());
            tracing::info!(
                path = %path.display(),
                allowed_uids = ?allowed_uids,
                socket_mode = format_args!("{:#o}", config.socket_mode),
                "listening"
            );
            loop {
                let (stream, _) = listener
                    .accept()
                    .await
                    .map_err(|e| format!("accept failed: {e}"))?;
                if let Err(reason) = check_peer_uid(&stream, &allowed_uids) {
                    tracing::warn!(%reason, "rejected unauthorized Unix socket peer");
                    continue;
                }
                let proxy = proxy.clone();
                tokio::spawn(async move {
                    if let Err(error) = proxy.serve_connection(stream).await {
                        tracing::debug!(%error, "client connection ended");
                    }
                });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_stale_socket_is_replaced_and_anything_else_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("proxy.sock");
        // Fresh path.
        let first = bind_unix(&path, 0o660).unwrap();
        drop(first);
        // The socket file the first listener left behind.
        assert!(path.exists());
        bind_unix(&path, 0o660).expect("a stale socket is replaced");

        let file = dir.path().join("not-a-socket");
        std::fs::write(&file, b"keep me").unwrap();
        assert!(bind_unix(&file, 0o660).unwrap_err().contains("not a socket"));
        assert_eq!(std::fs::read(&file).unwrap(), b"keep me");
    }

    #[tokio::test]
    async fn unix_peer_uid_check_allows_matching_uid_and_rejects_others() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("peer.sock");
        let listener = bind_unix(&path, 0o666).unwrap();
        let client_path = path.clone();
        let client = tokio::spawn(async move { UnixStream::connect(&client_path).await.unwrap() });
        let (server_stream, _) = listener.accept().await.unwrap();
        let _client_stream = client.await.unwrap();
        let my_uid = server_stream.peer_cred().unwrap().uid();

        assert!(check_peer_uid(&server_stream, &[my_uid]).is_ok());
        assert!(check_peer_uid(&server_stream, &[]).is_ok());
        let denied_uid = my_uid.wrapping_add(1);
        assert!(check_peer_uid(&server_stream, &[denied_uid])
            .unwrap_err()
            .contains("unauthorized peer uid"));
    }
}
