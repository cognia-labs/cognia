//! Local input-token estimation for `POST /v1/messages/count_tokens`.
//!
//! Claude Code calls this endpoint before every turn to size its context
//! window. Until now the gateway had no route for it, so every call was a
//! 404 and the CLI treated the base URL as broken. The handler in `server.rs`
//! forwards to the first Anthropic-protocol candidate. This module is the
//! **fallback** used only when no Anthropic candidate exists or the upstream
//! explicitly reports the endpoint as missing (404 / 405 / 501).
//!
//! Counting rule: [`estimate_text_tokens`] is the Rust twin of the app's
//! `estimateCJKTokenCount` (`packages/rag/src/cjk-tokenizer.ts`), which sizes
//! every routing decision made in the app. `protocol/gateway-routing-fixtures.json`
//! holds the two to the same numbers. It is an *estimate*: the number feeds a
//! context gauge, a reservation and a routing choice, never a bill.
//!
//! Media (`image`, `document`, …) is charged a flat allowance: the request body
//! carries no dimensions, and the length of its base64 says nothing about the
//! tokens it costs.

use serde_json::Value;

/// Anthropic prices an image at roughly `(w × h) / 750` tokens. A typical
/// screenshot lands near this figure.
const NON_TEXT_BLOCK_TOKENS: u64 = 1_500;

/// Per-message framing (role + separators) the tokenizer would see.
const PER_MESSAGE_OVERHEAD: u64 = 4;

/// The CJK code points of `CJK_RANGES` in `packages/rag/src/cjk-tokenizer.ts`.
fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x1100..=0x11FF      // Hangul Jamo
        | 0x3040..=0x30FF    // Hiragana, Katakana
        | 0x3130..=0x318F    // Hangul Compatibility Jamo
        | 0x3400..=0x4DBF    // Unified Ideographs Extension A
        | 0x4E00..=0x9FFF    // Unified Ideographs
        | 0xAC00..=0xD7AF    // Hangul Syllables
        | 0xFF00..=0xFFEF    // Fullwidth forms
        | 0x20000..=0x2A6DF  // Unified Ideographs Extension B
    )
}

/// Estimate the tokens one text leaf contributes: 1.5 per CJK character and a
/// quarter per other visible one.
pub fn estimate_text_tokens(text: &str) -> u64 {
    let mut cjk = 0u64;
    let mut other = 0u64;
    for ch in text.chars() {
        if is_cjk(ch) {
            cjk += 1;
        } else if ch as u32 > 0x20 {
            other += 1;
        }
    }
    (cjk * 6 + other).div_ceil(4)
}

/// Whether a content part carries media rather than text.
fn is_media_block(block: &Value) -> bool {
    ["inlineData", "inline_data", "fileData", "file_data"]
        .iter()
        .any(|field| block.get(*field).is_some())
        || matches!(
            block.get("type").and_then(Value::as_str),
            Some(
                "image"
                    | "image_url"
                    | "input_image"
                    | "document"
                    | "file"
                    | "input_file"
                    | "audio"
                    | "input_audio"
                    | "video"
                    | "video_url"
                    | "input_video"
            )
        )
}

/// Walk a `content` value: a bare string or an array of content blocks.
fn content_tokens(content: &Value) -> u64 {
    match content {
        Value::String(text) => estimate_text_tokens(text),
        Value::Array(blocks) => blocks.iter().map(block_tokens).sum(),
        Value::Null => 0,
        other => estimate_text_tokens(&other.to_string()),
    }
}

fn block_tokens(block: &Value) -> u64 {
    if let Some(text) = block.get("text").and_then(Value::as_str) { return estimate_text_tokens(text); }
    if is_media_block(block) {
        return NON_TEXT_BLOCK_TOKENS;
    }
    // A Responses `input` item that is a whole message.
    if let (Some(_), Some(content)) = (block.get("role"), block.get("content")) {
        return PER_MESSAGE_OVERHEAD + content_tokens(content);
    }
    match block.get("type").and_then(Value::as_str) {
        Some("text" | "input_text" | "output_text") => block
            .get("text")
            .and_then(Value::as_str)
            .map(estimate_text_tokens)
            .unwrap_or(0),
        Some("tool_use") => {
            let name = block
                .get("name")
                .and_then(Value::as_str)
                .map(estimate_text_tokens)
                .unwrap_or(0);
            let input = block
                .get("input")
                .map(|v| estimate_text_tokens(&v.to_string()))
                .unwrap_or(0);
            name + input
        }
        Some("tool_result") => block.get("content").map(content_tokens).unwrap_or(0),
        // Unknown block: charge its serialized shape so nothing is silently free.
        _ => estimate_text_tokens(&block.to_string()),
    }
}

