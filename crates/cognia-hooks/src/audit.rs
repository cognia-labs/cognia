//! A configured hook entry's stable identity, and what one fire did with it
//! (ADR-0040, 2026-11-24 amendment, F09). The port of
//! `packages/hooks-kernel/src/entry-audit.ts`; both are pinned by
//! `hooks/entry-id-conformance.json`, so an entry has one id on every runner.
//!
//! An entry is one handler of one group of one event, as the merge produced it
//! (`sources::merge_hook_layers` sets the group's `source` and `origin`). Its id
//! is `hk_` and the FNV-1a 64 hash of the canonical JSON of everything that
//! decides when and how it runs: the event, the group's source, origin and
//! selectors, and the handler, with header values left out so the id never
//! carries a secret. A repeated identity within one event gets `~2`, `~3`, ….
//!
//! Each fire reports one record per entry: `unmatched` (and by which selector),
//! `skipped` (the handler cannot run here), or `ran`, with what it decided and
//! whether that took effect. This runner hands its decision back to the caller,
//! so it records `applied` for a decision; the TypeScript reader that knows
//! where the event ran refines that against the entry point's capability cell
//! (the kernel's `refineEntryEffect`).

use serde::Serialize;
use serde_json::{Map, Value};

use crate::sources::HookSource;
use crate::types::{HookFailureKind, HookOutcome};

const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

/// FNV-1a 64 over the UTF-8 bytes of `text`, as 16 lowercase hex digits.
pub fn fnv1a64_hex(text: &str) -> String {
    let hash = text.as_bytes().iter().fold(FNV_OFFSET, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(FNV_PRIME)
    });
    format!("{hash:016x}")
}

/// JSON with object keys sorted at every level, written as the TypeScript
/// kernel's `canonicalJson` writes it: keys compare by UTF-16 code unit, as
/// JavaScript sorts strings, and an integral number is written as an integer,
/// as `JSON.stringify` writes `5.0`.
pub fn canonical_json(value: &Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_string(key, out);
                out.push(':');
                write_canonical(&map[key], out);
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        Value::String(text) => write_string(text, out),
        Value::Number(number) => match number.as_f64().filter(|_| number.is_f64()) {
            // `JSON.stringify` writes an integral double below 1e21 in plain
            // digits (and -0 as 0); larger ones and fractions agree already.
            Some(float) if float.fract() == 0.0 && float.abs() < 1e21 => {
                out.push_str(&(float as i128).to_string())
            }
            _ => out.push_str(&number.to_string()),
        },
        Value::Bool(_) | Value::Null => out.push_str(&value.to_string()),
    }
}

fn write_string(text: &str, out: &mut String) {
    // serde_json escapes exactly what `JSON.stringify` does: `"`, `\`, and
    // the control characters (`\b \f \n \r \t`, the rest as `\u00xx`).
    out.push_str(&Value::String(text.to_string()).to_string());
}

/// The handler as its identity sees it: header names kept, values left out.
fn handler_identity(handler: &Value) -> Value {
    match handler {
        Value::Object(record) => match record.get("headers") {
            Some(Value::Object(headers)) => {
                let mut record = record.clone();
                let blanked: Map<String, Value> = headers
                    .keys()
                    .map(|name| (name.clone(), Value::String(String::new())))
                    .collect();
                record.insert("headers".into(), Value::Object(blanked));
                Value::Object(record)
            }
            _ => handler.clone(),
        },
        // `typeof [] === "object"` on the TypeScript side.
        Value::Array(_) => handler.clone(),
        _ => Value::Null,
    }
}

/// The text an entry's id hashes.
pub fn hook_entry_identity(event: &str, group: &Value, handler: &Value) -> String {
    let field = |name: &str| group.get(name).cloned().unwrap_or(Value::Null);
    let mut identity = Map::new();
    identity.insert("event".into(), Value::String(event.to_string()));
    for name in ["source", "origin", "matcher", "agents", "toolKinds"] {
        identity.insert(name.into(), field(name));
    }
    identity.insert("handler".into(), handler_identity(handler));
    canonical_json(&Value::Object(identity))
}

