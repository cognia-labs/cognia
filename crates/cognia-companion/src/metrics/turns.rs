//! Chat turn outcomes and phase latencies, reported by the Host brain
//! (ADR-0259 §7).
//!
//! The brain times every settled turn on its own clock (accepted, admitted,
//! dispatched, first text, settled) and reports it once through
//! `host_turn_observe`: the service-only RPC on a headless Host, the same
//! command over IPC on the desktop. This module checks the report and records:
//!
//! - `cognia_turns_total{rail, outcome, failure_class}`;
//! - `cognia_turn_phase_seconds{phase}`, a classic histogram whose bounds
//!   include every Host SLO threshold.
//!
//! There is no person or session label (ADR-0259 §7): per-person fairness is
//! the load runner's, and the `cognia_person_brain_*` gauges stay.
//!
//! The report is a closed shape. An unknown field, label value, a duration
//! outside `[0, MAX_PHASE_MS]` or phases that contradict each other refuse
//! the whole report, so one malformed report can neither invent a series nor
//! bend a distribution.
//!
//! Each report names itself with a `reportId`, a UUID the brain derives from
//! the durable HostState change that ended the turn. A report id seen again
//! (a retried call, the RPC and IPC paths both used, a replayed commit) is
//! acknowledged and not counted twice. The service plane's idempotency
//! receipts key on the same id; this check covers the IPC path and any
//! caller that skips them.
//!
//! Recording and rendering share one lock, so a scrape is one consistent
//! snapshot: every histogram's `+Inf` bucket equals its `_count`.

use std::collections::{HashSet, VecDeque};
use std::sync::Mutex;

use serde::Deserialize;
use serde_json::{json, Value};

/// Which runtime ran the turn: the owner's built-in agent, a member's
/// tool-less chat, a member's sandboxed agent, or `other`: a turn no send of
/// the reporting brain started (a run started on the desktop, one a previous
/// Host left that recovery settled) or a send that failed before a runtime
/// was chosen. A turn another process accepted carries no phases.
pub const RAILS: [&str; 4] = ["builtin", "member-chat", "member-agent", "other"];
/// A turn's one terminal state (ADR-0127).
pub const OUTCOMES: [&str; 3] = ["completed", "failed", "cancelled"];
/// ADR-0259 §6. `none` is the label of a turn that did not fail.
pub const FAILURE_CLASSES: [&str; 6] =
    ["none", "provider", "credential", "quota", "app", "unknown"];
/// The phases, accepted being the Host durably accepting the send.
/// `accepted_to_dispatched` is what the Host latency SLI judges; the parts
/// either side of admission are reported for diagnosis.
pub const PHASES: [&str; 5] = [
    "accepted_to_admitted",
    "admitted_to_dispatched",
    "accepted_to_dispatched",
    "accepted_to_first_text",
    "accepted_to_settled",
];

/// Thresholds the Host judges on (ADR-0259 §6, §7): accepted → dispatched
/// ≤ 500 ms, and the 100 ms render budget the client SLI shares the table
/// with. Every one is a bucket bound, so an SLI is an exact bucket ratio.
pub const SLO_THRESHOLDS_SECONDS: [f64; 2] = [0.1, 0.5];

/// A short list: the SLO thresholds, then enough above them to read a
/// provider's first text (seconds to minutes) and a long agent turn.
pub const PHASE_BUCKETS_SECONDS: [f64; 12] = [
    0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0, 120.0, 300.0,
];

/// No phase of one turn runs longer than this; a larger value is a clock
/// error and refuses the report.
pub const MAX_PHASE_MS: f64 = 7.0 * 24.0 * 3_600_000.0;

/// The brain derives every phase from the same few instants; this much
/// floating-point slack still holds them consistent.
pub const PHASE_TOLERANCE_MS: f64 = 1.0;

/// Report ids remembered for deduplication. A duplicate older than this many
/// later reports is counted again; the brain only resends a report shortly
/// after its first try.
pub const REMEMBERED_REPORT_IDS: usize = 16_384;

