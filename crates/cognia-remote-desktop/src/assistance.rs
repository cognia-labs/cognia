//! Multi-user remote desktop assistance: atomic single-controller `controlEpoch`,
//! server-side pre-encode single-window crop, lock-screen stream cut, 6 default-off
//! independent channels, and `/srv/transfer` 8M/32M/256M cumulative transfer caps
//! (ADR-0272 F12 / §7.3 / A16).

use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

/// Control lease ceiling (15s, clamped further by upstream 30s auth lease & 15m assist cap).
pub const MAX_CONTROL_LEASE: Duration = Duration::from_secs(15);
/// Single file transfer limit: 8 MiB (ADR-0272 §7.3).
pub const TRANSFER_SINGLE_FILE_MAX_BYTES: u64 = 8 * 1024 * 1024;
/// Single connection read+write combined transfer limit: 32 MiB.
pub const TRANSFER_PER_CONNECTION_MAX_BYTES: u64 = 32 * 1024 * 1024;
/// Plain-text clipboard transfer limit: 1 MiB.
pub const CLIPBOARD_TEXT_MAX_BYTES: u64 = 1024 * 1024;
/// Cross-reconnect / cross-generation / cross-restart cumulative limit per immutable desktop ID: 256 MiB.
pub const TRANSFER_DESKTOP_CUMULATIVE_MAX_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TicketKind {
    ObserveOnly,
    Controller,
    TransferChannel,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectionScope {
    FullOwnerScreen,
    SingleWindowPreEncodeCrop { window_id: u64 },
    IsolatedAssistanceGuest,
}

/// Six independent assistance channel switches — ALL default OFF in v1 (ADR-0272 §7.3).
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistanceChannelPermissions {
    pub observe: bool,
    pub input: bool,
    pub file_upload: bool,
    pub file_download: bool,
    pub clipboard_write: bool,
    pub clipboard_read: bool,
    /// Protocol-native bypass channels (VNC/RDP clipboard, drives, USB, audio) are always false.
    pub native_protocol_bypass_allowed: bool,
}

/// Active atomic single-controller lease bound to `allocation_generation` and `control_epoch`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActiveControlHolder {
    pub controller_user_id: String,
    pub controller_device_id: String,
    pub control_epoch: u64,
    pub expires_at: Instant,
}

/// Server-side assistance guard enforcing atomic single-controller handover,
/// zero-drop illegal preemption protection, pre-encode crop & lock-screen cut,
/// and independent non-preempting transfer channels.
pub struct AssistanceSessionGuard {
    pub desktop_id: String,
    pub allocation_generation: u64,
    pub owner_user_id: String,
    pub control_epoch: u64,
    pub holder: Option<ActiveControlHolder>,
    pub projection: ProjectionScope,
    pub screen_locked: bool,
    pub frame_cache_generation: u64,
    pub held_keys_cleared_count: u64,
    pub permissions: AssistanceChannelPermissions,
    /// Cumulative bytes transferred across reconnects/restarts for `desktop_id` (NEVER reset!).
    pub cumulative_transfer_bytes: u64,
    pub current_connection_transfer_bytes: u64,
}

impl AssistanceSessionGuard {
    pub fn new(
        desktop_id: impl Into<String>,
        allocation_generation: u64,
        owner_user_id: impl Into<String>,
        projection: ProjectionScope,
    ) -> Self {
        Self {
            desktop_id: desktop_id.into(),
            allocation_generation,
            owner_user_id: owner_user_id.into(),
            control_epoch: 1,
            holder: None,
            projection,
            screen_locked: false,
            frame_cache_generation: 1,
            held_keys_cleared_count: 0,
            permissions: AssistanceChannelPermissions::default(),
            cumulative_transfer_bytes: 0,
            current_connection_transfer_bytes: 0,
        }
    }

