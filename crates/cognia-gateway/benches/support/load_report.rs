//! Builds a load report from one arrival run (ADR-0259 §9).
//!
//! Requests are attributed to the stage their arrival was planned in, even
//! when they finish later. Distributions other than send lag cover completed
//! requests only. The run is invalid when the generator dropped too many
//! arrivals or sent them too late: it then measured itself.

use std::collections::BTreeMap;

use sysinfo::{CpuRefreshKind, MemoryRefreshKind, RefreshKind, System};

use super::arrival::{ArrivalRun, Sent, StageCounts};
use super::latency::LatencyRecorder;
use super::load_contract::{
    Counts, Environment, Goodput, LoadedScenario, ProfileRef, Report, Runner, StageReport, Window,
};
use super::responses::{Observation, Outcome};

fn outcome_name(outcome: Outcome) -> String {
    serde_json::to_value(outcome)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .expect("an outcome serializes to its kebab-case name")
}

fn window(
    counts: &StageCounts,
    sent: &[&Sent<Observation>],
    duration_ms: u64,
    goodput: &Goodput,
) -> Window {
    let mut send_lag = LatencyRecorder::default();
    let mut first_byte = LatencyRecorder::default();
    let mut first_text = LatencyRecorder::default();
    let mut inter_text = LatencyRecorder::default();
    let mut completion = LatencyRecorder::default();
    let mut outcomes = BTreeMap::new();
    let mut statuses = BTreeMap::new();
    let (mut admitted, mut completed, mut good) = (0u64, 0u64, 0u64);
    for item in sent {
        let observation = &item.value;
        send_lag.record(item.lag);
        *outcomes
            .entry(outcome_name(observation.outcome))
            .or_insert(0) += 1;
        match observation.status {
            Some(200) => admitted += 1,
            Some(status) => *statuses.entry(status.to_string()).or_insert(0) += 1,
            None => {}
        }
        if observation.outcome != Outcome::Completed {
            continue;
        }
        completed += 1;
        if let Some(ms) = observation.ttfb_ms {
            first_byte.record_us(ms * 1_000.0);
        }
        if let Some(ms) = observation.ttft_ms {
            first_text.record_us(ms * 1_000.0);
        }
        for ms in &observation.inter_text_ms {
            inter_text.record_us(ms * 1_000.0);
        }
        completion.record_us(observation.completion_ms * 1_000.0);
        if observation
            .ttft_ms
            .is_some_and(|ms| ms <= goodput.max_first_text_ms)
            && observation.completion_ms <= goodput.max_completion_ms
        {
            good += 1;
        }
    }
    let seconds = duration_ms as f64 / 1_000.0;
    let per_second = |count: u64| {
        if seconds > 0.0 {
            count as f64 / seconds
        } else {
            0.0
        }
    };
    Window {
        counts: Counts {
            planned: counts.planned,
            sent: counts.sent,
            dropped: counts.dropped,
            admitted,
            completed,
        },
        outcomes,
        statuses,
        send_lag_us: send_lag.summary(),
        first_byte_us: first_byte.summary_or_none(),
        first_text_us: first_text.summary_or_none(),
        inter_text_us: inter_text.summary_or_none(),
        completion_us: completion.summary_or_none(),
        completed_per_second: per_second(completed),
        goodput_per_second: per_second(good),
        peak_in_flight: counts.peak_in_flight,
    }
}

