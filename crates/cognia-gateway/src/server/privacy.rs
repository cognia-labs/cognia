//! Request-scoped host privacy and extension boundary shared by every adapter.
//! The host owns redaction and plugin execution; native code keeps authority,
//! selector identity, bounded waits, and streaming restoration here.

use super::*;
use axum::extract::Request;
use std::collections::{BTreeMap, VecDeque};

const BRIDGE_TIMEOUT: Duration = Duration::from_secs(3);
const FRAME_LIMIT: usize = 1024 * 1024;

#[derive(Clone)]
pub(super) struct NotDispatched;

pub(super) fn is_internal(state: &AppState, ctx: &ReqCtx) -> bool {
    ctx.ticket
        .as_ref()
        .is_some_and(|ticket| state.tickets.is_internal_bridge(&ticket.ticket_id))
}

fn error(status: StatusCode, message: &str) -> Box<Response> {
    Box::new(
        (
            status,
            Json(error_body(
                InboundFormat::OpenAiChat,
                "gateway_runtime_error",
                message,
            )),
        )
            .into_response(),
    )
}

#[derive(Clone, Default)]
pub(super) struct PrivacyRestorer {
    pub(super) replacements: Vec<(String, String)>,
    /// Literal placeholder tokens observed in the caller's original request
    /// (both raw and normalized views) so subsequent bridge masking cannot
    /// collide with a user-authored literal like `<EMAIL_001>`.
    pub(super) reserved_literals: Vec<String>,
}

/// Only skip restoring an entire object when it is genuinely sealed/opaque:
/// Anthropic `redacted_thinking`, Anthropic signed `thinking` blocks, or
/// Gemini `thought: true` parts with a `thoughtSignature`. Visible Gemini
/// answer `text` / `functionCall` parts that also carry `thoughtSignature` and
/// Responses `reasoning` items carrying `summary` + `encrypted_content` MUST
/// still restore their visible fields while skipping only the signature/opaque
/// field itself.
fn is_signed_or_opaque_object(fields: &serde_json::Map<String, Value>) -> bool {
    let kind = fields.get("type").and_then(Value::as_str).unwrap_or("");
    if kind == "redacted_thinking" {
        return true;
    }
    if kind == "thinking"
        && fields
            .get("signature")
            .and_then(Value::as_str)
            .is_some_and(|sig| !sig.is_empty())
    {
        return true;
    }
    fields.get("thought").and_then(Value::as_bool) == Some(true)
        && ["thoughtSignature", "thought_signature"].iter().any(|key| {
            fields
                .get(*key)
                .and_then(Value::as_str)
                .is_some_and(|value| !value.is_empty())
        })
}

fn json_string_interior(text: &str) -> String {
    let encoded = serde_json::to_string(text).expect("string serializes as JSON");
    encoded[1..encoded.len() - 1].to_string()
}

impl PrivacyRestorer {
    fn restore_text_with(&self, text: &str, escape_json_string: bool) -> String {
        // One pass: an original string is never interpreted as another token.
        let mut output = String::new();
        let mut remaining = text;
        loop {
            let found = self
                .replacements
                .iter()
                .filter_map(|(token, original)| {
                    remaining
                        .find(token)
                        .map(|position| (position, token, original))
                })
                .min_by_key(|(position, _, _)| *position);
            let Some((position, token, original)) = found else {
                output.push_str(remaining);
                return output;
            };
            output.push_str(&remaining[..position]);
            if escape_json_string {
                output.push_str(&json_string_interior(original));
            } else {
                output.push_str(original);
            }
            remaining = &remaining[position + token.len()..];
        }
    }

    pub(super) fn restore_text(&self, text: &str) -> String {
        self.restore_text_with(text, false)
    }

    pub(super) fn restore_json_string_text(&self, text: &str) -> String {
        self.restore_text_with(text, true)
    }

    pub(super) fn restore_json(&self, value: &mut Value) {
        self.restore_json_ctx(value, None, None, false);
    }

    fn restore_json_ctx(
        &self,
        value: &mut Value,
        field: Option<&str>,
        parent_kind: Option<&str>,
        in_dynamic_map: bool,
    ) {
        match value {
            Value::String(text) => {
                let is_json_arguments = !in_dynamic_map
                    && field == Some("arguments")
                    && matches!(
                        parent_kind,
                        Some("function" | "function_call" | "mcp_call")
                    );
                *text = if is_json_arguments {
                    self.restore_json_string_text(text)
                } else {
                    self.restore_text(text)
                };
            }
            Value::Array(values) => values
                .iter_mut()
                .for_each(|entry| self.restore_json_ctx(entry, None, parent_kind, in_dynamic_map)),
            Value::Object(fields) => {
                if !in_dynamic_map && is_signed_or_opaque_object(fields) {
                    return;
                }
                let kind = fields
                    .get("type")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let effective_kind = kind.as_deref().or(field);
                let next_dynamic = in_dynamic_map || field == Some("metadata");
                if next_dynamic {
                    let existing_keys: std::collections::HashSet<String> =
                        fields.keys().cloned().collect();
                    let entries = std::mem::take(fields);
                    let mut used = std::collections::HashSet::with_capacity(entries.len());
                    for (key, mut entry) in entries {
                        let child_dynamic = next_dynamic
                            || enters_tool_args(effective_kind, field, &key);
                        self.restore_json_ctx(
                            &mut entry,
                            Some(&key),
                            effective_kind,
                            child_dynamic,
                        );
                        let restored_key = self.restore_text(&key);
                        let final_key = if restored_key != key
                            && !used.contains(&restored_key)
                            && !existing_keys.contains(&restored_key)
                        {
                            restored_key
                        } else {
                            key
                        };
                        used.insert(final_key.clone());
                        fields.insert(final_key, entry);
                    }
                } else {
                    for (key, entry) in fields.iter_mut() {
                        if matches!(
                            key.as_str(),
                            "signature" | "thoughtSignature" | "thought_signature" | "encrypted_content"
                        ) {
                            continue;
                        }
                        let child_dynamic = !entry.is_string()
                            && enters_tool_args(effective_kind, field, key);
                        self.restore_json_ctx(
                            entry,
                            Some(key.as_str()),
                            effective_kind,
                            child_dynamic,
                        );
                    }
                }
            }
            _ => {}
        }
    }

    fn partial_suffix(&self, text: &str) -> usize {
        self.replacements
            .iter()
            .flat_map(|(token, _)| {
                token
                    .char_indices()
                    .skip(1)
                    .map(|(end, _)| end)
                    .filter(|end| text.ends_with(&token[..*end]))
            })
            .max()
            .unwrap_or(0)
    }
}

pub(super) fn context(state: &AppState, ctx: &ReqCtx, model: &str) -> Value {
    let account = state.account.read();
    let mut payload = json!({
        "requestId":ctx.request_id,
        "accountGeneration":ctx.account_generation,
        "protocol": match ctx.route.as_str() {
            "/v1/messages" | "/v1/messages/count_tokens" => "anthropic",
            path if path.starts_with("/v1/messages/") => "anthropic",
            "/v1/responses" => "responses",
            path if path.starts_with("/v1beta/") || path.starts_with("/v1alpha/") => "google",
            path if path.starts_with("/api/") => "ollama",
            _ => "openai",
        },
        "modelAlias":model,
    });
    if let Some(owner) = account
        .owner_account_id
        .as_ref()
        .filter(|_| account.required)
    {
        payload["ownerAccountId"] = json!(owner);
    }
    if let Some(session) = ctx
        .session_id
        .as_ref()
        .or_else(|| ctx.ticket.as_ref().map(|ticket| &ticket.session_id))
    {
        payload["sessionId"] = json!(session);
    }
    payload
}

pub(super) async fn call(
    state: &AppState,
    command: &'static str,
    payload: Value,
    timeout: Duration,
) -> Result<Value, Box<Response>> {
    let result = tokio::time::timeout(timeout, state.runs.bridge().call(command, payload)).await;
    match result {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(crate::brain_bridge::BrainBridgeError::NotDispatched(_))) => {
            let mut response = error(
                StatusCode::SERVICE_UNAVAILABLE,
                "configured gateway runtime service is unavailable",
            );
            response.extensions_mut().insert(NotDispatched);
            Err(response)
        }
        // Never expose bridge diagnostics: plugin/provider errors can contain
        // the private prompt, original PII, credentials, or remote response.
        _ => Err(error(
            StatusCode::SERVICE_UNAVAILABLE,
            "configured gateway runtime service is unavailable",
        )),
    }
}

fn model_of<'a>(ctx: &'a ReqCtx, body: &'a Value) -> &'a str {
    body.get("model")
        .and_then(Value::as_str)
        .unwrap_or_else(|| {
            ctx.route
                .split("/models/")
                .nth(1)
                .unwrap_or("")
                .rsplit_once(':')
                .map_or("", |(model, _)| model)
        })
}

fn unchanged_identity(before: &Value, after: &Value) -> bool {
    after.is_object()
        && [
            "model",
            "stream",
            "session_id",
            "previous_response_id",
            "conversation",
        ]
        .iter()
        .all(|field| before.get(*field) == after.get(*field))
}

fn is_text_like_media_type(media_type: &str) -> bool {
    let mime = media_type.to_ascii_lowercase();
    mime.starts_with("text/")
        || matches!(
            mime.as_str(),
            "application/json"
                | "application/xml"
                | "application/javascript"
                | "application/yaml"
                | "image/svg+xml"
        )
        || mime.ends_with("+json")
        || mime.ends_with("+xml")
}

fn parse_base64_data_url(value: &str) -> Option<(&str, &str, &str)> {
    let bytes = value.as_bytes();
    if !bytes
        .get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(b"data:"))
    {
        return None;
    }
    // Safe: bytes 0..5 matched ASCII `data:`, so byte offset 5 is a UTF-8 char boundary.
    let (header, payload) = value[5..].split_once(',')?;
    let split = header.len().checked_sub(7)?;
    if !header.as_bytes()[split..].eq_ignore_ascii_case(b";base64") {
        return None;
    }
    // Safe: bytes split..header.len() matched ASCII `;base64`, so `split` is a UTF-8 char boundary.
    let meta = &header[..split];
    let (media_type, params) = meta.split_once(';').unwrap_or((meta, ""));
    Some((media_type, params, payload))
}

fn is_valid_base64_payload(payload: &str) -> bool {
    let trimmed = payload
        .strip_suffix("==")
        .or_else(|| payload.strip_suffix('='))
        .unwrap_or(payload);
    trimmed
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/'))
}

fn is_valid_base64_url_or_std_payload(payload: &str) -> bool {
    let trimmed = payload
        .strip_suffix("==")
        .or_else(|| payload.strip_suffix('='))
        .unwrap_or(payload);
    trimmed
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'_' | b'-'))
}

fn has_known_binary_media_magic(base64_text: &str) -> bool {
    base64_text.starts_with("JVBER")
        || base64_text.starts_with("iVBOR")
        || base64_text.starts_with("/9j/")
        || base64_text.starts_with("R0lGOD")
        || base64_text.starts_with("UklGR")
}

fn is_opaque_binary_data_url(value: &str) -> bool {
    let Some((media_type, params, payload)) = parse_base64_data_url(value) else {
        return false;
    };
    if !is_valid_non_text_mime_str(media_type)
        || !cognia_net::outbound_pii::has_no_leaking_pii(media_type)
    {
        return false;
    }
    if !is_valid_base64_payload(payload)
        || cognia_net::outbound_pii::contains_non_id_pii_or_secret(payload)
        || (payload.len() < 1024 && !cognia_net::outbound_pii::has_no_leaking_pii(payload))
    {
        return false;
    }
    cognia_net::outbound_pii::has_no_leaking_pii(params)
}

fn is_ollama_opaque_image(value: &Value) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    if is_opaque_binary_data_url(text) {
        return true;
    }
    (text.starts_with("iVBOR")
        || text.starts_with("/9j/")
        || text.starts_with("R0lGOD")
        || text.starts_with("UklGR"))
        && is_valid_opaque_base64(value)
}

fn enters_tool_args(parent_kind: Option<&str>, parent_field: Option<&str>, key: &str) -> bool {
    if let Some(kind) = parent_kind {
        if kind.ends_with("tool_use") && key == "input" {
            return true;
        }
        if kind.ends_with("_call")
            && matches!(key, "input" | "arguments" | "action" | "operation")
        {
            return true;
        }
    }
    if matches!(parent_field, Some("functionCall" | "function_call")) && key == "args" {
        return true;
    }
    if matches!(
        parent_field,
        Some("functionResponse" | "function_response")
    ) && key == "response"
    {
        return true;
    }
    parent_field == Some("function") && key == "arguments"
}

fn is_protocol_id_field(key: &str) -> bool {
    matches!(
        key,
        "model"
            | "role"
            | "type"
            | "id"
            | "tool_use_id"
            | "tool_call_id"
            | "call_id"
            | "item_id"
            | "previous_response_id"
            | "conversation"
            | "media_type"
            | "mime_type"
            | "mimeType"
    )
}

fn collect_literal_placeholders(body: &Value) -> Vec<String> {
    let mut set = std::collections::BTreeSet::new();
    fn visit(value: &Value, set: &mut std::collections::BTreeSet<String>) {
        match value {
            Value::String(text) => {
                cognia_net::outbound_pii::collect_placeholder_tokens(text, set);
            }
            Value::Array(items) => items.iter().for_each(|i| visit(i, set)),
            Value::Object(map) => {
                for (k, v) in map {
                    cognia_net::outbound_pii::collect_placeholder_tokens(k, set);
                    visit(v, set);
                }
            }
            _ => {}
        }
    }
    visit(body, &mut set);
    set.into_iter().collect()
}

fn is_safe_protocol_identifier(value: &Value) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    !text.is_empty()
        && text.len() <= 256
        && text.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'/' | b'-')
        })
        && !cognia_net::outbound_pii::contains_non_id_pii_or_secret(text)
}

fn is_safe_vendor_signature(value: &Value) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    if text.is_empty() || text.len() > 524_288 {
        return false;
    }
    let body = text
        .strip_suffix("==")
        .or_else(|| text.strip_suffix('='))
        .unwrap_or(text);
    !body.is_empty()
        && body.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'_' | b'.' | b'-')
        })
        && !cognia_net::outbound_pii::contains_non_id_pii_or_secret(text)
}

fn is_valid_opaque_base64(value: &Value) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    let body = text
        .strip_suffix("==")
        .or_else(|| text.strip_suffix('='))
        .unwrap_or(text);
    if body.len() < 14
        || !body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
        || cognia_net::outbound_pii::contains_non_id_pii_or_secret(text)
    {
        return false;
    }
    if text.len() < 1024 && !cognia_net::outbound_pii::has_no_leaking_pii(text) {
        return false;
    }
    true
}

