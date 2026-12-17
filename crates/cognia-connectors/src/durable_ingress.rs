//! Shared durable pre-ACK encrypted webhook ingress queue used by both
//! `webhook_ingress` (platform-neutral, e.g. QQ Official) and
//! `wechat_oa_ingress` (WeChat Official Account).
//!
//! Centralizes the 3-namespace (`pending`, `admitted`, `epoch`) encrypted
//! `secret_store` storage engine, bounded capacity enforcement (`MAX_ENTRIES`,
//! `MAX_QUEUE_BYTES`, `MAX_BODY_BYTES`), delivery deduplication, atomic
//! pending→admitted claim transfer, and revocation-safe ACK/cleanup.

use std::time::{SystemTime, UNIX_EPOCH};

use cognia_secrets::{host_secrets::SecretDependency, secret_store};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub(crate) const MAX_ENTRIES: usize = 256;
pub(crate) const MAX_QUEUE_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Copy)]
pub(crate) struct DurableIngressConfig {
    pub service: &'static str,
    pub admitted_service: &'static str,
    pub epoch_service: &'static str,
    /// Human-readable label for storage error messages (e.g. `"webhook ingress"` or `"OA ingress"`).
    pub label: &'static str,
}

pub(crate) trait IngressRow: Serialize + DeserializeOwned + Clone {
    fn id(&self) -> &str;
    fn set_admitted(&mut self, admitted: bool);
    fn new_pending(id: String, body: String, received_at: u64) -> Self;
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredIngressRow<R> {
    #[serde(flatten)]
    pub pending: R,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_key: Option<String>,
}

pub(crate) fn account(adapter_id: &str) -> String {
    hex::encode(Sha256::digest(adapter_id.as_bytes()))
}

pub(crate) fn credential_dependencies(
    cfg: &DurableIngressConfig,
    adapter_id: &str,
) -> [SecretDependency; 2] {
    [cfg.service, cfg.epoch_service].map(|service| SecretDependency {
        service: service.to_string(),
        account: account(adapter_id),
        reset_on_write: service == cfg.epoch_service,
    })
}

pub(crate) fn read_service_queue<R: IngressRow>(
    cfg: &DurableIngressConfig,
    service: &str,
    acct: &str,
) -> Result<Vec<StoredIngressRow<R>>, String> {
    let Some(saved) = secret_store::get(service, acct)? else {
        return Ok(Vec::new());
    };
    if saved.len() > MAX_QUEUE_BYTES {
        return Err(format!("{} exceeds its storage budget", cfg.label));
    }
    let queue: Vec<StoredIngressRow<R>> =
        serde_json::from_str(&saved).map_err(|_| format!("{} is unreadable", cfg.label))?;
    if queue.len() > MAX_ENTRIES {
        return Err(format!("{} exceeds its entry budget", cfg.label));
    }
    Ok(queue)
}

pub(crate) fn encode_queue<R: IngressRow>(
    cfg: &DurableIngressConfig,
    queue: &[StoredIngressRow<R>],
) -> Result<Option<String>, String> {
    if queue.is_empty() {
        return Ok(None);
    }
    serde_json::to_string(queue)
        .map(Some)
        .map_err(|_| format!("{} encoding failed", cfg.label))
}

pub(crate) fn queue_mutation<'a>(
    service: &'a str,
    acct: &'a str,
    saved: Option<&'a str>,
) -> secret_store::SecretMutation<'a> {
    match saved {
        Some(value) => secret_store::SecretMutation::Set {
            service,
            account: acct,
            value,
        },
        None => secret_store::SecretMutation::Delete {
            service,
            account: acct,
        },
    }
}

pub(crate) fn persist_queue_pair<R: IngressRow>(
    cfg: &DurableIngressConfig,
    acct: &str,
    pending: &[StoredIngressRow<R>],
    admitted: &[StoredIngressRow<R>],
) -> Result<(), String> {
    let pending_json = encode_queue(cfg, pending)?;
    let admitted_json = encode_queue(cfg, admitted)?;
    if pending.len() + admitted.len() > MAX_ENTRIES
        || pending_json.as_ref().map_or(0, String::len)
            + admitted_json.as_ref().map_or(0, String::len)
            > MAX_QUEUE_BYTES
    {
        return Err(format!("{} is full", cfg.label));
    }
    secret_store::apply_batch(&[
        queue_mutation(cfg.service, acct, pending_json.as_deref()),
        queue_mutation(cfg.admitted_service, acct, admitted_json.as_deref()),
    ])
}

