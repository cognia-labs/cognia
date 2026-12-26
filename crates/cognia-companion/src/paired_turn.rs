//! Durable admission of a paired device's direct chat turn.
//!
//! A paired client sends its turns over `agent_send`, because only that path
//! carries the turn's own options (provider, model, a device-local key). The
//! sidecar used to be the only thing that saw such a turn arrive, so the
//! brain's terminal-event persister, which keeps a reply only for a session
//! with an open work submission, dropped every frame of it.
//!
//! The send arm now asks the brain to admit the turn over the writes bridge
//! (`paired_turn_admit`, `lib/work-submission/paired-turn-adapter.ts`) before
//! the prompt reaches the sidecar, and to seal it (`paired_turn_abandon`) when
//! the handoff fails. This module holds the request and answer shapes; the
//! arm in the app shell owns the async round trip.
//!
//! A device may ask the Host to run the setup of its own project environment
//! first. That can take minutes, so such an admission waits longer, and an
//! interrupt that arrives meanwhile ends it ([`stop_admissions`]): the sidecar
//! does not know the turn yet and would start it after it was stopped.

use std::{collections::HashMap, sync::Arc, time::Duration};

use axum::{http::StatusCode, Json};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde_json::Value;
use tokio::sync::Notify;

use crate::{
    bridge_transport::BridgeTransport,
    desktop_writes_bridge::{DesktopWritesBridge, DEFAULT_TIMEOUT},
    rpc_error::RpcError,
};

/// Internal bridge command that admits a turn. No device reaches it.
pub const ADMIT: &str = "paired_turn_admit";
/// Internal bridge command that seals an admitted turn the runtime never got.
pub const ABANDON: &str = "paired_turn_abandon";
/// The error code of a turn that was stopped before it started.
pub const TURN_STOPPED: &str = "turn_stopped";

/// The send option that asks for the setup of the Host's own environment
/// (`HOST_ENVIRONMENT_SETUP_OPTION` in `lib/tauri/transport-types.ts`).
const ENVIRONMENT_SETUP_OPTION: &str = "hostEnvironmentSetup";
/// A setup is an accepted `mise install` of up to half an hour, then a script
/// of up to half an hour or a bootstrap of up to an hour and five seconds
/// (`lib/project-environment/executor.ts`). The rest is for the admission
/// itself. The device waits a little longer than this.
const SETUP_ADMISSION_TIMEOUT: Duration = Duration::from_secs(5_460);

/// How long to wait for the brain's answer to these admission arguments.
fn admission_timeout(args: &Value) -> Duration {
    if args["options"][ENVIRONMENT_SETUP_OPTION] == Value::Bool(true) {
        SETUP_ADMISSION_TIMEOUT
    } else {
        DEFAULT_TIMEOUT
    }
}

type Stops = HashMap<String, Vec<Arc<Notify>>>;
static ADMITTING: Lazy<Mutex<Stops>> = Lazy::new(Default::default);

/// One admission under way. Dropping it forgets the admission.
struct Admitting {
    session_id: String,
    stop: Arc<Notify>,
}

impl Admitting {
    fn begin(session_id: &str) -> Self {
        let stop = Arc::new(Notify::new());
        ADMITTING
            .lock()
            .entry(session_id.to_string())
            .or_default()
            .push(Arc::clone(&stop));
        Self {
            session_id: session_id.to_string(),
            stop,
        }
    }

    /// Resolves once the conversation was interrupted.
    async fn stopped(&self) {
        self.stop.notified().await;
    }
}

impl Drop for Admitting {
    fn drop(&mut self) {
        let mut admitting = ADMITTING.lock();
        if let Some(stops) = admitting.get_mut(&self.session_id) {
            stops.retain(|stop| !Arc::ptr_eq(stop, &self.stop));
            if stops.is_empty() {
                admitting.remove(&self.session_id);
            }
        }
    }
}

/// Stop the admissions of a conversation. False when none is under way.
pub fn stop_admissions(session_id: &str) -> bool {
    let admitting = ADMITTING.lock();
    let Some(stops) = admitting.get(session_id) else {
        return false;
    };
    // `notify_one` keeps the permit for an admission that does not wait yet.
    stops.iter().for_each(|stop| stop.notify_one());
    true
}

