//! A slow OpenAI-compatible upstream timed by a provider profile
//! (ADR-0259 §10).
//!
//! Each request draws its first-token time, its length and every gap between
//! tokens from the profile, and, by the scenario's shares, may be answered
//! with a fault instead: 429 with `Retry-After`, 500, a response cut half
//! way, or one that stalls (a stream after its first text, a buffered body
//! before it) until the run ends. Draws are
//! seeded by the scenario seed and the request's arrival order at the stub,
//! so a run draws the same latencies again.

use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{Json, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;
use futures_util::stream;
use rand::rngs::StdRng;
use rand::{RngExt, SeedableRng};
use serde_json::{json, Value};
use tokio::sync::watch;

use super::load_contract::{ProviderFaults, ProviderProfile};

/// What the stub does with one request.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Answer {
    Normal,
    RateLimit,
    ServerError,
    Cut,
    Stall,
}

/// One request's draws.
#[derive(Clone, Debug, PartialEq)]
pub struct Plan {
    pub answer: Answer,
    pub first_token: Duration,
    pub gaps: Vec<Duration>,
}

impl Plan {
    pub fn tokens(&self) -> usize {
        self.gaps.len() + 1
    }
}

/// The draws for the `request`-th request (0-based) the stub receives.
pub fn plan_request(
    profile: &ProviderProfile,
    faults: &ProviderFaults,
    seed: u32,
    request: u64,
) -> Plan {
    // One generator per request, so concurrent requests cannot reorder each
    // other's draws.
    let mut rng = StdRng::seed_from_u64(
        (u64::from(seed) << 32) ^ request.wrapping_mul(0x9E37_79B9_7F4A_7C15),
    );
    let fault: f64 = rng.random();
    let mut threshold = 0.0;
    let mut answer = Answer::Normal;
    for (share, candidate) in [
        (faults.rate_limit_share, Answer::RateLimit),
        (faults.server_error_share, Answer::ServerError),
        (faults.cut_share, Answer::Cut),
        (faults.stall_share, Answer::Stall),
    ] {
        threshold += share;
        if fault < threshold {
            answer = candidate;
            break;
        }
    }
    let first_token =
        Duration::from_secs_f64(profile.first_token_us.draw(rng.random(), rng.random()) / 1e6);
    let tokens = profile
        .output_tokens
        .draw(rng.random(), rng.random())
        .round()
        .max(1.0) as usize;
    let gaps = (1..tokens)
        .map(|_| {
            Duration::from_secs_f64(profile.inter_token_us.draw(rng.random(), rng.random()) / 1e6)
        })
        .collect();
    Plan {
        answer,
        first_token,
        gaps,
    }
}

#[derive(Clone)]
struct StubState {
    profile: Arc<ProviderProfile>,
    faults: Arc<ProviderFaults>,
    seed: u32,
    requests: Arc<AtomicU64>,
    shutdown: watch::Receiver<bool>,
}

pub struct ProviderStub {
    pub address: SocketAddr,
    requests: Arc<AtomicU64>,
    shutdown: watch::Sender<bool>,
}

impl ProviderStub {
    /// Requests the stub has received.
    pub fn requests(&self) -> u64 {
        self.requests.load(Ordering::SeqCst)
    }

    /// Ends every stalled stream and stops the listener.
    pub fn shutdown(&self) {
        let _ = self.shutdown.send(true);
    }
}