fn is_valid_non_text_mime_str(mime: &str) -> bool {
    let lower = mime.to_ascii_lowercase();
    let Some((top, sub)) = lower.split_once('/') else {
        return false;
    };
    if top.is_empty()
        || top.len() > 64
        || sub.is_empty()
        || sub.len() > 64
        || !top
            .bytes()
            .chain(sub.bytes())
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'-'))
    {
        return false;
    }
    // Explicit binary media allowlist (never allow application/octet-stream, x-yaml, sql, etc.).
    matches!(
        lower.as_str(),
        "image/png"
            | "image/jpeg"
            | "image/jpg"
            | "image/gif"
            | "image/webp"
            | "image/bmp"
            | "image/avif"
            | "image/heic"
            | "image/heif"
            | "image/tiff"
            | "image/x-icon"
            | "application/pdf"
    ) || matches!(top, "audio" | "video")
}

fn is_valid_non_text_mime_type(value: &Value) -> bool {
    value.as_str().is_some_and(is_valid_non_text_mime_str)
}

fn is_valid_audio_format(value: &Value) -> bool {
    let Some(fmt) = value.as_str() else {
        return false;
    };
    !fmt.is_empty()
        && fmt.len() <= 16
        && fmt
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'-'))
}

fn decode_standard_base64(input: &str) -> Option<String> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for byte in input.bytes() {
        if byte == b'=' {
            break;
        }
        let val = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return None,
        };
        buf = (buf << 6) | u32::from(val);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    String::from_utf8(out).ok()
}

/// Inspect a `data:` URL string: binary base64 data URLs with clean params are
/// opaque; text-like base64 data URLs (`text/*`, `image/svg+xml`, JSON, XML)
/// are decoded and scanned for leaking PII so base64 encoding cannot bypass the
/// gate.
fn data_url_or_string_is_safe_with(value: &Value, allow_opaque_binary: bool) -> bool {
    let Some(text) = value.as_str() else {
        return true;
    };
    if let Some((media_type, params, payload)) = parse_base64_data_url(text) {
        if !cognia_net::outbound_pii::has_no_leaking_pii(params) {
            return false;
        }
        if allow_opaque_binary && is_opaque_binary_data_url(text) {
            return true;
        }
        if !allow_opaque_binary || is_text_like_media_type(media_type) || !is_valid_non_text_mime_str(media_type) {
            if is_valid_base64_url_or_std_payload(payload) {
                if let Some(decoded) = decode_standard_base64(payload) {
                    if !cognia_net::outbound_pii::has_no_leaking_pii(&decoded) {
                        return false;
                    }
                }
            }
            if is_text_like_media_type(media_type) {
                return is_valid_base64_url_or_std_payload(payload)
                    && decode_standard_base64(payload).is_some_and(|decoded| {
                        cognia_net::outbound_pii::has_no_leaking_pii(&decoded)
                    });
            }
        }
    }
    value_has_no_leaking_pii(value)
}

fn data_url_or_string_is_safe(value: &Value) -> bool {
    data_url_or_string_is_safe_with(value, true)
}

fn is_vendor_signature_field(
    parent_fields: &serde_json::Map<String, Value>,
    parent_field: Option<&str>,
    key: &str,
) -> bool {
    let kind = parent_fields.get("type").and_then(Value::as_str).unwrap_or("");
    match key {
        "signature" => kind == "thinking",
        "encrypted_content" => kind == "reasoning" || kind.starts_with("reasoning."),
        "thoughtSignature" | "thought_signature" => {
            parent_field == Some("parts")
                || parent_fields.get("functionCall").is_some_and(Value::is_object)
                || parent_fields.get("function_call").is_some_and(Value::is_object)
        }
        _ => false,
    }
}

fn is_tool_name_context(parent_kind: Option<&str>, parent_field: Option<&str>) -> bool {
    parent_kind.is_some_and(|kind| {
        kind.ends_with("tool_use") || kind.ends_with("_call") || kind == "function"
    }) || matches!(
        parent_field,
        Some(
            "tools"
                | "function"
                | "functionCall"
                | "function_call"
                | "functionResponse"
                | "function_response"
                | "tool_choice"
        )
    )
}

fn introduced_text_is_safe(before: &Value, after: &Value) -> bool {
    introduced_text_is_safe_ctx(before, after, None, None, false)
}

fn introduced_text_is_safe_ctx(
    before: &Value,
    after: &Value,
    field: Option<&str>,
    parent_kind: Option<&str>,
    in_tool_args: bool,
) -> bool {
    if before == after {
        return true;
    }
    match after {
        Value::Array(values) => {
            let elem_parent = field.or(parent_kind);
            values.iter().enumerate().all(|(index, value)| {
                introduced_text_is_safe_ctx(&before[index], value, None, elem_parent, in_tool_args)
            })
        }
        Value::Object(fields) => {
            let effective_parent = field.or(parent_kind);
            let kind = fields.get("type").and_then(Value::as_str);
            let effective_kind = kind.or(effective_parent);
            fields.iter().all(|(key, value)| {
                if before.get(key) == Some(value) {
                    return true;
                }
                let key_is_new = before.get(key).is_none();
                if key_is_new && !cognia_net::outbound_pii::has_no_leaking_pii(key) {
                    return false;
                }
                if !in_tool_args
                    && key == "name"
                    && is_tool_name_context(kind, effective_parent)
                    && is_safe_protocol_identifier(value)
                {
                    return true;
                }
                // Middleware must never introduce brand-new unseen vendor signatures
                // (unchanged signatures already short-circuit at `before.get(key) == Some(value)`).
                let child_tool_args =
                    in_tool_args || enters_tool_args(effective_kind, effective_parent, key);
                if !in_tool_args && is_opaque_media_field(fields, effective_parent, key, value) {
                    return inspectable_text_is_safe_ctx(
                        value,
                        Some(key.as_str()),
                        effective_kind,
                        false,
                    );
                }
                introduced_text_is_safe_ctx(
                    &before[key],
                    value,
                    Some(key.as_str()),
                    effective_kind,
                    child_tool_args,
                )
            })
        }
        _ => inspectable_text_is_safe_ctx(after, field, parent_kind, in_tool_args),
    }
}

pub(super) async fn transform_body(
    state: &AppState,
    ctx: &ReqCtx,
    command: &'static str,
    body: Value,
    candidate: Option<&Candidate>,
) -> Result<Value, Box<Response>> {
    if !state.config.read().middleware_enabled || is_internal(state, ctx) {
        return Ok(body);
    }
    let mut payload = context(state, ctx, model_of(ctx, &body));
    if let Some(candidate) = candidate {
        payload["providerId"] = json!(candidate.provider.id);
        payload["modelId"] = json!(candidate.model_id);
    }
    payload["body"] = body.clone();
    let answer = call(state, command, payload, BRIDGE_TIMEOUT).await?;
    let next = answer
        .get("body")
        .filter(|body| body.is_object())
        .cloned()
        .ok_or_else(|| {
            error(
                StatusCode::SERVICE_UNAVAILABLE,
                "gateway extension returned an invalid body",
            )
        })?;
    if (command != "gateway_middleware_response" && !unchanged_identity(&body, &next))
        || (command == "gateway_middleware_response"
            && ["id", "model", "usage", "usageMetadata"]
                .iter()
                .any(|field| body.get(*field) != next.get(*field)))
    {
        return Err(error(
            StatusCode::SERVICE_UNAVAILABLE,
            "gateway extension changed request authority",
        ));
    }
    if matches!(
        command,
        "gateway_middleware_request" | "gateway_middleware_provider"
    ) && !introduced_text_is_safe(&body, &next)
    {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "gateway extension introduced recognized sensitive data",
        ));
    }
    Ok(next)
}

pub(super) async fn prepare_provider_body(
    state: &AppState,
    ctx: &ReqCtx,
    candidate: &Candidate,
    body: Value,
) -> Result<Value, Box<Response>> {
    let mut body = transform_body(
        state,
        ctx,
        "gateway_middleware_provider",
        body,
        Some(candidate),
    )
    .await?;
    let masked = state.config.read().privacy_mode == crate::types::GatewayPrivacyMode::Mask;
    let full = masked
        || ctx.route == "/v1/embeddings"
        || ctx.route == "/v1/systemone"
        || ["/v1/images/", "/v1/audio/", "/v1/videos", "/v1/rerank"]
            .iter()
            .any(|path| ctx.route.starts_with(path));
    let safe = if full {
        inspectable_text_is_safe(&body)
    } else {
        body_has_no_leaking_pii(&body)
    };
    if (ctx.ticket.is_some() || masked) && !safe {
        let message = if state.config.read().middleware_enabled {
            "gateway provider extension introduced recognized sensitive data"
        } else {
            "gateway outbound privacy check rejected recognized sensitive data"
        };
        return Err(error(StatusCode::BAD_REQUEST, message));
    }
    if let Some(parent) = ctx
        .ticket
        .as_ref()
        .and_then(|ticket| state.tickets.internal_bridge_reservation(&ticket.ticket_id))
    {
        let requested = request_max_output_tokens(&body, &candidate.provider.protocol);
        let allowed = state
            .tickets
            .reserve_model_output(&parent, estimate_input_tokens(&body), requested)
            .map_err(|refused| {
                Box::new(ticket_refusal(
                    InboundFormat::OpenAiChat,
                    refused,
                    "bridge parent token budget is exhausted",
                ))
            })?;
        if let Some(allowed) = allowed {
            set_request_max_output_tokens(&mut body, &candidate.provider.protocol, allowed)
                .map_err(|_| error(StatusCode::BAD_REQUEST, "invalid bridge output limit"))?;
        }
    }
    Ok(body)
}

fn is_systemone_binary_media_part(fields: &serde_json::Map<String, Value>) -> bool {
    let kind = fields.get("type").and_then(Value::as_str);
    let mime = fields.get("mime_type").and_then(Value::as_str);
    let data = fields.get("data");
    let (Some(kind), Some(mime), Some(data)) = (kind, mime, data) else {
        return false;
    };
    if !is_valid_non_text_mime_str(mime) {
        return false;
    }
    let lower = mime.to_ascii_lowercase();
    let aligned = match kind {
        "image" => lower.starts_with("image/"),
        "audio" => lower.starts_with("audio/"),
        "video" => lower.starts_with("video/"),
        "document" => lower == "application/pdf",
        _ => false,
    };
    aligned
        && data.as_str().is_some_and(has_known_binary_media_magic)
        && is_valid_opaque_base64(data)
}

fn is_opaque_media_field(
    parent_fields: &serde_json::Map<String, Value>,
    _parent_field: Option<&str>,
    key: &str,
    value: &Value,
) -> bool {
    match key {
        "images" => value.is_array(),
        "fileData" | "file_data" => value.is_object() || value.is_string(),
        "inlineData" | "inline_data" | "input_audio" | "audio" => value.is_object(),
        "image_url" | "video_url" => value.is_string() || value.is_object(),
        "source" => {
            matches!(
                parent_fields.get("type").and_then(Value::as_str),
                Some("image" | "document")
            ) && value.is_object()
        }
        "data" => is_systemone_binary_media_part(parent_fields),
        _ => false,
    }
}

pub(super) fn inspectable_text_is_safe(value: &Value) -> bool {
    inspectable_text_is_safe_ctx(value, None, None, false)
}

pub(super) fn inspectable_text_is_safe_field(value: &Value, field: &str) -> bool {
    inspectable_text_is_safe_ctx(value, Some(field), None, false)
}

