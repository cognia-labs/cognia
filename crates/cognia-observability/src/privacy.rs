//! The privacy gate for native V1 producers (ADR-0102 §5).
//!
//! This is a port of `packages/logging/src/privacy-manifest.ts`, not a second
//! policy: the manifest version, key lists, replacement token, text patterns and
//! the 30-minute local debug session are the same values, and the shared fixture
//! corpus under `packages/logging/src/schemas/privacy-fixtures/` is replayed by
//! both suites. A Tauri- or CLI-written event must be redacted exactly as a
//! renderer-written one, or an incident assembled from both would leak through
//! whichever half is weaker.

use std::collections::BTreeSet;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::event::{ObservabilityCapturePolicy, ObservabilityEventV1, ObservabilityPayload};

/// Versioned key/pattern manifest. `version` is stamped into every event's
/// `privacy.redactionVersion` so a reader can tell which rules produced it.
///
/// Serialize-only by design: the manifest is compiled in, never read from disk
/// or the network. A deserializable manifest would be an injection point for
/// weakening redaction from outside the binary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ClientPrivacyManifest {
    pub version: &'static str,
    /// Keys whose *values* are product content. Removed outright unless a local
    /// debug session is active; the path is reported in `removedFields`.
    pub blocked_content_keys: &'static [&'static str],
    /// Keys whose values are credentials. Always replaced, never kept, and
    /// never reported as "removed" — the field still exists, its value does not.
    pub secret_keys: &'static [&'static str],
    pub replacement: &'static str,
}

pub const CLIENT_PRIVACY_MANIFEST_V1: ClientPrivacyManifest = ClientPrivacyManifest {
    version: "privacy-v1-2026-08-01",
    blocked_content_keys: &[
        "prompt",
        "prompts",
        "messages",
        "messageContent",
        "input",
        "output",
        "toolInput",
        "toolOutput",
        "fileBody",
        "fileContent",
        "requestBody",
        "responseBody",
    ],
    secret_keys: &[
        "password",
        "passwd",
        "pwd",
        "token",
        "accessToken",
        "refreshToken",
        "secret",
        "apiKey",
        "authorization",
        "cookie",
        "clientSecret",
        "privateKey",
        "bearer",
    ],
    replacement: "[REDACTED]",
};

/// A local, time-boxed escalation to content capture. `remote_allowed` is
/// structurally `false`: a debug session never authorizes remote content upload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDebugCaptureSession {
    pub id: String,
    pub started_at: String,
    pub expires_at: String,
    /// Always `false`. Serialized so the renderer and native shapes match.
    pub remote_allowed: bool,
}

pub const DEBUG_SESSION_TTL_MS: i64 = 30 * 60_000;

/// Create a 30-minute local debug session starting at `now`.
pub fn create_local_debug_capture_session(
    id: impl Into<String>,
    now: chrono::DateTime<chrono::Utc>,
) -> LocalDebugCaptureSession {
    LocalDebugCaptureSession {
        id: id.into(),
        started_at: to_iso(now),
        expires_at: to_iso(now + chrono::Duration::milliseconds(DEBUG_SESSION_TTL_MS)),
        remote_allowed: false,
    }
}

/// Millisecond-precision ISO-8601 with a `Z` suffix — the exact shape
/// `Date.prototype.toISOString()` produces, so timestamps compare across
/// runtimes without a normalization step.
fn to_iso(value: chrono::DateTime<chrono::Utc>) -> String {
    value.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn is_debug_session_active(
    session: Option<&LocalDebugCaptureSession>,
    now: chrono::DateTime<chrono::Utc>,
) -> bool {
    let Some(session) = session else {
        return false;
    };
    if session.remote_allowed {
        return false;
    }
    chrono::DateTime::parse_from_rfc3339(&session.expires_at)
        .map(|expiry| now < expiry.with_timezone(&chrono::Utc))
        .unwrap_or(false)
}

static BEARER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*").expect("bearer pattern")
});
static URL_QUERY_SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|token|secret|key|password|sig|signature)=)[^&#\s"']+"#,
    )
    .expect("url query secret pattern")
});
static URL_EMBEDDED_CREDENTIAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)(https?://)[^\s/:@"']+:[^\s/@"']+@"#)
        .expect("url embedded credential pattern")
});
static KEY_ASSIGNMENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)(^|[^A-Za-z0-9])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|pwd|secret|token)["']?\s*(?:=\s*(?:"[^"\r\n\[\]]{4,}"|'[^'\r\n\[\]]{4,}'|[^\s,;"'&#\[\]]{4,})|:\s*(?:"[^"\r\n\[\]]{4,}"|'[^'\r\n\[\]]{4,}'|[^\s,;"'&#\[\]]{8,}))"#,
    )
    .expect("key assignment pattern")
});
static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}\b").expect("email pattern")
});
static PATH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:[A-Za-z]:\\|/(?:Users|home|var|tmp|private|opt|etc)/)[^\s"']+"#)
        .expect("path pattern")
});

