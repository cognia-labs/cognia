//! Bounded run authorization leases, versioned one-use permits, stream-gap
//! admission freezing, and three-way service identity separation
//! (ADR-0272 §3.3–§3.4, F06/F07/S01, Q1).

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

/// Q1 approved maximum run authorization lease (30 seconds).
pub const MAX_RUN_AUTH_LEASE: Duration = Duration::from_secs(30);
/// Q1 approved lease renewal cadence (10 seconds).
pub const RUN_AUTH_RENEW_INTERVAL: Duration = Duration::from_secs(10);
/// Q1 approved maximum assistance session duration (15 minutes).
pub const MAX_ASSISTANCE_SESSION: Duration = Duration::from_secs(900);
/// Conservative clock/RTT skew deduction applied to cross-host remaining TTLs.
pub const DEFAULT_SKEW_SAFETY_MARGIN: Duration = Duration::from_millis(500);

/// Three strictly separated service identities (ADR-0272 §3.3).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceIdentityKind {
    /// Internal platform control service JWT: narrow audience/verbs, never for member proxy or bots.
    InternalPlatformService,
    /// Single-org, single-Host credential presenting verified actor binding.
    SingleOrgHost,
    /// Team bot / scheduled automation service principal: bounded ceilings, never internal JWT.
    TeamServicePrincipal,
}

/// Rejects privilege confusion across the three service identity classes.
pub fn validate_service_identity_call(
    kind: ServiceIdentityKind,
    acting_for_member: bool,
    verified_actor_bound: bool,
    requests_internal_service_exception: bool,
) -> Result<(), &'static str> {
    match kind {
        ServiceIdentityKind::TeamServicePrincipal => {
            if requests_internal_service_exception {
                return Err("bot_internal_service_jwt_forbidden");
            }
            if !verified_actor_bound {
                return Err("service_principal_identity_unmapped");
            }
            Ok(())
        }
        ServiceIdentityKind::SingleOrgHost => {
            if acting_for_member && !verified_actor_bound {
                return Err("host_member_actor_binding_required");
            }
            Ok(())
        }
        ServiceIdentityKind::InternalPlatformService => {
            if acting_for_member {
                return Err("internal_service_cannot_proxy_member_actions");
            }
            Ok(())
        }
    }
}

/// Monotonic bounded run authorization lease (ADR-0272 §3.4 / Q1).
/// Never extended by local cache or heartbeat; child tickets clamp to min(parent remaining).
#[derive(Clone, Debug)]
pub struct RunAuthLease {
    pub lease_id: String,
    pub org_id: String,
    pub subject_id: String,
    pub auth_revision: u64,
    pub issued_at: Instant,
    pub expires_at: Instant,
}

impl RunAuthLease {
    /// Mint a lease bounded by Q1 (30s) and conservative RTT/skew deduction from request start.
    pub fn issue(
        lease_id: impl Into<String>,
        org_id: impl Into<String>,
        subject_id: impl Into<String>,
        auth_revision: u64,
        query_started_at: Instant,
        now: Instant,
        parent_remaining: Option<Duration>,
    ) -> Result<Self, &'static str> {
        let rtt = now.saturating_duration_since(query_started_at);
        let budget = MAX_RUN_AUTH_LEASE
            .saturating_sub(rtt)
            .saturating_sub(DEFAULT_SKEW_SAFETY_MARGIN);
        let clamped = match parent_remaining {
            Some(parent) => budget.min(parent),
            None => budget,
        };
        if clamped.is_zero() {
            return Err("auth_lease_expired_before_issue");
        }
        Ok(Self {
            lease_id: lease_id.into(),
            org_id: org_id.into(),
            subject_id: subject_id.into(),
            auth_revision,
            issued_at: now,
            expires_at: now + clamped,
        })
    }

    pub fn is_valid_at(&self, now: Instant, min_required_revision: u64) -> bool {
        now < self.expires_at && self.auth_revision >= min_required_revision
    }

    pub fn remaining_at(&self, now: Instant) -> Duration {
        self.expires_at.saturating_duration_since(now)
    }

    /// Derive a child ticket whose lifetime never exceeds parent lease or assistance ceiling.
    pub fn derive_child(
        &self,
        child_id: impl Into<String>,
        now: Instant,
        requested_max: Duration,
    ) -> Result<Self, &'static str> {
        let remaining = self.remaining_at(now);
        let ttl = remaining.min(requested_max).min(MAX_RUN_AUTH_LEASE);
        if ttl.is_zero() {
            return Err("parent_lease_expired");
        }
        Ok(Self {
            lease_id: child_id.into(),
            org_id: self.org_id.clone(),
            subject_id: self.subject_id.clone(),
            auth_revision: self.auth_revision,
            issued_at: now,
            expires_at: now + ttl,
        })
    }
}