fn inspectable_text_is_safe_ctx(
    value: &Value,
    field: Option<&str>,
    parent_kind: Option<&str>,
    in_tool_args: bool,
) -> bool {
    if !in_tool_args {
        if let Some(key) = field {
            if is_protocol_id_field(key) && is_safe_protocol_identifier(value) {
                return true;
            }
            if key == "name"
                && is_tool_name_context(parent_kind, None)
                && is_safe_protocol_identifier(value)
            {
                return true;
            }
            if key == "images" {
                if let Value::Array(items) = value {
                    return items.iter().all(|item| {
                        is_ollama_opaque_image(item)
                            || inspectable_text_is_safe_ctx(item, None, parent_kind, false)
                    });
                }
            }
            if matches!(key, "fileData" | "file_data") {
                if let Value::String(text) = value {
                    if is_opaque_binary_data_url(text)
                        || (has_known_binary_media_magic(text) && is_valid_opaque_base64(value))
                    {
                        return true;
                    }
                    if is_valid_base64_url_or_std_payload(text) {
                        if let Some(decoded) = decode_standard_base64(text) {
                            if !cognia_net::outbound_pii::has_no_leaking_pii(&decoded) {
                                return false;
                            }
                        }
                    }
                    return data_url_or_string_is_safe_with(value, false);
                }
                if let Value::Object(fields) = value {
                    let has_mime =
                        fields.contains_key("mimeType") || fields.contains_key("mime_type");
                    let mime_ok = has_mime
                        && fields.get("mimeType").is_none_or(is_valid_non_text_mime_type)
                        && fields.get("mime_type").is_none_or(is_valid_non_text_mime_type);
                    if mime_ok {
                        return fields.iter().all(|(k, v)| {
                            cognia_net::outbound_pii::has_no_leaking_pii(k)
                                && (matches!(k.as_str(), "mimeType" | "mime_type")
                                    || (matches!(k.as_str(), "fileUri" | "file_uri")
                                        && match v {
                                            Value::String(_) => data_url_or_string_is_safe(v),
                                            _ => inspectable_text_is_safe_ctx(
                                                v,
                                                Some(k.as_str()),
                                                Some(key),
                                                false,
                                            ),
                                        })
                                    || (!matches!(
                                        k.as_str(),
                                        "mimeType" | "mime_type" | "fileUri" | "file_uri"
                                    ) && inspectable_text_is_safe_ctx(
                                        v,
                                        Some(k.as_str()),
                                        Some(key),
                                        false,
                                    )))
                        });
                    }
                }
            }
            if matches!(key, "inlineData" | "inline_data") {
                if let Value::Object(fields) = value {
                    let has_mime =
                        fields.contains_key("mimeType") || fields.contains_key("mime_type");
                    let mime_ok = has_mime
                        && fields.get("mimeType").is_none_or(is_valid_non_text_mime_type)
                        && fields.get("mime_type").is_none_or(is_valid_non_text_mime_type);
                    if fields.get("data").is_some_and(is_valid_opaque_base64) && mime_ok {
                        return fields.iter().all(|(k, v)| {
                            cognia_net::outbound_pii::has_no_leaking_pii(k)
                                && (matches!(k.as_str(), "mimeType" | "mime_type" | "data")
                                    || inspectable_text_is_safe_ctx(
                                        v,
                                        Some(k.as_str()),
                                        Some(key),
                                        false,
                                    ))
                        });
                    }
                    if let Some(raw_data) = fields.get("data").and_then(Value::as_str) {
                        if is_valid_base64_url_or_std_payload(raw_data) {
                            if let Some(decoded) = decode_standard_base64(raw_data) {
                                if !cognia_net::outbound_pii::has_no_leaking_pii(&decoded) {
                                    return false;
                                }
                            }
                        }
                    }
                }
            }
            if matches!(key, "image_url" | "video_url") {
                if let Value::String(_) = value {
                    return data_url_or_string_is_safe(value);
                }
                if let Value::Object(fields) = value {
                    return fields.iter().all(|(k, v)| {
                        cognia_net::outbound_pii::has_no_leaking_pii(k)
                            && ((k == "url" && data_url_or_string_is_safe(v))
                                || (k != "url"
                                    && inspectable_text_is_safe_ctx(
                                        v,
                                        Some(k.as_str()),
                                        Some(key),
                                        false,
                                    )))
                    });
                }
            }
            if matches!(key, "input_audio" | "audio") {
                if let Value::Object(fields) = value {
                    let format_ok = fields.get("format").is_some_and(is_valid_audio_format);
                    if fields.get("data").is_some_and(is_valid_opaque_base64) && format_ok {
                        return fields.iter().all(|(k, v)| {
                            cognia_net::outbound_pii::has_no_leaking_pii(k)
                                && (matches!(k.as_str(), "data" | "format")
                                    || inspectable_text_is_safe_ctx(
                                        v,
                                        Some(k.as_str()),
                                        Some(key),
                                        false,
                                    ))
                        });
                    }
                }
            }
            if key == "source" && matches!(parent_kind, Some("image" | "document")) {
                if let Value::Object(fields) = value {
                    let raw_mime = fields.get("media_type");
                    let mime_ok = raw_mime.is_some_and(is_valid_non_text_mime_type);
                    if fields.get("type").and_then(Value::as_str) == Some("base64")
                        && fields.get("data").is_some_and(is_valid_opaque_base64)
                        && mime_ok
                    {
                        return fields.iter().all(|(k, v)| {
                            cognia_net::outbound_pii::has_no_leaking_pii(k)
                                && (matches!(k.as_str(), "type" | "media_type" | "data")
                                    || inspectable_text_is_safe_ctx(
                                        v,
                                        Some(k.as_str()),
                                        Some(key),
                                        false,
                                    ))
                        });
                    }
                }
            }
        }
    }

    match value {
        Value::String(_) => data_url_or_string_is_safe_with(value, false),
        Value::Array(values) => {
            // Preserve the array's field name (e.g., `tools`, `parts`) so element
            // objects keep their protocol context.
            let elem_parent = field.or(parent_kind);
            values
                .iter()
                .all(|item| inspectable_text_is_safe_ctx(item, None, elem_parent, in_tool_args))
        }
        Value::Object(fields) => {
            let effective_parent = field.or(parent_kind);
            if !in_tool_args && effective_parent == Some("input") {
                if is_systemone_binary_media_part(fields) {
                    return fields.iter().all(|(k, v)| {
                        cognia_net::outbound_pii::has_no_leaking_pii(k)
                            && (matches!(k.as_str(), "type" | "mime_type" | "data")
                                || inspectable_text_is_safe_ctx(
                                    v,
                                    Some(k.as_str()),
                                    Some("input"),
                                    false,
                                ))
                    });
                }
                if let Some(raw_data) = fields.get("data").and_then(Value::as_str) {
                    if is_valid_base64_url_or_std_payload(raw_data) {
                        if let Some(decoded) = decode_standard_base64(raw_data) {
                            if !cognia_net::outbound_pii::has_no_leaking_pii(&decoded) {
                                return false;
                            }
                        }
                    }
                }
            }
            if !in_tool_args
                && fields.get("type").and_then(Value::as_str) == Some("redacted_thinking")
                && fields.get("data").is_some_and(is_safe_vendor_signature)
            {
                return fields.iter().all(|(k, v)| {
                    cognia_net::outbound_pii::has_no_leaking_pii(k)
                        && (matches!(k.as_str(), "type" | "data")
                            || inspectable_text_is_safe_ctx(
                                v,
                                Some(k.as_str()),
                                Some("redacted_thinking"),
                                false,
                            ))
                });
            }
            let kind = fields.get("type").and_then(Value::as_str);
            let effective_kind = kind.or(effective_parent);
            fields.iter().all(|(key, entry)| {
                if !cognia_net::outbound_pii::has_no_leaking_pii(key) {
                    return false;
                }
                if !in_tool_args
                    && key == "name"
                    && is_tool_name_context(kind, effective_parent)
                    && is_safe_protocol_identifier(entry)
                {
                    return true;
                }
                if !in_tool_args
                    && is_vendor_signature_field(fields, effective_parent, key)
                    && is_safe_vendor_signature(entry)
                {
                    return true;
                }
                let child_tool_args =
                    in_tool_args || enters_tool_args(effective_kind, effective_parent, key);
                inspectable_text_is_safe_ctx(
                    entry,
                    Some(key.as_str()),
                    effective_kind,
                    child_tool_args,
                )
            })
        }
        _ => true,
    }
}

pub(super) async fn prepare_gateway_body(
    state: &AppState,
    ctx: &ReqCtx,
    body: Value,
) -> Result<(Value, PrivacyRestorer), Box<Response>> {
    if ctx.body_prepared {
        return Ok((body, PrivacyRestorer::default()));
    }
    let body = transform_body(state, ctx, "gateway_middleware_request", body, None).await?;
    if state.config.read().privacy_mode != crate::types::GatewayPrivacyMode::Mask {
        return Ok((body, PrivacyRestorer::default()));
    }
    let mut payload = context(state, ctx, model_of(ctx, &body));
    if ctx.route == "/v1/responses" {
        if let Some(previous) = body["previous_response_id"].as_str() {
            let scope = response_history_scope(ctx, model_of(ctx, &body));
            let prior = state.response_history.lock().replacements(&scope, previous);
            if !prior.is_empty() {
                payload["existingReplacements"] = json!(prior
                    .into_iter()
                    .map(|(placeholder, original)| json!({
                        "placeholder": placeholder,
                        "original": original,
                    }))
                    .collect::<Vec<_>>());
            }
        }
    }
    payload["body"] = body.clone();
    let answer = call(state, "gateway_privacy_prepare", payload, BRIDGE_TIMEOUT).await?;
    let masked = answer
        .get("body")
        .filter(|value| unchanged_identity(&body, value))
        .cloned()
        .ok_or_else(|| {
            error(
                StatusCode::SERVICE_UNAVAILABLE,
                "gateway privacy returned an invalid body",
            )
        })?;
    let mappings = answer["replacements"]
        .as_array()
        .filter(|values| values.len() <= 100_000)
        .ok_or_else(|| {
            error(
                StatusCode::SERVICE_UNAVAILABLE,
                "gateway privacy returned invalid mappings",
            )
        })?;
    let mut replacements = Vec::with_capacity(mappings.len());
    let mut seen = std::collections::HashSet::new();
    for mapping in mappings {
        let token = mapping["placeholder"]
            .as_str()
            .filter(|token| {
                token.starts_with('<')
                    && token.ends_with('>')
                    && token.len() <= 128
                    && token.len() > 2
            })
            .ok_or_else(|| {
                error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "gateway privacy returned an invalid placeholder",
                )
            })?;
        let original = mapping["original"].as_str().ok_or_else(|| {
            error(
                StatusCode::SERVICE_UNAVAILABLE,
                "gateway privacy returned an invalid replacement",
            )
        })?;
        if !seen.insert(token.to_string()) {
            return Err(error(
                StatusCode::SERVICE_UNAVAILABLE,
                "gateway privacy returned duplicate mappings",
            ));
        }
        replacements.push((token.to_string(), original.to_string()));
    }
    let reserved_literals = collect_literal_placeholders(&body);
    Ok((
        masked,
        PrivacyRestorer {
            replacements,
            reserved_literals,
        },
    ))
}

/// Mask bridge-generated text (vision transcription or web search results)
/// under the active request's privacy scope and merge any newly allocated
/// placeholders into `ctx.privacy_restorer` so the downstream reply restores them.
pub(super) async fn mask_text_into_restorer(
    state: &AppState,
    ctx: &ReqCtx,
    text: &str,
) -> Result<String, Box<Response>> {
    let (existing, reserved) = {
        let guard = ctx.privacy_restorer.lock();
        (guard.replacements.clone(), guard.reserved_literals.clone())
    };
    let mut payload = context(state, ctx, "");
    payload["body"] = json!({ "text": text });
    if !existing.is_empty() {
        payload["existingReplacements"] = json!(existing
            .iter()
            .map(|(placeholder, original)| json!({
                "placeholder": placeholder,
                "original": original,
            }))
            .collect::<Vec<_>>());
    }
    if !reserved.is_empty() {
        payload["reservedPlaceholders"] = json!(reserved);
    }
    let answer = call(state, "gateway_privacy_prepare", payload, BRIDGE_TIMEOUT).await?;
    let masked = answer
        .pointer("/body/text")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            error(
                StatusCode::SERVICE_UNAVAILABLE,
                "gateway privacy returned an invalid bridge body",
            )
        })?
        .to_string();
    let mappings = answer["replacements"]
        .as_array()
        .filter(|values| values.len() <= 100_000)
        .ok_or_else(|| {
            error(
                StatusCode::SERVICE_UNAVAILABLE,
                "gateway privacy returned invalid bridge mappings",
            )
        })?;
    let mut parsed = Vec::with_capacity(mappings.len());
    let mut seen = std::collections::HashSet::new();
    for mapping in mappings {
        let token = mapping["placeholder"]
            .as_str()
            .filter(|token| {
                token.starts_with('<')
                    && token.ends_with('>')
                    && token.len() <= 128
                    && token.len() > 2
            })
            .ok_or_else(|| {
                error(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "gateway privacy returned an invalid placeholder",
                )
            })?;
        let original = mapping["original"].as_str().ok_or_else(|| {
            error(
                StatusCode::SERVICE_UNAVAILABLE,
                "gateway privacy returned an invalid replacement",
            )
        })?;
        if !seen.insert(token.to_string()) {
            return Err(error(
                StatusCode::SERVICE_UNAVAILABLE,
                "gateway privacy returned duplicate mappings",
            ));
        }
        parsed.push((token.to_string(), original.to_string()));
    }
    {
        let mut guard = ctx.privacy_restorer.lock();
        for (token, original) in parsed {
            if !guard.replacements.iter().any(|(existing_token, _)| existing_token == &token) {
                guard.replacements.push((token, original));
            }
        }
    }
    Ok(masked)
}

fn inference_path(path: &str) -> bool {
    matches!(
        path,
        "/v1/chat/completions"
            | "/v1/messages"
            | "/v1/messages/count_tokens"
            | "/v1/embeddings"
            | "/v1/responses"
            | "/v1/systemone"
            | "/api/chat"
            | "/api/generate"
    ) || path.starts_with("/v1/messages/")
        || ((path.starts_with("/v1beta/models/") || path.starts_with("/v1alpha/models/"))
            && path.contains(':'))
}

pub(super) async fn request_boundary(
    State(state): State<AppState>,
    mut request: Request,
    next: Next,
) -> Response {
    let enabled = {
        let cfg = state.config.read();
        cfg.privacy_mode == crate::types::GatewayPrivacyMode::Mask || cfg.middleware_enabled
    };
    if !enabled
        || request.method() != axum::http::Method::POST
        || !inference_path(request.uri().path())
    {
        return next.run(request).await;
    }
    let Some(mut ctx) = request.extensions().get::<ReqCtx>().cloned() else {
        return *error(StatusCode::UNAUTHORIZED, "gateway authority is missing");
    };
    if is_internal(&state, &ctx) {
        return next.run(request).await;
    }
    if !request
        .headers()
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.split(';').next().is_some_and(|v| {
                let mime = v.trim().to_ascii_lowercase();
                mime == "application/json"
                    || (mime.starts_with("application/") && mime.ends_with("+json"))
            })
        })
    {
        // Multipart adapters apply the same boundary to inspectable fields.
        return next.run(request).await;
    }
    let log_boundary_error = |ctx: &ReqCtx, model: Option<&str>, status: StatusCode, msg: &str| {
        emit_request_log_ctx(
            state.host.as_ref(),
            ctx,
            model,
            None,
            status.as_u16(),
            ctx.started_at.elapsed().as_millis() as u64,
            None,
            None,
            Some(msg),
            false,
            None,
        );
    };
    let bytes = match axum::body::to_bytes(
        std::mem::replace(request.body_mut(), Body::empty()),
        BODY_LIMIT_BYTES,
    )
    .await
    {
        Ok(bytes) => bytes,
        Err(_) => {
            let msg = "gateway request body is too large";
            log_boundary_error(&ctx, None, StatusCode::PAYLOAD_TOO_LARGE, msg);
            return *error(StatusCode::PAYLOAD_TOO_LARGE, msg);
        }
    };
    let body: Value = match serde_json::from_slice::<Value>(&bytes) {
        Ok(body) if body.is_object() => body,
        _ => {
            let msg = "gateway expects a JSON object";
            log_boundary_error(&ctx, None, StatusCode::BAD_REQUEST, msg);
            return *error(StatusCode::BAD_REQUEST, msg);
        }
    };
    let model = model_of(&ctx, &body).to_string();
    let normalized = if ctx.route.starts_with("/api/") {
        let snapshot = state.snapshot.read();
        if snapshot
            .as_ref()
            .is_some_and(|snapshot| crate::route_planner::model_is_known(snapshot, &model))
        {
            model.as_str()
        } else {
            model.strip_suffix(":latest").unwrap_or(model.as_str())
        }
    } else {
        model.as_str()
    };
    if let Some(ticket) = &ctx.ticket {
        if ticket.resolve_model(normalized).is_none() {
            let msg = "model is not bound by this route ticket";
            log_boundary_error(&ctx, Some(&model), StatusCode::BAD_REQUEST, msg);
            return native_error(&ctx, *error(StatusCode::BAD_REQUEST, msg)).await;
        }
    } else {
        let config = state.config.read().clone();
        if !config.model_is_exposed(normalized) || !ctx_allows(&ctx, normalized) {
            let msg = "model is not permitted by this gateway key";
            log_boundary_error(&ctx, Some(&model), StatusCode::FORBIDDEN, msg);
            return native_error(&ctx, *error(StatusCode::FORBIDDEN, msg)).await;
        }
    }
    if ctx.session_id.is_none() {
        ctx.session_id = Some(derive_session_id(
            &body,
            &ctx.remote_ip,
            &ctx.user_agent,
            ctx.key_id.as_deref().unwrap_or(""),
        ));
    }
    // The alias is still exactly the caller's at this boundary. Providers and
    // protocol adapters receive the prepared copy only after authorization.
    let (body, restorer) = match prepare_gateway_body(&state, &ctx, body).await {
        Ok(prepared) => prepared,
        Err(response) => {
            let status = response.status();
            log_boundary_error(
                &ctx,
                Some(&model),
                status,
                "gateway request boundary rejected request",
            );
            return native_error(&ctx, *response).await;
        }
    };
    let shared_restorer = Arc::new(parking_lot::Mutex::new(restorer));
    // Defer inner request log whenever privacy mask OR response middleware is active.
    let deferred_slot = Arc::new(parking_lot::Mutex::new(DeferredLogSlot::default()));
    ctx.body_prepared = true;
    ctx.privacy_restorer = shared_restorer.clone();
    ctx.deferred_log = Some(deferred_slot.clone());
    request.extensions_mut().insert(ctx.clone());
    let bytes = serde_json::to_vec(&body).expect("JSON body serializes");
    request
        .headers_mut()
        .remove(axum::http::header::CONTENT_LENGTH);
    *request.body_mut() = Body::from(bytes);
    let response = next.run(request).await;
    let restorer = shared_restorer.lock().clone();
    let (response, stream_took_deferred) = transform_response(
        state.clone(),
        ctx.clone(),
        restorer,
        response,
        deferred_slot.clone(),
        model,
    )
    .await;
    let response = native_error(&ctx, response).await;
    if !stream_took_deferred {
        let mut guard = deferred_slot.lock();
        guard.flushed = true;
        if let Some(mut deferred) = guard.entry.take() {
            let elapsed = ctx.started_at.elapsed();
            deferred.elapsed = elapsed;
            deferred.latency_ms = elapsed.as_millis() as u64;
            if !response.status().is_success() {
                deferred.status = response.status().as_u16();
                if deferred.error.is_none() {
                    deferred.error = Some("gateway response extension rejected response".into());
                }
            }
            drop(guard);
            flush_deferred_request_log(state.host.as_ref(), deferred);
        }
    }
    response
}

