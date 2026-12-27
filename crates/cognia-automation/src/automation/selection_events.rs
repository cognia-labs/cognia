//! Process-wide fan-out of desktop text-selection signals.
//!
//! Structurally a sibling of [`super::input_monitor`]'s subscriber hub, and for
//! the same reason: several independent consumers (today the selection toolbar,
//! tomorrow a workflow trigger) must be able to watch selection activity
//! without any of them installing a competing native observer.
//!
//! # This bus carries metadata, never text
//!
//! The platform callbacks that feed it fire on *every keystroke in every text
//! field on the desktop*. Putting selected text on that path would mean the
//! user's typing streamed continuously through a process-wide broadcast channel
//! with several subscribers — a privacy surface with no upside, since a
//! consumer that decides it actually wants the text still has to go and read it
//! at a moment of its own choosing.
//!
//! So a [`SelectionSignal`] says only *that* a selection changed, in which
//! process, and roughly how big it is. The body is read exactly once, later, by
//! whoever decided the signal was worth acting on — through the single gated
//! `read_text_selection` round-trip that already exists. That keeps every
//! character of user text on one auditable path.
//!
//! It is deliberately not [`super::events`]: that module is a single-sink
//! forwarder to the Tauri event bus, whereas this needs fan-out to in-process
//! Rust consumers and must never apply back-pressure to a native callback.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Weak};

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use tokio::sync::mpsc::{self, Receiver, Sender};

/// Why a signal was published.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SelectionSignalKind {
    /// The selected-text range changed within the focused element.
    SelectionChanged,
    /// The focused UI element changed, which implicitly abandons any selection
    /// the previous element held.
    FocusChanged,
}

/// One observation from a native accessibility observer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SelectionSignal {
    pub kind: SelectionSignalKind,
    /// Process that owns the element, when the platform can report it cheaply.
    pub pid: Option<u32>,
    /// Length of the selected range in UTF-16 code units, as the platform
    /// counts it. That is a hint about size, not a character count: an emoji is
    /// two units or more. The limit on what may raise the toolbar applies to
    /// the text once it is read (`exceeds_auto_raise_limit`).
    ///
    /// `0` means the selection emptied — a consumer should treat that as "the
    /// user cleared it", not "nothing happened". `-1` means *unknown*: the
    /// Windows UIA callback has no cheap length, and a macOS application may
    /// fail to answer. Consumers that care about size must re-check after they
    /// read the text.
    pub selected_len: i64,
    pub at_ms: i64,
}

impl SelectionSignal {
    /// Whether this signal reports a selection that has gone away.
    pub fn is_empty_selection(&self) -> bool {
        self.selected_len == 0
    }

    /// Whether the platform could not report a length.
    pub fn has_unknown_length(&self) -> bool {
        self.selected_len < 0
    }
}

/// The length to publish for one observation.
///
/// `range_len` is `None` when the application did not answer: it exposes no
/// range, or it was too busy. After a *selection* change that is an unknown
/// size, because the notification itself says that something is selected or was
/// just cleared, and only the read can tell. Calling it empty would take the
/// toolbar away on every slow answer. After a *focus* change it means that the
/// newly focused control has no selection.
pub fn observed_length(kind: SelectionSignalKind, secure: bool, range_len: Option<i64>) -> i64 {
    if secure {
        // Nothing downstream may be tempted to read this control.
        return 0;
    }
    match (kind, range_len) {
        (_, Some(length)) => length,
        (SelectionSignalKind::SelectionChanged, None) => -1,
        (SelectionSignalKind::FocusChanged, None) => 0,
    }
}

/// The process that holds the keyboard focus, as far as one observer knows.
///
/// Windows reports selection changes for the whole desktop, so a console that
/// scrolls or a document that reloads in the background arrives exactly like
/// the user's own selection. The observer keeps this next to its handlers and
/// asks it before it publishes. macOS needs nothing similar: its observer is
/// registered against the frontmost application only.
#[derive(Debug, Default)]
pub struct FocusedSource(AtomicU32);

impl FocusedSource {
    /// `None` when the focus owner could not be resolved, which admits
    /// everything until the next focus change: losing the user's own selection
    /// is worse than one extra check downstream.
    pub fn note(&self, pid: Option<u32>) {
        self.0.store(pid.unwrap_or(0), Ordering::SeqCst);
    }

    /// Whether a selection change in `pid` can be the user's own.
    pub fn admits(&self, pid: Option<u32>) -> bool {
        let focused = self.0.load(Ordering::SeqCst);
        focused == 0 || pid.is_none_or(|pid| pid == focused)
    }
}

#[derive(Default)]
struct SelectionEventHub {
    subscribers: Mutex<HashMap<u64, Sender<SelectionSignal>>>,
    next_id: AtomicU64,
}

impl SelectionEventHub {
    fn subscribe(self: &Arc<Self>, capacity: usize) -> SelectionSubscription {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel(capacity);
        self.subscribers.lock().insert(id, tx);
        SelectionSubscription {
            id,
            receiver: Some(rx),
            hub: Arc::downgrade(self),
        }
    }

