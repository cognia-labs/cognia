//! Cross-Host 4-dimension organization quota ledger and write-time storage
//! byte/inode hard guard (ADR-0272 F10/F11, §5.1–§5.2, Q3).
//!
//! Enforces `used + reserved + r <= limit - protected` across:
//! - Compute (`cpu_millis`, `memory_mib`, `pids`, `bg_tasks`, `desktops`)
//! - Storage (`storage_mib`, `inodes`, including write-time enforcement & low-watermark read-only/export preservation)
//! - Cost (`cost_cents` per currency)
//!
//! Also guarantees idempotent `(org_id, owner_id, operation_id)` reservations,
//! non-destructive quota lowering, ADR-0244 `StopPending` hold until confirmed
//! worker/provider destruction, and generation-gated conditional release.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

/// Traffic class determines whether the request may draw from the interactive-protected share.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrafficClass {
    Interactive,
    Derived,
    Cleanup,
}

/// Lifecycle state of a cross-Host capacity reservation (ADR-0272 §5.2 & ADR-0244).
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReservationState {
    Reserved,
    Active,
    /// Stop requested, worker confirmation not yet received: quota remains held!
    StopPending,
    /// Provider destroy in progress / pending billing receipt: quota remains held!
    PendingReconcile,
    Released,
}

/// Multi-dimensional resource request / usage vector.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaVector {
    pub cpu_millis: u64,
    pub memory_mib: u64,
    pub pids: u64,
    pub storage_mib: u64,
    pub inodes: u64,
    pub desktops: u64,
    pub bg_tasks: u64,
    pub cost_cents: u64,
}

impl QuotaVector {
    pub fn saturating_add(self, rhs: Self) -> Self {
        Self {
            cpu_millis: self.cpu_millis.saturating_add(rhs.cpu_millis),
            memory_mib: self.memory_mib.saturating_add(rhs.memory_mib),
            pids: self.pids.saturating_add(rhs.pids),
            storage_mib: self.storage_mib.saturating_add(rhs.storage_mib),
            inodes: self.inodes.saturating_add(rhs.inodes),
            desktops: self.desktops.saturating_add(rhs.desktops),
            bg_tasks: self.bg_tasks.saturating_add(rhs.bg_tasks),
            cost_cents: self.cost_cents.saturating_add(rhs.cost_cents),
        }
    }

    pub fn saturating_sub(self, rhs: Self) -> Self {
        Self {
            cpu_millis: self.cpu_millis.saturating_sub(rhs.cpu_millis),
            memory_mib: self.memory_mib.saturating_sub(rhs.memory_mib),
            pids: self.pids.saturating_sub(rhs.pids),
            storage_mib: self.storage_mib.saturating_sub(rhs.storage_mib),
            inodes: self.inodes.saturating_sub(rhs.inodes),
            desktops: self.desktops.saturating_sub(rhs.desktops),
            bg_tasks: self.bg_tasks.saturating_sub(rhs.bg_tasks),
            cost_cents: self.cost_cents.saturating_sub(rhs.cost_cents),
        }
    }

    /// Check `current + req <= limit - protected`, returning the first saturated dimension.
    pub fn check_fits(
        current: Self,
        req: Self,
        limit: Self,
        protected: Self,
    ) -> Result<(), &'static str> {
        let eff = limit.saturating_sub(protected);
        let next = current.saturating_add(req);
        if req.cpu_millis > 0 && next.cpu_millis > eff.cpu_millis {
            return Err("quota_exceeded_cpu");
        }
        if req.memory_mib > 0 && next.memory_mib > eff.memory_mib {
            return Err("quota_exceeded_memory");
        }
        if req.pids > 0 && next.pids > eff.pids {
            return Err("quota_exceeded_pids");
        }
        if req.storage_mib > 0 && next.storage_mib > eff.storage_mib {
            return Err("quota_exceeded_storage");
        }
        if req.inodes > 0 && next.inodes > eff.inodes {
            return Err("quota_exceeded_inodes");
        }
        if req.desktops > 0 && next.desktops > eff.desktops {
            return Err("quota_exceeded_desktops");
        }
        if req.bg_tasks > 0 && next.bg_tasks > eff.bg_tasks {
            return Err("quota_exceeded_bg_tasks");
        }
        if req.cost_cents > 0 && next.cost_cents > eff.cost_cents {
            return Err("quota_exceeded_cost");
        }
        Ok(())
    }
}

/// Physical pool budget with explicit system and interactive-lane protection reserves.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PoolBudget {
    pub total: QuotaVector,
    pub system_reserve: QuotaVector,
    pub interactive_reserve: QuotaVector,
}

