//! A2A axum handlers.
//!
//! - [`a2a_agent_card_handler`] — public `GET /.well-known/agent-card.json`.
//! - [`a2a_rpc_handler`] — DPoP device-access gated `POST /a2a`, dispatching the A2A
//!   JSON-RPC methods (`message/send`, `tasks/get`, `tasks/cancel`).
//!
//! `message/send` answers when its turn ends: subscribe to the EventBus,
//! `agent_send`, then fold every `claude://message` frame through
//! [`A2aTurn`](super::turn::A2aTurn) until the turn terminates. That runs in a
//! task of its own, so the stored `Task` reaches its end even when the caller
//! hangs up first, and a later `tasks/get` resolves.

use axum::{
    extract::{rejection::JsonRejection, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    Extension, Json,
};
use cognia_problem::Problem;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::broadcast::error::RecvError;
use tokio::time::{timeout, timeout_at, Duration, Instant};

use super::super::acp::types::{self, rpc_error_code};
use super::super::event_bus::{LiveReceiver, SubscribeResult};
use super::super::{
    middleware::DeviceContext,
    remote_execution::{self, ExecutionOutcome, ExecutionRequest, ExecutionTransport},
    runtime::DispatchReady,
    SharedState,
};
use super::store::{self, TaskClaim};
use super::turn::{A2aTurn, TurnOutcome};
use super::wire::{self, a2a_error_code, TaskState};

/// Hard ceiling on how long a single `message/send` turn may run before the
/// server interrupts the session and returns a failed task.
const TURN_TIMEOUT: Duration = Duration::from_secs(300);
/// How long a requested stop may take before this server says that the agent
/// has not confirmed it.
const STOP_CONFIRM_WAIT: Duration = Duration::from_secs(10);

/// The code and message of a JSON-RPC error.
type RpcFailure = (i64, String);

/// Public Agent Card handler. Builds the advertised origin from the request
/// `Host` header (the front door is always HTTPS).
pub async fn a2a_agent_card_handler(headers: HeaderMap) -> Response {
    let Some(host) = headers
        .get("host")
        .and_then(|value| value.to_str().ok())
        .filter(|host| !host.is_empty())
    else {
        return super::super::api::public_error_response(
            axum::http::StatusCode::BAD_REQUEST,
            "host_header_required",
            "a valid Host header is required for A2A discovery",
            false,
            json!({}),
        );
    };
    Json(super::agent_card(&format!("https://{host}"))).into_response()
}

/// A2A JSON-RPC dispatch. Always replies with a JSON-RPC envelope (never a bare
/// HTTP error) so A2A clients can parse the failure.
pub async fn a2a_rpc_handler(
    State(state): State<SharedState>,
    Extension(ctx): Extension<DeviceContext>,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let Json(body) = match body {
        Ok(body) => body,
        Err(rejection) => {
            return super::super::api::public_error_response(
                rejection.status(),
                "invalid_a2a_request",
                "the A2A request body must be valid JSON",
                false,
                json!({}),
            )
        }
    };
    let id = body.get("id").cloned().unwrap_or(Value::Null);
    let method = body
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let params = body.get("params").cloned().unwrap_or(Value::Null);

    let result = match method.as_str() {
        "message/send" => handle_message_send(&state, &ctx, &params).await,
        "tasks/get" => handle_tasks_get(&ctx, &params),
        "tasks/cancel" => handle_tasks_cancel(&state, &ctx, &params).await,
        "message/stream" => Err((
            a2a_error_code::UNSUPPORTED_OPERATION,
            "streaming is not supported by this agent (Agent Card advertises streaming:false)"
                .to_string(),
        )),
        other => Err((
            rpc_error_code::METHOD_NOT_FOUND,
            format!("method \"{other}\" is not supported"),
        )),
    };

    match result {
        Ok(value) => Json(types::rpc_response(&id, value)).into_response(),
        Err((code, message)) => Json(types::rpc_error(&id, code, &message)).into_response(),
    }
}

/// Run one companion RPC through the shared dispatch surface. `message_id`
/// makes the command run once per A2A message; without one it is a new request.
async fn dispatch(
    state: &SharedState,
    ctx: &DeviceContext,
    name: &str,
    args: Value,
    message_id: Option<&Value>,
) -> Result<ExecutionOutcome, Problem> {
    let idempotency_key = remote_execution::protocol_idempotency_key(name, ctx, "a2a", message_id);
    let request = ExecutionRequest::new(
        name,
        args,
        ctx.clone(),
        ExecutionTransport::Http,
        idempotency_key,
    );
    remote_execution::execute(state, request).await
}

async fn handle_message_send(
    state: &SharedState,
    ctx: &DeviceContext,
    params: &Value,
) -> Result<Value, RpcFailure> {
    let message = params.get("message").ok_or((
        rpc_error_code::INVALID_PARAMS,
        "message/send requires `message`".to_string(),
    ))?;
    let send_content = wire::message_parts_to_send_content(message)
        .map_err(|reason| (rpc_error_code::INVALID_PARAMS, reason))?;
    // Required by the spec, and the only name a message has: a JSON-RPC id is
    // unique among one client's open requests, so two of them can share it.
    let message_id = message
        .get("messageId")
        .filter(|value| value.as_str().is_some_and(|id| !id.is_empty()))
        .ok_or((
            rpc_error_code::INVALID_PARAMS,
            "message.messageId is required".to_string(),
        ))?;

    if DispatchReady::check(state).is_none() {
        return Err((
            rpc_error_code::INTERNAL_ERROR,
            "no dispatch host available".to_string(),
        ));
    }

    // Continue the client's context when supplied, else mint a fresh session.
    let context_id = message
        .get("contextId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            remote_execution::derive_protocol_request_uuid(ctx, "a2a", message_id, "message-context")
        });
    let task_id =
        remote_execution::derive_protocol_request_uuid(ctx, "a2a", message_id, "message-task");

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    // Before the send, so no frame of the turn is missed. A burst past the
    // broadcast channel refills from the replay buffer instead of failing the
    // turn.
    let receiver = match state.event_bus.subscribe(None, now_ms) {
        SubscribeResult::Ok {
            receiver,
            replay_cursor,
            ..
        } => LiveReceiver::new(state.event_bus.clone(), receiver, replay_cursor),
        SubscribeResult::ResyncRequired => {
            return Err((
                rpc_error_code::INTERNAL_ERROR,
                "event bus resync required".to_string(),
            ))
        }
    };

    let args = json!({
        "session_id": context_id,
        "prompt": send_content,
        "options": { "includePartialMessages": true },
    });
    let mut turn = MessageTurn {
        state: state.clone(),
        ctx: ctx.clone(),
        context_id,
        task_id,
        request: hex::encode(Sha256::digest(args.to_string())),
        settled: false,
    };
    match turn.claim() {
        TaskClaim::New => {}
        TaskClaim::Known(task) => return Ok(task),
        TaskClaim::Conflict => return Err(message_id_conflict()),
    }

    let message_id = message_id.clone();
    // The request passed the write barrier; the turn it starts stays counted
    // there when the connection goes away first.
    let admitted = super::super::server::hold_mutation_guard();
    tokio::spawn(async move {
        let _admitted = admitted;
        turn.run(args, &message_id, receiver).await
    })
    .await
    .unwrap_or_else(|error| {
        log::error!("companion-api a2a: a turn stopped without an answer: {error}");
        Err((
            rpc_error_code::INTERNAL_ERROR,
            TURN_NOT_FOLLOWED.to_string(),
        ))
    })
}

