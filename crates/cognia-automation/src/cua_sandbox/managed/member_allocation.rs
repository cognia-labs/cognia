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
        self.validate_offer(now_ms)?;
        if !self.owner_consented {
            return Err("owner_quote_consent_required");
        }
        Ok(())
    }
    pub fn validate_offer(&self, now_ms: i64) -> Result<(), &'static str> {
        if [
            &self.org_id,
            &self.owner_id,
            &self.host_id,
            &self.quote_id,
            &self.provider_account_ref,
        ]
        .iter()
        .any(|s| s.trim().is_empty())
            || self.currency.len() != 3
            || !self.currency.bytes().all(|b| b.is_ascii_uppercase())
            || self.total_reserved_cents() == u64::MAX
        {
            return Err("desktop_quote_invalid");
        }
        if !self
            .template_digest
            .strip_prefix("sha256:")
            .is_some_and(|id| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        {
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

        if now_ms < self.quoted_at_ms
            || self.expires_at_ms <= self.quoted_at_ms
            || self.expires_at_ms.saturating_sub(self.quoted_at_ms) > MAX_QUOTE_VALIDITY_MS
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
    pub quote_id: String,
    pub deadline_ms: i64,
    pub idle_timeout_secs: u64,
    pub freeze_receipt: Option<String>,
    pub destroy_receipt: Option<String>,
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
        provider_instance_id: String,
        generation: u64,
        currency: String,
        disk_disposition_confirmed: bool,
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

/// Constructed from the Host's active OIDC device binding and fresh standing.
/// Neither a local account namespace nor an admin lease substitutes for it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DesktopMember {
    pub org_id: String,
    pub user_id: String,
    pub device_id: String,
    pub host_id: String,
}

impl DesktopMember {
    pub fn owns(&self, allocation: &MemberDesktopAllocation) -> bool {
        self.org_id == allocation.org_id
            && self.user_id == allocation.owner_id
            && self.host_id == allocation.host_id
    }

    pub fn check_quote(&self, quote: &FullCostDesktopQuote) -> Result<(), &'static str> {
        if self.org_id != quote.org_id
            || self.user_id != quote.owner_id
            || self.host_id != quote.host_id
        {
            return Err("desktop_quote_owner_mismatch");
        }
        Ok(())
    }
}

/// Provider observations are native-only. Deserializing a client claim into
/// one of these structs would turn a request into its own authorization.
pub struct VerifiedGuest {
    pub instance_id: String,
    pub allocation_id: String,
    pub account_ref: String,
    pub generation: u64,
    pub template_digest: String,
    pub deadline_ms: i64,
    pub isolated: bool,
    pub egress_off: bool,
    pub disk: PersistenceMode,
}

pub struct FreezeReceipt {
    pub account_ref: String,
    pub instance_id: String,
    pub generation: u64,
    pub guest_execution_stopped: bool,
    pub receipt_id: String,
}

/// The implementation must supply *all* operations. In particular there is
/// no default that relabels disconnect as freeze, or 404 as settlement.
/// The provider journal is the authority across restarts and Hosts. A
/// reservation atomically consumes the single-use human consent and holds
/// the organization, Host, provider and member budgets before provisioning.
#[async_trait::async_trait]
pub trait MemberDesktopPool: Send + Sync {
    /// How many desktops of any state the Host holds at most.
    fn host_limit(&self) -> usize {
        HOST_MAX_UNDESTROYED_DESKTOPS
    }
    async fn quote(
        &self,
        member: &DesktopMember,
        config: &str,
        lifetime_secs: u64,
    ) -> super::Result<FullCostDesktopQuote>;
    async fn confirm(
        &self,
        member: &DesktopMember,
        config: &str,
        quote: &str,
    ) -> super::Result<super::DesktopAuthorization>;
    async fn approved_quote(
        &self,
        member: &DesktopMember,
        request: &super::CreateManagedDesktop,
    ) -> super::Result<(FullCostDesktopQuote, u64)>;
    async fn allocations(&self, host_id: &str) -> super::Result<Vec<MemberDesktopAllocation>>;
    async fn reserve(
        &self,
        member: &DesktopMember,
        request: &super::CreateManagedDesktop,
        row: &MemberDesktopAllocation,
    ) -> super::Result<()>;
    async fn provision(
        &self,
        member: &DesktopMember,
        row: &MemberDesktopAllocation,
    ) -> super::Result<VerifiedGuest>;
    /// Compare-and-set by allocation, generation and expected prior state.
    /// Only Settled with original bill and disk disposition releases quota.
    async fn persist(
        &self,
        prior: MemberDesktopState,
        row: &MemberDesktopAllocation,
    ) -> super::Result<()>;
    async fn freeze(&self, row: &MemberDesktopAllocation) -> super::Result<FreezeReceipt>;
    async fn destroy(&self, row: &MemberDesktopAllocation) -> super::Result<DestroyAttemptOutcome>;
    /// Re-read the authoritative assignment, device, owner consent, scope
    /// and guest before giving the Host a single-use native viewer session.
    async fn viewer(
        &self,
        member: &DesktopMember,
        target: &str,
        mode: cognia_remote_desktop::session::SessionMode,
    ) -> super::Result<AuthorizedViewer>;
}

