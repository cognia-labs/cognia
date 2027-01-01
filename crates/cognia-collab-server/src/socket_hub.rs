//! The broadcast half of every live stream on this server (ADR-0206).
//!
//! Shared chat, Canvas and the workspace feed each send frames to everybody
//! connected to one key (a session, a document, an organisation). [`Channels`]
//! hands out one `tokio::broadcast` sender per key. It reaches the sockets of
//! this process; [`crate::peers`] carries a frame to the other servers, and
//! the tickets that open a stream are in [`crate::stream_tickets`].

use std::collections::HashMap;
use std::hash::Hash;

use parking_lot::RwLock;
use tokio::sync::broadcast;

/// One broadcast sender per key, created on first use.
pub struct Channels<K, F> {
    capacity: usize,
    senders: RwLock<HashMap<K, broadcast::Sender<F>>>,
}

impl<K: Eq + Hash + Clone, F: Clone> Channels<K, F> {
    /// `capacity` is each channel's backlog. A receiver that falls further
    /// behind sees `RecvError::Lagged` and must resynchronise.
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity,
            senders: RwLock::new(HashMap::new()),
        }
    }

    pub fn subscribe(&self, key: &K) -> broadcast::Receiver<F> {
        // Subscribe before releasing the map lock so pruning cannot detach it.
        self.senders
            .write()
            .entry(key.clone())
            .or_insert_with(|| broadcast::channel(self.capacity).0)
            .subscribe()
    }

    /// Send to whoever is listening on `key`. Returns how many receivers got
    /// it; zero is not an error, since nobody may be connected.
    pub fn publish(&self, key: &K, frame: F) -> usize {
        let sender = self.senders.read().get(key).cloned();
        match sender {
            Some(sender) => sender.send(frame).unwrap_or(0),
            None => 0,
        }
    }

    pub fn has_subscribers(&self, key: &K) -> bool {
        self.senders
            .read()
            .get(key)
            .is_some_and(|sender| sender.receiver_count() > 0)
    }

    /// End every stream on `key`. Its readers see the channel closed once they
    /// have drained it, and recover as they do after falling behind.
    pub fn close(&self, key: &K) {
        self.senders.write().remove(key);
    }

    /// End every stream, for when frames may have been missed on any of them.
    pub fn close_all(&self) {
        self.senders.write().clear();
    }

    /// Forget channels nobody listens on, so keys that come and go (sessions,
    /// documents) do not accumulate senders forever.
    pub fn prune_idle(&self) {
        self.senders
            .write()
            .retain(|_, sender| sender.receiver_count() > 0);
    }

    pub fn len(&self) -> usize {
        self.senders.read().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subscriber_checks_do_not_create_channels() {
        let channels = Channels::<String, String>::new(2);
        let key = "session".to_owned();
        assert!(!channels.has_subscribers(&key));
        assert!(channels.is_empty());
        let receiver = channels.subscribe(&key);
        assert!(channels.has_subscribers(&key));
        channels.prune_idle();
        assert_eq!(channels.len(), 1);
        drop(receiver);
        assert!(!channels.has_subscribers(&key));
        channels.prune_idle();
        assert!(channels.is_empty());
    }

    #[tokio::test]
    async fn channels_fan_out_per_key() {
        let channels: Channels<String, u32> = Channels::new(8);
        let mut a = channels.subscribe(&"a".to_owned());
        let mut b = channels.subscribe(&"b".to_owned());
        assert_eq!(channels.publish(&"a".to_owned(), 1), 1);
        assert_eq!(a.recv().await.unwrap(), 1);
        assert!(b.try_recv().is_err(), "another key hears nothing");
    }

    #[test]
    fn publishing_to_a_key_nobody_opened_is_a_no_op() {
        let channels: Channels<String, u32> = Channels::new(8);
        assert_eq!(channels.publish(&"nobody".to_owned(), 1), 0);
        assert!(channels.is_empty(), "publishing does not create a channel");
    }

    #[test]
    fn a_receiver_that_falls_behind_is_told_it_lagged() {
        let channels: Channels<String, u32> = Channels::new(2);
        let mut rx = channels.subscribe(&"k".to_owned());
        for frame in 0..5 {
            channels.publish(&"k".to_owned(), frame);
        }
        assert!(matches!(
            rx.try_recv(),
            Err(broadcast::error::TryRecvError::Lagged(_))
        ));
    }

    #[test]
    fn pruning_forgets_channels_without_listeners() {
        let channels: Channels<String, u32> = Channels::new(8);
        let kept = channels.subscribe(&"kept".to_owned());
        drop(channels.subscribe(&"gone".to_owned()));
        channels.prune_idle();
        assert_eq!(channels.len(), 1);
        drop(kept);
    }

    #[tokio::test]
    async fn closing_ends_a_stream_after_what_it_already_holds() {
        let channels: Channels<String, u32> = Channels::new(8);
        let (one, two) = ("one".to_owned(), "two".to_owned());
        let (mut first, mut second) = (channels.subscribe(&one), channels.subscribe(&two));
        channels.publish(&one, 1);
        channels.close(&one);
        assert_eq!(first.recv().await.unwrap(), 1);
        assert!(matches!(first.recv().await, Err(broadcast::error::RecvError::Closed)));
        assert_eq!(channels.publish(&two, 2), 1, "another key stays open");
        channels.close_all();
        assert_eq!(second.recv().await.unwrap(), 2);
        assert!(matches!(second.recv().await, Err(broadcast::error::RecvError::Closed)));
        assert_eq!(channels.publish(&one, 3), 0);
        let mut again = channels.subscribe(&one);
        channels.publish(&one, 4);
        assert_eq!(again.recv().await.unwrap(), 4, "a reader that comes back is served");
    }
}
