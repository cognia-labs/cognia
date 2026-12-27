//! What the route planner needs to know about one request body, whatever wire
//! format it arrived in: OpenAI Chat, Anthropic Messages, Responses or Gemini.
//!
//! The scoring half is the Rust twin of
//! `packages/provider-routing/src/difficulty-router.ts`. The same prompt has to
//! reach the same tier through the gateway as it does in the app, so change
//! both together; `protocol/gateway-routing-fixtures.json` checks them against
//! each other.

use serde::Serialize;
use serde_json::{json, Value};

use crate::count_tokens::estimate_input_tokens;

/// Abilities a request cannot do without.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Requirements {
    pub tools: bool,
    pub vision: bool,
    pub audio: bool,
    pub video: bool,
    pub structured_output: bool,
    pub streaming: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Attachment {
    Image,
    Audio,
    Video,
    Document,
}

/// One request, reduced to what routing reads.
#[derive(Debug, Clone, Default)]
pub struct RequestProfile {
    /// The text of the newest user turn that has any. A tool loop ends in turns
    /// that carry only tool results, and its prompt stays the one that began it.
    pub prompt_text: String,
    pub estimated_input_tokens: u64,
    pub requirements: Requirements,
    /// Attachments of the prompt's own turn.
    pub attachments: Vec<Attachment>,
    /// Turns before the prompt that carry text.
    pub message_count: usize,
    pub tool_count: usize,
    pub requested_effort: Option<String>,
    /// See [`asks_for_local_only`].
    pub local_only: bool,
}

struct Turn {
    from_user: bool,
    text: String,
    attachments: Vec<Attachment>,
}

fn media_of_mime(mime: Option<&str>) -> Attachment {
    match mime.and_then(|mime| mime.split('/').next()) {
        // The Gemini wire allows a part without a type; it means an image.
        None | Some("image") => Attachment::Image,
        Some("audio") => Attachment::Audio,
        Some("video") => Attachment::Video,
        Some(_) => Attachment::Document,
    }
}

fn attachment_of(part: &Value) -> Option<Attachment> {
    for field in ["inlineData", "inline_data", "fileData", "file_data"] {
        if let Some(data) = part.get(field).filter(|data| data.is_object()) {
            let mime = data.get("mimeType").or_else(|| data.get("mime_type"));
            return Some(media_of_mime(mime.and_then(Value::as_str)));
        }
    }
    match part.get("type").and_then(Value::as_str)? {
        "image" | "image_url" | "input_image" => Some(Attachment::Image),
        "audio" | "input_audio" => Some(Attachment::Audio),
        "video" | "video_url" | "input_video" => Some(Attachment::Video),
        "document" | "file" | "input_file" => Some(Attachment::Document),
        _ => None,
    }
}

/// Every medium anywhere in a value, tool results included.
fn collect_media(value: &Value, found: &mut Requirements) {
    match value {
        Value::Array(values) => values.iter().for_each(|value| collect_media(value, found)),
        Value::Object(object) => {
            match attachment_of(value) {
                Some(Attachment::Image) => found.vision = true,
                Some(Attachment::Audio) => found.audio = true,
                Some(Attachment::Video) => found.video = true,
                Some(Attachment::Document) | None => {}
            }
            object
                .values()
                .for_each(|value| collect_media(value, found));
        }
        _ => {}
    }
}

fn turn(from_user: bool, content: &Value) -> Turn {
    let (text, attachments) = match content {
        Value::String(text) => (text.clone(), Vec::new()),
        Value::Array(parts) => (
            parts
                .iter()
                .filter_map(|part| part.as_str().or_else(|| part.get("text")?.as_str()))
                .collect::<Vec<_>>()
                .join(" "),
            parts.iter().filter_map(attachment_of).collect(),
        ),
        _ => (String::new(), Vec::new()),
    };
    Turn {
        from_user,
        text,
        attachments,
    }
}

