//! In-process audit ring for automation calls.
//!
//! `len` / `is_empty` / `clear` exist for the M1.11 Settings UI audit tab
//! (queried via a Tauri command); marked allow-dead-code so the warning
//! doesn't pollute the build.
#![allow(dead_code)]
//!
//! The ring is in-process so we have a useful debugging surface even if the
//! renderer is detached. The authoritative durable copy lives in the Dexie
//! `automationAuditLog` table — `record()` emits an `automation:event` Tauri
//! event after every append so the TS side can mirror it to Dexie.

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::Arc;
use uuid::Uuid;

use super::consent::action::ActionVerb;
use super::permission::Surface;
use super::session::{ActionResult, ActionStatus, DeliveryDisposition};

pub const AUDIT_CAP: usize = 5000;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Decision {
    Allow,
    Deny,
    Consent,
}

/// What is known about an action once its call returned. The same words the
/// renderer uses for an action result (`lib/automation/action-outcome.ts`).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ActionOutcome {
    Verified,
    /// The desktop took the input. Only a new observation can tell its effect.
    Sent,
    Uncertain,
    NotSent,
}

impl ActionOutcome {
    fn of(result: &ActionResult) -> Self {
        match result
            .delivery
            .as_ref()
            .map(|delivery| delivery.disposition)
        {
            Some(DeliveryDisposition::Verified) => Self::Verified,
            Some(DeliveryDisposition::Unverified) => Self::Sent,
            Some(DeliveryDisposition::Uncertain) => Self::Uncertain,
            Some(DeliveryDisposition::NotDelivered) => Self::NotSent,
            None => match result.status {
                ActionStatus::Delivered => Self::Verified,
                ActionStatus::Refused | ActionStatus::NotDelivered => Self::NotSent,
                _ => Self::Uncertain,
            },
        }
    }
}

/// The desktop action behind a row. `decision` says whether the call was let
/// through, which is a separate fact from whether anything reached the desktop.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuditAction {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verb: Option<ActionVerb>,
    /// Absent when the call was refused or failed before it had a result.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<ActionOutcome>,
    /// Why nothing, or nothing certain, was sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

const MAX_DETAIL_CHARS: usize = 300;

impl AuditAction {
    pub fn requested(verb: ActionVerb) -> Self {
        Self {
            verb: Some(verb),
            outcome: None,
            detail: None,
        }
    }

    pub fn delivered(requested: Option<Self>, result: &ActionResult) -> Self {
        let outcome = ActionOutcome::of(result);
        let detail = matches!(outcome, ActionOutcome::NotSent | ActionOutcome::Uncertain)
            .then(|| {
                result.policy_decision.reason.clone().unwrap_or_else(|| {
                    let messages: Vec<&str> = result
                        .evidence
                        .iter()
                        .map(|evidence| evidence.message.as_str())
                        .collect();
                    messages.join("; ")
                })
            })
            .filter(|detail| !detail.is_empty())
            .map(|detail| detail.chars().take(MAX_DETAIL_CHARS).collect());
        Self {
            verb: requested.and_then(|action| action.verb),
            outcome: Some(outcome),
            detail,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditEntry {
    pub id: String,
    pub ts: i64,
    pub surface: Surface,
    pub plugin_id: Option<String>,
    pub command: String,
    pub process_name: Option<String>,
    pub window_title: Option<String>,
    pub decision: Decision,
    pub reason: Option<String>,
    pub duration_ms: u64,
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<AuditAction>,
}

#[derive(Clone)]
pub struct AuditRing {
    inner: Arc<Mutex<VecDeque<AuditEntry>>>,
}

impl Default for AuditRing {
    fn default() -> Self {
        Self::new()
    }
}

impl AuditRing {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(VecDeque::with_capacity(AUDIT_CAP))),
        }
    }

    pub fn record(&self, mut entry: AuditEntry) -> AuditEntry {
        if entry.id.is_empty() {
            entry.id = Uuid::new_v4().to_string();
        }
        let mut guard = self.inner.lock();
        if guard.len() >= AUDIT_CAP {
            guard.pop_front();
        }
        guard.push_back(entry.clone());
        entry
    }

    pub fn snapshot(&self) -> Vec<AuditEntry> {
        self.inner.lock().iter().cloned().collect()
    }

    /// The newest `limit` rows, oldest first.
    pub fn recent(&self, limit: usize) -> Vec<AuditEntry> {
        let rows = self.inner.lock();
        let skip = rows.len().saturating_sub(limit);
        rows.iter().skip(skip).cloned().collect()
    }

