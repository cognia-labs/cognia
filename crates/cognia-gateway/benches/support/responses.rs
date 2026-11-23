//! What one benchmark response was, and what an endpoint's responses add up to.
//!
//! A request used to count toward throughput once it answered HTTP 200 and its
//! body reached EOF, so an empty stream, one cut off before its terminal event,
//! or one carrying an error event all measured as successes, and the first
//! response chunk (often protocol metadata) stood in for the first text. Any
//! other status panicked the batch and lost its results (audit A12, F17).
//!
//! Each response is now classified, the first text is the first parsed body
//! delta, and only completed responses enter throughput and the latency
//! distributions. Shared with `tests/benchmark_contract.rs`, which tests it.

use std::collections::BTreeMap;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

use super::stats::{summarize_ms, Distribution};

/// How one benchmark request ended.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Outcome {
    /// Answered 200 with body text and, for a stream, its terminal event.
    Completed,
    /// Any status but 200; the status itself is counted separately.
    NonSuccessStatus,
    /// 200 with no body at all.
    EmptyBody,
    /// A stream that ended before `[DONE]` / `message_stop`.
    MissingTerminalEvent,
    /// A stream that carried an error event.
    StreamError,
    /// A body that parsed to no text: an unparsable buffered body, or a stream
    /// whose events carried no text delta.
    InvalidBody,
    /// The request or the body read failed.
    TransportError,
    /// The gateway refused it: its per-key concurrency cap was full.
    RejectedCapacity,
    /// The gateway refused it: a request-rate limit (global, per key or per
    /// ticket). An upstream's own 429 relayed by the gateway is a
    /// [`Outcome::NonSuccessStatus`].
    RejectedRateLimit,
    /// Still open when the runner's request timeout ran out.
    Timeout,
}

/// Classifies a non-200 answer by the gateway's own refusal messages
/// (`concurrency_rejected`, the rate-limit `reject`s in `src/server.rs`;
/// `tests/arrival_contract.rs` pins both against a running gateway).
pub fn classify_refusal(status: u16, body: &[u8]) -> Outcome {
    if status == 429 {
        let message = serde_json::from_slice::<Value>(body)
            .ok()
            .and_then(|value| value["error"]["message"].as_str().map(str::to_owned))
            .unwrap_or_default();
        if message.starts_with("concurrency limit reached") {
            return Outcome::RejectedCapacity;
        }
        if message.ends_with("rate limit exceeded") {
            return Outcome::RejectedRateLimit;
        }
    }
    Outcome::NonSuccessStatus
}

/// The response shape an endpoint answers with.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Protocol {
    /// A `chat.completion` JSON body.
    OpenAiBuffered,
    /// `chat.completion.chunk` SSE events ending in `data: [DONE]`.
    OpenAiStream,
    /// Anthropic Messages SSE events ending in `message_stop`.
    AnthropicStream,
}

/// Reads one response body as it arrives and classifies it at the end.
pub struct ResponseCheck {
    protocol: Protocol,
    pending: Vec<u8>,
    bytes: usize,
    text: bool,
    text_events: usize,
    terminal: bool,
    error: bool,
}

impl ResponseCheck {
    pub fn new(protocol: Protocol) -> Self {
        Self {
            protocol,
            pending: Vec::new(),
            bytes: 0,
            text: false,
            text_events: 0,
            terminal: false,
            error: false,
        }
    }

    /// Feed one body chunk. True when it carried the response's first body
    /// text: its arrival is the time to first text. A buffered body's text is
    /// only known once it is whole, at [`Self::finish`].
    pub fn push(&mut self, chunk: &[u8]) -> bool {
        self.bytes += chunk.len();
        self.pending.extend_from_slice(chunk);
        if self.protocol == Protocol::OpenAiBuffered {
            return false;
        }
        let had_text = self.text;
        while let Some(end) = event_end(&self.pending) {
            let event: Vec<u8> = self.pending.drain(..end.0 + end.1).take(end.0).collect();
            self.read_event(&event);
        }
        !had_text && self.text
    }

    /// Bytes received so far.
    pub fn bytes(&self) -> usize {
        self.bytes
    }

    /// Stream events so far that carried body text.
    pub fn text_events(&self) -> usize {
        self.text_events
    }

    pub fn finish(mut self) -> Outcome {
        if self.bytes == 0 {
            return Outcome::EmptyBody;
        }
        if self.protocol == Protocol::OpenAiBuffered {
            return match serde_json::from_slice::<Value>(&self.pending) {
                Ok(body) if body.get("error").is_some() => Outcome::InvalidBody,
                Ok(body) if has_text(&body["choices"], "message", "content") => Outcome::Completed,
                _ => Outcome::InvalidBody,
            };
        }
        // A last event without its trailing blank line still counts.
        let rest = std::mem::take(&mut self.pending);
        if !rest.iter().all(u8::is_ascii_whitespace) {
            self.read_event(&rest);
        }
        if self.error {
            Outcome::StreamError
        } else if !self.terminal {
            Outcome::MissingTerminalEvent
        } else if !self.text {
            Outcome::InvalidBody
        } else {
            Outcome::Completed
        }
    }