const TURN_NOT_FOLLOWED: &str =
    "the server stopped following the turn before it ended; how it ended is unknown";

fn message_id_conflict() -> RpcFailure {
    (
        rpc_error_code::INVALID_PARAMS,
        "message.messageId was already used for a message with other content".to_string(),
    )
}

/// One claimed message and the task that stands for it.
struct MessageTurn {
    state: SharedState,
    ctx: DeviceContext,
    context_id: String,
    task_id: String,
    /// What the message asked for, see [`store::claim_task`].
    request: String,
    /// The stored task will not change any more.
    settled: bool,
}

impl MessageTurn {
    fn task(&self, state: TaskState, message: Option<&str>) -> Value {
        wire::build_task(
            &self.task_id,
            &self.context_id,
            state,
            Vec::new(),
            message.map(|text| wire::agent_message(&self.context_id, &self.task_id, text)),
        )
    }

    fn claim(&mut self) -> TaskClaim {
        let claim = store::claim_task(
            &self.task_id,
            &self.ctx.tenant_id,
            &self.ctx.device_id,
            &self.request,
            self.task(TaskState::Submitted, None),
        );
        self.settled = claim != TaskClaim::New;
        claim
    }

    fn record(&self, task: Value) {
        store::record_task(
            &self.task_id,
            &self.ctx.tenant_id,
            &self.ctx.device_id,
            &self.request,
            task,
        );
    }

    fn settle(mut self, task: Value) -> Value {
        self.settled = true;
        self.record(task.clone());
        task
    }

    fn forget(mut self) {
        self.settled = true;
        store::forget_task(&self.task_id, &self.ctx.tenant_id, &self.ctx.device_id);
    }

