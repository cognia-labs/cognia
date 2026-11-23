#[path = "../benches/support/responses.rs"]
mod responses;
#[path = "../benches/support/stats.rs"]
mod stats;

use std::time::Duration;

use responses::{summarize_endpoint, Observation, Outcome, Protocol, ResponseCheck};

fn read(protocol: Protocol, chunks: &[&str]) -> (Outcome, Option<usize>) {
    let mut check = ResponseCheck::new(protocol);
    let mut first_text = None;
    for (index, chunk) in chunks.iter().enumerate() {
        if check.push(chunk.as_bytes()) {
            first_text.get_or_insert(index);
        }
    }
    (check.finish(), first_text)
}

const OPENAI_ROLE: &str =
    "data: {\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\"}}]}\n\n";
const OPENAI_TEXT: &str = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"}}]}\n\n";
const OPENAI_DONE: &str = "data: [DONE]\n\n";

#[test]
fn first_text_is_the_first_body_delta_not_the_first_chunk() {
    // The first chunk only carries the role: protocol metadata, not text.
    assert_eq!(
        read(
            Protocol::OpenAiStream,
            &[OPENAI_ROLE, OPENAI_TEXT, OPENAI_DONE]
        ),
        (Outcome::Completed, Some(1))
    );
    // An event split across chunks is read once it is whole.
    let (head, tail) = OPENAI_TEXT.split_at(20);
    assert_eq!(
        read(Protocol::OpenAiStream, &[head, tail, OPENAI_DONE]),
        (Outcome::Completed, Some(1))
    );
    assert_eq!(
        read(
            Protocol::OpenAiStream,
            &["data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\r\n\r\ndata: [DONE]"]
        ),
        (Outcome::Completed, Some(0))
    );
}

#[test]
fn a_broken_200_stream_is_its_own_outcome() {
    assert_eq!(read(Protocol::OpenAiStream, &[]).0, Outcome::EmptyBody);
    assert_eq!(
        read(Protocol::OpenAiStream, &[OPENAI_ROLE, OPENAI_TEXT]).0,
        Outcome::MissingTerminalEvent
    );
    assert_eq!(
        read(
            Protocol::OpenAiStream,
            &[
                OPENAI_TEXT,
                "data: {\"error\":{\"message\":\"upstream reset\"}}\n\n",
                OPENAI_DONE
            ]
        )
        .0,
        Outcome::StreamError
    );
    assert_eq!(
        read(Protocol::OpenAiStream, &[OPENAI_ROLE, OPENAI_DONE]).0,
        Outcome::InvalidBody
    );
}

#[test]
fn anthropic_streams_end_at_message_stop_and_fail_on_error_events() {
    let start = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{}}\n\n";
    let text = "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"x\"}}\n\n";
    let stop = "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";
    let error =
        "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\"}}\n\n";
    assert_eq!(
        read(Protocol::AnthropicStream, &[start, text, stop]),
        (Outcome::Completed, Some(1))
    );
    assert_eq!(
        read(Protocol::AnthropicStream, &[start, text]).0,
        Outcome::MissingTerminalEvent
    );
    assert_eq!(
        read(Protocol::AnthropicStream, &[start, error, stop]).0,
        Outcome::StreamError
    );
}

#[test]
fn the_check_counts_every_body_byte() {
    let mut check = ResponseCheck::new(Protocol::OpenAiStream);
    check.push(OPENAI_TEXT.as_bytes());
    check.push(OPENAI_DONE.as_bytes());
    assert_eq!(check.bytes(), OPENAI_TEXT.len() + OPENAI_DONE.len());
}

#[test]
fn a_buffered_body_needs_its_message_text() {
    let body = "{\"choices\":[{\"message\":{\"role\":\"assistant\",\"content\":\"ok\"}}]}";
    assert_eq!(
        read(Protocol::OpenAiBuffered, &[body]),
        (Outcome::Completed, None)
    );
    assert_eq!(
        read(Protocol::OpenAiBuffered, &["{\"choices\":[]}"]).0,
        Outcome::InvalidBody
    );
    assert_eq!(
        read(Protocol::OpenAiBuffered, &["not json"]).0,
        Outcome::InvalidBody
    );
    assert_eq!(read(Protocol::OpenAiBuffered, &[]).0, Outcome::EmptyBody);
}

fn observation(outcome: Outcome, status: u16, ms: f64) -> Observation {
    Observation {
        outcome,
        status: Some(status),
        ttfb_ms: Some(ms / 2.0),
        ttft_ms: (outcome == Outcome::Completed).then_some(ms / 2.0),
        completion_ms: ms,
        response_bytes: 100,
    }
}

#[test]
fn only_completed_responses_count_and_a_429_keeps_the_rest_of_the_batch() {
    let batch = [
        observation(Outcome::Completed, 200, 10.0),
        observation(Outcome::Completed, 200, 20.0),
        observation(Outcome::NonSuccessStatus, 429, 1.0),
        observation(Outcome::MissingTerminalEvent, 200, 1.0),
        observation(Outcome::TransportError, 200, 1.0),
    ];
    let report = summarize_endpoint(&batch, Duration::from_secs(1));
    assert_eq!(report.observations, 5);
    assert_eq!(report.completed, 2);
    assert_eq!(report.completed_per_sec, 2.0);
    assert_eq!(
        report.completion.as_ref().map(|value| value.median_ms),
        Some(15.0)
    );
    assert_eq!(report.ttft.as_ref().map(|value| value.p95_ms), Some(10.0));
    let json = serde_json::to_value(&report).unwrap();
    assert_eq!(
        json["outcomes"],
        serde_json::json!({
            "completed": 2,
            "non-success-status": 1,
            "missing-terminal-event": 1,
            "transport-error": 1
        })
    );
    assert_eq!(json["nonSuccessStatuses"], serde_json::json!({ "429": 1 }));
}

#[test]
fn an_endpoint_with_nothing_completed_has_no_distributions() {
    let report = summarize_endpoint(
        &[observation(Outcome::NonSuccessStatus, 503, 1.0)],
        Duration::from_secs(1),
    );
    assert_eq!(report.completed, 0);
    assert_eq!(report.completed_per_sec, 0.0);
    assert!(report.ttft.is_none() && report.ttfb.is_none() && report.completion.is_none());
}

#[test]
fn distribution_uses_observed_median_mad_and_p95() {
    let distribution = stats::summarize_ms(&[1.0, 2.0, 3.0, 4.0, 100.0]);

    assert_eq!(distribution.median_ms, 3.0);
    assert_eq!(distribution.mad_ms, 1.0);
    assert_eq!(distribution.p95_ms, 100.0);
}
