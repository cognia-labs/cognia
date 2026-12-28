//! Which screen a desktop call works on.
//!
//! Capture and input follow the display that is up, whoever calls. So a call
//! for a screen-off character and a call for the main screen must never overlap,
//! and the virtual display has to be gone before the main screen is used again.
//! Neither kind of call ever falls back to the other's screen.

use std::sync::Arc;

use parking_lot::Mutex;
use tokio::sync::{OwnedRwLockReadGuard, OwnedRwLockWriteGuard, RwLock};

use super::{ArmOutcome, ReleaseReason, VirtualDisplayController};
use crate::automation::execution::{self, Admission};
use crate::automation::types::{AutomationError, Result};

#[derive(Default)]
pub(super) struct Users {
    turn: Arc<RwLock<()>>,
    /// The last call the display was put up for. Its run keeps the display
    /// between two calls, until the run ends or the display was idle for long.
    holder: Mutex<Option<Admission>>,
}

/// Keeps the screen a call works on as it is until the call has ended.
#[derive(Debug)]
pub(crate) enum ScreenUse {
    Main { _turn: OwnedRwLockReadGuard<()> },
    ScreenOff { _turn: OwnedRwLockWriteGuard<()> },
}

fn refuse(reason: impl Into<String>) -> AutomationError {
    AutomationError::PermissionDenied {
        reason: reason.into(),
    }
}

impl VirtualDisplayController {
    /// Refuses a call that would take the screen away from somebody who is
    /// still working on it.
    pub(crate) fn check_free(&self, call: &Admission, screen_off: bool) -> Result<()> {
        let status = self.status();
        if !status.active {
            return Ok(());
        }
        let held = status.is_probe()
            || self.users.holder.lock().as_ref().is_some_and(|holder| {
                holder.run_is_live() && !(screen_off && holder.same_run(call))
            });
        if held {
            return Err(refuse(
                "another task is working on the screen-off display, and only one screen can be \
                 used at a time; wait until it has finished",
            ));
        }
        Ok(())
    }

    /// Make the right screen the one in use, for as long as the result is kept.
    ///
    /// With `screen_off` that is the virtual display. It is created if needed
    /// and stays up afterwards for the next call of the same run. Without it,
    /// it is the physical screen: a display that a finished run left behind is
    /// taken down first.
    pub(crate) async fn enter(&self, call: &Admission, screen_off: bool) -> Result<ScreenUse> {
        self.check_free(call, screen_off)?;
        let turn = self.users.turn.clone();
        let in_use = async {
            if screen_off {
                ScreenUse::ScreenOff {
                    _turn: turn.write_owned().await,
                }
            } else {
                ScreenUse::Main {
                    _turn: turn.read_owned().await,
                }
            }
        };
        let in_use = tokio::select! {
            biased;
            _ = call.revoked() => return Err(execution::refused()),
            in_use = in_use => in_use,
        };
        // The call before this one may have put the display up or taken it over.
        self.check_free(call, screen_off)?;
        let controller = self.clone();
        if screen_off {
            let outcome = tokio::task::spawn_blocking(move || controller.arm())
                .await
                .unwrap_or_else(|error| ArmOutcome::Unavailable(error.to_string()));
            if let ArmOutcome::Unavailable(reason) = outcome {
                return Err(refuse(format!(
                    "screen-off mode is on for this character, but its virtual display is not \
                     available ({reason}). Nothing was done on the main screen."
                )));
            }
            *self.users.holder.lock() = Some(call.clone());
        } else if self.is_active() {
            tokio::task::spawn_blocking(move || {
                controller.release_and_wait(ReleaseReason::MainScreenNeeded)
            })
            .await
            .map_err(|error| refuse(error.to_string()))?;
            if self.is_active() {
                return Err(refuse(
                    "the screen-off display could not be taken down, so the main screen cannot \
                     be used yet",
                ));
            }
        }
        // Switching the display takes a moment, long enough to be stopped.
        call.check()?;
        Ok(in_use)
    }

    /// The conversation is gone. Its display goes with it, any other one stays.
    pub fn release_for_session(&self, session: &str) {
        let holds = self
            .users
            .holder
            .lock()
            .as_ref()
            .is_some_and(|holder| holder.session() == Some(session));
        if holds {
            self.force_release(ReleaseReason::SessionClosed);
        }
    }
}

