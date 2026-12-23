//! Streaming Server-Sent Events GET — parse a `text/event-stream` body frame
//! by frame and hand each event to a callback as it arrives.
//!
//! Third sibling of [`crate::http_download`] and [`crate::ndjson_stream`]: same
//! "stream the body, report as you go" shape, a third sink. `http_download`
//! writes bytes to a file, `ndjson_stream` reassembles newline-delimited JSON,
//! this one reassembles SSE frames.
//!
//! It exists for the same reason `ndjson_stream` does: the renderer's
//! general-purpose HTTP escape hatch, the `proxy_http_request` Tauri command,
//! returns a fully-buffered body. An SSE stream never completes, so a buffered
//! transport does not merely delay the events — it delivers nothing, ever. The
//! Ops Controller's `/v1/events` endpoint (ADR-0059) is exactly that shape, and
//! a renderer `fetch` cannot reach a user-supplied controller host at all under
//! the desktop CSP, so the native side has to own the whole stream.
//!
//! A browser `EventSource` is not an option even on the web: the controller
//! authenticates with `Authorization: Bearer`, and `EventSource` cannot set
//! request headers.
//!
//! Deliberately *not* a policy layer: allowlists, proxy selection, auth and
//! timeouts belong to the [`reqwest::Client`] the caller passes in.

use crate::line_framer::{LineEnding, LineFramer};

/// One dispatched SSE event.
///
/// Blocks without a `data` field (the `:keep-alive` comment the controller
/// emits every 15s, an `id:` on its own) dispatch nothing, as the standard
/// requires: a caller that treated one as an event would advance its cursor
/// past nothing.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct SseEvent {
    /// The stream cursor: the most recent `id:` seen on this stream. Echoed
    /// back as `Last-Event-ID` on reconnect.
    pub id: Option<String>,
    /// `event:` — the event name. Absent means the default `message` type.
    pub event: Option<String>,
    /// `data:` — every data line of the block, joined with `\n`.
    pub data: String,
    /// `retry:` — the server's reconnect hint, in milliseconds.
    pub retry: Option<u64>,
}

#[derive(Debug, thiserror::Error)]
pub enum SseError {
    #[error("http error: {0}")]
    Http(#[from] reqwest::Error),

    /// `body` is a bounded prefix of the response, see
    /// [`crate::http_download::read_error_body`].
    #[error("server returned {status}: {body}")]
    Status { status: u16, body: String },

    /// One event block outgrew the ceiling. Guards against a peer that never
    /// sends a blank line, which would otherwise grow the buffer without bound.
    #[error("a single SSE frame exceeded the {max}-byte cap")]
    FrameTooLong { max: usize },
}

/// Cap for one event block, complete or not. Operation events are a few
/// hundred bytes; a megabyte without a blank line means the peer is not
/// speaking SSE, and buffering more of it only helps it exhaust our memory.
const MAX_FRAME_BYTES: usize = 1024 * 1024;

/// GET `url` and invoke `on_event` for every SSE event the server sends, as it
/// arrives. Returns the number of events delivered once the stream ends.
///
/// `on_open` runs once, after the server accepted the subscription and before
/// the first event. A rejected subscription never calls it.
///
/// The future resolves only when the server closes the body or the caller drops
/// it — an SSE stream is unbounded by design, so callers run this inside a task
/// they can abort.
///
/// Both callbacks carry a `Send` bound so the returned future stays `Send`,
/// which Tauri's command macro requires of any `async` command body awaiting
/// this.
pub async fn stream_sse_get(
    client: &reqwest::Client,
    url: &str,
    headers: reqwest::header::HeaderMap,
    on_open: &mut (dyn FnMut() + Send),
    on_event: &mut (dyn FnMut(SseEvent) + Send),
) -> Result<u64, SseError> {
    use futures_util::StreamExt as _;

    let response = client
        .get(url)
        .headers(headers)
        .header(reqwest::header::ACCEPT, "text/event-stream")
        .send()
        .await?;

    // Surface the controller's own error body rather than a bare status: it
    // answers with `{"code":"insufficient_scope",…}`, and that code is the
    // whole value of the failure to the renderer.
    let status = response.status();
    if !status.is_success() {
        return Err(SseError::Status {
            status: status.as_u16(),
            body: crate::http_download::read_error_body(response).await,
        });
    }
    on_open();

    let mut parser = SseParser::new();
    let mut delivered: u64 = 0;
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        delivered = delivered.saturating_add(parser.push(&chunk?, on_event)?);
    }
    // An event block the server never finished is discarded, as the standard
    // requires. Delivering it would move the caller's cursor past an event it
    // may only have seen part of; the reconnect replays it whole.
    Ok(delivered)
}

/// The event-stream interpretation of the HTML standard, fed chunk by chunk.
struct SseParser {
    framer: LineFramer,
    /// The next line is the first of the stream and may open with a BOM.
    at_start: bool,
    /// Raw bytes of the current block's finished lines, line endings excluded.
    block_bytes: usize,
    last_event_id: Option<String>,
    event: Option<String>,
    data: Option<String>,
    retry: Option<u64>,
}

