//! Cross-Host per-attempt model & cloud billing reconciliation ledger
//! (ADR-0272 §5.1–§5.2, A11/A18a).
//!
//! Guarantees:
//! - Per-attempt `(org_id, billing_period, actor_id, request_id, attempt_no, currency)`
//!   reservation before upstream execution; transport replay deduplicates without
//!   double charging while distinct retry attempts reserve separately.
//! - Multi-currency isolation (USD, CNY, etc. never mixed in one counter).
//! - Cross-month pending reservations remain bound to their original billing period
//!   when reconciled in the following month.
//! - Content-free settled spend survives member offboarding and re-entry so
//!   leaving and re-joining an organization cannot reset current-period budgets.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Hash, Eq, PartialEq)]
struct AttemptKey {
    org_id: String,
    billing_period: String,
    actor_id: String,
    request_id: String,
    attempt_no: u32,
    currency: String,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttemptState {
    Reserved,
    CrashConservativeHold,
    Settled,
    Cancelled,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BillingAttempt {
    pub billing_period: String,
    pub currency: String,
    pub reserved_units: u64,
    pub settled_units: Option<u64>,
    pub state: AttemptState,
}

#[derive(Default)]
pub struct BillingReconciliationLedger {
    /// Period budget caps by `(org_id, billing_period, actor_id, currency)`.
    caps: HashMap<(String, String, String, String), u64>,
    /// Content-free settled ledger surviving offboarding / re-entry.
    settled_totals: HashMap<(String, String, String, String), u64>,
    attempts: HashMap<AttemptKey, BillingAttempt>,
}

impl BillingReconciliationLedger {
    pub fn set_cap(
        &mut self,
        org_id: &str,
        billing_period: &str,
        actor_id: &str,
        currency: &str,
        cap_units: u64,
    ) -> Result<(), &'static str> {
        if cap_units == 0 {
            return Err("unlimited_billing_cap_forbidden");
        }
        self.caps.insert(
            (
                org_id.to_string(),
                billing_period.to_string(),
                actor_id.to_string(),
                currency.to_string(),
            ),
            cap_units,
        );
        Ok(())
    }

    pub fn active_committed(
        &self,
        org_id: &str,
        billing_period: &str,
        actor_id: &str,
        currency: &str,
    ) -> u64 {
        let settled = self
            .settled_totals
            .get(&(
                org_id.to_string(),
                billing_period.to_string(),
                actor_id.to_string(),
                currency.to_string(),
            ))
            .copied()
            .unwrap_or(0);
        let in_flight: u64 = self
            .attempts
            .iter()
            .filter(|(k, v)| {
                k.org_id == org_id
                    && k.billing_period == billing_period
                    && k.actor_id == actor_id
                    && k.currency == currency
                    && matches!(v.state, AttemptState::Reserved | AttemptState::CrashConservativeHold)
            })
            .map(|(_, v)| v.reserved_units)
            .sum();
        settled.saturating_add(in_flight)
    }

    /// Reserve maximum expected units before an upstream model/cloud call.
    /// Replaying the exact same `(request_id, attempt_no)` is idempotent.
    pub fn reserve_attempt(
        &mut self,
        org_id: &str,
        billing_period: &str,
        actor_id: &str,
        request_id: &str,
        attempt_no: u32,
        currency: &str,
        max_units: u64,
    ) -> Result<BillingAttempt, &'static str> {
        let key = AttemptKey {
            org_id: org_id.to_string(),
            billing_period: billing_period.to_string(),
            actor_id: actor_id.to_string(),
            request_id: request_id.to_string(),
            attempt_no,
            currency: currency.to_string(),
        };
        if let Some(existing) = self.attempts.get(&key) {
            if existing.reserved_units != max_units {
                return Err("attempt_replay_amount_mismatch");
            }
            return Ok(existing.clone());
        }
        let cap = self
            .caps
            .get(&(
                org_id.to_string(),
                billing_period.to_string(),
                actor_id.to_string(),
                currency.to_string(),
            ))
            .copied()
            .ok_or("billing_cap_unconfigured")?;
        let committed = self.active_committed(org_id, billing_period, actor_id, currency);
        if committed.saturating_add(max_units) > cap {
            return Err("billing_budget_exceeded");
        }
        let entry = BillingAttempt {
            billing_period: billing_period.to_string(),
            currency: currency.to_string(),
            reserved_units: max_units,
            settled_units: None,
            state: AttemptState::Reserved,
        };
        self.attempts.insert(key, entry.clone());
        Ok(entry)
    }

