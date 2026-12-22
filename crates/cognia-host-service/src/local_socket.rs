//! A Unix socket another local process is admitted to by its uid: how
//! `cognia-server` reaches the services beside it (the Docker proxy, ADR-0272;
//! the member volume service and the desktop gateway, ADR-0276).

use std::path::Path;

use tokio::net::{UnixListener, UnixStream};

/// Bind the listener, replacing a socket a previous run left behind. Anything
/// else at the path is refused, never deleted: a misconfigured path must not
/// remove the file it names.
pub fn bind(path: &Path, socket_mode: u32) -> Result<UnixListener, String> {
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
    let listener = UnixListener::bind(path)
        .map_err(|e| format!("cannot listen on {}: {e}", path.display()))?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(socket_mode))
        .map_err(|e| format!("cannot set permissions on {}: {e}", path.display()))?;
    Ok(listener)
}

/// Refuse a peer whose uid is not listed, before any of its bytes are read.
pub fn check_peer(stream: &UnixStream, allowed_uids: &[u32]) -> Result<(), String> {
    let uid = stream
        .peer_cred()
        .map_err(|e| format!("cannot read Unix socket peer credentials: {e}"))?
        .uid();
    if !allowed_uids.contains(&uid) {
        return Err(format!(
            "refused a connection from unauthorized peer uid {uid}"
        ));
    }
    Ok(())
}

/// Parse a comma-separated uid list. An empty list is refused: it would admit
/// nobody, and nobody meant that.
pub fn parse_uids(raw: &str) -> Result<Vec<u32>, String> {
    let uids = raw
        .split(',')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(|part| {
            part.parse()
                .map_err(|e| format!("{part:?} is not a uid: {e}"))
        })
        .collect::<Result<Vec<u32>, String>>()?;
    if uids.is_empty() {
        return Err("no uid is allowed to connect".into());
    }
    Ok(uids)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_stale_socket_is_replaced_and_anything_else_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("service.sock");
        drop(bind(&path, 0o660).unwrap());
        // The socket file the first listener left behind.
        assert!(path.exists());
        bind(&path, 0o660).expect("a stale socket is replaced");

        let file = dir.path().join("not-a-socket");
        std::fs::write(&file, b"keep me").unwrap();
        assert!(bind(&file, 0o660).unwrap_err().contains("not a socket"));
        assert_eq!(std::fs::read(&file).unwrap(), b"keep me");
    }

    #[tokio::test]
    async fn only_a_listed_uid_is_admitted() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("peer.sock");
        let listener = bind(&path, 0o666).unwrap();
        let _client = UnixStream::connect(&path).await.unwrap();
        let (server, _) = listener.accept().await.unwrap();
        let mine = server.peer_cred().unwrap().uid();
        assert!(check_peer(&server, &[mine]).is_ok());
        assert!(check_peer(&server, &[]).is_err());
        assert!(check_peer(&server, &[mine.wrapping_add(1)])
            .unwrap_err()
            .contains("unauthorized peer uid"));
    }

    #[test]
    fn a_uid_list_names_somebody() {
        assert_eq!(parse_uids("10001, 0").unwrap(), [10001, 0]);
        assert!(parse_uids(" , ").is_err());
        assert!(parse_uids("root").is_err());
    }
}
