//! In-process cron daemon for workflow triggers.
//!
//! Distinct from `crate::scheduler` (OS-level Task Scheduler / launchd / systemd).
//! That one delegates to the operating system; we want a daemon that fires
//! while the Tauri *process* is running, regardless of webview state. Minimizing
//! to the tray must keep workflows ticking — that's the whole reason we run this
//! in Rust instead of the renderer.
//!
//! Design:
//!
//! - One tokio task per process, sleeping until the soonest next-fire across
//!   all registered cron triggers. The generic "sleep until soonest, wake
//!   early on mutation" loop mechanics (shared with
//!   `crate::scheduler::daemon`) live in `crate::timing::alarm_daemon`; this
//!   module keeps the cron-expression parsing and owns the multi-shot
//!   re-arm decision (unlike the plain alarm daemon, a fired cron entry
//!   recomputes its next occurrence and re-arms itself).
//! - Wakes up after each fire OR when the registry is mutated (add / remove /
//!   update). A `Notify` handle (inside the shared core) steers the sleep loop.
//! - On fire, emits a `TriggerEvent` via the supplied emitter (a closure the
//!   caller binds to `AppHandle::emit`). The TS bridge resolves the workflow
//!   id and invokes the orchestrator.

use crate::timing::normalize_day_of_week;
use std::str::FromStr;
use std::sync::Arc;

use chrono::{DateTime, Local, LocalResult, NaiveDate, TimeZone, Utc};
use chrono_tz::Tz;
use cron::{Schedule, TimeUnitSpec};

use crate::timing::{Alarm, AlarmDaemonCore, DueEmitter};
use crate::workflow::types::{FileWatchStatus, TriggerBinding, TriggerEvent};

/// One tracked cron entry. `next_fire_at` is computed at insert time and
/// recomputed after every fire — this avoids re-walking the schedule
/// iterator (`Schedule::upcoming`) on the hot path of the loop.
#[derive(Debug, Clone)]
struct CronEntry {
    trigger_id: String,
    workflow_id: String,
    schedule: Schedule,
    timezone: Option<Tz>,
    enabled: bool,
    binding: Option<TriggerBinding>,
    next_fire_at: Option<DateTime<Utc>>,
}

impl CronEntry {
    /// Recompute the next fire after `anchor`. Returns `None` if the schedule
    /// has no future fires (e.g., a one-shot expression that has already run).
    fn recompute(&mut self, anchor: DateTime<Utc>) {
        self.next_fire_at = next_fire_after(
            &self.schedule,
            self.timezone,
            anchor,
            self.next_fire_at.unwrap_or(anchor),
        );
    }
}

fn parse_workflow_schedule(expression: &str) -> Result<Schedule, String> {
    let trimmed = expression.trim();
    if trimmed.is_empty() {
        return Err("invalid cron: expression is empty".to_string());
    }
    if trimmed.contains('L') || trimmed.contains('#') {
        return Err(format!(
            "invalid cron '{trimmed}': workflow cron does not support L or # modifiers"
        ));
    }
    let field_count = trimmed.split_whitespace().count();
    let normalized = match field_count {
        5 | 6 => {
            let mut fields: Vec<_> = trimmed.split_whitespace().map(str::to_string).collect();
            let day_of_week_index = fields.len() - 1;
            fields[day_of_week_index] = normalize_day_of_week(&fields[day_of_week_index])?;
            if field_count == 5 {
                fields.insert(0, "0".to_string());
            }
            fields.join(" ")
        }
        _ if trimmed.starts_with('@') => trimmed.to_string(),
        _ => {
            return Err(format!(
                "invalid cron '{trimmed}': expected 5 or 6 fields, got {field_count}"
            ))
        }
    };
    let schedule = Schedule::from_str(&normalized)
        .map_err(|error| format!("invalid cron '{trimmed}': {error}"))?;
    let possible = schedule.months().iter().any(|month| {
        schedule
            .days_of_month()
            .iter()
            .any(|day| NaiveDate::from_ymd_opt(2000, month, day).is_some())
    });
    if !possible {
        return Err(format!(
            "invalid cron '{trimmed}': no matching calendar date"
        ));
    }
    Ok(schedule)
}

