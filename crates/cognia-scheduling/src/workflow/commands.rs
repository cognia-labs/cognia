//! Tauri commands exposed to the renderer for the workflow subsystem.
//!
//! Implements the IPC contract documented in
//! `lib/workflow/runtime/tauri-bridge.ts` — five TS→Rust commands plus the
//! Rust→TS `workflow:trigger` event (emitted by the daemon, not a command).

#[cfg(feature = "tauri-host")]
use tauri::State;

use super::run_mirror::MirrorError;
use super::state::WorkflowState;
use super::triggers::file_watch::FileWatchKey;
use super::triggers::webhook_router::{IntegrationIngressEntry, WebhookEntry};
use super::types::{
    FileWatchAckInput, InFlightRunRow, PersistRunStateInput, RegisterTriggerInput,
    WorkflowWaitEventRow, WorkflowWaitpointDecisionInput, WorkflowWaitpointRow,
};

fn map_mirror_err(e: MirrorError) -> String {
    e.to_string()
}

/// `workflow_register_trigger` — add or update a trigger entry. The cron
/// daemon (or the eventual webhook router / inbound tap) reads the registry
/// to decide what to fire.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn workflow_register_trigger(
    state: State<'_, WorkflowState>,
    input: RegisterTriggerInput,
) -> Result<(), String> {
    workflow_register_trigger_for_state(state.inner(), input)
}

/// The body behind [`workflow_register_trigger`], shared with the service-plane
/// arm (`cognia-companion-rpc/src/rpc/service_plane.rs`) so the headless Node backend registers
/// its triggers with the same daemons the desktop renderer does. Every
/// `workflow_*_for_state` below exists for the same reason: the Tauri command
/// is one face of the body, the internal-plane RPC is the other, and neither
/// may drift from the other.
pub fn workflow_register_trigger_for_state(
    state: &WorkflowState,
    input: RegisterTriggerInput,
) -> Result<(), String> {
    match input.kind.as_str() {
        "trigger.cron" => {
            let cron = input
                .cron
                .as_deref()
                .ok_or_else(|| "trigger.cron requires a 'cron' field".to_string())?;
            state.cron.upsert(
                input.trigger_id.clone(),
                input.workflow_id.clone(),
                cron,
                input.timezone.as_deref(),
                input.enabled,
                input.binding.clone(),
            )?;
            Ok(())
        }
        // Webhook triggers register a path in the local axum router. The
        // path / method / response settings ride along on the same input.
        "trigger.webhook" => {
            let path = input
                .webhook_path
                .clone()
                .ok_or_else(|| format!("{} requires a 'webhookPath' field", input.kind))?;
            let entry = WebhookEntry {
                trigger_id: input.trigger_id.clone(),
                workflow_id: input.workflow_id.clone(),
                kind: input.kind.clone(),
                path,
                method: input
                    .webhook_method
                    .clone()
                    .unwrap_or_else(|| "POST".into()),
                hmac_secret: input.webhook_hmac_secret.clone(),
                signature_mode: crate::workflow::triggers::webhook_router::SignatureMode::Cognia,
                enabled: input.enabled,
                binding: input.binding.clone(),
                response_status: input.webhook_response_status.unwrap_or(200),
                response_body: input.webhook_response_body.clone(),
                await_response: input.webhook_await_response.unwrap_or(false),
                response_timeout_ms: input.webhook_response_timeout_ms.unwrap_or(0),
                delivery_id_header: input.webhook_delivery_id_header.clone(),
            };
            state.webhook.upsert(entry, &input.webhook_routes)?;
            Ok(())
        }
        "trigger.file.watch" => state.file_watch.upsert(&input),
        // TS-hook triggers ride browser-side subscription/fan-out paths (or
        // synthesized agent-team runs). Accept them as no-op registrations so
        // the renderer can sync every first-class trigger kind uniformly.
        "trigger.connector.inbound"
        // `trigger.connector.system` and `trigger.issue.event` were missing
        // here while `SYNCED_TRIGGER_KINDS` on the TS side registers the
        // former. Rust answered Err, `safeInvoke` swallowed it, and the
        // failure was invisible. Harmless while both are TS-hook triggers, and
        // exactly the shape a future kind that DOES need Rust state would fail
        // in.
        | "trigger.connector.system"
        | "trigger.issue.event"
        | "trigger.chat.message"
        | "trigger.goal.completed"
        | "trigger.terminal.command"
        | "trigger.desktop.event"
        | "trigger.integration.event"
        | "trigger.team"
        | "trigger.workflow.completed"
        | "trigger.plan.event"
        | "trigger.scheduler.taskCompleted"
        | "trigger.capture.item"
        | "trigger.memory.written"
        | "trigger.manual" => Ok(()),
        other => Err(format!(
            "workflow_register_trigger: unsupported kind '{other}'"
        )),
    }
}

