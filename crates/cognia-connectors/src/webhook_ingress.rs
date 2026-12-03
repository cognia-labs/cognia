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
    host_secrets::{self, HostSecretKind, SecretDependency},
    secret_store,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

const SERVICE: &str = "com.cognia.connectors.webhook-ingress";
const ADMITTED_SERVICE: &str = "com.cognia.connectors.webhook-admitted";
const EPOCH_SERVICE: &str = "com.cognia.connectors.webhook-credential-epoch";
const MAX_ENTRIES: usize = 256;
const MAX_QUEUE_BYTES: usize = 8 * 1024 * 1024;
const MAX_PAYLOAD_BYTES: usize = 2 * 1024 * 1024;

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

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredWebhookInbound {
    #[serde(flatten)]
    pending: PendingWebhookInbound,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    delivery_key: Option<String>,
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

fn account(adapter_id: &str) -> String {
    hex::encode(Sha256::digest(adapter_id.as_bytes()))
}

fn credential_dependencies(adapter_id: &str) -> [SecretDependency; 2] {
    [SERVICE, EPOCH_SERVICE].map(|service| SecretDependency {
        service: service.to_string(),
        account: account(adapter_id),
        reset_on_write: service == EPOCH_SERVICE,
    })
}

fn with_secret_dependencies<T>(
    adapter_id: &str,
    credential: &str,
    operation: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    host_secrets::with_secret_dependency_group(
        HostSecretKind::Connector,
        &super::keyring::account_key(adapter_id, credential),
        &credential_dependencies(adapter_id),
        &[],
        operation,
    )
}

fn read_service_queue(service: &str, account: &str) -> Result<Vec<StoredWebhookInbound>, String> {
    let Some(saved) = secret_store::get(service, account)? else {
        return Ok(Vec::new());
    };
    if saved.len() > MAX_QUEUE_BYTES {
        return Err("webhook ingress exceeds its storage budget".into());
    }
    let queue: Vec<StoredWebhookInbound> =
        serde_json::from_str(&saved).map_err(|_| "webhook ingress is unreadable".to_string())?;
    if queue.len() > MAX_ENTRIES {
        return Err("webhook ingress exceeds its entry budget".into());
    }
    Ok(queue)
}

fn encode_queue(queue: &[StoredWebhookInbound]) -> Result<Option<String>, String> {
    if queue.is_empty() {
        return Ok(None);
    }
    serde_json::to_string(queue)
        .map(Some)
        .map_err(|_| "webhook ingress encoding failed".into())
}

fn queue_mutation<'a>(
    service: &'a str,
    account: &'a str,
    saved: Option<&'a str>,
) -> secret_store::SecretMutation<'a> {
    match saved {
        Some(value) => secret_store::SecretMutation::Set {
            service,
            account,
            value,
        },
        None => secret_store::SecretMutation::Delete { service, account },
    }
}

fn persist_queue_pair(
    account: &str,
    pending: &[StoredWebhookInbound],
    admitted: &[StoredWebhookInbound],
) -> Result<(), String> {
    let pending_json = encode_queue(pending)?;
    let admitted_json = encode_queue(admitted)?;
    if pending.len() + admitted.len() > MAX_ENTRIES
        || pending_json.as_ref().map_or(0, String::len)
            + admitted_json.as_ref().map_or(0, String::len)
            > MAX_QUEUE_BYTES
    {
        return Err("webhook ingress is full".into());
    }
    secret_store::apply_batch(&[
        queue_mutation(SERVICE, account, pending_json.as_deref()),
        queue_mutation(ADMITTED_SERVICE, account, admitted_json.as_deref()),
    ])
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
        let acct = account(adapter_id);
        let epoch = match secret_store::get(EPOCH_SERVICE, &acct)? {
            Some(existing) => existing,
            None => {
                let generated = uuid::Uuid::new_v4().to_string();
                secret_store::set(EPOCH_SERVICE, &acct, &generated)?;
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
        let acct = account(adapter_id);
        if acct != proof.account
            || secret_store::get(EPOCH_SERVICE, &acct)?.as_deref() != Some(proof.epoch.as_str())
            || super::keyring::get(adapter_id, &proof.credential)?.as_deref()
                != Some(proof.secret())
        {
            return Err("webhook credentials changed".into());
        }
        enqueue_locked(adapter_id, payload, Some(&proof.epoch))
    })
}