/// A schedule already running before a fall-back keeps its first pass.
/// A schedule armed during the second pass can still use its remaining slots.
fn next_fire_after(
    schedule: &Schedule,
    timezone: Option<Tz>,
    anchor: DateTime<Utc>,
    armed_at: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    match timezone {
        Some(zone) => next_in_zone(schedule, &zone, anchor, armed_at),
        None => next_in_zone(schedule, &Local, anchor, armed_at),
    }
}

fn next_in_zone<Z: TimeZone>(
    schedule: &Schedule,
    zone: &Z,
    anchor: DateTime<Utc>,
    armed_at: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    // Iterate local fields on a monotonic calendar. A zoned iterator adds
    // one real second first, which rewinds its search at 01:59:59.
    let wall = anchor
        .with_timezone(zone)
        .naive_local()
        .max(armed_at.with_timezone(zone).naive_local());
    schedule.after(&wall.and_utc()).find_map(|candidate| {
        let next = match zone.from_local_datetime(&candidate.naive_utc()) {
            LocalResult::None => return None,
            LocalResult::Single(next) => next,
            LocalResult::Ambiguous(first, second) => {
                if first < armed_at {
                    second
                } else {
                    first
                }
            }
        };
        (next > anchor).then(|| next.with_timezone(&Utc))
    })
}

impl Alarm for CronEntry {
    fn fire_at(&self) -> Option<DateTime<Utc>> {
        if self.enabled {
            self.next_fire_at
        } else {
            None
        }
    }
}

/// Trait the daemon uses to emit fired events. Production binds this to
/// `AppHandle::emit("workflow:trigger", payload)`; tests inject a recording
/// emitter.
pub trait TriggerEmitter: Send + Sync + 'static {
    fn emit(&self, event: TriggerEvent);

    fn emit_integration_delivery_available(&self, _route_id: &str, _delivery_id: &str) {}

    fn emit_file_watch_status(&self, _status: FileWatchStatus) {}
}

/// In-test emitter that records every fired event for assertions.
#[cfg(test)]
#[derive(Default, Clone)]
pub struct RecordingEmitter {
    pub fired: Arc<parking_lot::Mutex<Vec<TriggerEvent>>>,
}

#[cfg(test)]
impl TriggerEmitter for RecordingEmitter {
    fn emit(&self, event: TriggerEvent) {
        self.fired.lock().push(event);
    }
}

/// Binds the generic `DueEmitter<CronEntry>` core to `TriggerEmitter`.
/// Always recomputes and returns `Some` to re-arm — a cron trigger is
/// multi-shot; it's only ever dropped by an explicit `remove()`.
struct CronDueAdapter {
    inner: Arc<dyn TriggerEmitter>,
}

impl DueEmitter<CronEntry> for CronDueAdapter {
    fn emit(
        &self,
        _id: &str,
        _generation: u64,
        mut entry: CronEntry,
        fired_at: DateTime<Utc>,
    ) -> Option<CronEntry> {
        // The occurrence is the slot the schedule named, not the moment this
        // loop got to it. A host that slept through the slot and fires it on
        // wake must report the same instant as one that fired on time, or the
        // two runs get two keys (ADR-0224). The slots after it that passed
        // meanwhile are counted where the missed-run policy is applied, in
        // `lib/workflow/runtime/cron-catchup.ts`: every other due trigger
        // waits for this call.
        let slot = entry.next_fire_at.unwrap_or(fired_at);
        entry.recompute(fired_at);
        let next_scheduled_for = entry.next_fire_at.map(|ts| ts.timestamp_millis());
        let event = TriggerEvent {
            workflow_id: entry.workflow_id.clone(),
            kind: "trigger.cron".into(),
            trigger_id: Some(entry.trigger_id.clone()),
            payload: serde_json::json!({
                "triggerId": entry.trigger_id,
                "firedAt": fired_at.timestamp_millis(),
                "scheduledFor": slot.timestamp_millis(),
                "nextScheduledFor": next_scheduled_for,
            }),
            origin_at: slot.timestamp_millis(),
            occurrence_key: None,
            binding: entry.binding.clone(),
        };
        self.inner.emit(event);
        Some(entry)
    }
}

