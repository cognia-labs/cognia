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
//! The report is a closed shape. An unknown field, label value or a duration
//! outside `[0, MAX_PHASE_MS]` refuses the whole report, so one malformed
//! report can neither invent a series nor bend a distribution.

use std::sync::atomic::{AtomicU64, Ordering};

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

/// What the brain reports for one settled turn.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnReport {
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
#[derive(Debug, Clone, Copy, PartialEq)]
struct CheckedReport {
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

fn check(report: &TurnReport) -> Result<CheckedReport, String> {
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
    Ok(CheckedReport {
        rail,
        outcome,
        failure_class,
        phases,
    })
}

struct PhaseHistogram {
    /// Cumulative: bucket i counts observations ≤ bound i; the last is +Inf.
    buckets: [AtomicU64; PHASE_BUCKETS_SECONDS.len() + 1],
    count: AtomicU64,
    sum_micros: AtomicU64,
}

impl PhaseHistogram {
    fn new() -> Self {
        Self {
            buckets: std::array::from_fn(|_| AtomicU64::new(0)),
            count: AtomicU64::new(0),
            sum_micros: AtomicU64::new(0),
        }
    }

    fn record_ms(&self, ms: f64) {
        let seconds = ms / 1000.0;
        for (index, bound) in PHASE_BUCKETS_SECONDS.iter().enumerate() {
            if seconds <= *bound {
                self.buckets[index].fetch_add(1, Ordering::Relaxed);
            }
        }
        self.buckets[PHASE_BUCKETS_SECONDS.len()].fetch_add(1, Ordering::Relaxed);
        self.count.fetch_add(1, Ordering::Relaxed);
        self.sum_micros
            .fetch_add((ms * 1000.0).round() as u64, Ordering::Relaxed);
    }
}

struct TurnMetrics {
    /// `[rail][outcome][failure_class]`.
    turns: [[[AtomicU64; FAILURE_CLASSES.len()]; OUTCOMES.len()]; RAILS.len()],
    phases: [PhaseHistogram; PHASES.len()],
}

impl TurnMetrics {
    fn new() -> Self {
        Self {
            turns: std::array::from_fn(|_| {
                std::array::from_fn(|_| std::array::from_fn(|_| AtomicU64::new(0)))
            }),
            phases: std::array::from_fn(|_| PhaseHistogram::new()),
        }
    }

    fn record(&self, report: CheckedReport) {
        self.turns[report.rail][report.outcome][report.failure_class]
            .fetch_add(1, Ordering::Relaxed);
        for (histogram, value) in self.phases.iter().zip(report.phases) {
            if let Some(ms) = value {
                histogram.record_ms(ms);
            }
        }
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
                        self.turns[rail_index][outcome_index][class_index].load(Ordering::Relaxed)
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
                    histogram.buckets[index].load(Ordering::Relaxed)
                ));
            }
            out.push_str(&format!(
                "cognia_turn_phase_seconds_bucket{{phase=\"{phase}\",le=\"+Inf\"}} {}\n",
                histogram.buckets[PHASE_BUCKETS_SECONDS.len()].load(Ordering::Relaxed)
            ));
            out.push_str(&format!(
                "cognia_turn_phase_seconds_sum{{phase=\"{phase}\"}} {:.6}\n",
                histogram.sum_micros.load(Ordering::Relaxed) as f64 / 1_000_000.0
            ));
            out.push_str(&format!(
                "cognia_turn_phase_seconds_count{{phase=\"{phase}\"}} {}\n",
                histogram.count.load(Ordering::Relaxed)
            ));
        }
    }
}

static TURN_METRICS: once_cell::sync::Lazy<TurnMetrics> =
    once_cell::sync::Lazy::new(TurnMetrics::new);

/// Records one report, or refuses it whole.
pub fn record_turn(report: &TurnReport) -> Result<(), String> {
    TURN_METRICS.record(check(report)?);
    Ok(())
}

pub(super) fn render(out: &mut String) {
    TURN_METRICS.render(out);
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

    fn report(value: Value) -> TurnReport {
        serde_json::from_value(value).expect("report parses")
    }

    fn line_value(text: &str, series: &str) -> u64 {
        text.lines()
            .find_map(|line| line.strip_prefix(series)?.trim().parse().ok())
            .unwrap_or_else(|| panic!("no {series} in\n{text}"))
    }

    #[test]
    fn a_report_counts_its_turn_and_fills_each_timed_phase() {
        let metrics = TurnMetrics::new();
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
        metrics.record(completed);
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
        let mut text = String::new();
        metrics.render(&mut text);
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
        ];
        for value in refused {
            let parsed: TurnReport = serde_json::from_value(value.clone()).unwrap();
            assert!(check(&parsed).is_err(), "{value}");
        }
        for value in [
            json!({ "rail": "builtin", "outcome": "completed", "sessionId": "s1" }),
            json!({ "rail": "builtin", "outcome": "completed", "phases": { "queueMs": 1 } }),
        ] {
            assert!(
                serde_json::from_value::<TurnReport>(value.clone()).is_err(),
                "{value}"
            );
        }
    }

    #[test]
    fn the_rpc_reads_its_report_and_refuses_without_one() {
        assert_eq!(
            rpc_turn_observe(&json!({ "report": { "rail": "builtin", "outcome": "completed" } })),
            Ok(json!({ "ok": true }))
        );
        assert!(rpc_turn_observe(&json!({}))
            .unwrap_err()
            .contains("report is required"));
        assert!(
            rpc_turn_observe(&json!({ "report": { "rail": "builtin" } }))
                .unwrap_err()
                .starts_with("turn_report_invalid")
        );
        assert!(host_turn_observe(report(json!({ "rail": "x", "outcome": "completed" }))).is_err());
    }
}
