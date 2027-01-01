//! Loopback/operator maintenance endpoints used by the provider-neutral agent.

use axum::{extract::Json, http::StatusCode, response::IntoResponse};
use serde::Deserialize;
use serde_json::json;
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// Set while a `/maintenance/backup` call runs. The write pause covers only its
/// snapshot, so it does not keep a second call away.
static BACKUP_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

struct BackupFlightGuard;

impl BackupFlightGuard {
    fn acquire() -> Result<Self, String> {
        BACKUP_IN_FLIGHT
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self)
            .map_err(|_| "backup deferred: another backup is already in progress".to_string())
    }
}

impl Drop for BackupFlightGuard {
    fn drop(&mut self) {
        BACKUP_IN_FLIGHT.store(false, Ordering::Release);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BackupRequest {
    backup_id: String,
}

pub async fn backup_handler(Json(request): Json<BackupRequest>) -> impl IntoResponse {
    match to_its_end(coordinated_backup(request)).await {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "code": "backup_failed", "message": error })),
        )
            .into_response(),
    }
}

/// Run a backup in a task of its own. When the caller goes away the copying
/// cannot be stopped, and the next request has to be told so instead of
/// starting a second copy.
async fn to_its_end<T: Send + 'static>(
    backup: impl Future<Output = Result<T, String>> + Send + 'static,
) -> Result<T, String> {
    tokio::spawn(backup)
        .await
        .unwrap_or_else(|error| Err(format!("the backup did not finish: {error}")))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RotateKeyRequest {
    key_version: String,
}

/// Rotate the running server's secret store to a master key version the
/// operator provisioned. It answers success only when the next start can read
/// the store as it is configured now.
pub async fn rotate_key_handler(Json(request): Json<RotateKeyRequest>) -> impl IntoResponse {
    match tokio::task::spawn_blocking(move || rotate_key(&request)).await {
        Ok(Ok(result)) => (StatusCode::OK, Json(result)).into_response(),
        failed => {
            let message = match failed {
                Ok(Err(error)) => error,
                _ => "the key rotation did not finish".to_string(),
            };
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "code": "key_rotation_failed", "message": message })),
            )
                .into_response()
        }
    }
}

fn rotate_key(request: &RotateKeyRequest) -> Result<serde_json::Value, String> {
    use cognia_secrets::secret_store;
    let data_dir = std::env::var_os("COGNIA_DATA_DIR")
        .map(PathBuf::from)
        .ok_or_else(|| "COGNIA_DATA_DIR is required for online key rotation".to_string())?;
    secret_store::rotate_open_store(&data_dir, &request.key_version)?;
    Ok(json!({
        "keyVersion": request.key_version,
        "nextStartVerified": true,
        // While this is false, the next start needs the version's file.
        "configuredKeyIsCurrent": secret_store::configured_key_opens_store(&data_dir)?,
    }))
}

/// A backup's write pause. Its length is what the backup costs the people using
/// the Host, so it is logged.
struct BackupPause {
    _writes: super::server::WritePauseGuard,
    began: Instant,
}

impl BackupPause {
    async fn begin() -> Result<Self, String> {
        let began = Instant::now();
        Ok(Self {
            _writes: super::server::pause_writes().await?,
            began,
        })
    }
}

impl Drop for BackupPause {
    fn drop(&mut self) {
        log::info!("backup: writes were paused for {:?}", self.began.elapsed());
    }
}

async fn coordinated_backup(request: BackupRequest) -> Result<serde_json::Value, String> {
    let data_dir = std::env::var_os("COGNIA_DATA_DIR")
        .map(PathBuf::from)
        .ok_or_else(|| "COGNIA_DATA_DIR is required for online backup".to_string())?;
    super::backup::preflight_online_backup(&request.backup_id)?;
    let _flight = BackupFlightGuard::acquire()?;
    // Asked again in the pause. Here it spares a busy Host the copying that
    // comes before one.
    refuse_while_working().await?;
    let result = super::backup::create_online_backup(
        &data_dir,
        &request.backup_id,
        pause_for_snapshot,
    )
    .await?;
    serde_json::to_value(result).map_err(|error| format!("serialize backup result: {error}"))
}

async fn pause_for_snapshot() -> Result<BackupPause, String> {
    let pause = BackupPause::begin().await?;
    refuse_while_working().await?;
    Ok(pause)
}