pub(crate) fn enqueue_locked<R: IngressRow>(
    cfg: &DurableIngressConfig,
    adapter_id: &str,
    body: &str,
    epoch: Option<&str>,
) -> Result<R, String> {
    let acct = account(adapter_id);
    let mut pending = read_service_queue::<R>(cfg, cfg.service, &acct)?;
    let admitted = read_service_queue::<R>(cfg, cfg.admitted_service, &acct)?;
    let delivery_key = match epoch {
        Some(epoch) => {
            let mut digest = Sha256::new();
            digest.update(epoch.as_bytes());
            digest.update([0]);
            digest.update(body.as_bytes());
            hex::encode(digest.finalize())
        }
        None => hex::encode(Sha256::digest(body.as_bytes())),
    };
    if let Some(existing) = pending
        .iter()
        .chain(admitted.iter())
        .find(|row| row.delivery_key.as_deref().unwrap_or(row.pending.id()) == delivery_key)
    {
        return Ok(existing.pending.clone());
    }
    if pending.len() + admitted.len() >= MAX_ENTRIES || body.len() > MAX_BODY_BYTES {
        return Err(format!("{} is full", cfg.label));
    }
    let row = R::new_pending(
        uuid::Uuid::new_v4().to_string(),
        body.to_string(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64,
    );
    pending.push(StoredIngressRow {
        pending: row.clone(),
        delivery_key: Some(delivery_key),
    });
    let saved = serde_json::to_string(&pending)
        .map_err(|_| format!("{} encoding failed", cfg.label))?;
    // Reserve one byte of JSON array overhead for splitting pending/admitted
    // storage during claim handoff so a full queue stays claimable.
    let admitted_bytes = if admitted.is_empty() {
        0
    } else {
        serde_json::to_string(&admitted)
            .map_err(|_| format!("{} encoding failed", cfg.label))?
            .len()
    };
    if saved.len() + admitted_bytes + 1 > MAX_QUEUE_BYTES {
        return Err(format!("{} is full", cfg.label));
    }
    secret_store::set(cfg.service, &acct, &saved)?;
    Ok(row)
}

pub(crate) fn read_admitted_rows<R: IngressRow>(
    cfg: &DurableIngressConfig,
    acct: &str,
) -> Result<Vec<R>, String> {
    Ok(read_service_queue::<R>(cfg, cfg.admitted_service, acct)?
        .into_iter()
        .map(|mut row| {
            row.pending.set_admitted(true);
            row.pending
        })
        .collect())
}

pub(crate) fn claim_from_pending<R: IngressRow>(
    cfg: &DurableIngressConfig,
    acct: &str,
    id: &str,
    mut admitted: Vec<StoredIngressRow<R>>,
) -> Result<bool, String> {
    let mut pending = read_service_queue::<R>(cfg, cfg.service, acct)?;
    let Some(pos) = pending.iter().position(|row| row.pending.id() == id) else {
        return Ok(false);
    };
    let mut row = pending.remove(pos);
    row.pending.set_admitted(true);
    admitted.push(row);
    persist_queue_pair(cfg, acct, &pending, &admitted)?;
    Ok(true)
}

pub(crate) fn acknowledge_admitted_only<R: IngressRow>(
    cfg: &DurableIngressConfig,
    acct: &str,
    id: &str,
) -> Result<(), String> {
    let mut admitted = read_service_queue::<R>(cfg, cfg.admitted_service, acct)?;
    let before = admitted.len();
    admitted.retain(|row| row.pending.id() != id);
    if before != admitted.len() {
        let saved = encode_queue(cfg, &admitted)?;
        secret_store::apply_batch(&[queue_mutation(
            cfg.admitted_service,
            acct,
            saved.as_deref(),
        )])?;
    }
    Ok(())
}

pub(crate) fn acknowledge_both<R: IngressRow>(
    cfg: &DurableIngressConfig,
    acct: &str,
    id: &str,
) -> Result<(), String> {
    let mut pending = read_service_queue::<R>(cfg, cfg.service, acct)?;
    let mut admitted = read_service_queue::<R>(cfg, cfg.admitted_service, acct)?;
    let before = pending.len() + admitted.len();
    pending.retain(|row| row.pending.id() != id);
    admitted.retain(|row| row.pending.id() != id);
    if before != pending.len() + admitted.len() {
        persist_queue_pair(cfg, acct, &pending, &admitted)?;
    }
    Ok(())
}

pub(crate) fn advance_epoch(cfg: &DurableIngressConfig, adapter_id: &str) -> Result<(), String> {
    secret_store::set(
        cfg.epoch_service,
        &account(adapter_id),
        &uuid::Uuid::new_v4().to_string(),
    )
}

pub(crate) fn delete_pending(cfg: &DurableIngressConfig, adapter_id: &str) -> Result<(), String> {
    secret_store::delete(cfg.service, &account(adapter_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
    struct TestRow {
        id: String,
        body: String,
        received_at: u64,
        #[serde(default)]
        admitted: bool,
    }

    impl IngressRow for TestRow {
        fn id(&self) -> &str {
            &self.id
        }
        fn set_admitted(&mut self, admitted: bool) {
            self.admitted = admitted;
        }
        fn new_pending(id: String, body: String, received_at: u64) -> Self {
            Self {
                id,
                body,
                received_at,
                admitted: false,
            }
        }
    }

    #[test]
    fn enqueue_dedup_claim_and_ack_roundtrip() {
        let cfg = DurableIngressConfig {
            service: "com.cognia.test.durable-ingress.pending",
            admitted_service: "com.cognia.test.durable-ingress.admitted",
            epoch_service: "com.cognia.test.durable-ingress.epoch",
            label: "test ingress",
        };
        let adapter = "durable-unit-adapter";
        let acct = account(adapter);
        let first: TestRow = enqueue_locked(&cfg, adapter, "hello", Some("ep-1")).unwrap();
        let dup: TestRow = enqueue_locked(&cfg, adapter, "hello", Some("ep-1")).unwrap();
        assert_eq!(first.id, dup.id);

        let admitted = read_service_queue::<TestRow>(&cfg, cfg.admitted_service, &acct).unwrap();
        assert!(claim_from_pending(&cfg, &acct, &first.id, admitted).unwrap());
        let rows = read_admitted_rows::<TestRow>(&cfg, &acct).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].admitted);

        acknowledge_both::<TestRow>(&cfg, &acct, &first.id).unwrap();
        assert!(read_admitted_rows::<TestRow>(&cfg, &acct).unwrap().is_empty());
    }
}
