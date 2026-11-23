//! Streaming protocol transcoder — converts upstream SSE chunks into the
//! inbound format's wire events AS THEY ARRIVE (new-api `HandleStreamFormat`
//! analog). A pull state machine: the executor de-frames upstream SSE,
//! feeds each data payload to `push`, writes the returned frames to the
//! client, and calls `finish` when the upstream ends.
//!
//! Directions (same-format pairs bypass the transcoder entirely):
//!   - OpenAiToAnthropic: openai-protocol upstream → Anthropic client
//!     (the Claude-Code-CLI-on-any-provider path)
//!   - AnthropicToOpenAi: anthropic-protocol upstream → OpenAI client
//!
//! The hard part is fragmented tool calls: OpenAI streams `arguments` as
//! string fragments on indexed `tool_calls` deltas; Anthropic streams
//! `input_json_delta.partial_json` on indexed content blocks. Both sides
//! accumulate per-index state here.

use serde_json::{json, Value};

use super::errors::InboundFormat;
use super::ir::{IrStopReason, IrUsage};

/// One outbound SSE frame. Anthropic frames carry an `event:` name; OpenAI
/// frames are data-only (the terminal frame is the literal `[DONE]`).
#[derive(Debug, Clone, PartialEq)]
pub struct SseOut {
    pub event: Option<String>,
    pub data: String,
}

impl SseOut {
    fn json(event: Option<&str>, data: Value) -> Self {
        Self {
            event: event.map(|e| e.to_string()),
            data: data.to_string(),
        }
    }

    pub fn done() -> Self {
        Self {
            event: None,
            data: "[DONE]".to_string(),
        }
    }

    /// Serialize to wire bytes (`event:` line when named, then `data:`).
    pub fn to_frame(&self) -> String {
        match &self.event {
            Some(event) => format!("event: {event}\ndata: {}\n\n", self.data),
            None => format!("data: {}\n\n", self.data),
        }
    }
}

/// The error event that ends a stream in `format` when its upstream broke off
/// (ADR-0090 R2): what each protocol's own SDKs raise on mid-stream.
/// Anthropic names the event `error`; OpenAI Chat and Responses clients raise
/// on a data payload carrying `error`; Gemini sends its error body as data.
pub fn stream_error_event(format: InboundFormat, message: &str) -> SseOut {
    match format {
        InboundFormat::AnthropicMessages => SseOut::json(
            Some("error"),
            json!({ "type": "error", "error": { "type": "api_error", "message": message } }),
        ),
        InboundFormat::Gemini => SseOut::json(
            None,
            json!({ "error": { "code": 502, "status": "UNAVAILABLE", "message": message } }),
        ),
        InboundFormat::OpenAiChat | InboundFormat::OpenAiResponses => SseOut::json(
            None,
            json!({ "error": { "type": "api_error", "message": message } }),
        ),
    }
}

/// What a client and the books are told when an upstream stream closes
/// cleanly before its answer finished: no finish reason and no terminal event.
pub const UPSTREAM_UNFINISHED_REASON: &str = "upstream stream ended without a finish reason";

/// What one upstream payload means for the answer, read in the format it is
/// in. `[DONE]` is not JSON: it is [`PayloadEnding::Answered`] in every
/// format, and the caller sees it before parsing.
#[derive(Debug, Clone, PartialEq)]
pub enum PayloadEnding {
    /// More of the answer may follow.
    Continues,
    /// The answer is finished: its finish reason (an OpenAI choice's
    /// `finish_reason`, Anthropic `message_delta.stop_reason`, a Gemini
    /// candidate's `finishReason`) or the format's terminal event (Anthropic
    /// `message_stop`, Responses `response.completed` / `response.incomplete`).
    /// What may follow it (a usage trailer, `[DONE]`) adds nothing to the
    /// answer, so a break after it lost nothing.
    Answered,
    /// The upstream reported its own failure mid-stream, with its message.
    Failed(String),
}

fn upstream_error_message(error: &Value) -> String {
    error["message"]
        .as_str()
        .or_else(|| error.as_str())
        .filter(|message| !message.is_empty())
        .unwrap_or("upstream stream failed")
        .to_owned()
}

