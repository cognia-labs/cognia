//! HTTP handlers for the CLI bridge.
//!
//! All handlers share the same response envelope:
//!
//! ```json
//! { "ok": true,  "pluginId": "..." }
//! { "ok": false, "error": "human readable" }
//! ```
//!
//! Uninstall waits for runtime and data cleanup before publishing its event.
//! Development reload additionally round-trips through the renderer and only
//! succeeds after a new active lifecycle generation is proven.

use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Json, Response},
};
use chrono::Utc;
use cognia_companion_rpc::route_tickets;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::Manager;

use super::SharedState;

mod handoff;
mod host_state;
mod plugin_install;
mod plugin_reload;

// Keep a single router-facing API for both the HTTP server and the desktop commands.
pub use handoff::*;
pub use host_state::*;
pub use plugin_install::*;
pub use plugin_reload::*;

#[derive(Debug, Serialize)]
struct ErrResponse {
    ok: bool,
    error: String,
}

// ─────────────────────────────────────────────────────────────────────────────
// Handlers
// ─────────────────────────────────────────────────────────────────────────────

pub async fn health(State(_state): State<SharedState>) -> Response {
    Json(json!({ "ok": true })).into_response()
}

// ─────────────────────────────────────────────────────────────────────────────
// Renderer-backed routes — twin context / agent teams
// ─────────────────────────────────────────────────────────────────────────────

/// Round-trip one renderer-backed command through the WebView and wrap the
/// result in the bridge's `{ ok, result | error }` envelope. Renderer-side
/// handler failures come back as 502 (the desktop is up but the renderer
/// declined / errored); timeouts read the same way.
async fn renderer_roundtrip(
    state: &SharedState,
    command: &str,
    payload: serde_json::Value,
) -> Response {
    renderer_roundtrip_with_timeout(
        state,
        command,
        payload,
        super::renderer_bridge::DEFAULT_TIMEOUT,
    )
    .await
}

async fn renderer_roundtrip_with_timeout(
    state: &SharedState,
    command: &str,
    payload: serde_json::Value,
    timeout: std::time::Duration,
) -> Response {
    match state
        .renderer
        .clone()
        .dispatch(&state.app_handle, command, payload, timeout)
        .await
    {
        Ok(result) => Json(json!({ "ok": true, "result": result })).into_response(),
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "ok": false, "error": err })),
        )
            .into_response(),
    }
}

/// `POST /api/dev/twin/context` — build the twin runtime context for a
/// message (renderer runs `tryBuildRetrievalVectorDeps` → `applyTwinContext`). The
/// renderer handler returns REDACTED prompt segments only — raw chunk
/// content never crosses this boundary.
pub async fn twin_context(
    State(state): State<SharedState>,
    Json(payload): Json<serde_json::Value>,
) -> Response {
    renderer_roundtrip(&state, "twin_context_get", payload).await
}

/// `POST /api/dev/teams/list` — project the renderer's AgentTeam store.
pub async fn teams_list(
    State(state): State<SharedState>,
    Json(payload): Json<serde_json::Value>,
) -> Response {
    renderer_roundtrip(&state, "agent_team_list", payload).await
}

/// `POST /api/dev/teams/run` — fire-and-forget start of a team run.
pub async fn teams_run(
    State(state): State<SharedState>,
    Json(payload): Json<serde_json::Value>,
) -> Response {
    renderer_roundtrip(&state, "agent_team_run", payload).await
}

/// `POST /api/dev/teams/run-status` — newest run row + events since a
/// cursor, projected without step payloads (PII posture).
pub async fn teams_run_status(
    State(state): State<SharedState>,
    Json(payload): Json<serde_json::Value>,
) -> Response {
    renderer_roundtrip(&state, "agent_team_run_status", payload).await
}

// ─────────────────────────────────────────────────────────────────────────────
// ACP socket-ticket broker
// ─────────────────────────────────────────────────────────────────────────────

/// Synthetic device identity minted for the `cognia acp` stdio bridge. One
/// fixed id (rather than one per connection) keeps the paired-devices view
/// clean and lets the deny list revoke the whole surface in one entry.
const ACP_DEVICE_ID: &str = "acp-cli";

/// Account id stamped into ACP bridge tickets. Purely local (the companion
/// JWT layer only validates the format), but stable so audit lines and
/// `whoami` output are recognizable.
const ACP_ACCOUNT_ID: &str = "local_acct_acp";

/// Build the broker response payload from resolved inputs. Split from the
/// axum handler so the ticket/URL contract is unit-testable without a Tauri
/// app handle.
fn build_acp_ticket_payload(port: u16, ticket: &str, tls_fingerprint: &str) -> serde_json::Value {
    json!({
        "ok": true,
        "wsUrl": format!("wss://127.0.0.1:{port}/ws/acp"),
        "ticket": ticket,
        "tlsFingerprint": tls_fingerprint,
    })
}