/// Public handle to the daemon. Cloning is cheap and shares the same inner
/// state; pass clones into Tauri commands.
#[derive(Clone)]
pub struct CronDaemon {
    core: AlarmDaemonCore<CronEntry, CronDueAdapter>,
}

impl CronDaemon {
    pub fn new(emitter: Arc<dyn TriggerEmitter>) -> Self {
        Self {
            core: AlarmDaemonCore::new(Arc::new(CronDueAdapter { inner: emitter })),
        }
    }

    /// Add or replace an entry. Returns `Err` when the cron expression fails
    /// to parse — callers surface the message back to the TS bridge.
    pub fn upsert(
        &self,
        trigger_id: String,
        workflow_id: String,
        cron_expr: &str,
        timezone: Option<&str>,
        enabled: bool,
        binding: Option<TriggerBinding>,
    ) -> Result<(), String> {
        let schedule = parse_workflow_schedule(cron_expr)?;
        let timezone = timezone
            .map(|value| {
                value.parse::<Tz>().map_err(|_| {
                    format!("invalid cron timezone '{value}': expected an IANA timezone")
                })
            })
            .transpose()?;
        let now = Utc::now();
        let runtime_key = runtime_trigger_key(&workflow_id, &trigger_id);
        let mut entry = CronEntry {
            trigger_id: trigger_id.clone(),
            workflow_id,
            schedule,
            timezone,
            enabled,
            binding,
            next_fire_at: None,
        };
        entry.recompute(now);
        if entry.next_fire_at.is_none() {
            return Err(format!("invalid cron '{cron_expr}': no future occurrence"));
        }
        self.core.upsert(runtime_key, entry);
        Ok(())
    }

    pub fn remove(&self, workflow_id: &str, trigger_id: &str) {
        self.core
            .remove(&runtime_trigger_key(workflow_id, trigger_id));
    }

    #[allow(dead_code)]
    pub fn entry_count(&self) -> usize {
        self.core.entry_count()
    }

    /// Convenience for tests + the diagnostics tab — returns the next-fire
    /// timestamp the loop is currently waiting on.
    #[allow(dead_code)]
    pub fn next_fire_at(&self) -> Option<DateTime<Utc>> {
        self.core.next_fire_at()
    }

    /// Spawn the long-running tokio task that drives firing. Should be called
    /// once during app boot.
    ///
    /// Uses `cognia_core::rt::spawn` so it is safe to call from the Tauri
    /// `setup` closure (which runs on the main thread without a Tokio
    /// runtime entered). `tokio::spawn` would panic with
    /// "there is no reactor running" in that context.
    pub fn spawn(self) {
        cognia_core::rt::spawn(async move {
            self.run_loop().await;
        });
    }

    /// The actual loop body. Public for tests so they can call it via
    /// `tokio::time::pause()` and step the clock manually if needed; in
    /// production we always call `spawn`.
    pub async fn run_loop(self) {
        self.core.run_loop().await;
    }
}