/// A provider-authorized session is already tied to the Host broker. Its
/// live check includes owner presence, lock state, generation, and current
/// consent. It may only narrow the original channel permissions.
pub struct AuthorizedViewer {
    pub recipient: DesktopMember,
    pub opened: cognia_remote_desktop::session::SessionOpened,
    pub guard: cognia_remote_desktop::assistance::AssistanceSessionGuard,
    pub expires: std::time::Instant,
    pub live: std::sync::Arc<dyn Fn() -> bool + Send + Sync>,
}

pub struct MemberDesktopAllocator {
    max_per_member: usize,
    host_max_undestroyed: usize,
    allocations: HashMap<String, MemberDesktopAllocation>,
}

impl Default for MemberDesktopAllocator {
    fn default() -> Self {
        Self {
            max_per_member: DEFAULT_MAX_DESKTOPS_PER_MEMBER,
            host_max_undestroyed: HOST_MAX_UNDESTROYED_DESKTOPS,
            allocations: HashMap::new(),
        }
    }
}

impl MemberDesktopAllocator {
    pub async fn load(pool: &dyn MemberDesktopPool, host: &str) -> super::Result<Self> {
        let mut allocator = Self {
            host_max_undestroyed: pool.host_limit(),
            ..Self::default()
        };
        for row in pool.allocations(host).await? {
            if row.host_id != host
                || row.allocation_id.is_empty()
                || allocator
                    .allocations
                    .insert(row.allocation_id.clone(), row)
                    .is_some()
            {
                return Err(super::refused("member_desktop_journal_invalid"));
            }
        }
        Ok(allocator)
    }

    pub fn owned(&self, member: &DesktopMember) -> impl Iterator<Item = &MemberDesktopAllocation> {
        let member = member.clone();
        self.allocations
            .values()
            .filter(move |row| member.owns(row))
    }

    /// A candidate for the native viewer check only. A match must still
    /// pass the provider's per-recipient consent and live admission.
    pub fn viewer_candidate(
        &self,
        member: &DesktopMember,
        target: &str,
        now_ms: i64,
    ) -> Option<&MemberDesktopAllocation> {
        self.allocations.get(target).filter(|row| {
            row.host_id == member.host_id
                && row.org_id == member.org_id
                && row.state == MemberDesktopState::Active
                && row.provider_instance_id.is_some()
                && row.deadline_ms > now_ms
        })
    }

    /// Only the trusted pool can return an approved quote. All validation is
    /// repeated after reading it, before a single reservation may be spent.
    pub async fn claim<F, Fut>(
        &mut self,
        pool: &dyn MemberDesktopPool,
        member: &DesktopMember,
        request: &super::CreateManagedDesktop,
        revalidate: F,
    ) -> super::Result<MemberDesktopAllocation>
    where
        F: Fn() -> Fut,
        Fut: std::future::Future<Output = super::Result<()>>,
    {
        let (quote, generation) = pool.approved_quote(member, request).await?;
        member.check_quote(&quote).map_err(super::refused)?;
        if quote.quote_id != request.quote_id
            || request.idempotency_key.trim().is_empty()
            || request.authorization_id.trim().is_empty()
        {
            return Err(super::refused("member_desktop_consent_invalid"));
        }
        // Consent and durable reservation can each cross an authority or
        // capability change. Fence both sides before spending anything.
        revalidate().await?;
        let row = self
            .reserve_from_quote(&quote, generation, chrono::Utc::now().timestamp_millis())
            .map_err(super::refused)?;
        pool.reserve(member, request, &row).await?;
        let id = &row.allocation_id;
        let provisioned = match revalidate().await {
            Ok(()) => pool.provision(member, &row).await,
            Err(error) => Err(error),
        };
        let activation = match provisioned {
            Ok(guest)
                if guest.account_ref == row.provider_account_ref
                    && guest.allocation_id == *id
                    && guest.egress_off
                    && guest.isolated
                    && guest.disk == row.persistence_mode
                    && guest.deadline_ms <= row.deadline_ms
                    && guest.deadline_ms > chrono::Utc::now().timestamp_millis() =>
            {
                self.verify_and_activate(
                    id,
                    &guest.instance_id,
                    &guest.template_digest,
                    guest.generation,
                )
                .map(|_| ())
                .map_err(super::refused)
            }
            Ok(_) => Err(super::refused(
                "desktop_entity_verification_mismatch_quarantined",
            )),
            Err(error) => Err(error),
        };
        if let Err(error) = activation {
            let allocation = self.allocations.get_mut(id).expect("reserved row");
            allocation.state = MemberDesktopState::Quarantined;
            allocation.last_cleanup_error = Some(error.code.clone());
            pool.persist(MemberDesktopState::Reserved, allocation)
                .await?;
            return Err(error);
        }
        if let Err(error) = revalidate().await {
            // Never publish an allocation that lost standing while the
            // provider was starting it. Retain the actual instance and bill.
            let frozen = match pool.freeze(&self.allocations[id]).await {
                Ok(receipt) => self.freeze_pause(id, receipt).is_ok(),
                Err(_) => false,
            };
            let allocation = self.allocations.get_mut(id).expect("verified row");
            if !frozen {
                allocation.state = MemberDesktopState::Quarantined;
            }
            allocation.last_cleanup_error = Some(error.code.clone());
            pool.persist(MemberDesktopState::Reserved, allocation)
                .await?;
            return Err(error);
        }
        let active = &self.allocations[id];
        pool.persist(MemberDesktopState::Reserved, active).await?;
        Ok(active.clone())
    }

