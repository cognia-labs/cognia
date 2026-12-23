//! When an unused desktop is paused, and when it is shut down (ADR-0276 §4).
//! Only times are looked at here; nothing is done.

use std::time::Duration;

/// How long before a pause the member is told.
pub const WARNING: Duration = Duration::from_secs(2 * 60);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Policy {
    /// Without input for this long, a desktop is paused.
    pub pause_after: Duration,
    /// Paused for this long, it is shut down. Its disk stays.
    pub stop_after: Duration,
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            pause_after: Duration::from_secs(10 * 60),
            stop_after: Duration::from_secs(30 * 60),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Use {
    /// Running, and used last at this time.
    Running { last_used_ms: i64 },
    Paused { since_ms: i64 },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Step {
    Keep,
    Pause,
    /// Shut down, keeping the disk.
    ShutDown,
}

/// What a member is told about their desktop.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Outlook {
    /// Only for a running desktop.
    pub pauses_at_ms: Option<i64>,
    /// When its programs close, at the latest.
    pub stops_at_ms: i64,
}

fn ms(duration: Duration) -> i64 {
    i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
}

impl Policy {
    pub fn outlook(&self, desktop: Use, deadline_ms: i64) -> Outlook {
        let (pauses, since) = match desktop {
            Use::Running { last_used_ms } => {
                let at = last_used_ms.saturating_add(ms(self.pause_after));
                (Some(at), at)
            }
            Use::Paused { since_ms } => (None, since_ms),
        };
        Outlook {
            pauses_at_ms: pauses.filter(|at| *at < deadline_ms),
            stops_at_ms: since.saturating_add(ms(self.stop_after)).min(deadline_ms),
        }
    }

    pub fn step(&self, desktop: Use, deadline_ms: i64, now_ms: i64) -> Step {
        let outlook = self.outlook(desktop, deadline_ms);
        if now_ms >= deadline_ms {
            return Step::ShutDown;
        }
        match desktop {
            // Paused first even when it has long been due: the member gets the
            // full time in which nothing of theirs is lost.
            Use::Running { .. } if outlook.pauses_at_ms.is_some_and(|at| now_ms >= at) => {
                Step::Pause
            }
            Use::Paused { .. } if now_ms >= outlook.stops_at_ms => Step::ShutDown,
            _ => Step::Keep,
        }
    }
}

/// The paused desktop to shut down first when the Host is short of room: the
/// one that has been left alone longest.
pub fn first_to_go<'a>(paused: impl IntoIterator<Item = (&'a str, i64)>) -> Option<&'a str> {
    paused
        .into_iter()
        .min_by_key(|(id, since)| (*since, *id))
        .map(|(id, _)| id)
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINUTE: i64 = 60 * 1000;
    const FAR: i64 = 1000 * MINUTE;

    #[test]
    fn unused_means_paused_and_later_shut_down() {
        let policy = Policy::default();
        let running = Use::Running { last_used_ms: 0 };
        let paused = Use::Paused { since_ms: 0 };
        for (desktop, now, step) in [
            (running, 10 * MINUTE - 1, Step::Keep),
            (running, 10 * MINUTE, Step::Pause),
            (running, 90 * MINUTE, Step::Pause),
            (paused, 30 * MINUTE - 1, Step::Keep),
            (paused, 30 * MINUTE, Step::ShutDown),
        ] {
            assert_eq!(policy.step(desktop, FAR, now), step, "{desktop:?} at {now}");
        }
    }

    #[test]
    fn the_deadline_ends_either() {
        let policy = Policy::default();
        for desktop in [
            Use::Running { last_used_ms: 5 * MINUTE },
            Use::Paused { since_ms: 5 * MINUTE },
        ] {
            assert_eq!(policy.step(desktop, 6 * MINUTE, 6 * MINUTE - 1), Step::Keep);
            assert_eq!(policy.step(desktop, 6 * MINUTE, 6 * MINUTE), Step::ShutDown);
            assert_eq!(
                policy.outlook(desktop, 6 * MINUTE),
                Outlook { pauses_at_ms: None, stops_at_ms: 6 * MINUTE }
            );
        }
    }

    #[test]
    fn the_outlook_is_what_will_happen() {
        let policy = Policy::default();
        let running = policy.outlook(Use::Running { last_used_ms: 0 }, FAR);
        assert_eq!(running.pauses_at_ms, Some(10 * MINUTE));
        assert_eq!(running.stops_at_ms, 40 * MINUTE);
        let paused = policy.outlook(Use::Paused { since_ms: 10 * MINUTE }, FAR);
        assert_eq!(paused, Outlook { pauses_at_ms: None, stops_at_ms: 40 * MINUTE });
    }

    #[test]
    fn the_longest_paused_goes_first() {
        assert_eq!(first_to_go([]), None);
        assert_eq!(first_to_go([("a", 3), ("b", 1), ("c", 2)]), Some("b"));
    }
}