    /// After a Host crash, keep the conservative reservation held until reconciled once.
    pub fn mark_crash_conservative_hold(
        &mut self,
        org_id: &str,
        billing_period: &str,
        actor_id: &str,
        request_id: &str,
        attempt_no: u32,
        currency: &str,
    ) -> Result<(), &'static str> {
        let key = AttemptKey {
            org_id: org_id.to_string(),
            billing_period: billing_period.to_string(),
            actor_id: actor_id.to_string(),
            request_id: request_id.to_string(),
            attempt_no,
            currency: currency.to_string(),
        };
        let entry = self.attempts.get_mut(&key).ok_or("attempt_not_found")?;
        if entry.state == AttemptState::Reserved {
            entry.state = AttemptState::CrashConservativeHold;
        }
        Ok(())
    }

    /// Reconcile an attempt exactly once against its original billing period.
    /// Duplicate late receipts are idempotent no-ops.
    pub fn settle_attempt(
        &mut self,
        org_id: &str,
        original_billing_period: &str,
        actor_id: &str,
        request_id: &str,
        attempt_no: u32,
        currency: &str,
        actual_units: u64,
    ) -> Result<u64, &'static str> {
        let key = AttemptKey {
            org_id: org_id.to_string(),
            billing_period: original_billing_period.to_string(),
            actor_id: actor_id.to_string(),
            request_id: request_id.to_string(),
            attempt_no,
            currency: currency.to_string(),
        };
        let entry = self.attempts.get_mut(&key).ok_or("attempt_not_found")?;
        if entry.state == AttemptState::Settled {
            return Ok(entry.settled_units.unwrap_or(0));
        }
        if entry.state == AttemptState::Cancelled {
            return Err("cannot_settle_cancelled_attempt");
        }
        entry.state = AttemptState::Settled;
        entry.settled_units = Some(actual_units);
        let total = self
            .settled_totals
            .entry((
                org_id.to_string(),
                original_billing_period.to_string(),
                actor_id.to_string(),
                currency.to_string(),
            ))
            .or_insert(0);
        *total = total.saturating_add(actual_units);
        Ok(actual_units)
    }

    /// Offboarding deletes private content elsewhere while retaining content-free
    /// period spend so re-entry cannot reset the current billing period cap.
    pub fn on_member_offboarded(&mut self, _org_id: &str, _actor_id: &str) {
        // Intentionally preserve `settled_totals` and unresolved holds for accounting integrity.
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deduplicates_replay_separates_retries_preserves_cross_month_and_reentry_totals() {
        let mut ledger = BillingReconciliationLedger::default();
        ledger.set_cap("org_a", "2026-11", "usr_a", "USD", 1000).unwrap();
        ledger.set_cap("org_a", "2026-12", "usr_a", "USD", 1000).unwrap();
        ledger.set_cap("org_a", "2026-12", "usr_a", "CNY", 5000).unwrap();

        // Reserve 600 USD cents in Nov; transport replay is idempotent (no double charge)
        ledger.reserve_attempt("org_a", "2026-11", "usr_a", "req_1", 1, "USD", 600).unwrap();
        ledger.reserve_attempt("org_a", "2026-11", "usr_a", "req_1", 1, "USD", 600).unwrap();
        assert_eq!(ledger.active_committed("org_a", "2026-11", "usr_a", "USD"), 600);

        // Retry attempt #2 reserves separately -> exceeds 1000 cap
        assert_eq!(
            ledger.reserve_attempt("org_a", "2026-11", "usr_a", "req_1", 2, "USD", 500),
            Err("billing_budget_exceeded")
        );

        // Crash hold reconciles once into original 2026-11 period without touching 2026-12
        ledger.mark_crash_conservative_hold("org_a", "2026-11", "usr_a", "req_1", 1, "USD").unwrap();
        ledger.settle_attempt("org_a", "2026-11", "usr_a", "req_1", 1, "USD", 420).unwrap();
        // Duplicate settlement receipt does not double-count
        ledger.settle_attempt("org_a", "2026-11", "usr_a", "req_1", 1, "USD", 420).unwrap();
        assert_eq!(ledger.active_committed("org_a", "2026-11", "usr_a", "USD"), 420);
        assert_eq!(ledger.active_committed("org_a", "2026-12", "usr_a", "USD"), 0);

        // Currencies stay strictly separate; offboarding + re-entry preserves settled total
        ledger.reserve_attempt("org_a", "2026-12", "usr_a", "req_2", 1, "USD", 800).unwrap();
        ledger.settle_attempt("org_a", "2026-12", "usr_a", "req_2", 1, "USD", 800).unwrap();
        ledger.on_member_offboarded("org_a", "usr_a");
        assert_eq!(
            ledger.reserve_attempt("org_a", "2026-12", "usr_a", "req_3", 1, "USD", 300),
            Err("billing_budget_exceeded")
        );
        // CNY budget unaffected by USD spend
        assert!(ledger.reserve_attempt("org_a", "2026-12", "usr_a", "req_4", 1, "CNY", 1000).is_ok());
    }
}
