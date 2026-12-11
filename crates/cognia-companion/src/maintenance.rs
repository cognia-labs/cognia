//! Loopback/operator maintenance endpoints used by the provider-neutral agent.

use axum::{extract::Json, http::StatusCode, response::IntoResponse};
use serde::Deserialize;
use serde_json::json;
use std::path::PathBuf;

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

async fn coordinated_backup(request: BackupRequest) -> Result<serde_json::Value, String> {
    let data_dir = std::env::var_os("COGNIA_DATA_DIR")
        .map(PathBuf::from)
        .ok_or_else(|| "COGNIA_DATA_DIR is required for online backup".to_string())?;
    let _write_pause = super::server::pause_writes().await?;
    // R-04 (F3): after RPC writes drain, confirm no long-running Brain turns or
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
    let result = super::backup::create_backup(&data_dir, &request.backup_id).await?;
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
}