/// `POST /api/dev/acp/ticket` — mint a single-use canonical socket ticket for the
/// `cognia acp` stdio↔WS bridge and point it at the companion API's
/// `/ws/acp` endpoint.
///
/// Trust model: identical to plugin install — loopback origin + per-launch
/// dev token (enforced by the router middleware). The durable principal has
/// only the canonical `agent.run` capability and stays hidden from the paired
/// device inventory.
pub async fn acp_ticket(State(state): State<SharedState>) -> Response {
    let Some(server_state) = state
        .app_handle
        .try_state::<crate::companion_api::CompanionServerState>()
    else {
        return err_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "companion server state unavailable",
        );
    };
    let Some(port) = server_state.bound_port() else {
        return err_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "companion API server is not running — start it from Settings → Companion",
        );
    };
    let Some(store) = crate::companion_api::security_store::security_store() else {
        return err_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "companion security store is unavailable",
        );
    };
    let now = Utc::now().timestamp();
    if let Err(error) = store.ensure_service_principal(
        ACP_ACCOUNT_ID,
        ACP_DEVICE_ID,
        "Cognia ACP CLI",
        &["agent.run"],
        now,
    ) {
        return err_response(StatusCode::INTERNAL_SERVER_ERROR, &error.to_string());
    }
    let ticket =
        match store.issue_socket_ticket(ACP_ACCOUNT_ID, ACP_DEVICE_ID, "/ws/acp", "acp", now, 60) {
            Ok(ticket) => ticket,
            Err(error) => {
                return err_response(StatusCode::INTERNAL_SERVER_ERROR, &error.to_string());
            }
        };
    Json(build_acp_ticket_payload(
        port,
        &ticket,
        &crate::companion_api::tls_fingerprint(),
    ))
    .into_response()
}

fn err_response(status: StatusCode, message: &str) -> Response {
    (
        status,
        Json(ErrResponse {
            ok: false,
            error: message.to_string(),
        }),
    )
        .into_response()
}

// ─────────────────────────────────────────────────────────────────────────────
// Gateway route tickets (ADR-0163)
// ─────────────────────────────────────────────────────────────────────────────

/// `POST /api/dev/gateway/route-ticket` — mint a session-scoped route ticket
/// against the desktop gateway's current snapshot. This is what lets
/// `cognia-agent x` present a real ticket instead of an upstream provider
/// key that the listener can never accept.
pub async fn gateway_route_ticket(
    State(state): State<SharedState>,
    Json(request): Json<route_tickets::BridgeTicketRequest>,
) -> Response {
    let gateway = state.app_handle.state::<crate::gateway::GatewayState>();
    let status = gateway.status();
    let Some(port) = status.bound_port.filter(|_| status.running) else {
        return err_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "the LLM gateway is not running — enable it in Settings → Gateway",
        );
    };
    match route_tickets::mint_bridge_ticket(&gateway, request) {
        Ok(minted) => Json(route_tickets::bridge_ticket_payload(&minted, port)).into_response(),
        Err((status, message)) => err_response(status, &message),
    }
}

/// `POST /api/dev/gateway/route-ticket/revoke` body.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteTicketRevokeRequest {
    pub ticket_id: String,
}

/// `POST /api/dev/gateway/route-ticket/revoke` — revoke a route ticket by
/// id. `cognia-agent x` calls this when its agent exits so the secret it
/// stamped into that process's environment stops routing immediately
/// instead of on the ticket's TTL. Idempotent: an unknown or already
/// revoked id answers `revoked: false`, never an error.
pub async fn gateway_route_ticket_revoke(
    State(state): State<SharedState>,
    Json(request): Json<RouteTicketRevokeRequest>,
) -> Response {
    let ticket_id = request.ticket_id.trim().to_string();
    if ticket_id.is_empty() {
        return err_response(StatusCode::BAD_REQUEST, "ticketId is required");
    }
    let gateway = state.app_handle.state::<crate::gateway::GatewayState>();
    let revoked = gateway.revoke_route_ticket(&ticket_id);
    Json(json!({ "ok": true, "ticketId": ticket_id, "revoked": revoked })).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn route_ticket_revoke_request_reads_camel_case_and_nothing_else() {
        let request: RouteTicketRevokeRequest =
            serde_json::from_value(json!({ "ticketId": "rt_1" })).unwrap();
        assert_eq!(request.ticket_id, "rt_1");
        assert!(serde_json::from_value::<RouteTicketRevokeRequest>(json!({})).is_err());
    }

    #[test]
    fn acp_ticket_payload_uses_single_use_ticket_shape() {
        let payload = build_acp_ticket_payload(7890, "ticket-a", "AA:BB");
        assert_eq!(payload["ok"], true);
        assert_eq!(payload["wsUrl"], "wss://127.0.0.1:7890/ws/acp");
        assert_eq!(payload["tlsFingerprint"], "AA:BB");
        assert_eq!(payload["ticket"], "ticket-a");
        assert!(payload.get("token").is_none());
    }

    #[test]
    fn acp_ticket_payload_uses_bound_port() {
        let payload = build_acp_ticket_payload(43210, "ticket-a", "");
        assert_eq!(payload["wsUrl"], "wss://127.0.0.1:43210/ws/acp");
    }
}