impl SseParser {
    fn new() -> Self {
        Self {
            framer: LineFramer::new(LineEnding::Any),
            at_start: true,
            block_bytes: 0,
            last_event_id: None,
            event: None,
            data: None,
            retry: None,
        }
    }

    fn push(
        &mut self,
        chunk: &[u8],
        on_event: &mut (dyn FnMut(SseEvent) + Send),
    ) -> Result<u64, SseError> {
        const TOO_LONG: SseError = SseError::FrameTooLong {
            max: MAX_FRAME_BYTES,
        };
        let mut delivered = 0;
        self.framer.push(chunk);
        while let Some(line) = self.framer.next_line() {
            if self.block_bytes + line.len() > MAX_FRAME_BYTES {
                return Err(TOO_LONG);
            }
            let line = if self.at_start {
                line.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(line)
            } else {
                line
            };
            self.at_start = false;
            if !line.is_empty() {
                self.block_bytes += line.len();
                let line = String::from_utf8_lossy(line).into_owned();
                self.field(&line);
                continue;
            }
            self.block_bytes = 0;
            let (event, retry) = (self.event.take(), self.retry.take());
            if let Some(data) = self.data.take() {
                on_event(SseEvent {
                    id: self.last_event_id.clone(),
                    event,
                    data,
                    retry,
                });
                delivered += 1;
            }
        }
        if self.block_bytes + self.framer.unfinished().len() > MAX_FRAME_BYTES {
            return Err(TOO_LONG);
        }
        Ok(delivered)
    }

    fn field(&mut self, line: &str) {
        // A field name with no colon is a field with an empty value. An empty
        // name is a comment, which matches no field below.
        let (name, value) = line.split_once(':').unwrap_or((line, ""));
        // Exactly one leading space after the colon is part of the framing,
        // not of the value.
        let value = value.strip_prefix(' ').unwrap_or(value);
        match name {
            // The standard drops an id containing NUL; nothing else validates.
            "id" if !value.contains('\0') => self.last_event_id = Some(value.to_owned()),
            "event" => self.event = Some(value.to_owned()),
            "data" => match &mut self.data {
                Some(data) => {
                    data.push('\n');
                    data.push_str(value);
                }
                None => self.data = Some(value.to_owned()),
            },
            "retry" => self.retry = value.parse().ok(),
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_chunks(chunks: &[&[u8]]) -> Result<Vec<SseEvent>, SseError> {
        let mut parser = SseParser::new();
        let mut seen = Vec::new();
        for chunk in chunks {
            parser.push(chunk, &mut |event| seen.push(event))?;
        }
        Ok(seen)
    }

    fn parse(input: &str) -> Vec<SseEvent> {
        parse_chunks(&[input.as_bytes()]).unwrap()
    }

    #[test]
    fn parses_an_operation_frame() {
        let events = parse("id: 42\nevent: operation\ndata: {\"id\":42}\n\n");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].id.as_deref(), Some("42"));
        assert_eq!(events[0].event.as_deref(), Some("operation"));
        assert_eq!(events[0].data, "{\"id\":42}");
    }

    #[test]
    fn joins_data_lines_and_strips_exactly_one_leading_space() {
        assert_eq!(
            parse("data: first\ndata:  second\ndata\n\n")[0].data,
            "first\n second\n"
        );
    }

