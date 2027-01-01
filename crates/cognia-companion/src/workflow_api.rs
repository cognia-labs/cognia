//! Cognia-native workflow HTTP/SSE API v1.
//!
//! The Axum gateway remains transport-only: every operation round-trips to
//! the connected Desktop/Headless TypeScript brain, where ExecutionAuthority,
//! the deployment pointer, Dexie durability, and cancellation registry live.

// Handlers here answer failures as `cognia_problem::Problem`, the one RFC 9457
// document every companion plane returns (ADR-0175), by value, the way
// `remote_execution` does. Boxing it would change every signature on the
// plane for an allocation on the error path only.
#![allow(clippy::result_large_err)]

use std::{
    collections::{HashMap, VecDeque},
    convert::Infallible,
    sync::Arc,
    time::Duration,
};

use axum::{
    extract::{rejection::JsonRejection, Extension, Path, State},
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{
        sse::{Event, KeepAlive},
        IntoResponse, Response, Sse,
    },
    Json,
};
use futures_util::{
    future::{BoxFuture, FutureExt as _, WeakShared},
    stream, Stream,
};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};
use uuid::Uuid;

use cognia_problem::Problem;

use super::{middleware::DeviceContext, SharedState};

const WORKFLOW_RUN_SCOPE: &str = "workflow:run";
const WORKFLOW_READ_SCOPE: &str = "workflow:read";
const WORKFLOW_ADMIN_SCOPE: &str = "workflow:admin";
const SSE_POLL_INTERVAL: Duration = Duration::from_millis(500);

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateRunRequest {
    #[serde(default)]
    input: Value,
}

#[derive(Debug, Deserialize)]
struct BridgeEnvelope {
    ok: bool,
    data: Option<Value>,
    error: Option<BridgeError>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
struct BridgeError {
    code: String,
    status: u16,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    details: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EventsPage {
    events: Vec<Value>,
    terminal: bool,
    #[serde(default)]
    has_more: bool,
}

/// A refusal from the workflow portal: the one problem document (ADR-0175).
fn api_error(status: StatusCode, code: &str, message: impl Into<String>) -> Problem {
    Problem::with_status(status, code, message).retryable(false)
}

fn bridge_error(error: BridgeError) -> Problem {
    Problem::new(error.status, error.code, error.message)
        .retryable(false)
        .with_details(error.details.unwrap_or_else(|| json!({})))
}

fn has_scope(context: &DeviceContext, required: &str) -> bool {
    // Legacy paired-device and loopback service tokens retain their existing
    // permission model. OIDC access tokens are least-privilege per route.
    context.scope != "oidc"
        || context
            .granted_scopes
            .iter()
            .any(|scope| scope == required || scope == WORKFLOW_ADMIN_SCOPE)
}

fn require_scope(context: &DeviceContext, required: &str) -> Result<(), Problem> {
    if has_scope(context, required) {
        return Ok(());
    }
    Err(api_error(
        StatusCode::FORBIDDEN,
        "scope_denied",
        format!("{required} scope is required"),
    ))
}

fn effective_scopes(context: &DeviceContext) -> Vec<String> {
    if context.scope == "oidc" {
        return context.granted_scopes.clone();
    }
    vec![
        WORKFLOW_RUN_SCOPE.to_string(),
        WORKFLOW_READ_SCOPE.to_string(),
        WORKFLOW_ADMIN_SCOPE.to_string(),
    ]
}

fn caller(context: &DeviceContext) -> String {
    format!("{}:{}", context.scope, context.device_id)
}

async fn audit_request(context: &DeviceContext, action: &str, decision: &str, fields: Value) {
    super::audit::record_async(action, &context.device_id, &context.scope, decision, fields).await;
}

async fn dispatch_bridge(
    state: &SharedState,
    command: &str,
    payload: Value,
) -> Result<Value, Problem> {
    let transport = super::ws_bridge::resolve_bridge_transport(state).map_err(|_| {
        api_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "workflow_service_unavailable",
            "The workflow brain is not connected",
        )
    })?;
    let result = Arc::clone(&state.desktop_writes_bridge)
        .dispatch(
            transport.as_ref(),
            command,
            payload,
            super::desktop_writes_bridge::DEFAULT_TIMEOUT,
        )
        .await
        .map_err(|_| {
            api_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "workflow_service_unavailable",
                "The workflow brain did not answer the request",
            )
        })?;
    let envelope: BridgeEnvelope = serde_json::from_value(result).map_err(|_| {
        api_error(
            StatusCode::BAD_GATEWAY,
            "workflow_service_protocol_error",
            "The workflow brain returned an invalid response",
        )
    })?;
    if envelope.ok {
        envelope.data.ok_or_else(|| {
            api_error(
                StatusCode::BAD_GATEWAY,
                "workflow_service_protocol_error",
                "The workflow brain returned no response data",
            )
        })
    } else {
        Err(envelope.error.map(bridge_error).unwrap_or_else(|| {
            api_error(
                StatusCode::BAD_GATEWAY,
                "workflow_service_protocol_error",
                "The workflow brain returned an incomplete error",
            )
        }))
    }
}

