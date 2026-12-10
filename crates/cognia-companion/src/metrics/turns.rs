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
//!
//! A settled turn says nothing about one that never settles. So the brain
//! also reports, through the same command (`{ "inFlight": … }` instead of
//! `{ "report": … }`), how many of its sends sit in each phase right now and
//! how long the oldest of each has been there:
//!
//! - `cognia_turns_in_flight{phase}`: `accepted` (committed, not yet
//!   admitted), `admitted` (dispatching, no turn started), `dispatched` (its
//!   turn running, not settled);
//! - `cognia_turns_in_flight_oldest_seconds{phase}`: the oldest send's time in
//!   that phase, still growing between reports, so a stuck turn shows as an
//!   age that climbs.
//!
//! A snapshot replaces the reporting brain's previous one (keyed by its
//! `reporterId`, a random id it draws once per process), an older `sequence`
//! than the one held is acknowledged and ignored, and a brain that stops
//! reporting drops out after [`IN_FLIGHT_TTL`]. At most
//! [`MAX_IN_FLIGHT_REPORTERS`] brains are held. Neither gauge has a brain,
//! person or session label.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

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
/// ADR-0259 §7 dispatch latency budget (500 ms).
pub const DISPATCH_SLO_THRESHOLD_MS: f64 = 500.0;
/// Closed status set for `cognia_turn_dispatch_sli_total{rail,status}` so
/// eligible turns, undispatched failures, cancellations and non-accepted turns
/// reconcile with `cognia_turns_total` (F08).
pub const DISPATCH_SLI_STATUSES: [&str; 6] = [
    "within_slo",
    "over_slo",
    "failed_before_dispatch",
    "cancelled_before_dispatch",
    "excluded_no_accept",
    "unknown_dispatch",
];
pub const REJECTED_REPORT_KINDS: [&str; 4] = ["report", "in_flight", "dispatch", "envelope"];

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

/// The phases a send in flight sits in, in order: the Host committed it and
/// has not admitted it to a runtime yet; it is being dispatched and no turn
/// has started; its turn is running and has not settled.
pub const IN_FLIGHT_PHASES: [&str; 3] = ["accepted", "admitted", "dispatched"];

/// A brain refreshes its snapshot every 15 s while it holds anything in
/// flight. One not refreshed for this long is dropped: its brain is gone, and
/// the turns it held are recovery's to settle, not live work.
pub const IN_FLIGHT_TTL: Duration = Duration::from_secs(60);

/// Brains whose snapshot is held: one on a desktop Host, one per member brain
/// on a headless Host. Past it the least recently heard one is dropped.
pub const MAX_IN_FLIGHT_REPORTERS: usize = 1_024;

/// More sends than this in one phase is not a count a brain can hold (it
/// tracks at most 4,096); a larger value refuses the snapshot.
pub const MAX_IN_FLIGHT_SENDS: u64 = 100_000;

/// What one brain holds in flight, reported every 15 s while it holds any.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InFlightSnapshot {
    /// A UUID the brain draws once per process.
    pub reporter_id: String,
    /// Increases with every snapshot the brain sends.
    pub sequence: u64,
    /// An empty phase is absent; all absent is the brain holding nothing.
    #[serde(default)]
    pub phases: InFlightPhases,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InFlightPhases {
    #[serde(default)]
    pub accepted: Option<InFlightPhase>,
    #[serde(default)]
    pub admitted: Option<InFlightPhase>,
    #[serde(default)]
    pub dispatched: Option<InFlightPhase>,
}

impl InFlightPhases {
    /// In `IN_FLIGHT_PHASES` order.
    fn values(&self) -> [Option<InFlightPhase>; 3] {
        [self.accepted, self.admitted, self.dispatched]
    }
}

/// Sends in one phase and how long the oldest has been in it, on the
/// brain's clock when it sent the snapshot.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InFlightPhase {
    pub count: u64,
    pub oldest_ms: f64,
}

/// A checked snapshot: `(count, oldest_ms)` per phase, `(0, 0.0)` when empty.
#[derive(Debug, Clone, PartialEq)]
struct CheckedInFlight {
    reporter: String,
    sequence: u64,
    phases: [(u64, f64); 3],
}

fn check_in_flight(snapshot: &InFlightSnapshot) -> Result<CheckedInFlight, String> {
    let reporter = uuid::Uuid::parse_str(&snapshot.reporter_id)
        .map_err(|_| "turn_in_flight_invalid: reporterId must be a UUID".to_string())?
        .hyphenated()
        .to_string();
    let mut phases = [(0, 0.0); 3];
    for ((slot, name), value) in phases
        .iter_mut()
        .zip(IN_FLIGHT_PHASES)
        .zip(snapshot.phases.values())
    {
        let Some(phase) = value else { continue };
        if phase.count == 0 || phase.count > MAX_IN_FLIGHT_SENDS {
            return Err(format!(
                "turn_in_flight_invalid: {name} count {} is out of range",
                phase.count
            ));
        }
        if !phase.oldest_ms.is_finite() || phase.oldest_ms < 0.0 || phase.oldest_ms > MAX_PHASE_MS {
            return Err(format!(
                "turn_in_flight_invalid: {name} oldest {} ms is out of range",
                phase.oldest_ms
            ));
        }
        *slot = (phase.count, phase.oldest_ms);
    }
    Ok(CheckedInFlight {
        reporter,
        sequence: snapshot.sequence,
        phases,
    })
}