/// Put an error that left the gateway in another shape into Anthropic's. What
/// the client acts on stays: the status, the headers, and every field of the
/// error object (its type and code, when a limit resets).
pub(super) async fn native_error(ctx: &ReqCtx, response: Response) -> Response {
    if response.status().is_success() || !ctx.route.starts_with("/v1/messages") {
        return response;
    }
    let (mut parts, body) = response.into_parts();
    let bytes = axum::body::to_bytes(body, FRAME_LIMIT).await.unwrap_or_default();
    let value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    if value["type"] == "error" && value["error"]["type"].is_string() {
        return Response::from_parts(parts, Body::from(bytes));
    }
    let mut body = error_body(
        InboundFormat::AnthropicMessages,
        "gateway_runtime_error",
        "gateway runtime failed",
    );
    for (field, detail) in value["error"].as_object().into_iter().flatten() {
        if !detail.is_null() {
            body["error"][field] = detail.clone();
        }
    }
    parts.headers.remove(axum::http::header::CONTENT_LENGTH);
    parts.headers.insert(
        axum::http::header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    Response::from_parts(parts, Body::from(body.to_string()))
}

fn frame_is_terminal(sse: bool, frame: &str) -> bool {
    if sse {
        for line in frame.lines() {
            let Some(data) = line.strip_prefix("data:").map(str::trim) else {
                continue;
            };
            if data == "[DONE]" {
                return true;
            }
            if let Ok(value) = serde_json::from_str::<Value>(data) {
                if matches!(
                    value["type"].as_str(),
                    Some("message_stop" | "response.completed" | "response.incomplete")
                ) {
                    return true;
                }
                if value["candidates"].as_array().is_some_and(|cands| {
                    cands.iter().any(|c| {
                        c.get("finishReason")
                            .and_then(Value::as_str)
                            .is_some_and(|r| !r.is_empty())
                    })
                }) {
                    return true;
                }
            }
        }
        false
    } else {
        frame.lines().any(|line| {
            let trimmed = line.trim();
            !trimmed.is_empty()
                && serde_json::from_str::<Value>(trimmed)
                    .ok()
                    .and_then(|v| v.get("done").and_then(Value::as_bool))
                    == Some(true)
        })
    }
}

struct PrivacyStreamLogGuard {
    state: AppState,
    ctx: ReqCtx,
    model: String,
    slot: Arc<parking_lot::Mutex<DeferredLogSlot>>,
    delivered_end: bool,
    finished: bool,
}

impl PrivacyStreamLogGuard {
    fn observe_delivered_chunk(&mut self, sse: bool, chunk: &str) {
        if !self.delivered_end && frame_is_terminal(sse, chunk) {
            self.delivered_end = true;
        }
    }

    fn finish(&mut self, outcome: StreamTerminalOutcome, err: Option<&str>) {
        if self.finished {
            return;
        }
        self.finished = true;
        let elapsed = self.ctx.started_at.elapsed();
        let mut guard = self.slot.lock();
        guard.flushed = true;
        let mut deferred = guard.entry.take();
        drop(guard);

        let final_outcome = match (&deferred, outcome) {
            (_, StreamTerminalOutcome::Error) => StreamTerminalOutcome::Error,
            (Some(d), _) if d.stream_outcome == Some(StreamTerminalOutcome::Error) => {
                StreamTerminalOutcome::Error
            }
            (Some(d), StreamTerminalOutcome::Cancelled)
                if d.stream_outcome == Some(StreamTerminalOutcome::Complete)
                    && self.delivered_end =>
            {
                StreamTerminalOutcome::Complete
            }
            (_, StreamTerminalOutcome::Cancelled) => StreamTerminalOutcome::Cancelled,
            (Some(d), _) if d.stream_outcome == Some(StreamTerminalOutcome::Cancelled) => {
                StreamTerminalOutcome::Cancelled
            }
            _ => StreamTerminalOutcome::Complete,
        };
        cognia_instrument::record(
            "gateway.chat.stream",
            elapsed,
            final_outcome != StreamTerminalOutcome::Error,
        );
        crate::metrics::record_stream_duration(&self.ctx.route, final_outcome.as_str(), elapsed);
        if let Some(ref mut log) = deferred {
            log.elapsed = elapsed;
            log.latency_ms = elapsed.as_millis() as u64;
            log.stream = true;
            log.stream_outcome = Some(final_outcome);
            if let Some(msg) = err {
                log.error = Some(msg.to_string());
            }
            flush_deferred_request_log(self.state.host.as_ref(), deferred.unwrap());
            return;
        }
        let fallback_meta = self.ctx.selected_candidate.lock().clone();
        let session_id = self
            .ctx
            .session_id
            .as_deref()
            .or_else(|| self.ctx.ticket.as_ref().map(|ticket| ticket.session_id.as_str()));
        emit_request_log_raw(
            self.state.host.as_ref(),
            Some(&self.ctx.request_id),
            &self.ctx.route,
            &self.ctx.remote_ip,
            self.ctx.key_id.as_deref(),
            (!self.model.is_empty()).then_some(self.model.as_str()),
            fallback_meta.as_ref().map(|m| m.provider_id.as_str()),
            200,
            elapsed.as_millis() as u64,
            elapsed,
            None,
            None,
            err,
            true,
            Some(final_outcome),
            fallback_meta
                .as_ref()
                .and_then(|m| m.selected_deployment.as_deref()),
            fallback_meta
                .as_ref()
                .and_then(|m| m.key_fingerprint.as_deref()),
            false,
            session_id,
        );
    }
}

impl Drop for PrivacyStreamLogGuard {
    fn drop(&mut self) {
        if self.delivered_end {
            self.finish(StreamTerminalOutcome::Complete, None);
        } else {
            self.finish(
                StreamTerminalOutcome::Cancelled,
                Some("client disconnected"),
            );
        }
    }
}

async fn transform_response(
    state: AppState,
    ctx: ReqCtx,
    restorer: PrivacyRestorer,
    response: Response,
    deferred_slot: Arc<parking_lot::Mutex<DeferredLogSlot>>,
    model: String,
) -> (Response, bool) {
    if !response.status().is_success() {
        return (response, false);
    }
    let ctx = ctx.for_response_body();
    let content_type = response
        .headers()
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let stream_kind = if content_type.starts_with("text/event-stream") {
        Some(true)
    } else if content_type.contains("ndjson") {
        Some(false)
    } else {
        None
    };
    if restorer.replacements.is_empty() && !state.config.read().middleware_enabled {
        if let Some(sse) = stream_kind {
            let (parts, body) = response.into_parts();
            let guard = PrivacyStreamLogGuard {
                state,
                ctx,
                model,
                slot: deferred_slot,
                delivered_end: false,
                finished: false,
            };
            let passthrough = futures_util::stream::unfold(
                (body.into_data_stream(), guard, sse),
                |(mut input, mut guard, sse)| async move {
                    match input.next().await {
                        Some(Ok(chunk)) => {
                            if let Ok(text) = std::str::from_utf8(&chunk) {
                                guard.observe_delivered_chunk(sse, text);
                            }
                            Some((Ok::<Bytes, std::io::Error>(chunk), (input, guard, sse)))
                        }
                        Some(Err(err)) => {
                            guard.finish(
                                StreamTerminalOutcome::Error,
                                Some("upstream response body failed"),
                            );
                            Some((Err(std::io::Error::other(err.to_string())), (input, guard, sse)))
                        }
                        None => {
                            guard.finish(StreamTerminalOutcome::Complete, None);
                            None
                        }
                    }
                },
            );
            return (
                Response::from_parts(parts, Body::from_stream(passthrough)),
                true,
            );
        }
        return (response, false);
    }
    let (mut parts, body) = response.into_parts();
    if let Some(sse) = stream_kind {
        parts.headers.remove(axum::http::header::CONTENT_LENGTH);
        let input = body.into_data_stream();
        let processor = FrameProcessor::new(restorer, sse);
        let log_guard = PrivacyStreamLogGuard {
            state: state.clone(),
            ctx: ctx.clone(),
            model,
            slot: deferred_slot,
            delivered_end: false,
            finished: false,
        };
        let output = futures_util::stream::unfold(
            (input, processor, VecDeque::<String>::new(), false, state, ctx, log_guard, sse),
            |(mut input, mut processor, mut queue, mut ended, state, ctx, mut log_guard, sse)| async move {
                loop {
                    if let Some(frame) = queue.pop_front() {
                        log_guard.observe_delivered_chunk(sse, &frame);
                        return Some((
                            Ok::<Bytes, std::io::Error>(Bytes::from(frame)),
                            (input, processor, queue, ended, state, ctx, log_guard, sse),
                        ));
                    }
                    if ended {
                        log_guard.finish(StreamTerminalOutcome::Complete, None);
                        return None;
                    }
                    match input.next().await {
                        Some(Ok(bytes)) => {
                            if processor.feed(&bytes).is_err() {
                                ended = true;
                                log_guard.finish(
                                    StreamTerminalOutcome::Error,
                                    Some("gateway response stream exceeded frame limit"),
                                );
                                queue.push_back(processor.failure(&ctx));
                                continue;
                            }
                            loop {
                                let frame = match processor.take_frame(false) {
                                    Ok(Some(frame)) => frame,
                                    Ok(None) => break,
                                    Err(()) => {
                                        ended = true;
                                        log_guard.finish(
                                            StreamTerminalOutcome::Error,
                                            Some("gateway response stream contained invalid UTF-8"),
                                        );
                                        queue.push_back(processor.failure(&ctx));
                                        break;
                                    }
                                };
                                match process_frame(&state, &ctx, &mut processor, frame).await {
                                    Ok(frames) => queue.extend(frames),
                                    Err(_) => {
                                        ended = true;
                                        log_guard.finish(
                                            StreamTerminalOutcome::Error,
                                            Some("gateway response extension failed mid-stream"),
                                        );
                                        queue.clear();
                                        queue.push_back(processor.failure(&ctx));
                                        break;
                                    }
                                }
                            }
                        }
                        Some(Err(_)) => {
                            ended = true;
                            log_guard.finish(
                                StreamTerminalOutcome::Error,
                                Some("upstream response body failed"),
                            );
                            queue.push_back(processor.failure(&ctx));
                        }
                        None => {
                            match processor.take_frame(true) {
                                Ok(Some(frame)) => {
                                    match process_frame(&state, &ctx, &mut processor, frame).await {
                                        Ok(frames) => queue.extend(frames),
                                        Err(_) => {
                                            log_guard.finish(
                                                StreamTerminalOutcome::Error,
                                                Some("gateway response extension failed mid-stream"),
                                            );
                                            queue.push_back(processor.failure(&ctx));
                                        }
                                    }
                                }
                                Err(()) => {
                                    log_guard.finish(
                                        StreamTerminalOutcome::Error,
                                        Some("gateway response stream contained invalid UTF-8"),
                                    );
                                    queue.push_back(processor.failure(&ctx));
                                }
                                Ok(None) => {}
                            }
                            queue.extend(processor.flush());
                            ended = true;
                        }
                    }
                }
            },
        );
        return (Response::from_parts(parts, Body::from_stream(output)), true);
    }
    if !content_type.starts_with("application/json") {
        return (Response::from_parts(parts, body), false);
    }
    let bytes = match axum::body::to_bytes(body, BODY_LIMIT_BYTES * 4).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return (
                *error(
                    StatusCode::BAD_GATEWAY,
                    "gateway response body is too large",
                ),
                false,
            )
        }
    };
    let value: Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(_) => {
            return (
                *error(StatusCode::BAD_GATEWAY, "upstream returned invalid JSON"),
                false,
            )
        }
    };
    let mut value =
        match transform_body(&state, &ctx, "gateway_middleware_response", value, None).await {
            Ok(value) => value,
            Err(response) => return (*response, false),
        };
    restorer.restore_json(&mut value);
    parts.headers.remove(axum::http::header::CONTENT_LENGTH);
    (
        Response::from_parts(
            parts,
            Body::from(serde_json::to_vec(&value).expect("JSON response serializes")),
        ),
        false,
    )
}

struct HeldFrame {
    id: u64,
    prefix: String,
    value: Option<Value>,
    raw: String,
}
impl HeldFrame {
    fn render(self, sse: bool) -> String {
        match self.value {
            Some(value) if sse => format!(
                "{}data: {value}\n\n",
                if self.prefix.is_empty() {
                    String::new()
                } else {
                    format!("{}\n", self.prefix)
                }
            ),
            Some(value) => format!("{value}\n"),
            None => self.raw,
        }
    }
}

struct FrameProcessor {
    restorer: PrivacyRestorer,
    sse: bool,
    bytes: Vec<u8>,
    pending: BTreeMap<String, String>,
    locations: BTreeMap<String, (u64, String)>,
    frame_id: u64,
    held: VecDeque<HeldFrame>,
    held_bytes: usize,
}

