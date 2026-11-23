//! Open-arrival planning and scheduling (ADR-0259 §9), the Rust half of
//! `scripts/load/lib/arrival.ts`, with the same math.
//!
//! Arrivals are planned by time from the stages, never by when an earlier
//! request finished. An arrival that finds every generator slot busy is
//! dropped and counted, never sent late. The gap between planned and actual
//! send time is kept as send lag, so a run can tell when it measured the
//! generator instead of the system.
//!
//! The two runners draw from different seeded generators (`StdRng` here,
//! mulberry32 in Node), so one seed plans the same *process*, not the same
//! instants, on both sides.

use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use rand::rngs::StdRng;
use rand::{RngExt, SeedableRng};
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use tokio::time::Instant;

use super::load_contract::{ArrivalProcess, Scenario, Stage};

/// The time (ms from the stage start) at which a stage has planned `count`
/// arrivals, when its rate changes linearly from `from_per_second` to
/// `to_per_second` over `duration_ms`; `None` when the stage never gets there.
///
/// The cumulative count is Λ(t) = a·t + k·t² with a the start rate and
/// k = (b − a) / 2T. Solving Λ(t) = n as 2n / (a + √(a² + 4kn)) stays exact
/// for a flat rate (k = 0) and a ramp from zero (a = 0).
pub fn stage_time_of_count(
    count: f64,
    from_per_second: f64,
    to_per_second: f64,
    duration_ms: f64,
) -> Option<f64> {
    if count <= 0.0 {
        return Some(0.0);
    }
    let a = from_per_second / 1_000.0;
    let b = to_per_second / 1_000.0;
    let k = (b - a) / (2.0 * duration_ms);
    let discriminant = a * a + 4.0 * k * count;
    if discriminant < 0.0 {
        return None;
    }
    let denominator = a + discriminant.sqrt();
    if denominator <= 0.0 {
        return None;
    }
    let t = 2.0 * count / denominator;
    (t <= duration_ms).then_some(t)
}

/// One stage's planned offsets (ms from its start), ascending.
///
/// Constant: the k-th arrival (0-based) lands where Λ reaches k + ½, so a flat
/// stage plans rate × duration arrivals, each mid-interval. Poisson:
/// unit-rate exponential gaps mapped through Λ⁻¹ (time rescaling).
pub fn stage_offsets(stage: &Stage, process: ArrivalProcess, rng: &mut StdRng) -> Vec<f64> {
    let (from, to, duration) = (
        stage.start_rate(),
        stage.rate_per_second,
        stage.duration_ms as f64,
    );
    let mut offsets = Vec::new();
    match process {
        ArrivalProcess::Constant => {
            for k in 0.. {
                match stage_time_of_count(k as f64 + 0.5, from, to, duration) {
                    Some(t) => offsets.push(t),
                    None => break,
                }
            }
        }
        ArrivalProcess::Poisson => {
            let mut cumulative = 0.0;
            loop {
                let u: f64 = rng.random();
                cumulative += -(1.0 - u).ln();
                match stage_time_of_count(cumulative, from, to, duration) {
                    Some(t) => offsets.push(t),
                    None => break,
                }
            }
        }
    }
    offsets
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PlannedArrival {
    /// 0-based across the whole run.
    pub index: usize,
    pub stage_index: usize,
    /// Planned send time, ms from the start of the run.
    pub at_ms: f64,
}

/// Every planned arrival of a scenario, in time order.
pub fn plan_arrivals(scenario: &Scenario) -> Vec<PlannedArrival> {
    let mut rng = StdRng::seed_from_u64(u64::from(scenario.seed));
    let mut arrivals = Vec::new();
    let mut stage_start = 0.0;
    for (stage_index, stage) in scenario.stages.iter().enumerate() {
        for offset in stage_offsets(stage, scenario.arrival.process, &mut rng) {
            arrivals.push(PlannedArrival {
                index: arrivals.len(),
                stage_index,
                at_ms: stage_start + offset,
            });
        }
        stage_start += stage.duration_ms as f64;
    }
    arrivals
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StageCounts {
    pub planned: u64,
    pub sent: u64,
    pub dropped: u64,
    pub peak_in_flight: u64,
}

/// A sent arrival and what its send returned.
#[derive(Debug)]
pub struct Sent<T> {
    pub arrival: PlannedArrival,
    pub lag: Duration,
    pub value: T,
}

#[derive(Debug)]
pub struct ArrivalRun<T> {
    pub stages: Vec<StageCounts>,
    pub sent: Vec<Sent<T>>,
}

/// Sends every planned arrival at its time while a slot is free, and drops it
/// otherwise. Returns once every sent request has finished.
pub async fn run_arrivals<F, Fut, T>(
    arrivals: Vec<PlannedArrival>,
    stage_count: usize,
    max_in_flight: usize,
    send: F,
) -> ArrivalRun<T>
where
    F: Fn(PlannedArrival) -> Fut,
    Fut: Future<Output = T> + Send + 'static,
    T: Send + 'static,
{
    let start = Instant::now();
    let slots = Arc::new(Semaphore::new(max_in_flight));
    let in_flight = Arc::new(AtomicUsize::new(0));
    let mut stages = vec![StageCounts::default(); stage_count];
    let mut tasks = JoinSet::new();
    let mut sent = Vec::new();
    for arrival in arrivals {
        let planned_at = start + Duration::from_secs_f64(arrival.at_ms / 1_000.0);
        if planned_at > Instant::now() {
            tokio::time::sleep_until(planned_at).await;
        }
        while let Some(done) = tasks.try_join_next() {
            sent.push(done.expect("a load request task must not panic"));
        }
        let stage = &mut stages[arrival.stage_index];
        stage.planned += 1;
        let Ok(permit) = Arc::clone(&slots).try_acquire_owned() else {
            stage.dropped += 1;
            continue;
        };
        let lag = Instant::now().saturating_duration_since(planned_at);
        stage.sent += 1;
        let now_in_flight = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        stage.peak_in_flight = stage.peak_in_flight.max(now_in_flight as u64);
        let request = send(arrival);
        let in_flight = Arc::clone(&in_flight);
        tasks.spawn(async move {
            let value = request.await;
            in_flight.fetch_sub(1, Ordering::SeqCst);
            drop(permit);
            Sent {
                arrival,
                lag,
                value,
            }
        });
    }
    while let Some(done) = tasks.join_next().await {
        sent.push(done.expect("a load request task must not panic"));
    }
    sent.sort_by_key(|item| item.arrival.index);
    ArrivalRun { stages, sent }
}
