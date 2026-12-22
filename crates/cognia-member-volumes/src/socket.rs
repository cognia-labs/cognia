//! The service's socket: one JSON line in, one out, per connection.
//!
//! A request names a volume and an operation. A field it does not define is
//! refused rather than ignored, so a caller that thinks it chose a path or a
//! size learns that it did not.

use std::sync::Arc;
use std::time::Duration;

use cognia_host_service::line_message::{read_line, write_line};
use cognia_host_service::local_socket;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::BufReader;
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::Semaphore;

use crate::journal::VolumeId;
use crate::service::{Refusal, VolumeService};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_CONNECTIONS: usize = 32;

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Request {
    Create { volume: VolumeId },
    Open { volume: VolumeId },
    Close { volume: VolumeId },
    Destroy { volume: VolumeId },
    Status { volume: VolumeId },
    List {},
}

/// Run one request to its end. Blocking: it runs system tools.
pub fn answer(service: &VolumeService, request: Request) -> Value {
    let (volume, result) = match request {
        Request::List {} => {
            return match service.list() {
                Ok(volumes) => json!({ "ok": true, "volumes": volumes }),
                Err(refusal) => refused(None, &refusal),
            }
        }
        Request::Create { volume } => (volume.clone(), service.create(&volume)),
        Request::Open { volume } => (volume.clone(), service.open(&volume)),
        Request::Close { volume } => (volume.clone(), service.close(&volume)),
        Request::Destroy { volume } => (volume.clone(), service.destroy(&volume)),
        Request::Status { volume } => (volume.clone(), service.status(&volume)),
    };
    match result {
        Ok(status) => json!({ "ok": true, "volume": status }),
        Err(refusal) => refused(Some(&volume), &refusal),
    }
}

fn refused(volume: Option<&VolumeId>, refusal: &Refusal) -> Value {
    let volume = volume.map(ToString::to_string).unwrap_or_default();
    tracing::warn!(%volume, code = refusal.code, reason = %refusal.reason, "refused");
    json!({ "ok": false, "error": refusal.code })
}

async fn serve_one(stream: UnixStream, service: Arc<VolumeService>) -> Result<(), String> {
    let mut stream = BufReader::new(stream);
    let message = tokio::time::timeout(REQUEST_TIMEOUT, read_line(&mut stream))
        .await
        .map_err(|_| "no request arrived in time".to_string())??;
    let Some(message) = message else {
        return Ok(());
    };
    let reply = match serde_json::from_value::<Request>(message) {
        // The operation finishes even when the caller hangs up: half of a
        // destruction is worse than an unheard answer.
        Ok(request) => tokio::task::spawn_blocking(move || answer(&service, request))
            .await
            .map_err(|e| e.to_string())?,
        Err(error) => {
            tracing::warn!(%error, "not a request");
            json!({ "ok": false, "error": "request_invalid" })
        }
    };
    write_line(&mut stream, &reply).await
}

pub async fn serve(
    listener: UnixListener,
    allowed_uids: Vec<u32>,
    service: Arc<VolumeService>,
) -> Result<(), String> {
    let slots = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        let slot = slots
            .clone()
            .acquire_owned()
            .await
            .map_err(|e| e.to_string())?;
        let (stream, _) = listener
            .accept()
            .await
            .map_err(|e| format!("accept failed: {e}"))?;
        if let Err(reason) = local_socket::check_peer(&stream, &allowed_uids) {
            tracing::warn!(%reason, "rejected a peer");
            continue;
        }
        let service = service.clone();
        tokio::spawn(async move {
            let _slot = slot;
            if let Err(error) = serve_one(stream, service).await {
                tracing::debug!(%error, "a connection ended early");
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::service::tests::{config, id, FakeDisk};
    use zeroize::Zeroizing;

    #[test]
    fn a_request_is_an_operation_and_an_id() {
        let parse = |value| serde_json::from_value::<Request>(value).is_ok();
        let volume = "a".repeat(32);
        assert!(parse(json!({ "op": "open", "volume": volume })));
        assert!(parse(json!({ "op": "list" })));
        for wrong in [
            json!({ "op": "open" }),
            json!({ "op": "open", "volume": "../../etc" }),
            json!({ "op": "open", "volume": volume, "path": "/etc" }),
            json!({ "op": "create", "volume": volume, "sizeMib": 1 }),
            json!({ "op": "list", "volume": volume }),
            json!({ "op": "run", "volume": volume }),
        ] {
            assert!(!parse(wrong.clone()), "{wrong}");
        }
    }

    #[tokio::test]
    async fn the_socket_answers_its_caller_and_nobody_else() {
        let dir = tempfile::tempdir().unwrap();
        let service = Arc::new(
            VolumeService::new(
                config(dir.path()),
                Zeroizing::new([7; 32]),
                Arc::new(FakeDisk::default()),
            )
            .unwrap(),
        );
        // SAFETY: getuid has no preconditions.
        let me = unsafe { libc::getuid() };
        let ask = async |uid: u32, request: Value| {
            let path = dir.path().join("s.sock");
            let listener = local_socket::bind(&path, 0o600).unwrap();
            let server = tokio::spawn(serve(listener, vec![uid], service.clone()));
            let mut stream = BufReader::new(UnixStream::connect(&path).await.unwrap());
            let _ = write_line(&mut stream, &request).await;
            let reply = read_line(&mut stream).await;
            server.abort();
            reply.ok().flatten()
        };
        let volume = id('a').to_string();
        let create = json!({ "op": "create", "volume": volume });
        assert_eq!(ask(me.wrapping_add(1), create.clone()).await, None);
        assert_eq!(
            ask(me, json!({ "op": "list" })).await,
            Some(json!({ "ok": true, "volumes": [] }))
        );
        assert_eq!(
            ask(me, create).await,
            Some(json!({
                "ok": true,
                "volume": { "volume": volume, "state": "closed", "sizeMib": 100 }
            }))
        );
        assert_eq!(
            ask(me, json!({ "op": "open", "volume": "x" })).await,
            Some(json!({ "ok": false, "error": "request_invalid" }))
        );
        // The caller learns what was refused, not where it lives.
        assert_eq!(
            ask(me, json!({ "op": "open", "volume": "b".repeat(32) })).await,
            Some(json!({ "ok": false, "error": "volume_not_found" }))
        );
    }
}