impl PoolBudget {
    /// Rejects unlimited (zero) physical compute limits in multi-tenant mode.
    pub fn validate_bounded(&self) -> Result<(), &'static str> {
        if self.total.cpu_millis == 0 || self.total.memory_mib == 0 || self.total.pids == 0 {
            return Err("unlimited_quota_forbidden_in_multi_tenant");
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReservationRequest {
    pub org_id: String,
    pub owner_id: String,
    pub host_id: String,
    pub operation_id: String,
    pub request_digest: String,
    pub resource_generation: u64,
    pub traffic_class: TrafficClass,
    pub vector: QuotaVector,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OrgReservation {
    pub reservation_id: String,
    pub org_id: String,
    pub owner_id: String,
    pub host_id: String,
    pub operation_id: String,
    pub request_digest: String,
    pub resource_generation: u64,
    pub traffic_class: TrafficClass,
    pub vector: QuotaVector,
    pub state: ReservationState,
}

/// Cross-Host organization quota ledger (ADR-0272 F11 / Q3).
pub struct OrgQuotaLedger {
    pool_budget: PoolBudget,
    org_limit: QuotaVector,
    default_member_limit: QuotaVector,
    member_overrides: HashMap<String, QuotaVector>,
    reservations: HashMap<String, OrgReservation>,
    /// Global idempotency index `(org_id, owner_id, operation_id) -> reservation_id`.
    idempotency: HashMap<(String, String, String), String>,
    seq: u64,
}

impl OrgQuotaLedger {
    pub fn new(
        pool_budget: PoolBudget,
        org_limit: QuotaVector,
        default_member_limit: QuotaVector,
    ) -> Result<Self, &'static str> {
        pool_budget.validate_bounded()?;
        if default_member_limit.desktops == 0
            || default_member_limit.bg_tasks == 0
            || default_member_limit.cpu_millis == 0
        {
            return Err("unlimited_quota_forbidden_in_multi_tenant");
        }
        Ok(Self {
            pool_budget,
            org_limit,
            default_member_limit,
            member_overrides: HashMap::new(),
            reservations: HashMap::new(),
            idempotency: HashMap::new(),
            seq: 0,
        })
    }

    /// Non-destructive member quota adjustment: lowers cap for NEW requests only,
    /// never silently killing running work (ADR-0272 §5.2).
    pub fn set_member_limit(
        &mut self,
        owner_id: impl Into<String>,
        limit: QuotaVector,
    ) -> Result<(), &'static str> {
        if limit.cpu_millis == 0 || limit.memory_mib == 0 {
            return Err("unlimited_quota_forbidden_in_multi_tenant");
        }
        self.member_overrides.insert(owner_id.into(), limit);
        Ok(())
    }

    fn active_pool_usage(&self) -> QuotaVector {
        self.reservations
            .values()
            .filter(|r| r.state != ReservationState::Released)
            .fold(QuotaVector::default(), |acc, r| acc.saturating_add(r.vector))
    }

    fn active_member_usage(&self, org_id: &str, owner_id: &str) -> QuotaVector {
        self.reservations
            .values()
            .filter(|r| {
                r.state != ReservationState::Released
                    && r.org_id == org_id
                    && r.owner_id == owner_id
            })
            .fold(QuotaVector::default(), |acc, r| acc.saturating_add(r.vector))
    }

    /// Atomically reserve across Pool → Org → Member with interactive protection & idempotency.
    pub fn reserve(&mut self, req: ReservationRequest) -> Result<OrgReservation, &'static str> {
        let idem_key = (
            req.org_id.clone(),
            req.owner_id.clone(),
            req.operation_id.clone(),
        );
        if let Some(existing_id) = self.idempotency.get(&idem_key) {
            let existing = self
                .reservations
                .get(existing_id)
                .expect("idempotency index points to live entry");
            if existing.request_digest != req.request_digest {
                return Err("idempotency_digest_mismatch");
            }
            return Ok(existing.clone());
        }

        let pool_used = self.active_pool_usage();
        // Derived/background traffic MUST leave both system_reserve and interactive_reserve untouched!
        // Interactive traffic leaves system_reserve untouched and may use the interactive lane.
        let protected = match req.traffic_class {
            TrafficClass::Derived => self
                .pool_budget
                .system_reserve
                .saturating_add(self.pool_budget.interactive_reserve),
            TrafficClass::Interactive => self.pool_budget.system_reserve,
            TrafficClass::Cleanup => QuotaVector::default(),
        };
        QuotaVector::check_fits(pool_used, req.vector, self.pool_budget.total, protected)?;
        QuotaVector::check_fits(
            pool_used,
            req.vector,
            self.org_limit,
            QuotaVector::default(),
        )?;

        let member_used = self.active_member_usage(&req.org_id, &req.owner_id);
        let member_limit = self
            .member_overrides
            .get(&req.owner_id)
            .copied()
            .unwrap_or(self.default_member_limit);
        QuotaVector::check_fits(
            member_used,
            req.vector,
            member_limit,
            QuotaVector::default(),
        )?;

        self.seq += 1;
        let reservation_id = format!("rsv_{}", self.seq);
        let entry = OrgReservation {
            reservation_id: reservation_id.clone(),
            org_id: req.org_id,
            owner_id: req.owner_id,
            host_id: req.host_id,
            operation_id: req.operation_id,
            request_digest: req.request_digest,
            resource_generation: req.resource_generation,
            traffic_class: req.traffic_class,
            vector: req.vector,
            state: ReservationState::Reserved,
        };
        self.idempotency.insert(idem_key, reservation_id.clone());
        self.reservations.insert(reservation_id, entry.clone());
        Ok(entry)
    }

