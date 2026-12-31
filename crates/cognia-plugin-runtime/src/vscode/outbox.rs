//! Frames that wait until an extension host reads them.
//!
//! A host that is stuck does not read, and its callers go on asking. So the
//! queue has a limit, and a request nobody waits for any more is taken out
//! again: the host would otherwise do the work long after it was given up.

use std::collections::VecDeque;

use parking_lot::Mutex;
use tokio::sync::Notify;

use super::host::SidecarError;

pub(super) const MAX_WAITING_FRAMES: usize = 1024;
pub(super) const MAX_WAITING_BYTES: usize = 32 * 1024 * 1024;

struct Frame {
    /// The id of a request that can be withdrawn.
    request: Option<i64>,
    text: String,
}

#[derive(Default)]
struct Queue {
    frames: VecDeque<Frame>,
    bytes: usize,
    closed: bool,
}

/// One writer takes the frames out in the order they came in.
#[derive(Default)]
pub(super) struct Outbox {
    queue: Mutex<Queue>,
    changed: Notify,
}

impl Outbox {
    pub fn push(&self, request: Option<i64>, text: String) -> Result<(), SidecarError> {
        {
            let mut queue = self.queue.lock();
            if queue.closed {
                return Err(SidecarError::AlreadyExited);
            }
            // One frame alone may be larger than the limit for all of them.
            if !queue.frames.is_empty()
                && (queue.frames.len() >= MAX_WAITING_FRAMES
                    || queue.bytes + text.len() > MAX_WAITING_BYTES)
            {
                return Err(SidecarError::QueueFull);
            }
            queue.bytes += text.len();
            queue.frames.push_back(Frame { request, text });
        }
        self.changed.notify_one();
        Ok(())
    }

    /// Put a frame before all others, also when there is no room.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn push_first(&self, text: String) {
        {
            let mut queue = self.queue.lock();
            if queue.closed {
                return;
            }
            queue.bytes += text.len();
            queue.frames.push_front(Frame {
                request: None,
                text,
            });
        }
        self.changed.notify_one();
    }

    /// Take a request out again. False when the writer already has it.
    pub fn withdraw(&self, request: i64) -> bool {
        let mut queue = self.queue.lock();
        let found = queue
            .frames
            .iter()
            .position(|frame| frame.request == Some(request));
        let Some(frame) = found.and_then(|index| queue.frames.remove(index)) else {
            return false;
        };
        queue.bytes -= frame.text.len();
        true
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.queue.lock().frames.len()
    }

    /// The next frame to write, or `None` once the outbox is closed.
    pub async fn next(&self) -> Option<String> {
        loop {
            {
                let mut queue = self.queue.lock();
                if queue.closed {
                    return None;
                }
                if let Some(frame) = queue.frames.pop_front() {
                    queue.bytes -= frame.text.len();
                    return Some(frame.text);
                }
            }
            self.changed.notified().await;
        }
    }

    /// Nobody reads any more: drop what waits and refuse the rest.
    pub fn close(&self) {
        *self.queue.lock() = Queue {
            closed: true,
            ..Queue::default()
        };
        self.changed.notify_one();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_queue_is_limited_by_count_and_by_bytes() {
        let outbox = Outbox::default();
        for id in 0..MAX_WAITING_FRAMES as i64 {
            outbox.push(Some(id), "{}".into()).unwrap();
        }
        let full = outbox.push(None, "{}".into());
        assert!(matches!(full, Err(SidecarError::QueueFull)), "{full:?}");
        // Room for one more after one was written.
        assert_eq!(outbox.next().await.as_deref(), Some("{}"));
        outbox.push(None, "{}".into()).unwrap();

        let outbox = Outbox::default();
        // Alone, a large frame is let through.
        outbox
            .push(None, "x".repeat(MAX_WAITING_BYTES + 1))
            .unwrap();
        let full = outbox.push(None, "y".into());
        assert!(matches!(full, Err(SidecarError::QueueFull)), "{full:?}");
        outbox.next().await.unwrap();
        outbox.push(None, "y".into()).unwrap();
    }

    #[tokio::test]
    async fn a_withdrawn_request_is_never_written_and_gives_its_room_back() {
        let outbox = Outbox::default();
        outbox.push(Some(1), "a".repeat(MAX_WAITING_BYTES)).unwrap();
        assert!(outbox.push(Some(2), "b".into()).is_err());
        assert!(outbox.withdraw(1));
        assert!(!outbox.withdraw(1));
        outbox.push(Some(2), "b".into()).unwrap();
        outbox.push(Some(3), "c".into()).unwrap();
        assert!(outbox.withdraw(2));
        assert_eq!(outbox.next().await.as_deref(), Some("c"));
        assert!(!outbox.withdraw(3), "the writer has it");
        assert_eq!(outbox.queue.lock().bytes, 0);
    }

    #[tokio::test]
    async fn a_closed_outbox_ends_its_writer_and_refuses_frames() {
        let outbox = std::sync::Arc::new(Outbox::default());
        let writer = tokio::spawn({
            let outbox = std::sync::Arc::clone(&outbox);
            async move { outbox.next().await }
        });
        tokio::task::yield_now().await;
        outbox.close();
        assert_eq!(writer.await.unwrap(), None);
        let refused = outbox.push(None, "late".into());
        assert!(matches!(refused, Err(SidecarError::AlreadyExited)));
        outbox.push_first("late".into());
        assert_eq!(outbox.next().await, None);
    }

    #[tokio::test]
    async fn the_request_to_stop_goes_first() {
        let outbox = Outbox::default();
        for _ in 0..MAX_WAITING_FRAMES {
            outbox.push(None, "{}".into()).unwrap();
        }
        outbox.push_first("stop".into());
        assert_eq!(outbox.next().await.as_deref(), Some("stop"));
    }
}
