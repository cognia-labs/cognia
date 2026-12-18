//! Per-member dedicated cloud desktop allocation, full-cost 5-minute quote lock,
//! 8-state lifecycle, non-destructive cleanup receipt verification, and
//! separation of manual pinned handoff from disabled legacy auto-acceptance
//! (ADR-0272 S02 / §7.1–§7.2 / Q3 / A16 / A18b).

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

/// Maximum quote validity window (5 minutes, per contracts.rs & ADR-0272 §7.2).
pub const MAX_QUOTE_VALIDITY_MS: i64 = 5 * 60 * 1000;
/// Maximum single desktop session hard deadline (3600 seconds).
pub const MAX_HARD_DEADLINE_SECS: u64 = 3600;
/// Maximum idle timeout before automatic suspension/reclaim (600 seconds).
pub const MAX_IDLE_TIMEOUT_SECS: u64 = 600;
/// Q3 default launch cap: 1 dedicated cloud desktop per member.
pub const DEFAULT_MAX_DESKTOPS_PER_MEMBER: usize = 1;
/// Existing Host-wide cap preserved across configs (never multiplied by member count).
pub const HOST_MAX_UNDESTROYED_DESKTOPS: usize = 2;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PersistenceMode {
    EncryptedMemberVolume,
    EphemeralAckByOwner,
}

/// Full-cost quote covering every billing component (ADR-0272 §5.1 / §7.2).
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FullCostDesktopQuote {
    pub quote_id: String,
    pub org_id: String,
    pub owner_id: String,
    pub host_id: String,
    pub provider_account_ref: String,
    pub template_digest: String,
    pub compute_cents: u64,
    pub minimum_billing_cents: u64,
    pub persistent_volume_cents: u64,
    pub transfer_cents: u64,
    pub cleanup_tail_cents: u64,
    pub currency: String,
    pub quoted_at_ms: i64,
    pub expires_at_ms: i64,
    pub hard_deadline_secs: u64,
    pub idle_timeout_secs: u64,
    pub egress_off_verified: bool,
    pub provider_freeze_verified: bool,
    pub provider_billing_receipt_verified: bool,
    pub persistence_mode: PersistenceMode,
    pub owner_consented: bool,
}

impl FullCostDesktopQuote {
    pub fn total_reserved_cents(&self) -> u64 {
        self.compute_cents
            .saturating_add(self.minimum_billing_cents)
            .saturating_add(self.persistent_volume_cents)
            .saturating_add(self.transfer_cents)
            .saturating_add(self.cleanup_tail_cents)
    }

    pub fn validate(&self, now_ms: i64) -> Result<(), &'static str> {
        if !self.template_digest.starts_with("sha256:") {
            return Err("template_digest_unpinned");
        }
        if !self.egress_off_verified {
            return Err("desktop_egress_off_unverified");
        }
        if !self.provider_freeze_verified {
            return Err("provider_freeze_unverified");
        }
        if !self.provider_billing_receipt_verified {
            return Err("provider_billing_receipt_unverified");
        }
        if !self.owner_consented {
            return Err("owner_quote_consent_required");
        }
        if self.expires_at_ms <= self.quoted_at_ms
            || self.expires_at_ms - self.quoted_at_ms > MAX_QUOTE_VALIDITY_MS
            || now_ms >= self.expires_at_ms
        {
            return Err("desktop_quote_expired_or_invalid_ttl");
        }
        if self.hard_deadline_secs == 0 || self.hard_deadline_secs > MAX_HARD_DEADLINE_SECS {
            return Err("desktop_hard_deadline_exceeds_3600s");
        }
        if self.idle_timeout_secs == 0 || self.idle_timeout_secs > MAX_IDLE_TIMEOUT_SECS {
            return Err("desktop_idle_timeout_exceeds_600s");
        }
        Ok(())
    }
}