    /// Acquire or atomically hand over control.
    /// - Rejects `ObserveOnly` tickets attempting to escalate to control.
    /// - Rejects non-owner input unless on `IsolatedAssistanceGuest` with `input` + `observe` enabled.
    /// - Rejects stale `expected_epoch` (`control_epoch_conflict`) WITHOUT dropping the current holder!
    pub fn acquire_control(
        &mut self,
        user_id: &str,
        device_id: &str,
        ticket_kind: TicketKind,
        expected_epoch: u64,
        upstream_remaining_ttl: Duration,
        now: Instant,
    ) -> Result<u64, &'static str> {
        if ticket_kind != TicketKind::Controller {
            return Err("observe_ticket_cannot_upgrade_to_control");
        }
        if user_id != self.owner_user_id {
            if !self.permissions.observe || !self.permissions.input {
                return Err("assistance_input_not_authorized");
            }
            if self.projection != ProjectionScope::IsolatedAssistanceGuest {
                return Err("assistance_input_requires_isolated_guest");
            }
        }
        if expected_epoch != self.control_epoch {
            // Refused request MUST NOT drop or alter the active controller!
            return Err("control_epoch_conflict");
        }
        let lease_ttl = MAX_CONTROL_LEASE.min(upstream_remaining_ttl);
        if lease_ttl.is_zero() {
            return Err("upstream_auth_lease_expired");
        }
        // Atomic handover: bump epoch, clear held keys / queued input / frame cache
        self.control_epoch = self.control_epoch.saturating_add(1);
        self.held_keys_cleared_count += 1;
        self.frame_cache_generation = self.frame_cache_generation.saturating_add(1);
        self.holder = Some(ActiveControlHolder {
            controller_user_id: user_id.to_string(),
            controller_device_id: device_id.to_string(),
            control_epoch: self.control_epoch,
            expires_at: now + lease_ttl,
        });
        Ok(self.control_epoch)
    }

    /// Server-side frame emission check before encoding/sending any frame to a viewer.
    pub fn check_frame_emission(
        &self,
        expected_generation: u64,
        window_id_observed: Option<u64>,
    ) -> Result<ProjectionScope, &'static str> {
        if expected_generation != self.allocation_generation {
            return Err("stale_allocation_generation_frame_dropped");
        }
        if self.screen_locked {
            return Err("stream_cut_screen_locked");
        }
        if let ProjectionScope::SingleWindowPreEncodeCrop { window_id } = self.projection {
            if window_id_observed != Some(window_id) {
                return Err("window_handle_changed_reauth_required");
            }
        }
        Ok(self.projection)
    }

    /// Lock screen or narrow projection: immediately cuts stream & purges baseline frame cache.
    pub fn on_screen_locked(&mut self) {
        self.screen_locked = true;
        self.frame_cache_generation = self.frame_cache_generation.saturating_add(1);
    }

    /// Reset per-connection transfer counter on reconnect while NEVER resetting cumulative 256 MiB total.
    pub fn on_reconnect(&mut self) {
        self.current_connection_transfer_bytes = 0;
    }

    /// Validate an independent file transfer under `/srv/transfer/<desktop_id>` without touching controller!
    pub fn admit_file_transfer(
        &mut self,
        is_upload: bool,
        relative_path: &Path,
        byte_len: u64,
    ) -> Result<PathBuf, &'static str> {
        if self.permissions.native_protocol_bypass_allowed {
            return Err("native_protocol_bypass_forbidden");
        }
        if is_upload && !self.permissions.file_upload {
            return Err("file_upload_channel_disabled");
        }
        if !is_upload && !self.permissions.file_download {
            return Err("file_download_channel_disabled");
        }
        if relative_path.is_absolute() {
            return Err("transfer_path_escape_forbidden");
        }
        let mut clean = PathBuf::new();
        for c in relative_path.components() {
            match c {
                Component::Normal(seg) => clean.push(seg),
                Component::CurDir => {}
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err("transfer_path_escape_forbidden");
                }
            }
        }
        if byte_len > TRANSFER_SINGLE_FILE_MAX_BYTES {
            return Err("transfer_exceeds_8mib_single_file_limit");
        }
        if self
            .current_connection_transfer_bytes
            .saturating_add(byte_len)
            > TRANSFER_PER_CONNECTION_MAX_BYTES
        {
            return Err("transfer_exceeds_32mib_connection_limit");
        }
        if self.cumulative_transfer_bytes.saturating_add(byte_len)
            > TRANSFER_DESKTOP_CUMULATIVE_MAX_BYTES
        {
            return Err("transfer_exceeds_256mib_desktop_cumulative_limit");
        }
        self.current_connection_transfer_bytes += byte_len;
        self.cumulative_transfer_bytes += byte_len;
        Ok(PathBuf::from("/srv/transfer").join(&self.desktop_id).join(clean))
    }

    /// Validate plain-text directional clipboard transfer (<= 1 MiB, counts toward 256 MiB cumulative cap).
    pub fn admit_clipboard_text(
        &mut self,
        is_write: bool,
        byte_len: u64,
    ) -> Result<(), &'static str> {
        if is_write && !self.permissions.clipboard_write {
            return Err("clipboard_write_channel_disabled");
        }
        if !is_write && !self.permissions.clipboard_read {
            return Err("clipboard_read_channel_disabled");
        }
        if byte_len > CLIPBOARD_TEXT_MAX_BYTES {
            return Err("clipboard_exceeds_1mib_plain_text_limit");
        }
        if self.cumulative_transfer_bytes.saturating_add(byte_len)
            > TRANSFER_DESKTOP_CUMULATIVE_MAX_BYTES
        {
            return Err("transfer_exceeds_256mib_desktop_cumulative_limit");
        }
        self.cumulative_transfer_bytes += byte_len;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_control_epoch_rejects_observe_upgrade_and_illegal_preempt_without_dropping_owner() {
        let t0 = Instant::now();
        let mut guard = AssistanceSessionGuard::new(
            "alloc_9f2a",
            3,
            "usr_a",
            ProjectionScope::SingleWindowPreEncodeCrop { window_id: 42 },
        );
        // Owner acquires control (epoch 1 -> 2)
        let ep = guard
            .acquire_control("usr_a", "dev_a", TicketKind::Controller, 1, Duration::from_secs(30), t0)
            .unwrap();
        assert_eq!(ep, 2);

        // Viewer B trying to escalate observe ticket is rejected, owner A stays controller
        assert_eq!(
            guard.acquire_control("usr_b", "dev_b", TicketKind::ObserveOnly, 2, Duration::from_secs(30), t0),
            Err("observe_ticket_cannot_upgrade_to_control")
        );
        // Stale epoch attempt is rejected with control_epoch_conflict, owner A stays undisturbed
        assert_eq!(
            guard.acquire_control("usr_a", "dev_a2", TicketKind::Controller, 1, Duration::from_secs(30), t0),
            Err("control_epoch_conflict")
        );
        assert_eq!(guard.holder.as_ref().unwrap().controller_user_id, "usr_a");
        assert_eq!(guard.holder.as_ref().unwrap().control_epoch, 2);

        // Window handle change & lock screen cut frame stream and bump frame cache generation
        assert_eq!(guard.check_frame_emission(3, Some(42)), Ok(ProjectionScope::SingleWindowPreEncodeCrop { window_id: 42 }));
        assert_eq!(guard.check_frame_emission(3, Some(99)), Err("window_handle_changed_reauth_required"));
        let prev_cache = guard.frame_cache_generation;
        guard.on_screen_locked();
        assert!(guard.frame_cache_generation > prev_cache);
        assert_eq!(guard.check_frame_emission(3, Some(42)), Err("stream_cut_screen_locked"));
    }

    #[test]
    fn transfer_channel_enforces_default_off_path_confinement_and_8m_32m_256m_across_reconnects() {
        let mut guard = AssistanceSessionGuard::new(
            "alloc_9f2a",
            3,
            "usr_a",
            ProjectionScope::IsolatedAssistanceGuest,
        );
        // All 6 channels default OFF
        assert_eq!(
            guard.admit_file_transfer(true, Path::new("report.txt"), 1024),
            Err("file_upload_channel_disabled")
        );
        guard.permissions.file_upload = true;

        // Path traversal rejected
        assert_eq!(
            guard.admit_file_transfer(true, Path::new("../../etc/passwd"), 100),
            Err("transfer_path_escape_forbidden")
        );
        // > 8 MiB single file rejected
        assert_eq!(
            guard.admit_file_transfer(true, Path::new("big.bin"), TRANSFER_SINGLE_FILE_MAX_BYTES + 1),
            Err("transfer_exceeds_8mib_single_file_limit")
        );

        // 4 × 8 MiB = 32 MiB hits single-connection cap
        for i in 0..4 {
            let p = guard
                .admit_file_transfer(true, Path::new(&format!("f{i}.bin")), TRANSFER_SINGLE_FILE_MAX_BYTES)
                .unwrap();
            assert!(p.starts_with("/srv/transfer/alloc_9f2a"));
        }
        assert_eq!(
            guard.admit_file_transfer(true, Path::new("f4.bin"), 1),
            Err("transfer_exceeds_32mib_connection_limit")
        );

        // Reconnect resets per-connection counter, NEVER resets 256 MiB desktop cumulative cap!
        for conn in 1..8 {
            guard.on_reconnect();
            for j in 0..4 {
                guard
                    .admit_file_transfer(true, Path::new(&format!("c{conn}_{j}.bin")), TRANSFER_SINGLE_FILE_MAX_BYTES)
                    .unwrap();
            }
        }
        assert_eq!(guard.cumulative_transfer_bytes, TRANSFER_DESKTOP_CUMULATIVE_MAX_BYTES);
        guard.on_reconnect();
        assert_eq!(
            guard.admit_file_transfer(true, Path::new("overflow.bin"), 1),
            Err("transfer_exceeds_256mib_desktop_cumulative_limit")
        );
    }
}