/// One brain's latest snapshot and when it arrived.
struct HeldInFlight {
    sequence: u64,
    received_at: Instant,
    phases: [(u64, f64); 3],
}

/// The latest snapshot of every brain still reporting.
struct InFlightReporters {
    by_reporter: HashMap<String, HeldInFlight>,
    limit: usize,
}

impl InFlightReporters {
    fn new(limit: usize) -> Self {
        Self {
            by_reporter: HashMap::new(),
            limit,
        }
    }

    /// Holds the snapshot unless the brain already sent a later one; false
    /// when ignored.
    fn record(&mut self, snapshot: CheckedInFlight, now: Instant) -> bool {
        self.by_reporter
            .retain(|_, held| now.saturating_duration_since(held.received_at) < IN_FLIGHT_TTL);
        match self.by_reporter.get(&snapshot.reporter) {
            Some(held) if held.sequence >= snapshot.sequence => return false,
            Some(_) => {}
            None if self.by_reporter.len() >= self.limit => {
                let quietest = self
                    .by_reporter
                    .iter()
                    .min_by_key(|(_, held)| held.received_at)
                    .map(|(reporter, _)| reporter.clone());
                if let Some(quietest) = quietest {
                    self.by_reporter.remove(&quietest);
                }
            }
            None => {}
        }
        self.by_reporter.insert(
            snapshot.reporter,
            HeldInFlight {
                sequence: snapshot.sequence,
                received_at: now,
                phases: snapshot.phases,
            },
        );
        true
    }

    /// Per phase at `now`: sends in flight across live brains, and the age in
    /// milliseconds of the oldest (which kept ageing since its snapshot).
    fn totals(&self, now: Instant) -> [(u64, f64); 3] {
        let mut totals = [(0u64, 0f64); 3];
        for held in self.by_reporter.values() {
            let since = now.saturating_duration_since(held.received_at);
            if since >= IN_FLIGHT_TTL {
                continue;
            }
            let aged_ms = since.as_secs_f64() * 1000.0;
            for (total, (count, oldest_ms)) in totals.iter_mut().zip(held.phases) {
                if count == 0 {
                    continue;
                }
                total.0 = total.0.saturating_add(count);
                total.1 = total.1.max(oldest_ms + aged_ms);
            }
        }
        totals
    }
}

/// What the brain reports for one settled turn.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnReport {
    /// A UUID naming the durable change that ended the turn.
    pub report_id: String,
    /// Optional UUID of the early dispatch report already emitted when this turn
    /// started, so `accepted_to_dispatched` is never double-counted at settle (F08).
    #[serde(default)]
    pub dispatch_report_id: Option<String>,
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

/// Early dispatch observation emitted immediately when a turn starts running,
/// so the 500 ms dispatch SLI is never delayed by long-running turns (F08).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnDispatchReport {
    pub report_id: String,
    pub rail: String,
    #[serde(default)]
    pub accepted_to_admitted_ms: Option<f64>,
    #[serde(default)]
    pub admitted_to_dispatched_ms: Option<f64>,
    pub accepted_to_dispatched_ms: f64,
}

#[derive(Debug, Clone, PartialEq)]
struct CheckedDispatchReport {
    id: String,
    rail: usize,
    accepted_to_admitted_ms: Option<f64>,
    admitted_to_dispatched_ms: Option<f64>,
    accepted_to_dispatched_ms: f64,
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
    dispatch_id: Option<String>,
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
        let Some(earlier_ms) = earlier_ms else {
            continue;
        };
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
    let dispatch_id = report
        .dispatch_report_id
        .as_deref()
        .map(|raw| {
            uuid::Uuid::parse_str(raw)
                .map_err(|_| "turn_report_invalid: dispatchReportId must be a UUID".to_string())
                .map(|value| value.hyphenated().to_string())
        })
        .transpose()?;
    check_phase_relations(&phases)?;
    Ok(CheckedReport {
        id,
        dispatch_id,
        rail,
        outcome,
        failure_class,
        phases,
    })
}

fn check_dispatch(report: &TurnDispatchReport) -> Result<CheckedDispatchReport, String> {
    let id = uuid::Uuid::parse_str(&report.report_id)
        .map_err(|_| "turn_dispatch_invalid: reportId must be a UUID".to_string())?
        .hyphenated()
        .to_string();
    let rail = index_of(&RAILS, &report.rail, "rail")?;
    let phases = [
        report.accepted_to_admitted_ms,
        report.admitted_to_dispatched_ms,
        Some(report.accepted_to_dispatched_ms),
        None,
        None,
    ];
    for (name, value) in PHASES.iter().zip(phases) {
        if let Some(ms) = value {
            if !ms.is_finite() || ms < 0.0 || ms > MAX_PHASE_MS {
                return Err(format!(
                    "turn_dispatch_invalid: {name} {ms} ms is out of range"
                ));
            }
        }
    }
    check_phase_relations(&phases)?;
    Ok(CheckedDispatchReport {
        id,
        rail,
        accepted_to_admitted_ms: report.accepted_to_admitted_ms,
        admitted_to_dispatched_ms: report.admitted_to_dispatched_ms,
        accepted_to_dispatched_ms: report.accepted_to_dispatched_ms,
    })
}

