//! One upstream call and the bytes around it: who pays when it is given up,
//! how long its error body may take, and how long a client may stop reading.

use super::*;
use crate::passthrough_ledger::{AttemptOutcome, AttemptUsage, LedgeredAttempt};
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::mpsc;

/// An upstream call from just before it leaves until what it cost is known.
///
/// It may have been billed from the moment it leaves. So whatever drops it
/// without an answer (the client left, the ticket ended, the listener stopped)
/// leaves its use unknown, in the brain's ledger and on the caller's ticket,
/// and never refunds it.
pub(super) struct SentCall {
    state: AppState,
    reservation: String,
    ledgered: Option<LedgeredAttempt>,
    work: Work,
    open: bool,
}

impl SentCall {
    pub(super) fn new(state: &AppState, ctx: &ReqCtx, ledgered: Option<LedgeredAttempt>) -> Self {
        let reservation = ctx.reservation_key().to_string();
        state.tickets.note_sent(&reservation);
        Self {
            state: state.clone(),
            reservation,
            ledgered,
            work: state.lifecycle.hold(),
            open: true,
        }
    }

    /// Say what became of the call. Only the first word counts. A ticket's own
    /// count is settled with the request; a failure here only says that this
    /// call used nothing.
    pub(super) fn settle(
        &mut self,
        outcome: AttemptOutcome,
        usage: AttemptUsage,
        reason: Option<String>,
        final_attempt: bool,
    ) {
        if !std::mem::replace(&mut self.open, false) {
            return;
        }
        if matches!(outcome, AttemptOutcome::Failed(_)) {
            self.state.tickets.note_unused(&self.reservation);
        }
        if let Some(attempt) = self.ledgered.take() {
            crate::passthrough_ledger::settle(
                self.state.runs.bridge(),
                attempt,
                outcome,
                usage,
                reason,
                final_attempt,
                self.work.clone(),
            );
        }
    }
}

impl Drop for SentCall {
    fn drop(&mut self) {
        // Without a runtime the brain cannot be told; its recovery sweep seals
        // the run.
        if tokio::runtime::Handle::try_current().is_err() {
            self.ledgered = None;
        }
        self.settle(
            AttemptOutcome::Unknown,
            AttemptUsage::default(),
            Some("the request ended before the upstream's answer was read".into()),
            true,
        );
    }
}

/// What a failed send says about the bill. Only a connection that was never
/// made is known to have cost nothing; after that the upstream may have begun.
pub(super) fn send_failure_outcome(err: &reqwest::Error) -> AttemptOutcome {
    if err.is_connect() {
        AttemptOutcome::Failed(crate::passthrough_ledger::FailureClass::NotSent)
    } else {
        AttemptOutcome::Unknown
    }
}

/// How much of an error body is kept. Error documents are small, so what lies
/// beyond this is not one.
const ERROR_BODY_LIMIT: usize = 1024 * 1024;

/// What an upstream said when it refused a call.
pub(super) struct UpstreamRefusal {
    pub(super) status: u16,
    pub(super) headers: reqwest::header::HeaderMap,
    pub(super) text: String,
    /// The body arrived in full, so it can be passed on as it is.
    pub(super) complete: bool,
}

impl UpstreamRefusal {
    /// Read an error answer before `deadline`. The status is known already and
    /// decides what happens next, so a body that stalls or never ends costs its
    /// text and nothing more.
    pub(super) async fn read(mut resp: reqwest::Response, deadline: Option<tokio::time::Instant>) -> Self {
        let status = resp.status().as_u16();
        let headers = resp.headers().clone();
        let mut body = Vec::new();
        let mut complete = false;
        let read = async {
            while let Ok(chunk) = resp.chunk().await {
                let Some(chunk) = chunk else {
                    complete = true;
                    return;
                };
                let room = ERROR_BODY_LIMIT - body.len();
                body.extend_from_slice(&chunk[..chunk.len().min(room)]);
                if chunk.len() > room {
                    return;
                }
            }
        };
        match deadline {
            Some(deadline) => {
                let _ = tokio::time::timeout_at(deadline, read).await;
            }
            None => read.await,
        }
        Self {
            status,
            headers,
            text: String::from_utf8_lossy(&body).into_owned(),
            complete,
        }
    }

    pub(super) fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|value| value.to_str().ok())
    }

    /// How long the upstream itself asked to be left alone.
    pub(super) fn retry_after_ms(&self, now_ms: i64) -> Option<i64> {
        cooldown::cooldown_ms_from_headers(
            self.status,
            self.header("retry-after"),
            self.header("anthropic-ratelimit-unified-reset"),
            0,
            0,
            now_ms,
        )
    }

    pub(super) fn status_code(&self) -> StatusCode {
        StatusCode::from_u16(self.status).unwrap_or(StatusCode::BAD_GATEWAY)
    }

    /// The upstream's own words, for a client that speaks its protocol.
    pub(super) fn verbatim(self) -> Response {
        let response = (
            self.status_code(),
            [(axum::http::header::CONTENT_TYPE, "application/json")],
            self.text,
        )
            .into_response();
        with_upstream_headers(response, &self.headers)
    }
}

/// When an answer that begins with an error has to be complete. A stream has
/// one limit for its headers, and its error body falls under the same one;
/// everything else has the request's total limit.
pub(super) fn answer_deadline(cfg: &GatewayConfig, stream: bool, sent: tokio::time::Instant) -> Option<tokio::time::Instant> {
    let total = (cfg.request_timeout_secs > 0)
        .then(|| Duration::from_secs(u64::from(cfg.request_timeout_secs)));
    let limit = if stream {
        cfg.stream_header_timeout().or(total)
    } else {
        total
    };
    limit.map(|limit| sent + limit)
}