/// 8-state member cloud desktop lifecycle (+ Quarantined for misdelivery/conflicts).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemberDesktopState {
    Quoted,
    Reserved,
    Provisioning,
    Verified,
    Active,
    Paused,
    Destroying,
    PendingReconcile,
    Settled,
    Quarantined,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberDesktopAllocation {
    pub allocation_id: String,
    pub org_id: String,
    pub owner_id: String,
    pub host_id: String,
    pub provider_account_ref: String,
    pub provider_instance_id: Option<String>,
    pub template_digest: String,
    pub data_generation: u64,
    pub state: MemberDesktopState,
    pub reserved_cents: u64,
    pub settled_cents: Option<u64>,
    pub currency: String,
    pub persistence_mode: PersistenceMode,
    /// True whenever disconnect occurred: control is released, billing continues!
    pub billing_active: bool,
    pub last_cleanup_error: Option<String>,
}

/// Provider outcome reported during cleanup/destruction (ADR-0272 §7.2).
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DestroyAttemptOutcome {
    /// Verified provider destroy receipt from the ORIGINAL provider account + final bill.
    ConfirmedReceipt {
        provider_account_ref: String,
        receipt_id: String,
        final_bill_cents: u64,
    },
    /// HTTP 404 or missing from list under a rotated/different account: NEVER proves destruction!
    NotFound { provider_account_ref: String },
    /// Provider API timeout / transient failure: keep quota held in `PendingReconcile`.
    Timeout,
}

/// Distinguishes manual pinned-commit handoff from disabled legacy auto-acceptance delegation.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DesktopDeliveryKind {
    ManualPinnedHandoff {
        source_verified: bool,
        target_verified: bool,
        commit_pinned: bool,
    },
    LegacyAutoAcceptanceDelegation,
}

pub fn admit_org_desktop_delivery(kind: DesktopDeliveryKind) -> Result<(), &'static str> {
    match kind {
        DesktopDeliveryKind::LegacyAutoAcceptanceDelegation => {
            Err("org_auto_acceptance_delegation_disabled")
        }
        DesktopDeliveryKind::ManualPinnedHandoff {
            source_verified,
            target_verified,
            commit_pinned,
        } => {
            if !commit_pinned {
                return Err("handoff_commit_pin_required");
            }
            if !source_verified || !target_verified {
                return Err("handoff_dual_host_verification_required");
            }
            Ok(())
        }
    }
}

pub struct MemberDesktopAllocator {
    max_per_member: usize,
    host_max_undestroyed: usize,
    allocations: HashMap<String, MemberDesktopAllocation>,
    seq: u64,
}

impl Default for MemberDesktopAllocator {
    fn default() -> Self {
        Self {
            max_per_member: DEFAULT_MAX_DESKTOPS_PER_MEMBER,
            host_max_undestroyed: HOST_MAX_UNDESTROYED_DESKTOPS,
            allocations: HashMap::new(),
            seq: 0,
        }
    }
}

impl MemberDesktopAllocator {
    pub fn reserve_from_quote(
        &mut self,
        quote: &FullCostDesktopQuote,
        data_generation: u64,
        now_ms: i64,
    ) -> Result<MemberDesktopAllocation, &'static str> {
        quote.validate(now_ms)?;

        let member_undestroyed = self
            .allocations
            .values()
            .filter(|a| {
                a.org_id == quote.org_id
                    && a.owner_id == quote.owner_id
                    && a.state != MemberDesktopState::Settled
            })
            .count();
        if member_undestroyed >= self.max_per_member {
            return Err("member_desktop_cap_reached");
        }

        let host_undestroyed = self
            .allocations
            .values()
            .filter(|a| a.host_id == quote.host_id && a.state != MemberDesktopState::Settled)
            .count();
        if host_undestroyed >= self.host_max_undestroyed {
            return Err("host_undestroyed_desktop_cap_reached");
        }

