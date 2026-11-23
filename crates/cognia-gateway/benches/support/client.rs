//! One measured request, shared by the closed-loop and the arrival-rate
//! benches.

use std::time::{Duration, Instant};

use serde_json::Value;

use super::gateway_fixture::GATEWAY_SECRET;
use super::responses::{classify_refusal, Observation, Outcome, Protocol, ResponseCheck};

/// A refusal body larger than this is not one of the gateway's.
const REFUSAL_BODY_LIMIT: usize = 16 * 1024;

#[derive(Clone)]
pub struct RequestSpec {
    pub url: String,
    pub body: Value,
    pub gateway_auth: bool,
    pub protocol: Protocol,
}

/// A loopback client with up to `max_idle` pooled connections. The rustls
/// provider is installed first: the gateway installs it when it starts, but a
/// client built before any gateway (a direct-to-stub request) needs it too.
pub fn load_client(max_idle: usize) -> reqwest::Client {
    cognia_net::proxy_config::ensure_crypto_provider();
    reqwest::Client::builder()
        .pool_max_idle_per_host(max_idle)
        .build()
        .expect("build the load client")
}

fn failed(
    started: Instant,
    outcome: Outcome,
    status: Option<u16>,
    ttfb_ms: Option<f64>,
    bytes: usize,
) -> Observation {
    Observation {
        outcome,
        status,
        ttfb_ms,
        ttft_ms: None,
        inter_text_ms: Vec::new(),
        completion_ms: started.elapsed().as_secs_f64() * 1_000.0,
        response_bytes: bytes,
    }
}

/// One request, classified. Never panics: a refused, broken or timed-out
/// response is an outcome, and the run's other results are kept.
pub async fn observe(
    client: &reqwest::Client,
    spec: &RequestSpec,
    timeout: Option<Duration>,
) -> Observation {
    let started = Instant::now();
    match timeout {
        Some(limit) => match tokio::time::timeout(limit, observe_from(client, spec, started)).await
        {
            Ok(observation) => observation,
            Err(_) => failed(started, Outcome::Timeout, None, None, 0),
        },
        None => observe_from(client, spec, started).await,
    }
}

async fn observe_from(
    client: &reqwest::Client,
    spec: &RequestSpec,
    started: Instant,
) -> Observation {
    let elapsed_ms = || started.elapsed().as_secs_f64() * 1_000.0;
    let mut request = client.post(&spec.url).json(&spec.body);
    if spec.gateway_auth {
        request = request.header("x-api-key", GATEWAY_SECRET);
    }
    let mut response = match request.send().await {
        Ok(response) => response,
        Err(_) => return failed(started, Outcome::TransportError, None, None, 0),
    };
    let status = response.status().as_u16();
    if response.status() != reqwest::StatusCode::OK {
        let mut body = Vec::new();
        while let Ok(Some(chunk)) = response.chunk().await {
            body.extend_from_slice(&chunk);
            if body.len() > REFUSAL_BODY_LIMIT {
                break;
            }
        }
        return failed(
            started,
            classify_refusal(status, &body),
            Some(status),
            None,
            body.len(),
        );
    }
    let mut check = ResponseCheck::new(spec.protocol);
    let mut ttfb_ms = None;
    let mut ttft_ms = None;
    let mut inter_text_ms = Vec::new();
    let mut last_text_ms: Option<f64> = None;
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                let now = elapsed_ms();
                ttfb_ms.get_or_insert(now);
                let text_before = check.text_events();
                if check.push(&chunk) {
                    ttft_ms = Some(now);
                }
                if check.text_events() > text_before {
                    if let Some(previous) = last_text_ms {
                        inter_text_ms.push(now - previous);
                    }
                    last_text_ms = Some(now);
                }
            }
            Ok(None) => break,
            Err(_) => {
                return failed(
                    started,
                    Outcome::TransportError,
                    Some(status),
                    ttfb_ms,
                    check.bytes(),
                );
            }
        }
    }
    let completion_ms = elapsed_ms();
    let response_bytes = check.bytes();
    let outcome = check.finish();
    Observation {
        outcome,
        status: Some(status),
        ttfb_ms,
        // A buffered body's text arrives with the whole body.
        ttft_ms: match (outcome, spec.protocol) {
            (Outcome::Completed, Protocol::OpenAiBuffered) => Some(completion_ms),
            _ => ttft_ms,
        },
        inter_text_ms,
        completion_ms,
        response_bytes,
    }
}