/// Why the run measured the generator, empty when it did not.
pub fn invalid_reasons(loaded: &LoadedScenario, total: &Window) -> Vec<String> {
    let validity = &loaded.scenario.validity;
    let mut reasons = Vec::new();
    if total.counts.planned > 0 {
        let share = total.counts.dropped as f64 / total.counts.planned as f64;
        if share >= validity.max_dropped_share {
            reasons.push(format!(
                "the generator dropped {} of {} planned arrivals ({:.2}%, limit {:.2}%)",
                total.counts.dropped,
                total.counts.planned,
                share * 100.0,
                validity.max_dropped_share * 100.0
            ));
        }
    }
    if let Some(p99) = total.send_lag_us.p99 {
        let limit_us = validity.max_send_lag_p99_ms * 1_000.0;
        if p99.us > limit_us || (p99.at_least && p99.us >= limit_us) {
            reasons.push(format!(
                "send lag p99 {}{:.1} ms exceeds {} ms",
                if p99.at_least { "≥ " } else { "" },
                p99.us / 1_000.0,
                validity.max_send_lag_p99_ms
            ));
        }
    }
    reasons
}

/// The machine's identity, the fields ADR-0035 compares on.
pub fn environment() -> Environment {
    let system = System::new_with_specifics(
        RefreshKind::nothing()
            .with_cpu(CpuRefreshKind::nothing())
            .with_memory(MemoryRefreshKind::nothing().with_ram()),
    );
    let cpu_model = system
        .cpus()
        .first()
        .map(|cpu| cpu.brand().trim().to_owned())
        .filter(|brand| !brand.is_empty());
    let total_memory = system.total_memory();
    Environment {
        os: std::env::consts::OS.to_owned(),
        os_version: System::long_os_version(),
        arch: std::env::consts::ARCH.to_owned(),
        cpu_model,
        logical_cpus: std::thread::available_parallelism()
            .map(usize::from)
            .unwrap_or(1),
        total_memory_bytes: (total_memory > 0).then_some(total_memory),
    }
}

/// The commit this checkout is at, when git can say.
pub fn head_commit(workspace: &std::path::Path) -> Option<String> {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(workspace)
        .args(["rev-parse", "HEAD"])
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
        .filter(|commit| !commit.is_empty())
}

pub struct ReportContext {
    pub runner: Runner,
    pub environment: Environment,
    pub started_at: String,
    pub finished_at: String,
}

pub fn build_report(
    loaded: &LoadedScenario,
    run: &ArrivalRun<Observation>,
    context: ReportContext,
) -> Report {
    let scenario = &loaded.scenario;
    let mut by_stage: Vec<Vec<&Sent<Observation>>> = vec![Vec::new(); scenario.stages.len()];
    for item in &run.sent {
        by_stage[item.arrival.stage_index].push(item);
    }
    let stages: Vec<StageReport> = scenario
        .stages
        .iter()
        .zip(&run.stages)
        .zip(&by_stage)
        .map(|((stage, counts), sent)| StageReport {
            name: stage.name.clone(),
            judged: stage.judged,
            duration_ms: stage.duration_ms,
            mean_planned_rate_per_second: stage.mean_rate(),
            window: window(counts, sent, stage.duration_ms, &scenario.goodput),
        })
        .collect();
    let total_counts = run
        .stages
        .iter()
        .fold(StageCounts::default(), |sum, stage| StageCounts {
            planned: sum.planned + stage.planned,
            sent: sum.sent + stage.sent,
            dropped: sum.dropped + stage.dropped,
            peak_in_flight: sum.peak_in_flight.max(stage.peak_in_flight),
        });
    let all: Vec<&Sent<Observation>> = run.sent.iter().collect();
    let total_ms = scenario.stages.iter().map(|stage| stage.duration_ms).sum();
    let total = window(&total_counts, &all, total_ms, &scenario.goodput);
    let invalid_reasons = invalid_reasons(loaded, &total);
    Report {
        scenario: scenario.clone(),
        scenario_digest: loaded.digest.clone(),
        provider_profile: ProfileRef {
            name: loaded.profile.name.clone(),
            source: loaded.profile.source.kind(),
        },
        runner: context.runner,
        environment: context.environment,
        started_at: context.started_at,
        finished_at: context.finished_at,
        valid: invalid_reasons.is_empty(),
        invalid_reasons,
        stages,
        total,
    }
}