/// Carry over the upstream headers a client can use: which request it was, how
/// much is left of a limit, and when to try again.
pub(super) fn with_upstream_headers(mut response: Response, upstream: &reqwest::header::HeaderMap) -> Response {
    for (name, value) in safe_upstream_response_headers(upstream) {
        if let (Ok(name), Ok(value)) = (
            axum::http::HeaderName::try_from(name),
            HeaderValue::try_from(value),
        ) {
            response.headers_mut().insert(name, value);
        }
    }
    response
}

/// The writing end of a streamed answer.
///
/// A full channel means the client is not reading. Waiting for it is what slows
/// the upstream down, so a slow reader just gets its time. One that takes
/// nothing for as long as an upstream may stay silent has left in all but name,
/// and the call it holds open must not keep its slots.
pub(super) struct ClientFeed {
    tx: mpsc::Sender<Result<Bytes, std::io::Error>>,
    limit: Option<Duration>,
    stalled: Arc<AtomicBool>,
}

impl ClientFeed {
    pub(super) fn new(capacity: usize, limit: Option<Duration>) -> (Self, Body) {
        let (tx, rx) = mpsc::channel(capacity);
        let stalled = Arc::new(AtomicBool::new(false));
        let body = futures_util::stream::unfold((rx, stalled.clone()), |(mut rx, stalled)| async move {
            match rx.recv().await {
                Some(item) => Some((item, (rx, stalled))),
                // A client that reads again must not take the cut for the end.
                None => stalled.swap(false, Ordering::AcqRel).then(|| {
                    (Err(std::io::Error::other(CLIENT_STALLED_REASON)), (rx, stalled))
                }),
            }
        });
        (Self { tx, limit, stalled }, Body::from_stream(body))
    }

    /// `false` once the client has gone or has stopped reading.
    pub(super) async fn send(&self, item: Result<Bytes, std::io::Error>) -> bool {
        let Some(limit) = self.limit else {
            return self.tx.send(item).await.is_ok();
        };
        match tokio::time::timeout(limit, self.tx.send(item)).await {
            Ok(sent) => sent.is_ok(),
            Err(_) => {
                self.stalled.store(true, Ordering::Release);
                false
            }
        }
    }

    pub(super) async fn closed(&self) {
        self.tx.closed().await;
    }

    /// Why nothing more reaches the client.
    pub(super) fn gone_reason(&self) -> &'static str {
        if self.stalled.load(Ordering::Acquire) {
            CLIENT_STALLED_REASON
        } else {
            "client disconnected"
        }
    }
}

const CLIENT_STALLED_REASON: &str = "the client stopped reading";

#[cfg(test)]
mod tests {
    use super::super::router_fusion_server_tests as fixture;
    use super::*;
    use crate::brain_bridge::{BrainBridge, BrainFuture, RecordingBrainBridge};
    use crate::passthrough_ledger::command::{RESERVE, SETTLE};
    use crate::route_ticket::{MemberBinding, MintedTicket};

    /// What the stand-in upstream does with one request.
    #[derive(Clone)]
    enum Act {
        Answer(u16, Vec<(&'static str, &'static str)>, Value),
        /// These chunks, and then the end of the body.
        Sse(Vec<String>),
        /// The head, these bytes, and then nothing more on an open connection.
        Open(u16, &'static str, &'static str),
        /// Takes the request and never answers.
        Hang,
    }

    struct Upstream {
        address: SocketAddr,
        seen: Arc<parking_lot::Mutex<Vec<String>>>,
        task: tokio::task::JoinHandle<()>,
    }

    impl Drop for Upstream {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    impl Upstream {
        /// Plays `acts` in order and stays with the last one.
        async fn start(acts: Vec<Act>) -> Self {
            let seen = Arc::new(parking_lot::Mutex::new(Vec::new()));
            let record = seen.clone();
            let app = Router::new().fallback(move |request: axum::extract::Request| {
                let hit = {
                    let mut seen = record.lock();
                    seen.push(request.uri().path().to_string());
                    seen.len() - 1
                };
                let act = acts[hit.min(acts.len() - 1)].clone();
                async move {
                    let _ = axum::body::to_bytes(request.into_body(), 1 << 20).await;
                    match act {
                        Act::Answer(status, headers, body) => {
                            let mut response =
                                (StatusCode::from_u16(status).unwrap(), Json(body)).into_response();
                            for (name, value) in headers {
                                response
                                    .headers_mut()
                                    .insert(name, HeaderValue::from_static(value));
                            }
                            response
                        }
                        Act::Sse(frames) => Response::builder()
                            .header("content-type", "text/event-stream")
                            .body(Body::from_stream(futures_util::stream::iter(
                                frames.into_iter().map(Ok::<_, std::io::Error>),
                            )))
                            .unwrap(),
                        Act::Open(status, kind, start) => Response::builder()
                            .status(status)
                            .header("content-type", kind)
                            .header("request-id", "req_open")
                            .body(Body::from_stream(
                                futures_util::stream::iter([Ok::<_, std::io::Error>(start)])
                                    .chain(futures_util::stream::pending()),
                            ))
                            .unwrap(),
                        Act::Hang => std::future::pending().await,
                    }
                }
            });
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let task = tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            Self { address, seen, task }
        }

        fn hits(&self) -> usize {
            self.seen.lock().len()
        }
    }

    /// A brain that records, lets extensions pass every body on, and keeps a
    /// ledger that never refuses.
    #[derive(Clone, Default)]
    struct Brain(RecordingBrainBridge);

    impl BrainBridge for Brain {
        fn call(&self, command: &'static str, payload: Value) -> BrainFuture {
            let answer = match command {
                RESERVE => json!({
                    "status": "ledgered", "runId": "run", "attemptId": payload["attempt"].to_string(),
                }),
                SETTLE => json!({ "status": "ledgered", "sealed": true }),
                _ => json!({ "body": payload["body"], "replacements": [] }),
            };
            self.0.ok(command, answer);
            self.0.call(command, payload)
        }
    }