/// Why an admission has no answer.
#[derive(Debug, PartialEq, Eq)]
pub enum Unanswered {
    /// The conversation was interrupted first.
    Stopped,
    /// The brain could not be reached, failed, or took too long.
    Bridge(String),
}

/// Seals the turn on the brain when its answer is no longer awaited: the device
/// went away, the wait ran out, or the person pressed Stop. The brain would
/// otherwise admit a turn that no runtime ever gets, and keep it open.
struct SealUnanswered {
    turn: Option<(Arc<DesktopWritesBridge>, Arc<dyn BridgeTransport>, Value)>,
}

impl Drop for SealUnanswered {
    fn drop(&mut self) {
        let Some((bridge, transport, run_id)) = self.turn.take() else {
            return;
        };
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        runtime.spawn(async move {
            let turn = serde_json::json!({ "runId": run_id, "errorCode": "admission_unanswered" });
            if let Err(error) = bridge
                .dispatch(transport.as_ref(), ABANDON, turn, DEFAULT_TIMEOUT)
                .await
            {
                tracing::warn!(%run_id, %error, "could not settle an unanswered paired turn");
            }
        });
    }
}

/// Ask the brain to admit the turn of these [`admission_args`].
pub async fn admit(
    bridge: Arc<DesktopWritesBridge>,
    transport: Arc<dyn BridgeTransport>,
    args: Value,
) -> Result<Value, Unanswered> {
    let admitting = Admitting::begin(args["sessionId"].as_str().unwrap_or_default());
    let mut unanswered = SealUnanswered {
        turn: Some((
            Arc::clone(&bridge),
            Arc::clone(&transport),
            args["runId"].clone(),
        )),
    };
    let timeout = admission_timeout(&args);
    let answer = tokio::select! {
        answer = bridge.dispatch(transport.as_ref(), ADMIT, args, timeout) => answer,
        () = admitting.stopped() => return Err(Unanswered::Stopped),
    }
    .map_err(Unanswered::Bridge)?;
    unanswered.turn = None;
    Ok(answer)
}

/// What the client sees of a turn it stopped before it started.
pub fn stopped_error() -> (StatusCode, Json<RpcError>) {
    (
        StatusCode::CONFLICT,
        Json(RpcError::new(
            TURN_STOPPED,
            "the turn was stopped before it started",
        )),
    )
}

/// The admission request for a device-originated turn, or `None` when the turn
/// needs none.
///
/// The service scope is the brain itself: its HostState dispatcher already
/// admitted the turn (`lib/work-submission/host-adapter.ts`), and a second
/// submission would split one turn's reply across two rows. A caller with no
/// account scope cannot establish owner authority and is refused at Host binding.
///
/// Options travel transiently to prepare canonical history, never into a durable bundle.
pub fn admission_args(
    scope: Option<&str>,
    tenant_id: Option<&str>,
    session_id: &str,
    prompt: &Value,
    message_id: Option<&str>,
    request_id: &str,
    reader: crate::data_plane::PairedReader,
    options: Value,
) -> Option<Value> {
    if crate::jwt::is_service_scope(scope) {
        return None;
    }
    let _ = tenant_id; // Missing tenant is refused by Host authority binding.
    let mut args = serde_json::json!({
        "sessionId": session_id,
        "runId": format!("paired:{request_id}"),
        "prompt": prompt,
        "pairedReader": reader.as_str(),
        "options": options,
    });
    if let Some(message_id) = message_id.filter(|id| !id.is_empty()) {
        args["messageId"] = Value::String(message_id.to_string());
    }
    Some(args)
}

