//! `cognia:plugin/workflow` host import — emit one trigger event back into
//! the workflow runtime.
//!
//! Requires `extension:workflow` as of v0.2. v0.1 left this ungated because the
//! host only wrote a log line — there was nothing to authorize. v0.2 genuinely
//! re-enters the workflow runtime through the renderer bridge, so an ungated
//! version would let any WASM plugin fire triggers in any workflow without the
//! user ever approving it. The hard cutover was the moment to add the gate at
//! zero migration cost: every plugin has to be rebuilt regardless.

use super::super::errors::{coded, WasmErrorCode};
use super::super::store::HostState;
use super::require;

/// Generic payload cap for one emitted event.
pub const MAX_PAYLOAD_BYTES: usize = 4 * 1024 * 1024;

/// Cap for a trigger id and an event id. The event id is stored in an index.
pub const MAX_ID_BYTES: usize = 256;

/// One event as the guest hands it over.
#[derive(Debug, Clone, Default)]
pub struct GuestTriggerEvent {
    pub workflow_id: String,
    pub kind: String,
    pub trigger_id: Option<String>,
    pub event_id: Option<String>,
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PendingTriggerEvent {
    pub plugin_id: String,
    pub workflow_id: String,
    pub kind: String,
    pub trigger_id: Option<String>,
    pub event_id: Option<String>,
    /// The guest's bytes as JSON. An event without a payload carries `null`.
    pub payload: serde_json::Value,
}

/// Check the capability, validate, then package the inbound emit-event call.
///
/// Ordering matters and is asserted by tests: the capability gate runs before
/// any validation, so a denied plugin learns nothing about which inputs would
/// have been acceptable, and no request state is allocated on its behalf.
pub fn prepare(state: &HostState, event: GuestTriggerEvent) -> Result<PendingTriggerEvent, String> {
    require(state, "extension:workflow")?;
    let GuestTriggerEvent {
        workflow_id,
        kind,
        trigger_id,
        event_id,
        payload,
    } = event;
    let invalid = |detail: String| {
        coded(
            WasmErrorCode::InvalidRequest,
            format!("workflow event: {detail}"),
        )
    };
    for (name, value) in [("workflow-id", &workflow_id), ("kind", &kind)] {
        if value.trim().is_empty() {
            return Err(invalid(format!("{name} is empty")));
        }
    }
    for (name, value) in [("trigger-id", &trigger_id), ("event-id", &event_id)] {
        if value
            .as_ref()
            .is_some_and(|id| id.trim().is_empty() || id.len() > MAX_ID_BYTES)
        {
            return Err(invalid(format!("{name} must be 1 to {MAX_ID_BYTES} bytes")));
        }
    }
    if payload.len() > MAX_PAYLOAD_BYTES {
        return Err(coded(
            WasmErrorCode::PayloadTooLarge,
            format!(
                "workflow event: payload is {} bytes, over the {MAX_PAYLOAD_BYTES} byte limit",
                payload.len()
            ),
        ));
    }
    // A run stores its trigger payload as JSON and expressions read into it, so
    // other bytes have no faithful form to hand over.
    let payload = if payload.is_empty() {
        serde_json::Value::Null
    } else {
        serde_json::from_slice(&payload)
            .map_err(|error| invalid(format!("payload is not valid JSON: {error}")))?
    };
    Ok(PendingTriggerEvent {
        plugin_id: state.plugin_id.clone(),
        workflow_id,
        kind,
        trigger_id,
        event_id,
        payload,
    })
}

/// What an accepted event started.
#[derive(Debug, Clone, PartialEq)]
pub enum TriggerReceipt {
    Run { run_id: String, duplicate: bool },
    HandedOff(String),
}

/// Read the renderer's answer to an accepted event
/// (`lib/plugin/wasm-bridge/handlers/workflow-emit-event.ts`).
pub fn receipt(answer: &serde_json::Value) -> Result<TriggerReceipt, String> {
    let text = |key: &str| {
        answer
            .get(key)
            .and_then(|value| value.as_str())
            .map(str::to_string)
    };
    if let Some(run_id) = text("runId") {
        let duplicate = answer.get("duplicate") == Some(&serde_json::Value::Bool(true));
        return Ok(TriggerReceipt::Run { run_id, duplicate });
    }
    text("dispatchId")
        .map(TriggerReceipt::HandedOff)
        .ok_or_else(|| {
            coded(
                WasmErrorCode::ProviderError,
                "workflow event: the host accepted the event without naming a run",
            )
        })
}

#[cfg(test)]
mod tests {
    use super::super::super::store::test_host_state;
    use super::*;

    fn st(id: &str) -> HostState {
        test_host_state(id, &["extension:workflow"])
    }

    fn event(workflow_id: &str, kind: &str, payload: Vec<u8>) -> GuestTriggerEvent {
        GuestTriggerEvent {
            workflow_id: workflow_id.into(),
            kind: kind.into(),
            payload,
            ..Default::default()
        }
    }

