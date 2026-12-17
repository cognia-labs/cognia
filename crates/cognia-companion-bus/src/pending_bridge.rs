//! Shared cancel-safe pending request pool for Rust→WebView/Brain request–reply
//! bridges (`SyncBridge`, `DesktopMessagesBridge`, `DesktopWritesBridge`, and
//! `cli_bridge::RendererBridge`).
//!
//! Centralizes:
//! - UUID request correlation and oneshot channel registration,
//! - RAII [`PendingSlot`] cleanup so dropping a request future mid-await
//!   (e.g. caller disconnect, timeout, or emit failure) never leaks an entry
//!   in the pending map,
//! - [`deserialize_present_result`] so explicit JSON `null` results are
//!   preserved as `Some(Value::Null)` instead of being collapsed into `None`.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::Value;
use tokio::sync::oneshot;
use uuid::Uuid;

use super::bridge_transport::BridgeRequestGuard;

type PendingMap<T> = Arc<Mutex<HashMap<String, oneshot::Sender<Result<T, String>>>>>;

/// Deserializes a JSON `result`/`delta` field while preserving an explicit
/// `null` (`{"result": null}`) as `Some(Value::Null)`.
///
/// Ordinary `Option<Value>` collapses explicit `null` into `None`, which makes
/// successful void responses look malformed ("had neither result nor error").
pub fn deserialize_present_result<'de, D>(deserializer: D) -> Result<Option<Value>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Value::deserialize(deserializer).map(Some)
}

/// Shared cancel-safe pending-request map keyed by `request_id`.
pub struct PendingPool<T> {
    pending: PendingMap<T>,
}

impl<T> Default for PendingPool<T> {
    fn default() -> Self {
        Self::new()
    }
}

impl<T> PendingPool<T> {
    pub fn new() -> Self {
        Self {
            pending: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Register a new request and return `(request_id, slot, rx)`.
    ///
    /// Dropping `slot` without calling [`PendingSlot::mark_answered`] removes
    /// the entry from the pending map automatically.
    pub fn register(&self) -> (String, PendingSlot<T>, oneshot::Receiver<Result<T, String>>) {
        let request_id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel::<Result<T, String>>();
        self.pending.lock().insert(request_id.clone(), tx);
        let slot = PendingSlot {
            pending: Arc::clone(&self.pending),
            request_id: request_id.clone(),
            answered: false,
        };
        (request_id, slot, rx)
    }

    /// Resolve a pending request by `request_id`. No-op if already resolved,
    /// timed out, or dropped.
    pub fn resolve(&self, request_id: &str, payload: Result<T, String>) -> bool {
        let sender = self.pending.lock().remove(request_id);
        let Some(sender) = sender else {
            return false;
        };
        let _ = sender.send(payload);
        true
    }

    /// Await a response guarded by both a [`BridgeRequestGuard`] (disconnect
    /// notification) and a timeout. Cancel-safe via `slot`.
    pub async fn await_with_transport(
        mut slot: PendingSlot<T>,
        rx: oneshot::Receiver<Result<T, String>>,
        timeout: Duration,
        mut request_guard: BridgeRequestGuard,
        dropped_msg: &str,
        timeout_prefix: &str,
    ) -> Result<T, String> {
        let outcome = tokio::select! {
            biased;
            _ = request_guard.disconnected() => None,
            outcome = tokio::time::timeout(timeout, rx) => Some(outcome),
        };
        match outcome {
            Some(Ok(Ok(answer))) => {
                slot.mark_answered();
                answer
            }
            Some(Ok(Err(_recv_err))) => Err(dropped_msg.to_string()),
            Some(Err(_)) => Err(format!(
                "{timeout_prefix} timed out after {} ms",
                timeout.as_millis()
            )),
            None => Err("brain bridge disconnected".to_string()),
        }
    }

    /// Await a response guarded by a timeout only (for local Tauri bridges
    /// without a [`BridgeRequestGuard`]). Cancel-safe via `slot`.
    pub async fn await_timeout(
        mut slot: PendingSlot<T>,
        rx: oneshot::Receiver<Result<T, String>>,
        timeout: Duration,
        dropped_msg: &str,
        timeout_prefix: &str,
    ) -> Result<T, String> {
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(answer)) => {
                slot.mark_answered();
                answer
            }
            Ok(Err(_recv_err)) => Err(dropped_msg.to_string()),
            Err(_) => Err(format!(
                "{timeout_prefix} timed out after {} ms",
                timeout.as_millis()
            )),
        }
    }

    /// Number of currently pending requests.
    pub fn len(&self) -> usize {
        self.pending.lock().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn insert_for_test(&self, request_id: String, tx: oneshot::Sender<Result<T, String>>) {
        self.pending.lock().insert(request_id, tx);
    }
}

/// RAII claim on a [`PendingPool`] entry. Removes `request_id` on drop unless
/// [`PendingSlot::mark_answered`] was called after receiving the response.
pub struct PendingSlot<T> {
    pending: PendingMap<T>,
    request_id: String,
    answered: bool,
}

impl<T> PendingSlot<T> {
    pub fn mark_answered(&mut self) {
        self.answered = true;
    }
}

impl<T> Drop for PendingSlot<T> {
    fn drop(&mut self) {
        if !self.answered {
            self.pending.lock().remove(&self.request_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[derive(Deserialize)]
    struct WireResp {
        #[serde(default, deserialize_with = "deserialize_present_result")]
        result: Option<Value>,
        error: Option<String>,
    }

    #[test]
    fn deserialize_present_result_preserves_explicit_null_and_missing_field() {
        let with_null: WireResp = serde_json::from_str(r#"{"result": null}"#).unwrap();
        assert_eq!(with_null.result, Some(Value::Null));
        assert!(with_null.error.is_none());

        let missing: WireResp = serde_json::from_str(r#"{"error": "boom"}"#).unwrap();
        assert_eq!(missing.result, None);
        assert_eq!(missing.error.as_deref(), Some("boom"));
    }

    #[tokio::test]
    async fn dropping_500_inflight_futures_leaks_zero_pending_slots() {
        use std::future::Future;

        let pool: PendingPool<Value> = PendingPool::new();
        for _ in 0..500 {
            let (_id, slot, rx) = pool.register();
            let fut = PendingPool::await_timeout(
                slot,
                rx,
                Duration::from_secs(30),
                "dropped",
                "req",
            );
            // Poll once to ensure the future enters the pending wait, then drop.
            let mut fut = Box::pin(fut);
            let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
            assert!(fut.as_mut().poll(&mut cx).is_pending());
            drop(fut);
        }
        assert_eq!(pool.len(), 0);
    }

    #[tokio::test]
    async fn resolve_delivers_payload_and_clears_slot() {
        let pool: PendingPool<Value> = PendingPool::new();
        let (id, slot, rx) = pool.register();
        assert_eq!(pool.len(), 1);
        assert!(pool.resolve(&id, Ok(json!({ "ok": true }))));
        let val = PendingPool::await_timeout(
            slot,
            rx,
            Duration::from_secs(5),
            "dropped",
            "req",
        )
        .await
        .unwrap();
        assert_eq!(val, json!({ "ok": true }));
        assert_eq!(pool.len(), 0);
    }
}