fn json_response(status: StatusCode, value: Value) -> Response {
    let request_id = Uuid::new_v4().to_string();
    let mut response = (status, Json(value)).into_response();
    if let Ok(header) = HeaderValue::from_str(&request_id) {
        response.headers_mut().insert("x-request-id", header);
    }
    response
}

fn parse_idempotency_key(headers: &HeaderMap) -> Result<Option<String>, Problem> {
    let Some(value) = headers.get("idempotency-key") else {
        return Ok(None);
    };
    let value = value.to_str().map_err(|_| {
        api_error(
            StatusCode::BAD_REQUEST,
            "invalid_idempotency_key",
            "Idempotency-Key must be valid UTF-8 and at most 255 bytes",
        )
    })?;
    if value.is_empty() {
        return Ok(None);
    }
    if value.len() > 255 {
        return Err(api_error(
            StatusCode::BAD_REQUEST,
            "invalid_idempotency_key",
            "Idempotency-Key must be valid UTF-8 and at most 255 bytes",
        ));
    }
    Ok(Some(value.to_owned()))
}

pub async fn create_run_handler(
    Path(deployment_id): Path<String>,
    Extension(context): Extension<DeviceContext>,
    headers: HeaderMap,
    State(state): State<SharedState>,
    body: Result<Json<CreateRunRequest>, JsonRejection>,
) -> Response {
    if let Err(error) = require_scope(&context, WORKFLOW_RUN_SCOPE) {
        audit_request(
            &context,
            "workflow_api_run_create",
            "deny",
            json!({ "deployment_id": deployment_id, "code": error.code.clone() }),
        )
        .await;
        return error.into_response();
    }
    let Json(body) = match body {
        Ok(body) => body,
        Err(_) => {
            let error = api_error(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "The request body must be valid workflow run JSON",
            );
            audit_request(
                &context,
                "workflow_api_run_create",
                "deny",
                json!({ "deployment_id": deployment_id, "code": error.code.clone() }),
            )
            .await;
            return error.into_response();
        }
    };
    let idempotency_key = match parse_idempotency_key(&headers) {
        Ok(key) => key,
        Err(error) => {
            audit_request(
                &context,
                "workflow_api_run_create",
                "deny",
                json!({ "deployment_id": deployment_id, "code": error.code.clone() }),
            )
            .await;
            return error.into_response();
        }
    };
    let payload = json!({
        "accountId": context.tenant_id,
        "deploymentId": deployment_id,
        "caller": caller(&context),
        "scopes": effective_scopes(&context),
        "input": body.input,
        "idempotencyKey": idempotency_key,
    });
    match dispatch_bridge(&state, "workflow_api_run_create", payload).await {
        Ok(data) => {
            audit_request(
                &context,
                "workflow_api_run_create",
                "allow",
                json!({ "deployment_id": deployment_id }),
            )
            .await;
            json_response(StatusCode::ACCEPTED, data)
        }
        Err(error) => {
            audit_request(
                &context,
                "workflow_api_run_create",
                "deny",
                json!({ "deployment_id": deployment_id, "code": error.code.clone() }),
            )
            .await;
            error.into_response()
        }
    }
}

pub async fn get_run_handler(
    Path(run_id): Path<String>,
    Extension(context): Extension<DeviceContext>,
    State(state): State<SharedState>,
) -> Response {
    if let Err(error) = require_scope(&context, WORKFLOW_READ_SCOPE) {
        audit_request(
            &context,
            "workflow_api_run_get",
            "deny",
            json!({ "run_id": run_id, "code": error.code.clone() }),
        )
        .await;
        return error.into_response();
    }
    let payload = json!({
        "accountId": context.tenant_id,
        "runId": run_id,
        "scopes": effective_scopes(&context),
    });
    match dispatch_bridge(&state, "workflow_api_run_get", payload).await {
        Ok(data) => {
            audit_request(
                &context,
                "workflow_api_run_get",
                "allow",
                json!({ "run_id": run_id }),
            )
            .await;
            json_response(StatusCode::OK, data)
        }
        Err(error) => {
            audit_request(
                &context,
                "workflow_api_run_get",
                "deny",
                json!({ "run_id": run_id, "code": error.code.clone() }),
            )
            .await;
            error.into_response()
        }
    }
}