/// Read the brain's answer: the submission to seal if the handoff fails,
/// nothing to track, or the Host's refusal as the error the client sees.
pub fn interpret_admission(result: Value) -> Result<Option<String>, (StatusCode, Json<RpcError>)> {
    if result.get("admitted").and_then(Value::as_bool) == Some(true) {
        return result
            .get("submissionId")
            .and_then(Value::as_str)
            .map(|id| Some(id.to_string()))
            .ok_or_else(|| RpcError::internal("paired turn admission named no submission".into()));
    }
    if result.get("untracked").and_then(Value::as_bool) == Some(true) {
        return Ok(None);
    }
    let refusal = result.get("refusal");
    match refusal.and_then(|r| r.get("code")).and_then(Value::as_str) {
        Some(code) => Err((
            StatusCode::CONFLICT,
            Json(RpcError::new(
                code,
                refusal
                    .and_then(|r| r.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("the host refused this turn"),
            )),
        )),
        None => Err(RpcError::internal(
            "paired turn admission answered an unknown shape".into(),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_turn_that_asks_for_a_setup_waits_for_one() {
        let timeout =
            |options: Value| admission_timeout(&serde_json::json!({ "options": options }));
        assert_eq!(
            timeout(serde_json::json!({ "hostEnvironmentSetup": true })),
            SETUP_ADMISSION_TIMEOUT
        );
        for options in [
            serde_json::json!({}),
            serde_json::json!({ "hostEnvironmentSetup": "true" }),
            Value::Null,
        ] {
            assert_eq!(timeout(options), DEFAULT_TIMEOUT);
        }
    }

    /// Records what the brain was asked; the test answers in its place.
    #[derive(Default)]
    struct Brain(Mutex<Vec<Value>>);

    impl BridgeTransport for Brain {
        fn emit(&self, _channel: &str, payload: Value) -> Result<(), String> {
            self.0.lock().push(payload);
            Ok(())
        }
        fn kind(&self) -> &'static str {
            "test"
        }
    }

    impl Brain {
        async fn asked(&self, count: usize) -> Value {
            loop {
                if let Some(request) = self.0.lock().get(count - 1) {
                    return request.clone();
                }
                tokio::task::yield_now().await;
            }
        }
    }

    fn turn(session_id: &str, options: Value) -> Value {
        serde_json::json!({ "sessionId": session_id, "runId": "paired:r", "options": options })
    }

    #[tokio::test]
    async fn an_answered_admission_is_not_sealed() {
        let (bridge, brain) = (DesktopWritesBridge::new(), Arc::new(Brain::default()));
        let args = turn("answered", serde_json::json!({}));
        let waiting = tokio::spawn(admit(Arc::clone(&bridge), brain.clone(), args));
        let request = brain.asked(1).await;
        assert_eq!(request["command"], ADMIT);
        bridge.resolve(
            serde_json::from_value(serde_json::json!({
                "requestId": request["requestId"],
                "result": { "admitted": true },
            }))
            .unwrap(),
        );
        assert_eq!(waiting.await.unwrap().unwrap()["admitted"], true);
        tokio::task::yield_now().await;
        assert_eq!(brain.0.lock().len(), 1);
        assert!(!stop_admissions("answered"));
    }

    #[tokio::test]
    async fn an_interrupt_ends_the_admissions_of_its_conversation_and_seals_them() {
        let (bridge, brain) = (DesktopWritesBridge::new(), Arc::new(Brain::default()));
        let args = turn("stop-me", serde_json::json!({}));
        let waiting = tokio::spawn(admit(Arc::clone(&bridge), brain.clone(), args));
        brain.asked(1).await;
        assert!(!stop_admissions("another"));
        assert!(stop_admissions("stop-me"));
        assert_eq!(waiting.await.unwrap(), Err(Unanswered::Stopped));
        let sealed = brain.asked(2).await;
        assert_eq!(sealed["command"], ABANDON);
        assert_eq!(sealed["payload"]["runId"], "paired:r");
        assert!(!stop_admissions("stop-me"));
    }

    #[tokio::test]
    async fn a_device_that_goes_away_leaves_no_turn_behind() {
        let (bridge, brain) = (DesktopWritesBridge::new(), Arc::new(Brain::default()));
        let args = turn("gone", serde_json::json!({ "hostEnvironmentSetup": true }));
        let waiting = tokio::spawn(admit(Arc::clone(&bridge), brain.clone(), args));
        brain.asked(1).await;
        waiting.abort();
        assert_eq!(brain.asked(2).await["command"], ABANDON);
        assert!(!stop_admissions("gone"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_wait_that_runs_out_seals_the_turn_and_a_setup_gets_longer() {
        let (bridge, brain) = (DesktopWritesBridge::new(), Arc::new(Brain::default()));
        let waited = |options: Value| {
            let (bridge, brain) = (Arc::clone(&bridge), brain.clone());
            async move {
                let start = tokio::time::Instant::now();
                let answer = admit(bridge, brain, turn("slow", options)).await;
                assert!(matches!(answer, Err(Unanswered::Bridge(_))));
                start.elapsed().as_secs()
            }
        };
        assert_eq!(waited(serde_json::json!({})).await, 30);
        assert_eq!(brain.asked(2).await["command"], ABANDON);
        let setup = serde_json::json!({ "hostEnvironmentSetup": true });
        assert_eq!(waited(setup).await, SETUP_ADMISSION_TIMEOUT.as_secs());
    }

    #[test]
    fn a_device_turn_is_admitted_under_its_request_and_message_ids() {
        let args = admission_args(
            Some("device"),
            Some("tenant-a"),
            "session-1",
            &serde_json::json!("hello"),
            Some("user-message-1"),
            "request-1",
            crate::data_plane::PairedReader::Owner,
            serde_json::json!({}),
        )
        .expect("a device-originated turn needs admission");
        assert_eq!(
            args,
            serde_json::json!({
                "sessionId": "session-1",
                "runId": "paired:request-1",
                "prompt": "hello",
                "pairedReader": "owner",
                "options": {},
                "messageId": "user-message-1",
            })
        );
        assert_eq!(args["pairedReader"], "owner");
    }

    #[test]
    fn a_client_role_in_options_never_overrides_the_host_member_role() {
        let args = admission_args(
            Some("device"),
            Some("tenant"),
            "s",
            &serde_json::json!("hello"),
            None,
            "r",
            crate::data_plane::PairedReader::Member,
            serde_json::json!({"pairedReader": "owner"}),
        )
        .unwrap();
        assert_eq!(args["pairedReader"], "member");
    }

    #[test]
    fn an_absent_or_empty_message_id_is_left_to_the_host() {
        for message_id in [None, Some("")] {
            let args = admission_args(
                None,
                Some("tenant-a"),
                "session-1",
                &serde_json::json!([{ "type": "text", "text": "hi" }]),
                message_id,
                "request-2",
                crate::data_plane::PairedReader::Member,
                serde_json::json!({}),
            )
            .unwrap();
            assert!(args.get("messageId").is_none());
        }
    }

    #[test]
    fn service_skips_admission_but_missing_tenant_still_requires_host_binding() {
        let prompt = serde_json::json!("hi");
        assert!(admission_args(
            Some("service"),
            Some("tenant-a"),
            "s",
            &prompt,
            None,
            "r",
            crate::data_plane::PairedReader::Member,
            serde_json::json!({})
        )
        .is_none());
        assert!(admission_args(
            None,
            None,
            "s",
            &prompt,
            None,
            "r",
            crate::data_plane::PairedReader::Member,
            serde_json::json!({})
        )
        .is_some());
    }

    #[test]
    fn an_admission_answer_names_the_submission_to_seal() {
        assert_eq!(
            interpret_admission(serde_json::json!({
                "admitted": true,
                "submissionId": "work:paired:request-1",
            }))
            .unwrap(),
            Some("work:paired:request-1".to_string())
        );
        assert_eq!(
            interpret_admission(serde_json::json!({ "admitted": false, "untracked": true }))
                .unwrap(),
            None
        );
    }

    #[test]
    fn a_refused_admission_reaches_the_client_as_the_hosts_code() {
        let (status, Json(error)) = interpret_admission(serde_json::json!({
            "admitted": false,
            "refusal": { "code": "session_not_found", "message": "not on this Host" },
        }))
        .unwrap_err();
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(error.code, "session_not_found");
        assert_eq!(error.message, "not on this Host");
    }

    #[test]
    fn a_malformed_admission_answer_is_an_internal_error() {
        for answer in [
            serde_json::json!({ "admitted": true }),
            serde_json::json!({ "admitted": false }),
            serde_json::json!(null),
        ] {
            let (status, _) = interpret_admission(answer).unwrap_err();
            assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        }
    }
}
