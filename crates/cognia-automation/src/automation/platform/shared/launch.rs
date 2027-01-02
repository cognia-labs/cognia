//! Starting an application, which is done once.
//!
//! Looking for an application may be repeated as often as the caller likes;
//! starting it may not, because every start can leave another process. A slow
//! application shows nothing to look at for a while, so "it is not there" does
//! not mean "it was not started". What was started is kept here until the
//! application was seen, and a repeated request goes on looking for that one.

use std::time::{Duration, Instant};

use parking_lot::Mutex;

use crate::automation::execution;
use crate::automation::session::ResolvedApplication;
use crate::automation::types::{AutomationError, Result};

/// How long one request looks for an application it started.
const PATIENCE: Duration = Duration::from_secs(5);
const LOOK_AGAIN: Duration = Duration::from_millis(50);
/// A starter that has ended may have left the application itself to come up,
/// as an updater and a second instance do. Nothing more is started meanwhile.
const HANDOVER: Duration = Duration::from_secs(60);

/// The process that was started for an application.
pub trait StartedProcess {
    fn is_running(&mut self) -> bool;
    /// Why the system did not start the application after all.
    fn refusal(&mut self) -> Option<String> {
        None
    }
}

impl StartedProcess for std::process::Child {
    fn is_running(&mut self) -> bool {
        matches!(self.try_wait(), Ok(None))
    }
}

struct Started<P> {
    application: String,
    process: P,
    at: Instant,
}

/// The applications that were started and not seen yet.
pub struct Launches<P>(Mutex<Vec<Started<P>>>);

impl<P> Default for Launches<P> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<P: StartedProcess> Launches<P> {
    /// Find `application`, started first if this desk did not start it already.
    ///
    /// `start` runs under the lock that stops a run, so a stopped call starts
    /// nothing. It must only begin the process and not wait for it.
    pub fn start_once(
        &self,
        application: &str,
        find: impl FnMut() -> Result<Option<ResolvedApplication>>,
        start: impl FnOnce() -> Result<P>,
    ) -> Result<ResolvedApplication> {
        self.start_once_within(PATIENCE, application, find, start)
    }

    fn start_once_within(
        &self,
        patience: Duration,
        application: &str,
        mut find: impl FnMut() -> Result<Option<ResolvedApplication>>,
        start: impl FnOnce() -> Result<P>,
    ) -> Result<ResolvedApplication> {
        {
            let mut started = self.0.lock();
            started.retain_mut(|known| known.at.elapsed() < HANDOVER || known.process.is_running());
            if !started.iter().any(|known| known.application == application) {
                let process = execution::start(start)?;
                started.push(Started {
                    application: application.to_owned(),
                    process,
                    at: Instant::now(),
                });
            }
        }
        let deadline = Instant::now() + patience;
        loop {
            if let Some(found) = find()? {
                self.seen(application);
                return Ok(found);
            }
            if let Some(reason) = self.refusal(application) {
                self.seen(application);
                return Err(AutomationError::BackendError {
                    message: format!("launch application failed: {reason}"),
                });
            }
            if Instant::now() >= deadline {
                return Err(AutomationError::BackendError {
                    message: "the application was started and has not shown a window yet. Read it \
                              again: it is not started a second time."
                        .into(),
                });
            }
            std::thread::sleep(LOOK_AGAIN);
            execution::checkpoint()?;
        }
    }

    /// What was asked for is there, whoever started it.
    pub fn seen(&self, application: &str) {
        self.0
            .lock()
            .retain(|known| known.application != application);
    }