/// Refuse a backup while brain turns or worker slots are running: they write to
/// the stores under the data directory without passing the write barrier.
async fn refuse_while_working() -> Result<(), String> {
    if !super::ws_bridge::refresh_brain_activities(Duration::from_secs(3)).await {
        return Err("backup deferred: connected brain did not report idle state in time".into());
    }
    let now_ms = chrono::Utc::now().timestamp_millis();
    let brain_connected = super::ws_bridge::bridge_ready();
    let active_brain_runs = super::host_update::idle::brain_runs(
        brain_connected,
        super::ws_bridge::brain_activity(),
        now_ms,
    )
    .zip(super::host_update::idle::person_runs(
        &super::ws_bridge::person_activities(),
        now_ms,
    ))
    .map(|(operator, persons)| operator.saturating_add(persons));
    let busy_workers = super::ws_worker::busy_worker_slots();
    if active_brain_runs != Some(0) || busy_workers > 0 {
        return Err(format!(
            "backup deferred: active background work in progress (brain_runs={active_brain_runs:?}, worker_slots={busy_workers})"
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn backup_request_rejects_unknown_fields() {
        assert!(serde_json::from_value::<BackupRequest>(json!({
            "backupId": "backup-1",
            "argv": ["sh", "-c", "unsafe"]
        }))
        .is_err());
    }

    #[test]
    fn rotate_key_request_names_a_version_and_nothing_else() {
        assert!(serde_json::from_value::<RotateKeyRequest>(json!({ "keyVersion": "v2" })).is_ok());
        assert!(serde_json::from_value::<RotateKeyRequest>(json!({
            "keyVersion": "v2",
            "newKey": "0".repeat(64)
        }))
        .is_err());
    }

    #[test]
    fn backup_flight_guard_serializes_concurrent_backups_after_write_unpause() {
        let first = BackupFlightGuard::acquire().expect("first backup acquires flight guard");
        let second = BackupFlightGuard::acquire();
        assert!(second.is_err());
        drop(first);
        let third = BackupFlightGuard::acquire().expect("flight guard released on drop");
        drop(third);
    }

    #[tokio::test]
    async fn a_backup_pause_refuses_writes_until_it_is_dropped() {
        let pause = BackupPause::begin().await.unwrap();
        assert!(!crate::server::is_accepting_writes());
        // The blocking thread that takes the snapshot ends it.
        tokio::task::spawn_blocking(move || drop(pause)).await.unwrap();
        assert!(crate::server::is_accepting_writes());
    }

    #[tokio::test]
    async fn a_backup_goes_on_when_its_caller_disconnects() {
        let (release, released) = tokio::sync::oneshot::channel::<()>();
        let (finish, finished) = tokio::sync::oneshot::channel::<()>();
        let mut request = Box::pin(to_its_end(async move {
            released.await.map_err(|error| error.to_string())?;
            finish.send(()).map_err(|()| "nobody waits".to_string())
        }));
        tokio::select! {
            _ = &mut request => panic!("the backup is not released yet"),
            () = tokio::task::yield_now() => {}
        }
        drop(request);
        release.send(()).unwrap();
        finished.await.unwrap();
    }

    fn state() -> crate::SharedState {
        Arc::new(crate::CompanionState {
            secret: parking_lot::RwLock::new(b"maintenance-test-secret-32-bytes".to_vec()),
            deny_list: Arc::new(crate::deny_list::DenyList::new()),
            renderer: None,
            runtime: crate::runtime::unwired(),
            idempotency: Arc::new(crate::idempotency::IdempotencyCache::new()),
            event_bus: crate::event_bus::EventBus::new(),
            sync_bridge: crate::sync_bridge::SyncBridge::new(),
            desktop_messages_bridge: crate::desktop_messages_bridge::DesktopMessagesBridge::new(),
            desktop_writes_bridge: crate::desktop_writes_bridge::DesktopWritesBridge::new(),
            sync_registry: crate::sync_registry::SyncTableRegistry::with_defaults(),
            rate_limiter: crate::rate_limit::RateLimiter::with_defaults(),
            push_tokens: crate::push::PushTokenRegistry::new(),
        })
    }

    #[tokio::test(start_paused = true)]
    async fn a_brain_that_does_not_say_it_is_idle_defers_the_backup_and_writes_go_on() {
        use crate::ws_bridge::test_support;
        let _slot = test_support::lock_slot().await;
        test_support::clear_socket_for_testing();
        let _silent = test_support::install_socket_for_testing(&state());
        let deferred = pause_for_snapshot().await;
        test_support::clear_socket_for_testing();
        assert!(deferred.err().unwrap().contains("did not report idle state"));
        assert!(crate::server::is_accepting_writes());
    }
}
