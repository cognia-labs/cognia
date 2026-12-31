//! What has to happen to jobs without anyone asking for it: ending the ones
//! whose time is up, and forgetting old ones.

use std::sync::Arc;
use std::time::Duration;

use tokio::time::Instant;

use crate::limits::MAX_LOG_BYTES_GLOBAL;
use crate::monitor::MonitorRegistry;
use crate::supervisor::JobSupervisor;
use crate::types::now_ms;

/// Pause between two looks at the deadlines. They are times of day, so a
/// machine that slept through one finds it passed at the next look.
const DEADLINE_CHECK: Duration = Duration::from_secs(60);

const HISTORY_CHECK: Duration = Duration::from_secs(60 * 60);

/// Runs until the host closes.
pub(crate) async fn run(jobs: Arc<JobSupervisor>, monitors: Arc<MonitorRegistry>) {
    let mut history_checked: Option<Instant> = None;
    while !jobs.is_closing() {
        jobs.enforce_deadlines(now_ms()).await;
        if history_checked.is_none_or(|at| at.elapsed() >= HISTORY_CHECK) {
            history_checked = Some(Instant::now());
            let (jobs, monitors) = (Arc::clone(&jobs), Arc::clone(&monitors));
            let forgotten = tokio::task::spawn_blocking(move || forget_old(&jobs, &monitors)).await;
            if let Err(error) = forgotten {
                log::warn!("jobs: the history was not checked: {error}");
            }
        }
        tokio::time::sleep(DEADLINE_CHECK).await;
    }
}

fn forget_old(jobs: &JobSupervisor, monitors: &MonitorRegistry) {
    let now = now_ms();
    for (what, forgotten) in [
        ("job(s)", jobs.prune_history(now)),
        ("monitor(s)", monitors.prune_history(now)),
    ] {
        match forgotten {
            Ok(0) => {}
            Ok(count) => log::info!("jobs: {count} old {what} dropped from the history"),
            Err(error) => log::warn!("jobs: old {what} stay in the history: {error}"),
        }
    }
    jobs.keep_logs_within(MAX_LOG_BYTES_GLOBAL);
}