/// The conversation in order, without system messages and tool traffic.
fn turns(body: &Value) -> Vec<Turn> {
    let mut out = Vec::new();
    let items = |field: &str| body.get(field).and_then(Value::as_array);
    for message in items("messages").into_iter().flatten() {
        let content = message.get("content").unwrap_or(&Value::Null);
        match message.get("role").and_then(Value::as_str) {
            Some("user") => out.push(turn(true, content)),
            Some("assistant") => out.push(turn(false, content)),
            _ => {}
        }
    }
    for content in items("contents").into_iter().flatten() {
        let parts = content.get("parts").unwrap_or(&Value::Null);
        let role = content.get("role").and_then(Value::as_str);
        out.push(turn(role != Some("model"), parts));
    }
    for field in ["input", "prompt"] {
        match body.get(field) {
            Some(text @ Value::String(_)) => out.push(turn(true, text)),
            Some(Value::Array(entries)) => {
                for entry in entries {
                    match (entry, entry.get("role").and_then(Value::as_str)) {
                        (Value::String(_), _) => out.push(turn(true, entry)),
                        (_, Some("user")) => out.push(turn(true, &entry["content"])),
                        (_, Some("assistant")) => out.push(turn(false, &entry["content"])),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    out.retain(|turn| !turn.text.trim().is_empty() || !turn.attachments.is_empty());
    out
}

fn tool_count(body: &Value) -> usize {
    let Some(tools) = body.get("tools").and_then(Value::as_array) else {
        return 0;
    };
    tools
        .iter()
        .map(|tool| {
            tool.get("functionDeclarations")
                .or_else(|| tool.get("function_declarations"))
                .and_then(Value::as_array)
                .map_or(1, Vec::len)
        })
        .sum()
}

/// Whether the answer has to follow a format, as Chat, Responses and Anthropic
/// Messages state it. All three can also name plain text, which asks for nothing.
fn asks_for_format(body: &Value) -> bool {
    ["/response_format", "/text/format", "/output_config/format"]
        .iter()
        .filter_map(|path| body.pointer(path)?.get("type")?.as_str())
        .any(|kind| kind != "text")
}

/// Whether the caller asks that this request stay on local providers.
pub fn asks_for_local_only(body: &Value) -> bool {
    body.pointer("/routing/dataPolicy/locality")
        .and_then(Value::as_str)
        == Some("local-only")
}

impl RequestProfile {
    pub fn from_body(body: &Value) -> Self {
        let mut requirements = Requirements {
            structured_output: asks_for_format(body)
                || [
                    "/generationConfig/responseMimeType",
                    "/generation_config/response_mime_type",
                ]
                .iter()
                .any(|path| {
                    body.pointer(path)
                        .is_some_and(|mime| mime == "application/json")
                }),
            streaming: body.get("stream").and_then(Value::as_bool).unwrap_or(false),
            ..Requirements::default()
        };
        for field in ["messages", "contents", "input"] {
            if let Some(value) = body.get(field) {
                collect_media(value, &mut requirements);
            }
        }
        let tool_count = tool_count(body);
        requirements.tools = tool_count > 0;

        let turns = turns(body);
        let prompt = turns.iter().rposition(|turn| turn.from_user);
        Self {
            prompt_text: prompt.map_or_else(String::new, |index| turns[index].text.clone()),
            estimated_input_tokens: estimate_input_tokens(body),
            requirements,
            attachments: prompt.map_or_else(Vec::new, |index| turns[index].attachments.clone()),
            message_count: prompt.unwrap_or(turns.len()),
            tool_count,
            requested_effort: [
                "/reasoning_effort",
                "/reasoning/effort",
                "/output_config/effort",
            ]
            .iter()
            .find_map(|path| body.pointer(path)?.as_str())
            .map(str::to_string),
            local_only: asks_for_local_only(body),
        }
    }
}

impl RequestProfile {
    /// The routing half of a `gateway://decide` event, as `lib/gateway/decide.ts`
    /// reads it.
    pub fn routing_request(&self) -> Value {
        json!({
            "promptText": self.prompt_text,
            "estimatedInputTokens": self.estimated_input_tokens,
            "requirements": self.requirements,
            "taskHints": {
                "attachmentKinds": self.attachments,
                "messageCount": self.message_count,
                "toolCount": self.tool_count,
                "requestedEffort": self.requested_effort,
            },
            "localOnly": self.local_only,
        })
    }
}

// ---- Difficulty -------------------------------------------------------------

fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// Whether one of `words` stands in `text` on its own, as `\b(…)\b` finds it.
/// `text` is lower case.
fn has_word(text: &str, words: &[&str]) -> bool {
    let bytes = text.as_bytes();
    words.iter().any(|word| {
        text.match_indices(word).any(|(start, _)| {
            let end = start + word.len();
            (start == 0 || !is_word_byte(bytes[start - 1]))
                && (end == bytes.len() || !is_word_byte(bytes[end]))
        })
    })
}

fn has_any(text: &str, needles: &[&str]) -> bool {
    needles.iter().any(|needle| text.contains(needle))
}

/// A backtick, at least one other character, and a backtick, on one line.
fn has_inline_code(text: &str) -> bool {
    text.split('\n').any(|line| {
        // The last piece has no closing backtick after it.
        let closed = line.matches('`').count().saturating_sub(1);
        line.split('`')
            .skip(1)
            .take(closed)
            .any(|piece| !piece.is_empty())
    })
}

/// How many of `COMPLEXITY_KEYWORDS`' meanings the text touches.
fn keyword_hits(lower: &str) -> u32 {
    let groups = [
        has_any(
            lower,
            &[
                "step-by-step",
                "step by step",
                "step-by step",
                "step by-step",
                "multi-step",
                "multi step",
                "逐步",
                "一步一步",
                "思考链",
            ],
        ),
        has_word(lower, &["prove", "proof", "theorem"])
            || has_any(lower, &["证明", "定理", "推理"]),
        has_word(lower, &["analyse", "analyze", "analysis"]) || has_any(lower, &["分析", "评估"]),
        has_word(lower, &["implement", "refactor", "debug"])
            || has_any(lower, &["实现", "重构", "调试"]),
        has_word(
            lower,
            &["algorithm", "optimise", "optimize", "architecture"],
        ) || has_any(lower, &["算法", "优化", "架构", "设计方案"]),
        has_word(lower, &["math", "calculus", "derivative"])
            || has_any(lower, &["数学", "微积分", "导数"]),
    ];
    groups.into_iter().filter(|hit| *hit).count() as u32
}

/// JavaScript counts a string in UTF-16 units, and the score is built on that.
fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Blank text says nothing, which is `TextSignals::default()`.
#[derive(Default)]
struct TextSignals {
    length: f64,
    code: f64,
    keywords: f64,
    structure: f64,
}

fn text_signals(text: &str) -> TextSignals {
    if text.trim().is_empty() {
        return TextSignals::default();
    }
    let lower = text.to_ascii_lowercase();
    TextSignals {
        length: (utf16_len(text) as f64 / 2000.0).min(1.0) * 0.3,
        code: if text.contains("```") {
            0.25
        } else if has_inline_code(text) {
            0.1
        } else {
            0.0
        },
        keywords: (f64::from(keyword_hits(&lower)) * 0.15).min(0.3),
        structure: if text
            .split(['.', '!', '?', '。', '！', '？'])
            .filter(|sentence| !sentence.trim().is_empty())
            .count()
            > 5
        {
            0.1
        } else {
            0.0
        },
    }
}

/// Twin of `scoreDifficulty`: the text alone.
pub fn text_difficulty(text: &str) -> f64 {
    let signals = text_signals(text);
    (signals.length + signals.code + signals.keywords + signals.structure).min(1.0)
}

/// Twin of `deterministicDifficulty(…).score`.
pub fn difficulty(profile: &RequestProfile) -> f64 {
    let text = text_signals(&profile.prompt_text);
    let count = profile.attachments.len();
    let attachments = if count > 0 {
        let heavy = profile
            .attachments
            .iter()
            .any(|kind| *kind != Attachment::Image);
        (0.1 + count as f64 * 0.05).min(if heavy { 0.25 } else { 0.2 })
    } else if profile.requirements.vision {
        0.1
    } else {
        0.0
    };
    let thread_depth = if profile.message_count > 4 {
        ((profile.message_count - 4) as f64 * 0.02).min(0.15)
    } else {
        0.0
    };
    let tools = if profile.tool_count > 0 {
        (0.05 + profile.tool_count as f64 * 0.01).min(0.15)
    } else {
        0.0
    };
    let summed = (text.length
        + text.code
        + text.keywords
        + text.structure
        + attachments
        + thread_depth
        + tools)
        .min(1.0);
    let effort_floor: f64 = match profile.requested_effort.as_deref() {
        Some("high") => 0.5,
        Some("xhigh") => 0.7,
        Some("max") => 0.8,
        _ => 0.0,
    };
    summed.max(effort_floor)
}

/// Twin of `classifyCategory`: the key a category alias is stored under.
pub fn category(text: &str) -> &'static str {
    let lower = text.to_ascii_lowercase();
    if text.contains("```")
        || has_word(
            &lower,
            &[
                "code",
                "typescript",
                "javascript",
                "python",
                "rust",
                "debug",
                "refactor",
            ],
        )
        || has_any(&lower, &["代码", "编程", "重构", "调试"])
    {
        return "coding";
    }
    let groups: [(&str, &[&str], &[&str]); 6] = [
        (
            "math",
            &["prove", "theorem", "calculus", "equation", "math"],
            &["证明", "定理", "方程", "数学", "微积分"],
        ),
        (
            "translation",
            &["translate", "translation"],
            &["翻译", "译成"],
        ),
        (
            "summarization",
            &["summarize", "summary"],
            &["总结", "摘要"],
        ),
        (
            "research",
            &["research", "source", "sources", "literature"],
            &["研究", "资料", "文献"],
        ),
        (
            "creative",
            &["write", "story", "poem", "creative"],
            &["创作", "故事", "诗歌"],
        ),
        (
            "analysis",
            &["analyse", "analyze", "compare", "evaluate"],
            &["分析", "比较", "评估"],
        ),
    ];
    for (category, words, phrases) in groups {
        if has_word(&lower, words) || has_any(&lower, phrases) {
            return category;
        }
    }
    if text.trim().is_empty() {
        "conversation"
    } else {
        "general"
    }
}

/// Twin of `classifyRoutingTask(…).estimatedOutputTokens`.
pub fn estimated_output_tokens(profile: &RequestProfile) -> u64 {
    let text = profile.prompt_text.as_str();
    let lower = text.to_ascii_lowercase();
    let reasoning = text_difficulty(text) >= 0.5
        || has_word(
            &lower,
            &[
                "prove",
                "reason",
                "step-by-step",
                "step by step",
                "step-by step",
                "step by-step",
            ],
        )
        || has_any(&lower, &["证明", "推理", "逐步"]);
    if reasoning || category(text) == "coding" {
        4096
    } else {
        1024
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HARD: &str =
        "Prove the theorem step by step and analyze the algorithm. ```rust\nfn f() {}\n```";

    #[test]
    fn the_same_prompt_scores_the_same_in_every_wire_format() {
        let bodies = [
            json!({ "messages": [{ "role": "user", "content": HARD }] }),
            json!({ "messages": [{ "role": "user", "content": [{ "type": "text", "text": HARD }] }] }),
            json!({ "input": HARD }),
            json!({ "input": [{ "role": "user", "content": [{ "type": "input_text", "text": HARD }] }] }),
            json!({ "contents": [{ "role": "user", "parts": [{ "text": HARD }] }] }),
            json!({ "contents": [{ "parts": [{ "text": HARD }] }] }),
            json!({ "prompt": HARD }),
        ];
        let expected = difficulty(&RequestProfile {
            prompt_text: HARD.into(),
            ..Default::default()
        });
        assert!(expected > 0.5);
        for body in bodies {
            let profile = RequestProfile::from_body(&body);
            assert_eq!(profile.prompt_text, HARD, "{body}");
            assert_eq!(difficulty(&profile), expected, "{body}");
        }
    }

    #[test]
    fn a_tool_loop_keeps_the_prompt_that_started_it() {
        let profile = RequestProfile::from_body(&json!({
            "system": "You are terse.",
            "messages": [
                { "role": "user", "content": "first question" },
                { "role": "assistant", "content": "first answer" },
                { "role": "user", "content": "Refactor the parser" },
                { "role": "assistant", "content": [
                    { "type": "tool_use", "id": "t1", "name": "read", "input": { "path": "/a" } }
                ]},
                { "role": "user", "content": [
                    { "type": "tool_result", "tool_use_id": "t1", "content": "prove everything" }
                ]}
            ],
            "tools": [{ "name": "read" }, { "name": "write" }]
        }));
        assert_eq!(profile.prompt_text, "Refactor the parser");
        assert_eq!(profile.message_count, 2);
        assert_eq!(profile.tool_count, 2);
        assert!(profile.requirements.tools);
    }

    #[test]
    fn media_sets_the_requirement_and_the_prompts_attachments() {
        let profile = RequestProfile::from_body(&json!({ "messages": [
            { "role": "user", "content": [
                { "type": "text", "text": "What is this?" },
                { "type": "image_url", "image_url": { "url": "data:image/png;base64,AA" } },
                { "type": "input_audio", "input_audio": { "data": "AA", "format": "wav" } }
            ]}
        ]}));
        assert!(profile.requirements.vision && profile.requirements.audio);
        assert!(!profile.requirements.video);
        assert_eq!(profile.attachments, [Attachment::Image, Attachment::Audio]);
        let asked = profile.routing_request();
        assert_eq!(
            asked["taskHints"]["attachmentKinds"],
            json!(["image", "audio"])
        );
        assert_eq!(asked["requirements"]["structuredOutput"], json!(false));

        // An image in an earlier turn or a tool result still goes upstream.
        let history = RequestProfile::from_body(&json!({ "messages": [
            { "role": "user", "content": [{ "type": "tool_result", "content": [
                { "type": "image", "source": { "type": "base64", "data": "AA" } }
            ]}]},
            { "role": "user", "content": "and now?" }
        ]}));
        assert!(history.requirements.vision);
        assert!(history.attachments.is_empty());
    }

    #[test]
    fn an_answer_format_is_a_requirement_in_every_wire_and_plain_text_is_not() {
        let wires: [fn(Value) -> Value; 3] = [
            |format| json!({ "messages": [], "response_format": format }),
            |format| json!({ "input": "answer", "text": { "format": format } }),
            |format| json!({ "messages": [], "output_config": { "format": format } }),
        ];
        for wire in wires {
            for (format, required) in [
                (json!({ "type": "json_schema", "schema": {} }), true),
                (json!({ "type": "json_object" }), true),
                (json!({ "type": "text" }), false),
                (Value::Null, false),
            ] {
                let body = wire(format);
                let asked = RequestProfile::from_body(&body).requirements;
                assert_eq!(asked.structured_output, required, "{body}");
            }
        }
    }

    #[test]
    fn native_google_parts_and_schema_state_their_requirements() {
        for image in [
            json!({ "inlineData": { "mimeType": "image/png", "data": "abc" } }),
            json!({ "file_data": { "mime_type": "image/jpeg", "file_uri": "https://example.test/i" } }),
            json!({ "inlineData": { "data": "abc" } }),
        ] {
            let requirements = RequestProfile::from_body(&json!({
                "contents": [{ "parts": [image] }],
                "generationConfig": { "responseMimeType": "application/json" }
            }))
            .requirements;
            assert!(requirements.vision && requirements.structured_output);
        }
        let audio = RequestProfile::from_body(&json!({
            "contents": [{ "parts": [{ "inlineData": { "mimeType": "audio/wav", "data": "abc" } }] }],
            "tools": [{ "functionDeclarations": [{ "name": "a" }, { "name": "b" }] }]
        }));
        assert!(!audio.requirements.vision && audio.requirements.audio);
        assert_eq!(audio.tool_count, 2);
    }

    #[test]
    fn the_requested_effort_is_read_from_each_format() {
        for body in [
            json!({ "reasoning_effort": "high" }),
            json!({ "reasoning": { "effort": "high" } }),
            json!({ "output_config": { "effort": "high" } }),
        ] {
            let profile = RequestProfile::from_body(&body);
            assert_eq!(profile.requested_effort.as_deref(), Some("high"));
            assert_eq!(difficulty(&profile), 0.5);
        }
    }

    #[test]
    fn words_match_whole_and_phrases_match_anywhere() {
        assert!(has_word("a proof.", &["proof"]));
        assert!(!has_word("waterproof", &["proof"]));
        assert!(!has_word("proof_read", &["proof"]));
        // `\b` knows ASCII only: a CJK neighbour is a boundary.
        assert!(has_word("请debug一下", &["debug"]));
        assert!(has_inline_code("run `ls` now"));
        assert!(!has_inline_code("an `` empty pair"));
        assert!(!has_inline_code("one ` tick"));
        assert!(!has_inline_code("split `over\nlines`"));
    }
}