fn enqueue_locked(
    adapter_id: &str,
    payload: &str,
    epoch: Option<&str>,
) -> Result<PendingWebhookInbound, String> {
    let acct = account(adapter_id);
    let mut pending = read_service_queue(SERVICE, &acct)?;
    let admitted = read_service_queue(ADMITTED_SERVICE, &acct)?;
    let delivery_key = match epoch {
        Some(epoch) => {
            let mut digest = Sha256::new();
            digest.update(epoch.as_bytes());
            digest.update([0]);
            digest.update(payload.as_bytes());
            hex::encode(digest.finalize())
        }
        None => hex::encode(Sha256::digest(payload.as_bytes())),
    };
    if let Some(existing) = pending
        .iter()
        .chain(admitted.iter())
        .find(|row| row.delivery_key.as_deref().unwrap_or(&row.pending.id) == delivery_key)
    {
        return Ok(existing.pending.clone());
    }
    if pending.len() + admitted.len() >= MAX_ENTRIES || payload.len() > MAX_PAYLOAD_BYTES {
        return Err("webhook ingress is full".into());
    }
    let row = PendingWebhookInbound {
        id: uuid::Uuid::new_v4().to_string(),
        payload: payload.to_string(),
        received_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
        admitted: false,
    };
    pending.push(StoredWebhookInbound {
        pending: row.clone(),
        delivery_key: Some(delivery_key),
    });
    let saved = serde_json::to_string(&pending).map_err(|_| "webhook ingress encoding failed")?;
    let admitted_bytes = if admitted.is_empty() {
        0
    } else {
        serde_json::to_string(&admitted)
            .map_err(|_| "webhook ingress encoding failed")?
            .len()
    };
    if saved.len() + admitted_bytes + 1 > MAX_QUEUE_BYTES {
        return Err("webhook ingress is full".into());
    }
    secret_store::set(SERVICE, &acct, &saved)?;
    Ok(row)
}

/// List retained pending and already-claimed webhook deliveries for `adapter_id`.
pub fn list(adapter_id: &str) -> Result<Vec<PendingWebhookInbound>, String> {
    let _guard = QUEUE_LOCK.lock();
    let acct = account(adapter_id);
    let mut rows: Vec<_> = read_service_queue(ADMITTED_SERVICE, &acct)?
        .into_iter()
        .map(|mut row| {
            row.pending.admitted = true;
            row.pending
        })
        .collect();
    rows.extend(
        read_service_queue(SERVICE, &acct)?
            .into_iter()
            .map(|row| row.pending),
    );
    rows.sort_by_key(|row| row.received_at);
    Ok(rows)
}

/// Atomically transfer one pending webhook occurrence to durable JS handoff
/// ownership. Idempotent for an already-admitted ID; returns `false` if absent
/// or revoked.
pub fn claim(adapter_id: &str, id: &str) -> Result<bool, String> {
    let _guard = QUEUE_LOCK.lock();
    let acct = account(adapter_id);
    let mut admitted = read_service_queue(ADMITTED_SERVICE, &acct)?;
    if admitted.iter().any(|row| row.pending.id == id) {
        return Ok(true);
    }
    let mut pending = read_service_queue(SERVICE, &acct)?;
    let Some(pos) = pending.iter().position(|row| row.pending.id == id) else {
        return Ok(false);
    };
    let mut row = pending.remove(pos);
    row.pending.admitted = true;
    admitted.push(row);
    persist_queue_pair(&acct, &pending, &admitted)?;
    Ok(true)
}

/// Release one exact delivery occurrence only after durable JS admission.
pub fn acknowledge(adapter_id: &str, id: &str) -> Result<(), String> {
    let _guard = QUEUE_LOCK.lock();
    let acct = account(adapter_id);
    let mut pending = read_service_queue(SERVICE, &acct)?;
    let mut admitted = read_service_queue(ADMITTED_SERVICE, &acct)?;
    let before = pending.len() + admitted.len();
    pending.retain(|row| row.pending.id != id);
    admitted.retain(|row| row.pending.id != id);
    if before != pending.len() + admitted.len() {
        persist_queue_pair(&acct, &pending, &admitted)?;
    }
    Ok(())
}

/// Advance the webhook credential epoch before mutating a verification secret.
pub(crate) fn replace_secret(
    adapter_id: &str,
    write_secret: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let _guard = QUEUE_LOCK.lock();
    advance_epoch(adapter_id)?;
    write_secret()
}

/// Deleting a verification secret revokes unclaimed pending deliveries while
/// keeping already-claimed work replayable until ACKed.
pub(crate) fn delete_secret_and_clear(
    adapter_id: &str,
    delete_secret: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let _guard = QUEUE_LOCK.lock();
    advance_epoch(adapter_id)?;
    delete_secret()?;
    secret_store::delete(SERVICE, &account(adapter_id))
}

fn advance_epoch(adapter_id: &str) -> Result<(), String> {
    secret_store::set(
        EPOCH_SERVICE,
        &account(adapter_id),
        &uuid::Uuid::new_v4().to_string(),
    )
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
}
