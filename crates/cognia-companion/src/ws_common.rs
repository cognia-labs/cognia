//! Shared WebSocket keepalive and close-frame helpers for companion WS planes
//! (`ws_terminal`, `ws_remote_desktop`, `browser_gateway`, and siblings).
//!
//! Standardizes the server-side 25 s Ping / 90 s idle timeout cadence across
//! companion WebSocket handlers so half-open NAT/mobile sockets cannot hang
//! indefinitely. (Note: `ws_browser_companion` intentionally keeps a 20 s
//! application text heartbeat to keep Chrome MV3 service workers alive.)

use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message};
use tokio::time::{Instant, Interval, MissedTickBehavior};

/// Canonical server-to-client WebSocket Ping cadence (matches `ws.rs`,
/// `ws_bridge.rs`, `ws_worker.rs`, and `acp/handler.rs`).
pub const WS_PING_INTERVAL: Duration = Duration::from_secs(25);

/// Canonical idle deadline before closing an unresponsive peer socket.
pub const WS_IDLE_TIMEOUT: Duration = Duration::from_secs(90);

/// Build an Axum WS close message carrying a status code and reason string.
pub fn close_message(code: u16, reason: &'static str) -> Message {
    Message::Close(Some(CloseFrame {
        code,
        reason: reason.into(),
    }))
}

/// Build a policy-violation (`1008`) close message.
pub fn close_policy(reason: &'static str) -> Message {
    close_message(1008, reason)
}

/// Reusable Ping / idle-watchdog state for long-lived WebSocket loops.
pub struct WsHeartbeat {
    interval: Interval,
    last_activity: Instant,
    idle_timeout: Duration,
}

impl WsHeartbeat {
    pub fn canonical() -> Self {
        Self::new(WS_PING_INTERVAL, WS_IDLE_TIMEOUT)
    }

    pub fn new(ping_interval: Duration, idle_timeout: Duration) -> Self {
        let now = Instant::now();
        let mut interval = tokio::time::interval_at(now + ping_interval, ping_interval);
        interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
        Self {
            interval,
            last_activity: now,
            idle_timeout,
        }
    }

    /// Record inbound peer traffic (any frame or Pong) to reset the idle clock.
    pub fn note_activity(&mut self) {
        self.last_activity = Instant::now();
    }

    /// Wait for the next heartbeat tick. Returns `Err(())` if the peer exceeded
    /// `idle_timeout` without activity; otherwise returns `Ok(Message::Ping(...))`.
    pub async fn next_tick(&mut self) -> Result<Message, ()> {
        self.interval.tick().await;
        if self.last_activity.elapsed() >= self.idle_timeout {
            return Err(());
        }
        Ok(Message::Ping(Vec::new().into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn ws_heartbeat_pings_while_active_and_expires_when_idle() {
        let mut hb = WsHeartbeat::new(Duration::from_millis(10), Duration::from_millis(35));
        assert!(matches!(hb.next_tick().await, Ok(Message::Ping(_))));
        hb.note_activity();
        assert!(matches!(hb.next_tick().await, Ok(Message::Ping(_))));
        // Sleep past idle_timeout without calling note_activity
        tokio::time::sleep(Duration::from_millis(45)).await;
        assert!(hb.next_tick().await.is_err());
    }

    #[test]
    fn close_policy_uses_code_1008() {
        match close_policy("browser_origin_removed") {
            Message::Close(Some(frame)) => {
                assert_eq!(frame.code, 1008);
                assert_eq!(frame.reason.as_str(), "browser_origin_removed");
            }
            other => panic!("expected close frame, got {other:?}"),
        }
    }
}
