//! The one emergency-stop path.
//!
//! Before this module the sequence was hand-rolled at three call sites and only
//! one of them was complete:
//!
//! | trigger | engaged | persisted | cleared grants | released the display | stopped the recorder | emitted |
//! |---|---|---|---|---|---|---|
//! | Settings button (`automation_kill_switch`) | yes | yes | yes | yes | yes | **no** |
//! | global shortcut (`Ctrl+Alt+K`) | yes | **no** | yes | **no** | **no** | yes |
//! | tray menu | yes | **no** | **no** | **no** | **no** | yes |
//!
//! Which meant the answer to "what does the kill switch do?" depended on which
//! one the user reached for — the opposite of what an emergency stop is for.
//! [`engage`] is now that answer, and all three call it.
//!
//! Turning automation off releases the same things. It used to stop input only,
//! and left the screen dark, the recorder running and every grant in place.
//! [`turn_off`] and [`engage`] share [`halt`]; the emergency stop additionally
//! latches, so that only an explicit resume clears it, and tells every surface.
//!
//! Ordering is deliberate: deny first, so a concurrent call is already refused
//! by `PermissionGate::evaluate` while the rest unwinds; then release
//! resources; then notify. The disk comes last, because a slow or broken disk
//! must not keep the screen, the recorder or a grant waiting.

use std::sync::atomic::Ordering;

use serde::Serialize;

use super::commands::AutomationState;
use super::host::{self, AutomationEventSink};
use super::permission::PermissionGate;
use super::record::journal::InterruptReason;
use super::virtual_display::ReleaseReason;

/// Event name the renderer already listens on
/// (`computer-use-kill-switch-initializer.tsx`). Unchanged, so existing
/// listeners keep working; only the payload gains structure.
pub const KILL_SWITCH_EVENT: &str = "automation:kill-switch";

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum KillSwitchCause {
    /// The Settings card, the app menu, or the title-bar Tools menu — every
    /// path that routes through the `automation_kill_switch` command.
    Renderer,
    /// The global `Ctrl+Alt+K` hotkey.
    Shortcut,
    /// The tray menu item.
    Tray,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KillSwitchEvent {
    pub epoch: u64,
    pub settled: bool,
    pub cause: KillSwitchCause,
    pub at: i64,
    /// Present when a recording was interrupted. The journal is preserved and
    /// the bundle stays recoverable under this id — which is what makes hitting
    /// the switch a safe reflex rather than a decision.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interrupted_recording_id: Option<String>,
    /// Set when the stop is in force but could not be saved, so automation may
    /// be on again after a restart. The event is sent a second time with it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub save_error: Option<String>,
}

/// What a stop has already released. Each part finishes on its own thread.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HaltStatus {
    /// Counts every stop and every turning off. See [`turn_on`].
    pub halts: u64,
    /// No input is being delivered and no button or key is held.
    pub input_settled: bool,
    /// The private display is still up, so the physical screen may be dark.
    pub display_active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_error: Option<String>,
    pub recording: bool,
}

pub fn halt_status(state: &AutomationState) -> HaltStatus {
    let display = state.virtual_display.status();
    HaltStatus {
        halts: state.halts.load(Ordering::SeqCst),
        input_settled: state.handle.execution_control().settled(None),
        display_active: display.active,
        display_error: display.release_error,
        recording: state.recorder.is_recording(),
    }
}

struct Halted {
    epoch: u64,
    interrupted_recording_id: Option<String>,
}

/// Stop delivery and let go of everything automation holds. The caller holds
/// `AutomationState::switch`.
fn halt(
    state: &AutomationState,
    release: ReleaseReason,
    deny: impl FnOnce(&PermissionGate),
) -> Halted {
    deny(&state.gate);
    state.halts.fetch_add(1, Ordering::SeqCst);
    let epoch = state.handle.execution_control().stop();
    // Standing grants go, and prompts nobody may answer any more are closed.
    state.consent.revoke_all();
    state.virtual_display.force_release(release);
    // The journal is stamped `Interrupted`, never deleted.
    let interrupted_recording_id = state
        .recorder
        .interrupt_blocking(InterruptReason::KillSwitch)
        .map(|id| id.as_str().to_string());
    // Whatever runs next starts from a screen it has not seen, so the first
    // `get_app_state` must carry a real image, and it must not inherit the
    // action budget the stopped run burned.
    state.screenshot_dedup.clear();
    state.gate.reset_rate();
    Halted {
        epoch,
        interrupted_recording_id,
    }
}

/// The operator's off switch.
pub fn turn_off(state: &AutomationState) {
    let _switch = state.switch.lock();
    halt(state, ReleaseReason::Manual, |gate| gate.set_enabled(false));
}