    /// ADR-0244: stop requested keeps reservation held in `StopPending` until worker confirms.
    pub fn mark_stop_pending(&mut self, reservation_id: &str) -> Result<(), &'static str> {
        let entry = self
            .reservations
            .get_mut(reservation_id)
            .ok_or("reservation_not_found")?;
        if entry.state == ReservationState::Released {
            return Err("reservation_already_released");
        }
        entry.state = ReservationState::StopPending;
        Ok(())
    }

    /// Generation-gated conditional release: only releases when the confirmed
    /// destruction receipt matches `expected_generation` (ADR-0272 §5.2).
    pub fn release_on_confirmed_destroy(
        &mut self,
        reservation_id: &str,
        expected_generation: u64,
    ) -> Result<(), &'static str> {
        let entry = self
            .reservations
            .get_mut(reservation_id)
            .ok_or("reservation_not_found")?;
        if entry.resource_generation != expected_generation {
            return Err("stale_generation_receipt_ignored");
        }
        entry.state = ReservationState::Released;
        Ok(())
    }
}

/// Write-time storage byte & inode hard guard with node low-watermark protection
/// (ADR-0272 F10 / §5.1–§5.2).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WriteTimeStorageGuard {
    pub member_max_bytes: u64,
    pub member_max_inodes: u64,
    pub member_used_bytes: u64,
    pub member_used_inodes: u64,
    pub node_total_bytes: u64,
    pub node_free_bytes: u64,
    /// Minimum free fraction reserved for cleanup daemon, audit logs & control plane (e.g. 15%).
    pub node_low_watermark_percent: u8,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StorageAccessMode {
    ReadWrite,
    ReadOnlyWithStreamingExport,
}

impl WriteTimeStorageGuard {
    pub fn access_mode(&self) -> StorageAccessMode {
        let min_free = self
            .node_total_bytes
            .saturating_mul(u64::from(self.node_low_watermark_percent))
            / 100;
        if self.node_free_bytes <= min_free
            || self.member_used_bytes >= self.member_max_bytes
            || self.member_used_inodes >= self.member_max_inodes
        {
            StorageAccessMode::ReadOnlyWithStreamingExport
        } else {
            StorageAccessMode::ReadWrite
        }
    }

    /// Check BEFORE committing a write of `delta_bytes` and `delta_inodes`.
    /// Never auto-deletes private data; refuses write and preserves read-only + export.
    pub fn admit_write(&mut self, delta_bytes: u64, delta_inodes: u64) -> Result<(), &'static str> {
        let min_free = self
            .node_total_bytes
            .saturating_mul(u64::from(self.node_low_watermark_percent))
            / 100;
        if self.node_free_bytes.saturating_sub(delta_bytes) < min_free {
            return Err("node_storage_low_watermark_read_only");
        }
        if self.member_used_bytes.saturating_add(delta_bytes) > self.member_max_bytes {
            return Err("member_storage_bytes_hard_limit");
        }
        if self.member_used_inodes.saturating_add(delta_inodes) > self.member_max_inodes {
            return Err("member_storage_inodes_hard_limit");
        }
        self.member_used_bytes += delta_bytes;
        self.member_used_inodes += delta_inodes;
        self.node_free_bytes = self.node_free_bytes.saturating_sub(delta_bytes);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_ledger() -> OrgQuotaLedger {
        // Matches ADR-0272 §5.1 example: 8000m/16G/2048 PID total, 2000m/4G/512 system,
        // 2000m/4G/512 interactive reserve => 4000m/8G/1024 available for derived background work.
        let pool = PoolBudget {
            total: QuotaVector {
                cpu_millis: 8000,
                memory_mib: 16384,
                pids: 2048,
                storage_mib: 40960,
                inodes: 1_000_000,
                desktops: 16,
                bg_tasks: 16,
                cost_cents: 100_000,
            },
            system_reserve: QuotaVector {
                cpu_millis: 2000,
                memory_mib: 4096,
                pids: 512,
                ..Default::default()
            },
            interactive_reserve: QuotaVector {
                cpu_millis: 2000,
                memory_mib: 4096,
                pids: 512,
                ..Default::default()
            },
        };
        let member = QuotaVector {
            cpu_millis: 4000,
            memory_mib: 8192,
            pids: 1024,
            storage_mib: 5120,
            inodes: 100_000,
            desktops: 1, // Q3 default
            bg_tasks: 2, // Q3 default
            cost_cents: 5000,
        };
        OrgQuotaLedger::new(pool, pool.total, member).unwrap()
    }