/// Fail-closed recursion depth bound matching `MAX_PRIVACY_DEPTH` in
/// `packages/logging/src/privacy-manifest.ts`.
pub const MAX_PRIVACY_DEPTH: usize = 16;

/// Apply the free-text rules in the same order as the TypeScript gate. Order is
/// load-bearing: `Bearer <token>` and embedded URL credentials must collapse
/// before the email rule can chew on an `@` inside them.
///
/// Public so other native artifacts that are not V1 events (the crash
/// report, its user description) redact on exactly the same terms.
pub fn redact_text(value: &str) -> String {
    redact_text_with_replacement(value, CLIENT_PRIVACY_MANIFEST_V1.replacement)
}

pub fn redact_text_with_replacement(value: &str, replacement: &str) -> String {
    let stage = redact_high_confidence_credentials_with_replacement(value, replacement);
    let stage = BEARER.replace_all(&stage, regex::NoExpand(replacement));
    let stage = URL_QUERY_SECRET.replace_all(&stage, |caps: &regex::Captures<'_>| {
        format!("{}{}", &caps[1], replacement)
    });
    let stage = URL_EMBEDDED_CREDENTIAL.replace_all(&stage, |caps: &regex::Captures<'_>| {
        format!("{}{}@", &caps[1], replacement)
    });
    let stage = KEY_ASSIGNMENT.replace_all(&stage, |caps: &regex::Captures<'_>| {
        format!("{}{}", &caps[1], replacement)
    });
    let stage = EMAIL.replace_all(&stage, "[REDACTED_EMAIL]");
    PATH.replace_all(&stage, "[REDACTED_PATH]").into_owned()
}

/// Redact a serialized JSONL log line without letting an unterminated PEM
/// private-key block consume the closing JSON delimiters or trailing newline.
pub fn redact_json_line(line: &str) -> String {
    let has_newline = line.ends_with('\n');
    let trimmed = line.trim_end_matches(['\r', '\n']);
    if let Ok(mut parsed) = serde_json::from_str::<Value>(trimmed) {
        fn scrub_json(val: &mut Value, depth: usize, targets: &[SecretKeyTarget]) {
            if matches!(val, Value::Array(_) | Value::Object(_)) && depth >= MAX_PRIVACY_DEPTH {
                *val = Value::String(CLIENT_PRIVACY_MANIFEST_V1.replacement.to_string());
                return;
            }
            match val {
                Value::String(text) => *text = redact_text(text),
                Value::Array(items) => {
                    for item in items {
                        scrub_json(item, depth + 1, targets);
                    }
                }
                Value::Object(map) => {
                    for (k, v) in map.iter_mut() {
                        if matches_secret_key(k, targets) {
                            *v = Value::String(CLIENT_PRIVACY_MANIFEST_V1.replacement.to_string());
                        } else {
                            scrub_json(v, depth + 1, targets);
                        }
                    }
                }
                _ => {}
            }
        }
        scrub_json(&mut parsed, 0, &DEFAULT_SECRET_TARGETS);
        if let Ok(mut out) = serde_json::to_string(&parsed) {
            if has_newline {
                out.push('\n');
            }
            return out;
        }
    }
    let mut out = redact_text(trimmed);
    if has_newline {
        out.push('\n');
    }
    out
}

fn normalize_key(key: &str) -> String {
    key.chars()
        .filter(|c| !matches!(c, '-' | '_' | ' '))
        .flat_map(char::to_lowercase)
        .collect()
}

fn split_key_words(key: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = key.trim().chars().collect();
    for (idx, &ch) in chars.iter().enumerate() {
        if !ch.is_ascii_alphanumeric() {
            if !current.is_empty() {
                words.push(std::mem::take(&mut current));
            }
            continue;
        }
        if ch.is_ascii_uppercase() && !current.is_empty() {
            let prev = chars[idx - 1];
            let next_is_lower = chars.get(idx + 1).is_some_and(|c| c.is_ascii_lowercase());
            if prev.is_ascii_lowercase()
                || prev.is_ascii_digit()
                || (prev.is_ascii_uppercase() && next_is_lower)
            {
                words.push(std::mem::take(&mut current));
            }
        }
        current.push(ch.to_ascii_lowercase());
    }
    if !current.is_empty() {
        words.push(current);
    }
    words
}

struct SecretKeyTarget {
    words: Vec<String>,
    compact: String,
}

fn compile_secret_targets(keys: &[&str]) -> Vec<SecretKeyTarget> {
    keys.iter()
        .filter_map(|key| {
            let words = split_key_words(key);
            if words.is_empty() {
                return None;
            }
            let compact = words.join("");
            Some(SecretKeyTarget { words, compact })
        })
        .collect()
}