pub async fn cancel_run_handler(
    Path(run_id): Path<String>,
    Extension(context): Extension<DeviceContext>,
    State(state): State<SharedState>,
) -> Response {
    if let Err(error) = require_scope(&context, WORKFLOW_RUN_SCOPE) {
        audit_request(
            &context,
            "workflow_api_run_cancel",
            "deny",
            json!({ "run_id": run_id, "code": error.code.clone() }),
        )
        .await;
        return error.into_response();
    }
    let payload = json!({
        "accountId": context.tenant_id,
        "runId": run_id,
        "caller": caller(&context),
        "scopes": effective_scopes(&context),
    });
    match dispatch_bridge(&state, "workflow_api_run_cancel", payload).await {
        Ok(data) => {
            audit_request(
                &context,
                "workflow_api_run_cancel",
                "allow",
                json!({ "run_id": run_id }),
            )
            .await;
            json_response(StatusCode::ACCEPTED, data)
        }
        Err(error) => {
            audit_request(
                &context,
                "workflow_api_run_cancel",
                "deny",
                json!({ "run_id": run_id, "code": error.code.clone() }),
            )
            .await;
            error.into_response()
        }
    }
}

pub(crate) fn parse_last_event_id(headers: &HeaderMap) -> Result<u64, Problem> {
    let Some(raw) = headers.get("last-event-id") else {
        return Ok(0);
    };
    let raw = raw.to_str().map_err(|_| {
        api_error(
            StatusCode::BAD_REQUEST,
            "invalid_event_cursor",
            "Last-Event-ID must be a non-negative safe integer",
        )
    })?;
    let cursor = raw.parse::<u64>().map_err(|_| {
        api_error(
            StatusCode::BAD_REQUEST,
            "invalid_event_cursor",
            "Last-Event-ID must be a non-negative safe integer",
        )
    })?;
    if cursor > 9_007_199_254_740_991 {
        return Err(api_error(
            StatusCode::BAD_REQUEST,
            "invalid_event_cursor",
            "Last-Event-ID must be a non-negative safe integer",
        ));
    }
    Ok(cursor)
}

/// One page of a run's events, written for one protocol.
pub(crate) struct RunEventPage {
    /// Each event with the cursor its reader stands at afterwards.
    pub(crate) events: Vec<(u64, Event)>,
    pub(crate) terminal: bool,
    /// The page stopped at its limit, so the next one is already there.
    pub(crate) has_more: bool,
}

pub(crate) type RunEventRead = BoxFuture<'static, Result<RunEventPage, Problem>>;

/// What a stream asks the brain for: one run as one caller may read it.
pub(crate) struct RunEventSource {
    pub(crate) state: SharedState,
    pub(crate) command: &'static str,
    /// The caller's whole authority and the run. Two streams share a read only
    /// when this and the cursor are equal, and the brain checks the authority
    /// again on every read.
    pub(crate) query: Value,
    /// Ask `command` with a query that names the cursor, and check the answer.
    pub(crate) read: fn(SharedState, &'static str, Value, u64) -> RunEventRead,
}

impl RunEventSource {
    fn query_after(&self, cursor: u64) -> Value {
        let mut query = self.query.clone();
        query["afterSequence"] = json!(cursor);
        query
    }

    pub(crate) fn page_after(&self, cursor: u64) -> RunEventRead {
        (self.read)(
            self.state.clone(),
            self.command,
            self.query_after(cursor),
            cursor,
        )
    }