    #[test]
    fn dispatches_nothing_for_a_block_without_data() {
        // The controller's 15-second keep-alive. Surfacing it would advance a
        // caller's cursor past an event that does not exist.
        assert!(parse(":keep-alive\n\n\n\n").is_empty());
        // An id on its own dispatches nothing, but it is the cursor of the
        // events that follow.
        let events = parse("id: 7\nevent: dropped\n\ndata: x\n\n");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].id.as_deref(), Some("7"));
        assert_eq!(events[0].event, None);
    }

    #[test]
    fn parses_retry_hints_and_ignores_unparsable_ones() {
        assert_eq!(parse("retry: 2500\ndata\n\n")[0].retry, Some(2500));
        assert_eq!(parse("retry: soon\ndata\n\n")[0].retry, None);
    }

    #[test]
    fn every_chunk_boundary_yields_the_same_events() {
        // Multi-byte text, a BOM and a different line ending per block.
        let input =
            "\u{feff}id: 1\ndata: 网络\n\nid: 2\r\ndata: 🚀 état\r\n\r\ndata: c\r\rdata: d\n\r\n";
        let whole = parse(input);
        assert_eq!(
            whole.iter().map(|e| e.data.as_str()).collect::<Vec<_>>(),
            ["网络", "🚀 état", "c", "d"]
        );
        assert_eq!(whole[0].id.as_deref(), Some("1"));
        let bytes = input.as_bytes();
        for split in 0..=bytes.len() {
            assert_eq!(
                parse_chunks(&[&bytes[..split], &bytes[split..]]).unwrap(),
                whole,
                "split at byte {split}"
            );
        }
        let single: Vec<&[u8]> = bytes.chunks(1).collect();
        assert_eq!(parse_chunks(&single).unwrap(), whole);
    }

    #[test]
    fn caps_a_block_before_delivering_it() {
        let block = |payload: usize| format!("data:{}\n\n", "x".repeat(payload));
        let at_limit = MAX_FRAME_BYTES - "data:".len();
        assert_eq!(parse(&block(at_limit)).len(), 1);

        // One byte over, with its terminator in the same chunk and split off.
        let over = block(at_limit + 1);
        for split in [over.len(), over.len() - 2, 100] {
            let mut delivered = 0;
            let mut parser = SseParser::new();
            let mut on_event = |_| delivered += 1;
            let result = parser
                .push(&over.as_bytes()[..split], &mut on_event)
                .and_then(|_| parser.push(&over.as_bytes()[split..], &mut on_event));
            assert!(matches!(result, Err(SseError::FrameTooLong { .. })));
            assert_eq!(delivered, 0);
        }

        // Many small events may add up to more than the cap in one chunk.
        assert_eq!(parse(&block(1000).repeat(1100)).len(), 1100);
        // A block made of many short lines is capped as a whole.
        let lines = format!("{}\n", "data:x\n".repeat(MAX_FRAME_BYTES / 6 + 1));
        assert!(parse_chunks(&[lines.as_bytes()]).is_err());
    }

    #[tokio::test]
    async fn streams_frames_as_they_arrive_and_reports_error_bodies() {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

        // A hand-rolled origin rather than a mock: the point of this test is
        // the chunk-boundary reassembly, and only a real socket produces the
        // split reads that the parser exists to survive.
        async fn respond(listener: &tokio::net::TcpListener, response: &[u8]) {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0_u8; 1024];
            let _ = socket.read(&mut request).await;
            socket.write_all(response).await.unwrap();
            // Half-close instead of dropping: a bare drop with unread bytes in
            // the kernel buffer sends RST on macOS, and reqwest reports that as
            // a decode error rather than end of stream.
            socket.shutdown().await.unwrap();
            let mut drain = Vec::new();
            let _ = socket.read_to_end(&mut drain).await;
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            // A stream cut off inside its third event, which must not be
            // delivered. No Content-Length: end of body
            // is end of connection, which is also how an aborted SSE stream
            // reaches us in production.
            respond(
                &listener,
                concat!(
                    "HTTP/1.1 200 OK\r\n",
                    "Content-Type: text/event-stream\r\n",
                    "Connection: close\r\n\r\n",
                    ":keep-alive\n\n",
                    "id: 1\nevent: operation\ndata: one\n\n",
                    "id: 2\ndata: two\n\n",
                    "id: 3\ndata: unfinished",
                )
                .as_bytes(),
            )
            .await;

            // A rejected subscription whose body carries the controller code,
            // followed by far more text than an error message needs.
            let mut rejected = concat!(
                "HTTP/1.1 403 Forbidden\r\n",
                "Connection: close\r\n\r\n",
                r#"{"code":"insufficient_scope"}"#,
            )
            .as_bytes()
            .to_vec();
            rejected.resize(rejected.len() + 2 * 1024 * 1024, b' ');
            respond(&listener, &rejected).await;
        });

        // This test owns a loopback origin and must not inherit the
        // process-wide fail-closed proxy environment exercised by parallel
        // proxy-policy tests.
        crate::proxy_config::ensure_crypto_provider();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let url = format!("http://{address}/v1/events");
        let mut seen: Vec<SseEvent> = Vec::new();
        let mut opened = 0;
        let delivered = stream_sse_get(
            &client,
            &url,
            reqwest::header::HeaderMap::new(),
            &mut || opened += 1,
            &mut |event| seen.push(event),
        )
        .await
        .unwrap();
        assert_eq!(opened, 1);

        assert_eq!(
            delivered, 2,
            "neither the keep-alive nor the unfinished event counts: {seen:?}"
        );
        assert_eq!(seen[0].id.as_deref(), Some("1"));
        assert_eq!(seen[0].event.as_deref(), Some("operation"));
        assert_eq!(seen[0].data, "one");
        assert_eq!(seen[1].id.as_deref(), Some("2"));
        assert_eq!(seen[1].data, "two");

        let error = stream_sse_get(
            &client,
            &url,
            reqwest::header::HeaderMap::new(),
            &mut || opened += 1,
            &mut |_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(opened, 1, "a rejected subscription never opens");
        match error {
            SseError::Status { status, body } => {
                assert_eq!(status, 403);
                assert!(body.contains("insufficient_scope"));
                assert!(body.len() <= crate::http_download::MAX_ERROR_BODY_BYTES);
            }
            other => panic!("expected a status error, got {other:?}"),
        }
    }
}