static DEFAULT_SECRET_TARGETS: LazyLock<Vec<SecretKeyTarget>> =
    LazyLock::new(|| compile_secret_targets(CLIENT_PRIVACY_MANIFEST_V1.secret_keys));

const META_PREFIXES: &[&str] = &[
    "include", "has", "is", "use", "allow", "require", "enable", "show", "hide",
];
const META_SUFFIXES: &[&str] = &[
    "configured",
    "present",
    "enabled",
    "disabled",
    "count",
    "counts",
    "limit",
    "limits",
    "budget",
    "usage",
    "used",
    "rate",
    "price",
    "cost",
    "strategy",
    "mode",
    "status",
    "state",
    "source",
    "length",
    "size",
    "hint",
    "type",
    "name",
    "names",
    "title",
    "dir",
    "path",
    "window",
];
const SESSION_NON_SECRET_NEIGHBORS: &[&str] = &[
    "id",
    "ids",
    "count",
    "counts",
    "mode",
    "state",
    "status",
    "name",
    "type",
    "title",
    "dir",
    "path",
    "label",
    "index",
    "list",
    "active",
    "parent",
    "child",
    "team",
    "sdk",
    "coordinator",
    "terminal",
    "browser",
    "target",
    "source",
];

fn has_consecutive_words(haystack: &[String], needle: &[String]) -> bool {
    !needle.is_empty()
        && needle.len() <= haystack.len()
        && haystack
            .windows(needle.len())
            .any(|window| window == needle)
}

fn is_meta_key(first: &str, last: &str) -> bool {
    META_PREFIXES.contains(&first) || META_SUFFIXES.contains(&last)
}

fn key_set(keys: &[&str]) -> BTreeSet<String> {
    keys.iter().map(|key| normalize_key(key)).collect()
}

/// Exact port of `isSensitiveLogKey` in `packages/logging/src/redaction.ts`.
/// Metadata-word exemptions only apply to `token`, `apikey`, `secret`, and
/// `clientsecret` — never to `password`, `passwd`, `authorization`, `cookie`,
/// `privatekey`, or `bearer`.
fn matches_secret_key(raw_key: &str, targets: &[SecretKeyTarget]) -> bool {
    let words = split_key_words(raw_key);
    let (Some(first), Some(last)) = (
        words.first().map(String::as_str),
        words.last().map(String::as_str),
    ) else {
        return false;
    };
    let compact = words.join("");

    for target in targets {
        if compact == target.compact {
            return true;
        }
        if target.compact == "session" {
            continue;
        }
        if target.compact == "token" {
            if !words.iter().any(|w| w == "token") {
                continue;
            }
            if is_meta_key(first, last) {
                continue;
            }
            return true;
        }

        let matches_sequence = has_consecutive_words(&words, &target.words)
            || (target.words.len() == 1 && words.iter().any(|w| w == &target.words[0]))
            || (target.compact.len() >= 6
                && (compact.ends_with(&target.compact) || compact.contains(&target.compact)));
        if !matches_sequence {
            continue;
        }

        if matches!(
            target.compact.as_str(),
            "apikey" | "secret" | "clientsecret"
        ) && is_meta_key(first, last)
        {
            continue;
        }

        if words.iter().any(|w| w == "session")
            && words
                .iter()
                .all(|w| w == "session" || SESSION_NON_SECRET_NEIGHBORS.contains(&w.as_str()))
        {
            continue;
        }

        return true;
    }

    false
}

struct SanitizeContext<'a> {
    allow_content: bool,
    blocked: BTreeSet<String>,
    secrets: Vec<SecretKeyTarget>,
    replacement: &'a str,
    removed: BTreeSet<String>,
}

/// Returns `None` when the value was removed outright (blocked content key).
fn sanitize_value(
    value: &Value,
    path: &str,
    key_hint: Option<&str>,
    depth: usize,
    ctx: &mut SanitizeContext<'_>,
) -> Option<Value> {
    if let Some(hint) = key_hint {
        let normalized = normalize_key(hint);
        if ctx.blocked.contains(&normalized) && !ctx.allow_content {
            ctx.removed.insert(path.to_string());
            return None;
        }
        if matches_secret_key(hint, &ctx.secrets) {
            return Some(Value::String(ctx.replacement.to_string()));
        }
    }

    match value {
        Value::String(text) => Some(Value::String(redact_text_with_replacement(
            text,
            ctx.replacement,
        ))),
        Value::Array(items) => {
            if depth >= MAX_PRIVACY_DEPTH {
                return Some(Value::String(ctx.replacement.to_string()));
            }
            let sanitized = items
                .iter()
                .enumerate()
                .filter_map(|(index, item)| {
                    sanitize_value(item, &format!("{path}[{index}]"), None, depth + 1, ctx)
                })
                .collect();
            Some(Value::Array(sanitized))
        }
        Value::Object(entries) => {
            if depth >= MAX_PRIVACY_DEPTH {
                return Some(Value::String(ctx.replacement.to_string()));
            }
            let mut result = Map::new();
            for (key, nested) in entries {
                let nested_path = format!("{path}.{key}");
                if let Some(sanitized) =
                    sanitize_value(nested, &nested_path, Some(key), depth + 1, ctx)
                {
                    result.insert(key.clone(), sanitized);
                }
            }
            Some(Value::Object(result))
        }
        other => Some(other.clone()),
    }
}

