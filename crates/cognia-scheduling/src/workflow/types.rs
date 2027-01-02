//! Shared types for the workflow subsystem.
//!
//! These mirror the IPC contract documented in `lib/workflow/runtime/tauri-bridge.ts`
//! and the TypeScript definitions in `packages/plugin-contract/src/types/workflow/visual.ts`. Field names are
//! kept identical (camelCase via serde rename_all) so the JSON bridge has zero
//! impedance.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Sub-set of the workflow node-kind union that Rust cares about — namely the
/// trigger kinds. Other kinds (action / ai / flow / data / io / annotation) are
/// passed through as opaque strings since the Rust side never inspects them.
#[allow(dead_code)]
pub const TRIGGER_KINDS: &[&str] = &[
    "trigger.manual",
    "trigger.cron",
    "trigger.connector.inbound",
    "trigger.chat.message",
    "trigger.webhook",
    "trigger.integration.event",
    "trigger.team",
    "trigger.goal.completed",
    "trigger.desktop.event",
    "trigger.terminal.command",
    "trigger.workflow.completed",
];

/// Run lifecycle states. Mirrors `RunStatus` in `packages/plugin-contract/src/types/workflow/visual.ts`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RunStatus {
    Pending,
    Running,
    Waiting,
    Paused,
    Succeeded,
    Failed,
    Cancelled,
}

impl RunStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Waiting => "waiting",
            Self::Paused => "paused",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "pending" => Self::Pending,
            "running" => Self::Running,
            "waiting" => Self::Waiting,
            "paused" => Self::Paused,
            "succeeded" => Self::Succeeded,
            "failed" => Self::Failed,
            "cancelled" => Self::Cancelled,
            _ => return None,
        })
    }

    /// Whether this state means the run is no longer in flight. Resumed runs
    /// are filtered against this set on app boot.
    #[allow(dead_code)]
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Succeeded | Self::Failed | Self::Cancelled)
    }
}

/// Trigger binding — adapter / session / conversation / character ids the
/// trigger filters on. Mirrors `WorkflowTriggerBinding` in TS.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerBinding {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adapter_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub character_id: Option<String>,
}

/// Input for `workflow_register_trigger`. Sent from TS when a workflow is
/// saved (or its triggers change).
#[derive(Default, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterTriggerInput {
    pub trigger_id: String,
    pub workflow_id: String,
    pub kind: String,
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cron: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub webhook_path: Option<String>,
    /// The path of every webhook of the workflow, by trigger id, as this
    /// registration pass leaves them. A path one of them gives up is free for
    /// the trigger being registered.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub webhook_routes: BTreeMap<String, String>,
    /// HTTP method the receiver allows. Defaults to "POST" when absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub webhook_method: Option<String>,
    /// Optional HMAC-SHA-256 secret for the X-Signature-256 header.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub webhook_hmac_secret: Option<String>,
    /// Status code returned to the caller. Defaults to 200 when absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub webhook_response_status: Option<u16>,
    /// Optional response body, returned verbatim when the trigger waits for no
    /// reply, and when its run ended well without writing one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub webhook_response_body: Option<String>,
    /// True when this trigger leads to an `io.webhook.respond` node: the
    /// receiver then holds the request open for the run's reply.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub webhook_await_response: Option<bool>,
    /// How long (ms) an `await_response` request waits for the reply before it
    /// is a 504. Absent / 0 = the Rust default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub webhook_response_timeout_ms: Option<u64>,
    /// Request header carrying the sender's delivery id. A retried delivery
    /// repeats it, so the run it started is not started again. Absent: the
    /// standard `Idempotency-Key` header is read instead.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub webhook_delivery_id_header: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binding: Option<TriggerBinding>,
    // ── trigger.file.watch ────────────────────────────────────────────────
    /// Absolute directory to watch. Required for `trigger.file.watch`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_watch_root: Option<String>,
    /// Include globs, relative to the root. Empty watches everything under it.
    /// `*` and `?` stay inside one name, `**` spans directories.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_watch_globs: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_watch_ignore_globs: Option<Vec<String>>,
    /// Honour every `.gitignore` in the tree and, inside a repository, those
    /// above it. Defaults to true.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_watch_respect_gitignore: Option<bool>,
    /// created / modified / removed / renamed. Empty means any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_watch_events: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_watch_recursive: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_watch_debounce_ms: Option<u64>,
    /// Quiet required after the run ended before its changes are judged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_watch_settle_ms: Option<u64>,
    /// Keep a listing of the tree, and emit one summary event for what was
    /// created, modified and removed while the process was down.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_watch_catch_up_on_start: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_watch_max_fires_per_minute: Option<u32>,
}