struct PhaseHistogram {
    /// Cumulative: bucket i counts observations ≤ bound i; the last is +Inf.
    buckets: [u64; PHASE_BUCKETS_SECONDS.len() + 1],
    count: u64,
    sum_micros: u64,
    overflow_count: u64,
}

impl PhaseHistogram {
    fn new() -> Self {
        Self {
            buckets: [0; PHASE_BUCKETS_SECONDS.len() + 1],
            count: 0,
            sum_micros: 0,
            overflow_count: 0,
        }
    }

    fn record_ms(&mut self, ms: f64) {
        let seconds = ms / 1000.0;
        for (index, bound) in PHASE_BUCKETS_SECONDS.iter().enumerate() {
            if seconds <= *bound {
                self.buckets[index] += 1;
            }
        }
        if seconds > *PHASE_BUCKETS_SECONDS.last().unwrap() {
            self.overflow_count += 1;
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
    /// `[rail][dispatch_sli_status]` (F08).
    dispatch_sli: [[u64; DISPATCH_SLI_STATUSES.len()]; RAILS.len()],
    /// Rejected `host_turn_observe` payloads by kind (F07).
    rejected: [u64; REJECTED_REPORT_KINDS.len()],
    phases: [PhaseHistogram; PHASES.len()],
    seen: SeenReports,
    seen_dispatches: SeenReports,
    in_flight: InFlightReporters,
}

impl TurnMetrics {
    fn new() -> Self {
        Self::with_memory(REMEMBERED_REPORT_IDS)
    }

    fn with_memory(limit: usize) -> Self {
        Self {
            turns: [[[0; FAILURE_CLASSES.len()]; OUTCOMES.len()]; RAILS.len()],
            dispatch_sli: [[0; DISPATCH_SLI_STATUSES.len()]; RAILS.len()],
            rejected: [0; REJECTED_REPORT_KINDS.len()],
            phases: std::array::from_fn(|_| PhaseHistogram::new()),
            seen: SeenReports::new(limit),
            seen_dispatches: SeenReports::new(limit),
            in_flight: InFlightReporters::new(MAX_IN_FLIGHT_REPORTERS),
        }
    }

    /// Immediately settles dispatch-phase latency & SLI upon `turn.started` (F08).
    fn record_dispatch(&mut self, report: CheckedDispatchReport) -> bool {
        if !self.seen_dispatches.insert(&report.id) {
            return false;
        }
        if let Some(ms) = report.accepted_to_admitted_ms {
            self.phases[0].record_ms(ms);
        }
        if let Some(ms) = report.admitted_to_dispatched_ms {
            self.phases[1].record_ms(ms);
        }
        self.phases[2].record_ms(report.accepted_to_dispatched_ms);
        let status_index = if report.accepted_to_dispatched_ms <= DISPATCH_SLO_THRESHOLD_MS {
            0 // within_slo
        } else {
            1 // over_slo
        };
        self.dispatch_sli[report.rail][status_index] += 1;
        true
    }

    /// Counts the report; false (and nothing counted) for a repeated id.
    fn record(&mut self, report: CheckedReport) -> bool {
        if !self.seen.insert(&report.id) {
            return false;
        }
        self.turns[report.rail][report.outcome][report.failure_class] += 1;
        let dispatch_already_recorded = report
            .dispatch_id
            .as_deref()
            .is_some_and(|id| !self.seen_dispatches.insert(id));
        for (index, (histogram, value)) in self.phases.iter_mut().zip(report.phases).enumerate() {
            if dispatch_already_recorded && index <= 2 {
                continue;
            }
            if let Some(ms) = value {
                histogram.record_ms(ms);
            }
        }
        if !dispatch_already_recorded {
            match report.phases[2] {
                Some(ms) => {
                    let status_index = if ms <= DISPATCH_SLO_THRESHOLD_MS { 0 } else { 1 };
                    self.dispatch_sli[report.rail][status_index] += 1;
                }
                None => {
                    // Distinguish accepted sends that failed/cancelled before dispatch
                    // from turns this brain never accepted, and never misclassify a
                    // completed turn missing `accepted_to_dispatched` as a failure (F08).
                    let status_index = if report.phases[4].is_some() {
                        match OUTCOMES[report.outcome] {
                            "cancelled" => 3, // cancelled_before_dispatch
                            "failed" => 2,    // failed_before_dispatch
                            "completed" => match report.phases[3] {
                                Some(first_text_ms) if first_text_ms <= DISPATCH_SLO_THRESHOLD_MS => 0,
                                Some(_) => 1,
                                None => 5, // unknown_dispatch
                            },
                            _ => 5,
                        }
                    } else {
                        4 // excluded_no_accept
                    };
                    self.dispatch_sli[report.rail][status_index] += 1;
                }
            }
        }
        true
    }

    fn note_rejected(&mut self, kind_index: usize) {
        self.rejected[kind_index] += 1;
    }

    fn render(&self, out: &mut String) {
        self.render_at(out, Instant::now());
    }

    fn render_at(&self, out: &mut String, now: Instant) {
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
        out.push_str(
            "# HELP cognia_turn_phase_overflow_total Chat turn phase observations exceeding the highest finite bucket (300s) (F16).\n",
        );
        out.push_str("# TYPE cognia_turn_phase_overflow_total counter\n");
        for (phase, histogram) in PHASES.iter().zip(&self.phases) {
            out.push_str(&format!(
                "cognia_turn_phase_overflow_total{{phase=\"{phase}\"}} {}\n",
                histogram.overflow_count
            ));
        }
        let totals = self.in_flight.totals(now);
        out.push_str(
            "# HELP cognia_turns_in_flight Sends the Host's brains hold in each phase now: accepted \
             (not yet admitted), admitted (no turn started), dispatched (turn running, not settled).\n",
        );
        out.push_str("# TYPE cognia_turns_in_flight gauge\n");
        for (phase, (count, _)) in IN_FLIGHT_PHASES.iter().zip(totals) {
            out.push_str(&format!(
                "cognia_turns_in_flight{{phase=\"{phase}\"}} {count}\n"
            ));
        }
        out.push_str(
            "# HELP cognia_turns_in_flight_oldest_seconds How long the oldest send in each phase has \
             been in it; 0 when the phase is empty.\n",
        );
        out.push_str("# TYPE cognia_turns_in_flight_oldest_seconds gauge\n");
        for (phase, (_, oldest_ms)) in IN_FLIGHT_PHASES.iter().zip(totals) {
            out.push_str(&format!(
                "cognia_turns_in_flight_oldest_seconds{{phase=\"{phase}\"}} {:.3}\n",
                oldest_ms / 1000.0
            ));
        }
        out.push_str(
            "# HELP cognia_turn_dispatch_sli_total Dispatch SLI outcomes settled at dispatch or pre-dispatch terminal, enabling exact denominator reconciliation (F08).\n",
        );
        out.push_str("# TYPE cognia_turn_dispatch_sli_total counter\n");
        for (rail_index, rail) in RAILS.iter().enumerate() {
            for (status_index, status) in DISPATCH_SLI_STATUSES.iter().enumerate() {
                out.push_str(&format!(
                    "cognia_turn_dispatch_sli_total{{rail=\"{rail}\",status=\"{status}\"}} {}\n",
                    self.dispatch_sli[rail_index][status_index]
                ));
            }
        }
        out.push_str(
            "# HELP cognia_turn_reports_rejected_total Malformed host_turn_observe payloads refused by kind (F07).\n",
        );
        out.push_str("# TYPE cognia_turn_reports_rejected_total counter\n");
        for (kind_index, kind) in REJECTED_REPORT_KINDS.iter().enumerate() {
            out.push_str(&format!(
                "cognia_turn_reports_rejected_total{{kind=\"{kind}\"}} {}\n",
                self.rejected[kind_index]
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

/// Holds one brain's in-flight snapshot, or refuses it whole. One older than
/// the brain's latest is acknowledged and ignored.
pub fn record_in_flight(snapshot: &InFlightSnapshot) -> Result<(), String> {
    let checked = check_in_flight(snapshot)?;
    metrics().in_flight.record(checked, Instant::now());
    Ok(())
}

pub fn record_dispatch(report: &TurnDispatchReport) -> Result<(), String> {
    let checked = check_dispatch(report)?;
    metrics().record_dispatch(checked);
    Ok(())
}

/// Record a `host_turn_observe` rejection that occurred before the RPC handler
/// (e.g. HTTP JSON parse 400 or schema contract 422) so malformed telemetry never
/// disappears silently (F07).
pub fn record_rejected(kind: &str) {
    let index = match kind {
        "report" => 0,
        "in_flight" => 1,
        "dispatch" => 2,
        _ => 3,
    };
    metrics().note_rejected(index);
}

/// Classify the rejected payload kind from a raw `host_turn_observe` JSON body.
pub fn rejected_kind_for_args(args: &Value) -> &'static str {
    let Some(obj) = args.as_object() else {
        return "envelope";
    };
    let has_report = obj.get("report").is_some_and(|v| !v.is_null());
    let has_in_flight = obj.get("inFlight").is_some_and(|v| !v.is_null());
    let has_dispatch = obj.get("dispatch").is_some_and(|v| !v.is_null());
    match (has_report, has_in_flight, has_dispatch) {
        (true, false, false) => "report",
        (false, true, false) => "in_flight",
        (false, false, true) => "dispatch",
        _ => "envelope",
    }
}

/// Exactly one of a settled turn's report, an in-flight snapshot, or an early dispatch report.
fn observe(
    report: Option<TurnReport>,
    in_flight: Option<InFlightSnapshot>,
    dispatch: Option<TurnDispatchReport>,
) -> Result<Value, String> {
    match (report, in_flight, dispatch) {
        (Some(report), None, None) => {
            if let Err(err) = record_turn(&report) {
                metrics().note_rejected(0);
                return Err(err);
            }
        }
        (None, Some(snapshot), None) => {
            if let Err(err) = record_in_flight(&snapshot) {
                metrics().note_rejected(1);
                return Err(err);
            }
        }
        (None, None, Some(dispatch)) => {
            if let Err(err) = record_dispatch(&dispatch) {
                metrics().note_rejected(2);
                return Err(err);
            }
        }
        (None, None, None) => {
            metrics().note_rejected(3);
            return Err("turn_report_invalid: report is required".into());
        }
        _ => {
            metrics().note_rejected(3);
            return Err(
                "turn_report_invalid: send a report, inFlight snapshot, or dispatch, not both"
                    .into(),
            );
        }
    }
    Ok(json!({ "ok": true }))
}

fn observe_raw(
    report: Option<Value>,
    in_flight: Option<Value>,
    dispatch: Option<Value>,
) -> Result<Value, String> {
    let report = match report {
        Some(value) if !value.is_null() => Some(serde_json::from_value::<TurnReport>(value).map_err(
            |error| {
                metrics().note_rejected(0);
                format!("turn_report_invalid: {error}")
            },
        )?),
        _ => None,
    };
    let in_flight = match in_flight {
        Some(value) if !value.is_null() => Some(
            serde_json::from_value::<InFlightSnapshot>(value).map_err(|error| {
                metrics().note_rejected(1);
                format!("turn_in_flight_invalid: {error}")
            })?,
        ),
        _ => None,
    };
    let dispatch = match dispatch {
        Some(value) if !value.is_null() => Some(
            serde_json::from_value::<TurnDispatchReport>(value).map_err(|error| {
                metrics().note_rejected(2);
                format!("turn_dispatch_invalid: {error}")
            })?,
        ),
        _ => None,
    };
    observe(report, in_flight, dispatch)
}

/// `host_turn_observe` on the service plane: `{ "report": TurnReport }`,
/// `{ "inFlight": InFlightSnapshot }`, or `{ "dispatch": TurnDispatchReport }`.
pub fn rpc_turn_observe(args: &Value) -> Result<Value, String> {
    observe_raw(
        args.get("report").cloned(),
        args.get("inFlight").cloned(),
        args.get("dispatch").cloned(),
    )
}

/// `host_turn_observe` over desktop IPC: accepts raw JSON values so malformed
/// desktop IPC payloads are also counted in `cognia_turn_reports_rejected_total` (F07).
#[cfg_attr(feature = "tauri-host", tauri::command)]
pub fn host_turn_observe(
    report: Option<Value>,
    in_flight: Option<Value>,
    dispatch: Option<Value>,
) -> Result<Value, String> {
    observe_raw(report, in_flight, dispatch)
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
        let again = |n| {
            check(&report(
                json!({ "reportId": id(n), "rail": "other", "outcome": "completed" }),
            ))
            .unwrap()
        };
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
                    metrics
                        .lock()
                        .unwrap()
                        .record(check(&report(value)).unwrap());
                }
            });
            barrier.wait();
            let mut inconsistent = 0;
            for _ in 0..300 {
                let text = rendered(&metrics.lock().unwrap());
                let inf = line_value(&text, "cognia_turn_phase_seconds_bucket{phase=\"accepted_to_dispatched\",le=\"+Inf\"}");
                let count = line_value(
                    &text,
                    "cognia_turn_phase_seconds_count{phase=\"accepted_to_dispatched\"}",
                );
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
            rpc_turn_observe(
                &json!({ "report": { "reportId": id(900), "rail": "builtin", "outcome": "completed" } })
            ),
            Ok(json!({ "ok": true }))
        );
        // The IPC path shares the record: the same id is acknowledged, not counted again.
        assert_eq!(
            host_turn_observe(
                Some(json!({ "reportId": id(900), "rail": "builtin", "outcome": "completed" })),
                None,
                None
            ),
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
        assert!(rpc_turn_observe(
            &json!({ "report": { "rail": "builtin", "outcome": "completed" } })
        )
        .unwrap_err()
        .starts_with("turn_report_invalid"));
        assert!(host_turn_observe(
            Some(json!({ "reportId": id(909), "rail": "x", "outcome": "completed" })),
            None,
            None
        )
        .is_err());
        // Malformed IPC payload missing required fields is also refused & counted (F07).
        assert!(host_turn_observe(Some(json!({ "rail": "builtin" })), None, None)
            .unwrap_err()
            .starts_with("turn_report_invalid"));
    }

    fn snapshot(value: Value) -> CheckedInFlight {
        check_in_flight(&serde_json::from_value(value).expect("snapshot parses"))
            .expect("snapshot is valid")
    }

    fn gauge(text: &str, series: &str) -> f64 {
        text.lines()
            .find_map(|line| line.strip_prefix(series)?.trim().parse().ok())
            .unwrap_or_else(|| panic!("no {series} in\n{text}"))
    }

    fn rendered_at(metrics: &TurnMetrics, now: Instant) -> String {
        let mut text = String::new();
        metrics.render_at(&mut text, now);
        text
    }

    const BRAIN_A: &str = "20000000-0000-4000-8000-000000000001";
    const BRAIN_B: &str = "20000000-0000-4000-8000-000000000002";

    #[test]
    fn in_flight_gauges_sum_brains_and_keep_the_oldest_ageing() {
        let mut metrics = TurnMetrics::new();
        let start = Instant::now();
        let text = rendered_at(&metrics, start);
        for phase in IN_FLIGHT_PHASES {
            assert_eq!(
                gauge(
                    &text,
                    &format!("cognia_turns_in_flight{{phase=\"{phase}\"}}")
                ),
                0.0
            );
            assert_eq!(
                gauge(
                    &text,
                    &format!("cognia_turns_in_flight_oldest_seconds{{phase=\"{phase}\"}}")
                ),
                0.0
            );
        }
        assert!(text.contains("# TYPE cognia_turns_in_flight gauge"));
        assert!(text.contains("# TYPE cognia_turns_in_flight_oldest_seconds gauge"));

        assert!(metrics.in_flight.record(
            snapshot(json!({
                "reporterId": BRAIN_A,
                "sequence": 1,
                "phases": {
                    "accepted": { "count": 2, "oldestMs": 1_000 },
                    "dispatched": { "count": 1, "oldestMs": 120_000 }
                }
            })),
            start,
        ));
        assert!(metrics.in_flight.record(
            snapshot(json!({
                "reporterId": BRAIN_B,
                "sequence": 7,
                "phases": { "accepted": { "count": 3, "oldestMs": 4_000 } }
            })),
            start,
        ));
        let later = start + Duration::from_secs(10);
        let text = rendered_at(&metrics, later);
        assert_eq!(
            gauge(&text, "cognia_turns_in_flight{phase=\"accepted\"}"),
            5.0
        );
        assert_eq!(
            gauge(&text, "cognia_turns_in_flight{phase=\"admitted\"}"),
            0.0
        );
        assert_eq!(
            gauge(&text, "cognia_turns_in_flight{phase=\"dispatched\"}"),
            1.0
        );
        // The oldest is the max across brains, and it kept ageing since its snapshot.
        assert_eq!(
            gauge(
                &text,
                "cognia_turns_in_flight_oldest_seconds{phase=\"accepted\"}"
            ),
            14.0
        );
        assert_eq!(
            gauge(
                &text,
                "cognia_turns_in_flight_oldest_seconds{phase=\"admitted\"}"
            ),
            0.0
        );
        assert_eq!(
            gauge(
                &text,
                "cognia_turns_in_flight_oldest_seconds{phase=\"dispatched\"}"
            ),
            130.0
        );
    }

    #[test]
    fn a_snapshot_replaces_its_brains_previous_one_and_an_older_one_is_ignored() {
        let mut metrics = TurnMetrics::new();
        let now = Instant::now();
        let busy = json!({ "accepted": { "count": 4, "oldestMs": 10 } });
        assert!(metrics.in_flight.record(
            snapshot(json!({ "reporterId": BRAIN_A, "sequence": 5, "phases": busy.clone() })),
            now
        ));
        // Settled since: the brain's empty snapshot clears what it held.
        assert!(metrics.in_flight.record(
            snapshot(json!({ "reporterId": BRAIN_A, "sequence": 6 })),
            now
        ));
        let text = rendered_at(&metrics, now);
        assert_eq!(
            gauge(&text, "cognia_turns_in_flight{phase=\"accepted\"}"),
            0.0
        );
        // A late, older snapshot cannot bring the settled sends back.
        assert!(!metrics.in_flight.record(
            snapshot(json!({ "reporterId": BRAIN_A, "sequence": 5, "phases": busy.clone() })),
            now
        ));
        assert!(!metrics.in_flight.record(
            snapshot(json!({ "reporterId": BRAIN_A, "sequence": 6, "phases": busy.clone() })),
            now
        ));
        let text = rendered_at(&metrics, now);
        assert_eq!(
            gauge(&text, "cognia_turns_in_flight{phase=\"accepted\"}"),
            0.0
        );
        // The same id in another spelling is the same brain.
        assert!(!metrics.in_flight.record(
            snapshot(json!({ "reporterId": BRAIN_A.to_uppercase(), "sequence": 6, "phases": busy.clone() })),
            now
        ));
    }

    #[test]
    fn a_brain_that_stops_reporting_drops_out() {
        let mut metrics = TurnMetrics::new();
        let start = Instant::now();
        let held = json!({ "dispatched": { "count": 2, "oldestMs": 0 } });
        metrics.in_flight.record(
            snapshot(json!({ "reporterId": BRAIN_A, "sequence": 1, "phases": held })),
            start,
        );
        let before = start + IN_FLIGHT_TTL - Duration::from_millis(1);
        assert_eq!(
            gauge(
                &rendered_at(&metrics, before),
                "cognia_turns_in_flight{phase=\"dispatched\"}"
            ),
            2.0
        );
        let after = start + IN_FLIGHT_TTL;
        let text = rendered_at(&metrics, after);
        assert_eq!(
            gauge(&text, "cognia_turns_in_flight{phase=\"dispatched\"}"),
            0.0
        );
        assert_eq!(
            gauge(
                &text,
                "cognia_turns_in_flight_oldest_seconds{phase=\"dispatched\"}"
            ),
            0.0
        );
        // The next record drops it from memory, not only from the scrape.
        metrics.in_flight.record(
            snapshot(json!({ "reporterId": BRAIN_B, "sequence": 1 })),
            after,
        );
        assert!(!metrics.in_flight.by_reporter.contains_key(BRAIN_A));
    }

    #[test]
    fn the_held_brains_are_bounded() {
        let mut reporters = InFlightReporters::new(2);
        let start = Instant::now();
        let brain = |n: u32| format!("30000000-0000-4000-8000-{n:012}");
        for n in 0..3u32 {
            reporters.record(
                snapshot(json!({
                    "reporterId": brain(n),
                    "sequence": 1,
                    "phases": { "admitted": { "count": 1, "oldestMs": 0 } }
                })),
                start + Duration::from_millis(u64::from(n)),
            );
        }
        assert_eq!(reporters.by_reporter.len(), 2);
        // The least recently heard brain is the one dropped.
        assert!(!reporters.by_reporter.contains_key(&brain(0)));
        assert_eq!(reporters.totals(start + Duration::from_millis(3))[1].0, 2);
        // A brain already held refreshes in place, dropping nobody.
        reporters.record(
            snapshot(json!({ "reporterId": brain(1), "sequence": 2 })),
            start + Duration::from_millis(4),
        );
        assert_eq!(reporters.by_reporter.len(), 2);
        assert!(reporters.by_reporter.contains_key(&brain(2)));
    }

    #[test]
    fn a_malformed_snapshot_is_refused_whole() {
        let refused = |value: Value| -> String {
            match serde_json::from_value::<InFlightSnapshot>(value) {
                Ok(parsed) => check_in_flight(&parsed).unwrap_err(),
                Err(error) => format!("turn_in_flight_invalid: {error}"),
            }
        };
        assert!(refused(json!({ "reporterId": "brain-1", "sequence": 1 }))
            .contains("reporterId must be a UUID"));
        assert!(refused(json!({
            "reporterId": BRAIN_A, "sequence": 1, "phases": { "accepted": { "count": 0, "oldestMs": 0 } }
        }))
        .contains("accepted count 0 is out of range"));
        assert!(refused(json!({
            "reporterId": BRAIN_A, "sequence": 1,
            "phases": { "admitted": { "count": MAX_IN_FLIGHT_SENDS + 1, "oldestMs": 0 } }
        }))
        .contains("out of range"));
        assert!(refused(json!({
            "reporterId": BRAIN_A, "sequence": 1, "phases": { "dispatched": { "count": 1, "oldestMs": -1 } }
        }))
        .contains("dispatched oldest -1 ms is out of range"));
        assert!(refused(json!({
            "reporterId": BRAIN_A, "sequence": 1,
            "phases": { "dispatched": { "count": 1, "oldestMs": MAX_PHASE_MS + 1.0 } }
        }))
        .contains("out of range"));
        // A phase or field the Host does not know refuses the snapshot.
        assert!(refused(json!({
            "reporterId": BRAIN_A, "sequence": 1, "phases": { "queued": { "count": 1, "oldestMs": 0 } }
        }))
        .contains("unknown field"));
        assert!(
            refused(json!({ "reporterId": BRAIN_A, "sequence": 1, "sessionId": "s" }))
                .contains("unknown field")
        );
        assert!(refused(json!({ "reporterId": BRAIN_A, "sequence": -1 }))
            .starts_with("turn_in_flight_invalid"));
    }

    #[test]
    fn the_rpc_and_ipc_take_exactly_one_of_a_report_and_a_snapshot() {
        // A reporter no other test uses: the global record is shared.
        let reporter = "40000000-0000-4000-8000-000000000001";
        assert_eq!(
            rpc_turn_observe(&json!({ "inFlight": { "reporterId": reporter, "sequence": 1 } })),
            Ok(json!({ "ok": true }))
        );
        assert_eq!(
            host_turn_observe(None, Some(json!({ "reporterId": reporter, "sequence": 2 })), None),
            Ok(json!({ "ok": true }))
        );
        assert_eq!(metrics().in_flight.by_reporter[reporter].sequence, 2);
        assert!(
            rpc_turn_observe(&json!({ "inFlight": { "reporterId": reporter } }))
                .unwrap_err()
                .starts_with("turn_in_flight_invalid")
        );
        assert!(rpc_turn_observe(&json!({
            "report": { "reportId": id(902), "rail": "builtin", "outcome": "completed" },
            "inFlight": { "reporterId": reporter, "sequence": 3 }
        }))
        .unwrap_err()
        .contains("not both"));
        assert!(host_turn_observe(None, None, None)
            .unwrap_err()
            .contains("report is required"));
        // Refused before anything was recorded: the report id is still unseen.
        assert!(metrics().seen.insert(&id(902)));
    }

    #[test]
    fn f08_early_dispatch_settles_immediately_dedupes_on_settle_and_counts_undispatched_failures() {
        let mut m = TurnMetrics::new();

        // 1. Slow dispatch (600 ms > 500 ms budget) settles immediately before turn ends.
        let dispatch = check_dispatch(&TurnDispatchReport {
            report_id: id(701),
            rail: "builtin".into(),
            accepted_to_admitted_ms: Some(100.0),
            admitted_to_dispatched_ms: Some(500.0),
            accepted_to_dispatched_ms: 600.0,
        })
        .unwrap();
        assert!(m.record_dispatch(dispatch.clone()));
        assert!(!m.record_dispatch(dispatch)); // idempotent

        let mid = rendered(&m);
        assert_eq!(
            line_value(&mid, "cognia_turn_dispatch_sli_total{rail=\"builtin\",status=\"over_slo\"}"),
            1
        );
        assert_eq!(
            line_value(&mid, "cognia_turn_phase_seconds_count{phase=\"accepted_to_dispatched\"}"),
            1
        );

        // 2. When that turn eventually settles with matching dispatchReportId, dispatch is NOT double-counted.
        let settled = check(&report(json!({
            "reportId": id(702),
            "dispatchReportId": id(701),
            "rail": "builtin",
            "outcome": "completed",
            "phases": {
                "acceptedToAdmittedMs": 100,
                "admittedToDispatchedMs": 500,
                "acceptedToDispatchedMs": 600,
                "acceptedToSettledMs": 10000
            }
        })))
        .unwrap();
        assert!(m.record(settled));

        // 3. An accepted send that fails before dispatch enters failed_before_dispatch (denominator reconciled!).
        let undispatched_fail = check(&report(json!({
            "reportId": id(703),
            "rail": "builtin",
            "outcome": "failed",
            "failureClass": "app",
            "phases": {
                "acceptedToSettledMs": 80
            }
        })))
        .unwrap();
        assert!(m.record(undispatched_fail));

        // 4. A desktop turn with no accept time enters excluded_no_accept.
        let desktop = check(&report(json!({
            "reportId": id(704),
            "rail": "other",
            "outcome": "completed",
            "phases": {}
        })))
        .unwrap();
        assert!(m.record(desktop));

        let final_out = rendered(&m);
        assert_eq!(
            line_value(&final_out, "cognia_turn_dispatch_sli_total{rail=\"builtin\",status=\"over_slo\"}"),
            1
        );
        assert_eq!(
            line_value(&final_out, "cognia_turn_dispatch_sli_total{rail=\"builtin\",status=\"failed_before_dispatch\"}"),
            1
        );
        assert_eq!(
            line_value(&final_out, "cognia_turn_dispatch_sli_total{rail=\"other\",status=\"excluded_no_accept\"}"),
            1
        );
        assert_eq!(
            line_value(&final_out, "cognia_turn_phase_seconds_count{phase=\"accepted_to_dispatched\"}"),
            1
        );
        assert_eq!(
            line_value(&final_out, "cognia_turn_phase_seconds_count{phase=\"accepted_to_settled\"}"),
            2
        );
    }

    #[test]
    fn f08_and_f16_completed_without_dispatch_never_counts_as_failed_and_overflow_renders() {
        let mut m = TurnMetrics::new();
        // Completed turn with acceptedToSettledMs > 300s (overflow) and NO acceptedToDispatchedMs.
        let completed_no_dispatch = check(&report(json!({
            "reportId": id(720),
            "rail": "builtin",
            "outcome": "completed",
            "phases": {
                "acceptedToAdmittedMs": 20.0,
                "acceptedToSettledMs": 400_000.0
            }
        })))
        .unwrap();
        assert!(m.record(completed_no_dispatch));

        // Completed turn missing acceptedToDispatchedMs but having acceptedToFirstTextMs (<= 500ms).
        let completed_first_text = check(&report(json!({
            "reportId": id(721),
            "rail": "builtin",
            "outcome": "completed",
            "phases": {
                "acceptedToAdmittedMs": 10.0,
                "acceptedToFirstTextMs": 200.0,
                "acceptedToSettledMs": 900.0
            }
        })))
        .unwrap();
        assert!(m.record(completed_first_text));

        m.note_rejected(3); // envelope
        let out = rendered(&m);
        assert_eq!(
            line_value(&out, "cognia_turn_dispatch_sli_total{rail=\"builtin\",status=\"failed_before_dispatch\"}"),
            0
        );
        assert_eq!(
            line_value(&out, "cognia_turn_dispatch_sli_total{rail=\"builtin\",status=\"unknown_dispatch\"}"),
            1
        );
        assert_eq!(
            line_value(&out, "cognia_turn_dispatch_sli_total{rail=\"builtin\",status=\"within_slo\"}"),
            1
        );
        assert_eq!(
            line_value(&out, "cognia_turn_phase_overflow_total{phase=\"accepted_to_settled\"}"),
            1
        );
        assert_eq!(
            line_value(&out, "cognia_turn_reports_rejected_total{kind=\"envelope\"}"),
            1
        );
    }
}