/// `workflow_unregister_trigger` — remove a trigger by id. Idempotent;
/// missing ids are a no-op. Sweeps both the cron daemon and the webhook
/// router so callers don't have to remember which kind they registered.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn workflow_unregister_trigger(
    state: State<'_, WorkflowState>,
    workflow_id: String,
    trigger_id: String,
) -> Result<(), String> {
    workflow_unregister_trigger_for_state(state.inner(), workflow_id, trigger_id)
}

pub fn workflow_unregister_trigger_for_state(
    state: &WorkflowState,
    workflow_id: String,
    trigger_id: String,
) -> Result<(), String> {
    state.cron.remove(&workflow_id, &trigger_id);
    state.webhook.unregister(&workflow_id, &trigger_id);
    state
        .file_watch
        .remove(&FileWatchKey::new(&workflow_id, &trigger_id));
    Ok(())
}

/// `workflow_file_watch_ack` — what became of an occurrence a file watch
/// offered: a run has it, nothing runs for it, or that run has ended. The watch
/// offers again what was not answered, and asks every minute about a run whose
/// end it has not heard of, so a lost answer costs time and nothing else.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn workflow_file_watch_ack(
    state: State<'_, WorkflowState>,
    input: FileWatchAckInput,
) -> Result<(), String> {
    workflow_file_watch_ack_for_state(state.inner(), input)
}

pub fn workflow_file_watch_ack_for_state(
    state: &WorkflowState,
    input: FileWatchAckInput,
) -> Result<(), String> {
    state
        .file_watch
        .answer(
            &FileWatchKey::new(&input.workflow_id, &input.trigger_id),
            input.answer,
        )
        .map_err(map_mirror_err)
}

/// `workflow_get_webhook_url` — returns the http URL the user can hit to
/// fire a registered webhook trigger. Waits for a listener that is still
/// starting. Returns `None` when the trigger is not registered or nothing
/// listens on this Host.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn workflow_get_webhook_url(
    state: State<'_, WorkflowState>,
    workflow_id: String,
    trigger_id: String,
) -> Result<Option<String>, String> {
    workflow_get_webhook_url_for_state(state.inner(), workflow_id, trigger_id).await
}

pub async fn workflow_get_webhook_url_for_state(
    state: &WorkflowState,
    workflow_id: String,
    trigger_id: String,
) -> Result<Option<String>, String> {
    Ok(state
        .webhook
        .url_for_trigger(&workflow_id, &trigger_id)
        .await)
}

/// `workflow_webhook_respond` — deliver a dynamic HTTP response to a webhook
/// request the receiver is holding open. Called by the `io.webhook.respond`
/// node executor with the correlation id the trigger payload carried. Returns
/// `true` when a request was still waiting (false if it already timed out or
/// the id is unknown), so the executor can surface delivery status.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn workflow_webhook_respond(
    state: State<'_, WorkflowState>,
    correlation_id: String,
    status: u16,
    body: String,
    headers: Option<std::collections::BTreeMap<String, String>>,
) -> Result<bool, String> {
    workflow_webhook_respond_for_state(state.inner(), correlation_id, status, body, headers)
}