/// Last check on the thread that captures and types: a call for a screen-off
/// character ends here if its display is gone.
pub(crate) fn check_screen(call: &Admission) -> Result<()> {
    if call.is_screen_off() && !super::display_is_up() {
        return Err(refuse(
            "the screen-off display is gone. Nothing was done on the main screen.",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::controller::tests::{wait_until, MockHandle};
    use super::*;
    use crate::automation::execution::ExecutionControl;
    use std::time::Duration;

    fn rig() -> (MockHandle, VirtualDisplayController, ExecutionControl) {
        let mock = MockHandle::new();
        let builder = mock.clone();
        let screens = VirtualDisplayController::spawn(move || builder.driver(), None, None);
        let control = ExecutionControl::default();
        (mock, screens, control)
    }

    fn call(control: &ExecutionControl, chat: &str) -> Admission {
        control.begin_run(format!("run of {chat}"), chat.into(), chat.into());
        control.admit(Some(chat), Some(chat), true).unwrap()
    }

    fn reason(result: Result<ScreenUse>) -> String {
        result.unwrap_err().to_string()
    }

    #[tokio::test]
    async fn the_display_is_up_before_a_screen_off_call_and_stays_for_the_next_one() {
        let (mock, screens, control) = rig();
        let first = call(&control, "night");
        drop(screens.enter(&first, true).await.unwrap());
        assert!(screens.is_active());
        drop(screens.enter(&first, true).await.unwrap());
        assert_eq!(mock.0.lock().acquire_calls, 1);

        // The next turn of any screen-off character takes it over as it is.
        control.revoke_run("run of night");
        let next = call(&control, "later");
        drop(screens.enter(&next, true).await.unwrap());
        assert_eq!(mock.0.lock().acquire_calls, 1);
        assert_eq!(mock.0.lock().release_calls, 0);
    }

    #[tokio::test]
    async fn without_a_display_the_call_fails_and_says_that_nothing_was_done() {
        let (mock, screens, control) = rig();
        mock.0.lock().fail_acquire = true;
        let refused = reason(screens.enter(&call(&control, "night"), true).await);
        assert!(refused.contains("mock unavailable"), "{refused}");
        assert!(refused.contains("Nothing was done on the main screen"));
        assert!(!screens.is_active());
    }

    #[tokio::test]
    async fn two_runs_never_share_the_screen_between_them() {
        let (mock, screens, control) = rig();
        let night = call(&control, "night");
        drop(screens.enter(&night, true).await.unwrap());

        for screen_off in [true, false] {
            let refused = reason(screens.enter(&call(&control, "other"), screen_off).await);
            assert!(refused.contains("another task"), "{refused}");
        }
        // Not even a call of the same conversation that asks for the main screen.
        assert!(screens.enter(&night, false).await.is_err());
        assert_eq!(mock.0.lock().release_calls, 0);
    }

    #[tokio::test]
    async fn the_main_screen_is_back_before_an_ordinary_call_starts() {
        let (mock, screens, control) = rig();
        drop(screens.enter(&call(&control, "night"), true).await.unwrap());
        control.revoke_run("run of night");

        let _main = screens.enter(&call(&control, "day"), false).await.unwrap();
        assert!(!mock.0.lock().acquired);
        assert_eq!(
            mock.0.lock().last_release_reason,
            Some(ReleaseReason::MainScreenNeeded)
        );
    }

    #[tokio::test]
    async fn a_screen_off_call_waits_for_the_main_screen_and_can_be_stopped_meanwhile() {
        let (_mock, screens, control) = rig();
        let main = screens.enter(&call(&control, "day"), false).await.unwrap();
        let night = call(&control, "night");
        let waiting = {
            let (screens, night) = (screens.clone(), night.clone());
            tokio::spawn(async move { screens.enter(&night, true).await })
        };
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(!waiting.is_finished() && !screens.is_active());
        control.revoke_run("run of night");
        assert!(waiting.await.unwrap().is_err());
        drop(main);
        assert!(!screens.is_active());
    }

    #[tokio::test]
    async fn closing_another_conversation_leaves_the_display_alone() {
        let (mock, screens, control) = rig();
        drop(screens.enter(&call(&control, "night"), true).await.unwrap());
        screens.release_for_session("other");
        // The arm goes through the same queue, so the release would come first.
        assert_eq!(screens.arm(), ArmOutcome::AlreadyActive);
        assert_eq!(mock.0.lock().release_calls, 0);
        screens.release_for_session("night");
        assert!(wait_until(|| !screens.is_active(), Duration::from_secs(1)));
    }

    #[tokio::test]
    async fn the_settings_test_keeps_the_screen_to_itself() {
        let (_mock, screens, control) = rig();
        let _probe = screens.acquire_probe().unwrap();
        for screen_off in [true, false] {
            assert!(screens
                .enter(&call(&control, "chat"), screen_off)
                .await
                .is_err());
        }
    }
}
