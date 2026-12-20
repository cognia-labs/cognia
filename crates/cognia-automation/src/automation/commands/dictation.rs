//! Physical shortcut to one-shot, user-confirmed dictation delivery. An event
//! alone grants nothing. AX handles never leave their originating thread.
use std::collections::VecDeque;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tokio::sync::oneshot;

use super::AutomationState;
#[cfg(any(target_os = "macos", test))]
use crate::automation::execution::ExecutionControl;

type Insertion = (String, oneshot::Sender<bool>);
type Destination = (Target, mpsc::Sender<Insertion>);
type Pending = (Instant, oneshot::Receiver<Destination>);

const MAX_PRESSES: usize = 8;
const FRESHNESS: Duration = Duration::from_secs(5);
static PENDING: Mutex<VecDeque<Pending>> = Mutex::new(VecDeque::new());
static ACTIVE: Mutex<Option<(String, mpsc::Sender<Insertion>)>> = Mutex::new(None);

#[derive(serde::Serialize)]
pub struct Activation {
    target: Option<Target>,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Target {
    token: String,
    app: String,
    bundle_id: String,
    expires_at_ms: i64,
    #[cfg(any(target_os = "macos", test))]
    #[serde(skip)]
    deadline: Instant,
}

#[cfg(any(target_os = "macos", test))]
impl Target {
    fn new(app: &str, bundle_id: &str) -> Self {
        // One deadline for preparation, recording, recognition and review.
        // Repeated shortcut presses never renew the insertion capability.
        const LIFETIME: Duration = Duration::from_secs(30 * 60);
        Self {
            token: uuid::Uuid::new_v4().to_string(),
            app: app.to_owned(),
            bundle_id: bundle_id.to_owned(),
            expires_at_ms: super::now_ms() + LIFETIME.as_millis() as i64,
            deadline: Instant::now() + LIFETIME,
        }
    }

