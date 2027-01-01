//! What has to happen to jobs without anyone asking for it: ending the ones
//! whose time is up, and forgetting old ones.

use std::sync::Arc;
use std::time::Duration;

use tokio::time::Instant;

use crate::limits::MAX_LOG_BYTES_GLOBAL;
use crate::monitor::MonitorRegistry;
use crate::supervisor::JobSupervisor;
use crate::types::now_ms;

/// Longest pause between two looks at the deadlines. They are times of day, so
/// a machine that slept through one finds it passed at the next look.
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
        jobs.until_next_deadline(DEADLINE_CHECK).await;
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::store::JobStore;
    use crate::types::{JobOwner, JobStatus, SpawnJobRequest};

    #[tokio::test]
    async fn a_limit_is_kept_to_the_second_and_not_to_the_minute() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(JobStore::new_in_memory().unwrap());
        let jobs = Arc::new(JobSupervisor::new(
            Arc::clone(&store),
            dir.path().join("logs"),
        ));
        let monitors = Arc::new(MonitorRegistry::new(store, Arc::clone(&jobs)));
        let upkeep = tokio::spawn(run(Arc::clone(&jobs), monitors));
        // Long enough for the upkeep to wait for its next look already.
        tokio::time::sleep(Duration::from_millis(200)).await;
        let job = jobs
            .spawn(SpawnJobRequest {
                command: "sleep 60".into(),
                program: "/bin/sleep".into(),
                args: vec!["60".into()],
                cwd: dir.path().into(),
                env: Default::default(),
                owner: JobOwner::ScheduledTask {
                    task_id: "nightly".into(),
                },
                windows_verbatim_arguments: false,
                label: None,
                start_key: None,
                max_runtime_ms: Some(500),
            })
            .await
            .unwrap();
        let ended = tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let job = jobs.get(&job.id).unwrap().unwrap();
                if job.status.is_terminal() {
                    break job;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the job runs past its limit");
        assert_eq!(ended.status, JobStatus::Killed);
        assert!(ended.duration_ms(0) >= 500);
        jobs.shutdown().await.unwrap();
        upkeep.abort();
    }
}