/// What the brain reports for one settled turn.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnReport {
    /// A UUID naming the durable change that ended the turn.
    pub report_id: String,
    pub rail: String,
    pub outcome: String,
    /// Present exactly when `outcome` is `failed`.
    #[serde(default)]
    pub failure_class: Option<String>,
    /// Milliseconds on the brain's clock. A phase the brain could not time
    /// (a turn orphaned by a restart has no accept time) is absent.
    #[serde(default)]
    pub phases: TurnPhases,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnPhases {
    #[serde(default)]
    pub accepted_to_admitted_ms: Option<f64>,
    #[serde(default)]
    pub admitted_to_dispatched_ms: Option<f64>,
    #[serde(default)]
    pub accepted_to_dispatched_ms: Option<f64>,
    #[serde(default)]
    pub accepted_to_first_text_ms: Option<f64>,
    #[serde(default)]
    pub accepted_to_settled_ms: Option<f64>,
}

impl TurnPhases {
    /// In `PHASES` order.
    fn values(&self) -> [Option<f64>; 5] {
        [
            self.accepted_to_admitted_ms,
            self.admitted_to_dispatched_ms,
            self.accepted_to_dispatched_ms,
            self.accepted_to_first_text_ms,
            self.accepted_to_settled_ms,
        ]
    }
}

/// A checked report: label indices into the closed sets.
#[derive(Debug, Clone, PartialEq)]
struct CheckedReport {
    id: String,
    rail: usize,
    outcome: usize,
    failure_class: usize,
    phases: [Option<f64>; 5],
}

fn index_of(set: &[&str], value: &str, field: &str) -> Result<usize, String> {
    set.iter()
        .position(|candidate| *candidate == value)
        .ok_or_else(|| format!("turn_report_invalid: unknown {field} \"{value}\""))
}

/// The phases are differences of five instants on one clock (accepted,
/// admitted, dispatched, first text, settled), so they must add up and keep
/// that order. A report that says otherwise was not timed on one clock.
fn check_phase_relations(phases: &[Option<f64>; 5]) -> Result<(), String> {
    let [to_admitted, admitted_to_dispatched, to_dispatched, to_first_text, to_settled] = *phases;
    if let (Some(a), Some(b), Some(total)) = (to_admitted, admitted_to_dispatched, to_dispatched) {
        if (a + b - total).abs() > PHASE_TOLERANCE_MS {
            return Err(format!(
                "turn_report_invalid: accepted_to_admitted {a} ms + admitted_to_dispatched {b} ms \
                 is not accepted_to_dispatched {total} ms"
            ));
        }
    }
    // From acceptance: admitted <= dispatched <= first text <= settled.
    let ordered = [
        ("accepted_to_admitted", to_admitted),
        ("accepted_to_dispatched", to_dispatched),
        ("accepted_to_first_text", to_first_text),
        ("accepted_to_settled", to_settled),
    ];
    for (index, (earlier, earlier_ms)) in ordered.iter().enumerate() {
        let Some(earlier_ms) = earlier_ms else { continue };
        for (later, later_ms) in &ordered[index + 1..] {
            if let Some(later_ms) = later_ms {
                if *earlier_ms > later_ms + PHASE_TOLERANCE_MS {
                    return Err(format!(
                        "turn_report_invalid: {earlier} {earlier_ms} ms is after {later} {later_ms} ms"
                    ));
                }
            }
        }
    }
    // A turn admitted then dispatched took at least its admission wait to dispatch.
    if let (Some(b), Some(total)) = (admitted_to_dispatched, to_dispatched) {
        if b > total + PHASE_TOLERANCE_MS {
            return Err(format!(
                "turn_report_invalid: admitted_to_dispatched {b} ms exceeds accepted_to_dispatched {total} ms"
            ));
        }
    }
    Ok(())
}