/// The operator's on switch, and the only thing that ends an emergency stop.
/// Refused when automation was halted again after the operator looked: a resume
/// that was already on its way must not undo a newer stop.
pub fn turn_on(state: &AutomationState, halts_seen: Option<u64>) -> bool {
    let _switch = state.switch.lock();
    if halts_seen.is_some_and(|seen| seen != state.halts.load(Ordering::SeqCst)) {
        return false;
    }
    state.gate.set_enabled(true);
    state.handle.execution_control().resume();
    true
}

/// Engage the emergency stop and tear down everything it owns.
///
/// Generic over the event sink so the tray and shortcut dispatchers — both of
/// which are generic over the Tauri runtime — can pass their `AppHandle<R>`
/// without concretizing it. That works because
/// `RecorderState::interrupt_blocking` needs no `AppHandle` of its own (it
/// emits through the sink captured at session start).
pub fn engage<E: AutomationEventSink + ?Sized>(
    app: &E,
    state: &AutomationState,
    cause: KillSwitchCause,
) -> KillSwitchEvent {
    let halted = {
        let _switch = state.switch.lock();
        halt(
            state,
            ReleaseReason::KillSwitch,
            PermissionGate::engage_kill_switch,
        )
    };
    let mut event = KillSwitchEvent {
        epoch: halted.epoch,
        settled: state.handle.execution_control().settled(None),
        cause,
        at: super::commands::now_ms(),
        interrupted_recording_id: halted.interrupted_recording_id,
        save_error: None,
    };
    let _ = host::emit(app, KILL_SWITCH_EVENT, &event);
    if let Err(error) = state.settings_file.save(|| state.gate.settings()) {
        event.save_error = Some(error);
        let _ = host::emit(app, KILL_SWITCH_EVENT, &event);
    }
    event
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kill_switch_event_serializes_camel_case() {
        let json = serde_json::to_string(&KillSwitchEvent {
            epoch: 1,
            settled: true,
            cause: KillSwitchCause::Shortcut,
            at: 12,
            interrupted_recording_id: Some("0191b0e2-1c3a-7a11-9c1a-4d2f6b8c9e01".into()),
            save_error: None,
        })
        .unwrap();
        assert!(json.contains("\"cause\":\"shortcut\""));
        assert!(json.contains("\"at\":12"));
        assert!(json.contains("\"interruptedRecordingId\""));
    }

    #[test]
    fn absent_recording_is_omitted_from_the_payload() {
        let json = serde_json::to_string(&KillSwitchEvent {
            epoch: 1,
            settled: true,
            cause: KillSwitchCause::Tray,
            at: 1,
            interrupted_recording_id: None,
            save_error: None,
        })
        .unwrap();
        assert!(!json.contains("interruptedRecordingId"));
        assert!(!json.contains("saveError"));
    }

    #[test]
    fn every_cause_round_trips_to_a_distinct_tag() {
        let tags: Vec<String> = [
            KillSwitchCause::Renderer,
            KillSwitchCause::Shortcut,
            KillSwitchCause::Tray,
        ]
        .iter()
        .map(|c| serde_json::to_string(c).unwrap())
        .collect();
        assert_eq!(tags, vec!["\"renderer\"", "\"shortcut\"", "\"tray\""]);
    }

    #[test]
    fn event_name_is_the_one_the_renderer_listens_on() {
        // `components/providers/initializers/computer-use-kill-switch-initializer.tsx`
        // keys on this exact string.
        assert_eq!(KILL_SWITCH_EVENT, "automation:kill-switch");
    }

    #[derive(Default)]
    struct Surfaces(parking_lot::Mutex<Vec<serde_json::Value>>);

    impl AutomationEventSink for Surfaces {
        fn emit_json(&self, event: &str, payload: String) -> Result<(), String> {
            assert_eq!(event, KILL_SWITCH_EVENT);
            self.0.lock().push(serde_json::from_str(&payload).unwrap());
            Ok(())
        }
    }

    struct Screen(std::sync::Arc<std::sync::atomic::AtomicBool>);

    impl crate::automation::virtual_display::VddDriver for Screen {
        fn acquire(
            &mut self,
        ) -> Result<
            crate::automation::virtual_display::AcquiredDisplay,
            crate::automation::virtual_display::VddError,
        > {
            self.0.store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(crate::automation::virtual_display::AcquiredDisplay {
                label: "test".into(),
                width: 1,
                height: 1,
            })
        }
        fn ping(&mut self) -> Result<(), crate::automation::virtual_display::VddError> {
            Ok(())
        }
        fn release(&mut self, _reason: ReleaseReason) {
            self.0.store(false, std::sync::atomic::Ordering::SeqCst);
        }
        fn is_acquired(&self) -> bool {
            self.0.load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    struct Fixture {
        state: AutomationState,
        directory: std::path::PathBuf,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.directory);
        }
    }

    /// A running engine that holds one of everything a stop has to release.
    fn running() -> Fixture {
        use crate::automation::permission::{AutomationSettings, ConsentPrompt, Surface};
        let directory =
            std::env::temp_dir().join(format!("cognia-automation-halt-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        let mut state = AutomationState::new(
            crate::automation::worker::Worker::spawn(|| {
                Box::new(crate::automation::backend::StubBackend {
                    platform: crate::automation::types::Platform::Unsupported,
                })
            }),
            PermissionGate::new(AutomationSettings {
                enabled: true,
                ..Default::default()
            }),
            crate::automation::audit::AuditRing::new(),
            crate::automation::consent::ConsentBroker::new(),
            Default::default(),
            crate::automation::virtual_display::VirtualDisplayController::spawn(
                || Box::new(Screen(Default::default())),
                None,
                None,
            ),
            Default::default(),
        );
        state.settings_file =
            crate::automation::persist::StateFile::at(Some(directory.join("settings.json")));
        state.virtual_display.arm();
        let broker = state.consent.clone();
        tokio::spawn(async move {
            let prompt = ConsentPrompt {
                command: "perform_action".into(),
                surface: Surface::Workflow,
                plugin_id: None,
                process_name: None,
                window_title: None,
                command_detail: None,
                session_key: None,
                desktop: None,
            };
            broker
                .request_with_emitter(prompt, 60_000, None, |_| Ok(()))
                .await
        });
        Fixture { state, directory }
    }

    async fn eventually(mut done: impl FnMut() -> bool) {
        for _ in 0..400 {
            if done() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        panic!("never happened");
    }

    #[tokio::test]
    async fn turning_off_releases_what_an_emergency_stop_releases_but_does_not_latch() {
        for emergency in [false, true] {
            let fixture = running();
            let state = &fixture.state;
            eventually(|| !state.consent.pending_requests().is_empty()).await;
            assert!(halt_status(state).display_active);
            let call = state.handle.execution_control().admit(None, None, false);

            if emergency {
                engage(&Surfaces::default(), state, KillSwitchCause::Tray);
            } else {
                turn_off(state);
            }
            assert!(state.consent.pending_requests().is_empty(), "{emergency}");
            assert!(call.unwrap().live().is_err());
            assert!(!state.gate.settings().enabled);
            assert_eq!(state.gate.kill_switch_engaged(), emergency);
            eventually(|| !halt_status(state).display_active).await;
            assert_eq!(
                halt_status(state),
                HaltStatus {
                    halts: 1,
                    input_settled: true,
                    display_active: false,
                    display_error: None,
                    recording: false,
                }
            );

            // A resume sent before the stop must not undo it.
            assert!(!turn_on(state, Some(0)));
            assert!(!state.gate.settings().enabled);
            assert_eq!(state.gate.kill_switch_engaged(), emergency);

            assert!(turn_on(state, Some(1)));
            assert!(state.gate.settings().enabled && !state.gate.kill_switch_engaged());
            assert!(state
                .handle
                .execution_control()
                .admit(None, None, false)
                .is_ok());
        }
    }

    #[tokio::test]
    async fn a_stop_that_cannot_be_saved_is_in_force_and_says_so() {
        let mut fixture = running();
        let surfaces = Surfaces::default();
        assert!(engage(&surfaces, &fixture.state, KillSwitchCause::Shortcut)
            .save_error
            .is_none());
        assert_eq!(surfaces.0.lock().len(), 1);

        std::fs::write(fixture.directory.join("blocked"), "").unwrap();
        fixture.state.settings_file = crate::automation::persist::StateFile::at(Some(
            fixture.directory.join("blocked").join("settings.json"),
        ));
        assert!(turn_on(&fixture.state, None));
        let event = engage(&surfaces, &fixture.state, KillSwitchCause::Shortcut);
        assert!(event.save_error.is_some());
        assert!(fixture.state.gate.kill_switch_engaged());
        assert!(!fixture.state.gate.settings().enabled);
        let sent = surfaces.0.lock();
        // The stop is announced before the disk is tried.
        assert!(sent[1].get("saveError").is_none());
        assert!(sent[2]["saveError"].is_string());
        assert_eq!(sent[1]["epoch"], sent[2]["epoch"]);
    }
}