        self.seq += 1;
        let id = format!("alloc_{}", self.seq);
        let alloc = MemberDesktopAllocation {
            allocation_id: id.clone(),
            org_id: quote.org_id.clone(),
            owner_id: quote.owner_id.clone(),
            host_id: quote.host_id.clone(),
            provider_account_ref: quote.provider_account_ref.clone(),
            provider_instance_id: None,
            template_digest: quote.template_digest.clone(),
            data_generation,
            state: MemberDesktopState::Reserved,
            reserved_cents: quote.total_reserved_cents(),
            settled_cents: None,
            currency: quote.currency.clone(),
            persistence_mode: quote.persistence_mode,
            billing_active: true,
            last_cleanup_error: None,
        };
        self.allocations.insert(id, alloc.clone());
        Ok(alloc)
    }

    /// Bind an immutable provider instance ID uniquely across all non-settled allocations.
    pub fn verify_and_activate(
        &mut self,
        allocation_id: &str,
        provider_instance_id: &str,
        observed_template_digest: &str,
        expected_generation: u64,
    ) -> Result<&MemberDesktopAllocation, &'static str> {
        let duplicate = self.allocations.values().any(|a| {
            a.allocation_id != allocation_id
                && a.state != MemberDesktopState::Settled
                && a.provider_instance_id.as_deref() == Some(provider_instance_id)
        });
        if duplicate {
            return Err("provider_instance_already_bound");
        }
        let alloc = self
            .allocations
            .get_mut(allocation_id)
            .ok_or("allocation_not_found")?;
        if alloc.template_digest != observed_template_digest
            || alloc.data_generation != expected_generation
        {
            alloc.state = MemberDesktopState::Quarantined;
            return Err("desktop_entity_verification_mismatch_quarantined");
        }
        alloc.provider_instance_id = Some(provider_instance_id.to_string());
        alloc.state = MemberDesktopState::Active;
        Ok(alloc)
    }

    /// Pause freezes guest execution (requires provider freeze proof), does NOT promise zero billing.
    pub fn freeze_pause(&mut self, allocation_id: &str) -> Result<(), &'static str> {
        let alloc = self
            .allocations
            .get_mut(allocation_id)
            .ok_or("allocation_not_found")?;
        if alloc.state != MemberDesktopState::Active {
            return Err("cannot_pause_non_active_desktop");
        }
        alloc.state = MemberDesktopState::Paused;
        Ok(())
    }

    /// Apply destroy outcome: ONLY a verified receipt from the ORIGINAL provider account
    /// transitions to `Settled` and releases billing/quota! Wrong-account 404 or timeout
    /// stays in `PendingReconcile` with explicit `provider_receipt_required`.
    pub fn record_destroy_attempt(
        &mut self,
        allocation_id: &str,
        outcome: DestroyAttemptOutcome,
    ) -> Result<MemberDesktopState, &'static str> {
        let alloc = self
            .allocations
            .get_mut(allocation_id)
            .ok_or("allocation_not_found")?;
        match outcome {
            DestroyAttemptOutcome::ConfirmedReceipt {
                provider_account_ref,
                receipt_id,
                final_bill_cents,
            } => {
                if provider_account_ref != alloc.provider_account_ref || receipt_id.trim().is_empty()
                {
                    alloc.state = MemberDesktopState::PendingReconcile;
                    alloc.last_cleanup_error = Some("provider_account_mismatch_on_receipt".into());
                    return Err("provider_receipt_required");
                }
                alloc.state = MemberDesktopState::Settled;
                alloc.settled_cents = Some(final_bill_cents);
                alloc.billing_active = false;
                alloc.last_cleanup_error = None;
                Ok(MemberDesktopState::Settled)
            }
            DestroyAttemptOutcome::NotFound {
                provider_account_ref,
            } => {
                alloc.state = MemberDesktopState::PendingReconcile;
                alloc.last_cleanup_error = Some(if provider_account_ref != alloc.provider_account_ref {
                    "wrong_provider_account_404_not_destroy_proof".into()
                } else {
                    "404_without_provider_destroy_receipt".into()
                });
                Err("provider_receipt_required")
            }
            DestroyAttemptOutcome::Timeout => {
                alloc.state = MemberDesktopState::PendingReconcile;
                alloc.last_cleanup_error = Some("provider_destroy_timeout_pending_reconcile".into());
                Err("provider_receipt_required")
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn quote(owner: &str, now: i64) -> FullCostDesktopQuote {
        FullCostDesktopQuote {
            quote_id: format!("q_{owner}"),
            org_id: "org_acme".into(),
            owner_id: owner.into(),
            host_id: "host-bj-01".into(),
            provider_account_ref: "acct_prod_01".into(),
            template_digest: format!("sha256:{}", "b".repeat(64)),
            compute_cents: 36,
            minimum_billing_cents: 6,
            persistent_volume_cents: 14,
            transfer_cents: 4,
            cleanup_tail_cents: 8,
            currency: "USD".into(),
            quoted_at_ms: now,
            expires_at_ms: now + 300_000,
            hard_deadline_secs: 3600,
            idle_timeout_secs: 600,
            egress_off_verified: true,
            provider_freeze_verified: true,
            provider_billing_receipt_verified: true,
            persistence_mode: PersistenceMode::EncryptedMemberVolume,
            owner_consented: true,
        }
    }

    #[test]
    fn enforces_full_cost_quote_q3_and_host_caps_and_404_non_destructive_cleanup() {
        let now = 1_700_000_000_000;
        let mut allocator = MemberDesktopAllocator::default();

        let qa = quote("usr_a", now);
        assert_eq!(qa.total_reserved_cents(), 68);
        let a1 = allocator.reserve_from_quote(&qa, 3, now + 1000).unwrap();
        // Q3: 1 desktop per member
        assert_eq!(
            allocator.reserve_from_quote(&qa, 3, now + 1000),
            Err("member_desktop_cap_reached")
        );

        let qb = quote("usr_b", now);
        let b1 = allocator.reserve_from_quote(&qb, 1, now + 1000).unwrap();
        // Host-wide max 2 undestroyed desktops preserved even with a 3rd member!
        let qc = quote("usr_c", now);
        assert_eq!(
            allocator.reserve_from_quote(&qc, 1, now + 1000),
            Err("host_undestroyed_desktop_cap_reached")
        );

        allocator
            .verify_and_activate(&a1.allocation_id, "e2b_inst_1", &qa.template_digest, 3)
            .unwrap();
        // Same provider instance ID cannot bind to member B
        assert_eq!(
            allocator.verify_and_activate(&b1.allocation_id, "e2b_inst_1", &qb.template_digest, 1),
            Err("provider_instance_already_bound")
        );

        // Wrong-account 404 is NEVER accepted as destroy proof -> stays PendingReconcile & holds quota!
        assert_eq!(
            allocator.record_destroy_attempt(
                &a1.allocation_id,
                DestroyAttemptOutcome::NotFound {
                    provider_account_ref: "acct_rotated_02".into()
                }
            ),
            Err("provider_receipt_required")
        );
        assert_eq!(
            allocator.reserve_from_quote(&qc, 1, now + 2000),
            Err("host_undestroyed_desktop_cap_reached")
        );

        // Authentic receipt from ORIGINAL account settles & releases slot
        assert_eq!(
            allocator.record_destroy_attempt(
                &a1.allocation_id,
                DestroyAttemptOutcome::ConfirmedReceipt {
                    provider_account_ref: "acct_prod_01".into(),
                    receipt_id: "rcpt_8821".into(),
                    final_bill_cents: 52,
                }
            ),
            Ok(MemberDesktopState::Settled)
        );
        assert!(allocator.reserve_from_quote(&qc, 1, now + 2000).is_ok());
    }

    #[test]
    fn org_disables_legacy_auto_acceptance_while_allowing_verified_pinned_handoff() {
        assert_eq!(
            admit_org_desktop_delivery(DesktopDeliveryKind::LegacyAutoAcceptanceDelegation),
            Err("org_auto_acceptance_delegation_disabled")
        );
        assert_eq!(
            admit_org_desktop_delivery(DesktopDeliveryKind::ManualPinnedHandoff {
                source_verified: true,
                target_verified: false,
                commit_pinned: true,
            }),
            Err("handoff_dual_host_verification_required")
        );
        assert_eq!(
            admit_org_desktop_delivery(DesktopDeliveryKind::ManualPinnedHandoff {
                source_verified: true,
                target_verified: true,
                commit_pinned: true,
            }),
            Ok(())
        );
    }
}