    async fn run(
        self,
        args: Value,
        message_id: &Value,
        receiver: LiveReceiver,
    ) -> Result<Value, RpcFailure> {
        match dispatch(
            &self.state,
            &self.ctx,
            "agent_send",
            args,
            Some(message_id),
        )
        .await
        {
            Ok(ExecutionOutcome::Completed {
                replayed: false, ..
            }) => {}
            // The Host took this message before, and the task it became is no
            // longer kept here. Its frames are gone with it, so following the
            // bus would wait for a turn that never comes.
            Ok(_) => {
                self.forget();
                return Err((
                    a2a_error_code::TASK_NOT_FOUND,
                    "this message was already accepted and its task is no longer kept; \
                     send it under a new messageId to run it again"
                        .to_string(),
                ));
            }
            // `tasks/cancel` reached the turn before it started.
            Err(problem) if problem.code == super::super::paired_turn::TURN_STOPPED => {
                let task = self.task(TaskState::Canceled, None);
                return Ok(self.settle(task));
            }
            // The Host holds another message under this id.
            Err(problem) if problem.code == "idempotency_conflict" => {
                self.forget();
                return Err(message_id_conflict());
            }
            // Nothing ran and the same message may be sent again.
            Err(problem) if problem.code == super::super::data_plane::HOST_UNAVAILABLE => {
                self.forget();
                return Err((rpc_error_code::INTERNAL_ERROR, problem.detail));
            }
            Err(problem) => {
                let task = self.task(TaskState::Failed, Some(&problem.detail));
                self.settle(task);
                return Err((rpc_error_code::INTERNAL_ERROR, problem.detail));
            }
        }

        self.record(self.task(TaskState::Working, None));
        let task = drive_turn(
            &self.state,
            &self.ctx,
            receiver,
            &self.context_id,
            &self.task_id,
        )
        .await;
        Ok(self.settle(task))
    }
}

impl Drop for MessageTurn {
    fn drop(&mut self) {
        if !self.settled {
            self.record(self.task(TaskState::Failed, Some(TURN_NOT_FOLLOWED)));
        }
    }
}

/// Fold EventBus frames into an A2A turn until it terminates, returning the
/// final `Task`.
async fn drive_turn(
    state: &SharedState,
    ctx: &DeviceContext,
    mut receiver: LiveReceiver,
    context_id: &str,
    task_id: &str,
) -> Value {
    let mut turn = A2aTurn::new();
    let mut deadline = Instant::now() + TURN_TIMEOUT;
    // Why this server asked the agent to stop the turn, once it has.
    let mut given_up: Option<&str> = None;

    let outcome = loop {
        let give_up = match timeout_at(deadline, receiver.recv()).await {
            Err(_) => "turn timed out",
            Ok(Ok(frame)) => {
                if !crate::person_chat::person_connection_visible(
                    &frame,
                    &ctx.device_id,
                    Some(&ctx.tenant_id),
                ) || frame.event_type != "claude://message"
                {
                    continue;
                }
                let mut done = None;
                for action in turn.translate(context_id, &frame.payload) {
                    let step = turn.apply(action);
                    if let Some(request_id) = step.deny_permission {
                        let denied = dispatch(
                            state,
                            ctx,
                            "agent_resolve_permission",
                            json!({
                                "session_id": context_id,
                                "request_id": request_id,
                                "decision": "deny",
                            }),
                            None,
                        )
                        .await;
                        if let Err(problem) = denied {
                            log::warn!(
                                "companion-api a2a: a permission request could not be declined: {}",
                                problem.detail
                            );
                        }
                    }
                    if let Some(outcome) = step.outcome {
                        done = Some(outcome);
                        break;
                    }
                }
                match (done, given_up) {
                    (Some(TurnOutcome::Canceled), Some(reason)) => {
                        break TurnOutcome::Failed(reason.to_string())
                    }
                    (Some(outcome), _) => break outcome,
                    (None, _) => continue,
                }
            }
            Ok(Err(RecvError::Lagged(n))) => {
                log::warn!("companion-api a2a: subscriber lagged by {n} frames past the replay buffer; ending turn");
                if given_up.is_some() {
                    continue;
                }
                "event stream lagged"
            }
            Ok(Err(RecvError::Closed)) => {
                break TurnOutcome::Failed("event stream closed".to_string());
            }
        };
        if let Some(reason) = given_up {
            break TurnOutcome::Failed(format!(
                "{reason}, and the agent did not confirm that it stopped"
            ));
        }
        given_up = Some(give_up);
        if let Err(problem) = interrupt(state, ctx, context_id).await {
            break TurnOutcome::Failed(format!(
                "{give_up}, and the agent could not be asked to stop: {}",
                problem.detail
            ));
        }
        deadline = Instant::now() + STOP_CONFIRM_WAIT;
    };

    turn.final_task(task_id, context_id, &outcome)
}

/// Ask the agent to stop the running turn. `Ok` says the request was delivered.
async fn interrupt(
    state: &SharedState,
    ctx: &DeviceContext,
    context_id: &str,
) -> Result<(), Problem> {
    dispatch(
        state,
        ctx,
        "agent_interrupt",
        json!({ "session_id": context_id }),
        None,
    )
    .await
    .map(drop)
}

fn task_not_found(id: &str) -> RpcFailure {
    (
        a2a_error_code::TASK_NOT_FOUND,
        format!("task \"{id}\" not found"),
    )
}

fn handle_tasks_get(ctx: &DeviceContext, params: &Value) -> Result<Value, RpcFailure> {
    let id = params.get("id").and_then(Value::as_str).ok_or((
        rpc_error_code::INVALID_PARAMS,
        "tasks/get requires `id`".to_string(),
    ))?;
    store::lookup_task(id, &ctx.tenant_id, &ctx.device_id).ok_or_else(|| task_not_found(id))
}