    fn req(owner: &str, op: &str, class: TrafficClass, cpu: u64, mem: u64, bg: u64) -> ReservationRequest {
        ReservationRequest {
            org_id: "org_acme".into(),
            owner_id: owner.into(),
            host_id: "host-bj-01".into(),
            operation_id: op.into(),
            request_digest: format!("digest-{op}"),
            resource_generation: 1,
            traffic_class: class,
            vector: QuotaVector {
                cpu_millis: cpu,
                memory_mib: mem,
                pids: 256,
                bg_tasks: bg,
                ..Default::default()
            },
        }
    }

    #[test]
    fn f11_a11_member_b_interactive_lane_stays_admitted_when_derived_capacity_is_saturated() {
        let mut ledger = sample_ledger();
        // Member A saturates their Q3 cap of 2 background tasks (2000m / 4G)
        let r1 = ledger.reserve(req("usr_a", "op1", TrafficClass::Derived, 1000, 2048, 1)).unwrap();
        let _r2 = ledger.reserve(req("usr_a", "op2", TrafficClass::Derived, 1000, 2048, 1)).unwrap();
        // Member A's 3rd background task is refused by Q3 bg_tasks=2 ceiling
        assert_eq!(
            ledger.reserve(req("usr_a", "op3", TrafficClass::Derived, 1000, 2048, 1)),
            Err("quota_exceeded_bg_tasks")
        );
        // Member C fills the remaining 2000m/4G derived background pool
        let _r3 = ledger.reserve(req("usr_c", "op4", TrafficClass::Derived, 2000, 4096, 1)).unwrap();
        // Another derived task is rejected because interactive_reserve (2000m/4G) is protected
        assert_eq!(
            ledger.reserve(req("usr_d", "op5", TrafficClass::Derived, 1000, 2048, 1)),
            Err("quota_exceeded_cpu")
        );
        // Member B's INTERACTIVE task still enters cleanly via the protected lane!
        assert!(ledger
            .reserve(req("usr_b", "op_b_int", TrafficClass::Interactive, 1000, 2048, 0))
            .is_ok());

        // Idempotent retry of op1 does not double-charge; mismatched digest is refused
        assert_eq!(
            ledger.reserve(req("usr_a", "op1", TrafficClass::Derived, 1000, 2048, 1)).unwrap().reservation_id,
            r1.reservation_id
        );
        let mut forged = req("usr_a", "op1", TrafficClass::Derived, 1000, 2048, 1);
        forged.request_digest = "different-digest".into();
        assert_eq!(ledger.reserve(forged), Err("idempotency_digest_mismatch"));

        // StopPending retains quota; stale generation receipt cannot release; matching generation releases
        ledger.mark_stop_pending(&r1.reservation_id).unwrap();
        assert_eq!(
            ledger.release_on_confirmed_destroy(&r1.reservation_id, 99),
            Err("stale_generation_receipt_ignored")
        );
        ledger.release_on_confirmed_destroy(&r1.reservation_id, 1).unwrap();
    }

    #[test]
    fn f10_write_time_storage_enforces_bytes_inodes_and_low_watermark_without_deleting_data() {
        let mut guard = WriteTimeStorageGuard {
            member_max_bytes: 5 * 1024,
            member_max_inodes: 100,
            member_used_bytes: 4 * 1024,
            member_used_inodes: 99,
            node_total_bytes: 100 * 1024,
            node_free_bytes: 20 * 1024,
            node_low_watermark_percent: 15,
        };
        // Exceeding inode hard limit fails at write time
        assert_eq!(guard.admit_write(10, 2), Err("member_storage_inodes_hard_limit"));
        // Single valid write succeeds and hits inode cap -> switches to read-only + streaming export
        guard.admit_write(512, 1).unwrap();
        assert_eq!(guard.access_mode(), StorageAccessMode::ReadOnlyWithStreamingExport);
        assert_eq!(guard.admit_write(1, 1), Err("member_storage_inodes_hard_limit"));
        // Private data remains intact (never auto-deleted)
        assert_eq!(guard.member_used_bytes, 4 * 1024 + 512);
    }
}