/// One-use execution permit checked right before a side effect commits (ADR-0272 §3.4 / F06).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExecutionPermit {
    pub permit_id: String,
    pub org_id: String,
    pub subject_id: String,
    pub host_id: String,
    pub operation_id: String,
    pub request_digest: String,
    pub auth_revision: u64,
    pub expires_at: Instant,
}

/// Serializes one-use permit consumption against local standing revocation watermarks
/// and stream-gap admission freezes (ADR-0272 §3.4 / F06 / F07).
#[derive(Default)]
pub struct StandingAdmissionGate {
    /// Per `(org_id, subject_id)` local revocation revision watermark.
    revocation_watermarks: HashMap<(String, String), u64>,
    /// Permits already consumed (prevents replay of stale/duplicate permits).
    consumed_permits: HashMap<String, Instant>,
    /// Active run leases supervised independently of the 45s stream silence timeout.
    active_leases: HashMap<String, RunAuthLease>,
    /// Frozen on `prev` discontinuity, stream disconnect, or OS sleep/resume until resync.
    frozen_reason: Option<String>,
}

impl StandingAdmissionGate {
    pub fn freeze(&mut self, reason: impl Into<String>) {
        self.frozen_reason = Some(reason.into());
    }

    pub fn clear_freeze_after_authoritative_resync(&mut self) {
        self.frozen_reason = None;
    }

    pub fn is_frozen(&self) -> bool {
        self.frozen_reason.is_some()
    }

    pub fn frozen_reason(&self) -> Option<&str> {
        self.frozen_reason.as_deref()
    }

    /// Return the current monotonic revocation revision watermark for `(org_id, subject_id)`.
    pub fn revocation_watermark(&self, org_id: &str, subject_id: &str) -> u64 {
        self.revocation_watermarks
            .get(&(org_id.to_string(), subject_id.to_string()))
            .copied()
            .unwrap_or(0)
    }

    /// Record a standing revocation at `new_revision`, immediately invalidating
    /// any active leases for `(org_id, subject_id)` at an older revision.
    pub fn record_revocation(
        &mut self,
        org_id: &str,
        subject_id: &str,
        new_revision: u64,
    ) -> Vec<String> {
        let key = (org_id.to_string(), subject_id.to_string());
        let entry = self.revocation_watermarks.entry(key).or_insert(0);
        if new_revision > *entry {
            *entry = new_revision;
        }
        let watermark = *entry;
        let mut invalidated = Vec::new();
        self.active_leases.retain(|id, lease| {
            let dead = lease.org_id == org_id
                && lease.subject_id == subject_id
                && lease.auth_revision < watermark;
            if dead {
                invalidated.push(id.clone());
            }
            !dead
        });
        invalidated
    }