/// The ids of every handler of one event's raw groups, aligned with each
/// group's `hooks`. A group that is not an object holding a `hooks` array has
/// none. A second identical entry gets `~2`, a third `~3`, in config order.
pub fn hook_entry_ids(event: &str, groups: &[Value]) -> Vec<Vec<String>> {
    let mut seen: std::collections::HashMap<String, u32> = std::collections::HashMap::new();
    groups
        .iter()
        .map(|group| {
            let Some(handlers) = group
                .as_object()
                .and_then(|record| record.get("hooks"))
                .and_then(Value::as_array)
            else {
                return Vec::new();
            };
            handlers
                .iter()
                .map(|handler| {
                    let base = format!(
                        "hk_{}",
                        fnv1a64_hex(&hook_entry_identity(event, group, handler))
                    );
                    let count = seen.entry(base.clone()).or_insert(0);
                    *count += 1;
                    if *count == 1 {
                        base
                    } else {
                        format!("{base}~{count}")
                    }
                })
                .collect()
        })
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HookEntryStage {
    Unmatched,
    Skipped,
    Ran,
}

/// Which selector kept a group from applying to a fire.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum HookUnmatchedBy {
    Matcher,
    ToolKinds,
    Agents,
    If,
}

/// Why a handler that applied did not run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HookSkippedBecause {
    Unavailable,
    Invalid,
}

/// What a handler that ran decided. This runner's outcomes take five of the
/// kernel's values; the permission answers come from the SDK rail only.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HookEntryResult {
    Blocked,
    Context,
    Failed,
    Detached,
    None,
}

/// The fold marks superseded decisions observed. The caller further
/// refines this against the capabilities of the entry point.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HookEntryEffect {
    Applied,
    Observed,
    None,
}

/// One entry, one fire: the kernel's `HookEntryAudit`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HookEntryAudit {
    pub entry_id: String,
    pub event: String,
    pub stage: HookEntryStage,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<HookSource>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handler_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unmatched_by: Option<HookUnmatchedBy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped_because: Option<HookSkippedBecause>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<HookEntryResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handler_result: Option<HookEntryResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effect: Option<HookEntryEffect>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
}

/// Where an entry sits, for its records.
#[derive(Debug, Clone, Default)]
pub struct HookEntryRef {
    pub entry_id: String,
    pub event: String,
    pub source: Option<HookSource>,
    pub origin: Option<String>,
    pub handler_type: Option<String>,
}

/// The kernel's name for a failure kind (`HookFailureKind` in
/// `packages/hooks-kernel/src/types.ts`).
pub fn failure_name(kind: HookFailureKind) -> &'static str {
    match kind {
        HookFailureKind::Timeout => "timeout",
        HookFailureKind::NotStarted => "spawn",
        HookFailureKind::Exit => "exit",
        HookFailureKind::Crash => "crash",
        HookFailureKind::HttpStatus => "http-status",
        HookFailureKind::Network => "network",
        HookFailureKind::Invalid => "invalid",
        HookFailureKind::Unavailable => "unavailable",
    }
}

impl HookEntryAudit {
    fn at(entry: HookEntryRef, stage: HookEntryStage) -> Self {
        HookEntryAudit {
            entry_id: entry.entry_id,
            event: entry.event,
            stage,
            source: entry.source,
            origin: entry.origin,
            handler_type: entry.handler_type,
            unmatched_by: None,
            skipped_because: None,
            result: None,
            handler_result: None,
            failure: None,
            effect: None,
            started_at: None,
            latency_ms: None,
        }
    }

    /// An entry whose group a selector kept from this fire.
    pub fn unmatched(entry: HookEntryRef, by: HookUnmatchedBy) -> Self {
        HookEntryAudit {
            unmatched_by: Some(by),
            ..Self::at(entry, HookEntryStage::Unmatched)
        }
    }

