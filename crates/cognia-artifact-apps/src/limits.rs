//! Every bound the native side of Artifact Apps enforces (plan decision D7,
//! plan §7 "内测预算与观测"). They are constants on purpose: a change is a
//! product decision, and the tests below pin each one so it cannot drift by
//! accident. The storage bounds mirror `STORAGE_LIMITS` in
//! `lib/artifacts/runtime/storage-protocol.ts`, the frame protocol the
//! bridge relays; Rust checks them again because the app window is untrusted.

use std::time::Duration;

/// App windows open at once on this device (D7).
pub const MAX_APP_WINDOWS: usize = 4;

/// Active installs one account may have on this device (D7). Counted from
/// the entry receipts, so it holds across restarts.
pub const MAX_INSTALLS_PER_ACCOUNT: usize = 20;

/// Distinct installs the launch queue holds while it waits for an unlocked
/// account and the main window's answer (D7).
pub const LAUNCH_QUEUE_CAPACITY: usize = 16;

/// How long a queued launch waits before it expires (D7). The person opens
/// the entry again after that.
pub const LAUNCH_QUEUE_TTL: Duration = Duration::from_secs(120);

/// From the main window's approval to the shell's first `shell_ready`
/// (plan §7: a launch enters its error state after 10 s). A lease still
/// opening after this ends and its hidden window is closed.
pub const LAUNCH_HANDSHAKE_DEADLINE: Duration = Duration::from_secs(10);

/// How long one storage request waits for the main window (D7,
/// `STORAGE_LIMITS.timeoutMs`).
pub const BRIDGE_DEADLINE: Duration = Duration::from_secs(5);

/// Storage requests one app window may have outstanding
/// (`STORAGE_LIMITS.maxInFlight`).
pub const BRIDGE_MAX_IN_FLIGHT: usize = 8;

/// Recent request ids one lease remembers for de-duplication
/// (`STORAGE_LIMITS.ledgerSize`).
pub const BRIDGE_LEDGER_SIZE: usize = 128;

/// Longest storage request id (`STORAGE_LIMITS.requestIdLength`).
pub const REQUEST_ID_MAX_LEN: usize = 64;

/// Longest storage key, in UTF-8 bytes (`STORAGE_LIMITS.keyBytes`).
pub const STORAGE_KEY_MAX_BYTES: usize = 128;

/// Largest JSON-encoded storage value, in UTF-8 bytes
/// (`STORAGE_LIMITS.valueBytes`).
pub const STORAGE_VALUE_MAX_BYTES: usize = 64 * 1024;

/// Deepest nesting of one storage value (`STORAGE_LIMITS.maxDepth`).
pub const STORAGE_MAX_DEPTH: usize = 32;

/// Largest launch bootstrap the main window may hand over, JSON-encoded: a
/// publication (at most 1 MiB of content) plus the app's data (at most
/// 1 MiB), with room for JSON escaping. It is held in memory until the shell
/// takes it, once.
pub const BOOTSTRAP_MAX_BYTES: usize = 4 * 1024 * 1024;

/// Longest publication id the main window may name.
pub const PUBLICATION_ID_MAX_LEN: usize = 128;

/// Longest refusal code the main window may report for a launch.
pub const REFUSAL_CODE_MAX_LEN: usize = 64;

/// Longest account session generation accepted from the host.
pub const SESSION_GENERATION_MAX_LEN: usize = 128;

/// Largest entry icon accepted over IPC, after base64 decoding. The host
/// renders tiles at 1024×1024 (`lib/artifact-app/icon.ts`); the entry crate
/// applies its own, larger ceiling to the PNG itself.
pub const ICON_PNG_MAX_BYTES: usize = 8 * 1024 * 1024;

/// Longest text of one line of the launcher's no-host alert.
pub const ALERT_TEXT_MAX_BYTES: usize = 1024;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decision_d7_limits_are_pinned() {
        assert_eq!(MAX_APP_WINDOWS, 4);
        assert_eq!(MAX_INSTALLS_PER_ACCOUNT, 20);
        assert_eq!(LAUNCH_QUEUE_CAPACITY, 16);
        assert_eq!(LAUNCH_QUEUE_TTL, Duration::from_secs(2 * 60));
        assert_eq!(BRIDGE_DEADLINE, Duration::from_secs(5));
        assert_eq!(LAUNCH_HANDSHAKE_DEADLINE, Duration::from_secs(10));
    }

    #[test]
    fn storage_bounds_match_the_frame_protocol() {
        // lib/artifacts/runtime/storage-protocol.ts STORAGE_LIMITS.
        let protocol = include_str!("../../../lib/artifacts/runtime/storage-protocol.ts");
        for (field, value) in [
            ("valueBytes", "64 * 1024"),
            ("keyBytes", "128"),
            ("maxDepth", "32"),
            ("maxInFlight", "8"),
            ("timeoutMs", "5000"),
            ("ledgerSize", "128"),
            ("requestIdLength", "64"),
        ] {
            assert!(
                protocol.contains(&format!("{field}: {value},")),
                "STORAGE_LIMITS.{field} is no longer {value}"
            );
        }
        assert_eq!(STORAGE_VALUE_MAX_BYTES, 64 * 1024);
        assert_eq!(STORAGE_KEY_MAX_BYTES, 128);
        assert_eq!(STORAGE_MAX_DEPTH, 32);
        assert_eq!(BRIDGE_MAX_IN_FLIGHT, 8);
        assert_eq!(BRIDGE_DEADLINE.as_millis(), 5000);
        assert_eq!(BRIDGE_LEDGER_SIZE, 128);
        assert_eq!(REQUEST_ID_MAX_LEN, 64);
    }

    #[test]
    fn the_bootstrap_holds_a_full_publication_and_full_data() {
        let mib = 1024 * 1024;
        assert!(BOOTSTRAP_MAX_BYTES >= 2 * mib);
        assert!(ICON_PNG_MAX_BYTES >= 4 * mib, "a 1024×1024 RGBA PNG fits");
    }
}