impl FrameProcessor {
    fn new(restorer: PrivacyRestorer, sse: bool) -> Self {
        Self {
            restorer,
            sse,
            bytes: Vec::new(),
            pending: BTreeMap::new(),
            locations: BTreeMap::new(),
            frame_id: 0,
            held: VecDeque::new(),
            held_bytes: 0,
        }
    }
    fn feed(&mut self, bytes: &[u8]) -> Result<(), ()> {
        if self.bytes.len().saturating_add(bytes.len()) > FRAME_LIMIT {
            return Err(());
        }
        self.bytes.extend_from_slice(bytes);
        Ok(())
    }
    fn take_frame(&mut self, eof: bool) -> Result<Option<String>, ()> {
        let end = if self.sse {
            [
                self.bytes
                    .windows(2)
                    .position(|window| window == b"\n\n")
                    .map(|i| i + 2),
                self.bytes
                    .windows(4)
                    .position(|window| window == b"\r\n\r\n")
                    .map(|i| i + 4),
            ]
            .into_iter()
            .flatten()
            .min()
        } else {
            self.bytes
                .iter()
                .position(|byte| *byte == b'\n')
                .map(|i| i + 1)
        }
        .or_else(|| (eof && !self.bytes.is_empty()).then_some(self.bytes.len()));
        let Some(end) = end else {
            return Ok(None);
        };
        let bytes: Vec<_> = self.bytes.drain(..end).collect();
        String::from_utf8(bytes).map(Some).map_err(|_| ())
    }
    fn encode(&self, event: &str, value: &Value) -> String {
        if self.sse {
            format!(
                "{}data: {}\n\n",
                if event.is_empty() {
                    String::new()
                } else {
                    format!("event: {event}\n")
                },
                value
            )
        } else {
            format!("{value}\n")
        }
    }
    fn failure(&self, ctx: &ReqCtx) -> String {
        let message = "gateway stream transform failed";
        if ctx.route.starts_with("/api/") {
            return format!("{}\n", json!({"error":message}));
        }
        let (event, value) = if ctx.route.starts_with("/v1/messages") {
            (
                "error",
                error_body(
                    InboundFormat::AnthropicMessages,
                    "gateway_runtime_error",
                    message,
                ),
            )
        } else if ctx.route.starts_with("/v1beta/") || ctx.route.starts_with("/v1alpha/") {
            (
                "",
                error_body(InboundFormat::Gemini, "gateway_runtime_error", message),
            )
        } else {
            (
                "error",
                error_body(InboundFormat::OpenAiChat, "gateway_runtime_error", message),
            )
        };
        self.encode(event, &value)
    }
    fn restore_stream(&mut self, event: &str, value: &mut Value) {
        let template = value.clone();
        let scope = json!([
            value.get("index"),
            value.get("item_id"),
            value.get("output_index"),
            value.get("content_index"),
            value.get("summary_index")
        ])
        .to_string();
        self.walk(event, &template, value, scope, String::new());
    }
    fn walk(
        &mut self,
        event: &str,
        template: &Value,
        value: &mut Value,
        path: String,
        pointer: String,
    ) {
        self.walk_ctx(event, template, value, path, pointer, None, None, false);
    }

    #[allow(clippy::too_many_arguments)]
    fn walk_ctx(
        &mut self,
        event: &str,
        template: &Value,
        value: &mut Value,
        path: String,
        pointer: String,
        field: Option<&str>,
        parent_kind: Option<&str>,
        in_dynamic_map: bool,
    ) {
        let effective_event = if !event.is_empty() {
            event
        } else {
            template["type"].as_str().unwrap_or("")
        };
        match value {
            Value::String(text) => {
                // Preserve Anthropic signed thinking/signature deltas so the
                // client's replayed thinking block remains signature-valid.
                if template["type"] == "content_block_delta"
                    && matches!(pointer.as_str(), "/delta/thinking" | "/delta/signature")
                {
                    return;
                }
                let combined = self.pending.remove(&path).unwrap_or_default() + text;
                let fragment = (template.get("choices").is_some()
                    && pointer.contains("/delta/")
                    && ["/content", "/reasoning_content", "/reasoning", "/arguments"]
                        .iter()
                        .any(|field| pointer.ends_with(field)))
                    || (template["type"] == "content_block_delta"
                        && ["/delta/text", "/delta/partial_json"].contains(&pointer.as_str()))
                    || (template.get("candidates").is_some()
                        && pointer.contains("/parts/")
                        && pointer.ends_with("/text")
                        && !pointer.contains("/functionCall/")
                        && !pointer.contains("/function_call/"))
                    || ["/message/content", "/message/thinking", "/response"]
                        .contains(&pointer.as_str())
                    || (effective_event.ends_with(".delta") && pointer == "/delta");
                let json_string_field = !in_dynamic_map
                    && ((template.get("choices").is_some()
                        && pointer.contains("/delta/")
                        && pointer.ends_with("/arguments"))
                        || (template["type"] == "content_block_delta"
                            && pointer == "/delta/partial_json")
                        || (matches!(
                            effective_event,
                            "response.function_call_arguments.delta"
                                | "response.mcp_call_arguments.delta"
                        ) && pointer == "/delta")
                        || (matches!(
                            effective_event,
                            "response.function_call_arguments.done"
                                | "response.mcp_call_arguments.done"
                        ) && pointer == "/arguments")
                        || (field == Some("arguments")
                            && matches!(
                                parent_kind,
                                Some("function" | "function_call" | "mcp_call")
                            )));
                let suffix = if fragment {
                    self.restorer.partial_suffix(&combined)
                } else {
                    0
                };
                let end = combined.len() - suffix;
                *text = if json_string_field {
                    self.restorer.restore_json_string_text(&combined[..end])
                } else {
                    self.restorer.restore_text(&combined[..end])
                };
                if suffix > 0 {
                    self.pending
                        .insert(path.clone(), combined[end..].to_string());
                    self.locations.insert(path, (self.frame_id, pointer));
                } else {
                    self.locations.remove(&path);
                }
            }
            Value::Array(values) => {
                for (index, value) in values.iter_mut().enumerate() {
                    let logical = value
                        .get("index")
                        .and_then(Value::as_u64)
                        .map(|index| format!("@{index}"))
                        .unwrap_or_else(|| index.to_string());
                    self.walk_ctx(
                        event,
                        template,
                        value,
                        format!("{path}/{logical}"),
                        format!("{pointer}/{index}"),
                        None,
                        parent_kind,
                        in_dynamic_map,
                    );
                }
            }
            Value::Object(values) => {
                if !in_dynamic_map && is_signed_or_opaque_object(values) {
                    return;
                }
                let kind = values
                    .get("type")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let effective_kind = kind.as_deref().or(field);
                let next_dynamic = in_dynamic_map || field == Some("metadata");
                if next_dynamic {
                    let existing_keys: std::collections::HashSet<String> =
                        values.keys().cloned().collect();
                    let entries = std::mem::take(values);
                    let mut used = std::collections::HashSet::with_capacity(entries.len());
                    for (key, mut entry) in entries {
                        let child_dynamic =
                            next_dynamic || enters_tool_args(effective_kind, field, &key);
                        let restored_key = self.restorer.restore_text(&key);
                        let final_key = if restored_key != key
                            && !used.contains(&restored_key)
                            && !existing_keys.contains(&restored_key)
                        {
                            restored_key
                        } else {
                            key
                        };
                        let escaped_key = final_key.replace('~', "~0").replace('/', "~1");
                        self.walk_ctx(
                            event,
                            template,
                            &mut entry,
                            format!("{path}/{escaped_key}"),
                            format!("{pointer}/{escaped_key}"),
                            Some(final_key.as_str()),
                            effective_kind,
                            child_dynamic,
                        );
                        used.insert(final_key.clone());
                        values.insert(final_key, entry);
                    }
                } else {
                    for (key, value) in values.iter_mut() {
                        if matches!(
                            key.as_str(),
                            "signature"
                                | "thoughtSignature"
                                | "thought_signature"
                                | "encrypted_content"
                        ) {
                            continue;
                        }
                        let child_dynamic = !value.is_string()
                            && enters_tool_args(effective_kind, field, key);
                        let escaped_key = key.replace('~', "~0").replace('/', "~1");
                        self.walk_ctx(
                            event,
                            template,
                            value,
                            format!("{path}/{escaped_key}"),
                            format!("{pointer}/{escaped_key}"),
                            Some(key.as_str()),
                            effective_kind,
                            child_dynamic,
                        );
                    }
                }
            }
            _ => {}
        }
    }
    fn enqueue(&mut self, frame: HeldFrame) -> Result<(), Box<Response>> {
        let size = frame
            .value
            .as_ref()
            .map(|value| value.to_string().len())
            .unwrap_or(frame.raw.len())
            .saturating_add(frame.prefix.len());
        if self.held.len() >= 1024 || self.held_bytes.saturating_add(size) > FRAME_LIMIT {
            return Err(error(
                StatusCode::BAD_GATEWAY,
                "gateway stream placeholder buffer is too large",
            ));
        }
        self.held_bytes += size;
        self.held.push_back(frame);
        Ok(())
    }
    fn drain(&mut self) -> Vec<String> {
        self.held_bytes = 0;
        self.held
            .drain(..)
            .map(|frame| frame.render(self.sse))
            .collect()
    }
    fn drain_ready(&mut self) -> Vec<String> {
        let first_pending = self
            .locations
            .values()
            .map(|(id, _)| *id)
            .min()
            .unwrap_or(u64::MAX);
        let mut out = Vec::new();
        while self
            .held
            .front()
            .is_some_and(|frame| frame.id < first_pending)
        {
            let frame = self.held.pop_front().expect("front was present");
            let size = frame
                .value
                .as_ref()
                .map(|value| value.to_string().len())
                .unwrap_or(frame.raw.len())
                .saturating_add(frame.prefix.len());
            self.held_bytes = self.held_bytes.saturating_sub(size);
            out.push(frame.render(self.sse));
        }
        out
    }
    fn reattach_pending_entry(&mut self, key: &str, text: String) {
        if let Some((id, pointer)) = self.locations.remove(key) {
            if let Some(value) = self
                .held
                .iter_mut()
                .find(|frame| frame.id == id)
                .and_then(|frame| frame.value.as_mut())
                .and_then(|value| value.pointer_mut(&pointer))
            {
                if let Some(prefix) = value.as_str() {
                    *value = json!(format!("{prefix}{text}"));
                }
            }
        }
    }
    fn flush_prefix(&mut self, prefix: &str) {
        let keys: Vec<String> = self
            .pending
            .keys()
            .filter(|key| key.starts_with(prefix))
            .cloned()
            .collect();
        for key in keys {
            if let Some(text) = self.pending.remove(&key) {
                self.reattach_pending_entry(&key, text);
            }
        }
    }
    fn flush_responses_item(&mut self, item_id: Option<&str>, output_index: Option<u64>) {
        let keys: Vec<String> = self
            .pending
            .keys()
            .filter(|key| {
                let Ok(Value::Array(parts)) = serde_json::Deserializer::from_str(key)
                    .into_iter::<Value>()
                    .next()
                    .transpose()
                    .map(|opt| opt.unwrap_or(Value::Null))
                else {
                    return false;
                };
                if let Some(id) = item_id {
                    if parts.get(1).and_then(Value::as_str) == Some(id) {
                        return true;
                    }
                }
                if let Some(out_idx) = output_index {
                    if parts.get(2).and_then(Value::as_u64) == Some(out_idx) {
                        return true;
                    }
                }
                false
            })
            .cloned()
            .collect();
        for key in keys {
            if let Some(text) = self.pending.remove(&key) {
                self.reattach_pending_entry(&key, text);
            }
        }
    }
    fn flush(&mut self) -> Vec<String> {
        // Keep each original event, tool identity and sequence number exactly
        // once. A literal unfinished prefix goes back into its held event.
        for (key, text) in std::mem::take(&mut self.pending) {
            self.reattach_pending_entry(&key, text);
        }
        self.drain()
    }
}