/// The TriggerEvent envelope emitted from Rust to TS via the
/// `workflow:trigger` Tauri event.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerEvent {
    pub workflow_id: String,
    pub kind: String,
    /// Exact trigger-node id that produced this event.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_id: Option<String>,
    pub payload: serde_json::Value,
    /// When the occurrence happened (ms since epoch). A scheduled trigger
    /// reports its slot, not the moment this host woke up to fire it.
    pub origin_at: i64,
    /// The source's own identity for this occurrence: a provider delivery id
    /// for a webhook. Two hosts that see the same occurrence report the same
    /// key; two different occurrences never share one. Absent when the source
    /// gives none, so the run is keyed as a one-off (ADR-0224).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occurrence_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binding: Option<TriggerBinding>,
}

/// What the runtime answers about one file-watch occurrence, or about the run
/// it started. An occurrence without an answer is offered again.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileWatchAckInput {
    pub workflow_id: String,
    pub trigger_id: String,
    #[serde(flatten)]
    pub answer: FileWatchAnswer,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum FileWatchAnswer {
    /// A run took it. The watch waits for `run_id` to end; without one the run
    /// is on another Host and writes nothing here.
    Admitted {
        occurrence_key: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
    },
    /// Nothing runs for it, for a reason that trying again would not change.
    Skipped { occurrence_key: String },
    /// The run is over. `writes` is absent when its steps are not known.
    Ended {
        run_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        writes: Option<Vec<RunWriteWindow>>,
    },
}

/// A time (epoch ms) in which a run may have written files itself, with the
/// absolute paths it wrote when they are known exactly.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunWriteWindow {
    pub from: i64,
    pub to: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paths: Option<Vec<String>>,
}

/// How one file watch is doing, sent with `workflow:file-watch-status`
/// whenever it changes and, while the watch waits for a run, every minute.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileWatchStatus {
    pub workflow_id: String,
    pub trigger_id: String,
    pub root: String,
    /// The run this watch waits for before it fires again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// Why changes may be missing. Absent while watching is complete.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub problem: Option<FileWatchProblem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileWatchProblem {
    pub code: FileWatchProblemCode,
    /// The system's own words, or the first directory concerned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// Since when (epoch ms).
    pub since: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FileWatchProblemCode {
    /// The system watcher stopped or could not start again.
    WatchFailed,
    /// The watched directory is gone or cannot be opened.
    RootMissing,
    /// The system dropped events; the tree is being compared.
    EventsLost,
    /// Too many files to remember, so changes made while the app is closed
    /// are not reported.
    TooManyFiles,
    /// Some directories could not be read during the last comparison.
    Unreadable,
    /// Events were dropped and no listing was kept, so files deleted at that
    /// moment are unknown.
    DeletionsUnknown,
    /// No runtime takes this watch's events.
    NotTaken,
    /// The stored listing could not be read or written.
    ListingFailed,
}

/// Input for `workflow_persist_run_state`. The TS side calls this on every
/// step transition so a webview crash leaves the Rust mirror with enough
/// state to surface the run on the next boot.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistRunStateInput {
    pub run_id: String,
    pub workflow_id: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_step_id: Option<String>,
    /// Frozen workflow definition; only included on first persist. Subsequent
    /// persists send an absent `snapshot` to keep IPC payloads small.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<serde_json::Value>,
}

/// One row returned by `workflow_reload_in_flight_runs`. Includes the
/// frozen snapshot so the TS orchestrator can re-invoke without re-reading
/// Dexie.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InFlightRunRow {
    pub run_id: String,
    pub workflow_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_step_id: Option<String>,
    pub snapshot: serde_json::Value,
    pub started_at: i64,
}