    pub async fn reclaim(
        &mut self,
        pool: &dyn MemberDesktopPool,
        member: &DesktopMember,
        id: &str,
        generation: u64,
        may_reclaim: bool,
    ) -> super::Result<MemberDesktopState> {
        let row = self
            .allocations
            .get(id)
            .filter(|row| {
                row.org_id == member.org_id
                    && row.host_id == member.host_id
                    && row.data_generation == generation
                    && (may_reclaim || member.owns(row))
            })
            .ok_or_else(|| super::refused("managed_desktop_not_found"))?;
        if row.state == MemberDesktopState::Active {
            let proof = pool.freeze(row).await?;
            self.freeze_pause(id, proof).map_err(super::refused)?;
            pool.persist(MemberDesktopState::Active, &self.allocations[id])
                .await?;
        }
        let allocation = self.allocations.get_mut(id).expect("verified row");
        let prior = allocation.state;
        if !matches!(
            prior,
            MemberDesktopState::Paused
                | MemberDesktopState::PendingReconcile
                | MemberDesktopState::Destroying
        ) {
            return Err(super::refused("desktop_reconciliation_required"));
        }
        // Stop access first. Before any destructive call, persist the intent
        // so a crash cannot revive a previous session or free a reservation.
        if prior != MemberDesktopState::Destroying {
            allocation.state = MemberDesktopState::Destroying;
            pool.persist(prior, allocation).await?;
        }
        let outcome = pool
            .destroy(allocation)
            .await
            .unwrap_or(DestroyAttemptOutcome::Timeout);
        let result = self.record_destroy_attempt(id, outcome);
        pool.persist(MemberDesktopState::Destroying, &self.allocations[id])
            .await?;
        result.map_err(super::refused)
    }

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

