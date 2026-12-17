//! Platform-neutral durable pre-ACK webhook ingress journal (QQ-04).
//!
//! Verified webhook payloads are persisted into the encrypted secret store
//! BEFORE the HTTP handler returns a 2xx ACK to the platform. Live event-bus
//! notifications act only as a wakeup; exact-ID `acknowledge` runs only after
//! JS has durably admitted the event into Dexie.
//!
//! Credential rotation or revocation fences in-flight captures via a persisted
//! epoch and clears unclaimed pending deliveries while preserving already-
//! claimed (`admitted`) handoffs for replay.

use cognia_secrets::{
    host_secrets::{self, HostSecretKind},
    secret_store,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use super::durable_ingress::{self, DurableIngressConfig, IngressRow};

const CFG: DurableIngressConfig = DurableIngressConfig {
    service: "com.cognia.connectors.webhook-ingress",
    admitted_service: "com.cognia.connectors.webhook-admitted",
    epoch_service: "com.cognia.connectors.webhook-credential-epoch",
    label: "webhook ingress",
};

const WEBHOOK_CREDENTIALS: &[&str] = &[
    "clientSecret",
    "webhookSecret",
    "signingSecret",
    "publicKey",
    "verificationToken",
];

#[cfg(test)]
const MAX_ENTRIES: usize = durable_ingress::MAX_ENTRIES;

// Always acquire QUEUE_LOCK before secret_store / host_secrets locks.
static QUEUE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PendingWebhookInbound {
    pub id: String,
    pub payload: String,
    pub received_at: u64,
    #[serde(default)]
    pub admitted: bool,
}

impl IngressRow for PendingWebhookInbound {
    fn id(&self) -> &str {
        &self.id
    }
    fn set_admitted(&mut self, admitted: bool) {
        self.admitted = admitted;
    }
    fn new_pending(id: String, body: String, received_at: u64) -> Self {
        Self {
            id,
            payload: body,
            received_at,
            admitted: false,
        }
    }
}

/// Opaque proof of the exact verification secret generation used for a webhook.
/// Deliberately omits `Debug` so the secret can never enter logs.
#[derive(Clone)]
pub struct WebhookSecretProof {
    credential: String,
    secret: String,
    epoch: String,
    account: String,
}

impl WebhookSecretProof {
    pub fn secret(&self) -> &str {
        &self.secret
    }
}

fn active_credential(adapter_id: &str) -> Result<Option<&'static str>, String> {
    for &cred in WEBHOOK_CREDENTIALS {
        if super::keyring::get(adapter_id, cred)?.is_some() {
            return Ok(Some(cred));
        }
    }
    Ok(None)
}

fn with_secret_dependencies<T>(
    adapter_id: &str,
    credential: &str,
    operation: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    host_secrets::with_secret_dependency_group(
        HostSecretKind::Connector,
        &super::keyring::account_key(adapter_id, credential),
        &durable_ingress::credential_dependencies(&CFG, adapter_id),
        &[],
        operation,
    )
}

/// Capture the webhook verification secret and its persisted generation under
/// the same lock as admission and revocation.
pub fn capture_secret(
    adapter_id: &str,
    credential: &str,
) -> Result<Option<WebhookSecretProof>, String> {
    let _guard = QUEUE_LOCK.lock();
    if super::keyring::get(adapter_id, credential)?.is_none() {
        return Ok(None);
    }
    with_secret_dependencies(adapter_id, credential, || {
        let secret =
            super::keyring::get(adapter_id, credential)?.ok_or("webhook credentials changed")?;
        let acct = durable_ingress::account(adapter_id);
        let epoch = match secret_store::get(CFG.epoch_service, &acct)? {
            Some(existing) => existing,
            None => {
                let generated = uuid::Uuid::new_v4().to_string();
                secret_store::set(CFG.epoch_service, &acct, &generated)?;
                generated
            }
        };
        Ok(Some(WebhookSecretProof {
            credential: credential.to_string(),
            secret,
            epoch,
            account: acct,
        }))
    })
}