impl Drop for ProviderStub {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub async fn start_provider_stub(
    profile: ProviderProfile,
    faults: ProviderFaults,
    seed: u32,
) -> ProviderStub {
    let (shutdown, shutdown_rx) = watch::channel(false);
    let requests = Arc::new(AtomicU64::new(0));
    let state = StubState {
        profile: Arc::new(profile),
        faults: Arc::new(faults),
        seed,
        requests: Arc::clone(&requests),
        shutdown: shutdown_rx.clone(),
    };
    let app = Router::new()
        .route("/v1/chat/completions", post(chat))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind the provider stub");
    let address = listener.local_addr().expect("provider stub address");
    let mut stop = shutdown_rx;
    tokio::spawn(async move {
        let server = axum::serve(listener, app).with_graceful_shutdown(async move {
            let _ = stop.wait_for(|stopped| *stopped).await;
        });
        if let Err(error) = server.await {
            panic!("provider stub failed: {error}");
        }
    });
    ProviderStub {
        address,
        requests,
        shutdown,
    }
}

fn error_body(kind: &str, message: &str) -> Value {
    json!({ "error": { "message": message, "type": kind } })
}

fn chunk(model: &Value, delta: Value, finish: Option<&str>) -> Bytes {
    let value = json!({
        "id": "chatcmpl-stub",
        "object": "chat.completion.chunk",
        "model": model,
        "choices": [{ "index": 0, "delta": delta, "finish_reason": finish }]
    });
    Bytes::from(format!("data: {value}\n\n"))
}

/// What the stream does next, after its first-token wait.
enum Step {
    Wait(Duration),
    Send(Bytes),
    Fail,
    Stall,
    End,
}

fn stream_steps(plan: &Plan, model: &Value) -> Vec<Step> {
    let mut steps = vec![Step::Wait(plan.first_token)];
    let text = || chunk(model, json!({ "content": "x" }), None);
    let cut_after = plan.tokens().div_ceil(2);
    steps.push(Step::Send(text()));
    if plan.answer == Answer::Stall {
        steps.push(Step::Stall);
        return steps;
    }
    for (index, gap) in plan.gaps.iter().enumerate() {
        if plan.answer == Answer::Cut && index + 1 >= cut_after {
            steps.push(Step::Fail);
            return steps;
        }
        steps.push(Step::Wait(*gap));
        steps.push(Step::Send(text()));
    }
    if plan.answer == Answer::Cut {
        steps.push(Step::Fail);
        return steps;
    }
    steps.push(Step::Send(chunk(model, json!({}), Some("stop"))));
    steps.push(Step::Send(Bytes::from_static(b"data: [DONE]\n\n")));
    steps.push(Step::End);
    steps
}

/// A 200 whose body fails at once: hyper closes the connection.
fn cut_body(content_type: &'static str) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", content_type)
        .body(Body::from_stream(stream::once(async {
            Err::<Bytes, _>(std::io::Error::other("stub cut the body"))
        })))
        .expect("valid cut response")
}

async fn chat(State(state): State<StubState>, Json(body): Json<Value>) -> Response {
    let request = state.requests.fetch_add(1, Ordering::SeqCst);
    let plan = plan_request(&state.profile, &state.faults, state.seed, request);
    match plan.answer {
        Answer::RateLimit => {
            return Response::builder()
                .status(StatusCode::TOO_MANY_REQUESTS)
                .header("content-type", "application/json")
                .header("retry-after", state.faults.retry_after_seconds.to_string())
                .body(Body::from(
                    error_body("rate_limit_error", "stub upstream is rate limited").to_string(),
                ))
                .expect("valid 429");
        }
        Answer::ServerError => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(error_body("server_error", "stub upstream failed")),
            )
                .into_response();
        }
        Answer::Normal | Answer::Cut | Answer::Stall => {}
    }
    let model = body.get("model").cloned().unwrap_or(Value::Null);
    if body.get("stream").and_then(Value::as_bool) != Some(true) {
        let total = plan.first_token + plan.gaps.iter().sum::<Duration>();
        match plan.answer {
            // A buffered body is cut half way through its time, or never
            // comes; either way the connection closes without an answer.
            Answer::Cut => {
                tokio::time::sleep(total / 2).await;
                return cut_body("application/json");
            }
            Answer::Stall => {
                let mut shutdown = state.shutdown.clone();
                let _ = shutdown.wait_for(|stopped| *stopped).await;
                return cut_body("application/json");
            }
            Answer::Normal | Answer::RateLimit | Answer::ServerError => {}
        }
        tokio::time::sleep(total).await;
        return Json(json!({
            "id": "chatcmpl-stub",
            "object": "chat.completion",
            "model": model,
            "choices": [{
                "index": 0,
                "message": { "role": "assistant", "content": "x".repeat(plan.tokens()) },
                "finish_reason": "stop"
            }],
            "usage": {
                "prompt_tokens": 10,
                "completion_tokens": plan.tokens(),
                "total_tokens": plan.tokens() + 10
            }
        }))
        .into_response();
    }
    let steps = stream_steps(&plan, &model);
    let shutdown = state.shutdown.clone();
    let body = stream::unfold(
        (steps.into_iter(), shutdown),
        |(mut steps, mut shutdown)| async move {
            loop {
                match steps.next()? {
                    Step::Wait(duration) => tokio::time::sleep(duration).await,
                    Step::Send(bytes) => return Some((Ok(bytes), (steps, shutdown))),
                    // A body error makes hyper close the connection mid-stream.
                    Step::Fail => {
                        return Some((
                            Err(std::io::Error::other("stub cut the stream")),
                            (steps, shutdown),
                        ))
                    }
                    Step::Stall => {
                        let _ = shutdown.wait_for(|stopped| *stopped).await;
                        return None;
                    }
                    Step::End => return None,
                }
            }
        },
    );
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "text/event-stream")
        .header("cache-control", "no-cache")
        .body(Body::from_stream(body))
        .expect("valid streaming response")
}