    /// The page after `cursor`, read once for all the streams that wait for
    /// it: without that, every open stream of a run asks the brain twice a
    /// second. The read goes with the last stream that waits.
    async fn next_page(&self, cursor: u64, at_once: bool) -> Result<Arc<RunEventPage>, Problem> {
        let query = self.query_after(cursor).to_string();
        let key = PollKey {
            state: Arc::as_ptr(&self.state) as usize,
            command: self.command,
            // A digest, because a query can carry an application key.
            query: Sha256::digest(query).into(),
            at_once,
        };
        let poll = {
            let mut polls = RUN_EVENT_POLLS.lock();
            match polls.get(&key).and_then(WeakShared::upgrade) {
                Some(poll) => poll,
                None => {
                    let entry = PollEntry(key.clone());
                    let page = self.page_after(cursor);
                    let poll = async move {
                        let _entry = entry;
                        if !at_once {
                            tokio::time::sleep(SSE_POLL_INTERVAL).await;
                        }
                        page.await.map(Arc::new)
                    }
                    .boxed()
                    .shared();
                    if let Some(weak) = poll.downgrade() {
                        polls.insert(key, weak);
                    }
                    poll
                }
            }
        };
        poll.await
    }
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct PollKey {
    state: usize,
    command: &'static str,
    query: [u8; 32],
    at_once: bool,
}

type RunEventPoll = BoxFuture<'static, Result<Arc<RunEventPage>, Problem>>;

/// The reads in flight. An entry leaves with its read, so a stream that comes
/// later starts a new one instead of taking an answer from before it asked.
static RUN_EVENT_POLLS: Lazy<parking_lot::Mutex<HashMap<PollKey, WeakShared<RunEventPoll>>>> =
    Lazy::new(Default::default);

struct PollEntry(PollKey);

impl Drop for PollEntry {
    fn drop(&mut self) {
        RUN_EVENT_POLLS.lock().remove(&self.0);
    }
}

/// Stream a run from its `first` page on. A read that fails later can no
/// longer change the HTTP status, so `failure` writes it as the protocol's own
/// error event, under the last cursor the reader may resume from. `held` is
/// kept until the stream ends.
pub(crate) fn follow_run_events(
    source: RunEventSource,
    cursor: u64,
    first: RunEventPage,
    failure: impl Fn(&Problem, u64) -> Event + Send + 'static,
    held: impl Send + 'static,
) -> impl Stream<Item = Result<Event, Infallible>> + Send + 'static {
    let queue = VecDeque::from(first.events);
    let more = first.has_more && !queue.is_empty();
    stream::unfold(
        (source, cursor, queue, first.terminal, more, failure, held),
        |(source, mut cursor, mut queue, mut terminal, mut more, failure, held)| async move {
            loop {
                if let Some((sequence, event)) = queue.pop_front() {
                    cursor = sequence;
                    let next = (source, cursor, queue, terminal, more, failure, held);
                    return Some((Ok(event), next));
                }
                if terminal {
                    return None;
                }
                match source.next_page(cursor, more).await {
                    Ok(page) => {
                        queue.extend(page.events.iter().cloned());
                        terminal = page.terminal;
                        // An empty page has nothing after it to read at once.
                        more = page.has_more && !queue.is_empty();
                    }
                    Err(problem) => {
                        queue.push_back((cursor, failure(&problem, cursor)));
                        terminal = true;
                    }
                }
            }
        },
    )
}

/// How the run streams of this host report a failed read: an event in the
/// run's own envelope, whose cursor is the last one delivered.
pub(crate) fn run_stream_failure(
    run_id: String,
    request_id: String,
) -> impl Fn(&Problem, u64) -> Event + Send + 'static {
    move |problem, cursor| {
        sse_event(&json!({
            "runId": run_id,
            "sequence": cursor,
            "type": "error",
            "timestamp": chrono::Utc::now().to_rfc3339(),
            "payload": {
                "code": problem.code,
                "message": problem.detail,
                "status": problem.status,
                "requestId": request_id,
            }
        }))
    }
}

pub(crate) fn sse_response(
    events: impl Stream<Item = Result<Event, Infallible>> + Send + 'static,
    request_id: &str,
) -> Response {
    let mut response = Sse::new(events)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("keep-alive"),
        )
        .into_response();
    if let Ok(header) = HeaderValue::from_str(request_id) {
        response.headers_mut().insert("x-request-id", header);
    }
    response
}

fn read_events(
    state: SharedState,
    command: &'static str,
    query: Value,
    after_sequence: u64,
) -> RunEventRead {
    async move {
        let run_id = query["runId"].as_str().unwrap_or_default().to_string();
        let data = dispatch_bridge(&state, command, query).await?;
        parse_events_page(data, &run_id, after_sequence).ok_or_else(|| {
            api_error(
                StatusCode::BAD_GATEWAY,
                "workflow_service_protocol_error",
                "The workflow brain returned invalid event data",
            )
        })
    }
    .boxed()
}

