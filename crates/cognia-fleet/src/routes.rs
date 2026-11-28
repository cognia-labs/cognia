//! Fleet ingress routes, mounted on the companion API router.
//!
//! Auth tier: loopback-source + `X-Cognia-Fleet-Token` (shared token from
//! `~/.cognia/agent-monitor.json`). Loopback means a direct one: cloudflared
//! reaches this listener from loopback too, so the source is read through
//! [`cognia_companion_security::request_origin`], never from the peer alone,
//! and a request on the tunnel ingress listener is never loopback (ADR-0235).
//! Deliberately NOT the device-JWT tier
//! (a hook ping must not require mobile pairing) and NOT the pre-auth rate
//! limiter (hook events fire on every tool call; the token gates them).
//! Mounted AFTER `with_state` in `companion_api::server::build_router`, so
//! these are stateless `Router<()>` handlers reaching the process-global
//! [`super::FleetRuntime`].

use axum::{
    body::Bytes,
    extract::{ConnectInfo, Extension},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use std::net::SocketAddr;

use cognia_companion_security::request_origin::{is_direct_loopback, ListenerKind};

use super::registry::{FleetAgent, FleetEvent, RegistryEffect};
use super::{HookWaiter, PermissionBehavior, QuestionResponse};

pub const FLEET_TOKEN_HEADER: &str = "x-cognia-fleet-token";

/// Stateless fleet router — merged into the companion router post-`with_state`.
pub fn router() -> Router {
    Router::new()
        .route("/api/fleet/hook", post(hook_handler))
        .route(
            "/api/fleet/opencode/commands",
            post(opencode_commands_handler),
        )
        // Unversioned, like every other route on this listener. The generator
        // rejects a versioned runtime path outright
        // (`gen-companion-api.mjs`), and `docs/api/README.md` states that
        // versioned public paths are intentionally absent and 404. These two
        // predated the scan reaching this file, so nothing enforced either
        // claim here and the rule quietly had two exceptions.
        .route(
            "/api/fleet/opencode/commands/ack",
            post(opencode_command_ack_handler),
        )
        .route(
            "/api/fleet/opencode/commands/nack",
            post(opencode_command_nack_handler),
        )
}

/// Body for the OpenCode command poll.
#[derive(serde::Deserialize)]
struct CommandPollBody {
    #[serde(default)]
    session_ids: Vec<String>,
    /// The OpenCode server the plugin runs in; its poll keeps that instance's
    /// controls live (F35).
    #[serde(default)]
    pid: Option<u32>,
}

/// `POST /api/fleet/opencode/commands` — the OpenCode plugin long-polls for
/// queued send-message commands targeting the sessions it owns. Same loopback
/// + fleet-token gate as the hook endpoint.
async fn opencode_commands_handler(
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    listener: Option<Extension<ListenerKind>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(status) = authorize_command_route(addr, listener, &headers) {
        return status.into_response();
    }
    let body: CommandPollBody = match command_body(&body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    match super::runtime()
        .poll_opencode_commands(&body.session_ids, body.pid, super::command_poll_wait_ms())
        .await
    {
        Ok(commands) => Json(serde_json::json!({ "commands": commands })).into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": error })),
        )
            .into_response(),
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommandAckBody {
    id: String,
    result: Option<serde_json::Value>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommandNackBody {
    id: String,
    /// The lease this NACK ends; one from an older lease is ignored (F31).
    generation: u64,
    kind: super::outbox::NackKind,
    error: String,
}

/// `204` once applied, `409` for a stale lease's settlement, `404` for an
/// unknown command.
fn settlement_response(settled: Result<super::outbox::Settlement, String>) -> Response {
    match settled {
        Ok(super::outbox::Settlement::Applied) => StatusCode::NO_CONTENT.into_response(),
        Ok(super::outbox::Settlement::Stale) => StatusCode::CONFLICT.into_response(),
        Ok(super::outbox::Settlement::NotFound) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => (StatusCode::INTERNAL_SERVER_ERROR, error).into_response(),
    }
}

/// The listener a request arrived on. Untagged routers (the unit tests) are
/// local, as every listener before the tunnel ingress was.
fn listener_kind(listener: Option<Extension<ListenerKind>>) -> ListenerKind {
    listener.map(|Extension(kind)| kind).unwrap_or_default()
}

/// A command route's body, read only once the request is authorized: a
/// request from the tunnel or without the token learns nothing about the
/// shape the route expects.
fn command_body<T: serde::de::DeserializeOwned>(body: &[u8]) -> Result<T, Response> {
    serde_json::from_slice(body)
        .map_err(|error| (StatusCode::UNPROCESSABLE_ENTITY, error.to_string()).into_response())
}

fn authorize_command_route(
    addr: SocketAddr,
    listener: Option<Extension<ListenerKind>>,
    headers: &HeaderMap,
) -> Result<(), StatusCode> {
    if !is_direct_loopback(listener_kind(listener), Some(addr.ip()), headers) {
        return Err(StatusCode::FORBIDDEN);
    }
    let presented = headers
        .get(FLEET_TOKEN_HEADER)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    if !super::runtime().token_matches(presented) {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(())
}

async fn opencode_command_ack_handler(
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    listener: Option<Extension<ListenerKind>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(status) = authorize_command_route(addr, listener, &headers) {
        return status.into_response();
    }
    let body: CommandAckBody = match command_body(&body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    settlement_response(
        super::runtime()
            .ack_opencode_command(body.id, body.result)
            .await,
    )
}

async fn opencode_command_nack_handler(
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    listener: Option<Extension<ListenerKind>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(status) = authorize_command_route(addr, listener, &headers) {
        return status.into_response();
    }
    let body: CommandNackBody = match command_body(&body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    settlement_response(
        super::runtime()
            .nack_opencode_command(body.id, body.generation, body.kind, body.error)
            .await,
    )
}

/// `POST /api/fleet/hook` — Claude/Codex hook envelope ingress.
///
/// Fire-and-forget events answer `204` immediately. `PermissionRequest`
/// long-polls until the island answers (→ `200` with the Claude hook decision
/// JSON) or the wait budget lapses (→ `204` empty, so the hook script prints
/// nothing and Claude falls back to its own terminal prompt — fail-open).
async fn hook_handler(
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    listener: Option<Extension<ListenerKind>>,
    headers: HeaderMap,
    Json(event): Json<FleetEvent>,
) -> Response {
    if !is_direct_loopback(listener_kind(listener), Some(addr.ip()), &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let runtime = super::runtime();
    let presented = headers
        .get(FLEET_TOKEN_HEADER)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if !runtime.token_matches(presented) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if !runtime.is_enabled() {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }

    let agent = event.agent;
    let (effect, waiter) = runtime.ingest_hook(&event);
    // Capture the git branch off the async worker (bounded, once-per-turn) —
    // it's live subprocess I/O, so it can't live in the pure fold.
    if !matches!(effect, RegistryEffect::Ignored) {
        runtime.capture_git_branch(&event).await;
    }
    match waiter {
        None if matches!(effect, RegistryEffect::Ignored) => {
            StatusCode::UNPROCESSABLE_ENTITY.into_response()
        }
        None => StatusCode::NO_CONTENT.into_response(),
        Some(HookWaiter::Permission(request)) => {
            match runtime
                .wait_for_permission(request, super::permission_wait_ms())
                .await
            {
                Some(behavior) => Json(permission_decision(agent, behavior)).into_response(),
                None => StatusCode::NO_CONTENT.into_response(),
            }
        }
        // AskUserQuestion long-poll: answer with the island's option selections
        // as an `allow` + `updatedInput.answers` decision; empty `204` on
        // timeout so the agent's own terminal picker takes over (fail-open).
        Some(HookWaiter::Question(request)) => {
            match runtime
                .wait_for_question(request, super::permission_wait_ms())
                .await
            {
                Some(QuestionResponse::Answer(updated_input)) => {
                    match question_decision(agent, updated_input) {
                        Some(decision) => Json(decision).into_response(),
                        None => StatusCode::NO_CONTENT.into_response(),
                    }
                }
                Some(QuestionResponse::Reject) => {
                    Json(permission_decision(agent, PermissionBehavior::Deny)).into_response()
                }
                None => StatusCode::NO_CONTENT.into_response(),
            }
        }
    }
}

/// The AskUserQuestion answer decision, encoded by the agent's manifest.
/// `None` when the agent declares no answer channel — the ingress then fails
/// open with an empty `204` instead of shipping an envelope the forwarder
/// cannot parse. Unreachable for OpenCode today (the registry only emits
/// `QuestionRequested` when the manifest sets `answers_questions`), which is
/// exactly why the guard lives in the manifest rather than in a comment.
fn question_decision(
    agent: FleetAgent,
    updated_input: serde_json::Value,
) -> Option<serde_json::Value> {
    super::integrations::manifest_for(agent).question_decision(updated_input)
}

/// The decision JSON the agent's forwarder expects back — the envelope is the
/// manifest's `decision_shape`, not a branch here (Claude Code / Codex hooks
/// echo the `hookSpecificOutput` block on stdout; the OpenCode plugin reads
/// `{status}` and sets `output.status`).
fn permission_decision(agent: FleetAgent, behavior: PermissionBehavior) -> serde_json::Value {
    let behavior_str = match behavior {
        PermissionBehavior::Allow => "allow",
        PermissionBehavior::Deny => "deny",
    };
    super::integrations::manifest_for(agent).permission_decision(behavior_str)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tower::ServiceExt as _;

    fn loopback_peer() -> ConnectInfo<SocketAddr> {
        ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 45678)))
    }

    fn lan_peer() -> ConnectInfo<SocketAddr> {
        ConnectInfo(SocketAddr::from(([192, 168, 1, 20], 45678)))
    }

    fn hook_request(
        peer: ConnectInfo<SocketAddr>,
        token: Option<&str>,
        body: serde_json::Value,
    ) -> axum::http::Request<axum::body::Body> {
        let mut builder = axum::http::Request::builder()
            .method("POST")
            .uri("/api/fleet/hook")
            .header("content-type", "application/json");
        if let Some(t) = token {
            builder = builder.header(FLEET_TOKEN_HEADER, t);
        }
        builder
            .extension(peer)
            .body(axum::body::Body::from(body.to_string()))
            .unwrap()
    }

    fn envelope(event: &str, session_id: &str) -> serde_json::Value {
        serde_json::json!({
            "agent": "claude-code",
            "event": event,
            "pid": 111, "ppid": 222,
            "env": {"TERM_PROGRAM": "ghostty"},
            "payload": {"session_id": session_id, "cwd": "/tmp/proj", "tool_name": "Bash",
                         "tool_input": {"command": "ls"}}
        })
    }

    /// Arm the global runtime with a known token; returns it. Each test uses
    /// unique session ids so the shared registry never collides.
    fn arm(token: &str) -> String {
        let rt = runtime();
        *rt.token.write() = Some(token.to_string());
        rt.enabled.store(true, std::sync::atomic::Ordering::SeqCst);
        token.to_string()
    }

    #[tokio::test]
    async fn rejects_non_loopback_peer() {
        let _guard = crate::TEST_RUNTIME_LOCK.lock().await;
        let token = arm("routes-test-token-lan");
        let resp = router()
            .oneshot(hook_request(
                lan_peer(),
                Some(&token),
                envelope("SessionStart", "route-lan"),
            ))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn rejects_a_tunnelled_request_even_from_a_loopback_peer() {
        let _guard = crate::TEST_RUNTIME_LOCK.lock().await;
        let token = arm("routes-test-token-tunnel");
        // cloudflared's origin connection comes from loopback; its headers
        // say the caller is elsewhere, with the right token or not.
        let mut hook = hook_request(
            loopback_peer(),
            Some(&token),
            envelope("SessionStart", "route-tunnel"),
        );
        hook.headers_mut()
            .insert("cf-ray", "test-ray-SJC".parse().unwrap());
        let resp = router().oneshot(hook).await.unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);

        for uri in [
            "/api/fleet/opencode/commands",
            "/api/fleet/opencode/commands/ack",
            "/api/fleet/opencode/commands/nack",
        ] {
            let request = axum::http::Request::builder()
                .method("POST")
                .uri(uri)
                .header("content-type", "application/json")
                .header(FLEET_TOKEN_HEADER, &token)
                .header("cf-connecting-ip", "198.51.100.7")
                .extension(loopback_peer())
                .body(axum::body::Body::from(
                    r#"{"session_ids":["x"],"id":"c1","result":null,"error":"e"}"#,
                ))
                .unwrap();
            let resp = router().oneshot(request).await.unwrap();
            assert_eq!(resp.status(), StatusCode::FORBIDDEN, "{uri}");
        }
    }

    #[tokio::test]
    async fn rejects_every_request_on_the_tunnel_ingress_listener() {
        let _guard = crate::TEST_RUNTIME_LOCK.lock().await;
        let token = arm("routes-test-token-ingress");
        // A dev-tunnel forward connects from loopback and sets no Cloudflare
        // header. Only the listener's own tag tells the two apart.
        let mut hook = hook_request(
            loopback_peer(),
            Some(&token),
            envelope("SessionStart", "route-ingress"),
        );
        hook.extensions_mut().insert(ListenerKind::TunnelIngress);
        let resp = router().oneshot(hook).await.unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);

        for uri in [
            "/api/fleet/opencode/commands",
            "/api/fleet/opencode/commands/ack",
            "/api/fleet/opencode/commands/nack",
        ] {
            let request = axum::http::Request::builder()
                .method("POST")
                .uri(uri)
                .header("content-type", "application/json")
                .header(FLEET_TOKEN_HEADER, &token)
                .extension(loopback_peer())
                .extension(ListenerKind::TunnelIngress)
                .body(axum::body::Body::from(
                    r#"{"session_ids":["x"],"id":"c1","result":null,"error":"e"}"#,
                ))
                .unwrap();
            let resp = router().oneshot(request).await.unwrap();
            assert_eq!(resp.status(), StatusCode::FORBIDDEN, "{uri}");
        }

        // The same request tagged as a local listener still passes the gate.
        let mut local = hook_request(
            loopback_peer(),
            Some(&token),
            envelope("SessionStart", "route-ingress-local"),
        );
        local.extensions_mut().insert(ListenerKind::Local);
        let resp = router().oneshot(local).await.unwrap();
        assert_eq!(resp.status(), StatusCode::NO_CONTENT);
    }

    #[tokio::test]
    async fn rejects_missing_or_wrong_token() {
        let _guard = crate::TEST_RUNTIME_LOCK.lock().await;
        arm("routes-test-token-auth");
        let resp = router()
            .oneshot(hook_request(
                loopback_peer(),
                None,
                envelope("SessionStart", "route-noauth"),
            ))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);

        let resp = router()
            .oneshot(hook_request(
                loopback_peer(),
                Some("wrong"),
                envelope("SessionStart", "route-noauth"),
            ))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn accepts_fire_event_and_folds_into_registry() {
        let _guard = crate::TEST_RUNTIME_LOCK.lock().await;
        let token = arm("routes-test-token-fire");
        let resp = router()
            .oneshot(hook_request(
                loopback_peer(),
                Some(&token),
                envelope("SessionStart", "route-fire-session"),
            ))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NO_CONTENT);

        let snap = runtime().local_snapshot_for_tests();
        let session = snap
            .sessions
            .iter()
            .find(|s| s.session_id == "route-fire-session")
            .expect("session registered");
        assert_eq!(session.agent, FleetAgent::ClaudeCode);
        assert_eq!(session.project_name.as_deref(), Some("proj"));
        assert!(session.terminal.is_some(), "env classified");
    }

    #[tokio::test]
    async fn unusable_payload_is_422() {
        let _guard = crate::TEST_RUNTIME_LOCK.lock().await;
        let token = arm("routes-test-token-422");
        let body = serde_json::json!({
            "agent": "claude-code", "event": "SessionStart", "payload": {}
        });
        let resp = router()
            .oneshot(hook_request(loopback_peer(), Some(&token), body))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn permission_long_poll_returns_decision_json() {
        let _guard = crate::TEST_RUNTIME_LOCK.lock().await;
        let token = arm("routes-test-token-perm");
        let rt = runtime();

        // Answer the permission as soon as it shows up in the snapshot.
        let responder = tokio::spawn(async move {
            for _ in 0..100 {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                let snap = rt.snapshot();
                if let Some(pending) = snap
                    .sessions
                    .iter()
                    .find(|s| s.session_id == "route-perm-session")
                    .and_then(|s| s.pending_permission.clone())
                {
                    rt.respond_permission(&pending.request_id, PermissionBehavior::Allow);
                    return true;
                }
            }
            false
        });

        let resp = router()
            .oneshot(hook_request(
                loopback_peer(),
                Some(&token),
                envelope("PermissionRequest", "route-perm-session"),
            ))
            .await
            .unwrap();
        assert!(responder.await.unwrap(), "responder saw the pending row");
        assert_eq!(resp.status(), StatusCode::OK);

        let bytes = axum::body::to_bytes(resp.into_body(), 64 * 1024)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            json["hookSpecificOutput"]["hookEventName"],
            "PermissionRequest"
        );
        assert_eq!(json["hookSpecificOutput"]["decision"]["behavior"], "allow");

        // Pending cleared after resolution.
        let snap = runtime().local_snapshot_for_tests();
        let session = snap
            .sessions
            .iter()
            .find(|s| s.session_id == "route-perm-session")
            .unwrap();
        assert!(session.pending_permission.is_none());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ask_user_question_long_poll_returns_answer_decision() {
        let _guard = crate::TEST_RUNTIME_LOCK.lock().await;
        let token = arm("routes-test-token-question");
        let rt = runtime();

        // Answer the question (single-select → option index 0) as soon as the
        // answerable handle shows up in the snapshot.
        let responder = tokio::spawn(async move {
            for _ in 0..100 {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                let snap = rt.snapshot();
                if let Some(req) = snap
                    .sessions
                    .iter()
                    .find(|s| s.session_id == "route-question-session")
                    .and_then(|s| s.pending_question_request.clone())
                {
                    rt.respond_question(&req.request_id, vec![vec![0]]);
                    return true;
                }
            }
            false
        });

        let body = serde_json::json!({
            "agent": "claude-code",
            "event": "PermissionRequest",
            "pid": 111, "ppid": 222,
            "env": {"TERM_PROGRAM": "ghostty"},
            "payload": {
                "session_id": "route-question-session",
                "cwd": "/tmp/proj",
                "tool_name": "AskUserQuestion",
                "tool_input": { "questions": [{
                    "question": "Which auth method?",
                    "options": [{"label": "OAuth"}, {"label": "API key"}]
                }] }
            }
        });
        let resp = router()
            .oneshot(hook_request(loopback_peer(), Some(&token), body))
            .await
            .unwrap();
        assert!(
            responder.await.unwrap(),
            "responder saw the parked question"
        );
        assert_eq!(resp.status(), StatusCode::OK);

        let bytes = axum::body::to_bytes(resp.into_body(), 64 * 1024)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let decision = &json["hookSpecificOutput"]["decision"];
        assert_eq!(
            json["hookSpecificOutput"]["hookEventName"],
            "PermissionRequest"
        );
        assert_eq!(decision["behavior"], "allow");
        assert_eq!(
            decision["updatedInput"]["answers"]["Which auth method?"],
            "OAuth"
        );
        // Original questions pass through for the tool to process.
        assert!(decision["updatedInput"]["questions"].is_array());
    }

    #[tokio::test]
    async fn permission_timeout_answers_empty_204() {
        let _guard = crate::TEST_RUNTIME_LOCK.lock().await;
        let token = arm("routes-test-token-timeout");
        crate::set_permission_wait_override_ms(Some(80));

        let resp = router()
            .oneshot(hook_request(
                loopback_peer(),
                Some(&token),
                envelope("PermissionRequest", "route-timeout-session"),
            ))
            .await
            .unwrap();
        crate::set_permission_wait_override_ms(None);

        // Fail-open: empty body so the hook script prints nothing and the
        // agent's own terminal prompt takes over.
        assert_eq!(resp.status(), StatusCode::NO_CONTENT);

        let snap = runtime().local_snapshot_for_tests();
        let session = snap
            .sessions
            .iter()
            .find(|s| s.session_id == "route-timeout-session")
            .unwrap();
        assert!(session.pending_permission.is_none(), "countdown cleared");
    }

    struct AnswerOnPublish {
        session_id: &'static str,
        question: bool,
        result: AtomicUsize,
    }

    impl crate::FleetUpdateSink for AnswerOnPublish {
        fn emit(&self, _: &crate::registry::FleetSnapshot) {
            // A parallel bridge test can change the global tenant projection.
            let snapshot = runtime().local_snapshot_for_tests();
            let Some(session) = snapshot
                .sessions
                .iter()
                .find(|session| session.session_id == self.session_id)
            else {
                return;
            };
            let id = if self.question {
                session
                    .pending_question_request
                    .as_ref()
                    .map(|request| request.request_id.as_str())
            } else {
                session
                    .pending_permission
                    .as_ref()
                    .map(|request| request.request_id.as_str())
            };
            let Some(id) = id else {
                return;
            };
            // Respond synchronously inside the very first publication, before
            // the handler can reach git capture or poll its receiver.
            if self
                .result
                .compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst)
                .is_err()
            {
                return;
            }
            let delivered = if self.question {
                runtime().respond_question(id, vec![vec![0]])
            } else {
                runtime().respond_permission(id, PermissionBehavior::Allow)
            };
            self.result
                .store(if delivered { 2 } else { 3 }, Ordering::SeqCst);
        }
    }

    struct RestoreHookTestState {
        runtime: Arc<crate::FleetRuntime>,
        update_sink: Option<Arc<dyn crate::FleetUpdateSink>>,
    }

    impl RestoreHookTestState {
        fn new(runtime: &Arc<crate::FleetRuntime>) -> Self {
            Self {
                runtime: Arc::clone(runtime),
                update_sink: runtime.update_sink.read().clone(),
            }
        }
    }

    impl Drop for RestoreHookTestState {
        fn drop(&mut self) {
            *self.runtime.update_sink.write() = self.update_sink.take();
            crate::set_permission_wait_override_ms(None);
        }
    }

    async fn poll_until_request_visible<F: std::future::Future>(
        mut future: std::pin::Pin<&mut F>,
        session_id: &str,
        question: bool,
    ) -> crate::registry::FleetSession {
        for _ in 0..64 {
            std::future::poll_fn(|cx| {
                assert!(
                    std::future::Future::poll(future.as_mut(), cx).is_pending(),
                    "hook completed before publication"
                );
                std::task::Poll::Ready(())
            })
            .await;
            let session = runtime()
                .local_snapshot_for_tests()
                .sessions
                .into_iter()
                .find(|session| {
                    session.session_id == session_id
                        && if question {
                            session.pending_question_request.is_some()
                        } else {
                            session.pending_permission.is_some()
                        }
                });
            if let Some(session) = session {
                return session;
            }
            tokio::task::yield_now().await;
        }
        panic!("hook request was not published within the poll budget");
    }

    #[tokio::test]
    async fn answers_during_initial_publication_reach_both_hook_waiters() {
        let _guard = crate::TEST_RUNTIME_LOCK.lock().await;
        let token = arm("route-immediate-answer");
        let rt = runtime();
        let _restore = RestoreHookTestState::new(&rt);
        crate::set_permission_wait_override_ms(Some(80));
        for (sid, question) in [
            ("route-immediate-permission", false),
            ("route-immediate-question", true),
        ] {
            let sink = Arc::new(AnswerOnPublish {
                session_id: sid,
                question,
                result: AtomicUsize::new(0),
            });
            rt.set_update_sink(sink.clone());
            let mut body = envelope("PermissionRequest", sid);
            if question {
                body["payload"]["tool_name"] = serde_json::json!("AskUserQuestion");
                body["payload"]["tool_input"] = serde_json::json!({"questions": [{
                    "question": "Choose?", "options": [{"label": "First"}]
                }]});
            }
            let response = router()
                .oneshot(hook_request(loopback_peer(), Some(&token), body))
                .await
                .unwrap();
            assert_eq!(sink.result.load(Ordering::SeqCst), 2);
            assert_eq!(response.status(), StatusCode::OK);
            let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
                .await
                .unwrap();
            let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(json["hookSpecificOutput"]["decision"]["behavior"], "allow");
            if question {
                assert_eq!(
                    json["hookSpecificOutput"]["decision"]["updatedInput"]["answers"]["Choose?"],
                    "First"
                );
            }
        }
    }

    struct CountUpdates(AtomicUsize);

    impl crate::FleetUpdateSink for CountUpdates {
        fn emit(&self, _: &crate::registry::FleetSnapshot) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[tokio::test]
    async fn dropping_http_futures_cleans_both_kinds_and_publishes_removal() {
        let _guard = crate::TEST_RUNTIME_LOCK.lock().await;
        let token = arm("route-drop-waiters");
        let rt = runtime();
        let _restore = RestoreHookTestState::new(&rt);
        for (sid, question) in [
            ("route-drop-permission", false),
            ("route-drop-question", true),
        ] {
            let sink = Arc::new(CountUpdates(AtomicUsize::new(0)));
            rt.set_update_sink(sink.clone());
            let mut body = envelope("PermissionRequest", sid);
            if question {
                body["payload"]["tool_name"] = serde_json::json!("AskUserQuestion");
                body["payload"]["tool_input"] =
                    serde_json::json!({"questions": [{"question": "Choose?"}]});
            }
            let mut request =
                Box::pin(router().oneshot(hook_request(loopback_peer(), Some(&token), body)));
            let session = poll_until_request_visible(request.as_mut(), sid, question).await;
            let id = if question {
                session.pending_question_request.unwrap().request_id
            } else {
                session.pending_permission.unwrap().request_id
            };
            let before_drop = sink.0.load(Ordering::SeqCst);
            drop(request);
            let after_drop = sink.0.load(Ordering::SeqCst);
            assert!(after_drop > before_drop);
            let session = rt
                .local_snapshot_for_tests()
                .sessions
                .into_iter()
                .find(|session| session.session_id == sid)
                .unwrap();
            assert!(session.pending_permission.is_none());
            assert!(session.pending_question_request.is_none());
            assert!(session.pending_questions.is_empty());
            assert!(!rt.pending.lock().contains_key(&id));
            assert!(!rt.question_pending.lock().contains_key(&id));
            assert!(!rt.respond_permission(&id, PermissionBehavior::Allow));
            assert!(!rt.respond_question(&id, vec![vec![0]]));
        }
    }

    #[tokio::test]
    async fn turn_cancellation_answers_empty_204_for_both_hook_kinds() {
        let _guard = crate::TEST_RUNTIME_LOCK.lock().await;
        let token = arm("route-cancel-waiters");
        let rt = runtime();
        let _restore = RestoreHookTestState::new(&rt);
        for (sid, question) in [
            ("route-cancel-permission", false),
            ("route-cancel-question", true),
        ] {
            let mut body = envelope("PermissionRequest", sid);
            if question {
                body["payload"]["tool_name"] = serde_json::json!("AskUserQuestion");
            }
            let mut request =
                Box::pin(router().oneshot(hook_request(loopback_peer(), Some(&token), body)));
            poll_until_request_visible(request.as_mut(), sid, question).await;
            let stop: FleetEvent = serde_json::from_value(envelope("Stop", sid)).unwrap();
            rt.ingest(&stop);
            let response = request.await.unwrap();
            assert_eq!(response.status(), StatusCode::NO_CONTENT);
            let bytes = axum::body::to_bytes(response.into_body(), 64 * 1024)
                .await
                .unwrap();
            assert!(bytes.is_empty());
        }
    }

    #[tokio::test]
    async fn opencode_commands_poll_requires_loopback_and_token() {
        let _guard = crate::TEST_RUNTIME_LOCK.lock().await;
        let token = arm("routes-cmd-token");

        let req = |peer: ConnectInfo<SocketAddr>, tok: Option<&str>| {
            let mut b = axum::http::Request::builder()
                .method("POST")
                .uri("/api/fleet/opencode/commands")
                .header("content-type", "application/json");
            if let Some(t) = tok {
                b = b.header(FLEET_TOKEN_HEADER, t);
            }
            b.extension(peer)
                .body(axum::body::Body::from(r#"{"session_ids":["x"]}"#))
                .unwrap()
        };

        // LAN peer → 403.
        let resp = router()
            .oneshot(req(lan_peer(), Some(&token)))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        // Bad token → 401.
        let resp = router()
            .oneshot(req(loopback_peer(), Some("nope")))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn opencode_commands_poll_returns_queued_command() {
        let _guard = crate::TEST_RUNTIME_LOCK.lock().await;
        let tmp = tempfile::tempdir().unwrap();
        let token = arm("routes-cmd-drain-token");
        let rt = runtime();
        rt.replace_opencode_outbox_for_tests(tmp.path().join("commands.json"));
        let command_id = rt
            .queue_opencode_command("route-cmd-sess".into(), "please continue".into())
            .await
            .unwrap();

        let resp = router()
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/fleet/opencode/commands")
                    .header("content-type", "application/json")
                    .header(FLEET_TOKEN_HEADER, &token)
                    .extension(loopback_peer())
                    .body(axum::body::Body::from(
                        r#"{"session_ids":["route-cmd-sess"]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(resp.into_body(), 64 * 1024)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(json["commands"][0]["sessionId"], "route-cmd-sess");
        assert_eq!(json["commands"][0]["text"], "please continue");

        let ack = router()
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/api/fleet/opencode/commands/ack")
                    .header("content-type", "application/json")
                    .header(FLEET_TOKEN_HEADER, &token)
                    .extension(loopback_peer())
                    .body(axum::body::Body::from(
                        serde_json::json!({"id": command_id, "result": {"ok": true}}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ack.status(), StatusCode::NO_CONTENT);
        assert!(rt
            .take_opencode_commands(vec!["route-cmd-sess".into()])
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn opencode_command_settlement_requires_auth_and_nack_redelivers() {
        let _guard = crate::TEST_RUNTIME_LOCK.lock().await;
        let tmp = tempfile::tempdir().unwrap();
        let token = arm("routes-cmd-settle-token");
        let rt = runtime();
        rt.replace_opencode_outbox_for_tests(tmp.path().join("commands.json"));
        let id = rt
            .queue_opencode_command("route-nack-sess".into(), "retry".into())
            .await
            .unwrap();
        let leased = rt
            .take_opencode_commands(vec!["route-nack-sess".into()])
            .await
            .unwrap();
        assert_eq!(leased.len(), 1);
        let generation = leased[0].lease_generation;

        let request = |peer: ConnectInfo<SocketAddr>, token: Option<&str>| {
            let mut builder = axum::http::Request::builder()
                .method("POST")
                .uri("/api/fleet/opencode/commands/nack")
                .header("content-type", "application/json");
            if let Some(token) = token {
                builder = builder.header(FLEET_TOKEN_HEADER, token);
            }
            builder
                .extension(peer)
                .body(axum::body::Body::from(
                    serde_json::json!({
                        "id": id,
                        "generation": generation,
                        "kind": "retry",
                        "error": "offline",
                    })
                    .to_string(),
                ))
                .unwrap()
        };

        let forbidden = router()
            .oneshot(request(lan_peer(), Some(&token)))
            .await
            .unwrap();
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);
        let unauthorized = router()
            .oneshot(request(loopback_peer(), Some("wrong")))
            .await
            .unwrap();
        assert_eq!(unauthorized.status(), StatusCode::UNAUTHORIZED);
        let nacked = router()
            .oneshot(request(loopback_peer(), Some(&token)))
            .await
            .unwrap();
        assert_eq!(nacked.status(), StatusCode::NO_CONTENT);
        let redelivered = rt
            .take_opencode_commands(vec!["route-nack-sess".into()])
            .await
            .unwrap();
        assert_eq!(redelivered.len(), 1);
        assert_eq!(redelivered[0].last_error.as_deref(), Some("offline"));

        // The first lease's NACK again: that lease is over, so it is refused
        // and the redelivered lease stands.
        let stale = router()
            .oneshot(request(loopback_peer(), Some(&token)))
            .await
            .unwrap();
        assert_eq!(stale.status(), StatusCode::CONFLICT);
        assert!(rt
            .take_opencode_commands(vec!["route-nack-sess".into()])
            .await
            .unwrap()
            .is_empty());
    }

    #[test]
    fn permission_decision_shape_per_agent() {
        // Claude / Codex → hookSpecificOutput block.
        let deny = permission_decision(FleetAgent::ClaudeCode, PermissionBehavior::Deny);
        assert_eq!(deny["hookSpecificOutput"]["decision"]["behavior"], "deny");
        let codex = permission_decision(FleetAgent::Codex, PermissionBehavior::Allow);
        assert_eq!(codex["hookSpecificOutput"]["decision"]["behavior"], "allow");
        // OpenCode → flat {status}.
        let oc = permission_decision(FleetAgent::Opencode, PermissionBehavior::Allow);
        assert_eq!(oc["status"], "allow");
        assert!(oc.get("hookSpecificOutput").is_none());
    }

    /// The ingress must not hold its own copy of the reply format: every
    /// agent's decision is byte-for-byte what its manifest encodes. A
    /// re-introduced `match agent { … }` here fails this even if it happens to
    /// agree with the manifest today, because a new manifest entry would not.
    #[test]
    fn permission_decision_is_delegated_to_the_manifest() {
        for manifest in crate::integrations::MANIFESTS {
            for (behavior, s) in [
                (PermissionBehavior::Allow, "allow"),
                (PermissionBehavior::Deny, "deny"),
            ] {
                assert_eq!(
                    permission_decision(manifest.agent, behavior),
                    manifest.permission_decision(s),
                    "{:?}",
                    manifest.agent
                );
            }
        }
    }

    /// An agent that declares no answer channel gets no answer envelope — the
    /// route falls through to the fail-open `204` rather than emitting a
    /// `hookSpecificOutput` block its forwarder would choke on.
    #[test]
    fn question_decision_follows_the_manifests_answer_channel() {
        let updated = serde_json::json!({ "questions": [], "answers": {} });
        assert!(question_decision(FleetAgent::ClaudeCode, updated.clone()).is_some());
        assert!(question_decision(FleetAgent::Codex, updated.clone()).is_some());
        assert!(question_decision(FleetAgent::Opencode, updated).is_some());
    }
}