fn check(report: &TurnReport) -> Result<CheckedReport, String> {
    let id = uuid::Uuid::parse_str(&report.report_id)
        .map_err(|_| "turn_report_invalid: reportId must be a UUID".to_string())?
        .hyphenated()
        .to_string();
    let rail = index_of(&RAILS, &report.rail, "rail")?;
    let outcome = index_of(&OUTCOMES, &report.outcome, "outcome")?;
    let failure_class = match (report.outcome.as_str(), report.failure_class.as_deref()) {
        ("failed", Some("none")) | ("failed", None) => {
            return Err("turn_report_invalid: a failed turn needs its failure class".into())
        }
        ("failed", Some(class)) => index_of(&FAILURE_CLASSES, class, "failureClass")?,
        (_, None) => 0,
        (_, Some(_)) => {
            return Err("turn_report_invalid: only a failed turn has a failure class".into())
        }
    };
    let phases = report.phases.values();
    for (name, value) in PHASES.iter().zip(phases) {
        if let Some(ms) = value {
            if !ms.is_finite() || ms < 0.0 || ms > MAX_PHASE_MS {
                return Err(format!(
                    "turn_report_invalid: {name} {ms} ms is out of range"
                ));
            }
        }
    }
    check_phase_relations(&phases)?;
    Ok(CheckedReport {
        id,
        rail,
        outcome,
        failure_class,
        phases,
    })
}

struct PhaseHistogram {
    /// Cumulative: bucket i counts observations ≤ bound i; the last is +Inf.
    buckets: [u64; PHASE_BUCKETS_SECONDS.len() + 1],
    count: u64,
    sum_micros: u64,
}

impl PhaseHistogram {
    fn new() -> Self {
        Self {
            buckets: [0; PHASE_BUCKETS_SECONDS.len() + 1],
            count: 0,
            sum_micros: 0,
        }
    }

    fn record_ms(&mut self, ms: f64) {
        let seconds = ms / 1000.0;
        for (index, bound) in PHASE_BUCKETS_SECONDS.iter().enumerate() {
            if seconds <= *bound {
                self.buckets[index] += 1;
            }
        }
        self.buckets[PHASE_BUCKETS_SECONDS.len()] += 1;
        self.count += 1;
        self.sum_micros = self.sum_micros.saturating_add((ms * 1000.0).round() as u64);
    }
}

/// Recently recorded report ids, oldest first.
struct SeenReports {
    order: VecDeque<String>,
    ids: HashSet<String>,
    limit: usize,
}

impl SeenReports {
    fn new(limit: usize) -> Self {
        Self {
            order: VecDeque::new(),
            ids: HashSet::new(),
            limit,
        }
    }

    /// Remembers `id`; false when it was already remembered.
    fn insert(&mut self, id: &str) -> bool {
        if self.ids.contains(id) {
            return false;
        }
        self.ids.insert(id.to_owned());
        self.order.push_back(id.to_owned());
        while self.order.len() > self.limit {
            if let Some(oldest) = self.order.pop_front() {
                self.ids.remove(&oldest);
            }
        }
        true
    }
}

struct TurnMetrics {
    /// `[rail][outcome][failure_class]`.
    turns: [[[u64; FAILURE_CLASSES.len()]; OUTCOMES.len()]; RAILS.len()],
    phases: [PhaseHistogram; PHASES.len()],
    seen: SeenReports,
}

impl TurnMetrics {
    fn new() -> Self {
        Self::with_memory(REMEMBERED_REPORT_IDS)
    }

    fn with_memory(limit: usize) -> Self {
        Self {
            turns: [[[0; FAILURE_CLASSES.len()]; OUTCOMES.len()]; RAILS.len()],
            phases: std::array::from_fn(|_| PhaseHistogram::new()),
            seen: SeenReports::new(limit),
        }
    }

    /// Counts the report; false (and nothing counted) for a repeated id.
    fn record(&mut self, report: CheckedReport) -> bool {
        if !self.seen.insert(&report.id) {
            return false;
        }
        self.turns[report.rail][report.outcome][report.failure_class] += 1;
        for (histogram, value) in self.phases.iter_mut().zip(report.phases) {
            if let Some(ms) = value {
                histogram.record_ms(ms);
            }
        }
        true
    }