    fn refusal(&self, application: &str) -> Option<String> {
        self.0
            .lock()
            .iter_mut()
            .find(|known| known.application == application)?
            .process
            .refusal()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::automation::execution::ExecutionControl;
    use std::cell::{Cell, RefCell};

    const EDITOR: &str = "/Applications/Editor";
    const NO_PATIENCE: Duration = Duration::ZERO;

    struct Fake(bool);

    impl StartedProcess for Fake {
        fn is_running(&mut self) -> bool {
            self.0
        }
    }

    fn editor() -> ResolvedApplication {
        ResolvedApplication {
            bundle_id: None,
            path: Some(EDITOR.into()),
            display_name: "Editor".into(),
            process_id: 7,
        }
    }

    #[test]
    fn a_slow_application_is_started_once_however_often_it_is_asked_for() {
        for keeps_running in [true, false] {
            let launches = Launches::default();
            let starts = Cell::new(0);
            let ask = |visible: bool| {
                launches.start_once_within(
                    NO_PATIENCE,
                    EDITOR,
                    || Ok(visible.then(editor)),
                    || {
                        starts.set(starts.get() + 1);
                        Ok(Fake(keeps_running))
                    },
                )
            };
            for _ in 0..2 {
                let waiting = ask(false).unwrap_err();
                assert!(waiting.to_string().contains("not started a second time"));
            }
            assert_eq!(ask(true).unwrap(), editor());
            assert_eq!(starts.get(), 1);

            // It was seen, so the next request is a new one.
            assert!(ask(false).is_err());
            assert_eq!(starts.get(), 2);
        }
    }

    #[test]
    fn an_application_that_has_ended_can_be_started_again_later() {
        for (still_running, starts_again) in [(true, false), (false, true)] {
            let launches = Launches(Mutex::new(vec![Started {
                application: EDITOR.into(),
                process: Fake(still_running),
                at: Instant::now()
                    .checked_sub(HANDOVER)
                    .expect("the clock is older than a minute"),
            }]));
            let started = Cell::new(false);
            let asked = launches.start_once_within(
                NO_PATIENCE,
                EDITOR,
                || Ok(None),
                || {
                    started.set(true);
                    Ok(Fake(true))
                },
            );
            assert!(asked.is_err());
            assert_eq!(started.get(), starts_again);
        }
    }

    #[test]
    fn another_application_and_one_somebody_else_started_are_their_own() {
        let launches = Launches::default();
        let started = RefCell::new(Vec::new());
        let ask = |application: &'static str| {
            let _ = launches.start_once_within(
                NO_PATIENCE,
                application,
                || Ok(None),
                || {
                    started.borrow_mut().push(application);
                    Ok(Fake(true))
                },
            );
        };
        ask(EDITOR);
        ask("/Applications/Mail");
        ask(EDITOR);
        launches.seen(EDITOR);
        ask(EDITOR);
        assert_eq!(*started.borrow(), [EDITOR, "/Applications/Mail", EDITOR]);
    }

    #[test]
    fn a_start_the_system_refuses_afterwards_can_be_tried_again() {
        struct Refused;
        impl StartedProcess for Refused {
            fn is_running(&mut self) -> bool {
                false
            }
            fn refusal(&mut self) -> Option<String> {
                Some("unable to find it".into())
            }
        }
        let launches = Launches::default();
        let starts = Cell::new(0);
        for _ in 0..2 {
            let refused = launches
                .start_once(
                    EDITOR,
                    || Ok(None),
                    || {
                        starts.set(starts.get() + 1);
                        Ok(Refused)
                    },
                )
                .unwrap_err();
            assert!(refused.to_string().contains("unable to find it"));
        }
        assert_eq!(starts.get(), 2);
    }

    #[test]
    fn a_failed_start_is_not_remembered() {
        let launches = Launches::<Fake>::default();
        let refused = || {
            Err(AutomationError::BackendError {
                message: "no such file".into(),
            })
        };
        for _ in 0..2 {
            let failed = launches
                .start_once_within(NO_PATIENCE, EDITOR, || Ok(None), refused)
                .unwrap_err();
            assert!(failed.to_string().contains("no such file"));
        }
    }

    #[test]
    fn a_call_that_was_stopped_starts_nothing() {
        let control = ExecutionControl::default();
        let call = control.admit(None, None, false).unwrap();
        let (call, _name) = call.named("read").unwrap();
        let launches = Launches::<Fake>::default();
        let stopped = call
            .deliver(|| {
                control.cancel_operation("read");
                launches.start_once_within(
                    PATIENCE,
                    EDITOR,
                    || panic!("looked for it after the stop"),
                    || panic!("started after the stop"),
                )
            })
            .unwrap_err();
        assert!(matches!(stopped, AutomationError::PermissionDenied { .. }));
        assert!(launches.0.lock().is_empty());
    }

    #[test]
    fn a_stop_ends_the_wait_for_an_application() {
        let control = ExecutionControl::default();
        let call = control.admit(None, None, false).unwrap();
        let launches = Launches::default();
        let looks = Cell::new(0);
        let stopped = call
            .deliver(|| {
                launches.start_once_within(
                    Duration::from_secs(60),
                    EDITOR,
                    || {
                        looks.set(looks.get() + 1);
                        control.stop();
                        Ok(None)
                    },
                    || Ok(Fake(true)),
                )
            })
            .unwrap_err();
        assert!(matches!(stopped, AutomationError::PermissionDenied { .. }));
        assert_eq!(looks.get(), 1);
        // It is running, so a later request looks for this one.
        assert_eq!(launches.0.lock().len(), 1);
    }
}