    impl Brain {
        /// Settlements are delivered behind the response. Waits for as many as
        /// there were reservations, and a little longer for one too many.
        async fn settled(&self) -> Vec<Value> {
            let reserved = self.0.payloads_for(RESERVE).len();
            until("every attempt is settled", || self.0.payloads_for(SETTLE).len() >= reserved).await;
            tokio::time::sleep(Duration::from_millis(30)).await;
            let settled = self.0.payloads_for(SETTLE);
            assert_eq!(settled.len(), reserved, "{settled:?}");
            settled
        }
    }

    async fn until(what: &str, done: impl Fn() -> bool) {
        for _ in 0..400 {
            if done() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("never happened: {what}");
    }

    struct Setup {
        app: Router,
        state: AppState,
        brain: Brain,
    }

    /// Model `m` over these providers, tried in order.
    fn gateway(providers: Value) -> Setup {
        let entries: Vec<Value> = providers
            .as_array()
            .unwrap()
            .iter()
            .map(|provider| json!({ "providerId": provider["id"], "modelId": "m-1" }))
            .collect();
        let snapshot = serde_json::from_value(json!({
            "aliases": [{ "alias": "m", "entries": entries }],
            "providers": providers,
            "generatedAtMs": 1,
        }))
        .unwrap();
        let brain = Brain::default();
        let gateway = fixture::gateway_with(Arc::new(brain.clone()), false, false, Some(snapshot));
        gateway.state.runs.switches.write().passthrough_ledger_enabled = true;
        {
            let mut config = gateway.state.config.write();
            config.retry_backoff_base_ms = 0;
            config.retry_backoff_max_ms = 0;
            config.privacy_mode = crate::types::GatewayPrivacyMode::Off;
        }
        Setup { app: gateway.app, state: gateway.state, brain }
    }

    fn provider(id: &str, protocol: &str, upstream: &Upstream) -> Value {
        json!({
            "id": id, "protocol": protocol, "enabled": true, "deploymentId": id,
            "baseUrl": format!("http://{}/v1", upstream.address),
            "apiKey": format!("sk-{id}"), "models": ["m-1"],
            "modelMetadata": [{ "id": "m-1", "supportsDecisions": true }],
        })
    }

    impl Setup {
        async fn post(&self, path: &str, body: Value) -> Response {
            self.post_as(fixture::SECRET, path, body).await
        }

        async fn post_as(&self, secret: &str, path: &str, body: Value) -> Response {
            let answer = fixture::send(
                &self.app,
                fixture::request("POST", path, Some(secret), Some(body)),
            );
            tokio::time::timeout(Duration::from_secs(5), answer)
                .await
                .unwrap_or_else(|_| panic!("{path} is never answered"))
        }

        /// The ticket of one organization member.
        fn member_ticket(&self, user: &str) -> MintedTicket {
            self.state
                .tickets
                .person_mint_owned(
                    serde_json::from_value(json!({
                        "sessionId": format!("session-{user}"),
                        "executionFingerprint": format!("fp-{user}"),
                        "candidates": self.state.snapshot.read().as_ref().unwrap().providers.iter()
                            .map(|provider| json!({ "deploymentId": provider.id, "modelId": "m-1" }))
                            .collect::<Vec<_>>(),
                        "modelBindings": { "m": "m-1" },
                        "credentialAffinity": "per-request",
                        "routePolicy": "gateway-required",
                        "operations": ["chat", "responses"],
                    }))
                    .unwrap(),
                    self.state.snapshot.read().as_ref(),
                    chrono::Utc::now().timestamp_millis(),
                    Some("owner".into()),
                    Some(MemberBinding { org_id: "org".into(), user_id: user.into() }),
                )
                .unwrap()
        }

        /// `(spent, reserved)` tokens of one member this month.
        fn member_usage(&self, user: &str) -> (u64, u64) {
            let month = crate::org_usage::month_at(chrono::Utc::now().timestamp_millis());
            let report = self.state.tickets.org_member_usage_get("org", &month, &[]).unwrap();
            let row = report["members"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["userId"] == user)
                .cloned()
                .unwrap_or_default();
            (
                row["spentTokens"].as_u64().unwrap_or(0),
                row["reservedTokens"].as_u64().unwrap_or(0),
            )
        }

        async fn take_slot(&self, provider: usize, cap: u32) -> Result<Slot, ()> {
            let snapshot = self.state.snapshot.read().clone().unwrap();
            let key = up_gate_key(&Candidate::new(&snapshot.providers[provider], "m-1"));
            self.state.concurrency.acquire(&key, cap, Duration::ZERO).await
        }

        fn busy(&self) -> bool {
            self.state.in_flight.snapshot().values().any(|count| *count > 0)
        }
    }

    async fn text_of(response: Response) -> Result<String, axum::Error> {
        let body = axum::body::to_bytes(response.into_body(), 1 << 20);
        tokio::time::timeout(Duration::from_secs(5), body)
            .await
            .expect("the body ends")
            .map(|bytes| String::from_utf8(bytes.to_vec()).unwrap())
    }

    fn chat(stream: bool) -> Value {
        json!({ "model": "m", "max_tokens": 16, "stream": stream,
            "messages": [{ "role": "user", "content": "hi" }] })
    }

    fn responses(stream: bool) -> Value {
        json!({ "model": "m", "input": "hi", "stream": stream })
    }

    fn chat_answer(usage: Option<Value>) -> Value {
        let mut answer = json!({ "id": "c", "object": "chat.completion", "model": "m-1", "choices": [
            { "index": 0, "message": { "role": "assistant", "content": "ok" }, "finish_reason": "stop" },
        ] });
        if let Some(usage) = usage {
            answer["usage"] = usage;
        }
        answer
    }

    fn frames(events: &[Value]) -> Vec<String> {
        events
            .iter()
            .map(|event| match event["type"].as_str() {
                Some(kind) => format!("event: {kind}\ndata: {event}\n\n"),
                None => format!("data: {event}\n\n"),
            })
            .collect()
    }

    fn chat_delta(text: &str) -> Value {
        json!({ "id": "c", "object": "chat.completion.chunk", "model": "m-1",
            "choices": [{ "index": 0, "delta": { "content": text }, "finish_reason": null }] })
    }

    fn chat_stream(usage: Option<Value>) -> Act {
        let mut events = vec![
            chat_delta("ok"),
            json!({ "id": "c", "model": "m-1", "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }] }),
        ];
        if let Some(usage) = usage {
            events.push(json!({ "id": "c", "model": "m-1", "choices": [], "usage": usage }));
        }
        let mut frames = frames(&events);
        frames.push("data: [DONE]\n\n".into());
        Act::Sse(frames)
    }

    #[tokio::test]
    async fn a_refusal_whose_body_never_ends_costs_its_text_and_not_its_slots() {
        let cases = [
            ("/v1/chat/completions", "openai", chat(true)),
            ("/v1/chat/completions", "openai", chat(false)),
            ("/v1/messages", "openai", chat(true)),
            ("/v1/responses", "responses", responses(true)),
        ];
        let all = cases.into_iter().map(|(path, protocol, body)| async move {
            let stalls =
                Upstream::start(vec![Act::Open(503, "application/json", "{\"error\":{")]).await;
            let works = Upstream::start(vec![match body["stream"] == true {
                true => chat_stream(None),
                false => Act::Answer(200, vec![], chat_answer(None)),
            }])
            .await;
            let gateway = gateway(json!([
                provider("stalls", protocol, &stalls),
                provider("works", "openai", &works),
            ]));
            {
                let mut config = gateway.state.config.write();
                config.request_timeout_secs = 1;
                config.stream_header_timeout_secs = Some(1);
                config.max_concurrent_per_upstream_key = 1;
            }
            let response = gateway.post(path, body.clone()).await;
            assert_eq!(response.status(), StatusCode::OK, "{path}");
            assert!(gateway.take_slot(0, 1).await.is_ok(), "{path}");
            assert!(text_of(response).await.unwrap().contains("ok"), "{path}");
            assert_eq!((stalls.hits(), works.hits()), (1, 1), "{path}");
            let settled = gateway.brain.settled().await;
            assert_eq!(settled[0]["outcome"], "failed", "{path}");
            assert_eq!(settled[1]["outcome"], "succeeded", "{path}");

            // Alone, it is still the upstream's own status.
            gateway.state.snapshot.write().as_mut().unwrap().providers.truncate(1);
            let response = gateway.post(path, body).await;
            assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE, "{path}");
            assert_eq!(response.headers()["request-id"], "req_open", "{path}");
        });
        futures_util::future::join_all(all).await;
    }

    /// Everything a caller can do to a request with a member's tokens on hold.
    #[tokio::test]
    async fn an_abandoned_request_ends_its_hold_once_and_pays_only_for_what_was_sent() {
        struct Case {
            name: &'static str,
            act: Act,
            stream: bool,
            /// The slot that is taken, so that the request has to wait for it.
            queue: Option<&'static str>,
            charged: bool,
        }
        let case = |name, act, stream, queue, charged| Case { name, act, stream, queue, charged };
        let cases = [
            case("queued for the caller's slot", Act::Hang, false, Some("caller"), false),
            case("queued for an upstream slot", Act::Hang, false, Some("upstream"), false),
            case("sent, no answer yet", Act::Hang, false, None, true),
            case("sent, no stream yet", Act::Hang, true, None, true),
            case(
                "reading the answer",
                Act::Open(200, "application/json", "{\"choices\":["),
                false,
                None,
                true,
            ),
            case(
                "reading a refusal",
                Act::Open(400, "application/json", "{\"error\":{"),
                true,
                None,
                false,
            ),
        ];
        let all = cases.into_iter().map(|case| async move {
            let upstream = Upstream::start(vec![case.act]).await;
            let gateway = gateway(json!([provider("up", "openai", &upstream)]));
            {
                let mut config = gateway.state.config.write();
                config.max_concurrent_per_key = 1;
                config.max_concurrent_per_upstream_key = 1;
            }
            let _taken = match case.queue {
                Some("caller") => Some(
                    gateway.state.concurrency.acquire("gw:member:org:ada", 1, Duration::ZERO).await.unwrap(),
                ),
                Some(_) => Some(gateway.take_slot(0, 1).await.unwrap()),
                None => None,
            };
            let ticket = gateway.member_ticket("ada");
            let request = fixture::request(
                "POST",
                "/v1/messages",
                Some(&ticket.secret),
                Some(chat(case.stream)),
            );
            let running = tokio::spawn(fixture_send(gateway.app.clone(), request));
            until(case.name, || {
                !gateway.state.tickets.open_reservations().is_empty()
                    && (case.queue.is_some() || upstream.hits() == 1)
            })
            .await;
            tokio::time::sleep(Duration::from_millis(50)).await;
            let held = gateway.member_usage("ada").1;
            assert!(held > 0, "{}", case.name);
            running.abort();
            let _ = running.await;
            until(case.name, || gateway.state.tickets.open_reservations().is_empty()).await;
            let charged = if case.charged { held } else { 0 };
            assert_eq!(gateway.member_usage("ada"), (charged, 0), "{}", case.name);
            // The month does not change again when the ticket is swept.
            gateway.state.tickets.sweep_expired(i64::MAX);
            assert_eq!(gateway.member_usage("ada"), (charged, 0), "{}", case.name);
            let settled = gateway.brain.settled().await;
            assert_eq!(settled.len(), usize::from(case.queue.is_none()), "{}", case.name);
            if let Some(settled) = settled.first() {
                let outcome = if case.charged { "unknown" } else { "failed" };
                assert_eq!(settled["outcome"], outcome, "{}", case.name);
            }
            assert!(!gateway.busy(), "{}", case.name);
        });
        futures_util::future::join_all(all).await;
    }

    async fn fixture_send(app: Router, request: axum::http::Request<Body>) -> Response {
        fixture::send(&app, request).await
    }

    #[tokio::test]
    async fn leaving_a_stream_settles_the_hold_as_unknown_use() {
        let start = Box::leak(frames(&[chat_delta("first")]).concat().into_boxed_str());
        for path in ["/v1/chat/completions", "/v1/messages", "/v1/responses"] {
            let upstream = Upstream::start(vec![Act::Open(200, "text/event-stream", start)]).await;
            let gateway = gateway(json!([provider("up", "openai", &upstream)]));
            let ticket = gateway.member_ticket("ada");
            let body = if path == "/v1/responses" { responses(true) } else { chat(true) };
            let response = gateway.post_as(&ticket.secret, path, body).await;
            assert_eq!(response.status(), StatusCode::OK, "{path}");
            let mut stream = response.into_body().into_data_stream();
            stream.next().await.unwrap().unwrap();
            let held = gateway.member_usage("ada").1;
            assert!(held > 0, "{path}");
            drop(stream);
            until(path, || gateway.state.tickets.open_reservations().is_empty() && !gateway.busy()).await;
            assert_eq!(gateway.member_usage("ada"), (held, 0), "{path}");
            assert_eq!(gateway.brain.settled().await[0]["outcome"], "unknown", "{path}");
        }
    }

    /// The same upstream answer, billed to a client of its own protocol and to
    /// one it is translated for.
    #[tokio::test]
    async fn translated_usage_is_settled_like_usage_that_is_passed_through() {
        fn anthropic_answer(usage: Option<Value>) -> Value {
            let mut answer = json!({ "id": "a", "type": "message", "role": "assistant", "model": "m-1",
                "content": [{ "type": "text", "text": "ok" }], "stop_reason": "end_turn" });
            if let Some(usage) = usage {
                answer["usage"] = usage;
            }
            answer
        }
        fn anthropic_stream(start: Option<Value>, end: Option<Value>, whole: bool) -> Act {
            let mut head = json!({ "type": "message_start", "message": { "id": "a", "type": "message",
                "role": "assistant", "model": "m-1", "content": [] } });
            if let Some(usage) = start {
                head["message"]["usage"] = usage;
            }
            let mut events = vec![
                head,
                json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "text", "text": "" } }),
                json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": "ok" } }),
            ];
            if whole {
                let mut stop = json!({ "type": "message_delta", "delta": { "stop_reason": "end_turn" } });
                if let Some(usage) = end {
                    stop["usage"] = usage;
                }
                events.extend([
                    json!({ "type": "content_block_stop", "index": 0 }),
                    stop,
                    json!({ "type": "message_stop" }),
                ]);
            }
            Act::Sse(frames(&events))
        }
        fn responses_answer(usage: Option<Value>) -> Value {
            let mut answer = json!({ "id": "r", "object": "response", "created_at": 1, "model": "m-1",
                "status": "completed", "output": [{ "type": "message", "id": "msg", "role": "assistant",
                    "status": "completed", "content": [{ "type": "output_text", "text": "ok", "annotations": [] }] }] });
            if let Some(usage) = usage {
                answer["usage"] = usage;
            }
            answer
        }
        fn responses_stream(usage: Option<Value>, whole: bool) -> Act {
            let mut events = vec![
                json!({ "type": "response.created", "response": { "id": "r", "object": "response",
                    "created_at": 1, "model": "m-1", "status": "in_progress", "output": [] } }),
                json!({ "type": "response.output_text.delta", "item_id": "msg", "output_index": 0,
                    "content_index": 0, "delta": "ok" }),
            ];
            if whole {
                events.push(json!({ "type": "response.completed", "response": responses_answer(usage) }));
            }
            Act::Sse(frames(&events))
        }