/// Estimate the input tokens of an Anthropic `/v1/messages` or
/// `/v1/messages/count_tokens` body: `system` (string or block array),
/// every `messages[].content`, and every `tools[]` definition
/// (`name`, `description`, `input_schema`). An empty or non-object body is 0.
pub fn estimate_input_tokens(body: &Value) -> u64 {
    let Some(obj) = body.as_object() else {
        return 0;
    };
    let mut total = 0u64;
    if let Some(request) = obj.get("generateContentRequest").or_else(|| obj.get("generate_content_request")) { total += estimate_input_tokens(request); }
    if let Some(system) = obj.get("systemInstruction").or_else(|| obj.get("system_instruction")) { total += content_tokens(&system["parts"]); }
    if let Some(contents) = obj.get("contents").and_then(Value::as_array) {
        for content in contents { total += PER_MESSAGE_OVERHEAD + content_tokens(&content["parts"]); }
    }

    for field in ["input", "prompt"] {
        total += obj.get(field).map_or(0, content_tokens);
    }
    if let Some(instructions) = obj.get("instructions") {
        total += content_tokens(instructions);
    }
    if let Some(system) = obj.get("system") {
        total += content_tokens(system);
    }

    if let Some(messages) = obj.get("messages").and_then(Value::as_array) {
        for message in messages {
            total += PER_MESSAGE_OVERHEAD;
            if let Some(content) = message.get("content") {
                total += content_tokens(content);
            }
            if let Some(calls) = message.get("tool_calls") {
                total += estimate_text_tokens(&calls.to_string());
            }
        }
    }

    if let Some(tools) = obj.get("tools").and_then(Value::as_array) {
        for tool in tools {
            if let Some(declarations) = tool.get("functionDeclarations").or_else(|| tool.get("function_declarations")) {
                total += estimate_text_tokens(&declarations.to_string());
                continue;
            }
            let tool = tool.get("function").unwrap_or(tool);
            for key in ["name", "description"] {
                if let Some(text) = tool.get(key).and_then(Value::as_str) {
                    total += estimate_text_tokens(text);
                }
            }
            if let Some(schema) = tool.get("input_schema").or_else(|| tool.get("parameters")) {
                total += estimate_text_tokens(&schema.to_string());
            }
        }
    }

    total
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn native_google_text_images_and_functions_are_never_free_or_base64_sized() {
        let body = json!({"system_instruction":{"parts":[{"text":"system"}]},"contents":[{"parts":[{"text":"hello"},{"inlineData":{"mimeType":"image/png","data":"x".repeat(10000)}}]}],"tools":[{"functionDeclarations":[{"name":"lookup","parameters":{"type":"object"}}]}]});
        let tokens = estimate_input_tokens(&body);
        assert!(tokens > NON_TEXT_BLOCK_TOKENS);
        assert!(tokens < NON_TEXT_BLOCK_TOKENS + 100);
        assert_eq!(estimate_input_tokens(&json!({"generateContentRequest":body})),tokens);
    }

    #[test]
    fn estimates_responses_inputs_and_openai_function_schemas() {
        assert!(
            estimate_input_tokens(
                &serde_json::json!({"instructions":"system instruction","input":"hello"})
            ) > 0
        );
        let tools = serde_json::json!({"tools":[{"type":"function","function":{"name":"reader","parameters":{"type":"object","properties":{"path":{"type":"string"}}}}}]});
        assert!(estimate_input_tokens(&tools) > 10);
    }

    #[test]
    fn empty_and_non_object_bodies_are_zero() {
        assert_eq!(estimate_input_tokens(&json!({})), 0);
        assert_eq!(estimate_input_tokens(&Value::Null), 0);
        assert_eq!(estimate_input_tokens(&json!("not a body")), 0);
        assert_eq!(estimate_input_tokens(&json!({ "messages": [] })), 0);
    }

    #[test]
    fn string_and_block_content_count_the_same() {
        let as_string = json!({
            "system": "You are terse.",
            "messages": [{ "role": "user", "content": "Summarize the attached report." }]
        });
        let as_blocks = json!({
            "system": [{ "type": "text", "text": "You are terse." }],
            "messages": [{
                "role": "user",
                "content": [{ "type": "text", "text": "Summarize the attached report." }]
            }]
        });
        assert_eq!(
            estimate_input_tokens(&as_string),
            estimate_input_tokens(&as_blocks)
        );
        assert!(estimate_input_tokens(&as_string) > PER_MESSAGE_OVERHEAD);
    }

    #[test]
    fn tool_definitions_and_tool_blocks_are_counted() {
        let without_tools = json!({
            "messages": [{ "role": "user", "content": "run it" }]
        });
        let with_tools = json!({
            "messages": [{ "role": "user", "content": "run it" }],
            "tools": [{
                "name": "read_file",
                "description": "Read a file from disk by absolute path.",
                "input_schema": {
                    "type": "object",
                    "properties": { "path": { "type": "string" } },
                    "required": ["path"]
                }
            }]
        });
        let base = estimate_input_tokens(&without_tools);
        let tooled = estimate_input_tokens(&with_tools);
        assert!(
            tooled > base + 10,
            "tool schema must add tokens: {base} -> {tooled}"
        );

        let with_tool_turn = json!({
            "messages": [
                { "role": "user", "content": "run it" },
                { "role": "assistant", "content": [
                    { "type": "tool_use", "id": "t1", "name": "read_file",
                      "input": { "path": "/etc/hosts" } }
                ]},
                { "role": "user", "content": [
                    { "type": "tool_result", "tool_use_id": "t1",
                      "content": [{ "type": "text", "text": "127.0.0.1 localhost" }] }
                ]}
            ]
        });
        assert!(estimate_input_tokens(&with_tool_turn) > base + 2 * PER_MESSAGE_OVERHEAD);
    }

    #[test]
    fn non_text_blocks_get_a_flat_allowance() {
        let body = json!({
            "messages": [{ "role": "user", "content": [
                { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "AAAA" } }
            ]}]
        });
        assert_eq!(
            estimate_input_tokens(&body),
            NON_TEXT_BLOCK_TOKENS + PER_MESSAGE_OVERHEAD
        );
    }

    #[test]
    fn every_media_part_costs_the_flat_allowance_whatever_its_base64_length() {
        let data = "A".repeat(600_000);
        for part in [
            json!({ "type": "image_url", "image_url": { "url": format!("data:image/png;base64,{data}") } }),
            json!({ "type": "input_image", "image_url": format!("data:image/png;base64,{data}") }),
            json!({ "type": "input_audio", "input_audio": { "data": data, "format": "wav" } }),
            json!({ "type": "input_file", "file_data": data }),
            json!({ "type": "file", "file": { "file_data": data } }),
        ] {
            let body = json!({ "messages": [{ "role": "user", "content": [part.clone()] }] });
            assert_eq!(
                estimate_input_tokens(&body),
                NON_TEXT_BLOCK_TOKENS + PER_MESSAGE_OVERHEAD,
                "{}",
                part["type"]
            );
            let responses = json!({ "input": [{ "role": "user", "content": [part.clone()] }] });
            assert_eq!(
                estimate_input_tokens(&responses),
                NON_TEXT_BLOCK_TOKENS + PER_MESSAGE_OVERHEAD,
                "{}",
                part["type"]
            );
        }
    }

    #[test]
    fn cjk_is_weighted_per_character() {
        // Same character count. CJK costs 6x the Latin estimate.
        let latin = estimate_text_tokens("abcdefgh");
        let cjk = estimate_text_tokens("你好世界再见朋友");
        assert_eq!(latin, 2);
        assert_eq!(cjk, 12);
        // Hangul and fullwidth punctuation are in the CJK set too.
        assert_eq!(estimate_text_tokens("안녕"), 3);
        assert_eq!(estimate_text_tokens("，"), 2);
    }

    /// The renderer's fallback estimator is a real `cl100k_base` tokenizer
    /// (`lib/ai/tokens/fallback-estimator.test.ts`). This heuristic must land
    /// in the same neighbourhood for the fixtures that test exercises. It is
    /// a context gauge, so a factor-of-two drift is the tolerated ceiling.
    #[test]
    fn heuristic_tracks_the_renderer_fixture_values() {
        // (text, cl100k_base token count)
        let fixtures: &[(&str, u64)] = &[
            ("Hello world", 2),
            ("你好，世界", 5),
            ("Cognia 支持 Bedrock", 8),
            ("The quick brown fox jumps over the lazy dog.", 10),
        ];
        for (text, expected) in fixtures {
            let got = estimate_text_tokens(text);
            let lo = expected / 2;
            let hi = expected * 2;
            assert!(
                (lo..=hi).contains(&got),
                "{text:?}: heuristic {got} outside [{lo}, {hi}] around cl100k {expected}"
            );
        }
    }
}
