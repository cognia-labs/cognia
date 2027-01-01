//! What a background sweep could not finish, and when it is tried again.
//!
//! A sweep reads everything due page by page, past the items that fail, so
//! one that never succeeds holds up nothing behind it. It would still cost a
//! failed transaction and a warning every pass, so each further failure
//! doubles the passes until the next try, up to [`LONGEST_WAIT`]. Kept in
//! memory: a restarted server tries everything again at once.

use std::collections::HashMap;
use std::hash::Hash;
use std::time::Duration;

/// An item is tried at least this often, however many times it failed.
const LONGEST_WAIT: Duration = Duration::from_secs(60 * 60);

struct Waiting {
    failures: u32,
    /// The pass that tries it again.
    pass: u64,
}

/// Counted in passes, so a clock that is set back or forward neither hides
/// an item nor hammers it.
pub struct SweepRetries<K> {
    interval: Duration,
    pass: u64,
    waiting: HashMap<K, Waiting>,
}

impl<K: Eq + Hash> SweepRetries<K> {
    /// `interval` is the time between two passes of the sweep.
    pub fn new(interval: Duration) -> Self {
        Self { interval, pass: 0, waiting: HashMap::new() }
    }

    pub(crate) fn begin_pass(&mut self) {
        self.pass += 1;
    }

    /// The pass has seen everything that is due. An item whose turn it was
    /// and that did not fail again is finished or no longer due.
    pub(crate) fn end_pass(&mut self) {
        self.waiting.retain(|_, waiting| waiting.pass > self.pass);
    }

    pub(crate) fn must_wait(&self, item: &K) -> bool {
        self.waiting.get(item).is_some_and(|waiting| waiting.pass > self.pass)
    }

    /// Returns how long until the item is tried again.
    pub(crate) fn failed(&mut self, item: K) -> Duration {
        let longest = (LONGEST_WAIT.as_secs() / self.interval.as_secs().max(1)).max(1);
        let pass = self.pass;
        let waiting = self.waiting.entry(item).or_insert(Waiting { failures: 0, pass });
        let passes = 1u64.checked_shl(waiting.failures).unwrap_or(u64::MAX).min(longest);
        waiting.failures = waiting.failures.saturating_add(1);
        waiting.pass = pass + passes;
        self.interval.saturating_mul(u32::try_from(passes).unwrap_or(u32::MAX))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_failure_doubles_the_wait_up_to_an_hour() {
        let mut retries = SweepRetries::new(Duration::from_secs(300));
        let mut tried = Vec::new();
        for pass in 1..=60u64 {
            retries.begin_pass();
            if !retries.must_wait(&"stuck") {
                tried.push((pass, retries.failed("stuck").as_secs()));
            }
            retries.end_pass();
        }
        assert_eq!(
            tried,
            [(1, 300), (2, 600), (4, 1_200), (8, 2_400), (16, 3_600), (28, 3_600), (40, 3_600), (52, 3_600)]
        );
    }

    #[test]
    fn an_item_that_was_finished_or_is_no_longer_due_starts_over() {
        let mut retries = SweepRetries::new(Duration::from_secs(60));
        for _ in 0..3 {
            retries.begin_pass();
            if !retries.must_wait(&"seat") {
                retries.failed("seat");
            }
            retries.end_pass();
        }
        retries.begin_pass();
        assert!(!retries.must_wait(&"seat"));
        retries.end_pass();
        assert!(retries.waiting.is_empty());
        retries.begin_pass();
        assert_eq!(retries.failed("seat"), Duration::from_secs(60));
    }

    #[test]
    fn a_sweep_that_runs_less_often_than_the_longest_wait_tries_every_pass() {
        let mut retries = SweepRetries::new(Duration::from_secs(3 * 60 * 60));
        for _ in 0..4 {
            retries.begin_pass();
            assert!(!retries.must_wait(&1));
            retries.failed(1);
            retries.end_pass();
        }
    }
}
