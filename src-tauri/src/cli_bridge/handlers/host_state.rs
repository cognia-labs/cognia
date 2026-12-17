//! Local HostState commands and replay-backed long polls.
use std::collections::HashMap;

use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::{IntoResponse, Json, Response},
};
use serde_json::json;
use tauri::Manager;

use super::{renderer_roundtrip, SharedState};

fn host_state_payload(
    mut payload: serde_json::Value,
    host_id: impl FnOnce() -> String,
) -> Result<serde_json::Value, &'static str> {
    let map = payload
        .as_object_mut()
        .ok_or("HostState request must be an object")?;
    let local_account_id = map
        .get("accountId")
        .and_then(serde_json::Value::as_str)
        .ok_or("accountId is required")?
        .to_owned();
    map.insert(
        "callerAccountId".to_string(),
        serde_json::Value::String(local_account_id),
    );
    map.insert(
        "authoritativeHostId".to_string(),
        serde_json::Value::String(host_id()),
    );
    Ok(payload)
}

async fn host_state_roundtrip(
    state: &SharedState,
    command: &str,
    payload: serde_json::Value,
) -> Response {
    let payload = host_state_payload(payload, || {
        state
            .app_handle
            .state::<crate::companion_api::CompanionServerState>()
            .host_id()
            .unwrap_or_else(|| "host-unavailable".to_string())
    });
    match payload {
        Ok(value) => renderer_roundtrip(state, command, value).await,
        Err(message) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "ok": false, "error": message })),
        )
            .into_response(),
    }
}

pub async fn host_state_snapshot(
    State(state): State<SharedState>,
    Json(payload): Json<serde_json::Value>,
) -> Response {
    host_state_roundtrip(&state, "host_state_snapshot", payload).await
}

pub async fn host_state_submit(
    State(state): State<SharedState>,
    Json(payload): Json<serde_json::Value>,
) -> Response {
    host_state_roundtrip(&state, "host_state_submit", payload).await
}

pub async fn host_state_status(
    State(state): State<SharedState>,
    Json(payload): Json<serde_json::Value>,
) -> Response {
    host_state_roundtrip(&state, "host_state_status", payload).await
}

/// Long poll served from the replay ring first, then from the live broadcast.
///
/// The CLI reopens this immediately after each response, so anything published
/// during that turnaround was already sent before the new receiver existed.
/// Reading the ring — after subscribing, so the two cannot race — is what makes
/// those events recoverable instead of silently skipped. `gap` tells the client
/// the retained window no longer reaches its cursor, so it must re-snapshot
/// rather than resume from a hole.
pub async fn host_state_events(
    State(state): State<SharedState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let after = query
        .get("afterHostSeq")
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(0);
    let log = state.host_state_events.clone();
    // Subscribe BEFORE reading the ring: an event landing between the two is
    // then seen by the receiver, never dropped by both.
    let mut receiver = log.subscribe();
    let mut events = log.replay_after(after);
    let mut lagged = false;

    if events.is_empty() {
        let waited = tokio::time::timeout(std::time::Duration::from_secs(25), async {
            loop {
                match receiver.recv().await {
                    Ok(event) => {
                        if crate::cli_bridge::event_host_seq(&event) > after {
                            break Some(event);
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        lagged = true;
                        break None;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break None,
                }
            }
        })
        .await
        .ok()
        .flatten();
        events.extend(waited);
    }

    // `after == 0` means the caller just snapshotted, so there is nothing older
    // it could be missing.
    let truncated = after > 0
        && log
            .oldest_host_seq()
            .is_some_and(|oldest| oldest > after.saturating_add(1));
    Json(json!({ "ok": true, "events": events, "gap": lagged || truncated })).into_response()
}

/// Cursor-based long poll for canonical Agent RPC v2 envelopes. Attached TUI
/// clients feed these unchanged through `canonicalEnvelopeToActions`.
pub async fn host_state_agent_events(
    State(state): State<SharedState>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let after = query
        .get("afterCursor")
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(0);
    let log = state.agent_events.clone();
    let mut receiver = log.subscribe();
    let mut records = log.replay_after(after);
    let mut lagged = false;

    if records.is_empty() {
        let waited = tokio::time::timeout(std::time::Duration::from_secs(25), async {
            loop {
                match receiver.recv().await {
                    Ok(record) if record.cursor > after => break Some(record),
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        lagged = true;
                        break None;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break None,
                }
            }
        })
        .await
        .ok()
        .flatten();
        records.extend(waited);
        // Drain the replay ring again so a burst that followed the wake-up
        // event is returned in the same response instead of stranding records
        // between consecutive long polls.
        let cursor = records.last().map_or(after, |record| record.cursor);
        records.extend(log.replay_after(cursor));
    }

    let truncated = after > 0
        && log
            .oldest_cursor()
            .is_some_and(|oldest| oldest > after.saturating_add(1));
    let cursor = records.last().map_or(after, |record| record.cursor);
    let events = records
        .into_iter()
        .map(|record| record.event)
        .collect::<Vec<_>>();
    Json(json!({
        "ok": true,
        "events": events,
        "cursor": cursor,
        "gap": lagged || truncated,
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn renderer_context_is_bound_to_the_selected_profile_and_actual_host() {
        let payload = json!({
            "accountId": "local",
            "callerAccountId": "other",
            "authoritativeHostId": "other-host",
            "actions": [{"type": "session.create"}]
        });
        let scoped = host_state_payload(payload, || "desktop".to_owned()).unwrap();
        assert_eq!(scoped["callerAccountId"], "local");
        assert_eq!(scoped["authoritativeHostId"], "desktop");
        assert_eq!(scoped["actions"][0]["type"], "session.create");
    }

    #[test]
    fn rejects_malformed_context_before_resolving_the_host() {
        for (value, reason) in [
            (json!([]), "HostState request must be an object"),
            (json!({"accountId": 3}), "accountId is required"),
            (json!({}), "accountId is required"),
        ] {
            let actual = host_state_payload(value, || panic!("invalid request resolved its host"));
            assert_eq!(actual.unwrap_err(), reason);
        }
    }
}
