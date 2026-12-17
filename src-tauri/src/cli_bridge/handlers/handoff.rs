//! CLI transcript handoff to the desktop renderer.
use super::{renderer_roundtrip, ErrResponse, SharedState};
use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Json, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::json;

/// One transcript turn handed off from the standalone CLI.
#[derive(Debug, Deserialize, Serialize)]
pub struct HandoffMessage {
    pub role: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parts: Option<Vec<serde_json::Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<serde_json::Value>,
}

/// Wire shape for `POST /api/dev/sessions/handoff` — a CLI session
/// transcript the desktop should materialise + open. The handler never
/// touches Dexie itself (that's a renderer concern); the renderer imports and opens the session
/// before acknowledging the request.
#[derive(Debug, Deserialize)]
pub struct SessionHandoffRequest {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub messages: Vec<HandoffMessage>,
    /// Opaque run context (provider/model/cwd) forwarded verbatim.
    #[serde(default)]
    pub meta: Option<serde_json::Value>,
}

/// Build the `session_handoff` renderer payload. Pure so the wire
/// shape is unit-testable without a running Tauri app.
fn build_handoff_event(req: &SessionHandoffRequest) -> serde_json::Value {
    json!({
        "sessionId": req.session_id,
        "title": req.title,
        "messages": req.messages,
        "meta": req.meta,
    })
}

/// `POST /api/dev/sessions/handoff` — receive a CLI session transcript and
/// await the renderer transaction before acknowledging the actual imported id.
/// Missing renderer, timeout, and failed persistence return a failure envelope.
pub async fn handoff(
    State(state): State<SharedState>,
    Json(req): Json<SessionHandoffRequest>,
) -> Response {
    if req.session_id.trim().is_empty() {
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(ErrResponse {
                ok: false,
                error: "sessionId is required".into(),
            }),
        )
            .into_response();
    }
    let event = build_handoff_event(&req);
    renderer_roundtrip(&state, "session_handoff", event).await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn build_handoff_event_shapes_payload() {
        let req = SessionHandoffRequest {
            session_id: "s_cli_1".into(),
            title: Some("Fix the bug".into()),
            messages: vec![
                HandoffMessage {
                    role: "user".into(),
                    content: "fix it".into(),
                    id: None,
                    parts: None,
                    metadata: None,
                },
                HandoffMessage {
                    role: "assistant".into(),
                    content: "done".into(),
                    id: None,
                    parts: None,
                    metadata: None,
                },
            ],
            meta: Some(json!({ "provider": "anthropic", "model": "claude-x" })),
        };
        let ev = build_handoff_event(&req);
        assert_eq!(ev["sessionId"], "s_cli_1");
        assert_eq!(ev["title"], "Fix the bug");
        assert_eq!(ev["messages"][0]["role"], "user");
        assert_eq!(ev["messages"][1]["content"], "done");
        assert_eq!(ev["meta"]["provider"], "anthropic");
    }

    #[test]
    fn build_handoff_event_preserves_structured_parts() {
        let req: SessionHandoffRequest = serde_json::from_value(json!({
            "sessionId": "rich",
            "messages": [{ "id": "source", "role": "assistant", "content": "result",
                "parts": [{ "type": "dynamic-tool", "toolCallId": "call", "output": "passed" }],
                "metadata": { "turnKey": "turn" } }]
        }))
        .unwrap();
        let ev = build_handoff_event(&req);
        assert_eq!(ev["messages"][0]["id"], "source");
        assert_eq!(ev["messages"][0]["parts"][0]["output"], "passed");
        assert_eq!(ev["messages"][0]["metadata"]["turnKey"], "turn");
    }

    #[test]
    fn build_handoff_event_tolerates_minimal_request() {
        let req = SessionHandoffRequest {
            session_id: "s1".into(),
            title: None,
            messages: vec![],
            meta: None,
        };
        let ev = build_handoff_event(&req);
        assert_eq!(ev["sessionId"], "s1");
        assert!(ev["title"].is_null());
        assert_eq!(ev["messages"].as_array().unwrap().len(), 0);
    }
}