        let answer = |body| Act::Answer(200, vec![], body);
        let tokens = |input: Option<u64>, output: Option<u64>| {
            let mut usage = serde_json::Map::new();
            for (name, count) in [("inputTokens", input), ("outputTokens", output)] {
                if let Some(count) = count {
                    usage.insert(name.into(), json!(count));
                }
            }
            if usage.is_empty() { Value::Null } else { Value::Object(usage) }
        };
        let none = tokens(None, None);
        let input = tokens(Some(5), None);
        let zero = tokens(Some(0), Some(0));
        let openai = |usage: Value| Some(usage);
        let cases = [
            ("openai", "missing", false, answer(chat_answer(None)), none.clone()),
            ("openai", "input only", false, answer(chat_answer(openai(json!({ "prompt_tokens": 5 })))), input.clone()),
            ("openai", "zero", false, answer(chat_answer(openai(json!({ "prompt_tokens": 0, "completion_tokens": 0 })))), zero.clone()),
            ("openai", "stream missing", true, chat_stream(None), none.clone()),
            ("openai", "stream input only", true, chat_stream(Some(json!({ "prompt_tokens": 5 }))), input.clone()),
            ("openai", "stream zero", true, chat_stream(Some(json!({ "prompt_tokens": 0, "completion_tokens": 0 }))), zero.clone()),
            ("openai", "stream cut", true, Act::Sse(frames(&[chat_delta("ok")])), none.clone()),
            ("anthropic", "missing", false, answer(anthropic_answer(None)), none.clone()),
            ("anthropic", "input only", false, answer(anthropic_answer(Some(json!({ "input_tokens": 5 })))), input.clone()),
            ("anthropic", "zero", false, answer(anthropic_answer(Some(json!({ "input_tokens": 0, "output_tokens": 0 })))), zero.clone()),
            ("anthropic", "stream missing", true, anthropic_stream(None, None, true), none.clone()),
            ("anthropic", "stream input only", true, anthropic_stream(Some(json!({ "input_tokens": 5 })), None, true), input.clone()),
            ("anthropic", "stream zero", true, anthropic_stream(Some(json!({ "input_tokens": 0 })), Some(json!({ "output_tokens": 0 })), true), zero.clone()),
            ("anthropic", "stream cut", true, anthropic_stream(Some(json!({ "input_tokens": 5 })), None, false), input.clone()),
            ("responses", "missing", false, answer(responses_answer(None)), none.clone()),
            ("responses", "input only", false, answer(responses_answer(Some(json!({ "input_tokens": 5 })))), input.clone()),
            ("responses", "zero", false, answer(responses_answer(Some(json!({ "input_tokens": 0, "output_tokens": 0 })))), zero.clone()),
            ("responses", "stream missing", true, responses_stream(None, true), none.clone()),
            ("responses", "stream input only", true, responses_stream(Some(json!({ "input_tokens": 5 })), true), input.clone()),
            ("responses", "stream zero", true, responses_stream(Some(json!({ "input_tokens": 0, "output_tokens": 0 })), true), zero.clone()),
            ("responses", "stream cut", true, responses_stream(None, false), none.clone()),
        ];
        let mut wrong = Vec::new();
        for (protocol, name, stream, act, usage) in cases {
            for (path, body) in [
                ("/v1/chat/completions", chat(stream)),
                ("/v1/messages", chat(stream)),
                ("/v1/responses", responses(stream)),
            ] {
                let upstream = Upstream::start(vec![act.clone()]).await;
                let gateway = gateway(json!([provider("up", protocol, &upstream)]));
                let response = gateway.post(path, body).await;
                assert_eq!(response.status(), StatusCode::OK, "{protocol} {name} {path}");
                let _ = text_of(response).await;
                let settled = gateway.brain.settled().await;
                let outcome = if name == "stream cut" { "unknown" } else { "succeeded" };
                if settled.len() != 1 || settled[0]["usage"] != usage || settled[0]["outcome"] != outcome {
                    wrong.push(format!("{protocol} {name} {path}: {settled:?}"));
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// An account of a pool can speak another protocol than its provider, so
    /// what has to be translated is known only for the account that is tried.
    #[tokio::test]
    async fn a_pool_of_mixed_protocols_translates_for_the_account_it_tries() {
        let upstream = Upstream::start(vec![Act::Answer(200, vec![], chat_answer(None))]).await;
        let native = Upstream::start(vec![Act::Answer(
            200,
            vec![],
            json!({ "id": "a", "type": "message", "role": "assistant", "model": "m-1",
                "content": [{ "type": "text", "text": "native" }], "stop_reason": "end_turn" }),
        )])
        .await;
        let account = |id: &str, protocol: &str, upstream: &Upstream| {
            json!({ "accountId": id, "apiKey": format!("key-{id}"), "protocol": protocol,
                "baseUrl": format!("http://{}/v1", upstream.address), "lastUsedAtMs": 0,
                "windows": [{ "id": "session", "usedPct": 25, "resetAtMs": 4_000_000_000_000_i64 }] })
        };
        let pooled = |accounts: Value| {
            let mut pooled = provider("pool", "anthropic", &native);
            pooled["subscriptionPool"] =
                json!({ "strategy": "allowance-reset", "quotaFreshnessMs": 300_000, "accounts": accounts });
            let gateway = gateway(json!([pooled]));
            gateway.state.config.write().subscription_rotation_provider_ids = vec!["pool".into()];
            gateway
        };
        let document = json!({ "model": "m", "max_tokens": 16, "messages": [{ "role": "user", "content": [
            { "type": "document", "source": { "type": "base64", "media_type": "application/pdf", "data": "JVBERi0=" } },
        ] }] });

        let only_chat = pooled(json!([account("chat", "openai", &upstream)]));
        for stream in [false, true] {
            let response = only_chat.post("/v1/messages", chat(stream)).await;
            assert_eq!(response.status(), StatusCode::OK);
        }
        assert_eq!(upstream.seen.lock().first().unwrap(), "/v1/chat/completions");
        assert_eq!(only_chat.post("/v1/responses", responses(false)).await.status(), StatusCode::OK);

        let hits = upstream.hits();
        let response = only_chat.post("/v1/messages", document.clone()).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert!(text_of(response).await.unwrap().contains("document"));
        assert_eq!(upstream.hits(), hits);

        let mixed = pooled(json!([
            account("chat", "openai", &upstream),
            account("native", "anthropic", &native),
        ]));
        let response = mixed.post("/v1/messages", document).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert!(text_of(response).await.unwrap().contains("native"));
        assert_eq!(upstream.hits(), hits);
    }

    #[tokio::test]
    async fn a_client_that_stops_reading_is_cut_off_and_a_slow_one_is_not() {
        let cases = [
            ("/v1/chat/completions", "openai", chat(true)),
            ("/v1/messages", "openai", chat(true)),
            ("/v1/responses", "openai", responses(true)),
        ];
        let all = cases.into_iter().map(|(path, protocol, body)| async move {
            let mut events = vec![chat_delta("word"); 120];
            events.push(json!({ "id": "c", "model": "m-1",
                "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }] }));
            let mut frames = frames(&events);
            frames.push("data: [DONE]\n\n".into());
            let upstream = Upstream::start(vec![Act::Sse(frames)]).await;
            let gateway = gateway(json!([provider("up", protocol, &upstream)]));
            {
                let mut config = gateway.state.config.write();
                config.stream_idle_timeout_secs = 1;
                config.max_concurrent_per_key = 1;
                config.max_concurrent_per_upstream_key = 1;
            }
            let ticket = gateway.member_ticket("ada");

            // Takes longer than the limit altogether, and never that long at once.
            let response = gateway.post_as(&ticket.secret, path, body.clone()).await;
            let mut stream = response.into_body().into_data_stream();
            let started = Instant::now();
            let mut words = 0;
            while let Some(chunk) = stream.next().await {
                words += String::from_utf8_lossy(&chunk.unwrap()).matches("word").count();
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
            assert!(started.elapsed() > Duration::from_secs(1), "{path}");
            assert!(words >= 120, "{path}: {words}");
            until(path, || !gateway.busy()).await;
            assert_eq!(gateway.brain.settled().await[0]["outcome"], "succeeded", "{path}");

            let response = gateway.post_as(&ticket.secret, path, body).await;
            let started = Instant::now();
            until(path, || !gateway.busy()).await;
            assert!(started.elapsed() > Duration::from_millis(900), "{path}");
            assert!(gateway.take_slot(0, 1).await.is_ok(), "{path}");
            assert!(
                gateway.state.concurrency.acquire("gw:member:org:ada", 1, Duration::ZERO).await.is_ok(),
                "{path}"
            );
            assert!(gateway.state.tickets.open_reservations().is_empty(), "{path}");
            let settled = gateway.brain.settled().await;
            assert_eq!((settled.len(), &settled[1]["outcome"]), (2, &json!("unknown")), "{path}");
            // Reading on shows a broken answer, not a short one.
            assert!(text_of(response).await.is_err(), "{path}");
        });
        futures_util::future::join_all(all).await;
    }

    #[tokio::test]
    async fn a_video_download_ends_when_its_client_or_its_refusal_stalls() {
        let upstream = Upstream::start(vec![
            Act::Answer(200, vec![], json!({ "id": "job", "status": "completed" })),
            Act::Sse(vec!["frame".repeat(100); 200]),
            Act::Open(404, "application/json", "{\"error\":{"),
        ])
        .await;
        let gateway = gateway(json!([provider("up", "openai", &upstream)]));
        {
            let mut config = gateway.state.config.write();
            config.stream_idle_timeout_secs = 1;
            config.max_concurrent_per_upstream_key = 1;
        }
        let video = gateway.post("/v1/videos", json!({ "model": "m", "prompt": "a cat" })).await;
        let id = fixture::json_of(video).await["id"].as_str().unwrap().to_string();
        let download = || {
            fixture::request("GET", &format!("/v1/videos/{id}/content"), Some(fixture::SECRET), None)
        };
        let unread = fixture::send(&gateway.app, download()).await;
        assert_eq!(unread.status(), StatusCode::OK);
        assert!(gateway.busy() && gateway.take_slot(0, 1).await.is_err());
        until("the unread download ends", || !gateway.busy()).await;
        assert!(gateway.take_slot(0, 1).await.is_ok());
        assert!(text_of(unread).await.is_err());

        let refused = tokio::time::timeout(
            Duration::from_secs(5),
            fixture::send(&gateway.app, download()),
        )
        .await
        .expect("a refusal is answered");
        assert_eq!(refused.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn one_member_cannot_take_the_slots_of_another() {
        let upstream = Upstream::start(vec![Act::Hang, Act::Answer(200, vec![], chat_answer(None))]).await;
        let gateway = gateway(json!([provider("up", "openai", &upstream)]));
        {
            let mut config = gateway.state.config.write();
            config.max_concurrent_per_key = 1;
            config.concurrency_wait_ms = 50;
        }
        let (ada, grace) = (gateway.member_ticket("ada"), gateway.member_ticket("grace"));
        let request = fixture::request("POST", "/v1/chat/completions", Some(&ada.secret), Some(chat(false)));
        let running = tokio::spawn(fixture_send(gateway.app.clone(), request));
        until("the first request is sent", || upstream.hits() == 1).await;
        let response = gateway.post_as(&grace.secret, "/v1/chat/completions", chat(false)).await;
        assert_eq!(response.status(), StatusCode::OK);
        // A second session does not give the same person a second share.
        let again = gateway.member_ticket("ada");
        let response = gateway.post_as(&again.secret, "/v1/chat/completions", chat(false)).await;
        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        running.abort();
    }

    #[tokio::test]
    async fn full_candidates_share_one_wait_and_are_reported_as_a_lack_of_capacity() {
        let embed = json!({ "model": "m", "input": "hi" });
        let image = json!({ "model": "m", "prompt": "a cat" });
        let decision = json!({ "model": "m", "state": [{ "type": "text", "text": "hi" }],
            "questions": { "greeting": { "type": "noul", "text": "is it a greeting?" } } });
        let cases = [
            ("/v1/chat/completions", chat(false)),
            ("/v1/messages", chat(true)),
            ("/v1/responses", responses(false)),
            ("/v1/embeddings", embed),
            ("/v1/images/generations", image),
            ("/v1/systemone", decision),
        ];
        let all = cases.into_iter().map(|(path, body)| async move {
            let upstream = Upstream::start(vec![Act::Answer(500, vec![], json!({}))]).await;
            let gateway = gateway(json!([
                provider("a", "openai", &upstream),
                provider("b", "openai", &upstream),
                provider("c", "openai", &upstream),
            ]));
            {
                let mut config = gateway.state.config.write();
                config.max_concurrent_per_upstream_key = 1;
                config.concurrency_wait_ms = 300;
            }
            let mut taken = Vec::new();
            for index in 0..3 {
                taken.push(gateway.take_slot(index, 1).await.unwrap());
            }
            let started = Instant::now();
            let response = gateway.post(path, body.clone()).await;
            let waited = started.elapsed();
            assert!(waited >= Duration::from_millis(290), "{path}: {waited:?}");
            assert!(waited < Duration::from_millis(590), "{path}: {waited:?}");
            assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS, "{path}");
            assert_eq!(response.headers()["retry-after"], "1", "{path}");
            assert!(text_of(response).await.unwrap().contains("rate_limit_error"), "{path}");
            assert_eq!(upstream.hits(), 0, "{path}");

            // Once one was called, its failure is the answer.
            taken.pop();
            let response = gateway.post(path, body).await;
            assert!(response.status().is_server_error(), "{path}");
            assert_eq!(upstream.hits(), 1, "{path}");
        });
        futures_util::future::join_all(all).await;
    }

    #[tokio::test]
    async fn a_request_that_waits_to_try_again_holds_no_slot() {
        let refuses = Act::Answer(429, vec![], json!({ "error": { "message": "later" } }));
        let decision = json!({ "model": "m", "state": [{ "type": "text", "text": "hi" }],
            "questions": { "greeting": { "type": "noul", "text": "is it a greeting?" } } });
        let cases = [
            ("/v1/chat/completions", chat(false), chat_answer(None)),
            ("/v1/embeddings", json!({ "model": "m", "input": "hi" }),
                json!({ "object": "list", "data": [], "usage": { "prompt_tokens": 1 } })),
            ("/v1/systemone", decision, json!({ "model": "m-1", "answers": {} })),
            ("/v1/images/generations", json!({ "model": "m", "prompt": "a cat" }), json!({ "data": [] })),
        ];
        let all = cases.into_iter().map(|(path, body, answer)| {
            let refuses = refuses.clone();
            async move {
                let first = Upstream::start(vec![refuses]).await;
                let second = Upstream::start(vec![Act::Answer(200, vec![], answer)]).await;
                let gateway = gateway(json!([
                    provider("first", "openai", &first),
                    provider("second", "openai", &second),
                ]));
                {
                    let mut config = gateway.state.config.write();
                    config.max_concurrent_per_upstream_key = 1;
                    config.retry_backoff_base_ms = 400;
                    config.retry_backoff_max_ms = 400;
                    config.respect_retry_after = false;
                }
                let request = fixture::request("POST", path, Some(fixture::SECRET), Some(body));
                let running = tokio::spawn(fixture_send(gateway.app.clone(), request));
                until(path, || first.hits() == 1).await;
                tokio::time::sleep(Duration::from_millis(150)).await;
                assert_eq!(second.hits(), 0, "{path} is still waiting");
                assert!(!gateway.busy(), "{path}");
                assert!(gateway.take_slot(0, 1).await.is_ok(), "{path}");
                assert_eq!(running.await.unwrap().status(), StatusCode::OK, "{path}");
            }
        });
        futures_util::future::join_all(all).await;
    }

    /// Whatever a refusal goes through on its way out, the client can still see
    /// what happened, why, and when to come back.
    #[tokio::test]
    async fn every_route_keeps_what_an_upstream_refusal_says() {
        const RESET: i64 = 4_000_000_000_000;
        let refusal = Act::Answer(
            429,
            vec![("retry-after", "7"), ("x-should-retry", "false"), ("request-id", "req_up")],
            json!({ "type": "error", "error": { "type": "rate_limit_error", "code": "usage_limit_reached",
                "message": "the plan is used up", "resetAt": RESET } }),
        );
        let gemini = json!({ "contents": [{ "role": "user", "parts": [{ "text": "hi" }] }] });
        let decision = json!({ "model": "m", "state": [{ "type": "text", "text": "hi" }],
            "questions": { "greeting": { "type": "noul", "text": "is it a greeting?" } } });
        let cases = [
            ("/v1/chat/completions", "openai", chat(false)),
            ("/v1/chat/completions", "anthropic", chat(true)),
            ("/v1/messages", "anthropic", chat(false)),
            ("/v1/messages", "openai", chat(true)),
            ("/v1/responses", "responses", responses(false)),
            ("/v1/responses", "openai", responses(true)),
            ("/v1beta/models/m:generateContent", "openai", gemini),
            ("/api/chat", "openai", json!({ "model": "m", "stream": false, "messages": [{ "role": "user", "content": "hi" }] })),
            ("/v1/embeddings", "openai", json!({ "model": "m", "input": "hi" })),
            ("/v1/systemone", "openai", decision),
            ("/v1/images/generations", "openai", json!({ "model": "m", "prompt": "a cat" })),
        ];
        let mut wrong = Vec::new();
        for extensions in [false, true] {
            for (path, protocol, body) in &cases {
                let upstream = Upstream::start(vec![refusal.clone()]).await;
                let gateway = gateway(json!([provider("up", protocol, &upstream)]));
                gateway.state.config.write().middleware_enabled = extensions;
                let response = gateway.post(path, body.clone()).await;
                let status = response.status();
                let headers = response.headers().clone();
                let text = text_of(response).await.unwrap();
                let header = |name: &str| headers.get(name).and_then(|value| value.to_str().ok());
                if status != StatusCode::TOO_MANY_REQUESTS
                    || header("retry-after") != Some("7")
                    || header("x-should-retry") != Some("false")
                    || header("request-id") != Some("req_up")
                    || !text.contains("usage_limit_reached")
                    || !text.contains(&RESET.to_string())
                {
                    wrong.push(format!("{protocol} {path} extensions={extensions}: {status} {headers:?} {text}"));
                }
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// A member's cap can be reached at the door or in a later round. Both read
    /// the same, also once the answer went through the extensions' boundary.
    #[tokio::test]
    async fn a_member_cap_reads_the_same_before_and_after_routing() {
        let door = org_usage_refusal(4_000_000_000_000);
        let routed = ticket_refusal(
            InboundFormat::AnthropicMessages,
            TicketReject::MemberUsageCapReached { reset_at: 4_000_000_000_000 },
            "unused",
        );
        let ctx = ReqCtx { route: "/v1/messages".into(), ..super::super::tests::ctx() };
        let routed = privacy::native_error(&ctx, routed).await;
        assert_eq!(routed.status(), door.status());
        assert_eq!(routed.headers()["x-should-retry"], door.headers()["x-should-retry"]);
        let (door, routed) = (fixture::json_of(door).await, fixture::json_of(routed).await);
        assert_eq!(routed["type"], "error");
        assert_eq!(routed["error"], door["error"]);
    }
}