    /// An entry that applied. `raw` is what the handler produced, `outcome`
    /// what the entry's failure policy made of it: a handler that could not run
    /// here is `skipped` even when its policy turned that into a block.
    pub fn settled(
        entry: HookEntryRef,
        raw: &HookOutcome,
        outcome: &HookOutcome,
        detached: bool,
        started_at: u64,
        latency_ms: u64,
    ) -> Self {
        let raw_failure = match raw {
            HookOutcome::Failed { kind, .. } => Some(*kind),
            _ => None,
        };
        let result = match outcome {
            HookOutcome::Block { .. } | HookOutcome::FailedClosed { .. } => {
                HookEntryResult::Blocked
            }
            HookOutcome::Failed { .. } => HookEntryResult::Failed,
            _ if detached => HookEntryResult::Detached,
            HookOutcome::AllowWithContext { .. } => HookEntryResult::Context,
            HookOutcome::Allow => HookEntryResult::None,
        };
        // This runner's caller acts on what it hands back; a reader that knows
        // the entry point's capability cell refines it (`refineEntryEffect`).
        let effect = Some(match result {
            HookEntryResult::Blocked | HookEntryResult::Context => HookEntryEffect::Applied,
            _ => HookEntryEffect::None,
        });
        let handler_result = (raw_failure.is_some() && result == HookEntryResult::Blocked)
            .then_some(HookEntryResult::Failed);
        let skipped = match raw_failure {
            Some(HookFailureKind::Unavailable) => Some(HookSkippedBecause::Unavailable),
            Some(HookFailureKind::Invalid) => Some(HookSkippedBecause::Invalid),
            _ => None,
        };
        if let Some(because) = skipped {
            return HookEntryAudit {
                skipped_because: Some(because),
                result: Some(result),
                handler_result,
                effect,
                ..Self::at(entry, HookEntryStage::Skipped)
            };
        }
        HookEntryAudit {
            result: Some(result),
            handler_result,
            failure: raw_failure.map(failure_name),
            effect,
            started_at: Some(started_at),
            latency_ms: Some(latency_ms),
            ..Self::at(entry, HookEntryStage::Ran)
        }
    }
}