/// `None` when the brain's answer is not a page of `run_id`'s events after
/// `after_sequence`, in order.
pub(crate) fn parse_events_page(
    data: Value,
    run_id: &str,
    after_sequence: u64,
) -> Option<RunEventPage> {
    let page: EventsPage = serde_json::from_value(data).ok()?;
    let mut cursor = after_sequence;
    let mut events = Vec::with_capacity(page.events.len());
    for event in &page.events {
        let described = event.get("runId").and_then(Value::as_str) == Some(run_id)
            && event.get("type").and_then(Value::as_str).is_some()
            && event.get("timestamp").and_then(Value::as_str).is_some();
        cursor = event
            .get("sequence")
            .and_then(Value::as_u64)
            .filter(|sequence| described && *sequence > cursor)?;
        events.push((cursor, sse_event(event)));
    }
    Some(RunEventPage {
        events,
        terminal: page.terminal,
        has_more: page.has_more,
    })
}

fn sse_event(value: &Value) -> Event {
    let sequence = value.get("sequence").and_then(Value::as_u64).unwrap_or(0);
    let event_type = value
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("workflow_event");
    Event::default()
        .id(sequence.to_string())
        .event(event_type)
        .data(value.to_string())
}

pub async fn events_handler(
    Path(run_id): Path<String>,
    Extension(context): Extension<DeviceContext>,
    headers: HeaderMap,
    State(state): State<SharedState>,
) -> Response {
    if let Err(error) = require_scope(&context, WORKFLOW_READ_SCOPE) {
        audit_request(
            &context,
            "workflow_api_events",
            "deny",
            json!({ "run_id": run_id, "code": error.code.clone() }),
        )
        .await;
        return error.into_response();
    }
    let cursor = match parse_last_event_id(&headers) {
        Ok(cursor) => cursor,
        Err(error) => {
            audit_request(
                &context,
                "workflow_api_events",
                "deny",
                json!({ "run_id": run_id, "code": error.code.clone() }),
            )
            .await;
            return error.into_response();
        }
    };
    // Resolve ownership and the first durable page before committing the HTTP
    // response to SSE, so 404/403/protocol failures retain their JSON status.
    let source = RunEventSource {
        state,
        command: "workflow_api_events_list",
        query: json!({
            "accountId": context.tenant_id,
            "runId": run_id,
            "scopes": effective_scopes(&context),
        }),
        read: read_events,
    };
    let first = match source.page_after(cursor).await {
        Ok(page) => page,
        Err(error) => {
            audit_request(
                &context,
                "workflow_api_events",
                "deny",
                json!({ "run_id": run_id, "code": error.code.clone() }),
            )
            .await;
            return error.into_response();
        }
    };
    audit_request(
        &context,
        "workflow_api_events",
        "allow",
        json!({ "run_id": run_id }),
    )
    .await;
    let request_id = Uuid::new_v4().to_string();
    let failure = run_stream_failure(run_id, request_id.clone());
    sse_response(
        follow_run_events(source, cursor, first, failure, ()),
        &request_id,
    )
}

#[cfg(test)]
mod tests {
    use super::test_support::ScriptedBrain;
    use super::*;

    fn context(scope: &str, granted_scopes: &[&str]) -> DeviceContext {
        DeviceContext {
            device_id: "caller-1".to_string(),
            tenant_id: "account-1".to_string(),
            scope: scope.to_string(),
            granted_scopes: granted_scopes
                .iter()
                .map(|scope| scope.to_string())
                .collect(),
            authorization_capabilities: None,
        }
    }

    #[test]
    fn oidc_scopes_are_least_privilege_and_admin_is_a_superset() {
        let read = context("oidc", &[WORKFLOW_READ_SCOPE]);
        assert!(has_scope(&read, WORKFLOW_READ_SCOPE));
        assert!(!has_scope(&read, WORKFLOW_RUN_SCOPE));
        let admin = context("oidc", &[WORKFLOW_ADMIN_SCOPE]);
        assert!(has_scope(&admin, WORKFLOW_READ_SCOPE));
        assert!(has_scope(&admin, WORKFLOW_RUN_SCOPE));
        assert!(has_scope(&context("device", &[]), WORKFLOW_RUN_SCOPE));
    }