    /// Drop-on-full, never block. The publisher is a native callback running on
    /// an accessibility run loop; making it wait on a slow subscriber would
    /// stall the observer for every application on the desktop.
    fn publish(&self, signal: SelectionSignal) {
        self.subscribers
            .lock()
            .retain(|_, sender| match sender.try_send(signal) {
                Ok(()) | Err(mpsc::error::TrySendError::Full(_)) => true,
                Err(mpsc::error::TrySendError::Closed(_)) => false,
            });
    }

    fn remove(&self, id: u64) {
        self.subscribers.lock().remove(&id);
    }
}

static HUB: Lazy<Arc<SelectionEventHub>> = Lazy::new(Arc::default);

/// Publish a signal to every live subscriber.
///
/// A process-wide static rather than state threaded through `AppHandle`,
/// because the callers are a CFRunLoop callback and a COM event handler —
/// neither has a Tauri handle to reach for. Same shape as [`super::events`].
pub fn publish(signal: SelectionSignal) {
    HUB.publish(signal);
}

/// Watch desktop selection activity until the returned handle is dropped.
pub fn subscribe(capacity: usize) -> SelectionSubscription {
    HUB.subscribe(capacity.max(1))
}

/// How many subscribers are currently listening. Lets a native observer decide
/// whether it is worth staying installed.
pub fn subscriber_count() -> usize {
    HUB.subscribers.lock().len()
}

pub struct SelectionSubscription {
    id: u64,
    receiver: Option<Receiver<SelectionSignal>>,
    hub: Weak<SelectionEventHub>,
}

impl SelectionSubscription {
    pub fn take_receiver(&mut self) -> Receiver<SelectionSignal> {
        self.receiver
            .take()
            .expect("selection subscription receiver already taken")
    }
}

impl Drop for SelectionSubscription {
    fn drop(&mut self) {
        if let Some(hub) = self.hub.upgrade() {
            hub.remove(self.id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signal(len: i64) -> SelectionSignal {
        SelectionSignal {
            kind: SelectionSignalKind::SelectionChanged,
            pid: Some(42),
            selected_len: len,
            at_ms: 7,
        }
    }

    #[tokio::test]
    async fn hub_fans_out_and_drop_unsubscribes() {
        let hub = Arc::new(SelectionEventHub::default());
        let mut first = hub.subscribe(2);
        let mut second = hub.subscribe(2);
        let mut first_rx = first.take_receiver();
        let mut second_rx = second.take_receiver();

        hub.publish(signal(5));
        assert_eq!(first_rx.recv().await, Some(signal(5)));
        assert_eq!(second_rx.recv().await, Some(signal(5)));

        let first_id = first.id;
        drop(first);
        hub.publish(signal(5));
        assert_eq!(second_rx.recv().await, Some(signal(5)));
        assert!(hub.subscribers.lock().get(&first_id).is_none());
    }

    #[tokio::test]
    async fn full_subscriber_does_not_block_other_subscribers() {
        // A native observer callback must never be held up by a consumer that
        // stopped draining; the slow one loses signals instead.
        let hub = Arc::new(SelectionEventHub::default());
        let mut slow = hub.subscribe(1);
        let mut fast = hub.subscribe(2);
        let _slow_rx = slow.take_receiver();
        let mut fast_rx = fast.take_receiver();

        hub.publish(signal(1));
        hub.publish(signal(2));

        assert_eq!(fast_rx.recv().await, Some(signal(1)));
        assert_eq!(fast_rx.recv().await, Some(signal(2)));
    }

    #[test]
    fn a_selection_change_nobody_could_measure_is_unknown_and_not_empty() {
        use SelectionSignalKind::{FocusChanged, SelectionChanged};
        assert_eq!(observed_length(SelectionChanged, false, None), -1);
        assert_eq!(observed_length(FocusChanged, false, None), 0);
        assert_eq!(observed_length(SelectionChanged, false, Some(0)), 0);
        assert_eq!(observed_length(SelectionChanged, false, Some(12)), 12);
        // A password field reports nothing whatever it answered.
        assert_eq!(observed_length(SelectionChanged, true, Some(12)), 0);
        assert_eq!(observed_length(SelectionChanged, true, None), 0);
    }

    #[test]
    fn only_the_focused_process_can_report_the_users_selection() {
        let source = FocusedSource::default();
        // Before the first focus change nothing is known, so nothing is lost.
        assert!(source.admits(Some(7)));
        source.note(Some(42));
        assert!(source.admits(Some(42)));
        assert!(!source.admits(Some(7)));
        assert!(source.admits(None));
        source.note(Some(7));
        assert!(source.admits(Some(7)));
        assert!(!source.admits(Some(42)));
        source.note(None);
        assert!(source.admits(Some(42)));
    }

    #[test]
    fn empty_and_unknown_lengths_are_distinguishable() {
        // `0` is "the user cleared the selection"; `-1` is "this platform
        // cannot tell us". Collapsing them would make Windows dismiss the
        // toolbar on every signal.
        assert!(signal(0).is_empty_selection());
        assert!(!signal(0).has_unknown_length());
        assert!(!signal(-1).is_empty_selection());
        assert!(signal(-1).has_unknown_length());
        assert!(!signal(12).is_empty_selection());
        assert!(!signal(12).has_unknown_length());
    }
}