/// How the gate was configured for one call.
#[derive(Debug, Clone, Default)]
pub struct PrivacyApplicationOptions<'a> {
    pub manifest: Option<&'a ClientPrivacyManifest>,
    pub debug_session: Option<&'a LocalDebugCaptureSession>,
}

/// Redact one event's payload and rewrite its `privacy` block to describe what
/// happened. Always run this before a native producer writes to a spool — the
/// spool is a durable artifact and an unredacted line there is a leak even if
/// nothing ever uploads it.
pub fn apply_observability_privacy(
    event: &ObservabilityEventV1,
    options: &PrivacyApplicationOptions<'_>,
    now: chrono::DateTime<chrono::Utc>,
) -> ObservabilityEventV1 {
    let manifest = options.manifest.unwrap_or(&CLIENT_PRIVACY_MANIFEST_V1);
    let allow_content = is_debug_session_active(options.debug_session, now);

    let mut ctx = SanitizeContext {
        allow_content,
        blocked: key_set(manifest.blocked_content_keys),
        secrets: compile_secret_targets(manifest.secret_keys),
        replacement: manifest.replacement,
        removed: event.privacy.removed_fields.iter().cloned().collect(),
    };

    // Round-trip the payload through `Value` so the flattened `extra` map is
    // sanitized on exactly the same terms as the named fields — a producer must
    // not be able to smuggle content past the gate by inventing a key.
    let payload_value = serde_json::to_value(&event.payload).unwrap_or(Value::Null);
    let sanitized = sanitize_value(&payload_value, "payload", None, 0, &mut ctx)
        .unwrap_or(Value::Object(Map::new()));
    let payload: ObservabilityPayload = serde_json::from_value(sanitized)
        .unwrap_or_else(|_| ObservabilityPayload::message(redact_text(&event.payload.message)));

    let mut result = event.clone();
    result.payload = payload;
    result.privacy.redaction_version = manifest.version.to_string();
    result.privacy.capture_policy = if allow_content {
        ObservabilityCapturePolicy::DebugSession
    } else {
        ObservabilityCapturePolicy::MetadataOnly
    };
    result.privacy.content_captured = allow_content;
    result.privacy.removed_fields = ctx.removed.into_iter().collect();
    result
}

/// A credential class confident enough that finding one rejects the whole
/// attachment rather than redacting it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum HighConfidenceCredentialKind {
    AwsAccessKey,
    Jwt,
    PrivateKey,
    ProviderSecret,
}

impl HighConfidenceCredentialKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AwsAccessKey => "aws-access-key",
            Self::Jwt => "jwt",
            Self::PrivateKey => "private-key",
            Self::ProviderSecret => "provider-secret",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HighConfidenceCredentialFinding {
    pub kind: HighConfidenceCredentialKind,
    pub occurrences: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialScanResult {
    pub reject: bool,
    /// Counts only — never the matched bytes. A rejection report that quoted the
    /// credential would be the leak it exists to prevent.
    pub findings: Vec<HighConfidenceCredentialFinding>,
}

static AWS_KEY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b").expect("aws pattern"));
static JWT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\b")
        .expect("jwt pattern")
});
static PRIVATE_KEY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----").expect("pem pattern")
});
static PROVIDER_SECRET: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b(?:sk|rk)-[A-Za-z0-9_\-]{24,}\b").expect("provider pattern"));

static PRIVATE_KEY_BLOCK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----(?s:.*?)(?:-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\z)",
    )
    .expect("pem block pattern")
});

/// Replace every high-confidence credential the scan below would reject with
/// the manifest's replacement token.
///
/// A producer that must not drop an artifact because a panic message happened
/// to quote a key (a crash report) redacts first and then runs the scan as a
/// fail-closed check; one that finds anything after this has a pattern bug,
/// not a credential to send. A PEM key is replaced through its END marker (or
/// the end of the text), never just its header.
pub fn redact_high_confidence_credentials(input: &str) -> String {
    redact_high_confidence_credentials_with_replacement(
        input,
        CLIENT_PRIVACY_MANIFEST_V1.replacement,
    )
}