fn runtime_trigger_key(workflow_id: &str, trigger_id: &str) -> String {
    format!("{workflow_id}\0{trigger_id}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;
    use std::time::Duration;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct DialectContract {
        anchor_utc: String,
        timezone: String,
        cases: Vec<DialectCase>,
        timezone_cases: Vec<TimezoneCase>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct DialectCase {
        expression: String,
        accepted: bool,
        next_utc: Option<String>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct TimezoneCase {
        name: String,
        expression: String,
        timezone: String,
        anchor_utc: String,
        next_utc: Vec<String>,
    }

    #[test]
    fn workflow_cron_shared_vectors() {
        let vectors: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../../protocol/workflow-cron-vectors.json"
        ))
        .unwrap();
        for case in vectors["cases"].as_array().unwrap() {
            let expression = case["expression"].as_str().unwrap();
            let parsed = parse_workflow_schedule(expression);
            assert_eq!(
                parsed.is_err(),
                case["reject"].as_bool().unwrap_or(false),
                "{}",
                case["name"]
            );
            if let Ok(schedule) = parsed {
                let timezone = case["timezone"].as_str().unwrap_or("UTC").parse().unwrap();
                let mut anchor = DateTime::parse_from_rfc3339(case["from"].as_str().unwrap())
                    .unwrap()
                    .with_timezone(&Utc);
                let expected = case["next"].as_array().unwrap();
                assert_eq!(expected.len(), 3);
                for expected in expected {
                    let next = next_fire_after(&schedule, Some(timezone), anchor, anchor).unwrap();
                    assert_eq!(
                        next,
                        DateTime::parse_from_rfc3339(expected.as_str().unwrap())
                            .unwrap()
                            .with_timezone(&Utc),
                        "{}",
                        case["name"]
                    );
                    anchor = next;
                }
            }
        }
    }

    fn daemon_with_recorder() -> (CronDaemon, RecordingEmitter) {
        let recorder = RecordingEmitter::default();
        let daemon = CronDaemon::new(Arc::new(recorder.clone()));
        (daemon, recorder)
    }

    #[test]
    fn matches_the_shared_ts_rust_cron_dialect_contract() {
        let contract: DialectContract = serde_json::from_str(include_str!(
            "../../../../../test-fixtures/scheduler/cron-dialect.json"
        ))
        .unwrap();
        let anchor = DateTime::parse_from_rfc3339(&contract.anchor_utc)
            .unwrap()
            .with_timezone(&Utc);

        for test_case in contract.cases {
            let parsed = parse_workflow_schedule(&test_case.expression);
            assert_eq!(
                parsed.is_ok(),
                test_case.accepted,
                "acceptance mismatch for {}",
                test_case.expression
            );
            if let Ok(schedule) = parsed {
                let timezone = contract.timezone.parse().unwrap();
                let next = next_fire_after(&schedule, Some(timezone), anchor, anchor).unwrap();
                let expected = DateTime::parse_from_rfc3339(
                    test_case
                        .next_utc
                        .as_deref()
                        .expect("accepted case needs nextUtc"),
                )
                .unwrap()
                .with_timezone(&Utc);
                assert_eq!(
                    next, expected,
                    "next-fire mismatch for {}",
                    test_case.expression
                );
            }
        }
    }

    #[test]
    fn late_wake_across_a_repeated_hour_preserves_the_original_pass() {
        let at = |time: &str| {
            format!("2026-11-01T{time}Z")
                .parse::<DateTime<Utc>>()
                .unwrap()
        };
        for (slot, expected) in [
            ("05:15:00", "07:00:00"),
            ("05:45:00", "07:00:00"),
            ("06:15:00", "06:45:00"),
        ] {
            let mut entry = CronEntry {
                trigger_id: "trg".into(),
                workflow_id: "wf".into(),
                schedule: parse_workflow_schedule("*/15 * * * *").unwrap(),
                timezone: Some(chrono_tz::America::New_York),
                enabled: true,
                binding: None,
                next_fire_at: Some(at(slot)),
            };
            entry.recompute(at("06:31:00"));
            assert_eq!(entry.next_fire_at, Some(at(expected)), "{slot}");
        }
    }

    #[test]
    fn a_fire_reports_its_slot_whenever_the_host_got_to_it() {
        // Two hosts: one fires the 09:00 slot on time, the other slept through
        // it and fires it on wake two hours later. Both must report 09:00.
        let slot = DateTime::parse_from_rfc3339("2026-10-12T09:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let entry = || CronEntry {
            trigger_id: "trg".into(),
            workflow_id: "wf".into(),
            schedule: parse_workflow_schedule("0 9 * * *").unwrap(),
            timezone: None,
            enabled: true,
            binding: None,
            next_fire_at: Some(slot),
        };
        let mut reported = Vec::new();
        for fired_at in [slot, slot + chrono::Duration::hours(2)] {
            let recorder = RecordingEmitter::default();
            let adapter = CronDueAdapter {
                inner: Arc::new(recorder.clone()),
            };
            let rearmed = adapter.emit("wf::trg", 0, entry(), fired_at).unwrap();
            assert!(rearmed.next_fire_at.unwrap() > fired_at);
            let event = recorder.fired.lock()[0].clone();
            assert_eq!(event.payload["firedAt"], fired_at.timestamp_millis());
            reported.push((event.origin_at, event.payload["scheduledFor"].clone()));
        }
        assert_eq!(reported[0], reported[1]);
        assert_eq!(reported[0].0, slot.timestamp_millis());
    }

    #[test]
    fn translates_standard_numeric_weekdays_to_quartz_numbering() {
        assert_eq!(normalize_day_of_week("0").unwrap(), "1");
        assert_eq!(normalize_day_of_week("7").unwrap(), "1");
        assert_eq!(normalize_day_of_week("1-5").unwrap(), "2,3,4,5,6");
        assert_eq!(normalize_day_of_week("1-7").unwrap(), "1,2,3,4,5,6,7");
        assert_eq!(normalize_day_of_week("*/2").unwrap(), "1,3,5,7");
        assert!(normalize_day_of_week("6-1").is_err());
    }

    #[test]
    fn keeps_one_local_daily_fire_across_dst_boundaries() {
        let contract: DialectContract = serde_json::from_str(include_str!(
            "../../../../../test-fixtures/scheduler/cron-dialect.json"
        ))
        .unwrap();

        for test_case in contract.timezone_cases {
            let schedule = parse_workflow_schedule(&test_case.expression).unwrap();
            let timezone = test_case.timezone.parse().unwrap();
            let mut anchor = DateTime::parse_from_rfc3339(&test_case.anchor_utc)
                .unwrap()
                .with_timezone(&Utc);
            for expected in test_case.next_utc {
                let next = next_fire_after(&schedule, Some(timezone), anchor, anchor).unwrap();
                let expected = DateTime::parse_from_rfc3339(&expected)
                    .unwrap()
                    .with_timezone(&Utc);
                assert_eq!(next, expected, "DST mismatch for {}", test_case.name);
                anchor = next;
            }
        }
    }

    #[test]
    fn upsert_rejects_invalid_cron_expressions() {
        let (daemon, _) = daemon_with_recorder();
        let err = daemon
            .upsert(
                "trg_1".into(),
                "wf_1".into(),
                "this is not a cron",
                None,
                true,
                None,
            )
            .unwrap_err();
        assert!(err.contains("invalid cron"));
        assert_eq!(daemon.entry_count(), 0);
    }

    #[test]
    fn refuses_an_impossible_calendar_without_arming_it() {
        let (daemon, _) = daemon_with_recorder();
        assert!(daemon
            .upsert(
                "cron".into(),
                "wf".into(),
                "0 0 31 2 *",
                Some("UTC"),
                true,
                None
            )
            .is_err());
        assert_eq!(daemon.entry_count(), 0);
        daemon
            .upsert(
                "cron".into(),
                "wf".into(),
                "0 0 29 2 *",
                Some("UTC"),
                true,
                None,
            )
            .unwrap();
        assert!(daemon.next_fire_at().is_some());
    }

    #[test]
    fn upsert_accepts_valid_cron_and_replaces_on_repeat() {
        let (daemon, _) = daemon_with_recorder();
        // The workflow boundary accepts both classic 5-field and seconds-aware 6-field forms.
        daemon
            .upsert(
                "trg_1".into(),
                "wf_1".into(),
                "0 9 * * 1-5",
                None,
                true,
                None,
            )
            .unwrap();
        daemon
            .upsert(
                "trg_1".into(),
                "wf_1".into(),
                "0 0 10 * * 1-5",
                None,
                true,
                None,
            )
            .unwrap();
        assert_eq!(daemon.entry_count(), 1);
    }

    #[test]
    fn remove_drops_an_entry() {
        let (daemon, _) = daemon_with_recorder();
        daemon
            .upsert(
                "trg_1".into(),
                "wf_1".into(),
                "0 9 * * 1-5",
                None,
                true,
                None,
            )
            .unwrap();
        daemon.remove("wf_1", "trg_1");
        assert_eq!(daemon.entry_count(), 0);
    }

    #[test]
    fn identical_node_ids_in_different_workflows_do_not_replace_each_other() {
        let (daemon, _) = daemon_with_recorder();
        for workflow_id in ["wf_1", "wf_2"] {
            daemon
                .upsert(
                    "shared_node".into(),
                    workflow_id.into(),
                    "0 9 * * 1-5",
                    None,
                    true,
                    None,
                )
                .unwrap();
        }
        assert_eq!(daemon.entry_count(), 2);
        daemon.remove("wf_1", "shared_node");
        assert_eq!(daemon.entry_count(), 1);
    }

    #[test]
    fn next_fire_at_returns_a_future_time_for_an_enabled_entry() {
        let (daemon, _) = daemon_with_recorder();
        daemon
            .upsert(
                "trg_1".into(),
                "wf_1".into(),
                // Every second — guaranteed to have a future fire.
                "* * * * * *",
                None,
                true,
                None,
            )
            .unwrap();
        let next = daemon.next_fire_at().expect("expected a future fire");
        assert!(next > Utc::now() - chrono::Duration::seconds(1));
    }

    #[test]
    fn disabled_entries_are_skipped_in_next_fire_computation() {
        let (daemon, _) = daemon_with_recorder();
        daemon
            .upsert(
                "trg_1".into(),
                "wf_1".into(),
                "* * * * * *",
                None,
                false, // disabled
                None,
            )
            .unwrap();
        assert!(daemon.next_fire_at().is_none());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn run_loop_fires_a_due_trigger_at_least_once() {
        let (daemon, recorder) = daemon_with_recorder();
        // Every-second cron — the loop should fire it inside 1.5s.
        daemon
            .upsert(
                "trg_1".into(),
                "wf_1".into(),
                "* * * * * *",
                None,
                true,
                None,
            )
            .unwrap();
        // `timeout` drops the run_loop future when it elapses, so there is NO
        // detached task left running to block multi-thread runtime shutdown
        // (a `tokio::spawn`'d infinite loop hangs runtime drop even after
        // `abort()`) — matches the alarm-daemon tests' pattern.
        let _ = tokio::time::timeout(Duration::from_millis(1200), daemon.clone().run_loop()).await;
        let count = recorder.fired.lock().len();
        assert!(count >= 1, "expected at least one fire, got {count}");
        let event = recorder.fired.lock()[0].clone();
        assert_eq!(event.workflow_id, "wf_1");
        assert_eq!(event.kind, "trigger.cron");
    }

    #[test]
    fn late_wake_emit_keeps_its_slot_and_rearms_past_the_missed_ones() {
        let recorder = Arc::new(RecordingEmitter::default());
        let adapter = CronDueAdapter {
            inner: recorder.clone(),
        };
        let schedule = parse_workflow_schedule("0 * * * *").unwrap();
        let slot = DateTime::parse_from_rfc3339("2026-06-01T09:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let fired_at = DateTime::parse_from_rfc3339("2026-06-01T11:30:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let entry = CronEntry {
            trigger_id: "trg_late".into(),
            workflow_id: "wf_late".into(),
            schedule,
            timezone: Some(chrono_tz::UTC),
            enabled: true,
            binding: None,
            next_fire_at: Some(slot),
        };

        let rearmed = adapter
            .emit("wf_late\0trg_late", 0, entry, fired_at)
            .unwrap();
        let expected_next = DateTime::parse_from_rfc3339("2026-06-01T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(rearmed.next_fire_at, Some(expected_next));

        let fired = recorder.fired.lock();
        assert_eq!(fired.len(), 1);
        assert_eq!(fired[0].origin_at, slot.timestamp_millis());
        assert_eq!(fired[0].payload["scheduledFor"], slot.timestamp_millis());
        assert_eq!(fired[0].payload["firedAt"], fired_at.timestamp_millis());
        assert_eq!(
            fired[0].payload["nextScheduledFor"],
            expected_next.timestamp_millis()
        );
    }
}
