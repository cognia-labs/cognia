//! Loopback/operator maintenance endpoints used by the provider-neutral agent.

use axum::{extract::Json, http::StatusCode, response::IntoResponse};
use serde::Deserialize;
use serde_json::json;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

/// Dedicated backup mutual-exclusion flag so releasing `WritePauseGuard` early
/// after staging still serializes concurrent `/maintenance/backup` calls.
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
    match coordinated_backup(request).await {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "code": "backup_failed", "message": error })),
        )
            .into_response(),
    }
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

async fn coordinated_backup(request: BackupRequest) -> Result<serde_json::Value, String> {
    let data_dir = std::env::var_os("COGNIA_DATA_DIR")
        .map(PathBuf::from)
        .ok_or_else(|| "COGNIA_DATA_DIR is required for online backup".to_string())?;
    super::backup::preflight_online_backup(&request.backup_id)?;
    let _flight = BackupFlightGuard::acquire()?;
    let write_pause = Arc::new(parking_lot::Mutex::new(Some(
        super::server::pause_writes().await?,
    )));
    // After RPC writes drain, confirm no long-running Brain turns or
    // worker slots are actively mutating SQLite stores under `data_dir`.
    if !super::ws_bridge::refresh_brain_activities(std::time::Duration::from_secs(3)).await {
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
    // Release the write-pause barrier as soon as consistent staging finishes so
    // verification, archive compression, encryption, and S3 upload do not block writes.
    let release_pause = Arc::clone(&write_pause);
    let result = super::backup::create_backup_with_snapshot_hook(
        &data_dir,
        &request.backup_id,
        move || {
            drop(release_pause.lock().take());
        },
    )
    .await?;
    drop(write_pause);
    serde_json::to_value(result).map_err(|error| format!("serialize backup result: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