    fn render(&self, out: &mut String) {
        out.push_str(
            "# HELP cognia_turns_total Settled chat turns by runtime rail, terminal outcome and \
             failure class (ADR-0259 §6).\n",
        );
        out.push_str("# TYPE cognia_turns_total counter\n");
        for (rail_index, rail) in RAILS.iter().enumerate() {
            for (outcome_index, outcome) in OUTCOMES.iter().enumerate() {
                for (class_index, class) in FAILURE_CLASSES.iter().enumerate() {
                    // Only the combinations a report can make: a failed turn
                    // always has a class, any other never does.
                    if (*outcome == "failed") == (class_index == 0) {
                        continue;
                    }
                    out.push_str(&format!(
                        "cognia_turns_total{{rail=\"{rail}\",outcome=\"{outcome}\",failure_class=\"{class}\"}} {}\n",
                        self.turns[rail_index][outcome_index][class_index]
                    ));
                }
            }
        }
        out.push_str(
            "# HELP cognia_turn_phase_seconds Chat turn phase latency on the Host brain's clock, \
             from the Host accepting the send.\n",
        );
        out.push_str("# TYPE cognia_turn_phase_seconds histogram\n");
        for (phase, histogram) in PHASES.iter().zip(&self.phases) {
            for (index, bound) in PHASE_BUCKETS_SECONDS.iter().enumerate() {
                out.push_str(&format!(
                    "cognia_turn_phase_seconds_bucket{{phase=\"{phase}\",le=\"{bound}\"}} {}\n",
                    histogram.buckets[index]
                ));
            }
            out.push_str(&format!(
                "cognia_turn_phase_seconds_bucket{{phase=\"{phase}\",le=\"+Inf\"}} {}\n",
                histogram.buckets[PHASE_BUCKETS_SECONDS.len()]
            ));
            out.push_str(&format!(
                "cognia_turn_phase_seconds_sum{{phase=\"{phase}\"}} {:.6}\n",
                histogram.sum_micros as f64 / 1_000_000.0
            ));
            out.push_str(&format!(
                "cognia_turn_phase_seconds_count{{phase=\"{phase}\"}} {}\n",
                histogram.count
            ));
        }
    }
}

static TURN_METRICS: once_cell::sync::Lazy<Mutex<TurnMetrics>> =
    once_cell::sync::Lazy::new(|| Mutex::new(TurnMetrics::new()));

fn metrics() -> std::sync::MutexGuard<'static, TurnMetrics> {
    // A panic mid-record leaves at worst one report half counted; the
    // counters stay readable rather than taking `/metrics` down.
    TURN_METRICS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Records one report, or refuses it whole. A report id already recorded is
/// acknowledged without counting it again.
pub fn record_turn(report: &TurnReport) -> Result<(), String> {
    let checked = check(report)?;
    metrics().record(checked);
    Ok(())
}

pub(super) fn render(out: &mut String) {
    metrics().render(out);
}

/// `host_turn_observe` on the service plane: `{ "report": TurnReport }`.
pub fn rpc_turn_observe(args: &Value) -> Result<Value, String> {
    let report = args
        .get("report")
        .ok_or_else(|| "turn_report_invalid: report is required".to_string())?;
    let report: TurnReport = serde_json::from_value(report.clone())
        .map_err(|error| format!("turn_report_invalid: {error}"))?;
    record_turn(&report)?;
    Ok(json!({ "ok": true }))
}

