//! Deletes collected server logs once the controller has held them long enough.

use crate::store::{Store, StoreError};
use std::convert::Infallible;
use std::future::Future;
use std::time::Duration;

const SWEEP_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

/// Log lines deleted in one transaction. The first sweep of a controller that
/// never deleted any may find millions, and collections store new ones
/// meanwhile.
const BATCH: usize = 1_000;

/// Delete the log lines held for `days` or longer now, and again every day.
/// 0 keeps them for ever. Never returns; drop the future to stop it.
pub async fn enforce_log_retention(store: &dyn Store, days: u32) -> Infallible {
    if days == 0 {
        return std::future::pending().await;
    }
    let retention = chrono::Duration::days(days.into());
    sweep_daily(|| store.delete_expired_logs(retention, BATCH)).await
}

/// Call `delete_batch` until it finds less than a whole batch, every day.
async fn sweep_daily<D, F>(delete_batch: D) -> Infallible
where
    D: Fn() -> F,
    F: Future<Output = Result<usize, StoreError>>,
{
    loop {
        let mut deleted = 0;
        loop {
            match delete_batch().await {
                Ok(batch) => {
                    deleted += batch;
                    if batch < BATCH {
                        break;
                    }
                }
                Err(error) => {
                    tracing::warn!(%error, "deleting expired server logs failed; the next daily sweep tries again");
                    break;
                }
            }
        }
        if deleted > 0 {
            tracing::info!(deleted, "deleted expired server logs");
        }
        tokio::time::sleep(SWEEP_INTERVAL).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use parking_lot::Mutex;
    use std::collections::VecDeque;
    use tokio::time::timeout;

    /// Run the sweep for `time` and return how often it asked for a batch.
    async fn batches(
        answers: &Mutex<VecDeque<Result<usize, StoreError>>>,
        time: Duration,
    ) -> usize {
        let asked = Mutex::new(0);
        let sweep = sweep_daily(|| {
            *asked.lock() += 1;
            std::future::ready(answers.lock().pop_front().unwrap_or(Ok(0)))
        });
        assert!(timeout(time, sweep).await.is_err(), "the sweep never ends");
        let asked = *asked.lock();
        asked
    }

    #[tokio::test(start_paused = true)]
    async fn expired_logs_go_in_batches_at_the_start_and_then_once_a_day() {
        let answers = Mutex::new(VecDeque::from([Ok(BATCH), Ok(BATCH), Ok(1)]));
        assert_eq!(batches(&answers, Duration::from_secs(1)).await, 3);

        let answers = Mutex::new(VecDeque::new());
        let week = 7 * SWEEP_INTERVAL + Duration::from_secs(1);
        assert_eq!(batches(&answers, week).await, 8);
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_sweep_is_tried_again_the_next_day() {
        let down = || Err(StoreError::Database("connection refused".into()));
        let answers = Mutex::new(VecDeque::from([
            Ok(BATCH),
            down(),
            down(),
            Ok(BATCH),
            Ok(0),
        ]));
        let days = 2 * SWEEP_INTERVAL + Duration::from_secs(1);
        assert_eq!(batches(&answers, days).await, 5);
    }
}