fn redact_high_confidence_credentials_with_replacement(input: &str, replacement: &str) -> String {
    let stage = PRIVATE_KEY_BLOCK.replace_all(input, regex::NoExpand(replacement));
    let stage = AWS_KEY.replace_all(&stage, regex::NoExpand(replacement));
    let stage = JWT.replace_all(&stage, regex::NoExpand(replacement));
    PROVIDER_SECRET
        .replace_all(&stage, regex::NoExpand(replacement))
        .into_owned()
}

/// Streaming-friendly scan for credentials in an untrusted attachment. Mirrors
/// `scanHighConfidenceCredentials` so a client-side rejection and a server-side
/// rejection agree on what counts.
pub fn scan_high_confidence_credentials(input: &[u8]) -> CredentialScanResult {
    let text = String::from_utf8_lossy(input);
    let mut findings: Vec<HighConfidenceCredentialFinding> = [
        (HighConfidenceCredentialKind::AwsAccessKey, &*AWS_KEY),
        (HighConfidenceCredentialKind::Jwt, &*JWT),
        (HighConfidenceCredentialKind::PrivateKey, &*PRIVATE_KEY),
        (
            HighConfidenceCredentialKind::ProviderSecret,
            &*PROVIDER_SECRET,
        ),
    ]
    .into_iter()
    .filter_map(|(kind, pattern)| {
        let occurrences = pattern.find_iter(&text).count();
        (occurrences > 0).then_some(HighConfidenceCredentialFinding { kind, occurrences })
    })
    .collect();
    findings.sort_by_key(|finding| finding.kind.as_str());

    CredentialScanResult {
        reject: !findings.is_empty(),
        findings,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct PrivacyFixture {
        #[allow(dead_code)]
        name: String,
        debug_session: bool,
        input: ObservabilityPayload,
        expected: ExpectedFixture,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ExpectedFixture {
        payload: Value,
        removed_fields: Vec<String>,
        capture_policy: ObservabilityCapturePolicy,
        content_captured: bool,
    }

    fn base_event() -> ObservabilityEventV1 {
        let raw = std::fs::read_to_string(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../packages/logging/src/schemas/fixtures/log-minimal.json"),
        )
        .expect("golden fixture");
        serde_json::from_str(&raw).expect("parses")
    }

    fn fixtures() -> Vec<(String, PrivacyFixture)> {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/logging/src/schemas/privacy-fixtures");
        let mut out: Vec<(String, PrivacyFixture)> = std::fs::read_dir(dir)
            .expect("privacy fixture dir exists")
            .filter_map(|entry| {
                let path = entry.ok()?.path();
                if path.extension()?.to_str()? != "json" {
                    return None;
                }
                let name = path.file_name()?.to_str()?.to_string();
                let raw = std::fs::read_to_string(&path).ok()?;
                Some((
                    name,
                    serde_json::from_str(&raw).expect("privacy fixture parses"),
                ))
            })
            .collect();
        out.sort_by(|a, b| a.0.cmp(&b.0));
        assert!(!out.is_empty());
        out
    }

    fn now() -> chrono::DateTime<chrono::Utc> {
        chrono::DateTime::parse_from_rfc3339("2026-08-01T09:15:00Z")
            .expect("timestamp")
            .with_timezone(&chrono::Utc)
    }

    #[test]
    fn every_shared_fixture_matches_the_typescript_gate() {
        for (file, fixture) in fixtures() {
            let mut event = base_event();
            event.payload = fixture.input;
            let session = fixture
                .debug_session
                .then(|| create_local_debug_capture_session("debug-1", now()));
            let options = PrivacyApplicationOptions {
                manifest: None,
                debug_session: session.as_ref(),
            };

            let result = apply_observability_privacy(&event, &options, now());
            let payload = serde_json::to_value(&result.payload).expect("serializes");

            assert_eq!(payload, fixture.expected.payload, "{file} payload diverged");
            assert_eq!(
                result.privacy.removed_fields, fixture.expected.removed_fields,
                "{file} removedFields diverged"
            );
            assert_eq!(
                result.privacy.capture_policy, fixture.expected.capture_policy,
                "{file} capturePolicy diverged"
            );
            assert_eq!(
                result.privacy.content_captured, fixture.expected.content_captured,
                "{file} contentCaptured diverged"
            );
        }
    }

    #[test]
    fn manifest_version_is_stamped_onto_the_event() {
        let event = base_event();
        let result =
            apply_observability_privacy(&event, &PrivacyApplicationOptions::default(), now());
        assert_eq!(
            result.privacy.redaction_version,
            CLIENT_PRIVACY_MANIFEST_V1.version
        );
    }

    #[test]
    fn removed_fields_are_sorted_and_deduplicated() {
        let mut event = base_event();
        event.privacy.removed_fields =
            vec!["payload.data.zeta".into(), "payload.data.alpha".into()];
        let mut data = Map::new();
        data.insert("prompt".into(), Value::from("hidden"));
        event.payload = ObservabilityPayload::message("m").with_data(data);

        let result =
            apply_observability_privacy(&event, &PrivacyApplicationOptions::default(), now());
        assert_eq!(
            result.privacy.removed_fields,
            vec![
                "payload.data.alpha".to_string(),
                "payload.data.prompt".to_string(),
                "payload.data.zeta".to_string(),
            ]
        );
    }

    #[test]
    fn payload_extras_are_sanitized_like_named_fields() {
        let mut event = base_event();
        let mut payload = ObservabilityPayload::message("m");
        payload
            .extra
            .insert("toolOutput".into(), Value::from("product content"));
        payload
            .extra
            .insert("apiKey".into(), Value::from("abcdef0123456789"));
        event.payload = payload;

        let result =
            apply_observability_privacy(&event, &PrivacyApplicationOptions::default(), now());
        assert!(!result.payload.extra.contains_key("toolOutput"));
        assert_eq!(
            result.payload.extra.get("apiKey"),
            Some(&Value::from("[REDACTED]"))
        );
        assert_eq!(result.privacy.removed_fields, vec!["payload.toolOutput"]);
    }

    #[test]
    fn expired_debug_session_falls_back_to_metadata_only() {
        let session = create_local_debug_capture_session("debug-1", now());
        let mut event = base_event();
        let mut data = Map::new();
        data.insert("prompt".into(), Value::from("plan"));
        event.payload = ObservabilityPayload::message("m").with_data(data);

        let options = PrivacyApplicationOptions {
            manifest: None,
            debug_session: Some(&session),
        };
        let during =
            apply_observability_privacy(&event, &options, now() + chrono::Duration::minutes(29));
        assert!(during.privacy.content_captured);

        let after =
            apply_observability_privacy(&event, &options, now() + chrono::Duration::minutes(31));
        assert!(!after.privacy.content_captured);
        assert_eq!(after.privacy.removed_fields, vec!["payload.data.prompt"]);
    }

    #[test]
    fn a_session_claiming_remote_access_is_not_honoured() {
        let mut session = create_local_debug_capture_session("debug-1", now());
        // A forged session cannot buy content capture by flipping the flag.
        session.remote_allowed = true;
        let options = PrivacyApplicationOptions {
            manifest: None,
            debug_session: Some(&session),
        };
        let result = apply_observability_privacy(&base_event(), &options, now());
        assert!(!result.privacy.content_captured);
    }

    #[test]
    fn debug_session_ttl_is_thirty_minutes() {
        let session = create_local_debug_capture_session("debug-1", now());
        let started = chrono::DateTime::parse_from_rfc3339(&session.started_at).expect("iso");
        let expires = chrono::DateTime::parse_from_rfc3339(&session.expires_at).expect("iso");
        assert_eq!((expires - started).num_minutes(), 30);
        assert!(!session.remote_allowed);
        assert!(session.started_at.ends_with('Z'));
    }

    #[test]
    fn key_normalization_ignores_case_and_separators() {
        assert_eq!(normalize_key("client_secret"), "clientsecret");
        assert_eq!(normalize_key("Client-Secret"), "clientsecret");
        assert_eq!(normalize_key("API KEY"), "apikey");
    }

    #[test]
    fn credential_scan_reports_counts_without_the_matched_bytes() {
        let sample = concat!(
            "AKIAIOSFODNN7EXAMPLE and AKIAIOSFODNN7EXAMPLZ\n",
            "-----BEGIN PRIVATE KEY-----\n",
            "sk-abcdefghijklmnopqrstuvwxyz012345\n"
        );
        let result = scan_high_confidence_credentials(sample.as_bytes());
        assert!(result.reject);
        let kinds: Vec<&str> = result
            .findings
            .iter()
            .map(|finding| finding.kind.as_str())
            .collect();
        assert_eq!(
            kinds,
            vec!["aws-access-key", "private-key", "provider-secret"]
        );
        assert_eq!(result.findings[0].occurrences, 2);
        let serialized = serde_json::to_string(&result).expect("serializes");
        assert!(!serialized.contains("AKIAIOSFODNN7EXAMPLE"));
    }

    #[test]
    fn credential_scan_accepts_clean_input() {
        let result = scan_high_confidence_credentials(b"nothing sensitive here");
        assert!(!result.reject);
        assert!(result.findings.is_empty());
    }

    #[test]
    fn credential_scan_detects_a_jwt() {
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let result = scan_high_confidence_credentials(jwt.as_bytes());
        assert!(result.reject);
        assert_eq!(result.findings[0].kind, HighConfidenceCredentialKind::Jwt);
    }

    #[test]
    fn credential_scan_tolerates_non_utf8_bytes() {
        let mut bytes = vec![0xff, 0xfe, 0x00];
        bytes.extend_from_slice(b"AKIAIOSFODNN7EXAMPLE");
        let result = scan_high_confidence_credentials(&bytes);
        assert!(result.reject);
    }

    #[test]
    fn high_confidence_credentials_are_redacted_until_the_scan_passes() {
        let text = concat!(
            "key AKIAABCDEFGHIJKLMNOP and sk-abcdefghijklmnopqrstuvwxyz0123 ",
            "jwt eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4 ",
            "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY----- tail",
        );
        assert!(scan_high_confidence_credentials(text.as_bytes()).reject);
        let redacted = redact_high_confidence_credentials(text);
        assert!(!scan_high_confidence_credentials(redacted.as_bytes()).reject);
        assert!(!redacted.contains("MIIEvQIBADANBg"), "key body must go too");
        assert!(redacted.ends_with(" tail"));
        // Idempotent: a second pass changes nothing.
        assert_eq!(redact_high_confidence_credentials(&redacted), redacted);
    }

    #[test]
    fn an_unterminated_private_key_is_redacted_to_the_end_of_the_text() {
        let redacted = redact_high_confidence_credentials(
            "before -----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADANBg truncated",
        );
        assert_eq!(redacted, "before [REDACTED]");
    }

    #[test]
    fn bearer_token_is_redacted_before_the_email_rule_runs() {
        // `Bearer` values can contain `.` and `-`; if the email rule ran first
        // it could rewrite part of a token and leave the rest in place.
        assert_eq!(
            redact_text("Authorization: Bearer a.b-c_d"),
            "Authorization: [REDACTED]"
        );
    }

    #[test]
    fn redacted_event_still_validates() {
        let mut event = base_event();
        let mut data = Map::new();
        data.insert("prompt".into(), Value::from("secret"));
        event.payload = ObservabilityPayload::message("Contact a@b.co").with_data(data);
        let result =
            apply_observability_privacy(&event, &PrivacyApplicationOptions::default(), now());
        assert_eq!(result.validate(), Ok(()));
        assert_eq!(result.payload.message, "Contact [REDACTED_EMAIL]");
    }

    #[test]
    fn word_boundary_meta_prefix_still_redacts_user_token_and_hashed_password() {
        let mut event = base_event();
        let mut data = Map::new();
        data.insert("userToken".into(), Value::from("tok-1"));
        data.insert("userPassword".into(), Value::from("pw-1"));
        data.insert("hashedPassword".into(), Value::from("hash-1"));
        data.insert("issuerToken".into(), Value::from("iss-1"));
        data.insert("maxTokens".into(), Value::from(4096));
        data.insert("includeApiKey".into(), Value::from(false));
        event.payload = ObservabilityPayload::message("m").with_data(data);

        let result =
            apply_observability_privacy(&event, &PrivacyApplicationOptions::default(), now());
        let data = result.payload.data.unwrap();
        assert_eq!(data["userToken"], Value::from("[REDACTED]"));
        assert_eq!(data["userPassword"], Value::from("[REDACTED]"));
        assert_eq!(data["hashedPassword"], Value::from("[REDACTED]"));
        assert_eq!(data["issuerToken"], Value::from("[REDACTED]"));
        assert_eq!(data["maxTokens"], Value::from(4096));
        assert_eq!(data["includeApiKey"], Value::from(false));
    }

    #[test]
    fn redact_json_line_keeps_valid_json_and_newline_for_unterminated_pem_keys() {
        let line = "{\"timestamp\":\"2026-08-01T00:00:00Z\",\"level\":\"ERROR\",\"target\":\"sec\",\"fields\":{\"message\":\"key -----BEGIN RSA PRIVATE KEY-----\\nMIIE truncated\"}}\n";
        let scrubbed = redact_json_line(line);
        assert!(scrubbed.ends_with('\n'));
        let parsed: Value = serde_json::from_str(scrubbed.trim()).expect("must stay valid JSON");
        assert_eq!(parsed["fields"]["message"], "key [REDACTED]");
    }

    #[test]
    fn metadata_word_exemptions_never_bypass_non_token_secrets_and_depth_fails_closed() {
        let mut deep = serde_json::json!({ "password": "deep-secret" });
        for _ in 0..18 {
            deep = serde_json::json!({ "child": deep });
        }

        let mut event = base_event();
        let mut data = Map::new();
        data.insert("usePassword".into(), Value::from("pw-1"));
        data.insert("allowAuthorization".into(), Value::from("auth-1"));
        data.insert("passwordSource".into(), Value::from("src-1"));
        data.insert("cookieName".into(), Value::from("sid-1"));
        data.insert("privateKeySource".into(), Value::from("key-src"));
        data.insert("APIKey".into(), Value::from("acronym-key"));
        data.insert("tokenCount".into(), Value::from(42));
        data.insert("hasToken".into(), Value::from(true));
        data.insert("apiKeyConfigured".into(), Value::from(true));
        data.insert("tokenPrice".into(), Value::from(0.01));
        data.insert("deep".into(), deep.clone());
        event.payload = ObservabilityPayload::message(
            "Basic dXNlcjpwYXNz https://alice:hunter2@api.example.com/v1?key=AIzaSecret123&sig=abc123&ok=1 api_key=supersecretvalue",
        )
        .with_data(data);

        let result =
            apply_observability_privacy(&event, &PrivacyApplicationOptions::default(), now());
        assert_eq!(
            result.payload.message,
            "[REDACTED] https://[REDACTED]@api.example.com/v1?key=[REDACTED]&sig=[REDACTED]&ok=1 [REDACTED]"
        );
        let data = result.payload.data.unwrap();
        assert_eq!(data["usePassword"], Value::from("[REDACTED]"));
        assert_eq!(data["allowAuthorization"], Value::from("[REDACTED]"));
        assert_eq!(data["passwordSource"], Value::from("[REDACTED]"));
        assert_eq!(data["cookieName"], Value::from("[REDACTED]"));
        assert_eq!(data["privateKeySource"], Value::from("[REDACTED]"));
        assert_eq!(data["APIKey"], Value::from("[REDACTED]"));
        assert_eq!(data["tokenCount"], Value::from(42));
        assert_eq!(data["hasToken"], Value::from(true));
        assert_eq!(data["apiKeyConfigured"], Value::from(true));
        assert_eq!(data["tokenPrice"], Value::from(0.01));

        let mut cursor = &data["deep"];
        let mut steps = 0;
        while let Some(child) = cursor.get("child") {
            cursor = child;
            steps += 1;
        }
        assert!(steps <= MAX_PRIVACY_DEPTH);
        assert_eq!(cursor, &Value::from("[REDACTED]"));

        // `redact_json_line` must enforce the same depth bound and key rules.
        let json_line = serde_json::json!({
            "usePassword": "pw-2",
            "cookieName": "sid-2",
            "deep": deep,
        })
        .to_string();
        let scrubbed_line = redact_json_line(&json_line);
        let scrubbed_val: Value = serde_json::from_str(&scrubbed_line).unwrap();
        assert_eq!(scrubbed_val["usePassword"], Value::from("[REDACTED]"));
        assert_eq!(scrubbed_val["cookieName"], Value::from("[REDACTED]"));
        assert!(!scrubbed_line.contains("deep-secret"));
    }

    #[test]
    fn redacts_bearer_pwd_quoted_and_punctuation_passwords_and_treats_custom_replacement_literally()
    {
        let mut event = base_event();
        let mut data = Map::new();
        data.insert("bearer".into(), Value::from("b-1"));
        data.insert("authBearer".into(), Value::from("b-2"));
        data.insert("useBearer".into(), Value::from("b-3"));
        data.insert("pwd".into(), Value::from("p-1"));
        data.insert("dbPwd".into(), Value::from("p-2"));
        data.insert("cwd".into(), Value::from("relative-dir"));
        event.payload = ObservabilityPayload::message(
            "https://api.example.com/oauth?client_secret=oauth_sec_12345 db_password=hunter2 password=\"supersecretvalue\" password=p@ssw0rd!123 AKIAIOSFODNN7EXAMPLE",
        )
        .with_data(data);

        let custom_manifest = ClientPrivacyManifest {
            replacement: "$0",
            ..CLIENT_PRIVACY_MANIFEST_V1
        };
        let result = apply_observability_privacy(
            &event,
            &PrivacyApplicationOptions {
                manifest: Some(&custom_manifest),
                debug_session: None,
            },
            now(),
        );
        assert!(!result.payload.message.contains("oauth_sec_12345"));
        assert!(!result.payload.message.contains("hunter2"));
        assert!(!result.payload.message.contains("supersecretvalue"));
        assert!(!result.payload.message.contains("p@ssw0rd!123"));
        // Custom replacement `$0` must be treated literally, never expanding back to the AWS key.
        assert!(!result.payload.message.contains("AKIAIOSFODNN7EXAMPLE"));
        assert!(result.payload.message.contains("$0"));
        let data = result.payload.data.unwrap();
        assert_eq!(data["bearer"], Value::from("$0"));
        assert_eq!(data["authBearer"], Value::from("$0"));
        assert_eq!(data["useBearer"], Value::from("$0"));
        assert_eq!(data["pwd"], Value::from("$0"));
        assert_eq!(data["dbPwd"], Value::from("$0"));
        assert_eq!(data["cwd"], Value::from("relative-dir"));
    }
}