/// Milliseconds since the Unix epoch, as the kernel's `Date.now()`.
pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// `hooks/entry-id-conformance.json`, also read by the TypeScript kernel's
    /// `entry-audit.test.ts`.
    const TABLE: &str = include_str!("../../../hooks/entry-id-conformance.json");

    #[test]
    fn entry_ids_match_the_shared_table() {
        let table: Value = serde_json::from_str(TABLE).expect("table parses");
        let cases = table["cases"].as_array().expect("cases");
        assert!(cases.len() >= 8, "the table lost cases");
        for case in cases {
            let name = case["name"].as_str().unwrap_or_default();
            let event = case["event"].as_str().expect("event");
            let groups = case["groups"].as_array().expect("groups");
            let identities: Vec<Vec<String>> = groups
                .iter()
                .map(|group| {
                    group["hooks"]
                        .as_array()
                        .map(|hooks| {
                            hooks
                                .iter()
                                .map(|handler| hook_entry_identity(event, group, handler))
                                .collect()
                        })
                        .unwrap_or_default()
                })
                .collect();
            let expected: Vec<Vec<String>> =
                serde_json::from_value(case["identities"].clone()).expect("identities");
            assert_eq!(identities, expected, "identity of {name}");
            let ids: Vec<Vec<String>> = serde_json::from_value(case["ids"].clone()).expect("ids");
            assert_eq!(hook_entry_ids(event, groups), ids, "ids of {name}");
        }
    }

    #[test]
    fn fnv_matches_the_published_vectors() {
        assert_eq!(fnv1a64_hex(""), "cbf29ce484222325");
        assert_eq!(fnv1a64_hex("a"), "af63dc4c8601ec8c");
        assert_eq!(fnv1a64_hex("foobar"), "85944171f73967e8");
    }

    #[test]
    fn canonical_json_sorts_by_utf16_and_writes_integral_numbers_plainly() {
        assert_eq!(
            canonical_json(&json!({ "b": 1, "a": { "d": [1.0, -0.0, 2.5], "c": null } })),
            r#"{"a":{"c":null,"d":[1,0,2.5]},"b":1}"#
        );
        // U+FF5E sorts before U+1F600 by code point, after it by UTF-16 unit
        // (U+1F600 is the surrogate pair D83D DE00).
        assert_eq!(
            canonical_json(&json!({ "\u{1F600}": 1, "\u{FF5E}": 2 })),
            "{\"\u{1F600}\":1,\"\u{FF5E}\":2}"
        );
    }

    #[test]
    fn a_header_value_never_reaches_the_identity() {
        let group = json!({
            "source": "user",
            "hooks": [{ "type": "http", "url": "https://x", "headers": { "Authorization": "Bearer secret" } }]
        });
        let identity = hook_entry_identity("Stop", &group, &group["hooks"][0]);
        assert!(!identity.contains("secret"));
        assert!(identity.contains(r#""headers":{"Authorization":""}"#));
    }

    fn entry() -> HookEntryRef {
        HookEntryRef {
            entry_id: "hk_1".into(),
            event: "PostToolUse".into(),
            source: Some(HookSource::Managed),
            origin: Some("/etc/managed.json".into()),
            handler_type: Some("prompt".into()),
        }
    }

    #[test]
    fn a_handler_that_cannot_run_here_is_skipped_even_when_its_policy_blocks() {
        let raw = HookOutcome::unavailable("prompt");
        let closed = HookOutcome::FailedClosed {
            warning: "w".into(),
            reason: "r".into(),
        };
        let record = HookEntryAudit::settled(entry(), &raw, &closed, false, 10, 2);
        assert_eq!(
            serde_json::to_value(&record).unwrap()["handlerResult"],
            "failed"
        );
        assert_eq!(record.stage, HookEntryStage::Skipped);
        assert_eq!(
            record.skipped_because,
            Some(HookSkippedBecause::Unavailable)
        );
        assert_eq!(record.result, Some(HookEntryResult::Blocked));
        assert_eq!(record.effect, Some(HookEntryEffect::Applied));
        assert_eq!((record.failure, record.started_at), (None, None));
    }

    #[test]
    fn a_handler_that_ran_reports_what_it_decided() {
        let ran = |raw: HookOutcome, detached: bool| {
            HookEntryAudit::settled(entry(), &raw, &raw, detached, 10, 2)
        };
        let blocked = ran(
            HookOutcome::Block {
                reason: "no".into(),
            },
            false,
        );
        assert_eq!(
            (blocked.result, blocked.effect),
            (
                Some(HookEntryResult::Blocked),
                Some(HookEntryEffect::Applied)
            )
        );
        let failed = ran(HookOutcome::exit(1, None), false);
        assert_eq!(
            (failed.result, failed.failure, failed.effect),
            (
                Some(HookEntryResult::Failed),
                Some("exit"),
                Some(HookEntryEffect::None)
            )
        );
        assert_eq!(
            ran(HookOutcome::Allow, true).result,
            Some(HookEntryResult::Detached)
        );
        assert_eq!(
            ran(HookOutcome::Allow, false).result,
            Some(HookEntryResult::None)
        );
        let context = ran(
            HookOutcome::AllowWithContext {
                additional_context: "x".into(),
            },
            false,
        );
        assert_eq!(
            (context.result, context.effect),
            (
                Some(HookEntryResult::Context),
                Some(HookEntryEffect::Applied)
            )
        );
    }

    #[test]
    fn a_record_serializes_as_the_kernel_reads_it() {
        let record = HookEntryAudit::unmatched(entry(), HookUnmatchedBy::ToolKinds);
        assert_eq!(
            serde_json::to_value(&record).unwrap(),
            json!({
                "entryId": "hk_1",
                "event": "PostToolUse",
                "stage": "unmatched",
                "source": "managed",
                "origin": "/etc/managed.json",
                "handlerType": "prompt",
                "unmatchedBy": "toolKinds"
            })
        );
    }
}