        if data_generation == 0
            || self
                .allocations
                .values()
                .any(|row| row.quote_id == quote.quote_id)
        {
            return Err("desktop_generation_or_quote_reused");
        }
        let id = format!("alloc_{}", uuid::Uuid::new_v4().simple());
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
            quote_id: quote.quote_id.clone(),
            deadline_ms: now_ms
                .checked_add(quote.hard_deadline_secs as i64 * 1000)
                .ok_or("desktop_deadline_overflow")?,
            idle_timeout_secs: quote.idle_timeout_secs,
            freeze_receipt: None,
            destroy_receipt: None,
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
        if provider_instance_id.trim().is_empty()
            || self.allocations.get(allocation_id).is_none_or(|r| {
                r.state != MemberDesktopState::Reserved || r.provider_instance_id.is_some()
            })
        {
            return Err("desktop_not_reserved");
        }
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
    pub fn freeze_pause(
        &mut self,
        allocation_id: &str,
        proof: FreezeReceipt,
    ) -> Result<(), &'static str> {
        let alloc = self
            .allocations
            .get_mut(allocation_id)
            .ok_or("allocation_not_found")?;
        if alloc.state != MemberDesktopState::Active {
            return Err("cannot_pause_non_active_desktop");
        }
        if !proof.guest_execution_stopped
            || proof.receipt_id.trim().is_empty()
            || proof.account_ref != alloc.provider_account_ref
            || Some(&proof.instance_id) != alloc.provider_instance_id.as_ref()
            || proof.generation != alloc.data_generation
        {
            return Err("provider_freeze_unverified");
        }
        alloc.freeze_receipt = Some(proof.receipt_id);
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
        if alloc.state == MemberDesktopState::Settled {
            return Err("desktop_already_settled");
        }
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
                provider_instance_id,
                generation,
                currency,
                disk_disposition_confirmed,
            } => {
                if provider_account_ref != alloc.provider_account_ref
                    || receipt_id.trim().is_empty()
                    || Some(&provider_instance_id) != alloc.provider_instance_id.as_ref()
                    || generation != alloc.data_generation
                    || !disk_disposition_confirmed
                    || currency != alloc.currency
                    || final_bill_cents > alloc.reserved_cents
                {
                    alloc.state = MemberDesktopState::PendingReconcile;
                    alloc.last_cleanup_error = Some("provider_account_mismatch_on_receipt".into());
                    return Err("provider_receipt_required");
                }
                alloc.state = MemberDesktopState::Settled;
                alloc.destroy_receipt = Some(receipt_id);
                alloc.settled_cents = Some(final_bill_cents);
                alloc.billing_active = false;
                alloc.last_cleanup_error = None;
                Ok(MemberDesktopState::Settled)
            }
            DestroyAttemptOutcome::NotFound {
                provider_account_ref,
            } => {
                alloc.state = MemberDesktopState::PendingReconcile;
                alloc.last_cleanup_error =
                    Some(if provider_account_ref != alloc.provider_account_ref {
                        "wrong_provider_account_404_not_destroy_proof".into()
                    } else {
                        "404_without_provider_destroy_receipt".into()
                    });
                Err("provider_receipt_required")
            }
            DestroyAttemptOutcome::Timeout => {
                alloc.state = MemberDesktopState::PendingReconcile;
                alloc.last_cleanup_error =
                    Some("provider_destroy_timeout_pending_reconcile".into());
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
    fn member_scope_and_pause_require_real_provider_evidence() {
        let mut ledger = MemberDesktopAllocator::default();
        let q = quote("owner", 1000);
        let a = ledger.reserve_from_quote(&q, 1, 1000).unwrap();
        let other = DesktopMember {
            org_id: q.org_id.clone(),
            user_id: "admin".into(),
            device_id: "d".into(),
            host_id: q.host_id.clone(),
        };
        assert_eq!(ledger.owned(&other).count(), 0);
        assert!(other.check_quote(&q).is_err());
        ledger
            .verify_and_activate(&a.allocation_id, "vm-a", &q.template_digest, 1)
            .unwrap();
        let outsider = DesktopMember {
            org_id: "different".into(),
            ..other.clone()
        };
        assert!(ledger
            .viewer_candidate(&other, &a.allocation_id, 1001)
            .is_some());
        assert!(ledger
            .viewer_candidate(&other, &a.allocation_id, a.deadline_ms)
            .is_none());
        assert!(ledger
            .viewer_candidate(&outsider, &a.allocation_id, 1001)
            .is_none());
        let proof = |generation| FreezeReceipt {
            account_ref: q.provider_account_ref.clone(),
            instance_id: "vm-a".into(),
            generation,
            guest_execution_stopped: true,
            receipt_id: "freeze".into(),
        };
        assert_eq!(
            ledger.freeze_pause(&a.allocation_id, proof(2)),
            Err("provider_freeze_unverified")
        );
        assert_eq!(
            ledger.allocations[&a.allocation_id].state,
            MemberDesktopState::Active
        );
        ledger.freeze_pause(&a.allocation_id, proof(1)).unwrap();
        assert!(ledger
            .viewer_candidate(&other, &a.allocation_id, 1001)
            .is_none());
        assert_eq!(
            ledger.allocations[&a.allocation_id].state,
            MemberDesktopState::Paused
        );
        assert!(ledger.allocations[&a.allocation_id].billing_active);
    }

    #[test]
    fn quote_cannot_arrive_from_the_future_or_rebind_an_active_guest() {
        let mut allocator = MemberDesktopAllocator::default();
        let q = quote("owner", 1000);
        assert!(q.validate(999).is_err());
        let a = allocator.reserve_from_quote(&q, 1, 1000).unwrap();
        allocator
            .verify_and_activate(&a.allocation_id, "vm-a", &q.template_digest, 1)
            .unwrap();
        assert!(allocator
            .verify_and_activate(&a.allocation_id, "vm-b", &q.template_digest, 1)
            .is_err());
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
                    provider_instance_id: "e2b_inst_1".into(),
                    generation: 3,
                    currency: "USD".into(),
                    disk_disposition_confirmed: true,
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