    /// Reads one SSE event. Past the terminal event only an error still
    /// counts: a client that reads the stream to its end, as the SDKs do,
    /// raises it, so the answer failed. (A cut upstream on a translated
    /// route arrived as `message_stop` followed by `event: error`.)
    fn read_event(&mut self, raw: &[u8]) {
        let text = String::from_utf8_lossy(raw);
        let mut name = None;
        let mut data = Vec::new();
        for line in text.lines() {
            let line = line.strip_suffix('\r').unwrap_or(line);
            if let Some(value) = line.strip_prefix("event:") {
                name = Some(value.trim().to_string());
            } else if let Some(value) = line.strip_prefix("data:") {
                data.push(value.strip_prefix(' ').unwrap_or(value));
            }
        }
        let data = data.join("\n");
        match self.protocol {
            Protocol::OpenAiBuffered => {}
            Protocol::OpenAiStream => {
                if data.trim() == "[DONE]" {
                    self.terminal = true;
                    return;
                }
                let Ok(value) = serde_json::from_str::<Value>(&data) else {
                    return;
                };
                if value.get("error").is_some() {
                    self.error = true;
                } else if !self.terminal && has_text(&value["choices"], "delta", "content") {
                    self.text = true;
                    self.text_events += 1;
                }
            }
            Protocol::AnthropicStream => {
                let value = serde_json::from_str::<Value>(&data).unwrap_or(Value::Null);
                let kind = name
                    .as_deref()
                    .or_else(|| value.get("type").and_then(Value::as_str))
                    .unwrap_or_default();
                match kind {
                    "message_stop" => self.terminal = true,
                    "error" => self.error = true,
                    "content_block_delta"
                        if !self.terminal
                            && value["delta"]["text"]
                                .as_str()
                                .is_some_and(|text| !text.is_empty()) =>
                    {
                        self.text = true;
                        self.text_events += 1;
                    }
                    _ => {}
                }
            }
        }
    }
}

/// The end of the first complete SSE event: its length and its separator's.
fn event_end(buffer: &[u8]) -> Option<(usize, usize)> {
    let lf = buffer.windows(2).position(|window| window == b"\n\n");
    let crlf = buffer.windows(4).position(|window| window == b"\r\n\r\n");
    match (lf, crlf) {
        (Some(lf), Some(crlf)) if crlf < lf => Some((crlf, 4)),
        (Some(lf), _) => Some((lf, 2)),
        (None, Some(crlf)) => Some((crlf, 4)),
        (None, None) => None,
    }
}

/// Any choice whose `container.field` is a non-empty string.
fn has_text(choices: &Value, container: &str, field: &str) -> bool {
    choices.as_array().is_some_and(|choices| {
        choices.iter().any(|choice| {
            choice[container][field]
                .as_str()
                .is_some_and(|text| !text.is_empty())
        })
    })
}

/// One measured request.
#[derive(Clone, Debug)]
pub struct Observation {
    pub outcome: Outcome,
    /// The HTTP status, when the request got one.
    pub status: Option<u16>,
    /// Time to the first response byte.
    pub ttfb_ms: Option<f64>,
    /// Time to the first parsed body text.
    pub ttft_ms: Option<f64>,
    /// Gaps between consecutive response chunks that carried text.
    pub inter_text_ms: Vec<f64>,
    pub completion_ms: f64,
    pub response_bytes: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointReport {
    /// Distributions over the completed responses only; `None` when none completed.
    pub ttfb: Option<Distribution>,
    pub ttft: Option<Distribution>,
    pub completion: Option<Distribution>,
    /// Completed responses per second of measured wall time.
    pub completed_per_sec: f64,
    /// Response bytes of one completed response.
    pub response_bytes: usize,
    pub observations: usize,
    pub completed: usize,
    pub outcomes: BTreeMap<Outcome, usize>,
    pub non_success_statuses: BTreeMap<u16, usize>,
}

/// An endpoint's observations over `elapsed` of measured wall time.
pub fn summarize_endpoint(observations: &[Observation], elapsed: Duration) -> EndpointReport {
    let completed: Vec<&Observation> = observations
        .iter()
        .filter(|observation| observation.outcome == Outcome::Completed)
        .collect();
    let distribution = |values: Vec<f64>| (!values.is_empty()).then(|| summarize_ms(&values));
    let mut outcomes = BTreeMap::new();
    let mut non_success_statuses = BTreeMap::new();
    for observation in observations {
        *outcomes.entry(observation.outcome).or_insert(0) += 1;
        if observation.outcome == Outcome::NonSuccessStatus {
            if let Some(status) = observation.status {
                *non_success_statuses.entry(status).or_insert(0) += 1;
            }
        }
    }
    let seconds = elapsed.as_secs_f64();
    EndpointReport {
        ttfb: distribution(completed.iter().filter_map(|value| value.ttfb_ms).collect()),
        ttft: distribution(completed.iter().filter_map(|value| value.ttft_ms).collect()),
        completion: distribution(completed.iter().map(|value| value.completion_ms).collect()),
        completed_per_sec: if seconds > 0.0 {
            completed.len() as f64 / seconds
        } else {
            0.0
        },
        response_bytes: completed
            .first()
            .map(|value| value.response_bytes)
            .unwrap_or_default(),
        observations: observations.len(),
        completed: completed.len(),
        outcomes,
        non_success_statuses,
    }
}