    #[test]
    fn create_run_body_rejects_unknown_top_level_fields() {
        assert!(serde_json::from_value::<CreateRunRequest>(json!({ "input": {} })).is_ok());
        assert!(serde_json::from_value::<CreateRunRequest>(json!({
            "input": {},
            "versionId": "caller-selected-version"
        }))
        .is_err());
    }

    #[test]
    fn last_event_id_accepts_monotonic_safe_integers_only() {
        let mut headers = HeaderMap::new();
        assert_eq!(parse_last_event_id(&headers).unwrap(), 0);
        headers.insert("last-event-id", "42".parse().unwrap());
        assert_eq!(parse_last_event_id(&headers).unwrap(), 42);
        headers.insert("last-event-id", "-1".parse().unwrap());
        assert_eq!(
            parse_last_event_id(&headers).unwrap_err().code,
            "invalid_event_cursor"
        );
        headers.insert("last-event-id", "9007199254740992".parse().unwrap());
        assert_eq!(
            parse_last_event_id(&headers).unwrap_err().status,
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn idempotency_key_rejects_invalid_utf8_and_oversized_values() {
        let mut headers = HeaderMap::new();
        assert_eq!(parse_idempotency_key(&headers).unwrap(), None);
        headers.insert("idempotency-key", "request-1".parse().unwrap());
        assert_eq!(
            parse_idempotency_key(&headers).unwrap().as_deref(),
            Some("request-1")
        );
        headers.insert(
            "idempotency-key",
            HeaderValue::from_bytes(&[0xff]).expect("opaque invalid UTF-8 header"),
        );
        assert_eq!(
            parse_idempotency_key(&headers).unwrap_err().code,
            "invalid_idempotency_key"
        );
        headers.insert("idempotency-key", "x".repeat(256).parse().unwrap());
        assert_eq!(
            parse_idempotency_key(&headers).unwrap_err().status,
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn sse_event_uses_sequence_as_id_and_preserves_the_envelope() {
        let rendered = sse_event(&json!({
            "runId": "run-1",
            "sequence": 17,
            "type": "step_completed",
            "timestamp": "2026-08-06T00:00:00Z",
            "payload": { "ok": true }
        }));
        let debug = format!("{rendered:?}");
        assert!(debug.contains("17"));
        assert!(debug.contains("step_completed"));
        assert!(debug.contains("run-1"));
    }

    #[test]
    fn event_pages_require_ordered_events_for_the_requested_run() {
        let page = |sequences: &[u64]| {
            json!({
                "events": sequences
                    .iter()
                    .map(|sequence| test_support::run_event("run-1", *sequence))
                    .collect::<Vec<_>>(),
                "terminal": false
            })
        };
        let cursors = |page: Option<RunEventPage>| {
            page.map(|page| {
                let cursors: Vec<u64> = page.events.iter().map(|(cursor, _)| *cursor).collect();
                cursors
            })
        };
        assert_eq!(
            cursors(parse_events_page(page(&[2, 5]), "run-1", 1)),
            Some(vec![2, 5])
        );
        assert!(parse_events_page(page(&[2]), "run-other", 1).is_none());
        assert!(parse_events_page(page(&[1]), "run-1", 1).is_none());
        assert!(parse_events_page(page(&[3, 2]), "run-1", 1).is_none());
        assert!(parse_events_page(json!({ "events": "none" }), "run-1", 1).is_none());
    }

    async fn open(host: &ScriptedBrain, subject: &str) -> Response {
        let context = DeviceContext {
            tenant_id: subject.into(),
            ..context("device", &[])
        };
        events_handler(
            Path("run-1".into()),
            Extension(context),
            HeaderMap::new(),
            State(host.state.clone()),
        )
        .await
    }

    /// The map is shared by the whole process, so other tests have reads in it.
    fn reads_in_flight(host: &ScriptedBrain) -> usize {
        let state = Arc::as_ptr(&host.state) as usize;
        RUN_EVENT_POLLS.lock().keys().filter(|key| key.state == state).count()
    }

    #[tokio::test(start_paused = true)]
    async fn the_streams_of_one_run_share_each_later_read_and_authorities_do_not() {
        for streams in [1_usize, 10, 100] {
            // Five events, one a second, then the end.
            let host = ScriptedBrain::new(|_, payload, _| {
                let after = payload["afterSequence"].as_u64().unwrap();
                let elapsed = test_support::elapsed().as_secs();
                let events: Vec<Value> = (after + 1..=elapsed.min(5))
                    .map(|sequence| test_support::run_event("run-1", sequence))
                    .collect();
                json!({ "ok": true, "data": { "events": events, "terminal": elapsed >= 5 } })
            });
            test_support::restart_clock();
            let mut readers = tokio::task::JoinSet::new();
            for _ in 0..streams {
                let response = open(&host, "acct-a").await;
                assert_eq!(response.status(), StatusCode::OK);
                readers.spawn(test_support::events_of(response));
            }
            while let Some(events) = readers.join_next().await {
                let ids: Vec<String> = events.unwrap().into_iter().map(|event| event.id).collect();
                assert_eq!(ids, ["1", "2", "3", "4", "5"]);
            }
            // One ownership check per stream, and one poll for all of them.
            let later = host.reads().len() - streams;
            assert!((9..=11).contains(&later), "{streams} streams made {later} reads");
        }

        // Each run ends with its caller's own second read, in whatever order
        // the two callers get there.
        let asked = Arc::new(parking_lot::Mutex::new(HashMap::<String, usize>::new()));
        let counted = asked.clone();
        let host = ScriptedBrain::new(move |_, payload, _| {
            let subject = payload["accountId"].as_str().unwrap().to_string();
            let mut asked = counted.lock();
            let reads = asked.entry(subject).or_default();
            *reads += 1;
            json!({ "ok": true, "data": { "events": [], "terminal": *reads >= 2 } })
        });
        let mut readers = tokio::task::JoinSet::new();
        for subject in ["acct-a", "acct-b"] {
            let response = open(&host, subject).await;
            assert_eq!(response.status(), StatusCode::OK);
            readers.spawn(test_support::events_of(response));
        }
        while let Some(events) = readers.join_next().await {
            assert_eq!(events.unwrap().len(), 0, "no read failed");
        }
        for subject in ["acct-a", "acct-b"] {
            let asked = asked.lock().get(subject).copied();
            assert_eq!(asked, Some(2), "{subject} was answered from another caller's read");
        }
        assert_eq!(reads_in_flight(&host), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_backlog_is_read_through_without_waiting_between_pages() {
        let host = ScriptedBrain::new(|_, payload, _| {
            let after = payload["afterSequence"].as_u64().unwrap();
            let events: Vec<Value> = (after + 1..=(after + 2).min(9))
                .map(|sequence| test_support::run_event("run-1", sequence))
                .collect();
            let more = after + 2 < 9;
            json!({ "ok": true, "data": { "events": events, "terminal": !more, "hasMore": more } })
        });
        test_support::restart_clock();
        let events = test_support::events_of(open(&host, "acct-a").await).await;
        assert_eq!(events.len(), 9);
        assert!(test_support::elapsed() < SSE_POLL_INTERVAL);
    }

    #[tokio::test(start_paused = true)]
    async fn a_stream_everyone_left_stops_its_read() {
        let host = ScriptedBrain::new(|_, _, _| {
            json!({ "ok": true, "data": { "events": [], "terminal": false } })
        });
        let reader = tokio::spawn(test_support::events_of(open(&host, "acct-a").await));
        tokio::time::sleep(Duration::from_secs(2)).await;
        reader.abort();
        let _ = reader.await;
        let before = host.reads().len();
        tokio::time::sleep(Duration::from_secs(5)).await;
        assert_eq!(host.reads().len(), before);
        assert_eq!(reads_in_flight(&host), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_read_that_fails_after_the_first_page_ends_the_stream_with_an_error() {
        let host = ScriptedBrain::new(|_, _, read| match read {
            1 => json!({ "ok": true, "data": {
                "events": [test_support::run_event("run-1", 3)], "terminal": false
            } }),
            _ => json!({ "ok": false, "error": {
                "code": "scope_denied", "status": 403, "message": "not any more"
            } }),
        });
        let events = test_support::events_of(open(&host, "acct-a").await).await;
        assert_eq!(events.len(), 2);
        let failure = &events[1];
        assert_eq!((failure.event.as_str(), failure.id.as_str()), ("error", "3"));
        assert_eq!(failure.data["payload"]["code"], "scope_denied");
        assert_eq!(failure.data["payload"]["status"], 403);
        assert_eq!(failure.data["payload"]["message"], "not any more");
    }
}

/// A brain whose answers a test scripts, and a reader of what the streams
/// wrote.
#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use crate::bridge_transport::BridgeTransport;
    use crate::desktop_writes_bridge::{DesktopWriteResponse, DesktopWritesBridge};
    use crate::CompanionState;
    use parking_lot::Mutex;

    type Script = dyn Fn(&str, &Value, usize) -> Value + Send + Sync;

    struct Brain {
        bridge: Arc<DesktopWritesBridge>,
        script: Box<Script>,
        reads: Mutex<Vec<Value>>,
    }

    impl BridgeTransport for Brain {
        fn emit(&self, _channel: &str, request: Value) -> Result<(), String> {
            let payload = request["payload"].clone();
            let read = {
                let mut reads = self.reads.lock();
                reads.push(payload.clone());
                reads.len()
            };
            let command = request["command"].as_str().unwrap();
            self.bridge.resolve(DesktopWriteResponse {
                request_id: request["requestId"].as_str().unwrap().into(),
                result: Some((self.script)(command, &payload, read)),
                error: None,
            });
            Ok(())
        }

        fn kind(&self) -> &'static str {
            "test"
        }
    }

    struct Renderer(Arc<Brain>);

    impl crate::host::RendererPort for Renderer {
        fn emit(&self, _event: &str, _payload: Value) {}

        fn bridge_transport(&self) -> Arc<dyn BridgeTransport> {
            self.0.clone()
        }

        fn resource_dir(&self) -> Option<std::path::PathBuf> {
            None
        }

        fn as_any(&self) -> &dyn std::any::Any {
            self
        }
    }

    pub(crate) struct ScriptedBrain {
        pub(crate) state: SharedState,
        brain: Arc<Brain>,
    }

    impl ScriptedBrain {
        /// `script` answers a command and its payload; the last argument counts
        /// the requests from one.
        pub(crate) fn new(
            script: impl Fn(&str, &Value, usize) -> Value + Send + Sync + 'static,
        ) -> Self {
            let bridge = DesktopWritesBridge::new();
            let brain = Arc::new(Brain {
                bridge: bridge.clone(),
                script: Box::new(script),
                reads: Mutex::default(),
            });
            let state = Arc::new(CompanionState {
                secret: parking_lot::RwLock::new(vec![7; 32]),
                deny_list: Arc::new(crate::deny_list::DenyList::new()),
                renderer: Some(Arc::new(Renderer(brain.clone()))),
                runtime: crate::runtime::unwired(),
                idempotency: Arc::new(crate::idempotency::IdempotencyCache::new()),
                event_bus: crate::event_bus::EventBus::new(),
                sync_bridge: crate::sync_bridge::SyncBridge::new(),
                desktop_messages_bridge: crate::desktop_messages_bridge::DesktopMessagesBridge::new(
                ),
                desktop_writes_bridge: bridge,
                sync_registry: crate::sync_registry::SyncTableRegistry::with_defaults(),
                rate_limiter: crate::rate_limit::RateLimiter::with_defaults(),
                push_tokens: crate::push::PushTokenRegistry::new(),
            });
            Self { state, brain }
        }

        /// The payloads asked for so far, in order.
        pub(crate) fn reads(&self) -> Vec<Value> {
            self.brain.reads.lock().clone()
        }
    }

    #[derive(Debug)]
    pub(crate) struct ReadEvent {
        pub(crate) id: String,
        pub(crate) event: String,
        pub(crate) data: Value,
    }

    pub(crate) async fn events_of(response: Response) -> Vec<ReadEvent> {
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        let field = |frame: &str, name: &str| {
            frame
                .lines()
                .find_map(|line| line.strip_prefix(name))
                .map(|value| value.trim().to_string())
        };
        text.split("\n\n")
            .filter_map(|frame| {
                Some(ReadEvent {
                    data: serde_json::from_str(&field(frame, "data:")?).unwrap(),
                    id: field(frame, "id:").unwrap_or_default(),
                    event: field(frame, "event:").unwrap_or_default(),
                })
            })
            .collect()
    }

    pub(crate) fn run_event(run_id: &str, sequence: u64) -> Value {
        json!({
            "runId": run_id,
            "sequence": sequence,
            "type": "step_completed",
            "timestamp": "2026-08-06T00:00:00Z"
        })
    }

    thread_local! {
        static CLOCK: std::cell::Cell<Option<tokio::time::Instant>> = const { std::cell::Cell::new(None) };
    }

    /// Start counting the paused clock of this test.
    pub(crate) fn restart_clock() {
        CLOCK.set(Some(tokio::time::Instant::now()));
    }

    pub(crate) fn elapsed() -> Duration {
        CLOCK.get().map_or(Duration::ZERO, |start| start.elapsed())
    }
}
