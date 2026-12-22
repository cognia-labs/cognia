//! Per-member dedicated cloud desktop allocation, full-cost 5-minute quote lock,
//! 8-state lifecycle, non-destructive cleanup receipt verification, and
//! separation of manual pinned handoff from disabled legacy auto-acceptance
//! (ADR-0272 S02 / §7.1–§7.2 / Q3 / A16 / A18b).

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use super::settlement::{SettlementKind, UsageReceipt, UsageSubject};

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
    /// What the desktop will settle with (ADR-0276 §7).
    pub settlement: SettlementKind,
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
        if self.settlement
            != SettlementKind::required_for(&self.provider_account_ref, &self.host_id)
        {
            return Err("desktop_settlement_kind_mismatch");
        }
        match self.settlement {
            SettlementKind::Usage if self.total_reserved_cents() != 0 => {
                return Err("usage_settlement_carries_a_price");
            }
            SettlementKind::VendorBill if !self.provider_billing_receipt_verified => {
                return Err("provider_billing_receipt_unverified");
            }
            _ => {}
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
    pub settlement: SettlementKind,
    /// The Host's record of use, once a `usage` desktop settled.
    pub usage: Option<UsageReceipt>,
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
    /// The Host removed its own desktop. Settles `usage` desktops only.
    HostReleased(UsageReceipt),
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
            settlement: quote.settlement,
            usage: None,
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
        let settled_by = match &outcome {
            DestroyAttemptOutcome::ConfirmedReceipt { .. } => Some(SettlementKind::VendorBill),
            DestroyAttemptOutcome::HostReleased(_) => Some(SettlementKind::Usage),
            _ => None,
        };
        if settled_by.is_some_and(|kind| kind != alloc.settlement) {
            alloc.state = MemberDesktopState::PendingReconcile;
            alloc.last_cleanup_error = Some("desktop_settlement_kind_mismatch".into());
            return Err("provider_receipt_required");
        }
        match outcome {
            DestroyAttemptOutcome::HostReleased(receipt) => {
                let checked = receipt.validate(&UsageSubject {
                    host_id: &alloc.host_id,
                    provider_account_ref: &alloc.provider_account_ref,
                    provider_instance_id: alloc.provider_instance_id.as_deref(),
                    data_generation: alloc.data_generation,
                    persistence: alloc.persistence_mode,
                });
                if let Err(error) = checked {
                    alloc.state = MemberDesktopState::PendingReconcile;
                    alloc.last_cleanup_error = Some(error.into());
                    return Err("provider_receipt_required");
                }
                alloc.state = MemberDesktopState::Settled;
                alloc.usage = Some(receipt);
                alloc.billing_active = false;
                alloc.last_cleanup_error = None;
                Ok(MemberDesktopState::Settled)
            }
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
            settlement: SettlementKind::VendorBill,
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

    fn host_quote(owner: &str, now: i64) -> FullCostDesktopQuote {
        FullCostDesktopQuote {
            provider_account_ref: "host:host-bj-01".into(),
            compute_cents: 0,
            minimum_billing_cents: 0,
            persistent_volume_cents: 0,
            transfer_cents: 0,
            cleanup_tail_cents: 0,
            settlement: SettlementKind::Usage,
            provider_billing_receipt_verified: false,
            ..quote(owner, now)
        }
    }

    fn usage_receipt(account: &str, instance: &str) -> UsageReceipt {
        use super::super::settlement::{DiskDisposition, ResourceDisposition};
        UsageReceipt {
            receipt_id: "use-1".into(),
            provider_account_ref: account.into(),
            provider_instance_id: instance.into(),
            data_generation: 1,
            cpu_millis: 2000,
            memory_mib: 2048,
            disk_mib: 10_240,
            started_at_ms: 1_000,
            ended_at_ms: 2_000,
            paused_ms: 0,
            container: ResourceDisposition::Removed,
            network: ResourceDisposition::Removed,
            disk: DiskDisposition::Closed,
        }
    }

    #[test]
    fn a_quote_names_the_one_settlement_its_provider_may_use() {
        let now = 1_700_000_000_000;
        assert_eq!(host_quote("usr_a", now).validate(now), Ok(()));
        let mut vendor_by_usage = quote("usr_a", now);
        vendor_by_usage.settlement = SettlementKind::Usage;
        let mut host_by_bill = host_quote("usr_a", now);
        host_by_bill.settlement = SettlementKind::VendorBill;
        // Another Host's account is a vendor to this one.
        let mut other_host = host_quote("usr_a", now);
        other_host.provider_account_ref = "host:host-bj-02".into();
        for wrong in [vendor_by_usage, host_by_bill, other_host] {
            assert_eq!(wrong.validate(now), Err("desktop_settlement_kind_mismatch"));
        }
        let mut priced = host_quote("usr_a", now);
        priced.compute_cents = 1;
        assert_eq!(priced.validate(now), Err("usage_settlement_carries_a_price"));
        let mut unbilled = quote("usr_a", now);
        unbilled.provider_billing_receipt_verified = false;
        assert_eq!(
            unbilled.validate(now),
            Err("provider_billing_receipt_unverified")
        );
    }

    #[test]
    fn a_host_desktop_settles_by_usage_and_only_once_it_is_gone() {
        use super::super::settlement::ResourceDisposition;
        let now = 1_700_000_000_000;
        let mut allocator = MemberDesktopAllocator::default();
        let quote = host_quote("usr_a", now);
        let id = allocator
            .reserve_from_quote(&quote, 1, now)
            .unwrap()
            .allocation_id;
        allocator
            .verify_and_activate(&id, "c-1", &quote.template_digest, 1)
            .unwrap();

        let mut unconfirmed = usage_receipt("host:host-bj-01", "c-1");
        unconfirmed.container = ResourceDisposition::Unconfirmed;
        assert_eq!(
            allocator
                .record_destroy_attempt(&id, DestroyAttemptOutcome::HostReleased(unconfirmed)),
            Err("provider_receipt_required")
        );
        let held = &allocator.allocations[&id];
        assert_eq!(held.state, MemberDesktopState::PendingReconcile);
        assert_eq!(
            held.last_cleanup_error.as_deref(),
            Some("desktop_removal_unconfirmed")
        );
        assert!(held.usage.is_none());

        let receipt = usage_receipt("host:host-bj-01", "c-1");
        assert_eq!(
            allocator
                .record_destroy_attempt(&id, DestroyAttemptOutcome::HostReleased(receipt.clone())),
            Ok(MemberDesktopState::Settled)
        );
        let settled = &allocator.allocations[&id];
        assert_eq!(settled.usage.as_ref(), Some(&receipt));
        assert_eq!(settled.settled_cents, None);
        assert!(!settled.billing_active);
    }

    #[test]
    fn a_usage_receipt_never_settles_a_vendor_desktop() {
        let now = 1_700_000_000_000;
        let mut allocator = MemberDesktopAllocator::default();
        let quote = quote("usr_a", now);
        let id = allocator
            .reserve_from_quote(&quote, 1, now)
            .unwrap()
            .allocation_id;
        allocator
            .verify_and_activate(&id, "e2b-1", &quote.template_digest, 1)
            .unwrap();
        assert_eq!(
            allocator.record_destroy_attempt(
                &id,
                DestroyAttemptOutcome::HostReleased(usage_receipt("acct_prod_01", "e2b-1"))
            ),
            Err("provider_receipt_required")
        );
        let held = &allocator.allocations[&id];
        assert_eq!(held.state, MemberDesktopState::PendingReconcile);
        assert_eq!(
            held.last_cleanup_error.as_deref(),
            Some("desktop_settlement_kind_mismatch")
        );
        assert!(held.billing_active);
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