    /// Consume a one-use permit immediately before starting a side effect.
    pub fn consume_permit(
        &mut self,
        permit: &ExecutionPermit,
        expected_host_id: &str,
        expected_request_digest: &str,
        now: Instant,
    ) -> Result<(), &'static str> {
        if self.frozen_reason.is_some() {
            return Err("standing_stream_frozen_resync_required");
        }
        if permit.host_id != expected_host_id {
            return Err("permit_host_mismatch");
        }
        if permit.request_digest != expected_request_digest {
            return Err("permit_request_digest_mismatch");
        }
        if now >= permit.expires_at {
            return Err("permit_expired");
        }
        let watermark = self
            .revocation_watermarks
            .get(&(permit.org_id.clone(), permit.subject_id.clone()))
            .copied()
            .unwrap_or(0);
        if permit.auth_revision < watermark {
            return Err("permit_revoked_before_commit");
        }
        self.consumed_permits.retain(|_, deadline| *deadline > now);
        if self.consumed_permits.contains_key(&permit.permit_id) {
            return Err("permit_already_consumed");
        }
        self.consumed_permits.insert(permit.permit_id.clone(), permit.expires_at);
        Ok(())
    }

    pub fn register_lease(&mut self, lease: RunAuthLease) {
        self.active_leases.insert(lease.lease_id.clone(), lease);
    }

    /// Independent watchdog sweep: returns every lease whose 30s horizon expired
    /// (decoupled from the 45s standing-stream silence timeout!).
    pub fn reap_expired_leases(&mut self, now: Instant) -> Vec<RunAuthLease> {
        let expired_ids: Vec<String> = self
            .active_leases
            .iter()
            .filter_map(|(id, lease)| (now >= lease.expires_at).then(|| id.clone()))
            .collect();
        expired_ids
            .into_iter()
            .filter_map(|id| self.active_leases.remove(&id))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn q1_lease_bounds_offline_horizon_and_clamps_child_tickets() {
        let t0 = Instant::now();
        let query_done = t0 + Duration::from_millis(200);
        let lease =
            RunAuthLease::issue("l1", "org_a", "usr_a", 5, t0, query_done, None).unwrap();
        // Remaining must be strictly <= 30s - 200ms - 500ms = 29.3s
        assert!(lease.remaining_at(query_done) <= Duration::from_millis(29_300));
        assert!(lease.is_valid_at(query_done + Duration::from_secs(20), 5));
        assert!(!lease.is_valid_at(query_done + Duration::from_secs(30), 5));
        assert!(!lease.is_valid_at(query_done + Duration::from_secs(1), 6));

        // Child ticket cannot outlive parent lease even if requesting 15 minutes
        let child = lease
            .derive_child("c1", query_done + Duration::from_secs(25), MAX_ASSISTANCE_SESSION)
            .unwrap();
        assert!(child.remaining_at(query_done + Duration::from_secs(25)) <= Duration::from_millis(4_300));
    }

    #[test]
    fn f06_f07_permit_fence_rejects_revoked_replayed_or_stream_frozen_executions() {
        let t0 = Instant::now();
        let mut gate = StandingAdmissionGate::default();
        let lease = RunAuthLease::issue("run_1", "org_a", "usr_a", 10, t0, t0, None).unwrap();
        gate.register_lease(lease);

        let permit = ExecutionPermit {
            permit_id: "pm_1".into(),
            org_id: "org_a".into(),
            subject_id: "usr_a".into(),
            host_id: "host-bj-01".into(),
            operation_id: "op_1".into(),
            request_digest: "sha256:aaa".into(),
            auth_revision: 10,
            expires_at: t0 + Duration::from_secs(15),
        };

        // Stream prev-gap freeze blocks new side-effect commits until authoritative resync
        gate.freeze("standing_prev_gap");
        assert_eq!(
            gate.consume_permit(&permit, "host-bj-01", "sha256:aaa", t0),
            Err("standing_stream_frozen_resync_required")
        );
        gate.clear_freeze_after_authoritative_resync();

        // Revocation before commit invalidates active lease AND rejects the stale permit
        let invalidated = gate.record_revocation("org_a", "usr_a", 11);
        assert_eq!(invalidated, vec!["run_1".to_string()]);
        assert_eq!(
            gate.consume_permit(&permit, "host-bj-01", "sha256:aaa", t0),
            Err("permit_revoked_before_commit")
        );

        // Fresh permit at rev 11 succeeds once and rejects replay
        let fresh = ExecutionPermit {
            permit_id: "pm_2".into(),
            auth_revision: 11,
            ..permit
        };
        assert_eq!(
            gate.consume_permit(&fresh, "host-bj-01", "sha256:aaa", t0),
            Ok(())
        );
        assert_eq!(
            gate.consume_permit(&fresh, "host-bj-01", "sha256:aaa", t0),
            Err("permit_already_consumed")
        );
    }

    #[test]
    fn watchdog_reaps_30s_leases_independently_of_45s_stream_silence() {
        let t0 = Instant::now();
        let mut gate = StandingAdmissionGate::default();
        let lease = RunAuthLease::issue("run_2", "org_a", "usr_a", 1, t0, t0, None).unwrap();
        gate.register_lease(lease);
        assert!(gate.reap_expired_leases(t0 + Duration::from_secs(20)).is_empty());
        let reaped = gate.reap_expired_leases(t0 + Duration::from_secs(30));
        assert_eq!(reaped.len(), 1);
        assert_eq!(reaped[0].lease_id, "run_2");
    }

    #[test]
    fn three_way_service_identity_separation_blocks_bot_jwt_impersonation() {
        assert_eq!(
            validate_service_identity_call(ServiceIdentityKind::TeamServicePrincipal, false, true, true),
            Err("bot_internal_service_jwt_forbidden")
        );
        assert_eq!(
            validate_service_identity_call(ServiceIdentityKind::TeamServicePrincipal, false, false, false),
            Err("service_principal_identity_unmapped")
        );
        assert_eq!(
            validate_service_identity_call(ServiceIdentityKind::SingleOrgHost, true, false, false),
            Err("host_member_actor_binding_required")
        );
        assert_eq!(
            validate_service_identity_call(ServiceIdentityKind::InternalPlatformService, true, true, false),
            Err("internal_service_cannot_proxy_member_actions")
        );
        assert_eq!(
            validate_service_identity_call(ServiceIdentityKind::SingleOrgHost, true, true, false),
            Ok(())
        );
    }
}