/// Durably store a verified webhook payload before the HTTP handler ACKs it.
/// Identical pending payloads within the same credential epoch deduplicate and
/// succeed even when the queue is full.
pub fn enqueue_verified(
    adapter_id: &str,
    payload: &str,
    proof: &WebhookSecretProof,
) -> Result<PendingWebhookInbound, String> {
    let _guard = QUEUE_LOCK.lock();
    with_secret_dependencies(adapter_id, &proof.credential, || {
        let acct = durable_ingress::account(adapter_id);
        if acct != proof.account
            || secret_store::get(CFG.epoch_service, &acct)?.as_deref() != Some(proof.epoch.as_str())
            || super::keyring::get(adapter_id, &proof.credential)?.as_deref()
                != Some(proof.secret())
        {
            return Err("webhook credentials changed".into());
        }
        durable_ingress::enqueue_locked(&CFG, adapter_id, payload, Some(&proof.epoch))
    })
}

/// List retained pending and already-claimed webhook deliveries for `adapter_id`.
/// Unclaimed pending rows are exposed only while an active verification
/// credential remains installed under the dependency group lock.
pub fn list(adapter_id: &str) -> Result<Vec<PendingWebhookInbound>, String> {
    let _guard = QUEUE_LOCK.lock();
    let acct = durable_ingress::account(adapter_id);
    let mut rows = durable_ingress::read_admitted_rows::<PendingWebhookInbound>(&CFG, &acct)?;
    if let Some(cred) = active_credential(adapter_id)? {
        let pending = with_secret_dependencies(adapter_id, cred, || {
            durable_ingress::read_service_queue::<PendingWebhookInbound>(&CFG, CFG.service, &acct)
        })?;
        rows.extend(pending.into_iter().map(|row| row.pending));
    }
    rows.sort_by_key(|row| row.received_at);
    Ok(rows)
}

/// Atomically transfer one pending webhook occurrence to durable JS handoff
/// ownership. Idempotent for an already-admitted ID; returns `false` if absent
/// or if verification credentials were revoked.
pub fn claim(adapter_id: &str, id: &str) -> Result<bool, String> {
    let _guard = QUEUE_LOCK.lock();
    let acct = durable_ingress::account(adapter_id);
    let admitted = durable_ingress::read_service_queue::<PendingWebhookInbound>(
        &CFG,
        CFG.admitted_service,
        &acct,
    )?;
    if admitted.iter().any(|row| row.pending.id == id) {
        return Ok(true);
    }
    let Some(cred) = active_credential(adapter_id)? else {
        return Ok(false);
    };
    with_secret_dependencies(adapter_id, cred, || {
        durable_ingress::claim_from_pending(&CFG, &acct, id, admitted)
    })
}

/// Release one exact delivery occurrence only after durable JS admission.
pub fn acknowledge(adapter_id: &str, id: &str) -> Result<(), String> {
    let _guard = QUEUE_LOCK.lock();
    let acct = durable_ingress::account(adapter_id);
    let Some(cred) = active_credential(adapter_id)? else {
        return durable_ingress::acknowledge_admitted_only::<PendingWebhookInbound>(&CFG, &acct, id);
    };
    with_secret_dependencies(adapter_id, cred, || {
        durable_ingress::acknowledge_both::<PendingWebhookInbound>(&CFG, &acct, id)
    })
}

/// Advance the webhook credential epoch before mutating a verification secret.
pub(crate) fn replace_secret(
    adapter_id: &str,
    write_secret: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let _guard = QUEUE_LOCK.lock();
    durable_ingress::advance_epoch(&CFG, adapter_id)?;
    write_secret()
}