/// `host_turn_observe` over desktop IPC: the same report, the same checks.
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub fn host_turn_observe(report: TurnReport) -> Result<Value, String> {
    record_turn(&report)?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A distinct, valid report id per call site.
    fn id(n: u32) -> String {
        format!("00000000-0000-8000-8000-{n:012}")
    }

    /// A report with a fresh id unless the value names one.
    fn report(mut value: Value) -> TurnReport {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
        if value.get("reportId").is_none() {
            let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            value["reportId"] = json!(format!("10000000-0000-8000-8000-{n:012}"));
        }
        serde_json::from_value(value).expect("report parses")
    }

    fn line_value(text: &str, series: &str) -> u64 {
        text.lines()
            .find_map(|line| line.strip_prefix(series)?.trim().parse().ok())
            .unwrap_or_else(|| panic!("no {series} in\n{text}"))
    }

    fn rendered(metrics: &TurnMetrics) -> String {
        let mut text = String::new();
        metrics.render(&mut text);
        text
    }

    #[test]
    fn a_report_counts_its_turn_and_fills_each_timed_phase() {
        let mut metrics = TurnMetrics::new();
        let completed = check(&report(json!({
            "rail": "builtin",
            "outcome": "completed",
            "phases": {
                "acceptedToAdmittedMs": 3,
                "admittedToDispatchedMs": 40,
                "acceptedToDispatchedMs": 43,
                "acceptedToFirstTextMs": 2100,
                "acceptedToSettledMs": 9000
            }
        })))
        .unwrap();
        assert!(metrics.record(completed));
        metrics.record(
            check(&report(json!({
                "rail": "member-chat",
                "outcome": "failed",
                "failureClass": "quota",
                "phases": { "acceptedToDispatchedMs": 600 }
            })))
            .unwrap(),
        );
        // An orphaned turn: counted, no phase.
        metrics.record(check(&report(json!({ "rail": "other", "outcome": "cancelled" }))).unwrap());
        let text = rendered(&metrics);
        assert_eq!(
            line_value(
                &text,
                "cognia_turns_total{rail=\"builtin\",outcome=\"completed\",failure_class=\"none\"}"
            ),
            1
        );
        assert_eq!(
            line_value(&text, "cognia_turns_total{rail=\"member-chat\",outcome=\"failed\",failure_class=\"quota\"}"),
            1
        );
        assert_eq!(
            line_value(
                &text,
                "cognia_turns_total{rail=\"other\",outcome=\"cancelled\",failure_class=\"none\"}"
            ),
            1
        );
        assert!(!text.contains("outcome=\"completed\",failure_class=\"app\""));
        assert!(!text.contains("outcome=\"failed\",failure_class=\"none\""));
        let dispatched = "cognia_turn_phase_seconds_bucket{phase=\"accepted_to_dispatched\",le=";
        assert_eq!(line_value(&text, &format!("{dispatched}\"0.1\"}}")), 1);
        assert_eq!(line_value(&text, &format!("{dispatched}\"0.5\"}}")), 1);
        assert_eq!(line_value(&text, &format!("{dispatched}\"1\"}}")), 2);
        assert_eq!(line_value(&text, &format!("{dispatched}\"+Inf\"}}")), 2);
        assert_eq!(
            line_value(
                &text,
                "cognia_turn_phase_seconds_count{phase=\"accepted_to_dispatched\"}"
            ),
            2
        );
        assert_eq!(
            line_value(
                &text,
                "cognia_turn_phase_seconds_count{phase=\"accepted_to_settled\"}"
            ),
            1
        );
        assert!(
            text.contains("cognia_turn_phase_seconds_sum{phase=\"accepted_to_settled\"} 9.000000")
        );
        // Every valid series is there from the start, so rate() has a zero.
        let series = text
            .lines()
            .filter(|line| line.starts_with("cognia_turns_total{"))
            .count();
        assert_eq!(
            series,
            RAILS.len() * (OUTCOMES.len() - 1 + FAILURE_CLASSES.len() - 1)
        );
    }

    #[test]
    fn a_report_id_is_counted_once_however_often_it_arrives() {
        let mut metrics = TurnMetrics::new();
        let value = json!({
            "reportId": id(7),
            "rail": "builtin",
            "outcome": "completed",
            "phases": { "acceptedToDispatchedMs": 15 }
        });
        assert!(metrics.record(check(&report(value.clone())).unwrap()));
        // The same id again, also spelled in upper case, is not a second turn.
        assert!(!metrics.record(check(&report(value.clone())).unwrap()));
        let mut upper = value.clone();
        upper["reportId"] = json!(id(7).to_uppercase());
        assert!(!metrics.record(check(&report(upper)).unwrap()));
        let text = rendered(&metrics);
        assert_eq!(
            line_value(
                &text,
                "cognia_turns_total{rail=\"builtin\",outcome=\"completed\",failure_class=\"none\"}"
            ),
            1
        );
        assert_eq!(
            line_value(
                &text,
                "cognia_turn_phase_seconds_count{phase=\"accepted_to_dispatched\"}"
            ),
            1
        );
    }

    #[test]
    fn the_remembered_ids_are_bounded() {
        let mut metrics = TurnMetrics::with_memory(2);
        for n in [1, 2, 3] {
            let value = json!({ "reportId": id(n), "rail": "other", "outcome": "completed" });
            assert!(metrics.record(check(&report(value)).unwrap()));
        }
        // The oldest was forgotten; the two latest are still deduplicated.
        let again = |n| check(&report(json!({ "reportId": id(n), "rail": "other", "outcome": "completed" }))).unwrap();
        assert!(!metrics.record(again(3)));
        assert!(!metrics.record(again(2)));
        assert_eq!(metrics.seen.ids.len(), 2);
    }

    #[test]
    fn every_slo_threshold_is_a_phase_bucket_bound() {
        for threshold in SLO_THRESHOLDS_SECONDS {
            assert!(
                PHASE_BUCKETS_SECONDS.contains(&threshold),
                "{threshold}s is not a bucket bound"
            );
        }
        assert!(PHASE_BUCKETS_SECONDS
            .windows(2)
            .all(|pair| pair[0] < pair[1]));
    }

    #[test]
    fn a_malformed_report_is_refused_whole() {
        let refused = [
            json!({ "rail": "sidecar", "outcome": "completed" }),
            json!({ "rail": "builtin", "outcome": "done" }),
            json!({ "rail": "builtin", "outcome": "failed" }),
            json!({ "rail": "builtin", "outcome": "failed", "failureClass": "none" }),
            json!({ "rail": "builtin", "outcome": "failed", "failureClass": "network" }),
            json!({ "rail": "builtin", "outcome": "completed", "failureClass": "app" }),
            json!({ "rail": "builtin", "outcome": "completed", "phases": { "acceptedToSettledMs": -1 } }),
            json!({ "rail": "builtin", "outcome": "completed", "phases": { "acceptedToSettledMs": 1.0e12 } }),
            json!({ "reportId": "turn-1", "rail": "builtin", "outcome": "completed" }),
        ];
        for value in refused {
            let parsed = report(value.clone());
            assert!(check(&parsed).is_err(), "{value}");
        }
        for value in [
            json!({ "reportId": id(1), "rail": "builtin", "outcome": "completed", "sessionId": "s1" }),
            json!({ "reportId": id(1), "rail": "builtin", "outcome": "completed", "phases": { "queueMs": 1 } }),
            // The id is required.
            json!({ "rail": "builtin", "outcome": "completed" }),
        ] {
            assert!(
                serde_json::from_value::<TurnReport>(value.clone()).is_err(),
                "{value}"
            );
        }
    }

    #[test]
    fn phases_that_contradict_each_other_refuse_the_report() {
        let contradictions = [
            // 80 + 30 is not 15.
            json!({ "acceptedToAdmittedMs": 80, "admittedToDispatchedMs": 30, "acceptedToDispatchedMs": 15 }),
            // Dispatched after it settled.
            json!({ "acceptedToDispatchedMs": 15, "acceptedToSettledMs": 2 }),
            // First text before the dispatch it follows.
            json!({ "acceptedToDispatchedMs": 15, "acceptedToFirstTextMs": 1 }),
            // First text after the turn settled.
            json!({ "acceptedToFirstTextMs": 900, "acceptedToSettledMs": 100 }),
            // Admitted after it was dispatched.
            json!({ "acceptedToAdmittedMs": 50, "acceptedToDispatchedMs": 20 }),
            // The admitted part of the dispatch exceeds the whole of it.
            json!({ "admittedToDispatchedMs": 90, "acceptedToDispatchedMs": 20 }),
        ];
        for phases in contradictions {
            let value = json!({ "rail": "builtin", "outcome": "completed", "phases": phases });
            let error = check(&report(value.clone())).unwrap_err();
            assert!(error.starts_with("turn_report_invalid"), "{value}: {error}");
        }
        // Rounding between the brain's subtractions stays within tolerance.
        let consistent = json!({
            "rail": "builtin",
            "outcome": "completed",
            "phases": {
                "acceptedToAdmittedMs": 0.1,
                "admittedToDispatchedMs": 0.2,
                "acceptedToDispatchedMs": 0.30000000000000004,
                "acceptedToFirstTextMs": 0.3,
                "acceptedToSettledMs": 0.3
            }
        });
        assert!(check(&report(consistent)).is_ok());
    }

    #[test]
    fn a_scrape_during_recording_is_one_consistent_snapshot() {
        let ongoing = std::sync::atomic::AtomicBool::new(true);
        let barrier = std::sync::Barrier::new(2);
        let metrics = Mutex::new(TurnMetrics::with_memory(64));
        let inconsistent = std::thread::scope(|scope| {
            scope.spawn(|| {
                barrier.wait();
                let mut n = 0u32;
                while ongoing.load(std::sync::atomic::Ordering::Relaxed) {
                    n += 1;
                    let value = json!({
                        "reportId": format!("20000000-0000-8000-8000-{n:012}"),
                        "rail": "builtin",
                        "outcome": "completed",
                        "phases": { "acceptedToDispatchedMs": 1.0 }
                    });
                    metrics.lock().unwrap().record(check(&report(value)).unwrap());
                }
            });
            barrier.wait();
            let mut inconsistent = 0;
            for _ in 0..300 {
                let text = rendered(&metrics.lock().unwrap());
                let inf = line_value(&text, "cognia_turn_phase_seconds_bucket{phase=\"accepted_to_dispatched\",le=\"+Inf\"}");
                let count = line_value(&text, "cognia_turn_phase_seconds_count{phase=\"accepted_to_dispatched\"}");
                let total = line_value(&text, "cognia_turns_total{rail=\"builtin\",outcome=\"completed\",failure_class=\"none\"}");
                inconsistent += usize::from(inf != count || count != total);
            }
            ongoing.store(false, std::sync::atomic::Ordering::Relaxed);
            inconsistent
        });
        assert_eq!(inconsistent, 0);
    }

    #[test]
    fn the_rpc_reads_its_report_and_refuses_without_one() {
        assert_eq!(
            rpc_turn_observe(&json!({ "report": { "reportId": id(900), "rail": "builtin", "outcome": "completed" } })),
            Ok(json!({ "ok": true }))
        );
        // The IPC path shares the record: the same id is acknowledged, not counted again.
        assert_eq!(
            host_turn_observe(report(json!({ "reportId": id(900), "rail": "builtin", "outcome": "completed" }))),
            Ok(json!({ "ok": true }))
        );
        assert!(rpc_turn_observe(&json!({}))
            .unwrap_err()
            .contains("report is required"));
        assert!(
            rpc_turn_observe(&json!({ "report": { "reportId": id(901), "rail": "builtin" } }))
                .unwrap_err()
                .starts_with("turn_report_invalid")
        );
        assert!(
            rpc_turn_observe(&json!({ "report": { "rail": "builtin", "outcome": "completed" } }))
                .unwrap_err()
                .starts_with("turn_report_invalid")
        );
        assert!(host_turn_observe(report(json!({ "rail": "x", "outcome": "completed" }))).is_err());
    }
}