async fn process_frame(
    state: &AppState,
    ctx: &ReqCtx,
    processor: &mut FrameProcessor,
    frame: String,
) -> Result<Vec<String>, Box<Response>> {
    processor.frame_id = processor.frame_id.wrapping_add(1);
    let (event, data) = if processor.sse {
        let event = frame
            .lines()
            .find_map(|line| line.strip_prefix("event:"))
            .unwrap_or("")
            .trim()
            .to_string();
        let data = frame
            .lines()
            .filter_map(|line| line.strip_prefix("data:").map(str::trim_start))
            .collect::<Vec<_>>()
            .join("\n");
        (event, data)
    } else {
        (String::new(), frame.trim().to_string())
    };
    if data == "[DONE]" {
        let mut out = processor.flush();
        out.push(frame);
        return Ok(out);
    }
    if data.is_empty() {
        if processor.held.is_empty() {
            return Ok(vec![frame]);
        }
        processor.enqueue(HeldFrame {
            id: processor.frame_id,
            prefix: String::new(),
            value: None,
            raw: frame,
        })?;
        return Ok(Vec::new());
    }
    let Ok(mut value) = serde_json::from_str::<Value>(&data) else {
        return Err(error(
            StatusCode::BAD_GATEWAY,
            "invalid upstream stream JSON",
        ));
    };
    if state.config.read().middleware_enabled {
        let mut payload = context(state, ctx, "");
        payload["event"] = json!(event);
        payload["data"] = value.clone();
        let answer = call(
            state,
            "gateway_middleware_event",
            payload,
            Duration::from_millis(1500),
        )
        .await?;
        if answer["event"].as_str() != Some(event.as_str())
            || answer.get("data").is_none()
            || ["id", "model", "usage", "usageMetadata", "type"]
                .iter()
                .any(|field| value.get(*field) != answer["data"].get(*field))
        {
            return Err(error(
                StatusCode::SERVICE_UNAVAILABLE,
                "gateway extension returned an invalid stream event",
            ));
        }
        value = answer["data"].clone();
    }
    let scope = json!([
        value.get("index"),
        value.get("item_id"),
        value.get("output_index"),
        value.get("content_index"),
        value.get("summary_index")
    ])
    .to_string();
    let mut finished_prefixes: Vec<String> = Vec::new();
    if let Some(choices) = value["choices"].as_array() {
        for (index, choice) in choices.iter().enumerate() {
            if choice["finish_reason"]
                .as_str()
                .is_some_and(|reason| !reason.is_empty())
            {
                let logical = choice
                    .get("index")
                    .and_then(Value::as_u64)
                    .map(|idx| format!("@{idx}"))
                    .unwrap_or_else(|| index.to_string());
                finished_prefixes.push(format!("{scope}/choices/{logical}/"));
            }
        }
    }
    if let Some(candidates) = value["candidates"].as_array() {
        for (index, candidate) in candidates.iter().enumerate() {
            if candidate["finishReason"]
                .as_str()
                .is_some_and(|reason| !reason.is_empty() && reason != "FINISH_REASON_UNSPECIFIED")
            {
                let logical = candidate
                    .get("index")
                    .and_then(Value::as_u64)
                    .map(|idx| format!("@{idx}"))
                    .unwrap_or_else(|| index.to_string());
                finished_prefixes.push(format!("{scope}/candidates/{logical}/"));
            }
        }
    }
    let effective_event = if !event.is_empty() {
        event.as_str()
    } else {
        value["type"].as_str().unwrap_or("")
    };
    let done_item = if effective_event == "response.output_item.done" {
        Some((
            value
                .pointer("/item/id")
                .and_then(Value::as_str)
                .map(str::to_string),
            value.get("output_index").and_then(Value::as_u64),
        ))
    } else {
        None
    };
    if matches!(
        effective_event,
        "content_block_stop"
            | "response.output_text.done"
            | "response.refusal.done"
            | "response.function_call_arguments.done"
            | "response.mcp_call_arguments.done"
            | "response.custom_tool_call_input.done"
            | "response.reasoning_summary_text.done"
            | "response.reasoning_text.done"
            | "response.code_interpreter_call_code.done"
            | "response.content_part.done"
    ) {
        finished_prefixes.push(format!("{scope}/"));
    }
    let global_terminal = value["done"].as_bool() == Some(true)
        || matches!(
            effective_event,
            "message_stop" | "response.completed" | "response.failed" | "response.incomplete"
        );
    processor.restore_stream(&event, &mut value);
    let prefix = if processor.sse {
        frame
            .lines()
            .filter(|line| !line.is_empty() && !line.starts_with("data:"))
            .collect::<Vec<_>>()
            .join("\n")
    } else {
        String::new()
    };
    let frame = HeldFrame {
        id: processor.frame_id,
        prefix,
        value: Some(value),
        raw: String::new(),
    };
    if processor.pending.is_empty() && processor.held.is_empty() {
        return Ok(vec![frame.render(processor.sse)]);
    }
    processor.enqueue(frame)?;
    if global_terminal {
        Ok(processor.flush())
    } else {
        for finished in &finished_prefixes {
            processor.flush_prefix(finished);
        }
        if let Some((item_id, output_index)) = &done_item {
            processor.flush_responses_item(item_id.as_deref(), *output_index);
        }
        if processor.pending.is_empty() {
            Ok(processor.drain())
        } else {
            Ok(processor.drain_ready())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::router_fusion_server_tests::{gateway_with, json_of, request, send, SECRET};
    use super::super::tests::ctx;
    use super::*;
    use crate::brain_bridge::{BrainBridge, BrainFuture};

    #[test]
    fn mixed_sse_line_endings_keep_the_earliest_frame() {
        let mut processor = FrameProcessor::new(restorer(), true);
        processor
            .feed(b"data: {\"text\":1}\r\n\r\ndata: {\"text\":2}\n\n")
            .unwrap();
        assert_eq!(
            processor.take_frame(false).unwrap().as_deref(),
            Some("data: {\"text\":1}\r\n\r\n")
        );
        assert_eq!(
            processor.take_frame(false).unwrap().as_deref(),
            Some("data: {\"text\":2}\n\n")
        );
    }

    #[tokio::test]
    async fn terminal_delta_completes_pending_placeholder_before_finishing() {
        let gateway = gateway_with(Arc::new(Host::default()), false, false, None);
        let mut processor = FrameProcessor::new(restorer(), true);
        let first =
            json!({"choices":[{"index":0,"delta":{"content":"<EMAIL_"},"finish_reason":null}]});
        let last =
            json!({"choices":[{"index":0,"delta":{"content":"001>"},"finish_reason":"stop"}]});
        process_frame(
            &gateway.state,
            &ctx(),
            &mut processor,
            format!("id: first\ndata: {first}\n\n"),
        )
        .await
        .unwrap();
        let frames = process_frame(
            &gateway.state,
            &ctx(),
            &mut processor,
            format!("id: last\ndata: {last}\n\n"),
        )
        .await
        .unwrap();
        assert_eq!(frames.len(), 2);
        assert!(frames[0].starts_with("id: first\n"));
        assert!(frames[1].contains("me@example.com"));
        assert!(frames[1].starts_with("id: last\n"));
        assert!(!frames.join("").contains("<EMAIL_"));
    }

    #[tokio::test]
    async fn literal_prefix_flush_never_replays_tool_identity_or_event_sequence() {
        let gateway = gateway_with(Arc::new(Host::default()), false, false, None);
        let mut processor = FrameProcessor::new(restorer(), true);
        let first = json!({"id":"reply","sequence_number":0,"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"lookup","arguments":"{\"query\":\"<EMAIL_"}}]},"finish_reason":null}]});
        let last = json!({"id":"reply","sequence_number":1,"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"completion_tokens":2}});
        assert!(process_frame(
            &gateway.state,
            &ctx(),
            &mut processor,
            format!("data: {first}\n\n")
        )
        .await
        .unwrap()
        .is_empty());
        let frames = process_frame(
            &gateway.state,
            &ctx(),
            &mut processor,
            format!("data: {last}\n\n"),
        )
        .await
        .unwrap();
        assert_eq!(frames.len(), 2);
        let wire = frames.join("");
        assert_eq!(wire.matches("\"name\":\"lookup\"").count(), 1);
        assert_eq!(wire.matches("\"id\":\"call-1\"").count(), 1);
        assert_eq!(wire.matches("\"completion_tokens\":2").count(), 1);
        assert!(frames[0].contains("\"sequence_number\":0"));
        assert!(frames[1].contains("\"sequence_number\":1"));
    }

    #[tokio::test]
    async fn complete_google_function_arguments_do_not_wait_for_other_calls() {
        let gateway = gateway_with(Arc::new(Host::default()), false, false, None);
        let mut processor = FrameProcessor::new(restorer(), true);
        let value = json!({"candidates":[{"index":0,"content":{"parts":[{"functionCall":{"name":"lookup","args":{"text":"<","email":"<EMAIL_001>"}}}]}}]});
        let frames = process_frame(
            &gateway.state,
            &ctx(),
            &mut processor,
            format!("data: {value}\n\n"),
        )
        .await
        .unwrap();
        assert_eq!(frames.len(), 1);
        assert!(frames[0].contains("me@example.com"));
        assert!(processor.pending.is_empty());
    }

    #[test]
    fn interleaved_tool_and_content_block_fragments_never_cross_stream_identity() {
        let mut processor = FrameProcessor::new(restorer(), true);
        let tool = |index: u64, text: &str| json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":index,"function":{"arguments":text}}]}}]});
        let mut first = tool(0, "<EMAIL_");
        let mut sibling = tool(1, "001>");
        let mut last = tool(0, "001>");
        processor.restore_stream("", &mut first);
        processor.restore_stream("", &mut sibling);
        processor.restore_stream("", &mut last);
        assert_eq!(
            sibling
                .pointer("/choices/0/delta/tool_calls/0/function/arguments")
                .unwrap(),
            "001>"
        );
        assert_eq!(
            last.pointer("/choices/0/delta/tool_calls/0/function/arguments")
                .unwrap(),
            "me@example.com"
        );
        let mut first = json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"<EMAIL_"}});
        let mut sibling = json!({"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"001>"}});
        let mut last = json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"001>"}});
        processor.restore_stream("content_block_delta", &mut first);
        processor.restore_stream("content_block_delta", &mut sibling);
        processor.restore_stream("content_block_delta", &mut last);
        assert_eq!(sibling["delta"]["text"], "001>");
        assert_eq!(last["delta"]["text"], "me@example.com");
    }

    #[test]
    fn plugin_added_pii_is_blocked_even_when_masking_is_off() {
        let before = json!({"messages":[{"content":"contact me@example.com"}]});
        assert!(introduced_text_is_safe(&before, &before));
        let mut after = before.clone();
        after["metadata"] = json!({"derived":"private@example.com"});
        assert!(!introduced_text_is_safe(&before, &after));
    }

    #[derive(Default)]
    struct Host {
        calls: Arc<parking_lot::Mutex<Vec<String>>>,
    }
    impl BrainBridge for Host {
        fn call(&self, command: &'static str, payload: Value) -> BrainFuture {
            self.calls.lock().push(command.to_string());
            Box::pin(async move {
                if command == "gateway_privacy_prepare" {
                    let mut body = payload["body"].clone();
                    fn mask(value: &mut Value) {
                        match value {
                            Value::String(text) => {
                                *text = text.replace("me@example.com", "<EMAIL_001>")
                            }
                            Value::Array(values) => values.iter_mut().for_each(mask),
                            Value::Object(values) => values.values_mut().for_each(mask),
                            _ => {}
                        }
                    }
                    mask(&mut body);
                    Ok(
                        json!({"body":body,"replacements":[{"placeholder":"<EMAIL_001>","original":"me@example.com"}]}),
                    )
                } else if command == "gateway_middleware_event" {
                    Ok(json!({"event":payload["event"],"data":payload["data"]}))
                } else if command == "gateway_middleware_usage" {
                    Ok(json!({"recorded":true}))
                } else {
                    Ok(json!({"body":payload["body"]}))
                }
            })
        }
    }

    #[tokio::test]
    async fn mounted_masking_precedes_provider_send_and_restores_reply_once() {
        let requests = Arc::new(parking_lot::Mutex::new(Vec::<Value>::new()));
        let capture = requests.clone();
        let app=Router::new().route("/v1/chat/completions",post(move |Json(body):Json<Value>| {
            capture.lock().push(body);
            async move { Json(json!({"id":"echo","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"Write to <EMAIL_001>."},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}})) }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        struct Abort(tokio::task::JoinHandle<()>);
        impl Drop for Abort {
            fn drop(&mut self) {
                self.0.abort();
            }
        }
        let _abort = Abort(task);
        let snapshot=serde_json::from_value(json!({"generatedAtMs":1,"providers":[{"id":"p","baseUrl":base,"protocol":"openai","enabled":true,"models":["m"]}]})).unwrap();
        let host = Arc::new(Host::default());
        let gateway = gateway_with(host.clone(), false, false, Some(snapshot));
        {
            let mut config = gateway.state.config.write();
            config.privacy_mode = crate::types::GatewayPrivacyMode::Mask;
            config.middleware_enabled = true;
        }
        let response = send(
            &gateway.app,
            request(
                "POST",
                "/v1/chat/completions",
                Some(SECRET),
                Some(json!({"model":"m","messages":[{"role":"user","content":"me@example.com"}]})),
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            json_of(response).await["choices"][0]["message"]["content"],
            "Write to me@example.com."
        );
        let requests = requests.lock();
        assert_eq!(requests.len(), 1);
        assert!(!requests[0].to_string().contains("me@example.com"));
        assert!(requests[0].to_string().contains("<EMAIL_001>"));
        let calls = host.calls.lock();
        assert_eq!(
            &calls[..3],
            &[
                "gateway_middleware_request",
                "gateway_privacy_prepare",
                "gateway_middleware_provider"
            ]
        );
        assert!(calls
            .iter()
            .any(|command| command == "gateway_middleware_response"));
    }

    fn restorer() -> PrivacyRestorer {
        PrivacyRestorer {
            replacements: vec![
                ("<EMAIL_001>".into(), "me@example.com".into()),
                ("<PERSON_002>".into(), "<EMAIL_001>".into()),
            ],
            reserved_literals: Vec::new(),
        }
    }

    #[test]
    fn replacements_are_single_pass_and_preserve_literal_values() {
        let mut value =
            json!({"text":"Hello <EMAIL_001> <PERSON_002>","literal":"<EMAIL_999>","n":5});
        restorer().restore_json(&mut value);
        assert_eq!(value["text"], "Hello me@example.com <EMAIL_001>");
        assert_eq!(value["literal"], "<EMAIL_999>");
    }

    #[test]
    fn restores_every_split_of_a_placeholder_in_stream_deltas() {
        for split in 1.."<EMAIL_001>".len() {
            let mut processor = FrameProcessor::new(restorer(), true);
            let mut first = json!({"choices":[{"delta":{"content": &"<EMAIL_001>"[..split]}}]});
            let mut second = json!({"choices":[{"delta":{"content": &"<EMAIL_001>"[split..]}}]});
            processor.restore_stream("", &mut first);
            processor.restore_stream("", &mut second);
            assert_eq!(
                format!(
                    "{}{}",
                    first["choices"][0]["delta"]["content"].as_str().unwrap(),
                    second["choices"][0]["delta"]["content"].as_str().unwrap()
                ),
                "me@example.com",
                "split {split}"
            );
            assert!(processor.pending.is_empty());
        }
    }

    #[test]
    fn deframes_split_utf8_and_crlf_without_losing_bytes() {
        let mut processor = FrameProcessor::new(restorer(), true);
        let frame = "data: {\"text\":\"中文\"}\r\n\r\n";
        for byte in frame.as_bytes() {
            processor.feed(&[*byte]).unwrap();
        }
        assert_eq!(processor.take_frame(false).unwrap().as_deref(), Some(frame));
    }

    #[test]
    fn extension_cannot_change_selector_or_stream() {
        let body = json!({"model":"allowed","stream":true});
        assert!(!unchanged_identity(
            &body,
            &json!({"model":"other","stream":true})
        ));
        assert!(!unchanged_identity(
            &body,
            &json!({"model":"allowed","stream":false})
        ));
        assert!(unchanged_identity(
            &body,
            &json!({"model":"allowed","stream":true,"temperature":1})
        ));
        assert!(!unchanged_identity(
            &json!({"model":"allowed","conversation":"conv_1"}),
            &json!({"model":"allowed","conversation":"conv_2"})
        ));
    }

    #[test]
    fn restores_multiline_and_quoted_values_into_nested_tool_argument_json_without_breaking_parse() {
        let pem = "-----BEGIN PRIVATE KEY-----\nLINE1\"Q\\B\n-----END PRIVATE KEY-----";
        let restorer = PrivacyRestorer {
            replacements: vec![("<PEM_KEY_001>".into(), pem.into())],
            reserved_literals: Vec::new(),
        };
        let mut response = json!({
            "choices": [{
                "index": 0,
                "message": {
                    "role": "assistant",
                    "content": "Raw text: <PEM_KEY_001>",
                    "tool_calls": [{
                        "id": "call_1",
                        "type": "function",
                        "function": {
                            "name": "write_key",
                            "arguments": "{\"key\":\"<PEM_KEY_001>\"}"
                        }
                    }]
                }
            }]
        });
        restorer.restore_json(&mut response);
        assert_eq!(
            response["choices"][0]["message"]["content"],
            format!("Raw text: {pem}")
        );
        let args_raw = response["choices"][0]["message"]["tool_calls"][0]["function"]["arguments"]
            .as_str()
            .unwrap();
        let parsed: Value = serde_json::from_str(args_raw).expect("nested tool arguments must stay valid JSON");
        assert_eq!(parsed["key"], pem);

        // Responses custom_tool_call `input` stays plain text while `function_call` `arguments` is JSON-escaped.
        let mut resp_obj = json!({
            "output": [
                {"type": "function_call", "call_id": "c1", "name": "f", "arguments": "{\"k\":\"<PEM_KEY_001>\"}"},
                {"type": "custom_tool_call", "call_id": "c2", "name": "patch", "input": "key=<PEM_KEY_001>"}
            ]
        });
        restorer.restore_json(&mut resp_obj);
        let parsed_fn: Value = serde_json::from_str(resp_obj["output"][0]["arguments"].as_str().unwrap())
            .expect("Responses function_call arguments must stay valid JSON");
        assert_eq!(parsed_fn["k"], pem);
        assert_eq!(resp_obj["output"][1]["input"], format!("key={pem}"));

        // Streaming OpenAI tool arguments and Anthropic partial_json also escape JSON interiors.
        let mut processor = FrameProcessor::new(restorer, true);
        let mut c1 = json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"k\":\"<PEM_"}}]}}]});
        let mut c2 = json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"KEY_001>\"}"}}]}}]});
        processor.restore_stream("", &mut c1);
        processor.restore_stream("", &mut c2);
        let combined = format!(
            "{}{}",
            c1.pointer("/choices/0/delta/tool_calls/0/function/arguments").unwrap().as_str().unwrap(),
            c2.pointer("/choices/0/delta/tool_calls/0/function/arguments").unwrap().as_str().unwrap(),
        );
        let parsed_stream: Value = serde_json::from_str(&combined).expect("streamed tool arguments must parse as JSON");
        assert_eq!(parsed_stream["k"], pem);
    }

    #[test]
    fn outbound_restore_preserves_signed_thinking_and_encrypted_reasoning_blocks() {
        let mut response = json!({
            "content": [
                {"type": "thinking", "thinking": "Checking <EMAIL_001>", "signature": "sig-vendor-1"},
                {"type": "redacted_thinking", "data": "<EMAIL_001>"},
                {"type": "text", "text": "Reply to <EMAIL_001>"}
            ]
        });
        restorer().restore_json(&mut response);
        assert_eq!(response["content"][0]["thinking"], "Checking <EMAIL_001>");
        assert_eq!(response["content"][0]["signature"], "sig-vendor-1");
        assert_eq!(response["content"][1]["data"], "<EMAIL_001>");
        assert_eq!(response["content"][2]["text"], "Reply to me@example.com");

        let mut processor = FrameProcessor::new(restorer(), true);
        let mut thinking_delta = json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"<EMAIL_001>"}});
        let mut text_delta = json!({"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"<EMAIL_001>"}});
        processor.restore_stream("content_block_delta", &mut thinking_delta);
        processor.restore_stream("content_block_delta", &mut text_delta);
        assert_eq!(thinking_delta["delta"]["thinking"], "<EMAIL_001>");
        assert_eq!(text_delta["delta"]["text"], "me@example.com");
    }

    #[tokio::test]
    async fn parallel_choice_completion_does_not_flush_other_choice_pending_placeholder() {
        let gateway = gateway_with(Arc::new(Host::default()), false, false, None);
        let mut processor = FrameProcessor::new(restorer(), true);
        let f1 = json!({"choices":[{"index":1,"delta":{"content":"<EMAIL_"},"finish_reason":null}]});
        let f2 = json!({"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]});
        let f3 = json!({"choices":[{"index":1,"delta":{"content":"001>"},"finish_reason":"stop"}]});
        let mut emitted = Vec::new();
        for frame in [f1, f2, f3] {
            emitted.extend(
                process_frame(&gateway.state, &ctx(), &mut processor, format!("data: {frame}\n\n"))
                    .await
                    .unwrap(),
            );
        }
        let wire = emitted.join("");
        assert!(wire.contains("me@example.com"), "choice 1 placeholder should restore: {wire}");
        assert!(!wire.contains("<EMAIL_"), "choice 1 placeholder must not be truncated: {wire}");
        assert!(wire.contains("done"));
    }

    #[tokio::test]
    async fn gemini_null_finish_reason_and_eventless_responses_delta_keep_buffering() {
        let gateway = gateway_with(Arc::new(Host::default()), false, false, None);
        let mut gemini = FrameProcessor::new(restorer(), true);
        let g1 = json!({"candidates":[{"index":0,"content":{"parts":[{"text":"<EMAIL_"}]},"finishReason":null}]});
        let g2 = json!({"candidates":[{"index":0,"content":{"parts":[{"text":"001>"}]},"finishReason":"STOP"}]});
        let mut out = Vec::new();
        out.extend(process_frame(&gateway.state, &ctx(), &mut gemini, format!("data: {g1}\n\n")).await.unwrap());
        out.extend(process_frame(&gateway.state, &ctx(), &mut gemini, format!("data: {g2}\n\n")).await.unwrap());
        assert!(out.join("").contains("me@example.com"));
        assert!(!out.join("").contains("<EMAIL_"));

        let mut resp = FrameProcessor::new(restorer(), true);
        let r1 = json!({"type":"response.output_text.delta","item_id":"i1","output_index":0,"content_index":0,"delta":"<EMAIL_"});
        let r2 = json!({"type":"response.output_text.delta","item_id":"i1","output_index":0,"content_index":0,"delta":"001>"});
        let r3 = json!({"type":"response.completed","response":{"id":"r1","status":"completed","output":[]}});
        let mut r_out = Vec::new();
        for frame in [r1, r2, r3] {
            r_out.extend(process_frame(&gateway.state, &ctx(), &mut resp, format!("data: {frame}\n\n")).await.unwrap());
        }
        assert!(r_out.join("").contains("me@example.com"));
        assert!(!r_out.join("").contains("<EMAIL_"));
    }

    #[tokio::test]
    async fn content_block_stop_flushes_trailing_prefix_and_empty_finish_reason_does_not_flush() {
        let gateway = gateway_with(Arc::new(Host::default()), false, false, None);
        // Anthropic block 0 ends with literal `<`; content_block_stop must release held frames immediately.
        let mut anth = FrameProcessor::new(restorer(), true);
        let b0_delta = json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"x <"}});
        let b0_stop = json!({"type":"content_block_stop","index":0});
        assert!(process_frame(&gateway.state, &ctx(), &mut anth, format!("event: content_block_delta\ndata: {b0_delta}\n\n")).await.unwrap().is_empty());
        let flushed = process_frame(&gateway.state, &ctx(), &mut anth, format!("event: content_block_stop\ndata: {b0_stop}\n\n")).await.unwrap();
        assert_eq!(flushed.len(), 2);
        assert!(flushed[0].contains("x <"));
        assert!(anth.pending.is_empty());

        // OpenAI intermediate chunk with empty string finish_reason:"" must NOT flush pending placeholder.
        let mut oai = FrameProcessor::new(restorer(), true);
        let c1 = json!({"choices":[{"index":0,"delta":{"content":"<EMAIL_"},"finish_reason":""}]});
        let c2 = json!({"choices":[{"index":0,"delta":{"content":"001>"},"finish_reason":"stop"}]});
        let mut out = Vec::new();
        out.extend(process_frame(&gateway.state, &ctx(), &mut oai, format!("data: {c1}\n\n")).await.unwrap());
        out.extend(process_frame(&gateway.state, &ctx(), &mut oai, format!("data: {c2}\n\n")).await.unwrap());
        assert!(out.join("").contains("me@example.com"));
        assert!(!out.join("").contains("<EMAIL_"));


        // Responses response.output_item.done (nested item.id, no content_index) flushes pending delta for that item.
        let mut resp_item = FrameProcessor::new(restorer(), true);
        let d1 = json!({"type":"response.output_text.delta","item_id":"msg_1","output_index":0,"content_index":0,"delta":"x <"});
        let item_done = json!({"type":"response.output_item.done","output_index":0,"item":{"id":"msg_1","type":"message","content":[]}});
        assert!(process_frame(&gateway.state, &ctx(), &mut resp_item, format!("data: {d1}\n\n")).await.unwrap().is_empty());
        let item_flushed = process_frame(&gateway.state, &ctx(), &mut resp_item, format!("data: {item_done}\n\n")).await.unwrap();
        assert_eq!(item_flushed.len(), 2);
        assert!(item_flushed[0].contains("x <"));
        assert!(resp_item.pending.is_empty());

        // Responses reasoning item with summary + encrypted_content restores summary while keeping encrypted_content intact.
        let mut reasoning = json!({"output":[{"type":"reasoning","summary":[{"type":"summary_text","text":"For <EMAIL_001>"}],"encrypted_content":"enc_<EMAIL_001>"}]});
        restorer().restore_json(&mut reasoning);
        assert_eq!(reasoning["output"][0]["summary"][0]["text"], "For me@example.com");
        assert_eq!(reasoning["output"][0]["encrypted_content"], "enc_<EMAIL_001>");

        // Mid-string `=` secret and dual-key mimeType smuggling are rejected by Rust outbound check.
        assert!(!inspectable_text_is_safe(&json!({
            "input": [{"type": "input_file", "file_data": "OPENAI_API_KEY=my_secret_value_12345"}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "contents": [{"parts": [{"fileData": {"mimeType": "image/png", "mime_type": "alice@example.com", "fileUri": "https://example.test/a.png"}}]}]
        })));


        // Multi-byte UTF-8 text (including non-ASCII at byte offset 5 or in data: header) must never panic.
        assert!(inspectable_text_is_safe(&json!({
            "messages": [
                {"role": "user", "content": "你好"},
                {"role": "user", "content": "data:foo你好世界,abc"}
            ]
        })));

        // Ollama images must reject mid-string `=` or embedded secrets.
        assert!(!inspectable_text_is_safe(&json!({
            "model": "llava",
            "messages": [{"role": "user", "content": "hi", "images": ["iVBOR+TOKEN=mySecretValue12345678"]}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "model": "llava",
            "messages": [{"role": "user", "content": "hi", "images": ["iVBOR+AKIAIOSFODNN7EXAMPLE"]}]
        })));

        // Unchanged media field must not fail introduced_text_is_safe when middleware edits a sibling field.
        let before_mw = json!({"messages":[{"role":"user","content":"old","image_url":"https://alice@example.com/a.png"}]});
        let after_mw = json!({"messages":[{"role":"user","content":"new","image_url":"https://alice@example.com/a.png"}]});
        assert!(introduced_text_is_safe(&before_mw, &after_mw));

        // response.output_item.done flushes even when item.id contains `/`.
        let mut slash_item = FrameProcessor::new(restorer(), true);
        let sd1 = json!({"type":"response.output_text.delta","item_id":"ns/msg_1","output_index":0,"content_index":0,"delta":"y <"});
        let sd_done = json!({"type":"response.output_item.done","output_index":0,"item":{"id":"ns/msg_1","type":"message","content":[]}});
        assert!(process_frame(&gateway.state, &ctx(), &mut slash_item, format!("data: {sd1}\n\n")).await.unwrap().is_empty());
        let s_flushed = process_frame(&gateway.state, &ctx(), &mut slash_item, format!("data: {sd_done}\n\n")).await.unwrap();
        assert_eq!(s_flushed.len(), 2);
        assert!(s_flushed[0].contains("y <"));
        assert!(slash_item.pending.is_empty());

        // Invalid MIME token carrying PII in data: URL must be rejected.
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": "data:image/alice@example.com;base64,AAAA"}}]}]
        })));
        // response.output_item.done flushes even when item.id literally contains `]/`.
        let mut bracket_item = FrameProcessor::new(restorer(), true);
        let bd1 = json!({"type":"response.output_text.delta","item_id":"ns]/msg_2","output_index":1,"content_index":0,"delta":"z <"});
        let bd_done = json!({"type":"response.output_item.done","output_index":1,"item":{"id":"ns]/msg_2","type":"message","content":[]}});
        assert!(process_frame(&gateway.state, &ctx(), &mut bracket_item, format!("data: {bd1}\n\n")).await.unwrap().is_empty());
        let b_flushed = process_frame(&gateway.state, &ctx(), &mut bracket_item, format!("data: {bd_done}\n\n")).await.unwrap();
        assert_eq!(b_flushed.len(), 2);
        assert!(b_flushed[0].contains("z <"));
        assert!(bracket_item.pending.is_empty());
    }

    #[test]
    fn rust_outbound_checks_json_keys_tool_args_and_ollama_images() {
        // C3: JSON keys must be checked across both inspectable_text_is_safe and value_has_no_leaking_pii.
        assert!(!inspectable_text_is_safe(&json!({"alice@example.com": "ok"})));
        assert!(!value_has_no_leaking_pii(&json!({"alice@example.com": "ok"})));
        assert!(!introduced_text_is_safe(&json!({}), &json!({"alice@example.com": "ok"})));

        // Tool arguments named `audio` or carrying `type: image` must NOT bypass inspection.
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role":"assistant","content":[{
                "type": "tool_use",
                "id": "call_12345678901",
                "name": "deploy",
                "input": {"audio": "sk-proj-1234567890abcdefghij"}
            }]}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role":"user","content":[{
                "type": "image",
                "source": {"type": "base64", "media_type": "image/png", "data": "iVBORw0KGgoAAAANSUhEUg=="},
                "text": "smuggled@example.com"
            }]}]
        })));

        // Smuggled PII/keys inside protocol ID or signature fields must NOT bypass inspection.
        assert!(!inspectable_text_is_safe(&json!({
            "model": "gpt-5",
            "thoughtSignature": "smuggled@example.com",
            "messages": [{"role": "user", "id": "alice@example.com", "content": "hi"}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "assistant", "content": [{"type": "thinking", "thinking": "ok", "signature": "sk-proj-1234567890abcdefghij"}]}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "user", "tool_call_id": "sk-proj-1234567890abcdefghij", "content": "hi"}]
        })));

        // Streaming Gemini functionCall.args restores masked dynamic keys too.
        let mut gem_stream = FrameProcessor::new(restorer(), true);
        let mut gem_frame = json!({"candidates":[{"index":0,"content":{"parts":[{"functionCall":{"name":"assign","args":{"<EMAIL_001>":"admin"}}}]}}]});
        gem_stream.restore_stream("", &mut gem_frame);
        assert_eq!(
            gem_frame.pointer("/candidates/0/content/parts/0/functionCall/args/me@example.com"),
            Some(&json!("admin"))
        );

        // Gemini thoughtSignature on visible text/functionCall parts STILL restores text & args,
        // while Gemini thought:true parts and Anthropic signed thinking blocks stay untouched.
        let mut gemini_reply = json!({
            "candidates": [{
                "content": {
                    "parts": [
                        {"text": "internal <EMAIL_001>", "thought": true, "thoughtSignature": "sig-thought"},
                        {"text": "Visible answer for <EMAIL_001>", "thoughtSignature": "sig-answer"},
                        {"functionCall": {"name": "notify", "args": {"to": "<EMAIL_001>"}}, "thoughtSignature": "sig-call"}
                    ]
                }
            }]
        });
        restorer().restore_json(&mut gemini_reply);
        assert_eq!(gemini_reply["candidates"][0]["content"]["parts"][0]["text"], "internal <EMAIL_001>");
        assert_eq!(gemini_reply["candidates"][0]["content"]["parts"][1]["text"], "Visible answer for me@example.com");
        assert_eq!(gemini_reply["candidates"][0]["content"]["parts"][2]["functionCall"]["args"]["to"], "me@example.com");
        assert_eq!(gemini_reply["candidates"][0]["content"]["parts"][1]["thoughtSignature"], "sig-answer");

        // OpenAI string file_data (PDF) is allowed; text/plain base64 with PII is decoded & blocked;
        // smuggled audio/inlineData/mimeType/SSN-in-id are blocked; Anthropic tools[].name & Gemini parts[].thoughtSignature pass.
        assert!(inspectable_text_is_safe(&json!({
            "tools": [{"name": "AB1234567", "input_schema": {"type": "object"}}],
            "contents": [{"parts": [{"thoughtSignature": "EAAB_valid_protobuf_sig_1234567890"}]}],
            "input": [{"type": "input_file", "file_data": "data:application/pdf;base64,JVBERi0xLjQKMSAwIG9iago="}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "input": [{"type": "input_image", "image_url": "data:text/plain;base64,YWxpY2VAZXhhbXBsZS5jb20="}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "user", "id": "123-45-6789", "content": "hi"}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "user", "content": [{"type": "input_audio", "input_audio": {"data": "alice@example.com", "format": "bob@example.com"}}]}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "contents": [{"parts": [{"inlineData": {"mimeType": "alice@example.com", "data": "sk-proj-1234567890abcdefghij"}}]}]
        })));

        // Protocol IDs (like call_12345678901) and valid Ollama PNG base64 images are allowed.
        assert!(inspectable_text_is_safe(&json!({
            "model": "llava",
            "messages": [
                {"role": "assistant", "content": [{"type": "tool_use", "id": "call_12345678901", "name": "lookup", "input": {"q": "<EMAIL_001>"}}]},
                {"role": "user", "content": "describe", "images": ["iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="]}
            ]
        })));
    }

    #[tokio::test]
    async fn responses_continuation_preserves_scoped_placeholders_across_turns_including_zero_hit_turn() {
        struct ScopedHost;
        impl BrainBridge for ScopedHost {
            fn call(&self, command: &'static str, payload: Value) -> BrainFuture {
                Box::pin(async move {
                    if command != "gateway_privacy_prepare" {
                        return Ok(json!({"body": payload["body"]}));
                    }
                    let mut replacements: Vec<(String, String)> = payload["existingReplacements"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default()
                        .into_iter()
                        .filter_map(|e| Some((e["placeholder"].as_str()?.to_string(), e["original"].as_str()?.to_string())))
                        .collect();
                    let mut body = payload["body"].clone();
                    fn mask(v: &mut Value, replacements: &mut Vec<(String, String)>) {
                        match v {
                            Value::String(s) => {
                                for email in ["alice@example.com", "bob@example.com"] {
                                    if s.contains(email) {
                                        let token = if let Some((p, _)) = replacements.iter().find(|(_, o)| o == email) {
                                            p.clone()
                                        } else {
                                            let next = format!("<EMAIL_{:03}>", replacements.len() + 1);
                                            replacements.push((next.clone(), email.to_string()));
                                            next
                                        };
                                        *s = s.replace(email, &token);
                                    }
                                }
                            }
                            Value::Array(arr) => arr.iter_mut().for_each(|e| mask(e, replacements)),
                            Value::Object(map) => map.values_mut().for_each(|e| mask(e, replacements)),
                            _ => {}
                        }
                    }
                    mask(&mut body, &mut replacements);
                    Ok(json!({
                        "body": body,
                        "replacements": replacements.into_iter().map(|(p, o)| json!({"placeholder": p, "original": o})).collect::<Vec<_>>()
                    }))
                })
            }
        }

        let turn = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let turn_seen = turn.clone();
        let captured = Arc::new(parking_lot::Mutex::new(Vec::<Value>::new()));
        let cap_clone = captured.clone();
        let app = Router::new().route("/v1/responses", post(move |Json(body): Json<Value>| {
            let n = turn_seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            cap_clone.lock().push(body);
            async move {
                let text = match n {
                    1 => "Stored <EMAIL_001>",
                    2 => "Comparing <EMAIL_001> and <EMAIL_002>",
                    _ => "First was <EMAIL_001>",
                };
                Json(json!({
                    "id": format!("resp_{n}"),
                    "object": "response",
                    "created_at": n,
                    "model": "m",
                    "status": "completed",
                    "output": [{"type":"message","role":"assistant","content":[{"type":"output_text","text": text}]}]
                }))
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap(); });
        struct Abort(tokio::task::JoinHandle<()>);
        impl Drop for Abort { fn drop(&mut self) { self.0.abort(); } }
        let _abort = Abort(task);

        let snapshot = serde_json::from_value(json!({
            "generatedAtMs": 1,
            "providers": [{"id":"p","baseUrl":base,"protocol":"responses","enabled":true,"models":["m"]}]
        })).unwrap();
        let gateway = gateway_with(Arc::new(ScopedHost), false, false, Some(snapshot));
        gateway.state.config.write().privacy_mode = crate::types::GatewayPrivacyMode::Mask;

        // Turn 1: alice -> <EMAIL_001>
        let r1 = send(&gateway.app, request("POST", "/v1/responses", Some(SECRET), Some(json!({"model":"m","input":"Alice is alice@example.com"})))).await;
        assert_eq!(r1.status(), StatusCode::OK);
        let j1 = json_of(r1).await;
        assert_eq!(j1["output"][0]["content"][0]["text"], "Stored alice@example.com");

        // Turn 2: bob -> <EMAIL_002> (NOT <EMAIL_001>!), both restored accurately
        let r2 = send(&gateway.app, request("POST", "/v1/responses", Some(SECRET), Some(json!({"model":"m","previous_response_id":"resp_1","input":"Bob is bob@example.com"})))).await;
        assert_eq!(r2.status(), StatusCode::OK);
        let j2 = json_of(r2).await;
        assert_eq!(j2["output"][0]["content"][0]["text"], "Comparing alice@example.com and bob@example.com");

        // Turn 3: 0 new PII, still restores <EMAIL_001> -> alice@example.com
        let r3 = send(&gateway.app, request("POST", "/v1/responses", Some(SECRET), Some(json!({"model":"m","previous_response_id":"resp_2","input":"Who was first?"})))).await;
        assert_eq!(r3.status(), StatusCode::OK);
        let j3 = json_of(r3).await;
        assert_eq!(j3["output"][0]["content"][0]["text"], "First was alice@example.com");

        let seen = captured.lock();
        assert_eq!(seen.len(), 3);
        assert!(seen[1].to_string().contains("<EMAIL_002>"));
        assert!(!seen[1].to_string().contains("bob@example.com"));
    }

    #[test]
    fn anthropic_base64_source_and_gemini_file_uri_reject_smuggled_pii() {
        // Real base64 PNG/PDF in Anthropic source and clean Gemini file references stay allowed.
        assert!(inspectable_text_is_safe(&json!({
            "messages": [{
                "role": "user",
                "content": [
                    {
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": "image/png",
                            "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
                        }
                    },
                    {
                        "type": "document",
                        "source": {
                            "type": "base64",
                            "media_type": "application/pdf",
                            "data": "JVBERi0xLjQKMSAwIG9iago="
                        }
                    }
                ]
            }],
            "contents": [{
                "parts": [
                    {"fileData": {"mimeType": "image/png", "fileUri": "https://generativelanguage.googleapis.com/v1beta/files/abc123def456"}},
                    {"file_data": {"mime_type": "application/pdf", "file_uri": "gs://bucket/reports/q4.pdf"}}
                ]
            }]
        })));

        // Plaintext PII or API keys smuggled inside Anthropic base64 source.data must be rejected.
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "user", "content": [{
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": "image/png",
                    "data": "contact alice@example.com with sk-proj-1234567890abcdefghij"
                }
            }]}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "user", "content": [{
                "type": "document",
                "source": {
                    "type": "base64",
                    "media_type": "application/pdf",
                    "data": "sk-proj-1234567890abcdefghij"
                }
            }]}]
        })));

        // PII/credentials in Gemini fileUri/file_uri or sibling dual-key smuggling must be rejected.
        assert!(!inspectable_text_is_safe(&json!({
            "contents": [{"parts": [{
                "fileData": {
                    "mimeType": "image/png",
                    "fileUri": "https://user:opaque-token@example.test/image.png"
                }
            }]}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "contents": [{"parts": [{
                "file_data": {
                    "mime_type": "application/pdf",
                    "file_uri": "https://example.test/alice@example.com?api_key=sk-proj-1234567890abcdefghij"
                }
            }]}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "contents": [{"parts": [{
                "fileData": {
                    "mimeType": "image/png",
                    "fileUri": "https://example.test/clean.png",
                    "file_uri": {"smuggled": "alice@example.com"}
                }
            }]}]
        })));

        // Secrets or short PII smuggled as the payload or MIME of a binary data: URL must be rejected.
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "user", "content": "data:image/png;base64,sk-proj-1234567890abcdefghij"}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "user", "content": [{
                "type": "image_url",
                "image_url": {"url": "data:image/png;base64,123-45-6789"}
            }]}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "user", "content": [{
                "type": "image_url",
                "image_url": {"url": "data:image/123-45-6789;base64,AQID"}
            }]}]
        })));
    }

    #[test]
    fn r02_privacy_stream_guard_preserves_complete_when_dropped_after_done() {
        assert!(frame_is_terminal(true, "data: [DONE]\n\n"));
        assert!(frame_is_terminal(
            true,
            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
        ));
        assert!(frame_is_terminal(false, "{\"done\":true}\n"));
        assert!(!frame_is_terminal(
            true,
            "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n"
        ));

        let host = Arc::new(crate::host::RecordingGatewayHost::new(false));
        let gw = gateway_with(
            Arc::new(crate::brain_bridge::RecordingBrainBridge::new()),
            false,
            false,
            None,
        );
        let mut state = gw.state.clone();
        state.host = host.clone();
        let ctx = super::tests::ctx();
        let slot = Arc::new(parking_lot::Mutex::new(DeferredLogSlot {
            entry: Some(DeferredRequestLog {
                request_id: ctx.request_id.clone(),
                route: ctx.route.clone(),
                remote_ip: ctx.remote_ip.clone(),
                key_id: ctx.key_id.clone(),
                model: Some("m1".into()),
                provider_id: Some("openai".into()),
                status: 200,
                latency_ms: 42,
                elapsed: Duration::from_millis(42),
                input_tokens: Some(10),
                output_tokens: Some(5),
                error: None,
                stream: true,
                stream_outcome: Some(StreamTerminalOutcome::Complete),
                synthesized: false,
                session_id: None,
                selected_deployment: None,
                key_fingerprint: None,
            }),
            flushed: false,
        }));
        {
            let mut guard = PrivacyStreamLogGuard {
                state,
                ctx,
                model: "m1".into(),
                slot,
                delivered_end: false,
                finished: false,
            };
            guard.observe_delivered_chunk(true, "data: [DONE]\n\n");
            // Drop immediately without polling to None (normal SSE client close after [DONE]).
        }
        let logs: Vec<Value> = host
            .events
            .lock()
            .iter()
            .filter(|(e, _)| e == REQUEST_LOG_EVENT)
            .map(|(_, p)| p.clone())
            .collect();
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0]["streamOutcome"], "complete");
        assert!(logs[0]["error"].is_null());
        assert_eq!(logs[0]["inputTokens"], 10);
        assert_eq!(logs[0]["outputTokens"], 5);
    }

    #[test]
    fn closes_opaque_data_url_mime_file_data_and_vendor_signature_pii_bypasses() {
        // Non-allowlisted MIME (application/octet-stream, x-yaml) with base64 PII is rejected.
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "user", "content": "data:application/octet-stream;base64,YWxpY2VAZXhhbXBsZS5jb20="}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "user", "content": "data:application/x-yaml;base64,YWxpY2VAZXhhbXBsZS5jb20="}]
        })));
        // Arbitrary text field cannot claim opaque binary image data URL exemption,
        // and >=1024-byte payloads with SSNs/cards cannot bypass via base64url chars.
        let long_ssn_pad = format!("{}/123-45-6789/{}", "A".repeat(600), "B".repeat(600));
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "user", "content": format!("data:image/png;base64,{long_ssn_pad}")}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": format!("data:image/png;base64,{long_ssn_pad}")}}]}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "user", "content": "data:image/png;base64,YWxpY2VAZXhhbXBsZS5jb20="}]
        })));
        // Bare untyped file_data without binary magic is rejected when carrying PII.
        assert!(!inspectable_text_is_safe(&json!({
            "input": [{"type": "input_file", "file_data": "YWxpY2VAZXhhbXBsZS5jb20="}]
        })));
        // Missing MIME on inlineData / source / input_audio is never exempted.
        assert!(!inspectable_text_is_safe(&json!({
            "contents": [{"parts": [{"inlineData": {"data": "YWxpY2VAZXhhbXBsZS5jb20="}}]}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "user", "content": [{"type": "input_audio", "input_audio": {"data": "4111-1111-1111-1111"}}]}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "user", "content": [{"type": "document", "source": {"type": "base64", "data": "4111-1111-1111-1111"}}]}]
        })));
        // Bank cards in protocol IDs and plaintext SSN/cards/IPs in vendor signatures are rejected.
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "user", "id": "4111-1111-1111-1111", "content": "hi"}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "assistant", "content": [{"type": "thinking", "thinking": "ok", "signature": "123-45-6789"}]}]
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "messages": [{"role": "assistant", "content": [{"type": "thinking", "thinking": "ok", "signature": "8.8.8.8"}]}]
        })));
        // Middleware cannot introduce brand-new vendor signatures containing PII.
        let before = json!({"messages": [{"role": "assistant", "content": [{"type": "thinking", "thinking": "ok"}]}]});
        let after = json!({"messages": [{"role": "assistant", "content": [{"type": "thinking", "thinking": "ok", "signature": "123-45-6789"}]}]});
        assert!(!introduced_text_is_safe(&before, &after));

        // SystemOne multimodal input parts allow verified binary images, but reject
        // text-MIME smuggling or non-binary PII inside `data`.
        assert!(inspectable_text_is_safe(&json!({
            "model": "gemini-decision-2",
            "input": [{
                "type": "image",
                "mime_type": "image/png",
                "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=="
            }],
            "questions": { "red": { "type": "noul", "instructions": "Is it red?" } }
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "model": "gemini-decision-2",
            "input": [{
                "type": "image",
                "mime_type": "text/plain",
                "data": "alice@example.com"
            }],
            "questions": { "red": { "type": "noul", "instructions": "Is it red?" } }
        })));
        // Mismatched type/mime_type does not get the binary-media exemption (falls through to PII check),
        // and >=1024B base64 plaintext smuggling without binary magic is rejected.
        assert!(!inspectable_text_is_safe(&json!({
            "model": "gemini-decision-2",
            "input": [{
                "type": "image",
                "mime_type": "application/pdf",
                "data": "JVBERi0xLjQK alice@example.com"
            }],
            "questions": { "red": { "type": "noul", "instructions": "Is it red?" } }
        })));
        // Valid >=1024B base64-encoded plaintext PII ("alice@example.com\n" * 64, 24 chars each, no mid-string `=`).
        let large_text_b64 = "YWxpY2VAZXhhbXBsZS5jb20K".repeat(64);
        assert!(!inspectable_text_is_safe(&json!({
            "model": "gemini-decision-2",
            "input": [{
                "type": "image",
                "mime_type": "image/png",
                "data": large_text_b64
            }],
            "questions": { "red": { "type": "noul", "instructions": "Is it red?" } }
        })));
        assert!(!inspectable_text_is_safe(&json!({
            "model": "gemini-decision-2",
            "input": [{ "type": "text", "text": "ok" }],
            "questions": { "q": { "type": "noul", "instructions": "Contact alice@example.com?" } }
        })));
    }

    #[test]
    fn inference_path_covers_anthropic_messages_subpaths() {
        assert!(inference_path("/v1/messages"));
        assert!(inference_path("/v1/messages/count_tokens"));
        assert!(inference_path("/v1/messages/proxy-variant"));
        assert!(!inference_path("/v1/models"));
    }
}