/// Deleting a verification secret revokes unclaimed pending deliveries while
/// keeping already-claimed work replayable until ACKed.
pub(crate) fn delete_secret_and_clear(
    adapter_id: &str,
    delete_secret: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let _guard = QUEUE_LOCK.lock();
    durable_ingress::advance_epoch(&CFG, adapter_id)?;
    delete_secret()?;
    durable_ingress::delete_pending(&CFG, adapter_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enqueue_claim_ack_and_dedupe_round_trip() {
        let adapter = "qq-durable-roundtrip";
        crate::keyring::set(adapter, "clientSecret", "secret-v1").unwrap();
        let proof = capture_secret(adapter, "clientSecret").unwrap().unwrap();
        let payload = r#"{"op":0,"t":"C2C_MESSAGE_CREATE","d":{"id":"m1"}}"#;

        let first = enqueue_verified(adapter, payload, &proof).unwrap();
        let dup = enqueue_verified(adapter, payload, &proof).unwrap();
        assert_eq!(first.id, dup.id);
        assert!(!first.admitted);

        let listed = list(adapter).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, first.id);
        assert!(!listed[0].admitted);

        assert!(claim(adapter, &first.id).unwrap());
        // Claim is idempotent for the exact same ID.
        assert!(claim(adapter, &first.id).unwrap());
        let listed_after_claim = list(adapter).unwrap();
        assert_eq!(listed_after_claim.len(), 1);
        assert!(listed_after_claim[0].admitted);

        acknowledge(adapter, &first.id).unwrap();
        assert!(list(adapter).unwrap().is_empty());

        crate::keyring::delete(adapter, "clientSecret").unwrap();
    }

    #[test]
    fn credential_rotation_fences_stale_proof_and_deletion_clears_unclaimed_only() {
        let adapter = "qq-durable-fence";
        crate::keyring::set(adapter, "clientSecret", "secret-v1").unwrap();
        let stale_proof = capture_secret(adapter, "clientSecret").unwrap().unwrap();
        let claimed =
            enqueue_verified(adapter, r#"{"op":0,"id":"claimed"}"#, &stale_proof).unwrap();
        let unclaimed =
            enqueue_verified(adapter, r#"{"op":0,"id":"unclaimed"}"#, &stale_proof).unwrap();
        assert!(claim(adapter, &claimed.id).unwrap());

        // Rotating the secret invalidates the stale proof.
        crate::keyring::set(adapter, "clientSecret", "secret-v2").unwrap();
        assert!(enqueue_verified(adapter, r#"{"op":0,"id":"late"}"#, &stale_proof).is_err());

        // Deleting the secret clears unclaimed rows while retaining already-claimed handoffs.
        crate::keyring::delete(adapter, "clientSecret").unwrap();
        let remaining = list(adapter).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, claimed.id);
        assert!(remaining[0].admitted);
        assert!(!claim(adapter, &unclaimed.id).unwrap());

        acknowledge(adapter, &claimed.id).unwrap();
        assert!(list(adapter).unwrap().is_empty());
    }

    #[test]
    fn full_queue_rejects_new_entries_while_still_accepting_pending_duplicates() {
        let adapter = "qq-durable-cap";
        crate::keyring::set(adapter, "clientSecret", "secret-cap").unwrap();
        let proof = capture_secret(adapter, "clientSecret").unwrap().unwrap();
        let mut first_id = String::new();
        for idx in 0..MAX_ENTRIES {
            let row =
                enqueue_verified(adapter, &format!(r#"{{"op":0,"idx":{idx}}}"#), &proof).unwrap();
            if idx == 0 {
                first_id = row.id;
            }
        }
        // New payload rejected when queue is full.
        assert!(enqueue_verified(adapter, r#"{"op":0,"idx":999}"#, &proof).is_err());
        // Duplicate of an already-retained payload still returns the existing row.
        let dup = enqueue_verified(adapter, r#"{"op":0,"idx":0}"#, &proof).unwrap();
        assert_eq!(dup.id, first_id);

        crate::keyring::delete(adapter, "clientSecret").unwrap();
    }

    #[test]
    fn direct_secret_revocation_hides_and_blocks_orphan_unclaimed_rows() {
        let adapter = "qq-durable-direct-revoke";
        crate::keyring::set(adapter, "clientSecret", "secret-raw").unwrap();
        let proof = capture_secret(adapter, "clientSecret").unwrap().unwrap();
        let row = enqueue_verified(adapter, r#"{"op":0,"id":"orphan"}"#, &proof).unwrap();

        // Simulate a direct secret_store revocation that bypassed `keyring::delete`.
        secret_store::delete(
            host_secrets::CONNECTOR_SERVICE,
            &crate::keyring::account_key(adapter, "clientSecret"),
        )
        .unwrap();

        assert!(list(adapter).unwrap().is_empty());
        assert!(!claim(adapter, &row.id).unwrap());
        durable_ingress::delete_pending(&CFG, adapter).unwrap();
    }
}