pub fn workflow_webhook_respond_for_state(
    state: &WorkflowState,
    correlation_id: String,
    status: u16,
    body: String,
    headers: Option<std::collections::BTreeMap<String, String>>,
) -> Result<bool, String> {
    Ok(state.webhook.respond(
        &correlation_id,
        super::triggers::webhook_router::DynamicResponse {
            status,
            body,
            headers: headers.unwrap_or_default(),
        },
    ))
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn integration_ingress_register(
    state: State<'_, WorkflowState>,
    input: IntegrationIngressEntry,
) -> Result<Option<String>, String> {
    integration_ingress_register_for_state(state.inner(), input)
}

pub fn integration_ingress_register_for_state(
    state: &WorkflowState,
    input: IntegrationIngressEntry,
) -> Result<Option<String>, String> {
    state.webhook.upsert_integration(input)
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn integration_ingress_unregister(
    state: State<'_, WorkflowState>,
    route_id: String,
    purge: Option<bool>,
) -> Result<(), String> {
    integration_ingress_unregister_for_state(state.inner(), route_id, purge)
}

pub fn integration_ingress_unregister_for_state(
    state: &WorkflowState,
    route_id: String,
    purge: Option<bool>,
) -> Result<(), String> {
    state.webhook.unregister_integration(&route_id);
    if purge.unwrap_or(false) {
        state
            .integration_spool
            .purge_route(&route_id)
            .map_err(|_| "Integration ingress route purge failed".to_string())?;
    }
    Ok(())
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn integration_ingress_get_url(
    state: State<'_, WorkflowState>,
    route_id: String,
) -> Result<Option<String>, String> {
    integration_ingress_get_url_for_state(state.inner(), route_id)
}

pub fn integration_ingress_get_url_for_state(
    state: &WorkflowState,
    route_id: String,
) -> Result<Option<String>, String> {
    Ok(state.webhook.integration_url(&route_id))
}

/// Claim the due deliveries of the named routes. Only the returned token
/// settles a delivery; an unsettled one is offered again when its claim ends.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn integration_ingress_poll(
    state: State<'_, WorkflowState>,
    route_ids: Vec<String>,
    limit: Option<usize>,
) -> Result<Vec<super::integration_spool::ClaimedDelivery>, String> {
    let spool = state.integration_spool.clone();
    tauri::async_runtime::spawn_blocking(move || {
        spool
            .claim(&route_ids, poll_limit(limit))
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

pub fn integration_ingress_poll_for_state(
    state: &WorkflowState,
    route_ids: Vec<String>,
    limit: Option<usize>,
) -> Result<Vec<super::integration_spool::ClaimedDelivery>, String> {
    state
        .integration_spool
        .claim(&route_ids, poll_limit(limit))
        .map_err(|error| error.to_string())
}

fn poll_limit(limit: Option<usize>) -> usize {
    limit.unwrap_or(100).min(500)
}

/// `false` when the token is no longer the delivery's current claim.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn integration_ingress_ack(
    state: State<'_, WorkflowState>,
    route_id: String,
    delivery_id: String,
    claim_token: String,
) -> Result<bool, String> {
    integration_ingress_ack_for_state(state.inner(), route_id, delivery_id, claim_token)
}

pub fn integration_ingress_ack_for_state(
    state: &WorkflowState,
    route_id: String,
    delivery_id: String,
    claim_token: String,
) -> Result<bool, String> {
    state
        .integration_spool
        .ack(&route_id, &delivery_id, &claim_token)
        .map_err(|error| error.to_string())
}

/// `release` gives the delivery back untried, which charges no attempt.
/// `false` when the token is no longer the delivery's current claim.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn integration_ingress_nack(
    state: State<'_, WorkflowState>,
    route_id: String,
    delivery_id: String,
    claim_token: String,
    release: Option<bool>,
) -> Result<bool, String> {
    integration_ingress_nack_for_state(state.inner(), route_id, delivery_id, claim_token, release)
}

pub fn integration_ingress_nack_for_state(
    state: &WorkflowState,
    route_id: String,
    delivery_id: String,
    claim_token: String,
    release: Option<bool>,
) -> Result<bool, String> {
    state
        .integration_spool
        .nack(
            &route_id,
            &delivery_id,
            &claim_token,
            release.unwrap_or(false),
        )
        .map_err(|error| error.to_string())
}

/// One page of a route's dead letters (ADR-0175).
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn integration_ingress_deadletters(
    state: State<'_, WorkflowState>,
    route_id: String,
    page_size: Option<u32>,
    page_token: Option<String>,
) -> Result<super::integration_spool::SpoolDeadLetterPage, String> {
    let page = cognia_problem::paging::PageRequest::from_parts(page_size, page_token.as_deref())
        .map_err(|error| error.to_string())?;
    let spool = state.integration_spool.clone();
    tauri::async_runtime::spawn_blocking(move || {
        spool
            .deadletters(&route_id, &page)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

pub fn integration_ingress_deadletters_for_state(
    state: &WorkflowState,
    route_id: String,
    page: &cognia_problem::paging::PageRequest,
) -> Result<super::integration_spool::SpoolDeadLetterPage, super::integration_spool::SpoolError> {
    state.integration_spool.deadletters(&route_id, page)
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn integration_ingress_deadletter(
    state: State<'_, WorkflowState>,
    route_id: String,
    delivery_id: String,
) -> Result<Option<super::integration_spool::SpoolDelivery>, String> {
    let spool = state.integration_spool.clone();
    tauri::async_runtime::spawn_blocking(move || {
        spool
            .deadletter(&route_id, &delivery_id)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

pub fn integration_ingress_deadletter_for_state(
    state: &WorkflowState,
    route_id: String,
    delivery_id: String,
) -> Result<Option<super::integration_spool::SpoolDelivery>, String> {
    state
        .integration_spool
        .deadletter(&route_id, &delivery_id)
        .map_err(|error| error.to_string())
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn integration_ingress_requeue(
    state: State<'_, WorkflowState>,
    route_id: String,
    delivery_id: String,
) -> Result<super::integration_spool::RequeueOutcome, String> {
    let spool = state.integration_spool.clone();
    tauri::async_runtime::spawn_blocking(move || {
        spool
            .requeue(&route_id, &delivery_id)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

pub fn integration_ingress_requeue_for_state(
    state: &WorkflowState,
    route_id: String,
    delivery_id: String,
) -> Result<super::integration_spool::RequeueOutcome, String> {
    state
        .integration_spool
        .requeue(&route_id, &delivery_id)
        .map_err(|error| error.to_string())
}

/// `workflow_persist_run_state` — upsert the SQLite mirror. Called from the
/// orchestrator after every step transition.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn workflow_persist_run_state(
    state: State<'_, WorkflowState>,
    input: PersistRunStateInput,
) -> Result<(), String> {
    let mirror = state.inner().mirror.clone();
    tokio::task::spawn_blocking(move || mirror.persist(&input).map_err(map_mirror_err))
        .await
        .map_err(|error| format!("workflow persist worker failed: {error}"))?
}

pub fn workflow_persist_run_state_for_state(
    state: &WorkflowState,
    input: PersistRunStateInput,
) -> Result<(), String> {
    state.mirror.persist(&input).map_err(map_mirror_err)
}

/// `workflow_reload_in_flight_runs` — return rows whose status is still
/// `running` / `waiting` / `paused` / `pending`. Called once on app boot;
/// the TS resume controller turns each row into a `workflow:resume` event.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn workflow_reload_in_flight_runs(
    state: State<'_, WorkflowState>,
) -> Result<Vec<InFlightRunRow>, String> {
    let mirror = state.inner().mirror.clone();
    tokio::task::spawn_blocking(move || mirror.list_in_flight().map_err(map_mirror_err))
        .await
        .map_err(|error| format!("workflow reload worker failed: {error}"))?
}

pub fn workflow_reload_in_flight_runs_for_state(
    state: &WorkflowState,
) -> Result<Vec<InFlightRunRow>, String> {
    state.mirror.list_in_flight().map_err(map_mirror_err)
}

/// `workflow_ack_completed` — drop a mirror row after a successful run.
#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn workflow_ack_completed(
    state: State<'_, WorkflowState>,
    run_id: String,
) -> Result<(), String> {
    let mirror = state.inner().mirror.clone();
    tokio::task::spawn_blocking(move || mirror.ack_completed(&run_id).map_err(map_mirror_err))
        .await
        .map_err(|error| format!("workflow ack worker failed: {error}"))?
}

pub fn workflow_ack_completed_for_state(
    state: &WorkflowState,
    run_id: String,
) -> Result<(), String> {
    state.mirror.ack_completed(&run_id).map_err(map_mirror_err)
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn workflow_waitpoint_create(
    state: State<'_, WorkflowState>,
    waitpoint: WorkflowWaitpointRow,
) -> Result<WorkflowWaitpointRow, String> {
    let mirror = state.inner().mirror.clone();
    tokio::task::spawn_blocking(move || mirror.create_waitpoint(&waitpoint).map_err(map_mirror_err))
        .await
        .map_err(|error| format!("workflow waitpoint create worker failed: {error}"))?
}

pub fn workflow_waitpoint_create_for_state(
    state: &WorkflowState,
    waitpoint: WorkflowWaitpointRow,
) -> Result<WorkflowWaitpointRow, String> {
    state
        .mirror
        .create_waitpoint(&waitpoint)
        .map_err(map_mirror_err)
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn workflow_waitpoint_get(
    state: State<'_, WorkflowState>,
    waitpoint_id: String,
) -> Result<Option<WorkflowWaitpointRow>, String> {
    let mirror = state.inner().mirror.clone();
    tokio::task::spawn_blocking(move || mirror.get_waitpoint(&waitpoint_id).map_err(map_mirror_err))
        .await
        .map_err(|error| format!("workflow waitpoint get worker failed: {error}"))?
}

pub fn workflow_waitpoint_get_for_state(
    state: &WorkflowState,
    waitpoint_id: String,
) -> Result<Option<WorkflowWaitpointRow>, String> {
    state
        .mirror
        .get_waitpoint(&waitpoint_id)
        .map_err(map_mirror_err)
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn workflow_waitpoint_list_pending(
    state: State<'_, WorkflowState>,
) -> Result<Vec<WorkflowWaitpointRow>, String> {
    let mirror = state.inner().mirror.clone();
    tokio::task::spawn_blocking(move || mirror.list_pending_waitpoints().map_err(map_mirror_err))
        .await
        .map_err(|error| format!("workflow waitpoint list worker failed: {error}"))?
}

pub fn workflow_waitpoint_list_pending_for_state(
    state: &WorkflowState,
) -> Result<Vec<WorkflowWaitpointRow>, String> {
    state
        .mirror
        .list_pending_waitpoints()
        .map_err(map_mirror_err)
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn workflow_waitpoint_decide(
    state: State<'_, WorkflowState>,
    input: WorkflowWaitpointDecisionInput,
) -> Result<bool, String> {
    let mirror = state.inner().mirror.clone();
    tokio::task::spawn_blocking(move || mirror.decide_waitpoint(&input).map_err(map_mirror_err))
        .await
        .map_err(|error| format!("workflow waitpoint decide worker failed: {error}"))?
}

pub fn workflow_waitpoint_decide_for_state(
    state: &WorkflowState,
    input: WorkflowWaitpointDecisionInput,
) -> Result<bool, String> {
    state
        .mirror
        .decide_waitpoint(&input)
        .map_err(map_mirror_err)
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn workflow_wait_event_persist(
    state: State<'_, WorkflowState>,
    event: WorkflowWaitEventRow,
) -> Result<(), String> {
    let mirror = state.inner().mirror.clone();
    tokio::task::spawn_blocking(move || mirror.persist_wait_event(&event).map_err(map_mirror_err))
        .await
        .map_err(|error| format!("workflow wait event persist worker failed: {error}"))?
}

pub fn workflow_wait_event_persist_for_state(
    state: &WorkflowState,
    event: WorkflowWaitEventRow,
) -> Result<(), String> {
    state
        .mirror
        .persist_wait_event(&event)
        .map_err(map_mirror_err)
}

#[cfg(feature = "tauri-host")]
#[tauri::command]
pub async fn workflow_wait_event_prune(
    state: State<'_, WorkflowState>,
    now: i64,
) -> Result<usize, String> {
    let mirror = state.inner().mirror.clone();
    tokio::task::spawn_blocking(move || mirror.prune_wait_events(now).map_err(map_mirror_err))
        .await
        .map_err(|error| format!("workflow wait event prune worker failed: {error}"))?
}

pub fn workflow_wait_event_prune_for_state(
    state: &WorkflowState,
    now: i64,
) -> Result<usize, String> {
    state.mirror.prune_wait_events(now).map_err(map_mirror_err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workflow::state::WorkflowState;
    use serde_json::json;

    #[test]
    fn integration_ingress_unregister_preserves_spool_unless_purge_requested() {
        let (state, _) = WorkflowState::open_in_memory_for_testing();
        let row = super::super::integration_spool::SpoolDelivery {
            route_id: "command-purge-route".into(),
            delivery_id: "delivery".into(),
            event_type: None,
            headers: Default::default(),
            body: "private".into(),
            received_at: "2026-11-01T00:00:00Z".into(),
            attempts: 0,
        };
        state.integration_spool.enqueue(&row).unwrap();
        let waiting = || {
            integration_ingress_deadletters_for_state(
                &state,
                row.route_id.clone(),
                &Default::default(),
            )
            .unwrap()
            .waiting
        };
        for purge in [None, Some(false)] {
            integration_ingress_unregister_for_state(&state, row.route_id.clone(), purge).unwrap();
            assert_eq!(waiting(), 1);
        }
        integration_ingress_unregister_for_state(&state, row.route_id.clone(), Some(true)).unwrap();
        assert_eq!(waiting(), 0);
        integration_ingress_unregister_for_state(&state, row.route_id.clone(), Some(true)).unwrap();
    }

    // Tauri's `State<'_, T>` is opaque, so the unit tests poke the underlying
    // mirror + cron through `WorkflowState` directly. The command bodies
    // themselves are 1-3 lines of pass-through, so the value of each test is
    // the IPC contract: which inputs succeed / fail and which side effects
    // they produce in the mirror or daemon.

    /// The service-plane arm reaches the daemons and the mirror through the
    /// `_for_state` bodies with no Tauri `State` in hand. A cron registration
    /// through that face must land in the same daemon the desktop's does, and
    /// the run-state round trip (persist, reload, ack) must be the crash-resume
    /// contract the TS orchestrator relies on.
    #[test]
    fn the_shared_bodies_drive_the_same_daemons_and_mirror_as_the_commands() {
        let (state, _) = WorkflowState::open_in_memory_for_testing();
        workflow_register_trigger_for_state(
            &state,
            RegisterTriggerInput {
                trigger_id: "trg_1".into(),
                workflow_id: "wf_1".into(),
                kind: "trigger.cron".into(),
                enabled: true,
                cron: Some("0 0 9 * * 1-5".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(state.cron.entry_count(), 1);
        workflow_unregister_trigger_for_state(&state, "wf_1".into(), "trg_1".into()).unwrap();
        assert_eq!(state.cron.entry_count(), 0);

        workflow_persist_run_state_for_state(
            &state,
            PersistRunStateInput {
                run_id: "run_1".into(),
                workflow_id: "wf_1".into(),
                status: "running".into(),
                last_step_id: None,
                snapshot: Some(json!({ "id": "wf_1" })),
            },
        )
        .unwrap();
        let rows = workflow_reload_in_flight_runs_for_state(&state).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].run_id, "run_1");
        workflow_ack_completed_for_state(&state, "run_1".into()).unwrap();
        assert!(workflow_reload_in_flight_runs_for_state(&state)
            .unwrap()
            .is_empty());

        let err = workflow_register_trigger_for_state(
            &state,
            RegisterTriggerInput {
                trigger_id: "trg_2".into(),
                workflow_id: "wf_1".into(),
                kind: "trigger.nope".into(),
                enabled: true,
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(err.contains("unsupported kind"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn file_watch_commands_name_a_watch_by_workflow_and_node() {
        let dir = tempfile::tempdir().unwrap();
        let (state, _) = WorkflowState::open_in_memory_for_testing();
        for workflow_id in ["wf", "copy"] {
            workflow_register_trigger_for_state(
                &state,
                RegisterTriggerInput {
                    trigger_id: "node".into(),
                    workflow_id: workflow_id.into(),
                    kind: "trigger.file.watch".into(),
                    enabled: true,
                    file_watch_root: Some(dir.path().display().to_string()),
                    ..Default::default()
                },
            )
            .unwrap();
        }
        assert_eq!(state.file_watch.len(), 2);
        workflow_unregister_trigger_for_state(&state, "copy".into(), "node".into()).unwrap();
        assert_eq!(state.file_watch.len(), 1);

        // Taken by a run after the watch was removed: the next one waits for it.
        let ack = |answer| {
            let input = json!({ "workflowId": "copy", "triggerId": "node" });
            let mut input = input.as_object().unwrap().clone();
            input.extend(serde_json::from_value::<serde_json::Map<_, _>>(answer).unwrap());
            let input = serde_json::from_value(input.into()).unwrap();
            workflow_file_watch_ack_for_state(&state, input).unwrap();
        };
        let held = |workflow_id| {
            let key = FileWatchKey::new(workflow_id, "node");
            state.mirror.file_watch_run(&key).unwrap()
        };
        ack(json!({ "state": "admitted", "occurrenceKey": "o1", "runId": "r1" }));
        assert_eq!(held("copy"), Some(("r1".into(), false)));
        assert_eq!(held("wf"), None);
        ack(json!({ "state": "ended", "runId": "r1" }));
        assert_eq!(held("copy"), None);
    }

    #[test]
    fn register_a_cron_trigger_lands_in_the_daemon() {
        let (state, _) = WorkflowState::open_in_memory_for_testing();
        state
            .cron
            .upsert(
                "trg_1".into(),
                "wf_1".into(),
                "0 0 9 * * 1-5",
                None,
                true,
                None,
            )
            .unwrap();
        assert_eq!(state.cron.entry_count(), 1);
    }

    #[test]
    fn register_a_cron_with_invalid_expression_returns_an_error() {
        let (state, _) = WorkflowState::open_in_memory_for_testing();
        let err = state
            .cron
            .upsert(
                "trg_1".into(),
                "wf_1".into(),
                "completely broken",
                None,
                true,
                None,
            )
            .unwrap_err();
        assert!(err.contains("invalid cron"));
        assert_eq!(state.cron.entry_count(), 0);
    }

    #[test]
    fn unregister_is_idempotent_for_unknown_ids() {
        let (state, _) = WorkflowState::open_in_memory_for_testing();
        state.cron.remove("wf_missing", "never_registered");
        assert_eq!(state.cron.entry_count(), 0);
    }

    #[test]
    fn persist_then_reload_round_trips() {
        let (state, _) = WorkflowState::open_in_memory_for_testing();
        let input = PersistRunStateInput {
            run_id: "run_a".into(),
            workflow_id: "wf_1".into(),
            status: "running".into(),
            last_step_id: Some("n_a".into()),
            snapshot: Some(json!({"id": "wf_1", "schemaVersion": 1, "name": "x"})),
        };
        state.mirror.persist(&input).unwrap();
        let in_flight = state.mirror.list_in_flight().unwrap();
        assert_eq!(in_flight.len(), 1);
        assert_eq!(in_flight[0].run_id, "run_a");
    }

    #[test]
    fn ack_completed_removes_the_mirror_row() {
        let (state, _) = WorkflowState::open_in_memory_for_testing();
        state
            .mirror
            .persist(&PersistRunStateInput {
                run_id: "run_a".into(),
                workflow_id: "wf_1".into(),
                status: "running".into(),
                last_step_id: None,
                snapshot: Some(json!({"id": "wf_1", "schemaVersion": 1, "name": "x"})),
            })
            .unwrap();
        state.mirror.ack_completed("run_a").unwrap();
        assert_eq!(state.mirror.count().unwrap(), 0);
    }
}