    fn live(&self) -> bool {
        // The wall clock covers machine sleep. The monotonic limit also
        // bounds the session if the system clock is set backwards.
        Instant::now() < self.deadline && super::now_ms() < self.expires_at_ms
    }
}

// Never overwrite an earlier unclaimed start with its stop keypress. If
// the renderer stalls, preserve the first target and bound waiting AX workers.
fn queue_press<T>(pending: &mut VecDeque<(Instant, T)>, value: T) -> bool {
    pending.retain(|(at, _)| at.elapsed() <= FRESHNESS);
    if pending.len() >= MAX_PRESSES {
        return false;
    }
    pending.push_back((Instant::now(), value));
    true
}

fn take_fresh<T>(pending: &mut VecDeque<(Instant, T)>) -> Option<T> {
    while let Some((pressed, value)) = pending.pop_front() {
        if pressed.elapsed() <= FRESHNESS {
            return Some(value);
        }
    }
    None
}

// An editable draft can outlive an admission deadline. Take a fresh
// admission on confirmation, but never cross an engine stop or reset.
#[cfg(any(target_os = "macos", test))]
fn with_delivery(control: &ExecutionControl, epoch: u64, insert: impl FnOnce() -> bool) -> bool {
    let Ok(admission) = control.admit(None, None, false) else {
        return false;
    };
    if control.pending_run_epoch() != Some(epoch) {
        return false;
    }
    let Ok(_delivery) = admission.enter_delivery() else {
        return false;
    };
    admission.check_input().is_ok() && insert() && admission.check().is_ok()
}

fn take_target<T>(active: &mut Option<(String, T)>, token: &str) -> Option<T> {
    if active.as_ref()?.0 != token {
        return None;
    }
    active.take().map(|(_, value)| value)
}

fn insertable(text: &str) -> bool {
    text.len() <= 100_000 && !text.trim().is_empty() && !text.contains('\0')
}

/// Called only from the native shortcut registry. Capture starts before any
/// renderer can activate Cognia. Unsupported hosts get a copy-only session.
pub fn shortcut_pressed(state: Option<&AutomationState>) {
    let (ready, capture) = oneshot::channel::<Destination>();
    if !queue_press(&mut PENDING.lock(), capture) {
        return;
    }
    #[cfg(target_os = "macos")]
    {
        use crate::automation::platform::ax::dictation::Caret;
        let Some(state) = state else { return };
        let control = state.handle.execution_control();
        let Some(epoch) = control.pending_run_epoch() else {
            return;
        };
        let gate = state.gate.clone();
        let Some(pid) = Caret::foreground(&gate) else {
            return;
        };
        let _ = std::thread::Builder::new()
            .name("dictation-target".into())
            .spawn(move || {
                let Some(caret) = Caret::capture(pid, &gate) else {
                    return;
                };
                let target = Target::new(caret.app_name(), caret.bundle_id());
                let (send, receive) = mpsc::channel();
                if ready.send((target.clone(), send)).is_err() {
                    return;
                }
                let remaining = target.deadline.saturating_duration_since(Instant::now());
                if let Ok((text, result)) = receive.recv_timeout(remaining) {
                    let inserted = with_delivery(&control, epoch, || {
                        caret.insert(&text, &gate, || target.live())
                    });
                    let _ = result.send(inserted);
                } else {
                    // Only release this capture. Another session may already
                    // have replaced it while the renderer was suspended.
                    let _ = take_target(&mut ACTIVE.lock(), &target.token);
                }
            });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (state, ready);
}

#[tauri::command]
pub async fn dictation_take_shortcut(
    window: tauri::WebviewWindow,
    capture: bool,
) -> Option<Activation> {
    if window.label() != "main" {
        return None;
    }
    let pending = take_fresh(&mut PENDING.lock())?;
    // Repeated presses toggle only. Never replace a target mid-draft.
    if !capture {
        return Some(Activation { target: None });
    }
    ACTIVE.lock().take();
    let destination = tokio::time::timeout(Duration::from_millis(750), pending)
        .await
        .ok()
        .and_then(Result::ok);
    let target = destination.map(|(target, send)| {
        *ACTIVE.lock() = Some((target.token.clone(), send));
        target
    });
    Some(Activation { target })
}

/// A missing text means dismissal. A failed attempt also consumes the target:
/// retrying a write of uncertain outcome could duplicate the transcript.
#[tauri::command]
pub async fn dictation_finish(
    window: tauri::WebviewWindow,
    token: String,
    text: Option<String>,
) -> bool {
    if window.label() != "main" {
        return false;
    }
    let Some(send) = take_target(&mut ACTIVE.lock(), &token) else {
        return false;
    };
    deliver(send, text, window.is_focused().unwrap_or(false)).await
}

async fn deliver(send: mpsc::Sender<Insertion>, text: Option<String>, focused: bool) -> bool {
    let Some(text) = text.filter(|value| focused && insertable(value)) else {
        return false;
    };
    let (reply, result) = oneshot::channel();
    send.send((text, reply)).is_ok() && result.await.unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_target_covers_prepare_record_recognize_format_and_review_but_expires() {
        let mut target = Target::new("TextEdit", "com.apple.TextEdit");
        // Five minutes each for warm-up, recording, a pending preview and
        // final recognition. Leave time for formatting and user editing.
        let used = Duration::from_secs(4 * 300 + 15 + 120);
        target.deadline -= used;
        target.expires_at_ms -= used.as_millis() as i64;
        assert!(target.live());
        let mut expired = target.clone();
        expired.deadline = Instant::now();
        assert!(!expired.live());
        target.expires_at_ms = super::super::now_ms();
        assert!(!target.live());
    }

    #[test]
    fn reports_only_local_identity_token_and_absolute_expiry_to_the_main_window() {
        let target = Target::new("TextEdit", "com.apple.TextEdit");
        assert_eq!(
            serde_json::to_value(&target).unwrap(),
            serde_json::json!({
                "app": "TextEdit", "bundleId": "com.apple.TextEdit",
                "token": target.token, "expiresAtMs": target.expires_at_ms,
            })
        );
    }

    #[test]
    fn claims_only_a_recent_real_shortcut_once() {
        let mut pending = VecDeque::from([(Instant::now(), 42)]);
        assert_eq!(take_fresh(&mut pending), Some(42));
        assert_eq!(take_fresh(&mut pending), None);
        let mut stale = VecDeque::from([(Instant::now() - Duration::from_secs(6), 7)]);
        assert_eq!(take_fresh(&mut stale), None);
        assert!(stale.is_empty());
    }

    #[test]
    fn queued_presses_preserve_the_first_target_and_stop_signal() {
        let mut pending = VecDeque::from([(Instant::now() - Duration::from_secs(6), 99)]);
        for value in 0..MAX_PRESSES + 2 {
            queue_press(&mut pending, value);
        }
        assert_eq!(pending.len(), MAX_PRESSES);
        assert_eq!(take_fresh(&mut pending), Some(0));
        assert_eq!(take_fresh(&mut pending), Some(1));
    }

    #[test]
    fn a_stop_and_resume_revokes_an_earlier_caret() {
        let control = ExecutionControl::with_enabled(true);
        let epoch = control.pending_run_epoch().unwrap();
        control.stop();
        control.resume();
        assert!(!with_delivery(&control, epoch, || panic!("stale target")));
        let fresh = control.pending_run_epoch().unwrap();
        assert!(with_delivery(&control, fresh, || true));
    }

    #[test]
    fn stopping_during_delivery_revokes_input_before_settlement() {
        let control = ExecutionControl::with_enabled(true);
        let epoch = control.pending_run_epoch().unwrap();
        assert!(!with_delivery(&control, epoch, || {
            assert!(crate::automation::execution::checkpoint().is_ok());
            control.stop();
            assert!(!control.settled(None));
            assert!(crate::automation::execution::checkpoint().is_err());
            true
        }));
        assert!(control.settled(None));
    }

    #[test]
    fn cancel_or_insert_consumes_only_the_original_target() {
        let mut active = Some(("first".into(), 42));
        assert_eq!(take_target(&mut active, "stale"), None);
        assert_eq!(take_target(&mut active, "first"), Some(42));
        assert_eq!(take_target(&mut active, "first"), None);
    }

    #[tokio::test]
    async fn dismissal_lost_focus_or_expiry_cannot_reach_the_writer() {
        for (text, focused) in [(None, true), (Some("draft".to_owned()), false)] {
            let (send, receive) = mpsc::channel();
            assert!(!deliver(send, text, focused).await);
            assert!(receive.try_recv().is_err());
        }
        let (send, receive) = mpsc::channel();
        drop(receive);
        assert!(!deliver(send, Some("draft".to_owned()), true).await);
    }

    #[tokio::test]
    async fn returns_the_verified_writers_result_without_replaying() {
        for inserted in [false, true] {
            let (send, receive) = mpsc::channel::<Insertion>();
            let writer = std::thread::spawn(move || {
                let (text, reply) = receive.recv_timeout(Duration::from_secs(2)).unwrap();
                assert_eq!(text, "edited");
                reply.send(inserted).unwrap();
            });
            assert_eq!(
                deliver(send, Some("edited".to_owned()), true).await,
                inserted
            );
            writer.join().unwrap();
        }
    }

    #[test]
    fn rejects_blank_nul_and_oversized_text() {
        assert!(!insertable(" \n"));
        assert!(!insertable("x\0y"));
        assert!(!insertable(&"x".repeat(100_001)));
        assert!(insertable("中文\nEnglish"));
    }
}
