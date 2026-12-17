//! A local-only prompt. Neither the normal renderer event nor the companion
//! broker sees a request ID that could approve one of these operations.

use super::{oneshot, ConsentPrompt, Duration, Mutex};
use crate::automation::execution::Admission;
use std::ffi::{c_char, CString};
use std::sync::atomic::{AtomicU64, Ordering};

unsafe extern "C" {
    fn cognia_ax_consent_chinese() -> bool;
    fn cognia_ax_consent_show(
        id: u64,
        process_name: *const c_char,
        detail: *const c_char,
        reply: extern "C" fn(u64, bool),
    );
    fn cognia_ax_consent_close(id: u64);
}

pub(crate) fn chinese() -> bool {
    // SAFETY: This only reads the preferred language list.
    unsafe { cognia_ax_consent_chinese() }
}

// A single panel. A second caller cannot replace one being reviewed.
static PENDING: Mutex<Option<(u64, oneshot::Sender<bool>)>> = Mutex::new(None);
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

extern "C" fn decide(id: u64, allow: bool) {
    let mut slot = PENDING.lock();
    if slot.as_ref().is_some_and(|(pending, _)| *pending == id) {
        if let Some((_, tx)) = slot.take() {
            let _ = tx.send(allow);
        }
    }
}

struct Pending(u64);

impl Drop for Pending {
    fn drop(&mut self) {
        decide(self.0, false);
        // SAFETY: Enqueue an idempotent close for this request only.
        unsafe { cognia_ax_consent_close(self.0) }
    }
}

pub(crate) async fn approve(prompt: &ConsentPrompt, budget_ms: u64, admission: Admission) -> bool {
    let (Some(name), Some(detail)) = (&prompt.process_name, &prompt.command_detail) else {
        return false;
    };
    let (Ok(name), Ok(detail)) = (CString::new(name.as_str()), CString::new(detail.as_str()))
    else {
        return false;
    };
    let (tx, mut rx) = oneshot::channel();
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    {
        let mut slot = PENDING.lock();
        if slot.is_some() || admission.check().is_err() {
            return false;
        }
        *slot = Some((id, tx));
    }
    let _pending = Pending(id);
    // SAFETY: Both valid C strings are copied before returning, and the reply
    // callback is static. Main-thread AppKit work is scheduled on its own queue.
    unsafe { cognia_ax_consent_show(id, name.as_ptr(), detail.as_ptr(), decide) };
    // Leave room in the original 60 s admission for execution and readback.
    let deadline = tokio::time::sleep(Duration::from_millis(budget_ms.min(25_000)));
    tokio::pin!(deadline);
    loop {
        tokio::select! {
            biased;
            _ = &mut deadline => return false,
            result = &mut rx => return result.unwrap_or(false) && admission.check().is_ok(),
            _ = tokio::time::sleep(Duration::from_millis(100)) => {
                if admission.check().is_err() {
                    return false;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_window_stale_button_cannot_approve_another_prompt() {
        let (tx, mut rx) = oneshot::channel();
        *PENDING.lock() = Some((42, tx));
        decide(41, true);
        assert!(matches!(
            rx.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        decide(42, false);
        assert_eq!(rx.try_recv(), Ok(false));
        decide(42, true);
        assert!(PENDING.lock().is_none());
    }
}