    #[test]
    fn prepare_requires_the_workflow_capability() {
        let ungated = test_host_state("demo", &[]);
        let err = prepare(&ungated, event("wf", "k", vec![])).unwrap_err();
        assert!(err.starts_with("CAPABILITY_DENIED: "));
        assert!(err.contains("extension:workflow"));
    }

    #[test]
    fn capability_denial_precedes_validation() {
        // A denied plugin must not be able to probe which inputs are valid.
        let ungated = test_host_state("demo", &[]);
        let err = prepare(&ungated, event("", "", vec![])).unwrap_err();
        assert!(err.starts_with("CAPABILITY_DENIED: "));
    }

    #[test]
    fn prepare_rejects_blank_inputs() {
        let s = st("demo");
        let missing_id = prepare(&s, event("", "kind", vec![])).unwrap_err();
        assert!(missing_id.starts_with("INVALID_REQUEST: "));
        let missing_kind = prepare(&s, event("wf", "", vec![])).unwrap_err();
        assert!(missing_kind.starts_with("INVALID_REQUEST: "));
    }

    #[test]
    fn prepare_rejects_oversize_payload() {
        let s = st("demo");
        let big = vec![0u8; MAX_PAYLOAD_BYTES + 1];
        let err = prepare(&s, event("wf", "k", big)).unwrap_err();
        assert!(err.starts_with("PAYLOAD_TOO_LARGE: "));
        // Exactly at the cap is fine.
        let mut at_cap = vec![b' '; MAX_PAYLOAD_BYTES];
        at_cap[0] = b'1';
        assert!(prepare(&s, event("wf", "k", at_cap)).is_ok());
    }

    #[test]
    fn prepare_packages_pending_event() {
        let s = st("demo");
        let ev = prepare(&s, event("wf-1", "tick", br#"{"n":[1,2]}"#.to_vec())).unwrap();
        assert_eq!(ev.plugin_id, "demo");
        assert_eq!(ev.workflow_id, "wf-1");
        assert_eq!(ev.kind, "tick");
        assert_eq!(ev.payload, serde_json::json!({ "n": [1, 2] }));
        assert_eq!((ev.trigger_id, ev.event_id), (None, None));
    }

    #[test]
    fn prepare_carries_the_trigger_and_event_ids_it_can_store() {
        let s = st("demo");
        let with = |trigger_id: Option<String>, event_id: Option<String>| {
            prepare(
                &s,
                GuestTriggerEvent {
                    trigger_id,
                    event_id,
                    ..event("wf", "tick", vec![])
                },
            )
        };
        let ev = with(Some("n_tick".into()), Some("e".repeat(MAX_ID_BYTES))).unwrap();
        assert_eq!(ev.trigger_id.as_deref(), Some("n_tick"));
        assert_eq!(ev.event_id.unwrap().len(), MAX_ID_BYTES);
        for bad in [" ".to_string(), "e".repeat(MAX_ID_BYTES + 1)] {
            let trigger = with(Some(bad.clone()), None).unwrap_err();
            assert!(
                trigger.starts_with("INVALID_REQUEST: workflow event: trigger-id"),
                "{trigger}"
            );
            let id = with(None, Some(bad)).unwrap_err();
            assert!(
                id.starts_with("INVALID_REQUEST: workflow event: event-id"),
                "{id}"
            );
        }
    }

    #[test]
    fn receipt_reads_a_run_a_duplicate_and_a_hand_off() {
        let run = |duplicate| TriggerReceipt::Run {
            run_id: "run-1".into(),
            duplicate,
        };
        for (answer, expected) in [
            (
                serde_json::json!({ "accepted": true, "runId": "run-1", "duplicate": false }),
                run(false),
            ),
            (
                serde_json::json!({ "accepted": true, "runId": "run-1", "duplicate": true }),
                run(true),
            ),
            (
                serde_json::json!({ "accepted": true, "dispatchId": "d-1" }),
                TriggerReceipt::HandedOff("d-1".into()),
            ),
        ] {
            assert_eq!(receipt(&answer).unwrap(), expected);
        }
        let unnamed = receipt(&serde_json::json!({ "accepted": true })).unwrap_err();
        assert!(unnamed.starts_with("PROVIDER_ERROR: "));
    }

    #[test]
    fn a_payload_is_json_or_absent() {
        let s = st("demo");
        let payload = |bytes: &[u8]| prepare(&s, event("wf", "k", bytes.to_vec()));
        assert_eq!(payload(b"").unwrap().payload, serde_json::Value::Null);
        assert_eq!(payload(b"null").unwrap().payload, serde_json::Value::Null);
        assert_eq!(payload(b"\"hi\"").unwrap().payload, serde_json::json!("hi"));
        for bytes in [&b"hi"[..], &b"{\"n\":"[..], &[0xff, 0xfe][..]] {
            let err = payload(bytes).unwrap_err();
            assert!(err.starts_with("INVALID_REQUEST: "), "{err}");
        }
    }
}