pub fn payload_ending(format: InboundFormat, value: &Value) -> PayloadEnding {
    if let Some(error) = value.get("error").filter(|error| !error.is_null()) {
        return PayloadEnding::Failed(upstream_error_message(error));
    }
    let answered = |yes: bool| {
        if yes {
            PayloadEnding::Answered
        } else {
            PayloadEnding::Continues
        }
    };
    match format {
        InboundFormat::OpenAiChat => answered(value["choices"].as_array().is_some_and(|choices| {
            choices
                .iter()
                .any(|choice| choice["finish_reason"].is_string())
        })),
        InboundFormat::AnthropicMessages => answered(match value["type"].as_str() {
            Some("message_stop") => true,
            Some("message_delta") => value["delta"]["stop_reason"].is_string(),
            _ => false,
        }),
        InboundFormat::OpenAiResponses => match value["type"].as_str() {
            Some("response.completed" | "response.incomplete") => PayloadEnding::Answered,
            Some("response.failed") => {
                PayloadEnding::Failed(upstream_error_message(&value["response"]["error"]))
            }
            // `{"type":"error","code":…,"message":…}`
            Some("error") => PayloadEnding::Failed(upstream_error_message(value)),
            _ => PayloadEnding::Continues,
        },
        // Gemini has no terminal event: the candidate's finish reason is the
        // last of the answer, a usage trailer may follow it.
        InboundFormat::Gemini => {
            answered(value["candidates"].as_array().is_some_and(|candidates| {
                candidates
                    .iter()
                    .any(|candidate| !candidate["finishReason"].is_null())
            }))
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Direction {
    OpenAiToAnthropic,
    AnthropicToOpenAi,
    ResponsesToOpenAi,
    ResponsesToAnthropic,
    GeminiToOpenAi,
    GeminiToAnthropic,
    OpenAiToGemini,
    AnthropicToGemini,
    ResponsesToGemini,
}

/// An OpenAI tool call that began while another tool's Anthropic block was
/// open: held whole until that block closes (review F06).
#[derive(Debug, Default)]
struct PendingTool {
    id: String,
    name: String,
    arguments: String,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum OpenBlock {
    None,
    Text { index: u64 },
    Tool { index: u64 },
    Thinking { index: u64 },
}

pub struct StreamTranscoder {
    direction: Direction,
    /// Model id reported to the client (the one the CLIENT asked for).
    client_model: String,
    started: bool,
    finished: bool,
    open_block: OpenBlock,
    next_block_index: u64,
    /// openai tool_calls index → anthropic content-block index, for every
    /// tool whose block was started: the open one and the closed ones.
    tool_block_index: std::collections::HashMap<u64, u64>,
    /// Anthropic content blocks are sequential, one open at a time, but an
    /// OpenAI turn may stream several tool calls with their arguments
    /// interleaved. The first streams live; a call that begins while it is
    /// open waits here, keyed by its OpenAI index, and is written whole when
    /// that block closes. They used to close the open block at once, and the
    /// first call's later fragments then landed after its
    /// `content_block_stop`.
    pending_tools: std::collections::BTreeMap<u64, PendingTool>,
    /// anthropic content-block index → openai tool_calls index.
    openai_tool_index: std::collections::HashMap<u64, u64>,
    next_openai_tool_index: u64,
    stop_reason: Option<IrStopReason>,
    usage: IrUsage,
    message_id: String,
    gemini_tool_index: u64,
    gemini_tool_parts: std::collections::BTreeMap<u64, Value>,
    /// The upstream sent its own end of a finished answer.
    upstream_answered: bool,
    /// Why the client's stream ended in an error, when it did.
    failure: Option<String>,
}

impl StreamTranscoder {
    pub fn new(
        direction: Direction,
        client_model: impl Into<String>,
        message_id: impl Into<String>,
    ) -> Self {
        Self {
            direction,
            client_model: client_model.into(),
            started: false,
            finished: false,
            open_block: OpenBlock::None,
            next_block_index: 0,
            tool_block_index: std::collections::HashMap::new(),
            pending_tools: Default::default(),
            openai_tool_index: std::collections::HashMap::new(),
            next_openai_tool_index: 0,
            stop_reason: None,
            usage: IrUsage::default(),
            message_id: message_id.into(),
            gemini_tool_index: 0,
            gemini_tool_parts: Default::default(),
            upstream_answered: false,
            failure: None,
        }
    }

    /// Token usage harvested from the stream (for telemetry, post-finish).
    pub fn usage(&self) -> IrUsage {
        self.usage
    }

    /// Whether the inbound stream already has its ending: the trailers of a
    /// finished answer, or an error event.
    pub fn finished(&self) -> bool {
        self.finished
    }

    /// Whether the upstream said its answer is finished: a finish reason or
    /// the format's terminal event ([`PayloadEnding::Answered`]). A
    /// connection that breaks after it lost nothing.
    pub fn upstream_answered(&self) -> bool {
        self.upstream_answered
    }

    /// The upstream's `[DONE]`, which the de-framer hands over unparsed.
    pub fn mark_upstream_answered(&mut self) {
        self.upstream_answered = true;
    }

    /// Why the client's stream ended in an error: the upstream broke off or
    /// reported a failure, or its stream could not be translated. `None` for
    /// a finished answer.
    pub fn failure(&self) -> Option<&str> {
        self.failure.as_deref()
    }

    fn note_failure(&mut self, message: &str) {
        if self.failure.is_none() {
            self.failure = Some(message.to_owned());
        }
    }

    /// The format the upstream speaks.
    fn upstream_format(&self) -> InboundFormat {
        match self.direction {
            Direction::OpenAiToAnthropic | Direction::OpenAiToGemini => InboundFormat::OpenAiChat,
            Direction::AnthropicToOpenAi | Direction::AnthropicToGemini => {
                InboundFormat::AnthropicMessages
            }
            Direction::ResponsesToOpenAi
            | Direction::ResponsesToAnthropic
            | Direction::ResponsesToGemini => InboundFormat::OpenAiResponses,
            Direction::GeminiToOpenAi | Direction::GeminiToAnthropic => InboundFormat::Gemini,
        }
    }

    /// The format the client reads.
    fn client_format(&self) -> InboundFormat {
        match self.direction {
            Direction::OpenAiToAnthropic
            | Direction::ResponsesToAnthropic
            | Direction::GeminiToAnthropic => InboundFormat::AnthropicMessages,
            Direction::AnthropicToOpenAi
            | Direction::ResponsesToOpenAi
            | Direction::GeminiToOpenAi => InboundFormat::OpenAiChat,
            Direction::OpenAiToGemini
            | Direction::AnthropicToGemini
            | Direction::ResponsesToGemini => InboundFormat::Gemini,
        }
    }

    /// The upstream broke off before its own ending: end the inbound stream
    /// with the client format's error instead of the trailers [`Self::finish`]
    /// writes, which would tell the client the answer was complete (a stop
    /// reason, `message_stop`, `[DONE]`, `response.completed`).
    pub fn fail(&mut self, message: &str) -> Vec<SseOut> {
        if self.finished {
            return Vec::new();
        }
        self.finished = true;
        self.note_failure(message);
        vec![stream_error_event(self.client_format(), message)]
    }

    /// Feed one upstream data payload (already de-framed, JSON-parsed).
    pub fn push(&mut self, data: &Value) -> Vec<SseOut> {
        if self.finished {
            return Vec::new();
        }
        // An upstream's own mid-stream error (Anthropic `event: error`, an
        // OpenAI `{"error":…}` chunk, Responses `response.failed`) used to be
        // dropped by the Anthropic and OpenAI readers, and the stream then
        // closed as a finished answer.
        match payload_ending(self.upstream_format(), data) {
            PayloadEnding::Failed(message) => return self.fail(&message),
            PayloadEnding::Answered => self.upstream_answered = true,
            PayloadEnding::Continues => {}
        }
        match self.direction {
            Direction::OpenAiToAnthropic => self.push_openai_chunk(data),
            Direction::AnthropicToOpenAi => self.push_anthropic_event(data),
            Direction::ResponsesToOpenAi
            | Direction::ResponsesToAnthropic
            | Direction::ResponsesToGemini => self.push_responses_event(data),
            Direction::GeminiToOpenAi | Direction::GeminiToAnthropic => self.push_gemini(data),
            Direction::OpenAiToGemini => self.push_chat_to_gemini(data),
            Direction::AnthropicToGemini => {
                let chat = self.push_anthropic_event(data);
                let mut out = Vec::new();
                for frame in chat {
                    if let Ok(chunk) = serde_json::from_str(&frame.data) {
                        out.extend(self.push_chat_to_gemini(&chunk));
                    }
                }
                out
            }
        }
    }

    /// Upstream ended — emit the trailing frames for the inbound format.
    ///
    /// The trailers of a finished answer need the upstream to have said it
    /// finished. An upstream that closed cleanly without a finish reason or
    /// terminal event cut its answer short as surely as a broken connection
    /// (review F05): those trailers used to default the stop reason to
    /// `stop` and pass half an answer off as a whole one. The Gemini
    /// directions already refused this; every direction now does.
    pub fn finish(&mut self) -> Vec<SseOut> {
        if self.finished {
            return Vec::new();
        }
        if self.stop_reason.is_none() && !self.upstream_answered {
            return self.fail(UPSTREAM_UNFINISHED_REASON);
        }
        if matches!(
            self.direction,
            Direction::OpenAiToGemini | Direction::AnthropicToGemini | Direction::ResponsesToGemini
        ) {
            let mut out = self.flush_gemini_tools();
            if self.finished {
                return out;
            }
            out.push(SseOut::json(None, json!({"responseId":self.message_id,"modelVersion":self.client_model,
                "candidates":[{"index":0,"content":{"role":"model","parts":[]},"finishReason":match self.stop_reason {Some(IrStopReason::MaxTokens)=>"MAX_TOKENS",Some(IrStopReason::Other)=>"OTHER",_=>"STOP"}}],
                "usageMetadata":{"promptTokenCount":self.usage.input_tokens,"candidatesTokenCount":self.usage.output_tokens,"cachedContentTokenCount":self.usage.cache_read_tokens,"totalTokenCount":self.usage.input_tokens.saturating_add(self.usage.output_tokens)}})));
            self.finished = true;
            return out;
        }
        self.finished = true;
        let mut out = Vec::new();
        match self.direction {
            Direction::OpenAiToAnthropic
            | Direction::ResponsesToAnthropic
            | Direction::GeminiToAnthropic => {
                self.ensure_started_anthropic(&mut out);
                self.close_open_block(&mut out);
                let stop = self.stop_reason.unwrap_or(IrStopReason::Stop);
                out.push(SseOut::json(
                    Some("message_delta"),
                    json!({
                        "type": "message_delta",
                        "delta": { "stop_reason": stop.to_anthropic(), "stop_sequence": null },
                        "usage": { "output_tokens": self.usage.output_tokens },
                    }),
                ));
                out.push(SseOut::json(
                    Some("message_stop"),
                    json!({ "type": "message_stop" }),
                ));
            }
            Direction::AnthropicToOpenAi
            | Direction::ResponsesToOpenAi
            | Direction::GeminiToOpenAi => {
                let stop = self.stop_reason.unwrap_or(IrStopReason::Stop);
                out.push(SseOut::json(
                    None,
                    json!({
                        "id": self.message_id,
                        "object": "chat.completion.chunk",
                        "model": self.client_model,
                        "choices": [{ "index": 0, "delta": {}, "finish_reason": stop.to_openai() }],
                        "usage": {
                            "prompt_tokens": self.usage.input_tokens,
                            "completion_tokens": self.usage.output_tokens,
                            "total_tokens": self.usage.input_tokens + self.usage.output_tokens,
                            "prompt_tokens_details":{"cached_tokens":self.usage.cache_read_tokens},
                        }
                    }),
                ));
                out.push(SseOut::done());
            }
            _ => unreachable!("Gemini destination handled before legacy trailers"),
        }
        out
    }

    fn gemini_error(message: &str) -> SseOut {
        SseOut::json(
            None,
            json!({"error":{"code":502,"status":"UNKNOWN","message":message}}),
        )
    }

    fn push_gemini(&mut self, data: &Value) -> Vec<SseOut> {
        if data.get("usageMetadata").is_some() || data.get("usage_metadata").is_some() {
            self.usage = super::gemini::usage(data);
        }
        let chunks = match super::gemini::chat_chunks(
            data,
            &self.client_model,
            &self.message_id,
            &mut self.gemini_tool_index,
        ) {
            Ok(chunks) => chunks,
            Err(error) => return self.fail(&error.reason),
        };
        let mut out = Vec::new();
        for mut chunk in chunks {
            if let Some(reason) = chunk["choices"][0]["finish_reason"].as_str() {
                self.stop_reason = Some(IrStopReason::from_openai(reason));
                // Gemini may send a separate usage trailer after its terminal
                // candidate; wait for EOF before closing the destination.
                chunk["choices"][0]["finish_reason"] = Value::Null;
            }
            match self.direction {
                Direction::GeminiToAnthropic => out.extend(self.push_openai_chunk(&chunk)),
                _ => out.push(SseOut::json(None, chunk)),
            }
        }
        out
    }

    fn push_chat_to_gemini(&mut self, chunk: &Value) -> Vec<SseOut> {
        if let Some(value) = chunk["usage"]["prompt_tokens"].as_u64() {
            self.usage.input_tokens = value;
        }
        if let Some(value) = chunk["usage"]["completion_tokens"].as_u64() {
            self.usage.output_tokens = value;
        }
        if let Some(value) = chunk["usage"]["prompt_tokens_details"]["cached_tokens"].as_u64() {
            self.usage.cache_read_tokens = value;
        }
        let Some(choice) = chunk["choices"].as_array().and_then(|items| items.first()) else {
            return Vec::new();
        };
        if let Some(reason) = choice["finish_reason"].as_str() {
            self.stop_reason = Some(IrStopReason::from_openai(reason));
        }
        let mut parts = Vec::new();
        let delta = &choice["delta"];
        if let Some(text) = delta["reasoning_content"]
            .as_str()
            .or_else(|| delta["reasoning"].as_str())
        {
            if !text.is_empty() {
                parts.push(json!({"text":text,"thought":true}));
            }
        }
        if let Some(text) = delta["content"].as_str() {
            if !text.is_empty() {
                parts.push(json!({"text":text}));
            }
        }
        for call in delta["tool_calls"].as_array().into_iter().flatten() {
            let index = call["index"].as_u64().unwrap_or(0);
            let state = self
                .gemini_tool_parts
                .entry(index)
                .or_insert_with(|| json!({"id":"","name":"","arguments":""}));
            if let Some(id) = call["id"].as_str() {
                state["id"] = json!(id);
            }
            if let Some(name) = call["function"]["name"].as_str() {
                state["name"] = json!(name);
            }
            if let Some(fragment) = call["function"]["arguments"].as_str() {
                let mut args = state["arguments"].as_str().unwrap_or("").to_owned();
                args.push_str(fragment);
                state["arguments"] = json!(args);
            }
        }
        let mut out = if parts.is_empty() {
            Vec::new()
        } else {
            vec![SseOut::json(
                None,
                json!({"responseId":self.message_id,"modelVersion":self.client_model,"candidates":[{"index":0,"content":{"role":"model","parts":parts}}]}),
            )]
        };
        if choice["finish_reason"].is_string() {
            out.extend(self.flush_gemini_tools());
        }
        out
    }

    fn flush_gemini_tools(&mut self) -> Vec<SseOut> {
        if self.gemini_tool_parts.is_empty() {
            return Vec::new();
        }
        let mut parts = Vec::new();
        for (_, state) in std::mem::take(&mut self.gemini_tool_parts) {
            let args = state["arguments"]
                .as_str()
                .filter(|value| !value.is_empty())
                .unwrap_or("{}");
            let Ok(args) = serde_json::from_str::<Value>(args) else {
                self.finished = true;
                self.note_failure("upstream function arguments are not valid JSON");
                return vec![Self::gemini_error(
                    "upstream function arguments are not valid JSON",
                )];
            };
            if !args.is_object() || state["name"].as_str().is_none_or(|name| name.is_empty()) {
                self.finished = true;
                self.note_failure("upstream function call requires a name and object arguments");
                return vec![Self::gemini_error(
                    "upstream function call requires a name and object arguments",
                )];
            }
            parts.push(json!({"functionCall":{"id":state["id"],"name":state["name"],"args":args}}));
        }
        vec![SseOut::json(
            None,
            json!({"responseId":self.message_id,"modelVersion":self.client_model,"candidates":[{"index":0,"content":{"role":"model","parts":parts}}]}),
        )]
    }

    fn push_responses_event(&mut self, data: &Value) -> Vec<SseOut> {
        if self.finished {
            return Vec::new();
        }
        let mut delta = json!({});
        let mut stop: Option<&str> = None;
        match data["type"].as_str().unwrap_or("") {
            "response.output_text.delta" => delta["content"] = data["delta"].clone(),
            "response.reasoning_summary_text.delta" => {
                delta["reasoning_content"] = data["delta"].clone()
            }
            "response.output_item.added" if data["item"]["type"] == "function_call" => {
                delta["tool_calls"] = json!([{"index":data["output_index"],"id":data["item"]["call_id"],"type":"function","function":{"name":data["item"]["name"],"arguments":""}}]);
            }
            "response.function_call_arguments.delta" => {
                delta["tool_calls"] =
                    json!([{"index":data["output_index"],"function":{"arguments":data["delta"]}}]);
            }
            "response.completed" | "response.incomplete" => {
                self.usage.input_tokens = data["response"]["usage"]["input_tokens"]
                    .as_u64()
                    .unwrap_or(0);
                self.usage.output_tokens = data["response"]["usage"]["output_tokens"]
                    .as_u64()
                    .unwrap_or(0);
                self.usage.cache_read_tokens = data["response"]["usage"]["input_tokens_details"]
                    ["cached_tokens"]
                    .as_u64()
                    .unwrap_or(0);
                stop = Some(if data["type"] == "response.incomplete" {
                    "length"
                } else if data["response"]["output"]
                    .as_array()
                    .is_some_and(|items| items.iter().any(|item| item["type"] == "function_call"))
                {
                    "tool_calls"
                } else {
                    "stop"
                });
                self.stop_reason = stop.map(IrStopReason::from_openai);
            }
            _ => return Vec::new(),
        }
        let chat = json!({"id":self.message_id,"object":"chat.completion.chunk","model":self.client_model,
            "choices":[{"index":0,"delta":delta,"finish_reason":stop}],
            "usage":{"prompt_tokens":self.usage.input_tokens,"completion_tokens":self.usage.output_tokens}});
        if self.direction == Direction::ResponsesToGemini {
            self.push_chat_to_gemini(&chat)
        } else if self.direction == Direction::ResponsesToAnthropic {
            self.push_openai_chunk(&chat)
        } else {
            let mut out = vec![SseOut::json(None, chat)];
            if stop.is_some() {
                self.finished = true;
                out.push(SseOut::done());
            }
            out
        }
    }

    // ---- openai upstream → anthropic client --------------------------------

    fn ensure_started_anthropic(&mut self, out: &mut Vec<SseOut>) {
        if self.started {
            return;
        }
        self.started = true;
        out.push(SseOut::json(
            Some("message_start"),
            json!({
                "type": "message_start",
                "message": {
                    "id": self.message_id,
                    "type": "message",
                    "role": "assistant",
                    "model": self.client_model,
                    "content": [],
                    "stop_reason": null,
                    "stop_sequence": null,
                    "usage": { "input_tokens": self.usage.input_tokens.saturating_sub(self.usage.cache_read_tokens), "cache_read_input_tokens":self.usage.cache_read_tokens, "output_tokens": 0 },
                }
            }),
        ));
    }

    /// Close the open block, then write each tool call that waited for it
    /// as a whole block, in OpenAI index order.
    fn close_open_block(&mut self, out: &mut Vec<SseOut>) {
        let index = match self.open_block {
            OpenBlock::None => return,
            OpenBlock::Text { index }
            | OpenBlock::Tool { index }
            | OpenBlock::Thinking { index } => index,
        };
        out.push(SseOut::json(
            Some("content_block_stop"),
            json!({ "type": "content_block_stop", "index": index }),
        ));
        self.open_block = OpenBlock::None;
        for (oa_index, tool) in std::mem::take(&mut self.pending_tools) {
            let index = self.next_block_index;
            self.next_block_index += 1;
            self.tool_block_index.insert(oa_index, index);
            out.push(Self::tool_block_start(index, &tool.id, &tool.name));
            if !tool.arguments.is_empty() {
                out.push(Self::tool_block_delta(index, &tool.arguments));
            }
            out.push(SseOut::json(
                Some("content_block_stop"),
                json!({ "type": "content_block_stop", "index": index }),
            ));
        }
    }

    fn tool_block_start(index: u64, id: &str, name: &str) -> SseOut {
        SseOut::json(
            Some("content_block_start"),
            json!({
                "type": "content_block_start",
                "index": index,
                "content_block": { "type": "tool_use", "id": id, "name": name, "input": {} },
            }),
        )
    }

    fn tool_block_delta(index: u64, fragment: &str) -> SseOut {
        SseOut::json(
            Some("content_block_delta"),
            json!({
                "type": "content_block_delta",
                "index": index,
                "delta": { "type": "input_json_delta", "partial_json": fragment },
            }),
        )
    }

    fn push_openai_chunk(&mut self, chunk: &Value) -> Vec<SseOut> {
        let mut out = Vec::new();

        // The include_usage trailer (and some providers' final chunk) carries
        // usage — harvest whenever present.
        if let Some(usage) = chunk.get("usage").filter(|u| !u.is_null()) {
            if let Some(p) = usage["prompt_tokens"].as_u64() {
                self.usage.input_tokens = p;
            }
            if let Some(c) = usage["completion_tokens"].as_u64() {
                self.usage.output_tokens = c;
            }
            if let Some(cached) = usage["prompt_tokens_details"]["cached_tokens"].as_u64() {
                self.usage.cache_read_tokens = cached;
            }
        }

        let Some(choice) = chunk["choices"].as_array().and_then(|c| c.first()) else {
            return out;
        };
        self.ensure_started_anthropic(&mut out);

        if let Some(reason) = choice["finish_reason"].as_str() {
            self.stop_reason = Some(IrStopReason::from_openai(reason));
        }

        let delta = &choice["delta"];

        if let Some(thinking) = delta["reasoning_content"]
            .as_str()
            .or_else(|| delta["reasoning"].as_str())
        {
            if !thinking.is_empty() {
                if !matches!(self.open_block, OpenBlock::Thinking { .. }) {
                    self.close_open_block(&mut out);
                    let index = self.next_block_index;
                    self.next_block_index += 1;
                    self.open_block = OpenBlock::Thinking { index };
                    out.push(SseOut::json(Some("content_block_start"), json!({"type":"content_block_start","index":index,"content_block":{"type":"thinking","thinking":"","signature":"cognia-advisory"}})));
                }
                if let OpenBlock::Thinking { index } = self.open_block {
                    out.push(SseOut::json(Some("content_block_delta"), json!({"type":"content_block_delta","index":index,"delta":{"type":"thinking_delta","thinking":thinking}})));
                }
            }
        }

        // Text deltas.
        if let Some(text) = delta["content"].as_str() {
            if !text.is_empty() {
                if !matches!(self.open_block, OpenBlock::Text { .. }) {
                    self.close_open_block(&mut out);
                    let index = self.next_block_index;
                    self.next_block_index += 1;
                    self.open_block = OpenBlock::Text { index };
                    out.push(SseOut::json(
                        Some("content_block_start"),
                        json!({
                            "type": "content_block_start",
                            "index": index,
                            "content_block": { "type": "text", "text": "" },
                        }),
                    ));
                }
                if let OpenBlock::Text { index } = self.open_block {
                    out.push(SseOut::json(
                        Some("content_block_delta"),
                        json!({
                            "type": "content_block_delta",
                            "index": index,
                            "delta": { "type": "text_delta", "text": text },
                        }),
                    ));
                }
            }
        }

        // Fragmented tool calls.
        if let Some(calls) = delta["tool_calls"].as_array() {
            for call in calls {
                let oa_index = call["index"].as_u64().unwrap_or(0);
                let is_new =
                    call["id"].as_str().is_some() || call["function"]["name"].as_str().is_some();
                let known = self.tool_block_index.contains_key(&oa_index)
                    || self.pending_tools.contains_key(&oa_index);
                if is_new && !known {
                    let id = call["id"].as_str().unwrap_or("").to_owned();
                    let name = call["function"]["name"].as_str().unwrap_or("").to_owned();
                    if matches!(self.open_block, OpenBlock::Tool { .. }) {
                        self.pending_tools.insert(
                            oa_index,
                            PendingTool {
                                id,
                                name,
                                arguments: String::new(),
                            },
                        );
                    } else {
                        self.close_open_block(&mut out);
                        let index = self.next_block_index;
                        self.next_block_index += 1;
                        self.tool_block_index.insert(oa_index, index);
                        self.open_block = OpenBlock::Tool { index };
                        out.push(Self::tool_block_start(index, &id, &name));
                    }
                }
                let Some(fragment) = call["function"]["arguments"]
                    .as_str()
                    .filter(|fragment| !fragment.is_empty())
                else {
                    continue;
                };
                if let Some(tool) = self.pending_tools.get_mut(&oa_index) {
                    tool.arguments.push_str(fragment);
                    continue;
                }
                let Some(&index) = self.tool_block_index.get(&oa_index) else {
                    // Arguments for a call that never began: nothing to
                    // attach them to.
                    continue;
                };
                if self.open_block != (OpenBlock::Tool { index }) {
                    // Its block closed when text, reasoning or another
                    // block came between its fragments; a delta after
                    // `content_block_stop` is not a valid Anthropic stream.
                    out.extend(self.fail(
                        "upstream sent tool call arguments after the call's content block ended",
                    ));
                    return out;
                }
                out.push(Self::tool_block_delta(index, fragment));
            }
        }

        out
    }

    // ---- anthropic upstream → openai client --------------------------------

    fn push_anthropic_event(&mut self, event: &Value) -> Vec<SseOut> {
        let mut out = Vec::new();
        match event["type"].as_str() {
            Some("message_start") => {
                if let Some(p) = event["message"]["usage"]["input_tokens"].as_u64() {
                    self.usage.cache_read_tokens = event["message"]["usage"]
                        ["cache_read_input_tokens"]
                        .as_u64()
                        .unwrap_or(0);
                    self.usage.input_tokens = p
                        .saturating_add(self.usage.cache_read_tokens)
                        .saturating_add(
                            event["message"]["usage"]["cache_creation_input_tokens"]
                                .as_u64()
                                .unwrap_or(0),
                        );
                }
                if !self.started {
                    self.started = true;
                    out.push(
                        self.openai_chunk(json!({ "role": "assistant", "content": "" }), None),
                    );
                }
            }
            Some("content_block_start") => {
                let block = &event["content_block"];
                if block["type"].as_str() == Some("tool_use") {
                    let an_index = event["index"].as_u64().unwrap_or(0);
                    let oa_index = self.next_openai_tool_index;
                    self.next_openai_tool_index += 1;
                    self.openai_tool_index.insert(an_index, oa_index);
                    out.push(self.openai_chunk(
                        json!({ "tool_calls": [{
                            "index": oa_index,
                            "id": block["id"].as_str().unwrap_or(""),
                            "type": "function",
                            "function": {
                                "name": block["name"].as_str().unwrap_or(""),
                                "arguments": "",
                            },
                        }]}),
                        None,
                    ));
                }
            }
            Some("content_block_delta") => match event["delta"]["type"].as_str() {
                Some("thinking_delta") => {
                    if let Some(text) = event["delta"]["thinking"].as_str() {
                        out.push(self.openai_chunk(json!({"reasoning_content":text}), None));
                    }
                }
                Some("text_delta") => {
                    if let Some(text) = event["delta"]["text"].as_str() {
                        out.push(self.openai_chunk(json!({ "content": text }), None));
                    }
                }
                Some("input_json_delta") => {
                    let an_index = event["index"].as_u64().unwrap_or(0);
                    if let Some(&oa_index) = self.openai_tool_index.get(&an_index) {
                        let fragment = event["delta"]["partial_json"].as_str().unwrap_or("");
                        out.push(self.openai_chunk(
                            json!({ "tool_calls": [{
                                "index": oa_index,
                                "function": { "arguments": fragment },
                            }]}),
                            None,
                        ));
                    }
                }
                _ => {}
            },
            Some("message_delta") => {
                if let Some(reason) = event["delta"]["stop_reason"].as_str() {
                    self.stop_reason = Some(IrStopReason::from_anthropic(reason));
                }
                if let Some(c) = event["usage"]["output_tokens"].as_u64() {
                    self.usage.output_tokens = c;
                }
            }
            // ping / content_block_stop / message_stop carry nothing the
            // openai shape needs mid-stream; finish() emits the trailer.
            _ => {}
        }
        out
    }

    fn openai_chunk(&self, delta: Value, finish_reason: Option<&str>) -> SseOut {
        SseOut::json(
            None,
            json!({
                "id": self.message_id,
                "object": "chat.completion.chunk",
                "model": self.client_model,
                "choices": [{ "index": 0, "delta": delta, "finish_reason": finish_reason }],
            }),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gemini_stream_reaches_chat_messages_and_responses_with_tools_reasoning_and_cache() {
        for direction in [Direction::GeminiToOpenAi, Direction::GeminiToAnthropic] {
            let mut transcoder = StreamTranscoder::new(direction, "alias", "message");
            let mut frames = transcoder.push(&json!({"candidates":[{"content":{"parts":[
                {"text":"consider","thought":true},{"text":"answer"},
                {"functionCall":{"id":"call-one","name":"lookup","args":{"q":"value"}},"thoughtSignature":"signature"}
            ]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":3,"thoughtsTokenCount":2,"cachedContentTokenCount":6}}));
            frames.extend(transcoder.finish());
            let wire = frames.iter().map(SseOut::to_frame).collect::<String>();
            assert!(wire.contains("consider"), "{direction:?}: {wire}");
            assert!(wire.contains("answer"), "{direction:?}: {wire}");
            assert!(wire.contains("lookup"), "{direction:?}: {wire}");
            assert_eq!(
                transcoder.usage(),
                IrUsage {
                    input_tokens: 8,
                    output_tokens: 5,
                    cache_read_tokens: 6
                }
            );
            match direction {
                Direction::GeminiToOpenAi => {
                    assert!(wire.contains("reasoning_content"));
                    assert_eq!(frames.last().unwrap().data, "[DONE]");
                    // `/v1/responses` wraps this Chat stream in Responses
                    // events (`openai_responses`): that is how Gemini reaches
                    // a Responses client.
                    let mut responses =
                        crate::translate::responses::ResponsesStream::new("alias", Vec::new());
                    let mut events = responses.start();
                    for frame in &frames {
                        events.extend(responses.push(&frame.data));
                    }
                    let events = events.concat();
                    assert!(
                        events.contains("response.reasoning_summary_text.delta"),
                        "{events}"
                    );
                    assert!(events.contains("lookup"), "{events}");
                    assert!(events.contains("cached_tokens"), "{events}");
                    assert!(events.contains("response.completed"), "{events}");
                }
                Direction::GeminiToAnthropic => {
                    assert!(wire.contains("thinking_delta"));
                    assert!(wire.contains("input_json_delta"));
                    assert_eq!(
                        frames.last().unwrap().event.as_deref(),
                        Some("message_stop")
                    );
                }
                _ => unreachable!(),
            }
            assert!(transcoder.finish().is_empty());
        }
    }

    #[test]
    fn chat_stream_to_gemini_buffers_fragmented_function_arguments() {
        let mut transcoder = StreamTranscoder::new(Direction::OpenAiToGemini, "alias", "message");
        let mut frames = transcoder.push(&json!({"choices":[{"delta":{"reasoning_content":"think","content":"hello","tool_calls":[{"index":0,"id":"call-a","function":{"name":"lookup","arguments":"{\"q\":"}}]}}]}));
        assert!(frames
            .iter()
            .all(|frame| !frame.data.contains("functionCall")));
        frames.extend(transcoder.push(&json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"value\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":6,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":3}}})));
        frames.extend(transcoder.finish());
        let values: Vec<Value> = frames.iter().map(parse).collect();
        let parts: Vec<&Value> = values
            .iter()
            .flat_map(|value| {
                value["candidates"][0]["content"]["parts"]
                    .as_array()
                    .into_iter()
                    .flatten()
            })
            .collect();
        assert!(parts
            .iter()
            .any(|part| part["thought"] == true && part["text"] == "think"));
        assert!(parts
            .iter()
            .any(|part| part["functionCall"]["args"] == json!({"q":"value"})));
        assert_eq!(
            values.last().unwrap()["usageMetadata"]["cachedContentTokenCount"],
            3
        );
        assert_eq!(
            values.last().unwrap()["candidates"][0]["finishReason"],
            "STOP"
        );
        assert!(frames.iter().all(|frame| frame.data != "[DONE]"));
    }

    #[test]
    fn messages_and_responses_streams_reach_gemini_without_losing_usage() {
        let mut messages = StreamTranscoder::new(Direction::AnthropicToGemini, "alias", "message");
        let mut frames = messages.push(&json!({"type":"message_start","message":{"usage":{"input_tokens":4,"cache_read_input_tokens":2}}}));
        frames.extend(messages.push(&json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"think"}})));
        frames.extend(messages.push(&json!({"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"hello"}})));
        frames.extend(messages.push(&json!({"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":3}})));
        frames.extend(messages.finish());
        assert_eq!(
            parse(frames.last().unwrap())["candidates"][0]["finishReason"],
            "MAX_TOKENS"
        );
        assert_eq!(
            messages.usage(),
            IrUsage {
                input_tokens: 6,
                output_tokens: 3,
                cache_read_tokens: 2
            }
        );

        let mut responses = StreamTranscoder::new(Direction::ResponsesToGemini, "alias", "message");
        let mut frames =
            responses.push(&json!({"type":"response.output_text.delta","delta":"hello"}));
        frames.extend(
            responses
                .push(&json!({"type":"response.reasoning_summary_text.delta","delta":"think"})),
        );
        frames.extend(responses.push(&json!({"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","call_id":"call-a","name":"lookup"}})));
        frames.extend(responses.push(&json!({"type":"response.function_call_arguments.delta","output_index":1,"delta":"{\"q\":1}"})));
        frames.extend(responses.push(&json!({"type":"response.completed","response":{"output":[{"type":"function_call"}],"usage":{"input_tokens":9,"output_tokens":4,"input_tokens_details":{"cached_tokens":2}}}})));
        frames.extend(responses.finish());
        let wire = frames.iter().map(SseOut::to_frame).collect::<String>();
        assert!(wire.contains("functionCall"));
        assert!(wire.contains("lookup"));
        assert!(wire.contains("think"));
        assert_eq!(
            responses.usage(),
            IrUsage {
                input_tokens: 9,
                output_tokens: 4,
                cache_read_tokens: 2
            }
        );
    }

    #[test]
    fn gemini_streams_do_not_turn_truncation_or_invalid_tools_into_success() {
        for direction in [
            Direction::GeminiToOpenAi,
            Direction::GeminiToAnthropic,
            Direction::OpenAiToGemini,
            Direction::AnthropicToGemini,
            Direction::ResponsesToGemini,
        ] {
            let mut transcoder = StreamTranscoder::new(direction, "alias", "id");
            let frames = transcoder.finish();
            let wire = frames.iter().map(SseOut::to_frame).collect::<String>();
            assert!(
                wire.contains("error") || wire.contains("response.failed"),
                "{direction:?}: {wire}"
            );
            assert!(!wire.contains("response.completed"));
            assert!(!wire.contains("\"finishReason\":\"STOP\""));
        }
        let mut transcoder = StreamTranscoder::new(Direction::OpenAiToGemini, "alias", "id");
        transcoder.push(&json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"id","function":{"name":"lookup","arguments":"{"}}]}}]}));
        let frames =
            transcoder.push(&json!({"choices":[{"delta":{},"finish_reason":"tool_calls"}]}));
        assert_eq!(parse(&frames[0])["error"]["code"], 502);
        assert!(transcoder.finish().is_empty());
    }

    fn parse(out: &SseOut) -> Value {
        serde_json::from_str(&out.data).unwrap()
    }

    fn events(outs: &[SseOut]) -> Vec<String> {
        outs.iter()
            .map(|o| {
                o.event
                    .clone()
                    .unwrap_or_else(|| parse_type(o).unwrap_or_else(|| "data".into()))
            })
            .collect()
    }

    fn parse_type(out: &SseOut) -> Option<String> {
        serde_json::from_str::<Value>(&out.data)
            .ok()
            .and_then(|v| v["type"].as_str().map(|s| s.to_string()))
    }

    #[test]
    fn openai_to_anthropic_golden_text_sequence() {
        let mut t = StreamTranscoder::new(Direction::OpenAiToAnthropic, "alias-model", "msg_1");
        let mut all = Vec::new();
        all.extend(t.push(&json!({ "choices": [{ "index": 0, "delta": { "content": "Hel" } }] })));
        all.extend(t.push(&json!({ "choices": [{ "index": 0, "delta": { "content": "lo" } }] })));
        all.extend(t.push(&json!({
            "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }],
            "usage": { "prompt_tokens": 9, "completion_tokens": 2 }
        })));
        all.extend(t.finish());

        assert_eq!(
            events(&all),
            vec![
                "message_start",
                "content_block_start",
                "content_block_delta",
                "content_block_delta",
                "content_block_stop",
                "message_delta",
                "message_stop",
            ]
        );
        // Deltas carry the text.
        assert_eq!(parse(&all[2])["delta"]["text"], "Hel");
        assert_eq!(parse(&all[3])["delta"]["text"], "lo");
        // Trailer carries stop reason + output tokens.
        assert_eq!(parse(&all[5])["delta"]["stop_reason"], "end_turn");
        assert_eq!(parse(&all[5])["usage"]["output_tokens"], 2);
        assert_eq!(
            t.usage(),
            IrUsage {
                input_tokens: 9,
                output_tokens: 2,
                ..Default::default()
            }
        );
        // SSE framing includes the event name line.
        assert!(all[0]
            .to_frame()
            .starts_with("event: message_start\ndata: "));
    }

    #[test]
    fn openai_to_anthropic_fragmented_tool_call() {
        let mut t = StreamTranscoder::new(Direction::OpenAiToAnthropic, "m", "msg_1");
        let mut all = Vec::new();
        all.extend(
            t.push(&json!({ "choices": [{ "index": 0, "delta": { "content": "checking" } }] })),
        );
        all.extend(t.push(
            &json!({ "choices": [{ "index": 0, "delta": { "tool_calls": [{
                "index": 0, "id": "call_1", "type": "function",
                "function": { "name": "get_weather", "arguments": "" }
            }]}}]}),
        ));
        all.extend(t.push(
            &json!({ "choices": [{ "index": 0, "delta": { "tool_calls": [{
                "index": 0, "function": { "arguments": "{\"ci" }
            }]}}]}),
        ));
        all.extend(t.push(
            &json!({ "choices": [{ "index": 0, "delta": { "tool_calls": [{
                "index": 0, "function": { "arguments": "ty\":\"SF\"}" }
            }]}}]}),
        ));
        all.extend(t.push(
            &json!({ "choices": [{ "index": 0, "delta": {}, "finish_reason": "tool_calls" }] }),
        ));
        all.extend(t.finish());

        let names = events(&all);
        assert_eq!(
            names,
            vec![
                "message_start",
                "content_block_start", // text
                "content_block_delta", // "checking"
                "content_block_stop",  // text closed by tool start
                "content_block_start", // tool_use
                "content_block_delta", // partial 1
                "content_block_delta", // partial 2
                "content_block_stop",
                "message_delta",
                "message_stop",
            ]
        );
        // Tool block carries id/name; deltas accumulate the SAME index.
        let start = parse(&all[4]);
        assert_eq!(start["content_block"]["type"], "tool_use");
        assert_eq!(start["content_block"]["id"], "call_1");
        assert_eq!(start["content_block"]["name"], "get_weather");
        let d1 = parse(&all[5]);
        let d2 = parse(&all[6]);
        assert_eq!(d1["index"], start["index"]);
        assert_eq!(d1["delta"]["type"], "input_json_delta");
        let joined = format!(
            "{}{}",
            d1["delta"]["partial_json"].as_str().unwrap(),
            d2["delta"]["partial_json"].as_str().unwrap()
        );
        assert_eq!(joined, "{\"city\":\"SF\"}");
        assert_eq!(parse(&all[8])["delta"]["stop_reason"], "tool_use");
    }

    #[test]
    fn anthropic_to_openai_golden_sequence() {
        let mut t = StreamTranscoder::new(Direction::AnthropicToOpenAi, "claude-x", "chatcmpl-1");
        let mut all = Vec::new();
        all.extend(t.push(&json!({ "type": "message_start", "message": {
            "id": "msg_1", "usage": { "input_tokens": 11, "output_tokens": 0 } } })));
        all.extend(t.push(&json!({ "type": "ping" })));
        all.extend(t.push(&json!({ "type": "content_block_start", "index": 0,
            "content_block": { "type": "text", "text": "" } })));
        all.extend(t.push(&json!({ "type": "content_block_delta", "index": 0,
            "delta": { "type": "text_delta", "text": "Hi" } })));
        all.extend(t.push(&json!({ "type": "content_block_stop", "index": 0 })));
        all.extend(t.push(&json!({ "type": "message_delta",
            "delta": { "stop_reason": "end_turn" }, "usage": { "output_tokens": 4 } })));
        all.extend(t.push(&json!({ "type": "message_stop" })));
        all.extend(t.finish());

        // role chunk, text chunk, final chunk, [DONE]
        assert_eq!(all.len(), 4);
        assert_eq!(parse(&all[0])["choices"][0]["delta"]["role"], "assistant");
        assert_eq!(parse(&all[1])["choices"][0]["delta"]["content"], "Hi");
        let last = parse(&all[2]);
        assert_eq!(last["choices"][0]["finish_reason"], "stop");
        assert_eq!(last["usage"]["prompt_tokens"], 11);
        assert_eq!(last["usage"]["completion_tokens"], 4);
        assert_eq!(all[3], SseOut::done());
        assert!(all[3].to_frame().ends_with("data: [DONE]\n\n"));
    }

    #[test]
    fn anthropic_to_openai_fragmented_tool_call() {
        let mut t = StreamTranscoder::new(Direction::AnthropicToOpenAi, "m", "chatcmpl-1");
        let mut all = Vec::new();
        all.extend(t.push(
            &json!({ "type": "message_start", "message": { "usage": { "input_tokens": 1 } } }),
        ));
        all.extend(t.push(&json!({ "type": "content_block_start", "index": 0,
            "content_block": { "type": "tool_use", "id": "tu_1", "name": "t", "input": {} } })));
        all.extend(t.push(&json!({ "type": "content_block_delta", "index": 0,
            "delta": { "type": "input_json_delta", "partial_json": "{\"a\"" } })));
        all.extend(t.push(&json!({ "type": "content_block_delta", "index": 0,
            "delta": { "type": "input_json_delta", "partial_json": ":1}" } })));
        all.extend(t.push(&json!({ "type": "message_delta",
            "delta": { "stop_reason": "tool_use" }, "usage": { "output_tokens": 2 } })));
        all.extend(t.finish());

        let tool_start = parse(&all[1]);
        let calls = &tool_start["choices"][0]["delta"]["tool_calls"][0];
        assert_eq!(calls["id"], "tu_1");
        assert_eq!(calls["function"]["name"], "t");
        let f1 = parse(&all[2])["choices"][0]["delta"]["tool_calls"][0]["function"]["arguments"]
            .as_str()
            .unwrap()
            .to_string();
        let f2 = parse(&all[3])["choices"][0]["delta"]["tool_calls"][0]["function"]["arguments"]
            .as_str()
            .unwrap()
            .to_string();
        assert_eq!(format!("{f1}{f2}"), "{\"a\":1}");
        assert_eq!(parse(&all[4])["choices"][0]["finish_reason"], "tool_calls");
    }

    /// The stop reason defaults to `stop` only once the upstream said the
    /// answer finished: here by its `[DONE]`, with no finish reason.
    #[test]
    fn finish_is_idempotent_and_defaults_stop_after_the_upstreams_end() {
        let mut t = StreamTranscoder::new(Direction::OpenAiToAnthropic, "m", "msg_1");
        t.mark_upstream_answered();
        let first = t.finish();
        assert_eq!(
            events(&first),
            vec!["message_start", "message_delta", "message_stop"]
        );
        assert_eq!(parse(&first[1])["delta"]["stop_reason"], "end_turn");
        assert!(t.finish().is_empty());
        assert_eq!(t.failure(), None);
    }

    /// Review F05: an upstream that closed cleanly without a finish reason
    /// or terminal event used to get a finished answer's trailers, the stop
    /// reason defaulted to `stop`. Every direction now ends in its client's
    /// error instead.
    #[test]
    fn a_clean_end_without_a_finish_reason_fails_in_every_direction() {
        let cases = [
            (
                Direction::OpenAiToAnthropic,
                json!({"choices":[{"index":0,"delta":{"content":"half"}}]}),
            ),
            (
                Direction::OpenAiToGemini,
                json!({"choices":[{"index":0,"delta":{"content":"half"}}]}),
            ),
            (
                Direction::AnthropicToOpenAi,
                json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"half"}}),
            ),
            (
                Direction::AnthropicToGemini,
                json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"half"}}),
            ),
            (
                Direction::ResponsesToOpenAi,
                json!({"type":"response.output_text.delta","delta":"half"}),
            ),
            (
                Direction::ResponsesToAnthropic,
                json!({"type":"response.output_text.delta","delta":"half"}),
            ),
            (
                Direction::ResponsesToGemini,
                json!({"type":"response.output_text.delta","delta":"half"}),
            ),
            (
                Direction::GeminiToOpenAi,
                json!({"candidates":[{"content":{"parts":[{"text":"half"}]}}]}),
            ),
            (
                Direction::GeminiToAnthropic,
                json!({"candidates":[{"content":{"parts":[{"text":"half"}]}}]}),
            ),
        ];
        for (direction, chunk) in cases {
            for chunks in [vec![], vec![chunk.clone()]] {
                let mut transcoder = StreamTranscoder::new(direction, "alias", "message");
                let mut frames = Vec::new();
                for chunk in &chunks {
                    frames.extend(transcoder.push(chunk));
                }
                frames.extend(transcoder.finish());
                let case = format!("{direction:?} after {} chunks", chunks.len());
                assert_eq!(
                    transcoder.failure(),
                    Some(UPSTREAM_UNFINISHED_REASON),
                    "{case}"
                );
                let wire = frames.iter().map(SseOut::to_frame).collect::<String>();
                assert!(wire.contains(UPSTREAM_UNFINISHED_REASON), "{case}: {wire}");
                for trailer in [
                    "message_stop",
                    "end_turn",
                    "[DONE]",
                    "finish_reason\":\"stop",
                    "finishReason",
                    "response.completed",
                ] {
                    assert!(!wire.contains(trailer), "{case} sent {trailer}: {wire}");
                }
                assert!(transcoder.finish().is_empty(), "{case}");
            }
        }
    }

    /// Each upstream's finish reason alone finishes the answer, without its
    /// terminal event (`[DONE]`, `message_stop`).
    #[test]
    fn a_finish_reason_without_its_terminal_event_finishes_the_answer() {
        let cases = [
            (
                Direction::OpenAiToAnthropic,
                json!({"choices":[{"index":0,"delta":{"content":"whole"},"finish_reason":"stop"}]}),
                "message_stop",
            ),
            (
                Direction::OpenAiToGemini,
                json!({"choices":[{"index":0,"delta":{"content":"whole"},"finish_reason":"stop"}]}),
                "\"finishReason\":\"STOP\"",
            ),
            (
                Direction::AnthropicToOpenAi,
                json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}),
                "[DONE]",
            ),
            (
                Direction::GeminiToOpenAi,
                json!({"candidates":[{"content":{"parts":[{"text":"whole"}]},"finishReason":"STOP"}]}),
                "[DONE]",
            ),
        ];
        for (direction, chunk, ending) in cases {
            let mut transcoder = StreamTranscoder::new(direction, "alias", "message");
            let mut frames = transcoder.push(&chunk);
            frames.extend(transcoder.finish());
            let wire = frames.iter().map(SseOut::to_frame).collect::<String>();
            assert!(wire.contains(ending), "{direction:?}: {wire}");
            assert_eq!(transcoder.failure(), None, "{direction:?}: {wire}");
        }
    }

    /// A broken-off upstream ends every client format with its own error and
    /// none of the trailers a finished answer carries (ledger X9: the
    /// Anthropic client used to get `end_turn` + `message_stop` first).
    #[test]
    fn fail_ends_each_client_format_with_its_error_and_no_trailers() {
        let cases = [
            (
                Direction::OpenAiToAnthropic,
                json!({"choices":[{"index":0,"delta":{"content":"half"}}]}),
            ),
            (
                Direction::ResponsesToAnthropic,
                json!({"type":"response.output_text.delta","delta":"half"}),
            ),
            (
                Direction::GeminiToAnthropic,
                json!({"candidates":[{"content":{"parts":[{"text":"half"}]}}]}),
            ),
            (
                Direction::AnthropicToOpenAi,
                json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"half"}}),
            ),
            (
                Direction::ResponsesToOpenAi,
                json!({"type":"response.output_text.delta","delta":"half"}),
            ),
            (
                Direction::GeminiToOpenAi,
                json!({"candidates":[{"content":{"parts":[{"text":"half"}]}}]}),
            ),
            (
                Direction::OpenAiToGemini,
                json!({"choices":[{"index":0,"delta":{"content":"half"}}]}),
            ),
            (
                Direction::AnthropicToGemini,
                json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"half"}}),
            ),
            (
                Direction::ResponsesToGemini,
                json!({"type":"response.output_text.delta","delta":"half"}),
            ),
        ];
        for (direction, chunk) in cases {
            let mut transcoder = StreamTranscoder::new(direction, "alias", "message");
            let mut frames = transcoder.push(&chunk);
            assert!(!transcoder.finished(), "{direction:?}");
            let ending = transcoder.fail("upstream stream was cut off");
            assert!(transcoder.finished(), "{direction:?}");
            assert!(
                transcoder.finish().is_empty(),
                "{direction:?}: no trailers after a failure"
            );
            assert!(
                transcoder.fail("again").is_empty(),
                "{direction:?}: one ending"
            );
            let wire = ending.iter().map(SseOut::to_frame).collect::<String>();
            assert!(
                wire.contains("upstream stream was cut off"),
                "{direction:?}: {wire}"
            );
            frames.extend(ending);
            let wire = frames.iter().map(SseOut::to_frame).collect::<String>();
            for trailer in [
                "message_stop",
                "end_turn",
                "[DONE]",
                "finish_reason\":\"stop",
                "finishReason",
                "response.completed",
            ] {
                assert!(
                    !wire.contains(trailer),
                    "{direction:?} sent {trailer}: {wire}"
                );
            }
            let last = frames.last().expect("an ending");
            match direction {
                Direction::OpenAiToAnthropic
                | Direction::ResponsesToAnthropic
                | Direction::GeminiToAnthropic => {
                    assert_eq!(last.event.as_deref(), Some("error"));
                    let data: Value = serde_json::from_str(&last.data).unwrap();
                    assert_eq!(data["type"], "error");
                    assert_eq!(data["error"]["type"], "api_error");
                }
                Direction::OpenAiToGemini
                | Direction::AnthropicToGemini
                | Direction::ResponsesToGemini => {
                    let data: Value = serde_json::from_str(&last.data).unwrap();
                    assert_eq!(data["error"]["status"], "UNAVAILABLE");
                }
                Direction::AnthropicToOpenAi
                | Direction::ResponsesToOpenAi
                | Direction::GeminiToOpenAi => {
                    assert_eq!(last.event, None);
                    let data: Value = serde_json::from_str(&last.data).unwrap();
                    assert_eq!(data["error"]["type"], "api_error");
                }
            }
        }
    }

    #[test]
    fn payload_ending_reads_each_formats_end_and_its_errors() {
        use PayloadEnding::{Answered, Continues, Failed};
        let cases = [
            (
                InboundFormat::OpenAiChat,
                json!({"choices":[{"delta":{"content":"x"}}],"error":null}),
                Continues,
            ),
            (
                InboundFormat::OpenAiChat,
                json!({"error":{"message":"Overloaded"}}),
                Failed("Overloaded".into()),
            ),
            (
                InboundFormat::OpenAiChat,
                json!({"error":"plain"}),
                Failed("plain".into()),
            ),
            (
                InboundFormat::OpenAiChat,
                json!({"error":{}}),
                Failed("upstream stream failed".into()),
            ),
            (
                InboundFormat::OpenAiChat,
                json!({"choices":[{"delta":{},"finish_reason":null}]}),
                Continues,
            ),
            (
                InboundFormat::OpenAiChat,
                json!({"choices":[{"delta":{},"finish_reason":"length"}]}),
                Answered,
            ),
            (
                InboundFormat::AnthropicMessages,
                json!({"type":"message_delta","delta":{"stop_reason":null},"usage":{"output_tokens":2}}),
                Continues,
            ),
            (
                InboundFormat::AnthropicMessages,
                json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}}),
                Answered,
            ),
            (
                InboundFormat::AnthropicMessages,
                json!({"type":"message_stop"}),
                Answered,
            ),
            (
                InboundFormat::AnthropicMessages,
                json!({"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}),
                Failed("Overloaded".into()),
            ),
            (
                InboundFormat::OpenAiResponses,
                json!({"type":"response.created","response":{"error":null}}),
                Continues,
            ),
            (
                InboundFormat::OpenAiResponses,
                json!({"type":"response.completed","response":{}}),
                Answered,
            ),
            (
                InboundFormat::OpenAiResponses,
                json!({"type":"response.incomplete","response":{}}),
                Answered,
            ),
            (
                InboundFormat::OpenAiResponses,
                json!({"type":"response.failed","response":{"error":{"message":"Overloaded"}}}),
                Failed("Overloaded".into()),
            ),
            (
                InboundFormat::OpenAiResponses,
                json!({"type":"error","code":"server_error","message":"Overloaded"}),
                Failed("Overloaded".into()),
            ),
            (
                InboundFormat::Gemini,
                json!({"candidates":[{"content":{"parts":[{"text":"x"}]}}]}),
                Continues,
            ),
            (
                InboundFormat::Gemini,
                json!({"candidates":[{"content":{"parts":[]},"finishReason":"STOP"}]}),
                Answered,
            ),
            (
                InboundFormat::Gemini,
                json!({"error":{"code":503,"message":"Overloaded","status":"UNAVAILABLE"}}),
                Failed("Overloaded".into()),
            ),
        ];
        for (format, value, ending) in cases {
            assert_eq!(payload_ending(format, &value), ending, "{format:?} {value}");
        }
    }

    /// The Anthropic and OpenAI readers used to drop an upstream's own
    /// mid-stream error and close the stream as a finished answer.
    #[test]
    fn an_upstream_error_event_ends_the_client_stream_in_its_error() {
        let anthropic_error =
            json!({"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}});
        let cases = [
            (Direction::AnthropicToOpenAi, anthropic_error.clone()),
            (Direction::AnthropicToGemini, anthropic_error),
            (
                Direction::OpenAiToAnthropic,
                json!({"error":{"type":"server_error","message":"Overloaded"}}),
            ),
            (
                Direction::OpenAiToGemini,
                json!({"error":{"type":"server_error","message":"Overloaded"}}),
            ),
            (
                Direction::ResponsesToAnthropic,
                json!({"type":"response.failed","response":{"error":{"message":"Overloaded"}}}),
            ),
            (
                Direction::ResponsesToOpenAi,
                json!({"type":"error","code":"server_error","message":"Overloaded"}),
            ),
            (
                Direction::GeminiToOpenAi,
                json!({"error":{"code":503,"message":"Overloaded"}}),
            ),
        ];
        for (direction, error) in cases {
            let mut transcoder = StreamTranscoder::new(direction, "alias", "message");
            let mut frames = transcoder.push(&error);
            assert_eq!(transcoder.failure(), Some("Overloaded"), "{direction:?}");
            frames.extend(transcoder.finish());
            let wire = frames.iter().map(SseOut::to_frame).collect::<String>();
            assert!(wire.contains("Overloaded"), "{direction:?}: {wire}");
            for trailer in [
                "message_stop",
                "[DONE]",
                "finishReason",
                "response.completed",
            ] {
                assert!(
                    !wire.contains(trailer),
                    "{direction:?} sent {trailer}: {wire}"
                );
            }
        }
    }

    #[test]
    fn the_upstreams_own_end_is_noted_and_a_finished_answer_has_no_failure() {
        let mut anthropic = StreamTranscoder::new(Direction::AnthropicToOpenAi, "m", "id");
        anthropic.push(&json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"done"}}));
        assert!(!anthropic.upstream_answered());
        anthropic.push(&json!({"type":"message_stop"}));
        assert!(anthropic.upstream_answered());
        assert!(!anthropic.finished(), "the trailers are still to write");
        assert_eq!(anthropic.finish().last().unwrap().data, "[DONE]");
        assert_eq!(anthropic.failure(), None);

        let mut openai = StreamTranscoder::new(Direction::OpenAiToAnthropic, "m", "id");
        assert!(!openai.upstream_answered());
        openai.mark_upstream_answered();
        assert!(openai.upstream_answered());
    }

    /// The Anthropic content-block lifecycle: one block open at a time,
    /// deltas only into it, increasing indices. Returns each tool block's
    /// `(id, name, arguments)` in stream order.
    fn anthropic_tool_blocks(frames: &[SseOut]) -> Vec<(String, String, Value)> {
        let mut open: Option<u64> = None;
        let mut last_index: Option<u64> = None;
        let mut tools: Vec<(u64, String, String, String)> = Vec::new();
        for frame in frames {
            let data = parse(frame);
            let index = data["index"].as_u64();
            match frame.event.as_deref() {
                Some("content_block_start") => {
                    assert_eq!(
                        open, None,
                        "a block started while {open:?} was open: {frames:?}"
                    );
                    let index = index.unwrap();
                    assert!(last_index.is_none_or(|last| index > last), "{frames:?}");
                    open = Some(index);
                    last_index = Some(index);
                    let block = &data["content_block"];
                    if block["type"] == "tool_use" {
                        tools.push((
                            index,
                            block["id"].as_str().unwrap().to_owned(),
                            block["name"].as_str().unwrap().to_owned(),
                            String::new(),
                        ));
                    }
                }
                Some("content_block_delta") => {
                    assert_eq!(index, open, "a delta outside its open block: {frames:?}");
                    if let Some(fragment) = data["delta"]["partial_json"].as_str() {
                        let tool = tools.last_mut().unwrap();
                        assert_eq!(Some(tool.0), index);
                        tool.3.push_str(fragment);
                    }
                }
                Some("content_block_stop") => {
                    assert_eq!(
                        index, open,
                        "a stop for a block that is not open: {frames:?}"
                    );
                    open = None;
                }
                _ => {}
            }
        }
        assert_eq!(open, None, "a block was left open: {frames:?}");
        tools
            .into_iter()
            .map(|(_, id, name, arguments)| {
                (
                    id,
                    name,
                    serde_json::from_str(&arguments).expect("whole JSON arguments"),
                )
            })
            .collect()
    }

    /// Review F06: two parallel OpenAI tool calls whose argument fragments
    /// interleave used to close the first block when the second began, and
    /// the first call's later fragments were written after its
    /// `content_block_stop`.
    #[test]
    fn interleaved_parallel_tool_calls_keep_a_valid_anthropic_block_lifecycle() {
        let chunk = |calls: Value| json!({"choices":[{"index":0,"delta":{"tool_calls":calls}}]});
        let mut transcoder = StreamTranscoder::new(Direction::OpenAiToAnthropic, "m", "msg");
        let mut frames = Vec::new();
        for part in [
            chunk(
                json!([{"index":0,"id":"call_a","type":"function","function":{"name":"read","arguments":"{\"pa"}}]),
            ),
            chunk(
                json!([{"index":1,"id":"call_b","type":"function","function":{"name":"grep","arguments":"{\"pat"}}]),
            ),
            chunk(json!([{"index":0,"function":{"arguments":"th\":\"a.rs\"}"}}])),
            chunk(json!([{"index":1,"function":{"arguments":"tern\":\"fn\"}"}}])),
            chunk(
                json!([{"index":2,"id":"call_c","type":"function","function":{"name":"ls","arguments":"{}"}}]),
            ),
            json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}),
        ] {
            frames.extend(transcoder.push(&part));
        }
        frames.extend(transcoder.finish());
        assert_eq!(
            anthropic_tool_blocks(&frames),
            vec![
                ("call_a".into(), "read".into(), json!({"path":"a.rs"})),
                ("call_b".into(), "grep".into(), json!({"pattern":"fn"})),
                ("call_c".into(), "ls".into(), json!({})),
            ]
        );
        let ending = frames.iter().map(SseOut::to_frame).collect::<String>();
        assert!(ending.contains("\"stop_reason\":\"tool_use\""), "{ending}");
        assert_eq!(transcoder.failure(), None);
    }

    /// Sequential calls, the usual shape, still stream each block live.
    #[test]
    fn sequential_tool_calls_stream_live() {
        let mut transcoder = StreamTranscoder::new(Direction::OpenAiToAnthropic, "m", "msg");
        let first = transcoder.push(&json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"read","arguments":"{\"path\":"}}]}}]}));
        assert!(first
            .iter()
            .any(|frame| frame.data.contains("input_json_delta")));
        let more = transcoder.push(&json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"a.rs\"}"}}]}}]}));
        assert_eq!(more.len(), 1, "{more:?}");
        let mut frames = first;
        frames.extend(more);
        frames.extend(
            transcoder
                .push(&json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]})),
        );
        frames.extend(transcoder.finish());
        assert_eq!(anthropic_tool_blocks(&frames).len(), 1);
    }

    /// Text between a call's fragments closes its block; arguments after
    /// that cannot be written validly, so the stream fails instead.
    #[test]
    fn tool_arguments_after_the_calls_block_closed_fail_the_stream() {
        let mut transcoder = StreamTranscoder::new(Direction::OpenAiToAnthropic, "m", "msg");
        let mut frames = transcoder.push(&json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"read","arguments":"{"}}]}}]}));
        frames.extend(
            transcoder.push(&json!({"choices":[{"index":0,"delta":{"content":"meanwhile"}}]})),
        );
        frames.extend(transcoder.push(&json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"}"}}]}}]})));
        assert!(transcoder
            .failure()
            .is_some_and(|reason| reason.contains("after the call's content block ended")));
        assert_eq!(frames.last().unwrap().event.as_deref(), Some("error"));
        assert!(transcoder.finish().is_empty());
    }

    #[test]
    fn fail_after_a_finished_answer_adds_nothing() {
        let mut transcoder = StreamTranscoder::new(Direction::OpenAiToAnthropic, "m", "msg_1");
        assert!(!transcoder.finish().is_empty());
        assert!(transcoder.fail("late cut").is_empty());
    }
}