/// `tasks/cancel` answers with a canceled task only when the agent reported
/// that it stopped. Everything else is `TaskNotCancelableError`, which names
/// the state the task is really in: the turn ended first, the stop could not
/// be requested, or the agent has not confirmed it yet.
async fn handle_tasks_cancel(
    state: &SharedState,
    ctx: &DeviceContext,
    params: &Value,
) -> Result<Value, RpcFailure> {
    let id = params.get("id").and_then(Value::as_str).ok_or((
        rpc_error_code::INVALID_PARAMS,
        "tasks/cancel requires `id`".to_string(),
    ))?;
    let not_cancelable = |task: &Value, why: &str| {
        (
            a2a_error_code::TASK_NOT_CANCELABLE,
            format!(
                "task \"{id}\" cannot be canceled: {why}; its state is \"{}\"",
                store::task_state(task)
            ),
        )
    };
    let task = store::lookup_task(id, &ctx.tenant_id, &ctx.device_id)
        .ok_or_else(|| task_not_found(id))?;
    if store::is_terminal(&task) {
        return Err(not_cancelable(&task, "it has already ended"));
    }
    let context_id = task.get("contextId").and_then(Value::as_str).unwrap_or("");
    if let Err(problem) = interrupt(state, ctx, context_id).await {
        return Err(not_cancelable(
            &task,
            &format!("the agent could not be asked to stop ({})", problem.detail),
        ));
    }
    let settled = store::settled_task(id, &ctx.tenant_id, &ctx.device_id);
    match timeout(STOP_CONFIRM_WAIT, settled).await {
        Ok(Some(task)) if store::task_state(&task) == TaskState::Canceled.as_str() => Ok(task),
        Ok(Some(task)) => Err(not_cancelable(&task, "it ended before it could be stopped")),
        Ok(None) => Err(task_not_found(id)),
        Err(_) => Err(not_cancelable(
            &store::lookup_task(id, &ctx.tenant_id, &ctx.device_id).unwrap_or(task),
            "the stop was requested but the agent has not confirmed it",
        )),
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        deny_list::DenyList, event_bus::EventBus, idempotency::IdempotencyCache, CompanionState,
    };
    use crate::remote_execution::test_support::ScriptedHost;
    use parking_lot::RwLock;
    use std::sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    };

    fn test_state() -> SharedState {
        Arc::new(CompanionState {
            secret: RwLock::new(vec![0u8; 32]),
            deny_list: Arc::new(DenyList::new()),
            renderer: None,
            runtime: crate::runtime::unwired(),
            idempotency: Arc::new(IdempotencyCache::new()),
            event_bus: EventBus::new(),
            sync_bridge: crate::sync_bridge::SyncBridge::new(),
            desktop_messages_bridge: crate::desktop_messages_bridge::DesktopMessagesBridge::new(),
            desktop_writes_bridge: crate::desktop_writes_bridge::DesktopWritesBridge::new(),
            sync_registry: crate::sync_registry::SyncTableRegistry::with_defaults(),
            rate_limiter: crate::rate_limit::RateLimiter::with_defaults(),
            push_tokens: crate::push::PushTokenRegistry::new(),
        })
    }

    fn test_ctx() -> DeviceContext {
        DeviceContext {
            device_id: "dev-1".into(),
            tenant_id: "acct-1".into(),
            scope: "device".into(),
            granted_scopes: Vec::new(),
            authorization_capabilities: None,
        }
    }

    #[tokio::test]
    async fn agent_card_handler_uses_host_header() {
        let mut headers = HeaderMap::new();
        headers.insert("host", "example.com:47820".parse().unwrap());
        let resp = a2a_agent_card_handler(headers).await;
        assert_eq!(resp.status(), 200);
    }

    #[tokio::test]
    async fn agent_card_handler_rejects_a_missing_host_header_canonically() {
        let resp = a2a_agent_card_handler(HeaderMap::new()).await;
        assert_eq!(resp.status(), axum::http::StatusCode::BAD_REQUEST);
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .expect("response body");
        let body: Value = serde_json::from_slice(&bytes).expect("JSON error");
        assert_eq!(body["code"], "host_header_required");
    }

    #[tokio::test]
    async fn message_send_without_dispatch_host_errors() {
        let state = test_state();
        let result = handle_message_send(&state, &test_ctx(), &message("m-1", "hi")).await;
        let (code, _) = result.unwrap_err();
        assert_eq!(code, rpc_error_code::INTERNAL_ERROR);
    }

    #[tokio::test]
    async fn message_send_rejects_a_message_it_cannot_run_once() {
        let state = test_state();
        for params in [
            json!({}),
            json!({ "message": { "messageId": "m-1", "parts": [] } }),
            // A JSON-RPC id cannot stand in for the message id: two of a
            // client's connections may count from the same number.
            json!({ "message": { "parts": [{ "kind": "text", "text": "hi" }] } }),
            json!({ "message": { "messageId": "", "parts": [{ "kind": "text", "text": "hi" }] } }),
        ] {
            let result = handle_message_send(&state, &test_ctx(), &params).await;
            assert_eq!(result.unwrap_err().0, rpc_error_code::INVALID_PARAMS, "{params}");
        }
    }

    fn message(id: &str, text: &str) -> Value {
        json!({ "message": { "messageId": id, "parts": [{ "kind": "text", "text": text }] } })
    }

    fn state_of(task: &Value) -> &str {
        store::task_state(task)
    }

    fn turn_frame(session: &str, event: Value) -> Value {
        json!({ "type": "event", "sessionId": session, "event": event })
    }

    fn result_frame(session: &str, terminal_reason: &str) -> Value {
        turn_frame(
            session,
            json!({ "type": "result", "subtype": "success", "terminal_reason": terminal_reason }),
        )
    }

    fn publish(state: &SharedState, frame: Value) {
        state.event_bus.publish("claude://message".into(), frame);
    }

    /// The agent the scripted host talks to.
    #[derive(Clone, Default)]
    struct Agent {
        /// The sessions whose turn was started, in order.
        sent: Arc<parking_lot::Mutex<Vec<String>>>,
        interrupts: Arc<AtomicUsize>,
        /// Answer a start with a finished turn.
        finishes: Arc<AtomicBool>,
        /// What a stop request leads to.
        on_interrupt: Arc<parking_lot::Mutex<Option<&'static str>>>,
        /// Refuse a start, or a stop, with this code.
        refuse_send: Arc<parking_lot::Mutex<Option<&'static str>>>,
        refuse_interrupt: Arc<AtomicBool>,
    }

    impl Agent {
        fn host(&self) -> ScriptedHost {
            let agent = self.clone();
            ScriptedHost::new(move |command, args, state| {
                let session = args["session_id"].as_str().unwrap_or_default().to_string();
                let answer = agent.run(command, session, state);
                Box::pin(async move { answer })
            })
        }

        fn run(
            &self,
            command: &str,
            session: String,
            state: &SharedState,
        ) -> crate::runtime::DispatchResult {
            let refusal = |code: &str| {
                Err((
                    axum::http::StatusCode::SERVICE_UNAVAILABLE,
                    Json(crate::rpc_error::RpcError::new(code, code)),
                ))
            };
            match command {
                "agent_send" => {
                    self.sent.lock().push(session.clone());
                    if let Some(code) = *self.refuse_send.lock() {
                        return refusal(code);
                    }
                    if self.finishes.load(Ordering::SeqCst) {
                        publish(state, result_frame(&session, "completed"));
                    }
                }
                "agent_interrupt" => {
                    self.interrupts.fetch_add(1, Ordering::SeqCst);
                    if self.refuse_interrupt.load(Ordering::SeqCst) {
                        return refusal("sidecar_gone");
                    }
                    if let Some(reason) = *self.on_interrupt.lock() {
                        publish(state, result_frame(&session, reason));
                    }
                }
                other => panic!("unexpected command {other}"),
            }
            Ok(Value::Null)
        }

        async fn started(&self) -> String {
            for _ in 0..500 {
                if let Some(session) = self.sent.lock().last() {
                    return session.clone();
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            panic!("the turn never started");
        }
    }

    fn agent_ctx() -> DeviceContext {
        DeviceContext {
            authorization_capabilities: Some(vec!["agent.run".into()]),
            ..test_ctx()
        }
    }

    /// The task the store holds for the test's message.
    fn recorded(id: &str) -> Option<Value> {
        let ctx = test_ctx();
        let task_id = remote_execution::derive_protocol_request_uuid(
            &ctx,
            "a2a",
            &json!(id),
            "message-task",
        );
        store::lookup_task(&task_id, &ctx.tenant_id, &ctx.device_id)
    }

    fn the_task(id: &str) -> Value {
        recorded(id).expect("recorded task")
    }

    async fn reaches(id: &str, state: &str) -> Value {
        for _ in 0..500 {
            if let Some(task) = recorded(id).filter(|task| state_of(task) == state) {
                return task;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("the task never became {state}: {:?}", recorded(id));
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_resent_message_keeps_its_task_and_another_message_under_its_id_is_refused() {
        let _guard = store::test_store_guard();
        store::reset_task_store_for_tests();
        let agent = Agent::default();
        agent.finishes.store(true, Ordering::SeqCst);
        let host = agent.host();
        let ctx = agent_ctx();

        let first = handle_message_send(&host.state, &ctx, &message("m-1", "hi"))
            .await
            .unwrap();
        assert_eq!(state_of(&first), "completed");
        let resent = handle_message_send(&host.state, &ctx, &message("m-1", "hi"))
            .await
            .unwrap();
        assert_eq!(resent, first);

        let (code, reason) = handle_message_send(&host.state, &ctx, &message("m-1", "other"))
            .await
            .unwrap_err();
        assert_eq!(code, rpc_error_code::INVALID_PARAMS);
        assert!(reason.contains("messageId"), "{reason}");

        // The ledger outlives the task store and holds the same line.
        store::reset_task_store_for_tests();
        let (code, _) = handle_message_send(&host.state, &ctx, &message("m-1", "other"))
            .await
            .unwrap_err();
        assert_eq!(code, rpc_error_code::INVALID_PARAMS);
        assert_eq!(agent.sent.lock().len(), 1);
        store::reset_task_store_for_tests();
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_resent_message_whose_task_is_gone_is_told_so_at_once() {
        let _guard = store::test_store_guard();
        store::reset_task_store_for_tests();
        let agent = Agent::default();
        agent.finishes.store(true, Ordering::SeqCst);
        let host = agent.host();
        let ctx = agent_ctx();
        handle_message_send(&host.state, &ctx, &message("m-1", "hi"))
            .await
            .unwrap();

        store::reset_task_store_for_tests();
        for _ in 0..2 {
            let resent = timeout(
                Duration::from_secs(5),
                handle_message_send(&host.state, &ctx, &message("m-1", "hi")),
            )
            .await
            .expect("no frame of the turn is left to wait for");
            assert_eq!(resent.unwrap_err().0, a2a_error_code::TASK_NOT_FOUND);
        }
        assert_eq!(agent.sent.lock().len(), 1);
        store::reset_task_store_for_tests();
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_message_nothing_ran_for_may_be_sent_again() {
        let _guard = store::test_store_guard();
        store::reset_task_store_for_tests();
        let agent = Agent::default();
        agent.finishes.store(true, Ordering::SeqCst);
        *agent.refuse_send.lock() = Some(crate::data_plane::HOST_UNAVAILABLE);
        let host = agent.host();
        let ctx = agent_ctx();
        let refused = handle_message_send(&host.state, &ctx, &message("m-1", "hi")).await;
        assert_eq!(refused.unwrap_err().0, rpc_error_code::INTERNAL_ERROR);

        *agent.refuse_send.lock() = None;
        let task = handle_message_send(&host.state, &ctx, &message("m-1", "hi"))
            .await
            .unwrap();
        assert_eq!(state_of(&task), "completed");

        // A refusal the ledger keeps is the message's outcome.
        *agent.refuse_send.lock() = Some("model_unavailable");
        let refused = handle_message_send(&host.state, &ctx, &message("m-2", "hi")).await;
        assert_eq!(refused.unwrap_err().0, rpc_error_code::INTERNAL_ERROR);
        assert_eq!(state_of(&the_task("m-2")), "failed");
        store::reset_task_store_for_tests();
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_turn_is_followed_to_its_end_after_the_caller_hung_up() {
        let _guard = store::test_store_guard();
        store::reset_task_store_for_tests();
        let agent = Agent::default();
        let host = agent.host();
        let caller = tokio::spawn({
            let state = host.state.clone();
            async move { handle_message_send(&state, &agent_ctx(), &message("m-1", "hi")).await }
        });
        reaches("m-1", "working").await;
        caller.abort();
        let _ = caller.await;
        publish(&host.state, result_frame(&agent.started().await, "completed"));
        reaches("m-1", "completed").await;
        store::reset_task_store_for_tests();
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_cancel_says_canceled_only_when_the_agent_reported_the_stop() {
        let _guard = store::test_store_guard();
        let agent = Agent::default();
        let host = agent.host();
        let ctx = agent_ctx();
        for (on_interrupt, expected) in [
            ("aborted_streaming", "canceled"),
            // The turn finished before the stop reached it.
            ("completed", "completed"),
        ] {
            store::reset_task_store_for_tests();
            agent.sent.lock().clear();
            *agent.on_interrupt.lock() = Some(on_interrupt);
            let id = format!("m-{expected}");
            let caller = tokio::spawn({
                let (state, params) = (host.state.clone(), message(&id, "hi"));
                async move { handle_message_send(&state, &agent_ctx(), &params).await }
            });
            let task = reaches(&id, "working").await;
            let params = json!({ "id": task["id"] });
            let answer = handle_tasks_cancel(&host.state, &ctx, &params).await;
            match expected {
                "canceled" => assert_eq!(state_of(&answer.unwrap()), "canceled"),
                _ => {
                    let (code, reason) = answer.unwrap_err();
                    assert_eq!(code, a2a_error_code::TASK_NOT_CANCELABLE);
                    assert!(reason.contains("\"completed\""), "{reason}");
                }
            }
            assert_eq!(state_of(&caller.await.unwrap().unwrap()), expected);
            assert_eq!(state_of(&handle_tasks_get(&ctx, &params).unwrap()), expected);
            // The task is over either way.
            let again = handle_tasks_cancel(&host.state, &ctx, &params).await;
            assert_eq!(again.unwrap_err().0, a2a_error_code::TASK_NOT_CANCELABLE);
        }
        assert_eq!(agent.interrupts.load(Ordering::SeqCst), 2);
        store::reset_task_store_for_tests();
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn an_unconfirmed_stop_leaves_the_task_in_its_true_state() {
        let _guard = store::test_store_guard();
        store::reset_task_store_for_tests();
        let agent = Agent::default();
        let host = agent.host();
        let ctx = agent_ctx();
        let caller = tokio::spawn({
            let state = host.state.clone();
            async move { handle_message_send(&state, &agent_ctx(), &message("m-1", "hi")).await }
        });
        let params = json!({ "id": reaches("m-1", "working").await["id"] });

        // The stop could not be asked for.
        agent.refuse_interrupt.store(true, Ordering::SeqCst);
        let (code, reason) = handle_tasks_cancel(&host.state, &ctx, &params)
            .await
            .unwrap_err();
        assert_eq!(code, a2a_error_code::TASK_NOT_CANCELABLE);
        assert!(reason.contains("could not be asked"), "{reason}");
        assert_eq!(state_of(&the_task("m-1")), "working");

        // It was asked for, and the agent never said anything.
        agent.refuse_interrupt.store(false, Ordering::SeqCst);
        tokio::time::pause();
        let (code, reason) = handle_tasks_cancel(&host.state, &ctx, &params)
            .await
            .unwrap_err();
        tokio::time::resume();
        assert_eq!(code, a2a_error_code::TASK_NOT_CANCELABLE);
        assert!(reason.contains("not confirmed"), "{reason}");
        assert_eq!(state_of(&the_task("m-1")), "working");

        // The turn still ends as it really did.
        publish(&host.state, result_frame(&agent.started().await, "completed"));
        assert_eq!(state_of(&caller.await.unwrap().unwrap()), "completed");
        store::reset_task_store_for_tests();
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn a_turn_stopped_before_it_started_is_canceled() {
        let _guard = store::test_store_guard();
        store::reset_task_store_for_tests();
        let agent = Agent::default();
        *agent.refuse_send.lock() = Some(crate::paired_turn::TURN_STOPPED);
        let host = agent.host();
        let task = handle_message_send(&host.state, &agent_ctx(), &message("m-1", "hi"))
            .await
            .unwrap();
        assert_eq!(state_of(&task), "canceled");
        store::reset_task_store_for_tests();
    }

    fn live_receiver(state: &SharedState) -> LiveReceiver {
        match state.event_bus.subscribe(None, 0) {
            SubscribeResult::Ok {
                receiver,
                replay_cursor,
                ..
            } => LiveReceiver::new(state.event_bus.clone(), receiver, replay_cursor),
            SubscribeResult::ResyncRequired => panic!("unexpected resync"),
        }
    }

    fn drive(state: &SharedState, session: &'static str) -> tokio::task::JoinHandle<Value> {
        let (state, receiver) = (state.clone(), live_receiver(state));
        tokio::spawn(
            async move { drive_turn(&state, &agent_ctx(), receiver, session, "task-1").await },
        )
    }

    #[tokio::test]
    async fn drive_turn_accumulates_and_completes() {
        let state = test_state();
        let driver = drive(&state, "ctx-1");
        // A frame on another channel is ignored.
        state
            .event_bus
            .publish("some://other".into(), result_frame("ctx-1", "completed"));
        publish(
            &state,
            turn_frame(
                "ctx-1",
                json!({
                    "type": "stream_event",
                    "event": {
                        "type": "content_block_delta",
                        "delta": { "type": "text_delta", "text": "answer" },
                    },
                }),
            ),
        );
        publish(&state, result_frame("ctx-1", "completed"));
        let task = driver.await.unwrap();
        assert_eq!(task["status"]["state"], "completed");
        assert_eq!(task["artifacts"][0]["parts"][0]["text"], "answer");
    }

    #[tokio::test]
    async fn drive_turn_maps_failure() {
        let state = test_state();
        let driver = drive(&state, "ctx-2");
        publish(
            &state,
            turn_frame(
                "ctx-2",
                json!({ "type": "result", "subtype": "error", "is_error": true, "result": "nope" }),
            ),
        );
        let task = driver.await.unwrap();
        assert_eq!(task["status"]["state"], "failed");
        assert_eq!(task["status"]["message"]["parts"][0]["text"], "nope");
    }

    /// A turn over its time is stopped, and its end says whether the agent
    /// confirmed that.
    #[tokio::test(start_paused = true)]
    async fn an_overdue_turn_reports_whether_it_stopped() {
        let agent = Agent::default();
        let host = agent.host();
        for (on_interrupt, state, reason) in [
            (Some("aborted_tools"), "failed", "turn timed out"),
            // It finished after all.
            (Some("completed"), "completed", ""),
            (
                None,
                "failed",
                "turn timed out, and the agent did not confirm that it stopped",
            ),
        ] {
            *agent.on_interrupt.lock() = on_interrupt;
            let task = drive(&host.state, "ctx-3").await.unwrap();
            assert_eq!(state_of(&task), state, "{on_interrupt:?}");
            assert_eq!(task["status"]["message"]["parts"][0]["text"], reason);
        }
        agent.refuse_interrupt.store(true, Ordering::SeqCst);
        let task = drive(&host.state, "ctx-3").await.unwrap();
        let text = task["status"]["message"]["parts"][0]["text"].as_str().unwrap();
        assert!(text.contains("could not be asked to stop"), "{text}");
    }

    #[test]
    fn tasks_get_missing_present_and_rejects_foreign_tenant_or_device() {
        let _guard = store::test_store_guard();
        store::reset_task_store_for_tests();
        let owner = test_ctx();
        let other_tenant = DeviceContext {
            tenant_id: "acct-2".into(),
            ..test_ctx()
        };
        let other_device = DeviceContext {
            device_id: "dev-2".into(),
            ..test_ctx()
        };
        let missing = handle_tasks_get(&owner, &json!({ "id": "unknown" }));
        assert_eq!(missing.unwrap_err().0, a2a_error_code::TASK_NOT_FOUND);

        assert_eq!(
            handle_tasks_get(&owner, &json!({})).unwrap_err().0,
            rpc_error_code::INVALID_PARAMS
        );

        store::record_task(
            "task-9",
            &owner.tenant_id,
            &owner.device_id,
            "request",
            wire::build_task("task-9", "ctx-9", TaskState::Completed, Vec::new(), None),
        );
        let found = handle_tasks_get(&owner, &json!({ "id": "task-9" })).unwrap();
        assert_eq!(found["id"], "task-9");
        // Foreign tenant or foreign device cannot read another caller's task.
        assert_eq!(
            handle_tasks_get(&other_tenant, &json!({ "id": "task-9" }))
                .unwrap_err()
                .0,
            a2a_error_code::TASK_NOT_FOUND
        );
        assert_eq!(
            handle_tasks_get(&other_device, &json!({ "id": "task-9" }))
                .unwrap_err()
                .0,
            a2a_error_code::TASK_NOT_FOUND
        );
        store::reset_task_store_for_tests();
    }

    #[tokio::test]
    // The guard intentionally serializes this process-global task-store test
    // across every awaited cancellation path.
    #[allow(clippy::await_holding_lock)]
    async fn tasks_cancel_refuses_unknown_ended_and_foreign_tasks() {
        let _guard = store::test_store_guard();
        store::reset_task_store_for_tests();
        let state = test_state();
        let owner = test_ctx();
        let foreign = DeviceContext {
            tenant_id: "acct-other".into(),
            ..test_ctx()
        };
        for (id, task_state) in [("done", TaskState::Completed), ("live", TaskState::Working)] {
            store::record_task(
                id,
                &owner.tenant_id,
                &owner.device_id,
                "request",
                wire::build_task(id, "ctx", task_state, Vec::new(), None),
            );
        }
        for (ctx, params, expected) in [
            (&owner, json!({ "id": "x" }), a2a_error_code::TASK_NOT_FOUND),
            (&owner, json!({}), rpc_error_code::INVALID_PARAMS),
            (
                &owner,
                json!({ "id": "done" }),
                a2a_error_code::TASK_NOT_CANCELABLE,
            ),
            (
                &foreign,
                json!({ "id": "live" }),
                a2a_error_code::TASK_NOT_FOUND,
            ),
            // No host to ask for the stop: the task goes on.
            (
                &owner,
                json!({ "id": "live" }),
                a2a_error_code::TASK_NOT_CANCELABLE,
            ),
        ] {
            let refused = handle_tasks_cancel(&state, ctx, &params).await;
            assert_eq!(refused.unwrap_err().0, expected, "{params}");
        }
        let live = store::lookup_task("live", &owner.tenant_id, &owner.device_id).unwrap();
        assert_eq!(state_of(&live), "working");
        store::reset_task_store_for_tests();
    }

    #[tokio::test]
    async fn rpc_handler_reports_unsupported_and_unknown_methods() {
        let state = test_state();
        let unsupported = a2a_rpc_handler(
            State(Arc::clone(&state)),
            Extension(test_ctx()),
            Ok(Json(
                json!({ "jsonrpc": "2.0", "id": 1, "method": "message/stream", "params": {} }),
            )),
        )
        .await;
        assert_eq!(unsupported.status(), 200);

        let unknown = a2a_rpc_handler(
            State(state),
            Extension(test_ctx()),
            Ok(Json(
                json!({ "jsonrpc": "2.0", "id": 2, "method": "frobnicate" }),
            )),
        )
        .await;
        assert_eq!(unknown.status(), 200);
    }

    #[tokio::test]
    async fn rpc_handler_rejects_invalid_json_with_the_public_error_envelope() {
        use tower::ServiceExt as _;

        let router = axum::Router::new()
            .route("/a2a", axum::routing::post(a2a_rpc_handler))
            .layer(axum::Extension(test_ctx()))
            .with_state(test_state());
        let response = router
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/a2a")
                    .header("content-type", "application/json")
                    .body(axum::body::Body::from("{"))
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(response.status(), axum::http::StatusCode::BAD_REQUEST);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("response body");
        let body: Value = serde_json::from_slice(&bytes).expect("JSON error");
        assert_eq!(body["code"], "invalid_a2a_request");
        assert!(body["requestId"].as_str().is_some());
    }
}