    pub fn len(&self) -> usize {
        self.inner.lock().len()
    }

    pub fn is_empty(&self) -> bool {
        self.inner.lock().is_empty()
    }

    pub fn clear(&self) {
        self.inner.lock().clear();
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn entry(decision: Decision) -> AuditEntry {
        AuditEntry {
            id: String::new(),
            ts: 0,
            surface: Surface::Workflow,
            plugin_id: None,
            command: "screenshot".into(),
            process_name: None,
            window_title: None,
            decision,
            reason: None,
            duration_ms: 0,
            error: None,
            action: None,
        }
    }

    pub(crate) fn result(
        disposition: Option<DeliveryDisposition>,
        status: ActionStatus,
        reason: Option<&str>,
    ) -> ActionResult {
        use crate::automation::session::*;
        ActionResult {
            delivery: disposition.map(|disposition| ActionDelivery {
                engine: DeliveryEngine::Native,
                disposition,
                mechanism: None,
                verification_scope: None,
                replay_allowed: false,
            }),
            status,
            method: None,
            before_revision: 1,
            after_revision: None,
            evidence: vec![ActionEvidence {
                kind: "strategy".into(),
                message: "seen".into(),
                revision: None,
            }],
            policy_decision: ActionPolicyDecision {
                allowed: reason.is_none(),
                reason: reason.map(str::to_owned),
            },
            duration_ms: 1,
        }
    }

    #[test]
    fn an_admitted_action_records_what_became_of_it() {
        let row = |disposition, status, reason| {
            AuditAction::delivered(
                Some(AuditAction::requested(ActionVerb::Click)),
                &result(disposition, status, reason),
            )
        };
        let refused = row(
            Some(DeliveryDisposition::NotDelivered),
            ActionStatus::Refused,
            Some("password managers are off limits"),
        );
        assert_eq!(refused.outcome, Some(ActionOutcome::NotSent));
        assert_eq!(
            refused.detail.as_deref(),
            Some("password managers are off limits")
        );
        let uncertain = row(
            Some(DeliveryDisposition::Uncertain),
            ActionStatus::Unknown,
            None,
        );
        assert_eq!(uncertain.outcome, Some(ActionOutcome::Uncertain));
        assert_eq!(uncertain.detail.as_deref(), Some("seen"));
        // `Unknown` is also the status of an ordinary delivered action.
        let sent = row(
            Some(DeliveryDisposition::Unverified),
            ActionStatus::Unknown,
            None,
        );
        assert_eq!(
            (sent.outcome, sent.detail),
            (Some(ActionOutcome::Sent), None)
        );
        let verified = row(
            Some(DeliveryDisposition::Verified),
            ActionStatus::Delivered,
            None,
        );
        assert_eq!(
            serde_json::to_value(verified).unwrap(),
            serde_json::json!({ "verb": "click", "outcome": "verified" })
        );
    }

    #[test]
    fn recent_returns_the_newest_rows_in_order() {
        let ring = AuditRing::new();
        for index in 0..5 {
            let mut row = entry(Decision::Allow);
            row.command = index.to_string();
            ring.record(row);
        }
        let commands = |limit| -> Vec<String> {
            ring.recent(limit)
                .into_iter()
                .map(|row| row.command)
                .collect()
        };
        assert_eq!(commands(2), ["3", "4"]);
        assert_eq!(commands(50).len(), 5);
    }

    #[test]
    fn record_assigns_uuid_when_id_empty() {
        let r = AuditRing::new();
        let e = r.record(entry(Decision::Allow));
        assert!(!e.id.is_empty());
        assert_eq!(r.len(), 1);
    }

    #[test]
    fn evicts_oldest_when_over_cap() {
        let r = AuditRing::new();
        for _ in 0..AUDIT_CAP + 5 {
            r.record(entry(Decision::Allow));
        }
        assert_eq!(r.len(), AUDIT_CAP);
    }

    #[test]
    fn snapshot_returns_in_order() {
        let r = AuditRing::new();
        let mut commands = vec![];
        for i in 0..10 {
            let mut e = entry(Decision::Allow);
            e.command = format!("cmd-{i}");
            r.record(e);
            commands.push(format!("cmd-{i}"));
        }
        let snap = r.snapshot();
        let got: Vec<String> = snap.into_iter().map(|e| e.command).collect();
        assert_eq!(got, commands);
    }

    #[test]
    fn clear_empties_the_ring() {
        let r = AuditRing::new();
        r.record(entry(Decision::Allow));
        assert!(!r.is_empty());
        r.clear();
        assert!(r.is_empty());
    }
}