/// Native mirror of the renderer's durable workflow checkpoint.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowWaitpointRow {
    pub id: String,
    pub kind: String,
    pub status: String,
    pub run_id: String,
    pub workflow_id: String,
    pub step_id: String,
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub correlation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub created_at: i64,
    pub not_before: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notification_sent_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution_notification_sent_at: Option<i64>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowWaitpointDecisionInput {
    pub id: String,
    pub status: String,
    pub resolution: serde_json::Value,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowWaitEventRow {
    pub id: String,
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub correlation_id: Option<String>,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<serde_json::Value>,
    pub emitted_at: i64,
    pub expires_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub consumed_by_waitpoint_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub consumed_at: Option<i64>,
}

/// Webhook trigger payload — the body of the inbound HTTP request, plus
/// surface metadata so workflows can branch on the request method or query
/// params without parsing them themselves. Constructed in Phase 5b when the
/// webhook router lands; the type is defined now so the contract is locked.
#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebhookTriggerPayload {
    pub method: String,
    pub path: String,
    pub headers: std::collections::BTreeMap<String, String>,
    pub query: std::collections::BTreeMap<String, String>,
    pub body: serde_json::Value,
    /// True when the body parsed as JSON; false when it was returned as a
    /// raw string blob.
    pub body_was_json: bool,
    /// Correlation id for the held-open response channel. Present only when
    /// the receiver is awaiting a dynamic response (the trigger leads to an
    /// `io.webhook.respond` node); the workflow echoes it back through the
    /// `workflow_webhook_respond` command. Absent for fire-and-forget hooks.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub correlation_id: Option<String>,
    /// Correlation id of the admission hold. Every plain webhook request
    /// carries one: the runtime acknowledges it through the same
    /// `workflow_webhook_respond` reply channel once Execution Authority has
    /// durably reserved the run (a 2xx naming it in `x-cognia-run-id` /
    /// `x-cognia-handoff-id`), or refuses it (any other status, returned to
    /// the sender verbatim). The router answers only after that.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub admission_id: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_status_round_trips_via_serde() {
        for status in [
            RunStatus::Pending,
            RunStatus::Running,
            RunStatus::Waiting,
            RunStatus::Paused,
            RunStatus::Succeeded,
            RunStatus::Failed,
            RunStatus::Cancelled,
        ] {
            let s = serde_json::to_string(&status).unwrap();
            let back: RunStatus = serde_json::from_str(&s).unwrap();
            assert_eq!(status, back);
            assert_eq!(RunStatus::parse(status.as_str()), Some(status));
        }
    }

    #[test]
    fn run_status_is_terminal_marks_only_finished_states() {
        assert!(!RunStatus::Pending.is_terminal());
        assert!(!RunStatus::Running.is_terminal());
        assert!(!RunStatus::Waiting.is_terminal());
        assert!(!RunStatus::Paused.is_terminal());
        assert!(RunStatus::Succeeded.is_terminal());
        assert!(RunStatus::Failed.is_terminal());
        assert!(RunStatus::Cancelled.is_terminal());
    }

    #[test]
    fn run_status_from_str_returns_none_for_unknown_strings() {
        assert!(RunStatus::parse("nonsense").is_none());
        assert!(RunStatus::parse("").is_none());
    }

    #[test]
    fn register_trigger_input_round_trips_with_camelcase_fields() {
        let input = RegisterTriggerInput {
            trigger_id: "trg_1".into(),
            workflow_id: "wf_1".into(),
            kind: "trigger.cron".into(),
            enabled: true,
            cron: Some("0 9 * * 1-5".into()),
            timezone: Some("Asia/Shanghai".into()),
            webhook_path: None,
            webhook_method: None,
            webhook_hmac_secret: None,
            webhook_response_status: None,
            webhook_response_body: None,
            webhook_await_response: None,
            webhook_response_timeout_ms: None,
            binding: Some(TriggerBinding {
                adapter_id: Some("telegram_main".into()),
                ..Default::default()
            }),
            // Rest defaulted, so a new trigger's fields never break a test
            // about a different trigger's wire shape.
            ..Default::default()
        };
        let s = serde_json::to_string(&input).unwrap();
        // camelCase must hold for the IPC contract.
        assert!(s.contains("\"triggerId\""));
        assert!(s.contains("\"workflowId\""));
        assert!(s.contains("\"adapterId\""));
        let back: RegisterTriggerInput = serde_json::from_str(&s).unwrap();
        assert_eq!(back.trigger_id, "trg_1");
        assert_eq!(back.cron.as_deref(), Some("0 9 * * 1-5"));
    }

    #[test]
    fn trigger_event_serializes_with_camelcase_origin_at() {
        let ev = TriggerEvent {
            workflow_id: "wf_1".into(),
            kind: "trigger.cron".into(),
            trigger_id: Some("trg_1".into()),
            payload: serde_json::json!({ "tick": true }),
            origin_at: 1_700_000_000_000,
            occurrence_key: None,
            binding: None,
        };
        let s = serde_json::to_string(&ev).unwrap();
        assert!(s.contains("\"workflowId\""));
        assert!(s.contains("\"triggerId\":\"trg_1\""));
        assert!(s.contains("\"originAt\""));
        assert!(s.contains("1700000000000"));
    }

    #[test]
    fn file_watch_answers_read_the_shape_the_bridge_sends() {
        let read = |answer: serde_json::Value| {
            let mut input = serde_json::json!({ "workflowId": "wf", "triggerId": "t" });
            input
                .as_object_mut()
                .unwrap()
                .extend(answer.as_object().unwrap().clone());
            serde_json::from_value::<FileWatchAckInput>(input)
                .unwrap()
                .answer
        };
        assert!(matches!(
            read(serde_json::json!({ "state": "admitted", "occurrenceKey": "o1", "runId": "r1" })),
            FileWatchAnswer::Admitted { run_id: Some(run), .. } if run == "r1"
        ));
        assert!(matches!(
            read(serde_json::json!({ "state": "skipped", "occurrenceKey": "o1" })),
            FileWatchAnswer::Skipped { .. }
        ));
        let FileWatchAnswer::Ended {
            writes: Some(writes),
            ..
        } = read(serde_json::json!({
            "state": "ended",
            "runId": "r1",
            "writes": [{ "from": 1, "to": 2, "paths": ["/a"] }, { "from": 3, "to": 4 }],
        }))
        else {
            panic!("ended with writes");
        };
        assert_eq!(writes[0].paths.as_deref(), Some(&["/a".to_string()][..]));
        assert_eq!((writes[1].from, writes[1].to), (3, 4));
        assert!(writes[1].paths.is_none());
    }

    #[test]
    fn a_file_watch_status_serializes_its_problem_code_in_kebab_case() {
        let status = FileWatchStatus {
            workflow_id: "wf".into(),
            trigger_id: "t".into(),
            root: "/r".into(),
            run_id: None,
            problem: Some(FileWatchProblem {
                code: FileWatchProblemCode::TooManyFiles,
                detail: None,
                since: 7,
            }),
        };
        assert_eq!(
            serde_json::to_value(&status).unwrap(),
            serde_json::json!({
                "workflowId": "wf",
                "triggerId": "t",
                "root": "/r",
                "problem": { "code": "too-many-files", "since": 7 },
            })
        );
    }

    #[test]
    fn trigger_kinds_constant_lists_every_known_trigger() {
        for kind in TRIGGER_KINDS {
            assert!(kind.starts_with("trigger."));
        }
        assert!(TRIGGER_KINDS.contains(&"trigger.manual"));
        assert!(TRIGGER_KINDS.contains(&"trigger.cron"));
        assert!(TRIGGER_KINDS.contains(&"trigger.connector.inbound"));
        assert!(TRIGGER_KINDS.contains(&"trigger.chat.message"));
        assert!(TRIGGER_KINDS.contains(&"trigger.webhook"));
        assert!(TRIGGER_KINDS.contains(&"trigger.team"));
        assert!(TRIGGER_KINDS.contains(&"trigger.goal.completed"));
        assert!(TRIGGER_KINDS.contains(&"trigger.desktop.event"));
        assert!(TRIGGER_KINDS.contains(&"trigger.terminal.command"));
        assert!(TRIGGER_KINDS.contains(&"trigger.workflow.completed"));
    }
}
